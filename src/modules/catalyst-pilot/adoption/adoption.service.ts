import { Injectable, Logger } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import { PILOT_TARGETS } from '../pilot.constants';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';

import {
  IntegrationReport,
  PilotTx,
  VaultAdoptionRow,
  buildReport,
  combinedFraction,
  vaultBreakdown,
} from './adoption.calc';
import { Footprint, KoiosTxInfo, toPilotTx } from './koios-mapping';

export interface AdoptionReport {
  network: string;
  generatedAt: string;
  windowEpochs: number[];
  oracle: IntegrationReport;
  stablecoin: IntegrationReport;
  /** §8 fraction across both integrations, weighted by declared targets. */
  combinedFraction: number;
  /** Combined counted fees (a tx counting for both is counted once), for the kicker. */
  combinedFeesAda: number;
  /** Per vault, before program caps (informational). */
  vaults: (VaultAdoptionRow & { slug: string | null; name: string | null })[];
}

const TX_INFO_BATCH = 50;
const KOIOS_PAGE = 1000;

/** Reads footprint txs from Koios and applies the Catalyst counting rules. */
@Injectable()
export class AdoptionService {
  private readonly logger = new Logger(AdoptionService.name);

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly registry: PilotVaultRegistryService
  ) {}

  /** Declared footprint: env list (legacy / extra ids) plus every vault the factory ever registered. */
  async footprint(): Promise<{ scriptHashes: string[]; addresses: string[] }> {
    const fromRegistry = await this.registry.footprint();
    return {
      scriptHashes: [...new Set([...this.cfg.footprintScriptHashes, ...fromRegistry.scriptHashes])],
      addresses: [...new Set([...this.cfg.footprintAddresses, ...fromRegistry.addresses])],
    };
  }

  async report(): Promise<AdoptionReport> {
    const txs = await this.loadFootprintTxs();
    const start = this.cfg.windowStartEpoch;
    const end = this.cfg.windowEndEpoch;
    const windowEpochs = start ? range(start, end) : [];
    const own = new Set(this.cfg.ownStakeKeys);

    const oracle = buildReport({
      txs,
      integration: 'oracle',
      ownWallets: own,
      target: PILOT_TARGETS.oracle,
      windowEpochs,
    });
    const stablecoin = buildReport({
      txs,
      integration: 'stablecoin',
      ownWallets: own,
      target: PILOT_TARGETS.stablecoin,
      windowEpochs,
    });

    const combinedFeesAda =
      txs
        .filter(t => t.runsDeclaredScript && (t.consumesPyth || t.movesUsdcx))
        .filter(t => t.payers.length > 0 && !t.payers.some(p => own.has(p)))
        .reduce((a, t) => a + t.feeLovelace, 0) / 1_000_000;

    return {
      network: this.cfg.network,
      generatedAt: new Date().toISOString(),
      windowEpochs,
      oracle,
      stablecoin,
      combinedFraction: combinedFraction([
        { fraction: oracle.fraction, target: PILOT_TARGETS.oracle.target },
        { fraction: stablecoin.fraction, target: PILOT_TARGETS.stablecoin.target },
      ]),
      combinedFeesAda,
      vaults: await this.byVault(txs, own),
    };
  }

  private async byVault(txs: PilotTx[], own: Set<string>): Promise<AdoptionReport['vaults']> {
    const declared = await this.footprint();
    const names = new Map((await this.registry.list(true)).map(v => [v.scriptHash, v]));
    return vaultBreakdown(txs, declared.scriptHashes, own).map(r => ({
      ...r,
      slug: names.get(r.scriptHash)?.slug ?? null,
      name: names.get(r.scriptHash)?.name ?? null,
    }));
  }

  async loadFootprintTxs(): Promise<PilotTx[]> {
    const declared = await this.footprint();
    const addresses = declared.addresses;
    if (addresses.length === 0) return [];
    // Koios (PostgREST) returns at most 1000 rows per call: page through.
    const list: { tx_hash: string }[] = [];
    for (let offset = 0; ; offset += KOIOS_PAGE) {
      const page = await this.koios<{ tx_hash: string }[]>(`/address_txs?offset=${offset}&limit=${KOIOS_PAGE}`, {
        _addresses: addresses,
      });
      list.push(...page);
      if (page.length < KOIOS_PAGE) break;
    }
    const hashes = [...new Set(list.map(t => t.tx_hash))];

    const fp: Footprint = {
      scriptHashes: new Set(declared.scriptHashes),
      pythStatePolicy: this.cfg.assets.pythStatePolicy,
      usdcxPolicy: this.cfg.assets.usdcxPolicy,
      usdcxAssetName: this.cfg.assets.usdcxAssetName,
    };

    const out: PilotTx[] = [];
    for (let i = 0; i < hashes.length; i += TX_INFO_BATCH) {
      const info = await this.koios<KoiosTxInfo[]>('/tx_info', {
        _tx_hashes: hashes.slice(i, i + TX_INFO_BATCH),
        _inputs: true,
        _metadata: false,
        _assets: true,
        _withdrawals: true,
        _certs: false,
        _scripts: true,
        _bytecode: false,
      });
      out.push(...info.map(t => toPilotTx(t, fp)));
    }
    this.logger.log(`Loaded ${out.length} footprint txs`);
    return out;
  }

  private async koios<T>(path: string, body: unknown): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const token = this.cfg.koiosToken;
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(this.cfg.koiosUrl + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Koios ${path} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }
}

function range(a: number, b: number): number[] {
  return a > b ? [] : [...Array(b - a + 1)].map((_, i) => a + i);
}
