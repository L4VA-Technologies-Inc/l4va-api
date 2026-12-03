import { FixedTransaction, TransactionWitnessSet } from '@emurgo/cardano-serialization-lib-nodejs';
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import { PythPriceService } from '../pyth/pyth-price.service';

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
import { BuyQuote, Frac, RedeemQuote, navUsd, priceBand, pythPrice, quoteBuy, quoteRedeem } from './liquid-vault.math';

// Evolution is ESM-only; the attribute lets this CommonJS file import its types.
// prettier-ignore
type Evolution = typeof import('@evolution-sdk/evolution', { with: { 'resolution-mode': 'import' } });
type UTxO = InstanceType<Evolution['UTxO']['UTxO']>;

const STATE_NAME_HEX = Buffer.from('state').toString('hex');
const PYTH_STATE_NAME_HEX = Buffer.from('Pyth State').toString('hex');
/** Keep the tx window inside the validator caps with some slack. */
const VALIDITY_BACK_MS = 30_000n;
const VALIDITY_FORWARD_MS = 60_000n;
const SAFETY_MS = 5_000n;
/** Indexer lag allowance before an unseen tx past its validity window is called expired. */
const EXPIRY_MARGIN_MS = 60_000;
const FEE_OUTPUT_LOVELACE = 1_500_000n;

export interface VaultView {
  scriptHash: string;
  state: VaultState;
  silverUnits: string;
  usdcxHeld: string;
  xagUsd: number;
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

interface Snapshot {
  ev: Evolution;
  treasury: UTxO;
  state: VaultState;
  silverUnits: bigint;
  usdcxHeld: bigint;
  xag: Frac;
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
    private readonly pyth: PythPriceService
  ) {}

  async view(): Promise<VaultView> {
    const s = await this.snapshot();
    const supply = Number(s.state.vtSupply);
    const nav = toNumber(s.nav);
    return {
      scriptHash: this.cfg.vaultScriptHash,
      state: s.state,
      silverUnits: s.silverUnits.toString(),
      usdcxHeld: s.usdcxHeld.toString(),
      xagUsd: toNumber(s.xag),
      navUsd: nav,
      vtPriceUsd: supply > 0 ? nav / supply : 0,
      marketSession: s.marketSession,
      priceTimestampMs: Number(s.priceTsMs),
    };
  }

  async buildBuy(userAddress: string, depositUnits: bigint): Promise<BuiltTx<BuyQuote>> {
    if (depositUnits <= 0n) throw new BadRequestException('deposit must be positive');
    const s = await this.tradableSnapshot();
    const quote = asBadRequest(() => quoteBuy(depositUnits, s.navBuy, s.state.vtSupply, s.state.feeBps));
    if (quote.vtOut <= 0n) throw new BadRequestException('deposit too small for 1 VT unit');

    const next: VaultState = { ...s.state, vtSupply: s.state.vtSupply + quote.vtOut };
    const treasuryAssets = this.addUsdcx(s.ev, s.treasury.assets, s.state, depositUnits);
    const { txCbor, validToMs } = await this.build(s, userAddress, {
      action: 'Buy',
      next,
      treasuryAssets,
      vtDelta: quote.vtOut,
      fee: quote.fee,
    });
    return { txCbor, quote, priceTimestampMs: Number(s.priceTsMs), validToMs };
  }

  async buildRedeem(userAddress: string, vtIn: bigint): Promise<BuiltTx<RedeemQuote>> {
    if (vtIn <= 0n) throw new BadRequestException('amount must be positive');
    const s = await this.tradableSnapshot();
    const quote = asBadRequest(() => quoteRedeem(vtIn, s.navRedeem, s.state.vtSupply, s.state.feeBps, s.usdcxHeld));

    const next: VaultState = { ...s.state, vtSupply: s.state.vtSupply - vtIn };
    const treasuryAssets = this.addUsdcx(s.ev, s.treasury.assets, s.state, -quote.gross);
    const { txCbor, validToMs } = await this.build(s, userAddress, {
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
  async submit(txCbor: string, witnessHex: string): Promise<{ txHash: string }> {
    const tx = asBadRequest(() => FixedTransaction.from_hex(txCbor));
    const mint = tx.body().mint();
    const ours =
      mint?.keys().len() &&
      [...Array(mint.keys().len()).keys()].some(i => mint.keys().get(i).to_hex() === this.cfg.vaultScriptHash);
    if (!ours) throw new BadRequestException('Not a pilot vault transaction');

    const vkeys = asBadRequest(() => TransactionWitnessSet.from_hex(witnessHex)).vkeys();
    if (!vkeys || vkeys.len() === 0) throw new BadRequestException('Missing wallet signature');
    for (let i = 0; i < vkeys.len(); i++) tx.add_vkey_witness(vkeys.get(i));

    const headers: Record<string, string> = { 'Content-Type': 'application/cbor' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(`${this.cfg.koiosUrl}/submittx`, {
      method: 'POST',
      headers,
      body: Buffer.from(tx.to_hex(), 'hex'),
    });
    const text = await res.text();
    if (!res.ok) {
      this.logger.warn(`Pilot tx submit failed: ${res.status} ${text}`);
      throw new BadRequestException(`Submit failed: ${text.slice(0, 300)}`);
    }
    const txHash = tx.transaction_hash().to_hex();
    this.logger.log(`Pilot vault tx submitted ${txHash}`);
    return { txHash };
  }

  /**
   * On-chain status of a submitted pilot tx. `expired` = not on chain and its validity
   * window has passed (plus a margin for indexer lag), so it can never land: safe to rebuild.
   */
  async txStatus(txHash: string, validToMs: number): Promise<{ status: PilotTxStatus }> {
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new BadRequestException('bad tx hash');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(`${this.cfg.koiosUrl}/tx_status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ _tx_hashes: [txHash] }),
    });
    if (!res.ok) throw new ServiceUnavailableException(`tx status lookup failed: ${res.status}`);
    const [row] = (await res.json()) as { num_confirmations: number | null }[];
    if (row?.num_confirmations && row.num_confirmations > 0) return { status: 'confirmed' };
    const expired = Number.isFinite(validToMs) && validToMs > 0 && Date.now() > validToMs + EXPIRY_MARGIN_MS;
    return { status: expired ? 'expired' : 'pending' };
  }

  // -------------------------------------------------------------------------

  private async build(
    s: Snapshot,
    userAddress: string,
    p: { action: 'Buy' | 'Redeem'; next: VaultState; treasuryAssets: unknown; vtDelta: bigint; fee: bigint }
  ): Promise<{ txCbor: string; validToMs: number }> {
    const { ev } = s;
    const data = (pd: PD): ReturnType<Evolution['Data']['fromCBORHex']> => ev.Data.fromCBORHex(toCborHex(pd));
    const hash = this.cfg.vaultScriptHash;
    const refScript = await this.refScriptUtxo(ev);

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
        metadata: new Map([['msg', [tag.value]]]) as never,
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

    const built = await tx.build();
    const unsigned = await built.toTransaction();
    return { txCbor: ev.Transaction.toCBORHex(unsigned), validToMs: Number(to) };
  }

  /** Treasury datum only (no price): for governance, which must work at weekends too. */
  async readState(): Promise<VaultState> {
    const ev = await this.ev();
    const treasury = await this.readClient(ev).getUtxoByUnit(this.cfg.vaultScriptHash + STATE_NAME_HEX);
    return decodeVaultState(this.inlineDatum(ev, treasury));
  }

  /** Snapshot for building a trade: refuses while paused or the silver market is closed. */
  private async tradableSnapshot(): Promise<Snapshot> {
    const s = await this.snapshot();
    if (s.state.pausedUntil > BigInt(Date.now()) - 60_000n) {
      throw new BadRequestException(`The vault is paused until ${new Date(Number(s.state.pausedUntil)).toISOString()}`);
    }
    if (s.bandError) throw new ServiceUnavailableException(s.bandError);
    const session = s.marketSession?.toLowerCase();
    if (s.state.rules.rejectClosedMarket && (!session || session === 'closed')) {
      throw new ServiceUnavailableException('The silver market is closed; buy and redeem reopen with the market');
    }
    return s;
  }

  private async snapshot(): Promise<Snapshot> {
    const ev = await this.ev();
    const client = this.readClient(ev);
    const hash = this.cfg.vaultScriptHash;

    const [treasury, pythState] = await Promise.all([
      client.getUtxoByUnit(hash + STATE_NAME_HEX),
      client.getUtxoByUnit(this.cfg.assets.pythStatePolicy + PYTH_STATE_NAME_HEX),
    ]);
    const state = decodeVaultState(this.inlineDatum(ev, treasury));
    const pythWithdrawHash = decodePythWithdrawScript(this.inlineDatum(ev, pythState));

    const latest = await this.pyth.getLatest([Number(state.xagFeed)]);
    const feed = latest.feeds.find(f => f.priceFeedId === Number(state.xagFeed));
    if (!feed?.price || feed.exponent === undefined) throw new ServiceUnavailableException('No silver price from Pyth');

    const units = ev.Assets.getUnits(treasury.assets);
    const silverUnits = units
      .filter(u => u.startsWith(state.silverPolicy))
      .reduce((acc, u) => acc + ev.Assets.getByUnit(treasury.assets, u), 0n);
    const usdcxHeld = ev.Assets.getByUnit(treasury.assets, state.usdcxPolicy + state.usdcxName);
    const raw = BigInt(feed.price);
    const conf = feed.confidence === undefined ? undefined : BigInt(feed.confidence);
    const navWith = (px: Frac): Frac =>
      navUsd({ silverUnits, ozNum: state.ozNum, ozDen: state.ozDen, xagUsd: px, usdcxHeld });
    const xag = pythPrice(raw, feed.exponent);
    let band = { mid: xag, high: xag, low: xag };
    let bandError: string | undefined;
    try {
      if (conf === undefined) throw new Error('Pyth update has no confidence');
      band = priceBand(raw, conf, feed.exponent);
    } catch (err) {
      bandError = err instanceof Error ? err.message : String(err);
    }
    const nav = navWith(xag);

    return {
      ev,
      treasury,
      state,
      silverUnits,
      usdcxHeld,
      xag,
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

  private async refScriptUtxo(ev: Evolution): Promise<UTxO> {
    const [txHash, index] = this.cfg.vaultRefScript.split('#');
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

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const toNumber = (f: Frac): number => Number(f.n) / Number(f.d);

/** Plain Errors from maths / CBOR parsing are client errors here. */
function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) throw err;
    throw new BadRequestException(err instanceof Error ? err.message : String(err));
  }
}
