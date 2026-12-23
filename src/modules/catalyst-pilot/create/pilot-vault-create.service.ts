import { fromText } from '@lucid-evolution/lucid';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';

import { BasketManifest, deployBasketVault } from '../basket/basket-deployer';
import { BASKET_MAX_ASSETS, BASKET_MIN_STABLE_PCT, assetName } from '../basket/basket-templates';
import { PilotGovernanceService } from '../governance/pilot-governance.service';
import { PilotConfigService } from '../pilot-config.service';
import { PythPriceService } from '../pyth/pyth-price.service';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';
import { RWA_ASSETS } from '../vault/vault-templates';

import {
  CREATE_LIMITS,
  CheckedCreateVault,
  CreateVaultInput,
  REGIME_NAMES,
  checkCreateVault,
} from './create-vault.input';
import { PilotVaultDeploy, PilotVaultDeployStatus } from './pilot-vault-deploy.entity';

/** A running deploy writes at least this often (the longest wait for one tx is 8 min). */
const STALE_MS = 10 * 60_000;

/** ADA a new vault takes from the admin wallet besides its own: contract scripts ~145, stake 6, fees, funding. */
const DEPLOY_ADA = 185;
/** ADA that has to stay in an output with tokens. */
const TOKEN_OUTPUT_ADA = 5;

const STEPS = [
  'Prepare tokens',
  'Publish contract 1 of 3',
  'Publish contract 2 of 3',
  'Publish contract 3 of 3',
  'Register scripts',
  'Create the vault',
  'Fund test trading',
  'Add to the site',
] as const;

export interface DeployView {
  id: string;
  name: string;
  status: PilotVaultDeployStatus;
  steps: string[];
  /** Finished steps. */
  done: number;
  error: string | null;
  slug: string | null;
  createdBy: string;
  createdAt: Date;
  /** A failed (or abandoned) deploy goes on from its last finished step. */
  canContinue: boolean;
}

/** Finished steps by manifest. Pure. */
export function stepsDone(m: Partial<BasketManifest>, status: PilotVaultDeployStatus): number {
  if (status === 'done') return STEPS.length;
  const passed = [
    m.usdcxPolicy,
    m.refs?.mint,
    m.refs?.trade,
    m.refs?.rebalance,
    m.registerTx,
    m.initTx,
    m.counterpartyTx,
  ];
  const first = passed.findIndex(x => !x);
  return first === -1 ? passed.length : first;
}

interface AddressUtxo {
  amount: { unit: string; quantity: string }[];
  reference_script_hash: string | null;
}

/** ADA a deploy can spend: contract scripts stay, and outputs with tokens keep their minimum. Pure. */
export function spendableAda(utxos: AddressUtxo[]): number {
  const free = utxos
    .filter(u => !u.reference_script_hash)
    .map(u => {
      const ada = Number(u.amount.find(a => a.unit === 'lovelace')?.quantity ?? 0) / 1e6;
      return u.amount.length === 1 ? ada : Math.max(0, ada - TOKEN_OUTPUT_ADA);
    });
  return Math.floor(free.reduce((a, b) => a + b, 0));
}

/** ADA the admin wallet needs for this vault; without ADA in the basket the treasury still holds 5. Pure. */
export const neededAda = (amounts: Record<string, number>): number => DEPLOY_ADA + (amounts.ada ?? 5);

/**
 * Creates vaults from the admin form. Preprod only: it signs with the admin and the approver key on
 * one server, which would defeat the two-key rule for real money.
 */
@Injectable()
export class PilotVaultCreateService {
  private readonly logger = new Logger(PilotVaultCreateService.name);

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly config: ConfigService,
    private readonly pyth: PythPriceService,
    private readonly registry: PilotVaultRegistryService,
    private readonly gov: PilotGovernanceService,
    @InjectRepository(PilotVaultDeploy) private readonly deploys: Repository<PilotVaultDeploy>
  ) {}

  /** Why the form can not create vaults here, or null. */
  unavailable(): string | null {
    if (this.cfg.network === 'mainnet') return 'On mainnet the two keys must sign separately: use the deploy script';
    try {
      this.keys();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** What the form offers: assets with live prices, limits. */
  async options(): Promise<Record<string, unknown>> {
    const assets = Object.values(RWA_ASSETS);
    const unavailable = this.unavailable();
    const [prices, adaFree] = await Promise.all([
      this.pyth.getDisplayPrices(assets.map(a => a.feedId)).catch(() => []),
      unavailable ? null : this.adaFree().catch(() => null),
    ]);
    return {
      network: this.cfg.network,
      unavailable,
      wallet: unavailable ? null : { address: this.keys().admin, adaFree, adaPerVault: DEPLOY_ADA },
      regimes: REGIME_NAMES,
      minStablePct: BASKET_MIN_STABLE_PCT,
      maxAssets: BASKET_MAX_ASSETS,
      limits: CREATE_LIMITS,
      assets: assets.map(a => {
        const price = prices.find(p => p.feedId === a.feedId)?.price;
        const isAda = a.mainnet?.policyId === '';
        // What one typed unit is: 1 ADA, 1 g of gold (31.1035 per ounce), 1 oz of silver.
        const perUnit = isAda ? 1 : Number(a.unitNum) / Number(a.unitDen);
        return {
          id: a.id,
          name: assetName(a.id),
          unit: isAda ? 'ADA' : a.unitNum === a.unitDen ? 'oz' : 'g',
          usdPerUnit: price === undefined ? null : price * perUnit,
          mainnetReady: a.dueDiligence === 'done' && !!a.mainnet,
        };
      }),
    };
  }

  async list(): Promise<DeployView[]> {
    return (await this.deploys.find({ order: { created_at: 'DESC' }, take: 10 })).map(d => this.view(d));
  }

  async get(id: string): Promise<DeployView> {
    return this.view(await this.row(id));
  }

  async create(raw: CreateVaultInput, by: string): Promise<DeployView> {
    this.assertAvailable();
    const checked = this.check(raw);
    if (await this.registry.exists(checked.slug))
      throw new BadRequestException('a vault with this name already exists');
    // Half a deploy costs money too: check the wallet before the first transaction.
    const [free, need] = [await this.adaFree(), neededAda(checked.input.amounts)];
    if (free < need) {
      throw new BadRequestException(
        `the project wallet has ${free} ADA free, this vault needs ${need}: top up ${this.keys().admin}`
      );
    }
    await this.releaseStale();
    const row = this.deploys.create({
      input: checked.input as unknown as Record<string, unknown>,
      manifest: { network: 'Preprod', basket: checked.basket.id, admin: this.keys().admin },
      status: 'running',
      created_by: by,
    });
    const saved = await this.claim(() => this.deploys.save(row));
    this.start(saved, checked);
    return this.view(saved);
  }

  /** Goes on with a deploy that stopped; finished steps are not repeated. */
  async resume(id: string): Promise<DeployView> {
    this.assertAvailable();
    await this.releaseStale();
    const row = await this.row(id);
    if (row.status !== 'failed') throw new ConflictException(`this deploy is ${row.status}`);
    const checked = this.check(row.input as unknown as CreateVaultInput);
    const r = await this.claim(() => this.deploys.update({ id, status: 'failed' }, { status: 'running', error: null }));
    if (!r.affected) throw new ConflictException('this deploy was already continued');
    const fresh = await this.row(id);
    this.start(fresh, checked);
    return this.view(fresh);
  }

  private async adaFree(): Promise<number> {
    const { admin, blockfrostKey } = this.keys();
    const utxos: AddressUtxo[] = [];
    for (let page = 1; ; page++) {
      const res = await fetch(
        `https://cardano-preprod.blockfrost.io/api/v0/addresses/${admin}/utxos?count=100&page=${page}`,
        { headers: { project_id: blockfrostKey }, signal: AbortSignal.timeout(10_000) }
      );
      if (!res.ok) throw new ServiceUnavailableException('the project wallet could not be read, try again');
      const batch = (await res.json()) as AddressUtxo[];
      utxos.push(...batch);
      if (batch.length < 100) return spendableAda(utxos);
    }
  }

  private start(row: PilotVaultDeploy, checked: CheckedCreateVault): void {
    void this.run(row, checked).catch(async err => {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
      this.logger.error(`Vault create ${row.id} (${checked.slug}) stopped: ${message}`);
      await this.deploys
        .update(row.id, { status: 'failed', error: message })
        .catch(e => this.logger.error(`Vault create ${row.id}: status not saved: ${e}`));
    });
  }

  private async run(row: PilotVaultDeploy, c: CheckedCreateVault): Promise<void> {
    const k = this.keys();
    const manifest = row.manifest as unknown as BasketManifest;
    const deployed = await deployBasketVault({
      network: 'Preprod',
      ...k,
      // Preprod only: fees and the first tokens go to the admin wallet, as in the deploy script.
      feeAddress: k.admin,
      initialVtTo: k.admin,
      basket: c.basket,
      feeBps: c.feeBps,
      vtName: fromText(c.input.ticker),
      startUnits: c.startUnits,
      usdcxStart: c.usdcxStart,
      rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
      maxPriceAgeMs: 55_000n,
      // 1 mock token = 1 g, as in the first basket vault.
      mockNames: { gold: 'PilotGoldG' },
      counterparty: { address: k.counterparty, lovelace: 5_000_000n, usdcx: 10_000_000_000n },
      manifest,
      save: async m => {
        await this.deploys.update(row.id, { manifest: { ...m } as never });
      },
      log: line => this.logger.log(`Vault create ${c.slug}: ${line.trim()}`),
    });
    // The treasury read (Koios) can lag the chain for a while.
    for (let attempt = 1; ; attempt++) {
      try {
        const v = await this.registry.register({
          ...deployed,
          slug: c.slug,
          name: c.input.name,
          strategy: c.basket.strategies[0],
          manifest: { ...deployed.manifest, basket: { assets: c.input.assets, weights: c.input.weights } },
        });
        await this.gov.ensureDefaultMandate(v);
        break;
      } catch (err) {
        // Registered by an earlier run that stopped before the mandate.
        const known = await this.registry.findByScriptHash(deployed.scriptHash);
        if (known) {
          await this.gov.ensureDefaultMandate(known);
          break;
        }
        if (attempt >= 6) throw err;
        await new Promise(r => setTimeout(r, 15_000));
      }
    }
    await this.deploys.update(row.id, { status: 'done', slug: c.slug, error: null });
    this.logger.log(`Vault create ${c.slug}: done (${deployed.scriptHash})`);
  }

  private check(raw: CreateVaultInput): CheckedCreateVault {
    try {
      return checkCreateVault(raw);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  private assertAvailable(): void {
    const why = this.unavailable();
    if (why) throw new BadRequestException(why);
  }

  /** The database lets one deploy run at a time (partial unique index). */
  private async claim<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictException('another vault is being created: wait until it is ready');
      }
      throw err;
    }
  }

  /** A server restart leaves its deploy "running" with no one working on it. */
  private async releaseStale(): Promise<void> {
    await this.deploys.update(
      { status: 'running', updated_at: LessThan(new Date(Date.now() - STALE_MS)) },
      { status: 'failed', error: 'the server restarted: press Continue' }
    );
  }

  private async row(id: string): Promise<PilotVaultDeploy> {
    const row = await this.deploys.findOne({ where: { id } });
    if (!row) throw new NotFoundException('deploy not found');
    return row;
  }

  private view(d: PilotVaultDeploy): DeployView {
    const stale = d.status === 'running' && Date.now() - new Date(d.updated_at).getTime() > STALE_MS;
    const status = stale ? 'failed' : d.status;
    return {
      id: d.id,
      name: (d.input as unknown as CreateVaultInput).name,
      status,
      steps: [...STEPS],
      done: stepsDone(d.manifest as Partial<BasketManifest>, d.status),
      error: stale ? 'the server restarted: press Continue' : d.error,
      slug: d.slug,
      createdBy: d.created_by,
      createdAt: d.created_at,
      canContinue: status === 'failed',
    };
  }

  private keys(): {
    blockfrostKey: string;
    pythToken: string;
    admin: string;
    adminSKey: string;
    approver: string;
    approverSKey: string;
    counterparty: string;
  } {
    const need = (k: string): string => {
      const v = this.config.get<string>(k);
      if (!v) throw new Error(`${k} is not configured on this server`);
      return v;
    };
    return {
      blockfrostKey: need('BLOCKFROST_API_KEY'),
      pythToken: need('PYTH_PRO_ACCESS_TOKEN'),
      admin: need('CATALYST_ADMIN_ADDRESS'),
      adminSKey: need('CATALYST_ADMIN_S_KEY'),
      approver: need('CATALYST_APPROVER_ADDRESS'),
      approverSKey: need('CATALYST_APPROVER_S_KEY'),
      counterparty: need('CATALYST_COUNTERPARTY_ADDRESS'),
    };
  }
}
