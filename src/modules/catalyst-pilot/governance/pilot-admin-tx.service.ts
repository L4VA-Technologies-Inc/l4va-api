import { Blockfrost, Lucid, fromText, type LucidEvolution } from '@lucid-evolution/lucid';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PilotConfigService } from '../pilot-config.service';
import {
  VaultState,
  decodeVaultState,
  encodeSpendAction,
  encodeVaultState,
  fromCborHex,
  toCborHex,
} from '../vault/liquid-vault.codec';

import { PilotAction } from './pilot-governance.entities';

/** Contract cap (liquid_vault.ak max_fee_bps). */
export const MAX_FEE_BPS = 500;

/** Applies a governance-approved action to the vault datum (pure). */
export function applyAction(state: VaultState, action: PilotAction): VaultState {
  switch (action.type) {
    case 'pause':
      return { ...state, paused: true };
    case 'unpause':
      return { ...state, paused: false };
    case 'set_fee':
      if (!Number.isInteger(action.feeBps) || action.feeBps < 0 || action.feeBps > MAX_FEE_BPS) {
        throw new Error(`fee out of range: ${action.feeBps}`);
      }
      return { ...state, feeBps: BigInt(action.feeBps) };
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
    private readonly config: ConfigService
  ) {}

  async execute(action: PilotAction): Promise<string> {
    const sKey = this.config.get<string>('CATALYST_ADMIN_S_KEY') || this.config.get<string>('ADMIN_S_KEY');
    const admin = this.config.get<string>('CATALYST_ADMIN_ADDRESS') || this.config.get<string>('ADMIN_ADDRESS');
    if (!sKey || !admin) throw new Error('CATALYST_ADMIN_S_KEY / CATALYST_ADMIN_ADDRESS not configured');

    const lucid = await this.lucid();
    const hash = this.cfg.vaultScriptHash;
    const treasury = await lucid.utxoByUnit(hash + fromText('state'));
    if (!treasury.datum) throw new Error('Treasury has no inline datum');
    const state = decodeVaultState(fromCborHex(treasury.datum));
    const next = applyAction(state, action);

    const [txHash, index] = this.cfg.vaultRefScript.split('#');
    const [ref] = await lucid.utxosByOutRef([{ txHash, outputIndex: Number(index) }]);

    lucid.selectWallet.fromAddress(admin, await lucid.utxosAt(admin));
    const tag = this.cfg.messageTag;
    const tx = await lucid
      .newTx()
      .collectFrom([treasury], toCborHex(encodeSpendAction('Admin')))
      .readFrom([ref])
      .pay.ToContract(treasury.address, { kind: 'inline', value: toCborHex(encodeVaultState(next)) }, treasury.assets)
      .addSigner(admin)
      .attachMetadata(tag.label, { msg: [`${tag.value} governance ${action.type}`] })
      .complete();
    const submitted = await (await tx.sign.withPrivateKey(sKey).complete()).submit();
    this.logger.log(`Pilot admin action ${action.type} submitted ${submitted}`);
    return submitted;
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
