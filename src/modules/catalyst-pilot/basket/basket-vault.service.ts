import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import { PythPriceService } from '../pyth/pyth-price.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';
import { leanCoinSelection } from '../vault/coin-selection';
import {
  PD,
  RebalanceRules,
  bytes,
  decodePythWithdrawScript,
  encodePythRedeemer,
  fromCborHex,
  plutusAddressToBech32,
  toCborHex,
} from '../vault/liquid-vault.codec';
import { BuyQuote, Frac, RedeemQuote, priceBand, pythPrice } from '../vault/liquid-vault.math';

import {
  BasketState,
  assetUnit,
  decodeBasketState,
  encodeBasketMintAction,
  encodeBasketState,
  encodeRebalanceAction,
  encodeTradeAction,
  encodeTreasuryAction,
  isAdaAsset,
} from './basket.codec';
import {
  BasketRebalanceQuote,
  InKindQuote,
  assetUsd,
  basketNav,
  pegProblem,
  quoteBasketBuy,
  quoteBasketRebalance,
  quoteBasketRedeem,
  quoteInKind,
} from './basket.math';

// Evolution is ESM-only; the attribute lets this CommonJS file import its types.
// prettier-ignore
type Evolution = typeof import('@evolution-sdk/evolution', { with: { 'resolution-mode': 'import' } });
type UTxO = InstanceType<Evolution['UTxO']['UTxO']>;

const STATE_NAME_HEX = Buffer.from('state').toString('hex');
const PYTH_STATE_NAME_HEX = Buffer.from('Pyth State').toString('hex');
const VALIDITY_BACK_MS = 120_000n;
const VALIDITY_FORWARD_MS = 60_000n;
const SAFETY_MS = 5_000n;
const FEE_OUTPUT_LOVELACE = 1_500_000n;
/** An in-kind redeem reads no price, so the user gets time to sign. */
const IN_KIND_VALIDITY_MS = 900_000n;

/** State fields every vault kind has: what governance, holders and the monitor need. */
export interface VaultCore {
  admin: string;
  /** Hardened basket vaults: the second key every rebalance and admin change needs. */
  approver?: string;
  vtName: string;
  vtSupply: bigint;
  pausedUntil: bigint;
  feeBps: bigint;
  rebalance: RebalanceRules;
  lastRebalanceMs: bigint;
  usdcxPolicy: string;
  usdcxName: string;
}

export const coreOfBasket = (s: BasketState): VaultCore => ({
  admin: s.admin,
  approver: s.approver,
  vtName: s.config.vtName,
  vtSupply: s.vtSupply,
  pausedUntil: s.pausedUntil,
  feeBps: s.feeBps,
  rebalance: s.rebalance,
  lastRebalanceMs: s.lastRebalanceMs,
  usdcxPolicy: s.config.usdcxPolicy,
  usdcxName: s.config.usdcxName,
});

export interface BasketAssetView {
  id: string;
  label: string;
  feedId: number;
  /** What the Pyth price is quoted per, e.g. "troy ounce" (gold) or "ADA". */
  feedUnit: string;
  /** Base units held (lovelace for ADA), as a string. */
  units: string;
  priceUsd: number;
  valueUsd: number;
  weightPct: number;
  maxWeightPct: number;
  marketSession?: string;
}

export interface BasketView {
  kind: 'basket';
  scriptHash: string;
  state: BasketState;
  assets: BasketAssetView[];
  usdcxHeld: string;
  stablePct: number;
  navUsd: number;
  vtPriceUsd: number;
  /** Every asset whose market matters is open (the contract rejects closed ones). */
  marketOpen: boolean;
  priceTimestampMs: number;
}

/** What the treasury holds: chain data only, no price. */
interface Holdings {
  ev: Evolution;
  treasury: UTxO;
  state: BasketState;
  held: bigint[];
  usdcxHeld: bigint;
}

interface Snapshot extends Holdings {
  mids: Frac[];
  highs: Frac[];
  lows: Frac[];
  /** USDC/USD band (hardened vaults only). */
  usdc?: { low: Frac; high: Frac };
  sessions: (string | undefined)[];
  bandError?: string;
  marketOpen: boolean;
  priceTsMs: bigint;
  signedUpdateHex: string;
  pythState: UTxO;
  pythWithdrawHash: string;
}

export interface BasketRebalanceParams {
  /** Position of the traded asset in the basket. */
  index: number;
  side: 'buy' | 'sell';
  /** Base units the vault buys or sells (lovelace for ADA). */
  units: bigint;
  counterpartyAddress: string;
  adminAddress: string;
  spreadBps: bigint;
}

/**
 * Basket vault (V6, vault-contract/pilot/validators/basket_vault.ak): reads the treasury,
 * prices every asset with Pyth, builds user-signed buy / redeem txs and admin+counterparty
 * rebalance txs. Every limit the scripts check is checked here first.
 */
@Injectable()
export class BasketVaultService {
  private evolution?: Promise<Evolution>;

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly pyth: PythPriceService
  ) {}

  async readState(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<BasketState> {
    return (await this.readTreasury(v)).state;
  }

  /** Datum and address of the UTxO that holds the state NFT. */
  async readTreasury(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<{ state: BasketState; address: string }> {
    const { ev, treasury, state } = await this.holdings(v);
    return { state, address: ev.Address.toBech32(treasury.address) };
  }

  async readCore(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<VaultCore> {
    return coreOfBasket(await this.readState(v));
  }

  async view(v: PilotVaultRef): Promise<BasketView> {
    const s = await this.snapshot(v);
    const nav = basketNav(s.state.config.assets, s.held, s.mids, s.usdcxHeld);
    const navNum = toNumber(nav);
    const supply = Number(s.state.vtSupply);
    return {
      kind: 'basket',
      scriptHash: v.scriptHash,
      state: s.state,
      assets: s.state.config.assets.map((a, i) => {
        const value = toNumber(assetUsd(s.held[i], a, s.mids[i]));
        return {
          id: v.assets[i]?.id ?? String(i),
          label: v.assets[i]?.label ?? assetUnit(a),
          feedId: Number(a.feed),
          feedUnit: v.assets[i]?.feedUnit ?? '',
          units: s.held[i].toString(),
          priceUsd: toNumber(s.mids[i]),
          valueUsd: value,
          weightPct: navNum > 0 ? (value / navNum) * 100 : 0,
          maxWeightPct: Number(s.state.maxWeights[i]) / 100,
          marketSession: s.sessions[i],
        };
      }),
      usdcxHeld: s.usdcxHeld.toString(),
      stablePct: navNum > 0 ? (Number(s.usdcxHeld) / 1e6 / navNum) * 100 : 0,
      navUsd: navNum,
      vtPriceUsd: supply > 0 ? navNum / supply : 0,
      marketOpen: s.marketOpen,
      priceTimestampMs: Number(s.priceTsMs),
    };
  }

  async buildBuy(
    v: PilotVaultRef,
    userAddress: string,
    depositUnits: bigint
  ): Promise<{ txCbor: string; quote: BuyQuote; priceTimestampMs: number; validToMs: number }> {
    if (depositUnits <= 0n) throw new BadRequestException('deposit must be positive');
    const s = await this.tradableSnapshot(v);
    this.assertPeg(s, true);
    const navHigh = basketNav(s.state.config.assets, s.held, s.highs, s.usdcxHeld);
    const quote = asBadRequest(() => quoteBasketBuy(depositUnits, navHigh, s.state.vtSupply, s.state.feeBps));
    if (quote.vtOut <= 0n) throw new BadRequestException('deposit too small for 1 VT unit');
    const next: BasketState = { ...s.state, vtSupply: s.state.vtSupply + quote.vtOut };
    const { txCbor, validToMs } = await this.buildTrade(v, s, userAddress, {
      action: 'Buy',
      next,
      usdcxDelta: depositUnits,
      vtDelta: quote.vtOut,
      fee: quote.fee,
    });
    return { txCbor, quote, priceTimestampMs: Number(s.priceTsMs), validToMs };
  }

  async buildRedeem(
    v: PilotVaultRef,
    userAddress: string,
    vtIn: bigint
  ): Promise<{ txCbor: string; quote: RedeemQuote; priceTimestampMs: number; validToMs: number }> {
    if (vtIn <= 0n) throw new BadRequestException('amount must be positive');
    const s = await this.tradableSnapshot(v);
    this.assertPeg(s, false);
    const navLow = basketNav(s.state.config.assets, s.held, s.lows, s.usdcxHeld);
    const quote = asBadRequest(() => quoteBasketRedeem(vtIn, navLow, s.state.vtSupply, s.state.feeBps, s.usdcxHeld));
    const next: BasketState = { ...s.state, vtSupply: s.state.vtSupply - vtIn };
    const { txCbor, validToMs } = await this.buildTrade(v, s, userAddress, {
      action: 'Redeem',
      next,
      usdcxDelta: -quote.gross,
      vtDelta: -vtIn,
      fee: quote.fee,
    });
    return { txCbor, quote, priceTimestampMs: Number(s.priceTsMs), validToMs };
  }

  /**
   * Unsigned in-kind redeem: the user burns VT and receives a share of every asset. The way out
   * when Pyth, the gold market or our keys are not available: reads no price and works while paused.
   */
  async buildRedeemInKind(
    v: PilotVaultRef,
    userAddress: string,
    vtIn: bigint
  ): Promise<{ txCbor: string; quote: InKindQuote; validToMs: number }> {
    if (vtIn <= 0n) throw new BadRequestException('amount must be positive');
    const s = await this.holdings(v);
    const { ev, state } = s;
    if (state.approver === undefined) throw new BadRequestException('this vault has no in-kind redeem');
    const quote = asBadRequest(() => quoteInKind(state, vtIn, s.held, s.usdcxHeld));

    const taken: Record<string, bigint> = {};
    const take = (unit: string, units: bigint): void => {
      if (units > 0n) taken[unit] = -units;
    };
    take(state.config.usdcxPolicy + state.config.usdcxName, quote.usdcx);
    state.config.assets.forEach((a, i) => {
      if (!isAdaAsset(a)) take(assetUnit(a), quote.units[i]);
    });
    let treasuryAssets = Object.keys(taken).length
      ? ev.Assets.merge(s.treasury.assets, ev.Assets.fromRecord(taken))
      : s.treasury.assets;
    const ada = state.config.assets.findIndex(isAdaAsset);
    if (ada >= 0) treasuryAssets = ev.Assets.addLovelace(treasuryAssets, -quote.units[ada]);

    const data = this.data(ev);
    const next: BasketState = { ...state, vtSupply: state.vtSupply - vtIn };
    const refs = await this.refUtxos(ev, v, ['mint', 'treasury', 'trade']);
    const tag = this.cfg.messageTag;
    const nowS = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
    const to = nowS + IN_KIND_VALIDITY_MS;
    const built = await this.readClient(ev)
      .withAddress(userAddress)
      .newTx()
      .collectFrom({ inputs: [s.treasury], redeemer: data(encodeTreasuryAction('UseTrade')) })
      .mintAssets({
        assets: ev.Assets.fromRecord({ [v.scriptHash + state.config.vtName]: -vtIn }),
        redeemer: data(encodeBasketMintAction({ type: 'Trade' })),
      })
      .payToAddress({
        address: s.treasury.address,
        assets: treasuryAssets as never,
        datum: new ev.InlineDatum.InlineDatum({ data: data(encodeBasketState(next)) }),
      })
      .readFrom({ referenceInputs: refs })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(this.scripts(v).trade),
        amount: 0n,
        redeemer: data(encodeTradeAction('RedeemInKind')),
      })
      .setValidity({ from: (nowS - VALIDITY_BACK_MS) as never, to: to as never })
      .attachMetadata({
        label: BigInt(tag.label) as never,
        metadata: new Map([['msg', this.cfg.tagMessage()]]) as never,
      })
      .build({ coinSelection: leanCoinSelection(ev.Assets) });
    const unsigned = await built.toTransaction();
    return { txCbor: ev.Transaction.toCBORHex(unsigned), quote, validToMs: Number(to) };
  }

  /** Checks a rebalance against the contract limits at the current mid prices, without building a tx. */
  async previewRebalance(
    v: PilotVaultRef,
    index: number,
    side: 'buy' | 'sell',
    units: bigint,
    spreadBps = 0n
  ): Promise<BasketRebalanceQuote> {
    const s = await this.snapshot(v);
    const r = s.state.rebalance;
    if (BigInt(Date.now()) < s.state.lastRebalanceMs + r.minGapMs) {
      throw new BadRequestException(
        `next rebalance allowed after ${new Date(Number(s.state.lastRebalanceMs + r.minGapMs)).toISOString()}`
      );
    }
    this.assertPeg(s, side === 'sell');
    return this.quote(s, index, side, units, spreadBps);
  }

  /**
   * Unsigned rebalance tx: the treasury swaps `units` of asset `index` for USDCx with the
   * counterparty at the Pyth mid price (+/- spread). The counterparty wallet funds the fee;
   * the admin, the approver (hardened vaults) and the counterparty sign afterwards.
   */
  async buildRebalance(
    v: PilotVaultRef,
    p: BasketRebalanceParams
  ): Promise<{ txCbor: string; quote: BasketRebalanceQuote; priceTimestampMs: number; validToMs: number }> {
    const s = await this.tradableSnapshot(v);
    const { ev, state } = s;
    this.assertPeg(s, p.side === 'sell');
    const quote = this.quote(s, p.index, p.side, p.units, p.spreadBps);
    const rules = state.rebalance;

    const now = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
    const to = min(now + VALIDITY_FORWARD_MS, s.priceTsMs + state.maxAgeMs - SAFETY_MS);
    // Whole seconds: the datum records `from` and the contract compares it with the slot time exactly.
    const fromRaw = max(now - VALIDITY_BACK_MS, to - state.maxValidityMs + SAFETY_MS);
    const from = ((fromRaw + 999n) / 1000n) * 1000n;
    if (to <= now) throw new ServiceUnavailableException('Pyth price too old to build a tx, retry');
    if (from < state.lastRebalanceMs + rules.minGapMs) {
      throw new BadRequestException(
        `next rebalance allowed after ${new Date(Number(state.lastRebalanceMs + rules.minGapMs)).toISOString()}`
      );
    }

    const asset = state.config.assets[p.index];
    const sign = p.side === 'buy' ? 1n : -1n;
    const usdcxUnit = state.config.usdcxPolicy + state.config.usdcxName;
    let treasuryAssets = ev.Assets.merge(
      s.treasury.assets,
      ev.Assets.fromRecord({ [usdcxUnit]: p.side === 'buy' ? -quote.usdcx : quote.usdcx })
    );
    // The counterparty's wallet pays (buy) or receives (sell) the asset through coin selection.
    treasuryAssets = isAdaAsset(asset)
      ? ev.Assets.addLovelace(treasuryAssets, sign * p.units)
      : ev.Assets.merge(treasuryAssets, ev.Assets.fromRecord({ [assetUnit(asset)]: sign * p.units }));

    const data = this.data(ev);
    const refs = await this.refUtxos(ev, v, ['treasury', 'rebalance']);
    const next: BasketState = { ...state, lastRebalanceMs: from };
    const admin = ev.Address.fromBech32(p.adminAddress).paymentCredential;
    if (admin._tag !== 'KeyHash') throw new Error('admin address must be a key address');
    const tag = this.cfg.messageTag;

    let tx = this.readClient(ev)
      .withAddress(p.counterpartyAddress)
      .newTx()
      .collectFrom({ inputs: [s.treasury], redeemer: data(encodeTreasuryAction('UseRebalance')) })
      .payToAddress({
        address: s.treasury.address,
        assets: treasuryAssets as never,
        datum: new ev.InlineDatum.InlineDatum({ data: data(encodeBasketState(next)) }),
      })
      .readFrom({ referenceInputs: [s.pythState, ...refs] })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(this.scripts(v).rebalance),
        amount: 0n,
        redeemer: data(encodeRebalanceAction(p.index)),
      })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(s.pythWithdrawHash),
        amount: 0n,
        redeemer: data(encodePythRedeemer([s.signedUpdateHex])),
      })
      .addSigner({ keyHash: admin as never })
      .setValidity({ from: from as never, to: to as never })
      .attachMetadata({
        label: BigInt(tag.label) as never,
        metadata: new Map([['msg', this.cfg.tagMessage(`rebalance ${p.side} #${p.index}`)]]) as never,
      });
    if (state.approver) tx = tx.addSigner({ keyHash: ev.KeyHash.fromHex(state.approver) as never });
    const built = await tx.build({ coinSelection: leanCoinSelection(ev.Assets) });
    const unsigned = await built.toTransaction();
    return {
      txCbor: ev.Transaction.toCBORHex(unsigned),
      quote,
      priceTimestampMs: Number(s.priceTsMs),
      validToMs: Number(to),
    };
  }

  // -------------------------------------------------------------------------

  /** USDCx must be worth about $1 before the vault takes or pays it (hardened vaults). */
  private assertPeg(s: Snapshot, vaultReceives: boolean): void {
    const problem = s.usdc && pegProblem(s.usdc, vaultReceives);
    if (problem) throw new ServiceUnavailableException(problem);
  }

  private quote(
    s: Snapshot,
    index: number,
    side: 'buy' | 'sell',
    units: bigint,
    spreadBps: bigint
  ): BasketRebalanceQuote {
    const r = s.state.rebalance;
    return asBadRequest(() =>
      quoteBasketRebalance({
        side,
        index,
        units,
        assets: s.state.config.assets,
        held: s.held,
        usdcxHeld: s.usdcxHeld,
        mids: s.mids,
        maxTradeBps: r.maxTradeBps,
        maxSlippageBps: r.maxSlippageBps,
        minReserveBps: r.minReserveBps,
        maxWeightsBps: s.state.maxWeights,
        spreadBps,
      })
    );
  }

  private async buildTrade(
    v: PilotVaultRef,
    s: Snapshot,
    userAddress: string,
    p: { action: 'Buy' | 'Redeem'; next: BasketState; usdcxDelta: bigint; vtDelta: bigint; fee: bigint }
  ): Promise<{ txCbor: string; validToMs: number }> {
    const { ev, state } = s;
    const c = state.config;
    const data = this.data(ev);
    const now = BigInt(Date.now());
    const to = min(now + VALIDITY_FORWARD_MS, s.priceTsMs + state.maxAgeMs - SAFETY_MS);
    const from = max(now - VALIDITY_BACK_MS, to - state.maxValidityMs + SAFETY_MS);
    if (to <= now) throw new ServiceUnavailableException('Pyth price too old to build a tx, retry');

    const treasuryAssets = ev.Assets.merge(
      s.treasury.assets,
      ev.Assets.fromRecord({ [c.usdcxPolicy + c.usdcxName]: p.usdcxDelta })
    );
    const refs = await this.refUtxos(ev, v, ['mint', 'treasury', 'trade']);
    const tag = this.cfg.messageTag;
    let tx = this.readClient(ev)
      .withAddress(userAddress)
      .newTx()
      .collectFrom({ inputs: [s.treasury], redeemer: data(encodeTreasuryAction('UseTrade')) })
      .mintAssets({
        assets: ev.Assets.fromRecord({ [v.scriptHash + c.vtName]: p.vtDelta }),
        redeemer: data(encodeBasketMintAction({ type: 'Trade' })),
      })
      .payToAddress({
        address: s.treasury.address,
        assets: treasuryAssets as never,
        datum: new ev.InlineDatum.InlineDatum({ data: data(encodeBasketState(p.next)) }),
      })
      .readFrom({ referenceInputs: [s.pythState, ...refs] })
      .withdraw({
        stakeCredential: ev.ScriptHash.fromHex(this.scripts(v).trade),
        amount: 0n,
        redeemer: data(encodeTradeAction(p.action)),
      })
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
        address: ev.Address.fromBech32(plutusAddressToBech32(state.feeAddress, this.cfg.network === 'mainnet')),
        assets: ev.Assets.fromRecord({ lovelace: FEE_OUTPUT_LOVELACE, [c.usdcxPolicy + c.usdcxName]: p.fee }),
        // The contract counts only fee outputs tagged with this vault's policy id.
        datum: new ev.InlineDatum.InlineDatum({ data: data(bytes(v.scriptHash)) }),
      });
    }
    const built = await tx.build({ coinSelection: leanCoinSelection(ev.Assets) });
    const unsigned = await built.toTransaction();
    return { txCbor: ev.Transaction.toCBORHex(unsigned), validToMs: Number(to) };
  }

  /** Snapshot for building a trade: refuses while paused, with a bad band or a closed market. */
  private async tradableSnapshot(v: PilotVaultRef): Promise<Snapshot> {
    const s = await this.snapshot(v);
    if (s.state.pausedUntil > BigInt(Date.now()) - 60_000n) {
      throw new BadRequestException(`The vault is paused until ${new Date(Number(s.state.pausedUntil)).toISOString()}`);
    }
    if (s.bandError) throw new ServiceUnavailableException(s.bandError);
    if (!s.marketOpen) {
      throw new ServiceUnavailableException(
        'The market of a basket asset is closed; buy, redeem and rebalance reopen with it'
      );
    }
    return s;
  }

  private async holdings(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<Holdings> {
    const ev = await this.ev();
    const treasury = await this.readClient(ev).getUtxoByUnit(v.scriptHash + STATE_NAME_HEX);
    const state = decodeBasketState(this.inlineDatum(ev, treasury));
    const amount = (unit: string): bigint =>
      ev.Assets.getUnits(treasury.assets).includes(unit) ? ev.Assets.getByUnit(treasury.assets, unit) : 0n;
    return {
      ev,
      treasury,
      state,
      held: state.config.assets.map(a =>
        isAdaAsset(a) ? ev.Assets.lovelaceOf(treasury.assets) : amount(assetUnit(a))
      ),
      usdcxHeld: amount(state.config.usdcxPolicy + state.config.usdcxName),
    };
  }

  private async snapshot(v: PilotVaultRef): Promise<Snapshot> {
    const ev = await this.ev();
    const [holdings, pythState] = await Promise.all([
      this.holdings(v),
      this.readClient(ev).getUtxoByUnit(this.cfg.assets.pythStatePolicy + PYTH_STATE_NAME_HEX),
    ]);
    const { state } = holdings;
    const pythWithdrawHash = decodePythWithdrawScript(this.inlineDatum(ev, pythState));
    const { assets, usdcxFeed } = state.config;

    const feedIds = [...new Set([...assets.map(a => a.feed), ...(usdcxFeed === undefined ? [] : [usdcxFeed])])].map(
      Number
    );
    const latest = await this.pyth.getLatest(feedIds);
    const mids: Frac[] = [];
    const highs: Frac[] = [];
    const lows: Frac[] = [];
    const sessions: (string | undefined)[] = [];
    let bandError: string | undefined;
    let marketOpen = true;
    const bandOf = (feed: bigint): { mid: Frac; high: Frac; low: Frac; marketSession?: string } => {
      const f = latest.feeds.find(x => x.priceFeedId === Number(feed));
      if (!f?.price || f.exponent === undefined) {
        throw new ServiceUnavailableException(`No price from Pyth for feed ${feed}`);
      }
      const raw = BigInt(f.price);
      const mid = pythPrice(raw, f.exponent);
      let band = { mid, high: mid, low: mid };
      try {
        // Zero means "not known" on chain: the hardened contract rejects it.
        if (!f.confidence) throw new Error('Pyth update has no confidence');
        band = priceBand(raw, BigInt(f.confidence), f.exponent);
      } catch (err) {
        bandError ??= err instanceof Error ? err.message : String(err);
      }
      return { ...band, marketSession: f.marketSession };
    };
    for (const a of assets) {
      const band = bandOf(a.feed);
      const session = band.marketSession?.toLowerCase();
      if (a.rejectClosedMarket && (!session || session === 'closed')) marketOpen = false;
      mids.push(band.mid);
      highs.push(band.high);
      lows.push(band.low);
      sessions.push(band.marketSession);
    }
    const usdc = usdcxFeed === undefined ? undefined : bandOf(usdcxFeed);
    return {
      ...holdings,
      mids,
      highs,
      lows,
      usdc,
      sessions,
      bandError,
      marketOpen,
      priceTsMs: latest.timestampUs / 1000n,
      signedUpdateHex: latest.signedUpdateHex,
      pythState,
      pythWithdrawHash,
    };
  }

  private scripts(v: PilotVaultRef): NonNullable<PilotVaultRef['basketScripts']> {
    if (!v.basketScripts) throw new Error(`basket ${v.slug}: script hashes missing from the registry manifest`);
    return v.basketScripts;
  }

  private async refUtxos(
    ev: Evolution,
    v: PilotVaultRef,
    keys: (keyof NonNullable<PilotVaultRef['basketRefs']>)[]
  ): Promise<UTxO[]> {
    if (!v.basketRefs) throw new Error(`basket ${v.slug}: reference scripts missing from the registry manifest`);
    const utxos = await this.readClient(ev).getUtxosByOutRef(
      keys.map(k => {
        const [txHash, index] = v.basketRefs![k].split('#');
        return new ev.TransactionInput.TransactionInput({
          transactionId: ev.TransactionHash.fromHex(txHash),
          index: BigInt(index),
        });
      })
    );
    if (utxos.length !== keys.length || utxos.some(u => !u.scriptRef)) {
      throw new Error(`basket ${v.slug}: a reference script UTxO is missing`);
    }
    return utxos;
  }

  private data(ev: Evolution): (pd: PD) => ReturnType<Evolution['Data']['fromCBORHex']> {
    return pd => ev.Data.fromCBORHex(toCborHex(pd));
  }

  private inlineDatum(ev: Evolution, utxo: UTxO): PD {
    const d = utxo.datumOption;
    if (!d || !ev.DatumOption.isInlineDatum(d)) throw new Error('UTxO has no inline datum');
    return fromCborHex(ev.Data.toCBORHex(d.data));
  }

  private readClient(ev: Evolution): ReturnType<ReturnType<Evolution['Client']['make']>['withKoios']> {
    const chain = this.cfg.network === 'mainnet' ? ev.mainnet : ev.preprod;
    return ev.Client.make(chain).withKoios({ baseUrl: this.cfg.koiosUrl, token: this.cfg.koiosToken });
  }

  private ev(): Promise<Evolution> {
    this.evolution ??= import('@evolution-sdk/evolution');
    return this.evolution;
  }
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const toNumber = (f: Frac): number => Number(f.n) / Number(f.d);

function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) throw err;
    throw new BadRequestException(err instanceof Error ? err.message : String(err));
  }
}
