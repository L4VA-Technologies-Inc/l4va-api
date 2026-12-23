import { FixedTransaction, TransactionWitnessSet } from '@emurgo/cardano-serialization-lib-nodejs';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

import { BasketVaultService, BasketView, VaultCore } from '../basket/basket-vault.service';
import type { BasketRebalanceQuote, InKindQuote } from '../basket/basket.math';
import { PilotErrorTracker } from '../monitor/pilot-error-tracker';
import { PilotConfigService } from '../pilot-config.service';
import { PythPriceService } from '../pyth/pyth-price.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';

import { leanCoinSelection } from './coin-selection';
import {
  PD,
  VaultState,
  decodePythWithdrawScript,
  decodeVaultState,
  plutusAddressToBech32,
  encodeMintAction,
  encodePythRedeemer,
  encodeSpendAction,
  encodeVaultState,
  fromCborHex,
  toCborHex,
} from './liquid-vault.codec';
import {
  BuyQuote,
  Frac,
  RebalanceQuote,
  RebalanceSide,
  RedeemQuote,
  navUsd,
  priceBand,
  pythPrice,
  quoteBuy,
  quoteRebalance,
  quoteRedeem,
} from './liquid-vault.math';
import { ADA_VAULT_MIN_LOVELACE, holdsAda } from './vault-templates';

// Evolution is ESM-only; the attribute lets this CommonJS file import its types.
// prettier-ignore
type Evolution = typeof import('@evolution-sdk/evolution', { with: { 'resolution-mode': 'import' } });
type UTxO = InstanceType<Evolution['UTxO']['UTxO']>;

const STATE_NAME_HEX = Buffer.from('state').toString('hex');
const PYTH_STATE_NAME_HEX = Buffer.from('Pyth State').toString('hex');
/** Keep the tx window inside the validator caps with some slack. */
/** Lower bound well behind "now": the chain tip can lag wall time by tens of seconds between blocks. */
const VALIDITY_BACK_MS = 120_000n;
const VALIDITY_FORWARD_MS = 60_000n;
const SAFETY_MS = 5_000n;
/** Only without Blockfrost: Koios can lag over a minute, so wait well past the window before "expired". */
const EXPIRY_MARGIN_MS = 240_000;
const FEE_OUTPUT_LOVELACE = 1_500_000n;

export interface VaultView {
  scriptHash: string;
  state: VaultState;
  rwaUnits: string;
  usdcxHeld: string;
  priceUsd: number;
  navUsd: number;
  vtPriceUsd: number;
  marketSession?: string;
  priceTimestampMs: number;
}

export interface BuiltTx<Q> {
  /** Unsigned tx CBOR for the wallet (CIP-30 signTx, partial = false). */
  txCbor: string;
  quote: Q;
  priceTimestampMs: number;
  /** Upper bound of the tx validity range (ms): after it, an unconfirmed tx can never land. */
  validToMs: number;
}

export type PilotTxStatus = 'confirmed' | 'pending' | 'expired';

export interface RebalanceParams {
  side: RebalanceSide;
  /** Whole RWA units the vault buys or sells. */
  units: bigint;
  /** Wallet that delivers / takes the RWA and pays the network fee. */
  counterpartyAddress: string;
  /** Vault admin address (required signer). */
  adminAddress: string;
  /** Counterparty spread over mid, bps (<= the datum's slippage). */
  spreadBps: bigint;
  /** Basket vaults: position of the traded asset in the basket. */
  asset?: number;
}

export interface BuiltRebalance {
  txCbor: string;
  quote: RebalanceQuote | BasketRebalanceQuote;
  priceTimestampMs: number;
  validToMs: number;
}

interface Snapshot {
  ev: Evolution;
  treasury: UTxO;
  state: VaultState;
  rwaUnits: bigint;
  usdcxHeld: bigint;
  px: Frac;
  /** NAV at mid price (display), at price + conf (buys), at price - conf (redeems). */
  nav: Frac;
  navBuy: Frac;
  navRedeem: Frac;
  bandError?: string;
  priceTsMs: bigint;
  marketSession?: string;
  signedUpdateHex: string;
  pythState: UTxO;
  pythWithdrawHash: string;
}

/**
 * Pilot liquid vault (vault-contract/pilot/validators/liquid_vault.ak):
 * reads the treasury, quotes with the Pyth price and builds user-signed buy / redeem txs.
 */
@Injectable()
export class PilotVaultService {
  private readonly logger = new Logger(PilotVaultService.name);
  private evolution?: Promise<Evolution>;

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly pyth: PythPriceService,
    @Optional() private readonly errors?: PilotErrorTracker,
    @Optional() private readonly baskets?: BasketVaultService
  ) {}

  /** Basket vaults (V6) are served by BasketVaultService; single-asset vaults stay here. */
  private basket(v: Pick<PilotVaultRef, 'kind' | 'slug'>): BasketVaultService | null {
    if (v.kind !== 'basket') return null;
    if (!this.baskets) throw new ServiceUnavailableException(`basket vaults are not enabled (${v.slug})`);
    return this.baskets;
  }

  /** View of any vault kind (single: VaultView, basket: BasketView). */
  async viewAny(v: PilotVaultRef): Promise<VaultView | BasketView> {
    return this.basket(v)?.view(v) ?? this.view(v);
  }

  /** State fields every vault kind has (governance, holders, monitor). */
  async readCore(v: PilotVaultRef): Promise<VaultCore> {
    return this.basket(v)?.readCore(v) ?? this.readState(v);
  }

  /** Runs a user-flow step and records its failure for the monitor (then rethrows). */
  private async tracked<T>(v: PilotVaultRef, kind: 'build' | 'submit', fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      // Bad user input (4xx other than a stale vault) is not a system failure.
      const stale = err instanceof ConflictException;
      // A node rejection ("Submit failed") is a real failure even though it is a 400.
      const nodeRejected = err instanceof BadRequestException && err.message.startsWith('Submit failed');
      const userError = err instanceof BadRequestException && !stale && !nodeRejected;
      if (!userError) {
        this.errors?.record(v.slug, stale ? 'stale' : kind, err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }

  /** Single-asset vaults only; use viewAny for any vault kind. */
  async view(v: PilotVaultRef): Promise<VaultView> {
    if (v.kind === 'basket') throw new Error(`${v.slug} is a basket vault: use viewAny`);
    const s = await this.snapshot(v);
    const supply = Number(s.state.vtSupply);
    const nav = toNumber(s.nav);
    return {
      scriptHash: v.scriptHash,
      state: s.state,
      rwaUnits: s.rwaUnits.toString(),
      usdcxHeld: s.usdcxHeld.toString(),
      priceUsd: toNumber(s.px),
      navUsd: nav,
      vtPriceUsd: supply > 0 ? nav / supply : 0,
      marketSession: s.marketSession,
      priceTimestampMs: Number(s.priceTsMs),
    };
  }

  buildBuy(v: PilotVaultRef, userAddress: string, depositUnits: bigint): Promise<BuiltTx<BuyQuote>> {
    const b = this.basket(v);
    if (b) return this.tracked(v, 'build', () => b.buildBuy(v, userAddress, depositUnits));
    return this.tracked(v, 'build', () => this.buildBuyInner(v, userAddress, depositUnits));
  }

  private async buildBuyInner(v: PilotVaultRef, userAddress: string, depositUnits: bigint): Promise<BuiltTx<BuyQuote>> {
    if (depositUnits <= 0n) throw new BadRequestException('deposit must be positive');
    const s = await this.tradableSnapshot(v);
    const quote = asBadRequest(() => quoteBuy(depositUnits, s.navBuy, s.state.vtSupply, s.state.feeBps));
    if (quote.vtOut <= 0n) throw new BadRequestException('deposit too small for 1 VT unit');

    const next: VaultState = { ...s.state, vtSupply: s.state.vtSupply + quote.vtOut };
    const treasuryAssets = this.addUsdcx(s.ev, s.treasury.assets, s.state, depositUnits);
    const { txCbor, validToMs } = await this.build(v, s, userAddress, {
      action: 'Buy',
      next,
      treasuryAssets,
      vtDelta: quote.vtOut,
      fee: quote.fee,
    });
    return { txCbor, quote, priceTimestampMs: Number(s.priceTsMs), validToMs };
  }

  buildRedeem(v: PilotVaultRef, userAddress: string, vtIn: bigint): Promise<BuiltTx<RedeemQuote>> {
    const b = this.basket(v);
    if (b) return this.tracked(v, 'build', () => b.buildRedeem(v, userAddress, vtIn));
    return this.tracked(v, 'build', () => this.buildRedeemInner(v, userAddress, vtIn));
  }

  /** Basket vaults: burn VT for a share of every asset; needs no price and works while paused. */
  buildRedeemInKind(
    v: PilotVaultRef,
    userAddress: string,
    vtIn: bigint
  ): Promise<{ txCbor: string; quote: InKindQuote; validToMs: number }> {
    const b = this.basket(v);
    if (!b) throw new BadRequestException('in-kind redeem exists only on basket vaults');
    return this.tracked(v, 'build', () => b.buildRedeemInKind(v, userAddress, vtIn));
  }

  private async buildRedeemInner(v: PilotVaultRef, userAddress: string, vtIn: bigint): Promise<BuiltTx<RedeemQuote>> {
    if (vtIn <= 0n) throw new BadRequestException('amount must be positive');
    const s = await this.tradableSnapshot(v);
    const quote = asBadRequest(() => quoteRedeem(vtIn, s.navRedeem, s.state.vtSupply, s.state.feeBps, s.usdcxHeld));

    const next: VaultState = { ...s.state, vtSupply: s.state.vtSupply - vtIn };
    const treasuryAssets = this.addUsdcx(s.ev, s.treasury.assets, s.state, -quote.gross);
    const { txCbor, validToMs } = await this.build(v, s, userAddress, {
      action: 'Redeem',
      next,
      treasuryAssets,
      vtDelta: -vtIn,
      fee: quote.fee,
    });
    return { txCbor, quote, priceTimestampMs: Number(s.priceTsMs), validToMs };
  }

  /**
   * Adds the wallet's vkey witnesses (CIP-30 signTx(cbor, true)) to the built tx
   * without re-serialising the body, then submits it through Koios.
   * Only pilot vault txs are accepted (they must mint or burn our VT).
   */
  /**
   * Wallet-submit flow (preferred for Catalyst: the user's wallet signs, pays AND submits;
   * we never relay or co-sign). Adds the wallet's witnesses to the built tx without
   * re-serialising the body, checks the treasury is still current (409 otherwise) and
   * returns the signed tx for CIP-30 submitTx. Nothing is broadcast here.
   */
  assemble(v: PilotVaultRef, txCbor: string, witnessHex: string): Promise<{ txCbor: string; txHash: string }> {
    return this.tracked(v, 'submit', () => this.assembleInner(v, txCbor, witnessHex));
  }

  private async assembleInner(
    v: PilotVaultRef,
    txCbor: string,
    witnessHex: string
  ): Promise<{ txCbor: string; txHash: string }> {
    const tx = this.withWitness(v, txCbor, witnessHex);
    await this.assertTreasuryCurrent(v, tx);
    return { txCbor: tx.to_hex(), txHash: tx.transaction_hash().to_hex() };
  }

  private withWitness(v: PilotVaultRef, txCbor: string, witnessHex: string): FixedTransaction {
    const tx = asBadRequest(() => FixedTransaction.from_hex(txCbor));
    const mint = tx.body().mint();
    const ours =
      mint?.keys().len() &&
      [...Array(mint.keys().len()).keys()].some(i => mint.keys().get(i).to_hex() === v.scriptHash);
    if (!ours) throw new BadRequestException('Not a transaction of this vault');
    const vkeys = asBadRequest(() => TransactionWitnessSet.from_hex(witnessHex)).vkeys();
    if (!vkeys || vkeys.len() === 0) throw new BadRequestException('Missing wallet signature');
    for (let i = 0; i < vkeys.len(); i++) tx.add_vkey_witness(vkeys.get(i));
    return tx;
  }

  /** Relay flow (fallback for wallets without submitTx): we broadcast the user-signed tx. */
  submit(v: PilotVaultRef, txCbor: string, witnessHex: string): Promise<{ txHash: string }> {
    return this.tracked(v, 'submit', () => this.submitInner(v, txCbor, witnessHex));
  }

  private async submitInner(v: PilotVaultRef, txCbor: string, witnessHex: string): Promise<{ txHash: string }> {
    const tx = this.withWitness(v, txCbor, witnessHex);

    // M-3: one treasury UTxO, so a trade built before another one landed is dead.
    // Say so before broadcasting; the client rebuilds and asks for a fresh signature.
    await this.assertTreasuryCurrent(v, tx);
    try {
      await this.broadcast(tx.to_hex());
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Pilot tx submit failed: ${text}`);
      if (isStaleInputError(text)) throw new ConflictException(STALE_VAULT_MESSAGE);
      throw new BadRequestException(`Submit failed: ${text.slice(0, 300)}`);
    }
    const txHash = tx.transaction_hash().to_hex();
    this.logger.log(`Pilot vault tx submitted ${txHash}`);
    return { txHash };
  }

  /**
   * On-chain status of a submitted pilot tx. `expired` means it can never land, so the caller may
   * rebuild and charge again: it is said only when an indexer that has already passed the end of
   * the validity window does not know the tx. Wall-clock time alone is not enough, since an
   * indexer can lag behind the chain and miss a tx that is already in a block.
   */
  async txStatus(txHash: string, validToMs: number): Promise<{ status: PilotTxStatus }> {
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new BadRequestException('bad tx hash');
    const hasWindow = Number.isFinite(validToMs) && validToMs > 0;
    const [koios, blockfrost] = await Promise.allSettled([
      this.seenByKoios(txHash),
      this.blockfrostView(txHash, hasWindow ? validToMs : null),
    ]);
    if (koios.status === 'fulfilled' && koios.value) return { status: 'confirmed' };
    if (blockfrost.status === 'fulfilled' && blockfrost.value) {
      if (blockfrost.value.seen) return { status: 'confirmed' };
      return { status: blockfrost.value.pastWindow ? 'expired' : 'pending' };
    }
    if (koios.status === 'rejected') throw new ServiceUnavailableException('tx status lookup failed');
    // Blockfrost is not configured (null): Koios only. Configured but failing: say nothing final.
    const koiosOnly = blockfrost.status === 'fulfilled';
    const expired = koiosOnly && hasWindow && Date.now() > validToMs + EXPIRY_MARGIN_MS;
    return { status: expired ? 'expired' : 'pending' };
  }

  private async seenByKoios(txHash: string): Promise<boolean> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(`${this.cfg.koiosUrl}/tx_status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ _tx_hashes: [txHash] }),
    });
    if (!res.ok) throw new Error(`koios tx_status ${res.status}`);
    const [row] = (await res.json()) as { num_confirmations: number | null }[];
    return !!row?.num_confirmations && row.num_confirmations > 0;
  }

  /** The tip is read before the tx: a tx unknown at a tip past the window can not appear later. */
  private async blockfrostView(
    txHash: string,
    validToMs: number | null
  ): Promise<{ seen: boolean; pastWindow: boolean } | null> {
    const bf = this.cfg.blockfrost;
    if (!bf) return null;
    const headers = { project_id: bf.key };
    const tip = await fetch(`${bf.url}/blocks/latest`, { headers });
    if (!tip.ok) throw new Error(`blockfrost tip ${tip.status}`);
    const { time } = (await tip.json()) as { time: number };
    const tx = await fetch(`${bf.url}/txs/${txHash}`, { headers });
    if (tx.ok) return { seen: true, pastWindow: false };
    if (tx.status !== 404) throw new Error(`blockfrost tx ${tx.status}`);
    return { seen: false, pastWindow: validToMs !== null && time * 1000 > validToMs };
  }

  // -------------------------------------------------------------------------

  private async build(
    v: PilotVaultRef,
    s: Snapshot,
    userAddress: string,
    p: { action: 'Buy' | 'Redeem'; next: VaultState; treasuryAssets: unknown; vtDelta: bigint; fee: bigint }
  ): Promise<{ txCbor: string; validToMs: number }> {
    const { ev } = s;
    const data = (pd: PD): ReturnType<Evolution['Data']['fromCBORHex']> => ev.Data.fromCBORHex(toCborHex(pd));
    const hash = v.scriptHash;
    const refScript = await this.refScriptUtxo(ev, v);

    // Validity: upper bound must stay within max_age of the price and the
    // window within max_validity (checked on chain).
    const now = BigInt(Date.now());
    const to = min(now + VALIDITY_FORWARD_MS, s.priceTsMs + s.state.rules.maxAgeMs - SAFETY_MS);
    const from = max(now - VALIDITY_BACK_MS, to - s.state.rules.maxValidityMs + SAFETY_MS);
    if (to <= now) throw new ServiceUnavailableException('Pyth price too old to build a tx, retry');

    const tag = this.cfg.messageTag;
    let tx = this.readClient(ev)
      .withAddress(userAddress)
      .newTx()
      .collectFrom({ inputs: [s.treasury], redeemer: data(encodeSpendAction(p.action)) })
      .mintAssets({
        assets: ev.Assets.fromRecord({ [hash + s.state.vtName]: p.vtDelta }),
        redeemer: data(encodeMintAction({ type: 'Trade' })),
      })
      .payToAddress({
        address: s.treasury.address,
        assets: p.treasuryAssets as never,
        datum: new ev.InlineDatum.InlineDatum({ data: data(encodeVaultState(p.next)) }),
      })
      .readFrom({ referenceInputs: [s.pythState, refScript] })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(s.pythWithdrawHash),
        amount: 0n,
        redeemer: data(encodePythRedeemer([s.signedUpdateHex])),
      })
      .setValidity({ from: from as never, to: to as never })
      .attachMetadata({
        label: BigInt(tag.label) as never,
        metadata: new Map([['msg', this.cfg.tagMessage()]]) as never,
      });

    if (p.fee > 0n) {
      tx = tx.payToAddress({
        address: ev.Address.fromBech32(plutusAddressToBech32(s.state.feeAddress, this.cfg.network === 'mainnet')),
        assets: ev.Assets.fromRecord({
          lovelace: FEE_OUTPUT_LOVELACE,
          [s.state.usdcxPolicy + s.state.usdcxName]: p.fee,
        }),
      });
    }

    const built = await tx.build({ coinSelection: leanCoinSelection(ev.Assets) });
    const unsigned = await built.toTransaction();
    return { txCbor: ev.Transaction.toCBORHex(unsigned), validToMs: Number(to) };
  }

  /**
   * Unsigned v4 Rebalance tx: treasury swaps `units` RWA for USDCx with the
   * counterparty at the Pyth mid price (+/- spread). The counterparty wallet
   * funds the fee; the admin and the counterparty both sign afterwards.
   * Every limit the contract checks is checked here first.
   */
  async buildRebalance(v: PilotVaultRef, p: RebalanceParams): Promise<BuiltRebalance> {
    const b = this.basket(v);
    if (b) {
      if (p.asset === undefined) throw new BadRequestException('basket rebalance needs the asset position');
      return b.buildRebalance(v, { ...p, index: p.asset });
    }
    const s = await this.tradableSnapshot(v);
    const { ev, state } = s;
    const rules = state.rebalance;
    const quote = asBadRequest(() =>
      quoteRebalance({
        side: p.side,
        units: p.units,
        rwaUnits: s.rwaUnits,
        usdcxHeld: s.usdcxHeld,
        unitNum: state.unitNum,
        unitDen: state.unitDen,
        mid: s.px,
        maxTradeBps: rules.maxTradeBps,
        maxSlippageBps: rules.maxSlippageBps,
        minReserveBps: rules.minReserveBps,
        spreadBps: p.spreadBps,
        minRwaAfter: minAssetAfter(state),
      })
    );

    const now = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
    const to = min(now + VALIDITY_FORWARD_MS, s.priceTsMs + state.rules.maxAgeMs - SAFETY_MS);
    // Whole seconds: the datum records `from` and the contract compares it with the slot time exactly.
    const fromRaw = max(now - VALIDITY_BACK_MS, to - state.rules.maxValidityMs + SAFETY_MS);
    const from = ((fromRaw + 999n) / 1000n) * 1000n;
    if (to <= now) throw new ServiceUnavailableException('Pyth price too old to build a tx, retry');
    if (from < state.lastRebalanceMs + rules.minGapMs) {
      throw new BadRequestException(
        `next rebalance allowed after ${new Date(Number(state.lastRebalanceMs + rules.minGapMs)).toISOString()}`
      );
    }

    const client = this.readClient(ev);
    const sign = p.side === 'buy' ? 1n : -1n;
    const usdcxUnit = state.usdcxPolicy + state.usdcxName;
    const deltaRecord: Record<string, bigint> = { [usdcxUnit]: p.side === 'buy' ? -quote.usdcx : quote.usdcx };
    let treasuryAssets = ev.Assets.merge(s.treasury.assets, ev.Assets.fromRecord(deltaRecord));
    if (holdsAda(state)) {
      // ADA vault: the asset is the treasury's lovelace. The counterparty's wallet pays (buy) or
      // receives (sell) it through ordinary coin selection and change.
      treasuryAssets = ev.Assets.addLovelace(treasuryAssets, sign * p.units);
    } else {
      // The RWA moves as concrete asset names: from the counterparty's wallet (buy)
      // or out of the treasury (sell).
      const source =
        p.side === 'buy' ? await client.getUtxos(ev.Address.fromBech32(p.counterpartyAddress)) : [s.treasury];
      const rwaDelta = pickRwa(ev, source, state.rwaPolicy, state.rwaNames, p.units);
      const record: Record<string, bigint> = {};
      for (const [unit, q] of rwaDelta) record[unit] = sign * q;
      treasuryAssets = ev.Assets.merge(treasuryAssets, ev.Assets.fromRecord(record));
    }

    const data = (pd: PD): ReturnType<Evolution['Data']['fromCBORHex']> => ev.Data.fromCBORHex(toCborHex(pd));
    const refScript = await this.refScriptUtxo(ev, v);
    const next: VaultState = { ...state, lastRebalanceMs: from };
    const admin = ev.Address.fromBech32(p.adminAddress).paymentCredential;
    if (admin._tag !== 'KeyHash') throw new Error('admin address must be a key address');
    const tag = this.cfg.messageTag;

    const built = await client
      .withAddress(p.counterpartyAddress)
      .newTx()
      .collectFrom({ inputs: [s.treasury], redeemer: data(encodeSpendAction('Rebalance')) })
      .payToAddress({
        address: s.treasury.address,
        assets: treasuryAssets as never,
        datum: new ev.InlineDatum.InlineDatum({ data: data(encodeVaultState(next)) }),
      })
      .readFrom({ referenceInputs: [s.pythState, refScript] })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(s.pythWithdrawHash),
        amount: 0n,
        redeemer: data(encodePythRedeemer([s.signedUpdateHex])),
      })
      .addSigner({ keyHash: admin as never })
      .setValidity({ from: from as never, to: to as never })
      .attachMetadata({
        label: BigInt(tag.label) as never,
        metadata: new Map([['msg', this.cfg.tagMessage(`rebalance ${p.side}`)]]) as never,
      })
      .build({ coinSelection: leanCoinSelection(ev.Assets) });
    const unsigned = await built.toTransaction();
    return {
      txCbor: ev.Transaction.toCBORHex(unsigned),
      quote,
      priceTimestampMs: Number(s.priceTsMs),
      validToMs: Number(to),
    };
  }

  /** Checks a rebalance against the contract limits at the current price, without building a tx. */
  async previewRebalance(
    v: PilotVaultRef,
    side: RebalanceSide,
    units: bigint,
    spreadBps = 0n,
    asset?: number
  ): Promise<RebalanceQuote | BasketRebalanceQuote> {
    const b = this.basket(v);
    if (b) {
      if (asset === undefined) throw new BadRequestException('basket rebalance needs the asset position');
      return b.previewRebalance(v, asset, side, units, spreadBps);
    }
    const s = await this.snapshot(v);
    const r = s.state.rebalance;
    if (BigInt(Date.now()) < s.state.lastRebalanceMs + r.minGapMs) {
      throw new BadRequestException(
        `next rebalance allowed after ${new Date(Number(s.state.lastRebalanceMs + r.minGapMs)).toISOString()}`
      );
    }
    return quoteRebalance({
      side,
      units,
      rwaUnits: s.rwaUnits,
      usdcxHeld: s.usdcxHeld,
      unitNum: s.state.unitNum,
      unitDen: s.state.unitDen,
      mid: s.px,
      maxTradeBps: r.maxTradeBps,
      maxSlippageBps: r.maxSlippageBps,
      minReserveBps: r.minReserveBps,
      spreadBps,
      minRwaAfter: minAssetAfter(s.state),
    });
  }

  /** Submits a fully signed tx (any pilot tx). */
  async submitSigned(txCbor: string): Promise<string> {
    await this.broadcast(txCbor);
    return FixedTransaction.from_hex(txCbor).transaction_hash().to_hex();
  }

  /**
   * Sends the tx through Koios and Blockfrost: two relays spread it further, so it
   * is less likely to miss its short validity window. Succeeds if either accepts it.
   */
  private async broadcast(txHex: string): Promise<void> {
    const body = Buffer.from(txHex, 'hex');
    const koiosHeaders: Record<string, string> = { 'Content-Type': 'application/cbor' };
    if (this.cfg.koiosToken) koiosHeaders.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const sends: Promise<string>[] = [
      fetch(`${this.cfg.koiosUrl}/submittx`, { method: 'POST', headers: koiosHeaders, body }).then(async r =>
        r.ok ? 'koios' : Promise.reject(new Error(`koios ${r.status} ${(await r.text()).slice(0, 300)}`))
      ),
    ];
    const bf = this.cfg.blockfrost;
    if (bf) {
      sends.push(
        fetch(`${bf.url}/tx/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/cbor', project_id: bf.key },
          body,
        }).then(async r =>
          r.ok ? 'blockfrost' : Promise.reject(new Error(`blockfrost ${r.status} ${(await r.text()).slice(0, 300)}`))
        )
      );
    }
    const results = await Promise.allSettled(sends);
    if (results.some(r => r.status === 'fulfilled')) return;
    throw new Error(results.map(r => (r as PromiseRejectedResult).reason?.message).join('; '));
  }

  /** Throws 409 when the tx spends a treasury UTxO that is no longer the current one. */
  private async assertTreasuryCurrent(v: PilotVaultRef, tx: FixedTransaction): Promise<void> {
    let current: { txHash: string; outputIndex: number };
    try {
      const ev = await this.ev();
      const u = await this.readClient(ev).getUtxoByUnit(v.scriptHash + STATE_NAME_HEX);
      current = { txHash: ev.TransactionHash.toHex(u.transactionId), outputIndex: Number(u.index) };
    } catch {
      return; // lookup failed: let the node decide
    }
    const inputs = tx.body().inputs();
    for (let i = 0; i < inputs.len(); i++) {
      const input = inputs.get(i);
      if (input.transaction_id().to_hex() === current.txHash && Number(input.index()) === current.outputIndex) return;
    }
    throw new ConflictException(STALE_VAULT_MESSAGE);
  }

  /** Treasury datum only (no price): for governance, which must work at weekends too. */
  async readState(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<VaultState> {
    const ev = await this.ev();
    const treasury = await this.readClient(ev).getUtxoByUnit(v.scriptHash + STATE_NAME_HEX);
    return decodeVaultState(this.inlineDatum(ev, treasury));
  }

  /** Snapshot for building a trade: refuses while paused or the asset's market is closed. */
  private async tradableSnapshot(v: PilotVaultRef): Promise<Snapshot> {
    const s = await this.snapshot(v);
    if (s.state.pausedUntil > BigInt(Date.now()) - 60_000n) {
      throw new BadRequestException(`The vault is paused until ${new Date(Number(s.state.pausedUntil)).toISOString()}`);
    }
    if (s.bandError) throw new ServiceUnavailableException(s.bandError);
    const session = s.marketSession?.toLowerCase();
    if (s.state.rules.rejectClosedMarket && (!session || session === 'closed')) {
      throw new ServiceUnavailableException(
        'The market of the vault asset is closed; buy and redeem reopen with the market'
      );
    }
    return s;
  }

  private async snapshot(v: PilotVaultRef): Promise<Snapshot> {
    const ev = await this.ev();
    const client = this.readClient(ev);
    const hash = v.scriptHash;

    const [treasury, pythState] = await Promise.all([
      client.getUtxoByUnit(hash + STATE_NAME_HEX),
      client.getUtxoByUnit(this.cfg.assets.pythStatePolicy + PYTH_STATE_NAME_HEX),
    ]);
    const state = decodeVaultState(this.inlineDatum(ev, treasury));
    const pythWithdrawHash = decodePythWithdrawScript(this.inlineDatum(ev, pythState));

    const latest = await this.pyth.getLatest([Number(state.priceFeed)]);
    const feed = latest.feeds.find(f => f.priceFeedId === Number(state.priceFeed));
    if (!feed?.price || feed.exponent === undefined)
      throw new ServiceUnavailableException('No price from Pyth for the vault feed');

    const rwaUnits = treasuryAssetUnits(ev, treasury.assets, state);
    const usdcxHeld = ev.Assets.getByUnit(treasury.assets, state.usdcxPolicy + state.usdcxName);
    const raw = BigInt(feed.price);
    const conf = feed.confidence === undefined ? undefined : BigInt(feed.confidence);
    const navWith = (px: Frac): Frac =>
      navUsd({ rwaUnits, unitNum: state.unitNum, unitDen: state.unitDen, priceUsd: px, usdcxHeld });
    const px = pythPrice(raw, feed.exponent);
    let band = { mid: px, high: px, low: px };
    let bandError: string | undefined;
    try {
      if (conf === undefined) throw new Error('Pyth update has no confidence');
      band = priceBand(raw, conf, feed.exponent);
    } catch (err) {
      bandError = err instanceof Error ? err.message : String(err);
    }
    const nav = navWith(px);

    return {
      ev,
      treasury,
      state,
      rwaUnits,
      usdcxHeld,
      px,
      nav,
      navBuy: navWith(band.high),
      navRedeem: navWith(band.low),
      bandError,
      priceTsMs: latest.timestampUs / 1000n,
      marketSession: feed.marketSession,
      signedUpdateHex: latest.signedUpdateHex,
      pythState,
      pythWithdrawHash,
    };
  }

  private addUsdcx(ev: Evolution, assets: UTxO['assets'], state: VaultState, delta: bigint): unknown {
    return ev.Assets.merge(assets, ev.Assets.fromRecord({ [state.usdcxPolicy + state.usdcxName]: delta }));
  }

  private inlineDatum(ev: Evolution, utxo: UTxO): PD {
    const d = utxo.datumOption;
    if (!d || !ev.DatumOption.isInlineDatum(d)) throw new Error('UTxO has no inline datum');
    return fromCborHex(ev.Data.toCBORHex(d.data));
  }

  private async refScriptUtxo(ev: Evolution, v: PilotVaultRef): Promise<UTxO> {
    const [txHash, index] = v.refScript.split('#');
    const [utxo] = await this.readClient(ev).getUtxosByOutRef([
      new ev.TransactionInput.TransactionInput({
        transactionId: ev.TransactionHash.fromHex(txHash),
        index: BigInt(index),
      }),
    ]);
    if (!utxo?.scriptRef) throw new Error('Vault reference script UTxO not found');
    return utxo;
  }

  private readClient(ev: Evolution): ReturnType<ReturnType<Evolution['Client']['make']>['withKoios']> {
    const chain = this.cfg.network === 'mainnet' ? ev.mainnet : ev.preprod;
    return ev.Client.make(chain).withKoios({ baseUrl: this.cfg.koiosUrl, token: this.cfg.koiosToken });
  }

  /** Evolution is ESM-only; load it lazily from this CommonJS app. */
  private ev(): Promise<Evolution> {
    this.evolution ??= import('@evolution-sdk/evolution');
    return this.evolution;
  }
}

/** Units of the vault asset after a sale that the contract requires to stay in the treasury. */
const minAssetAfter = (state: VaultState): bigint => (holdsAda(state) ? ADA_VAULT_MIN_LOVELACE : 1n);

/**
 * Vault asset held by the treasury, as the validator counts it: all lovelace for an ADA vault
 * (ada_vault.ak), else only the listed names of the RWA policy (liquid_vault.ak ignores other names).
 */
function treasuryAssetUnits(ev: Evolution, assets: UTxO['assets'], state: VaultState): bigint {
  if (holdsAda(state)) return ev.Assets.lovelaceOf(assets);
  const units = ev.Assets.getUnits(assets);
  return state.rwaNames.reduce(
    (acc, name) =>
      acc + (units.includes(state.rwaPolicy + name) ? ev.Assets.getByUnit(assets, state.rwaPolicy + name) : 0n),
    0n
  );
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const toNumber = (f: Frac): number => Number(f.n) / Number(f.d);

/** Plain Errors from maths / CBOR parsing are client errors here. */
export const STALE_VAULT_MESSAGE =
  'The vault changed after this transaction was built (another trade went first). Nothing was charged; please sign the refreshed transaction.';

/** Node rejections that mean "an input is gone": the treasury was spent by another tx. */
export function isStaleInputError(text: string): boolean {
  return /BadInputsUTxO|UnknownInputs|ConflictingInputs|already been spent|All inputs are spent/i.test(text);
}

function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) throw err;
    throw new BadRequestException(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Picks `units` RWA tokens from UTxOs, only of the vault's listed asset names
 * (the validator rejects any other name of the policy entering the treasury).
 * Returns unit -> quantity. Throws when there is not enough.
 */
function pickRwa(
  ev: Evolution,
  utxos: { assets: UTxO['assets'] }[],
  policy: string,
  names: string[],
  units: bigint
): Map<string, bigint> {
  const allowed = new Set(names.map(n => policy + n));
  const picked = new Map<string, bigint>();
  let left = units;
  for (const u of utxos) {
    for (const unit of ev.Assets.getUnits(u.assets)) {
      if (left === 0n) break;
      if (!allowed.has(unit)) continue;
      const have = ev.Assets.getByUnit(u.assets, unit);
      const take = have < left ? have : left;
      if (take <= 0n) continue;
      picked.set(unit, (picked.get(unit) ?? 0n) + take);
      left -= take;
    }
  }
  if (left > 0n)
    throw new BadRequestException(`not enough of the vault RWA: ${units - left} of ${units} units available`);
  return picked;
}
