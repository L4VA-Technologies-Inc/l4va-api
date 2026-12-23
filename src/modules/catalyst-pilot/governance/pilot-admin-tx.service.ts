import { FixedTransaction, PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import {
  Blockfrost,
  Lucid,
  credentialToRewardAddress,
  fromText,
  type LucidEvolution,
  type UTxO,
} from '@lucid-evolution/lucid';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BasketState, VOID, decodeBasketState, encodeBasketState, encodeTreasuryAction } from '../basket/basket.codec';
import { PilotConfigService } from '../pilot-config.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';
import {
  VaultState,
  decodeVaultState,
  encodeSpendAction,
  encodeVaultState,
  fromCborHex,
  toCborHex,
} from '../vault/liquid-vault.codec';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { PilotMarketAction as PilotAction } from './pilot-governance.entities';

export interface SentTx {
  txHash: string;
  validToMs: number;
}

/** Contract fee bounds (liquid_vault.ak min_fee_bps / max_fee_bps). */
export const MAX_FEE_BPS = 500;
/** liquid_vault.ak min_fee_bps (0.3% since v5, M-2). */
export const MIN_FEE_BPS = 30;

/** Contract limits on pauses (liquid_vault.ak). */
export const MAX_PAUSE_MS = 7n * 86_400_000n;
export const PAUSE_COOLDOWN_MS = 86_400_000n;
/** Default pause length when an action does not say. */
export const DEFAULT_PAUSE_HOURS = 72;

export const isPaused = (state: Pick<VaultState, 'pausedUntil'>, nowMs = Date.now()): boolean =>
  state.pausedUntil > BigInt(nowMs);

/**
 * Applies a governance-approved action to the vault datum (pure). `nowMs` is the
 * lower bound of the tx validity window; `upperMs` its upper bound.
 */
export function applyAction<S extends Pick<VaultState, 'pausedUntil' | 'feeBps'>>(
  state: S,
  action: PilotAction,
  nowMs: bigint,
  upperMs: bigint
): S {
  switch (action.type) {
    case 'pause': {
      if (isPaused(state, Number(nowMs))) throw new Error('already paused');
      if (nowMs < state.pausedUntil + PAUSE_COOLDOWN_MS) {
        throw new Error('a new pause needs 24 hours after the previous one ended');
      }
      const hours = BigInt(action.hours ?? DEFAULT_PAUSE_HOURS);
      const until = nowMs + hours * 3_600_000n;
      if (hours <= 0n || until <= upperMs || until > upperMs + MAX_PAUSE_MS) {
        throw new Error('pause must end after the tx window and within 7 days');
      }
      return { ...state, pausedUntil: until };
    }
    case 'unpause':
      // Records when the pause ended (= tx lower bound); 0 would erase the
      // cooldown and the contract refuses it.
      if (!isPaused(state, Number(nowMs))) throw new Error('not paused');
      return { ...state, pausedUntil: nowMs };
    case 'set_fee':
      if (!Number.isInteger(action.feeBps) || action.feeBps < MIN_FEE_BPS || action.feeBps > MAX_FEE_BPS) {
        throw new Error(`fee out of range: ${action.feeBps}`);
      }
      return { ...state, feeBps: BigInt(action.feeBps) };
    case 'rebalance':
      throw new Error('rebalance is not an Admin datum change');
  }
}

/**
 * Executes approved actions with the vault admin key (`Admin` redeemer): the treasury is
 * spent and recreated with the same assets and an updated datum.
 */
@Injectable()
export class PilotAdminTxService {
  private readonly logger = new Logger(PilotAdminTxService.name);

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly config: ConfigService,
    private readonly vault: PilotVaultService
  ) {}

  /** Sends the tx; it is only final once seen on chain before `validToMs`. */
  async execute(v: PilotVaultRef, action: PilotAction): Promise<SentTx> {
    if (action.type === 'rebalance') return this.executeRebalance(v, action);
    if (v.kind === 'basket') {
      return this.executeBasketAdmin(v, action.type, (s, from, to) => applyAction(s, action, from, to));
    }
    // Dedicated key only: no fallback to the platform admin key.
    const sKey = this.config.get<string>('CATALYST_ADMIN_S_KEY');
    const admin = this.config.get<string>('CATALYST_ADMIN_ADDRESS');
    if (!sKey || !admin) throw new Error('CATALYST_ADMIN_S_KEY / CATALYST_ADMIN_ADDRESS not configured');

    const lucid = await this.lucid();
    const hash = v.scriptHash;
    const treasury = await lucid.utxoByUnit(hash + fromText('state'));
    if (!treasury.datum) throw new Error('Treasury has no inline datum');
    const state = decodeVaultState(fromCborHex(treasury.datum));
    // Validity window: the contract reads it for pause limits.
    // Whole seconds: validity bounds become slots (1 s) in the script context,
    // and the contract compares the recorded pause end with them exactly.
    const nowS = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
    const from = nowS - 60_000n;
    const to = nowS + 180_000n;
    const next = applyAction(state, action, from, to);

    const [txHash, index] = v.refScript.split('#');
    const [ref] = await lucid.utxosByOutRef([{ txHash, outputIndex: Number(index) }]);

    // Never spend reference scripts: they are the live validators of the vaults.
    lucid.selectWallet.fromAddress(
      admin,
      (await lucid.utxosAt(admin)).filter(u => !u.scriptRef)
    );
    const tag = this.cfg.messageTag;
    const tx = await lucid
      .newTx()
      .collectFrom([treasury], toCborHex(encodeSpendAction('Admin')))
      .readFrom([ref])
      .pay.ToContract(treasury.address, { kind: 'inline', value: toCborHex(encodeVaultState(next)) }, treasury.assets)
      .addSigner(admin)
      .validFrom(Number(from))
      .validTo(Number(to))
      .attachMetadata(tag.label, { msg: this.cfg.tagMessage(`${v.slug} governance ${action.type}`) })
      .complete();
    const submitted = await (await tx.sign.withPrivateKey(sKey).complete()).submit();
    this.logger.log(`Pilot ${v.slug} admin action ${action.type} submitted ${submitted}`);
    return { txHash: submitted, validToMs: Number(to) };
  }

  /**
   * Basket weight caps (bps of NAV after a purchase, one per asset): configuration the
   * admin sets directly, any value 0..100%, as the Safe does on the RH vaults.
   */
  async setBasketWeightCaps(v: PilotVaultRef, capsPct: number[]): Promise<SentTx> {
    if (v.kind !== 'basket') throw new Error(`${v.slug} is not a basket vault`);
    if (capsPct.length !== v.assets.length || capsPct.some(c => !Number.isFinite(c) || c < 0 || c > 100)) {
      throw new Error(`one cap per asset (${v.assets.length}), each 0..100%`);
    }
    const caps = capsPct.map(c => BigInt(Math.round(c * 100)));
    return this.executeBasketAdmin(v, 'set_weight_caps', s => ({ ...s, maxWeights: caps }));
  }

  /**
   * Basket admin change: the treasury moves next to the admin logic script (zero withdrawal),
   * with the same assets and an updated datum, signed by the vault admin key.
   */
  private async executeBasketAdmin(
    v: PilotVaultRef,
    label: string,
    change: (s: BasketState, from: bigint, to: bigint) => BasketState
  ): Promise<SentTx> {
    const sKey = this.config.get<string>('CATALYST_ADMIN_S_KEY');
    const admin = this.config.get<string>('CATALYST_ADMIN_ADDRESS');
    if (!sKey || !admin) throw new Error('CATALYST_ADMIN_S_KEY / CATALYST_ADMIN_ADDRESS not configured');
    if (!v.basketRefs || !v.basketScripts) throw new Error(`basket ${v.slug}: scripts missing from the registry`);

    const lucid = await this.lucid();
    const treasury = await lucid.utxoByUnit(v.scriptHash + fromText('state'));
    if (!treasury.datum) throw new Error('Treasury has no inline datum');
    const state = decodeBasketState(fromCborHex(treasury.datum));
    // The admin key alone may only start a pause; everything else needs the approver too.
    const approverKey = label === 'pause' ? undefined : this.approverKey(state.approver);
    // Whole seconds: the contract compares the recorded pause end with the slot time exactly.
    const nowS = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
    const from = nowS - 60_000n;
    const to = nowS + 180_000n;
    const next = change(state, from, to);

    const refs: UTxO[] = await lucid.utxosByOutRef(
      (['treasury', 'admin'] as const).map(k => {
        const [txHash, index] = v.basketRefs![k].split('#');
        return { txHash, outputIndex: Number(index) };
      })
    );
    const network = this.cfg.network === 'mainnet' ? 'Mainnet' : 'Preprod';
    const adminScript = credentialToRewardAddress(network, { type: 'Script', hash: v.basketScripts.admin });

    lucid.selectWallet.fromAddress(
      admin,
      (await lucid.utxosAt(admin)).filter(u => !u.scriptRef)
    );
    const tag = this.cfg.messageTag;
    let draft = lucid
      .newTx()
      .collectFrom([treasury], toCborHex(encodeTreasuryAction('UseAdmin')))
      .readFrom(refs)
      .withdraw(adminScript, 0n, toCborHex(VOID))
      .pay.ToContract(treasury.address, { kind: 'inline', value: toCborHex(encodeBasketState(next)) }, treasury.assets)
      .addSigner(admin)
      .validFrom(Number(from))
      .validTo(Number(to))
      .attachMetadata(tag.label, { msg: this.cfg.tagMessage(`${v.slug} admin ${label}`) });
    if (approverKey) draft = draft.addSignerKey(state.approver!);
    const tx = await draft.complete();
    let signing = tx.sign.withPrivateKey(sKey);
    if (approverKey) signing = signing.sign.withPrivateKey(approverKey);
    const submitted = await (await signing.complete()).submit();
    this.logger.log(`Pilot ${v.slug} basket admin ${label} submitted ${submitted}`);
    return { txHash: submitted, validToMs: Number(to) };
  }

  /**
   * Second key of a hardened basket vault (undefined when the vault has none). Preprod only: on
   * mainnet both keys on one server would be one key again, so the approver signs elsewhere.
   */
  private approverKey(approver: string | undefined): string | undefined {
    if (!approver) return undefined;
    if (this.cfg.network === 'mainnet') {
      throw new Error('this vault needs the approver signature, which must not be made on this server');
    }
    const key = this.config.get<string>('CATALYST_APPROVER_S_KEY');
    if (!key) throw new Error('CATALYST_APPROVER_S_KEY not configured');
    if (PrivateKey.from_bech32(key).to_public().hash().to_hex() !== approver) {
      throw new Error("CATALYST_APPROVER_S_KEY is not this vault's approver key");
    }
    return key;
  }

  /**
   * v4 Rebalance: built at the current Pyth mid price, signed by the vault admin
   * and the counterparty (who delivers / takes the RWA and pays the fee), plus the
   * approver on hardened basket vaults.
   */
  private async executeRebalance(
    v: PilotVaultRef,
    action: Extract<PilotAction, { type: 'rebalance' }>
  ): Promise<SentTx> {
    const adminKey = this.config.get<string>('CATALYST_ADMIN_S_KEY');
    const admin = this.config.get<string>('CATALYST_ADMIN_ADDRESS');
    const cpKey = this.config.get<string>('CATALYST_COUNTERPARTY_S_KEY');
    const cp = this.config.get<string>('CATALYST_COUNTERPARTY_ADDRESS');
    if (!adminKey || !admin) throw new Error('CATALYST_ADMIN_S_KEY / CATALYST_ADMIN_ADDRESS not configured');
    if (!cpKey || !cp) throw new Error('CATALYST_COUNTERPARTY_S_KEY / CATALYST_COUNTERPARTY_ADDRESS not configured');

    const approverKey = v.kind === 'basket' ? this.approverKey((await this.vault.readCore(v)).approver) : undefined;

    const built = await this.vault.buildRebalance(v, {
      side: action.side,
      units: BigInt(action.units),
      counterpartyAddress: cp,
      adminAddress: admin,
      spreadBps: BigInt(this.config.get<string>('CATALYST_REBALANCE_SPREAD_BPS') ?? '0'),
      asset: action.asset,
    });
    const tx = FixedTransaction.from_hex(built.txCbor);
    tx.sign_and_add_vkey_signature(PrivateKey.from_bech32(adminKey));
    tx.sign_and_add_vkey_signature(PrivateKey.from_bech32(cpKey));
    if (approverKey) tx.sign_and_add_vkey_signature(PrivateKey.from_bech32(approverKey));
    const hash = await this.vault.submitSigned(tx.to_hex());
    this.logger.log(
      `Pilot ${v.slug} rebalance ${action.side} ${action.units} units for ${built.quote.usdcx} USDCx units submitted ${hash}`
    );
    return { txHash: hash, validToMs: built.validToMs };
  }

  private async lucid(): Promise<LucidEvolution> {
    const network = this.cfg.network === 'mainnet' ? 'Mainnet' : 'Preprod';
    const url = `https://cardano-${network.toLowerCase()}.blockfrost.io/api/v0`;
    const key =
      network === 'Mainnet'
        ? this.config.get<string>('BLOCKFROST_API_KEY_MAINNET') || this.config.get<string>('BLOCKFROST_API_KEY')
        : this.config.get<string>('BLOCKFROST_API_KEY');
    return Lucid(new Blockfrost(url, key), network);
  }
}
