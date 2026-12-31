/**
 * Deploys a Catalyst pilot basket vault (template V6, vault-contract/pilot/validators/basket_vault.ak).
 *
 *   NETWORK=Preprod ADMIN_ADDRESS=... APPROVER_ADDRESS=... BLOCKFROST_PROJECT_ID=... PYTH_PRO_ACCESS_TOKEN=... \
 *   [ADMIN_S_KEY=...] [APPROVER_S_KEY=...] MANIFEST_NAME=... \
 *   BASKET=gold-ada npx ts-node -r tsconfig-paths/register src/scripts/catalyst-pilot/deploy-basket-vault.ts
 *
 * Steps (each is skipped when the manifest already records it):
 *   1. Preprod only: mint mock tokens for the basket's token assets (admin "all" native policy, the same
 *      policy as the single-asset mocks) and mock USDCx (admin "any" policy).
 *   2. Pick the seed, apply parameters: mint(seed); treasury / trade / rebalance / admin (mint policy id).
 *   3. Publish the five scripts as reference scripts (trade and rebalance alone: ~11 KB each).
 *   4. Register trade / rebalance / admin as stake credentials (Conway reg cert, 2 ADA deposit each:
 *      the treasury requires their zero withdrawal).
 *   5. Init: mint the state NFT + initial VT, lock the starting assets in the treasury with the datum.
 *      INITIAL_VT defaults to the treasury's NAV at the live Pyth prices x 1e6 (1 VT ~ 1 USD).
 *   6. Preprod: fund the rebalance test counterparty (COUNTERPARTY_ADDRESS) with mock tokens, USDCx, ADA.
 *
 * Keys: APPROVER_ADDRESS is the second key (co-signs every rebalance and admin change, can pause alone).
 * It must differ from the admin and signs Init, so a wrong address is caught here. On mainnet FEE_ADDRESS
 * and INITIAL_VT_TO are required and must not belong to the admin or the approver.
 *
 * Starting treasury: <ASSET>_UNITS per asset id (e.g. GOLD_UNITS=10, ADA_UNITS=500 in whole ADA) and
 * USDCX_UNITS (whole USDCx, default 1000). Preprod mock token names: MOCK_<ASSET>_NAME (default
 * Pilot<Asset>, e.g. PilotGold, the mock used by the single-asset gold vault).
 * MAX_WEIGHTS_PCT: weight cap per asset in basket order, e.g. "60,70" (default: the preset, 100% = no cap);
 * the admin can change them after deploy.
 * Optional: FEE_BPS (100), VT_NAME ("TBSKT"), MAX_PRICE_AGE_MS (55000), FEE_ADDRESS, INITIAL_VT_TO,
 * RB_MAX_TRADE_BPS (2500), RB_MAX_SLIPPAGE_BPS (100), RB_MIN_GAP_HOURS (24), RB_MIN_RESERVE_BPS (1000),
 * MANIFEST_NAME (default basket-<basket>-<network>; use a new name for a new contract version),
 * PILOT_BLUEPRINT (../vault-contract/pilot/plutus.json, must match basket-blueprint.json).
 */
import * as fs from 'fs';
import * as path from 'path';

import { fromText } from '@lucid-evolution/lucid';

import * as committedCode from '../../modules/catalyst-pilot/basket/basket-blueprint.json';
import { deployBasketVault, type BasketManifest } from '../../modules/catalyst-pilot/basket/basket-deployer';
import { BASKET_SCRIPTS, basketAssetPresets, basketPreset } from '../../modules/catalyst-pilot/basket/basket-templates';
import { parseNetwork, promptSecret, requireEnv, type CardanoNetwork } from '../cardano/l4va-policy';

const manifestFile = (network: CardanoNetwork, basket: string): string =>
  path.join(
    __dirname,
    'deployments',
    `${process.env.MANIFEST_NAME ?? `basket-${basket}-${network.toLowerCase()}`}.json`
  );

function save(m: BasketManifest): void {
  const file = manifestFile(m.network, m.basket);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...m, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

/** We deploy the committed copy; it must be the code that was built (and tested) in vault-contract. */
function assertBlueprintCurrent(): void {
  const file = process.env.PILOT_BLUEPRINT ?? path.resolve(process.cwd(), '../vault-contract/pilot/plutus.json');
  const built = JSON.parse(fs.readFileSync(file, 'utf8')).validators as {
    title: string;
    compiledCode: string;
  }[];
  for (const title of Object.values(BASKET_SCRIPTS)) {
    if (built.find(v => v.title === title)?.compiledCode !== (committedCode as Record<string, string>)[title]) {
      throw new Error(`${title}: basket-blueprint.json differs from ${file} (update the copy after aiken build)`);
    }
  }
}

/** MAX_WEIGHTS_PCT ("60,70") -> bps, else the preset's caps. */
function maxWeights(preset: bigint[]): bigint[] {
  const raw = process.env.MAX_WEIGHTS_PCT;
  if (!raw) return preset;
  const caps = raw.split(',').map(x => BigInt(Math.round(Number(x.trim()) * 100)));
  if (caps.length !== preset.length || caps.some(c => c < 0n || c > 10_000n)) {
    throw new Error(`MAX_WEIGHTS_PCT needs ${preset.length} values within 0..100`);
  }
  return caps;
}

async function main(): Promise<void> {
  const network = parseNetwork(requireEnv('NETWORK'));
  const admin = requireEnv('ADMIN_ADDRESS');
  const adminSKey = process.env.ADMIN_S_KEY?.trim() || (await promptSecret('ADMIN_S_KEY: '));
  const approver = requireEnv('APPROVER_ADDRESS');
  const approverSKey = process.env.APPROVER_S_KEY?.trim() || (await promptSecret('APPROVER_S_KEY: '));
  const mainnet = network === 'Mainnet';
  const feeAddress = mainnet ? requireEnv('FEE_ADDRESS') : (process.env.FEE_ADDRESS ?? admin);
  const initialVtTo = mainnet ? requireEnv('INITIAL_VT_TO') : (process.env.INITIAL_VT_TO ?? admin);
  assertBlueprintCurrent();
  const basket = basketPreset(process.env.BASKET ?? 'gold-ada');
  const presets = basketAssetPresets(basket);
  const feeBps = BigInt(process.env.FEE_BPS ?? '100');
  if (feeBps < 30n || feeBps > 500n) throw new Error('FEE_BPS outside 30..500');
  const vtName = fromText(process.env.VT_NAME ?? 'TBSKT');

  // Starting units per asset (base units): ADA in lovelace, tokens in token units.
  const startUnits = presets.map(a => {
    const whole = BigInt(process.env[`${a.id.toUpperCase()}_UNITS`] ?? (a.id === 'ada' ? '500' : '10'));
    return a.mainnet?.policyId === '' ? whole * 1_000_000n : whole;
  });
  const usdcxStart = BigInt(process.env.USDCX_UNITS ?? '1000') * 1_000_000n;

  const file = manifestFile(network, basket.id);
  const counterparty = process.env.COUNTERPARTY_ADDRESS;
  const env = process.env;
  const vault = await deployBasketVault({
    network,
    blockfrostKey: requireEnv('BLOCKFROST_PROJECT_ID'),
    pythToken: requireEnv('PYTH_PRO_ACCESS_TOKEN'),
    admin,
    adminSKey,
    approver,
    approverSKey,
    feeAddress,
    initialVtTo,
    basket,
    feeBps,
    vtName,
    startUnits,
    usdcxStart,
    rebalance: {
      maxTradeBps: BigInt(env.RB_MAX_TRADE_BPS ?? '2500'),
      maxSlippageBps: BigInt(env.RB_MAX_SLIPPAGE_BPS ?? '100'),
      minGapMs: BigInt(env.RB_MIN_GAP_HOURS ?? '24') * 3_600_000n,
      minReserveBps: BigInt(env.RB_MIN_RESERVE_BPS ?? '1000'),
    },
    maxPriceAgeMs: BigInt(env.MAX_PRICE_AGE_MS ?? '55000'),
    maxWeights: maxWeights(basket.maxWeightsBps),
    initialVt: env.INITIAL_VT ? BigInt(env.INITIAL_VT) : undefined,
    mockNames: Object.fromEntries(
      basket.assets.flatMap(id => {
        const name = env[`MOCK_${id.toUpperCase()}_NAME`];
        return name ? [[id, name]] : [];
      })
    ),
    counterparty: counterparty
      ? {
          address: counterparty,
          lovelace: BigInt(env.COUNTERPARTY_ADA ?? '500') * 1_000_000n,
          usdcx: BigInt(env.COUNTERPARTY_USDCX ?? '10000') * 1_000_000n,
        }
      : undefined,
    manifest: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { network, basket: basket.id, admin },
    save,
    log: line => console.log(line),
  });

  const register = {
    slug: env.VAULT_SLUG ?? `${basket.id}-${vault.scriptHash.slice(0, 6)}`,
    name: env.VAULT_NAME ?? `${basket.label} basket`,
    strategy: env.VAULT_STRATEGY ?? basket.strategies[0],
    ...vault,
  };
  console.log('\nRegister:');
  console.log(JSON.stringify(register, null, 2));
  console.log(`Manifest: ${file}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
