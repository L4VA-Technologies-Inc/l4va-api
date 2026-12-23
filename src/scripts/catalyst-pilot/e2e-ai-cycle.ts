/**
 * Preprod e2e of the AI governance cycle on the pilot vault (v4):
 *   setup: fund a test holder (tADA + mock USDCx from the admin) and buy VT with it,
 *          so outside holders own enough supply for the AI to run;
 *   cycle: save a mandate -> AI run -> holder votes -> vote closes -> passed trade
 *          executes on chain (Rebalance signed by admin + counterparty).
 *
 * Runs the same services as the API on a minimal Nest context (no global
 * scheduler: no other cron job of the app starts).
 *
 *   STEP=setup|redeem|redeem-in-kind|caps|propose|cycle|settle|all npx ts-node -r tsconfig-paths/register src/scripts/catalyst-pilot/e2e-ai-cycle.ts
 *
 * Env (e.g. from .env.catalyst): DB_*, CATALYST_*, PYTH_PRO_ACCESS_TOKEN, OPENAI_API_KEY,
 * BLOCKFROST_API_KEY, ADMIN_ADDRESS, ADMIN_S_KEY, CATALYST_TEST_HOLDER_ADDRESS / _S_KEY.
 * Optional: HOLDER_BUY_USDCX (500), MANDATE_JSON (overrides the test mandate).
 * The vote is closed early by moving voting_ends_at: TEST SHORTCUT, local DB only.
 */
import * as fs from 'fs';

import {
  Address,
  BaseAddress,
  FixedTransaction,
  PrivateKey,
  RewardAddress,
  TransactionWitnessSet,
  Vkeywitnesses,
  make_vkey_witness,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { Blockfrost, Lucid } from '@lucid-evolution/lucid';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';

import { User } from '../../database/user.entity';
import { macroInputs } from '../../modules/ai-governance/ai-governance.service';
import { RegimeRule } from '../../modules/ai-governance/ai-governance.types';
import { MarketDataService } from '../../modules/ai-governance/market-data.service';
import { regimeOf } from '../../modules/ai-governance/trigger-engine';
import { CatalystPilotModule } from '../../modules/catalyst-pilot/catalyst-pilot.module';
import { PilotAdminTxService } from '../../modules/catalyst-pilot/governance/pilot-admin-tx.service';
import { PilotProposal } from '../../modules/catalyst-pilot/governance/pilot-governance.entities';
import { PilotGovernanceService } from '../../modules/catalyst-pilot/governance/pilot-governance.service';
import { PilotMonitorService } from '../../modules/catalyst-pilot/monitor/pilot-monitor.service';
import { MACRO_FEEDS, STRATEGY_SIGNAL_FEEDS } from '../../modules/catalyst-pilot/pilot.constants';
import { PilotHistoryBackfill } from '../../modules/catalyst-pilot/pyth/pilot-history.backfill';
import { PilotVaultRegistryService } from '../../modules/catalyst-pilot/registry/pilot-vault-registry.service';
import type { PilotVaultRef } from '../../modules/catalyst-pilot/registry/pilot-vault.ref';
import { PilotVaultService } from '../../modules/catalyst-pilot/vault/pilot-vault.service';
import { defaultMandate, rwaAsset } from '../../modules/catalyst-pilot/vault/vault-templates';

const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

// This script is only about the pilot, so its release switch is on unless set explicitly.
process.env.CATALYST_PILOT_ENABLED ??= 'true';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    // Controllers in the module use guards that need JwtService (global in the app).
    JwtModule.register({ global: true, secret: process.env.JWT_SECRET ?? 'e2e-unused' }),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: env('DB_HOST'),
      port: Number(env('DB_PORT')),
      username: env('DB_USERNAME'),
      password: process.env.DB_PASSWORD,
      database: env('DB_NAME'),
      synchronize: false,
      autoLoadEntities: true,
      entities: [__dirname + '/../../database/**/*.entity{.ts,.js}'],
      namingStrategy: new SnakeNamingStrategy(),
    }),
    CatalystPilotModule,
  ],
})
class CycleModule {}

const TEST_MANDATE = {
  objectives: 'Hold the vault RWA priced by Pyth; keep 40-60% of NAV in USDCx so redeems stay liquid.',
  rules: [{ id: 'usdcx-band', type: 'band', minStablePct: 40, maxStablePct: 60, targetStablePct: 50 }],
  permittedActions: ['rebalance', 'pause', 'unpause', 'set_fee'],
  votingHours: 1,
  quorumPct: 10,
  aiEnabled: false,
};

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const BLOCKFROST = 'https://cardano-preprod.blockfrost.io/api/v0';

/** GET with a timeout; undefined when there was no answer (a dropped connection must not hang the wait). */
const bfGet = (path: string): Promise<Response | undefined> =>
  fetch(BLOCKFROST + path, {
    headers: { project_id: env('BLOCKFROST_API_KEY') },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);

/**
 * Waits for a tx. With `validToMs` it answers false once the tx can no longer land: the chain has a
 * block after the end of its validity and the tx is still unknown. The chain decides, not a local
 * timer: the computer may sleep in between.
 */
async function waitTx(hash: string, validToMs?: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    const tip = validToMs === undefined ? undefined : await bfGet('/blocks/latest');
    const tipMs = tip?.ok ? ((await tip.json()) as { time: number }).time * 1000 : 0;
    // Read after the tip, and the indexer gets a minute to catch up, so "unknown" is final.
    const tx = await bfGet(`/txs/${hash}`);
    if (tx?.ok) {
      await sleep(10_000); // address indexes lag a few seconds
      return true;
    }
    if (tx?.status === 404 && validToMs !== undefined && tipMs > validToMs + 60_000) return false;
    await sleep(5_000);
  }
  throw new Error(`tx ${hash} not confirmed: check it on chain before sending again`);
}

/** Sends a holder trade; when it expired unused, builds and sends a new one (3 attempts). */
async function sendTrade(send: () => Promise<{ txHash: string; validToMs: number }>): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { txHash, validToMs } = await send();
    if (await waitTx(txHash, validToMs)) return;
    console.log(`tx ${txHash} expired without a block (attempt ${attempt} of 3)`);
  }
  throw new Error('trade expired 3 times');
}

function witness(txCbor: string, key: PrivateKey): string {
  const tx = FixedTransaction.from_hex(txCbor);
  const vks = Vkeywitnesses.new();
  vks.add(make_vkey_witness(tx.transaction_hash(), key));
  const ws = TransactionWitnessSet.new();
  ws.set_vkeys(vks);
  return ws.to_hex();
}

const stakeOf = (addr: string): string =>
  RewardAddress.new(0, BaseAddress.from_address(Address.from_bech32(addr))!.stake_cred())
    .to_address()
    .to_bech32('stake_test');

async function setup(vault: PilotVaultService, ref: PilotVaultRef): Promise<void> {
  const holder = env('CATALYST_TEST_HOLDER_ADDRESS');
  const usdcxUnit = env('CATALYST_USDCX_POLICY') + env('CATALYST_USDCX_NAME');
  const buy = BigInt(process.env.HOLDER_BUY_USDCX ?? '500') * 1_000_000n;

  const lucid = await Lucid(
    new Blockfrost('https://cardano-preprod.blockfrost.io/api/v0', env('BLOCKFROST_API_KEY')),
    'Preprod'
  );
  const have = (await lucid.utxosAt(holder)).reduce((a, u) => a + (u.assets[usdcxUnit] ?? 0n), 0n);
  if (have < buy + buy / 50n) {
    // Keep the vaults' reference scripts out of coin selection.
    const adminUtxos = (await lucid.utxosAt(env('ADMIN_ADDRESS'))).filter(u => !u.scriptRef);
    lucid.selectWallet.fromAddress(env('ADMIN_ADDRESS'), adminUtxos);
    const tx = await lucid
      .newTx()
      .pay.ToAddress(holder, { lovelace: 30_000_000n, [usdcxUnit]: buy * 2n })
      .complete();
    const hash = await (await tx.sign.withPrivateKey(env('ADMIN_S_KEY')).complete()).submit();
    console.log(`funded holder ${hash}`);
    await waitTx(hash);
  }

  const key = PrivateKey.from_bech32(env('CATALYST_TEST_HOLDER_S_KEY'));
  await sendTrade(async () => {
    const built = await vault.buildBuy(ref, holder, buy);
    const { txHash } = await vault.submit(ref, built.txCbor, witness(built.txCbor, key));
    console.log(`holder buy ${txHash}: ${built.quote.vtOut} VT for ${buy} USDCx units`);
    return { txHash, validToMs: built.validToMs };
  });
}

async function cycle(
  ref: PilotVaultRef,
  gov: PilotGovernanceService,
  users: Repository<User>,
  proposals: Repository<PilotProposal>
): Promise<void> {
  const holder = env('CATALYST_TEST_HOLDER_ADDRESS');
  const stake = stakeOf(holder);
  let user = await users.findOne({ where: { stake_address: stake } });
  user ??= await users.save(users.create({ address: holder, stake_address: stake, name: 'catalyst-e2e-holder' }));

  // Holders own the mandate: with outside VT the change is a proposal they vote on.
  const saved = await gov.saveMandate(
    ref,
    process.env.MANDATE_JSON ? JSON.parse(process.env.MANDATE_JSON) : (TEST_MANDATE as never),
    'e2e',
    'E2E mandate change'
  );
  if (saved.proposal) {
    console.log(`mandate change proposal ${saved.proposal.id} (${saved.proposal.mode}): holder votes yes`);
    await gov.vote(user.id, saved.proposal.id, true);
    await proposals.update(saved.proposal.id, { voting_ends_at: new Date(Date.now() - 1000) });
    await settle(gov, proposals, saved.proposal.id);
  }
  const mandate = await gov.getMandate(ref);
  if (!mandate) throw new Error('no mandate');
  console.log(
    `mandate v${mandate.version} (${mandate.execution}${mandate.execution === 'auto' ? `, veto ${mandate.vetoHours} h` : ''}): ${mandate.rules.map(r => r.id).join(', ')}`
  );

  const run = await gov.aiPropose(ref);
  console.log(`AI: ${run.outcome} - ${run.reason}`);
  if (run.outcome !== 'proposed' || !run.proposalId) return;
  let p = await proposals.findOneByOrFail({ id: run.proposalId });
  console.log(
    `proposal ${p.id}: ${JSON.stringify(p.action)}; outside supply ${p.supply_at_open}, own ${p.own_vt_at_open}`
  );

  if (p.mode === 'vote') {
    p = await gov.vote(user.id, p.id, true);
    console.log(`holder voted yes: yes=${p.yes_weight} of ${p.supply_at_open}`);
  } else {
    console.log(`auto mandate: executes after the veto window unless holders block it (no vote cast)`);
  }

  // TEST SHORTCUT: close the vote / veto window now instead of waiting.
  await proposals.update(p.id, { voting_ends_at: new Date(Date.now() - 1000) });
  await settle(gov, proposals, p.id);
}

/** Runs the governance cron until the proposal is final (executed / failed / expired / rejected). */
async function settle(gov: PilotGovernanceService, proposals: Repository<PilotProposal>, id: string): Promise<void> {
  const deadline = Date.now() + 20 * 60_000;
  let last = '';
  while (Date.now() < deadline) {
    await gov.finalize();
    const p = await proposals.findOneByOrFail({ id });
    const line = `${p.status}${p.execution_tx ? ` tx ${p.execution_tx}` : ''} attempts=${p.execution_attempts}${p.error ? ` (${p.error})` : ''}`;
    if (line !== last) console.log(`proposal ${id}: ${line}`);
    last = line;
    if (['executed', 'failed', 'expired', 'rejected'].includes(p.status)) return;
    await sleep(30_000);
  }
  throw new Error('proposal not final after 20 minutes');
}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(CycleModule, { logger: ['error', 'warn', 'log'] });
  try {
    if (process.env.STEP === 'macro-backfill') {
      // Stored history for the regime rules (macro signals, each live vault's strategy signals
      // and vault feeds); DAYS default 35.
      const live = await app.get(PilotVaultRegistryService).live();
      const feeds: number[] = [...MACRO_FEEDS];
      for (const v of live) feeds.push(v.asset.feedId, ...(STRATEGY_SIGNAL_FEEDS[v.strategy] ?? []));
      const r = await app.get(PilotHistoryBackfill).backfill([...new Set(feeds)], Number(process.env.DAYS ?? 35));
      console.log(JSON.stringify(r, null, 2));
      // What each regime strategy's default rule would decide today on this history.
      const regimes: [string, RegimeRule, string][] = [
        ['macro', defaultMandate('macro_rotation', rwaAsset('gold')).rules![0] as RegimeRule, 'pyth:346'],
        ['risk', defaultMandate('risk_rotation', rwaAsset('ada')).rules![0] as RegimeRule, 'pyth:16'],
      ];
      for (const [label, rule, feed] of regimes) {
        const view = await app.get(MarketDataService).view(feed, 0, [], Date.now(), macroInputs([rule]));
        console.log(`${label} regime today:`, JSON.stringify(regimeOf(rule, view)));
      }
      return;
    }
    if (process.env.STEP === 'health') {
      // Runs the monitor once (Slack alerts follow the usual env rules).
      console.log(JSON.stringify(await app.get(PilotMonitorService).check(), null, 2));
      return;
    }
    if (process.env.STEP === 'register') {
      // REGISTER_JSON = file with the JSON printed by deploy-pilot-vault.ts (same checks as the admin API).
      const body = JSON.parse(fs.readFileSync(env('REGISTER_JSON'), 'utf8'));
      const v = await app.get(PilotVaultRegistryService).register(body);
      const m = await app.get(PilotGovernanceService).ensureDefaultMandate(v);
      console.log(`registered ${v.slug} (${v.scriptHash}); default mandate v${m?.version ?? '-'}`);
      return;
    }
    const vault = app.get(PilotVaultService);
    // The vault must be registered (POST /catalyst-pilot/admin/vaults); VAULT = its slug.
    const ref = await app.get(PilotVaultRegistryService).get(env('VAULT'));
    const show = async (label: string): Promise<void> => {
      const v = await vault.viewAny(ref);
      const stable = Number(v.usdcxHeld) / 1e6;
      const held =
        'kind' in v
          ? v.assets.map(a => `${a.id}=${a.units} (${a.weightPct.toFixed(1)}%)`).join(' ')
          : `rwa=${v.rwaUnits}`;
      const session = 'kind' in v ? (v.marketOpen ? 'open' : 'closed') : v.marketSession;
      console.log(
        `${label}: ${held} usdcx=${stable.toFixed(2)} (${((stable / v.navUsd) * 100).toFixed(1)}% of NAV) ` +
          `nav=$${v.navUsd.toFixed(2)} supply=${v.state.vtSupply} lastRebalance=${v.state.lastRebalanceMs} session=${session}`
      );
    };
    const step = process.env.STEP ?? 'all';
    await show('start');
    if (step === 'setup' || step === 'all') {
      await setup(vault, ref);
      await show('after setup');
    }
    if (step === 'caps') {
      // Basket weight caps, CAPS_PCT="60,70" (admin config, any 0..100%).
      const caps = env('CAPS_PCT').split(',').map(Number);
      const sent = await app.get(PilotAdminTxService).setBasketWeightCaps(ref, caps);
      console.log(`weight caps ${caps.join('/')}%: ${sent.txHash}`);
      await waitTx(sent.txHash);
      await show('after caps');
    }
    if (step === 'redeem' || step === 'redeem-in-kind') {
      // The test holder burns REDEEM_VT (base units, default 10% of what it holds) for USDCx, or for its
      // share of every asset (basket vaults with an approver; needs no price, works while paused).
      const holder = env('CATALYST_TEST_HOLDER_ADDRESS');
      const lucid = await Lucid(
        new Blockfrost('https://cardano-preprod.blockfrost.io/api/v0', env('BLOCKFROST_API_KEY')),
        'Preprod'
      );
      const vtUnit = ref.scriptHash + (await vault.readCore(ref)).vtName;
      const own = (await lucid.utxosAt(holder)).reduce((a, u) => a + (u.assets[vtUnit] ?? 0n), 0n);
      const vt = process.env.REDEEM_VT ? BigInt(process.env.REDEEM_VT) : own / 10n;
      if (vt <= 0n || vt > own) throw new Error(`holder has ${own} VT, cannot redeem ${vt}`);
      const key = PrivateKey.from_bech32(env('CATALYST_TEST_HOLDER_S_KEY'));
      await sendTrade(async () => {
        if (step === 'redeem') {
          const built = await vault.buildRedeem(ref, holder, vt);
          const { txHash } = await vault.submit(ref, built.txCbor, witness(built.txCbor, key));
          console.log(`holder redeem ${txHash}: ${vt} VT for ${built.quote.net} USDCx units (fee ${built.quote.fee})`);
          return { txHash, validToMs: built.validToMs };
        }
        const built = await vault.buildRedeemInKind(ref, holder, vt);
        const { txHash } = await vault.submit(ref, built.txCbor, witness(built.txCbor, key));
        console.log(
          `holder in-kind redeem ${txHash}: ${vt} VT for units [${built.quote.units.join(', ')}] + ${built.quote.usdcx} USDCx units`
        );
        return { txHash, validToMs: built.validToMs };
      });
      await show('after redeem');
    }
    if (step === 'settle') {
      const proposals = app.get<Repository<PilotProposal>>(getRepositoryToken(PilotProposal));
      const open = await proposals.findOne({ where: { status: 'submitted' }, order: { created_at: 'DESC' } });
      if (!open) throw new Error('no submitted proposal to settle');
      await settle(app.get(PilotGovernanceService), proposals, open.id);
      await show('end');
    }
    if (step === 'propose') {
      // ACTION_JSON = a PilotAction; in an `auto` mandate it runs after the veto window (no vote).
      const gov = app.get(PilotGovernanceService);
      const proposals = app.get<Repository<PilotProposal>>(getRepositoryToken(PilotProposal));
      const p = await gov.adminPropose(ref, JSON.parse(env('ACTION_JSON')), 'E2E admin action');
      console.log(
        `proposal ${p.id}: ${JSON.stringify(p.action)} mode=${p.mode} ends ${p.voting_ends_at.toISOString()}`
      );
      await proposals.update(p.id, { voting_ends_at: new Date(Date.now() - 1000) }); // TEST SHORTCUT
      await settle(gov, proposals, p.id);
      await show('end');
    }
    if (step === 'cycle' || step === 'all') {
      await cycle(
        ref,
        app.get(PilotGovernanceService),
        app.get(getRepositoryToken(User)),
        app.get(getRepositoryToken(PilotProposal))
      );
      await show('end');
    }
  } finally {
    await app.close();
  }
}

main().catch(e => {
  console.error('E2E FAILED:', e?.response?.message ?? e?.message ?? e);
  process.exit(1);
});
