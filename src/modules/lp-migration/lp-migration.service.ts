import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Lucid } from '@lucid-evolution/lucid';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import {
  MINSWAP_V2_BATCHER_FEE,
  MINSWAP_V2_DEPOSIT_METADATA,
  MINSWAP_V2_ORDER_CONFIG,
  MINSWAP_V2_ORDER_DEPOSIT_ADA,
  assetToUnit,
  calculateDeposit,
  decodePoolDatum,
  encodeDepositOrderDatum,
  lpAssetName,
  normalizePair,
  orderAddressFor,
  type MinswapPoolState,
  type MinswapV2Network,
} from './minswap-v2-order';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { createLucidBlockfrostProvider, lucidNetworkFromCardanoEnv } from '@/common/cardano/blockfrost-lucid';
import { Asset } from '@/database/asset.entity';
import { Proposal } from '@/database/proposal.entity';
import { TransactionsService } from '@/modules/vaults/processing-tx/offchain-tx/transactions.service';
import { TreasuryWalletService } from '@/modules/vaults/treasure/treasure-wallet.service';
import { TreasuryExtractionService } from '@/modules/vaults/treasure/treasury-extraction.service';
import { VyfiService } from '@/modules/vyfi/vyfi.service';
import { AssetOriginType, AssetStatus, AssetType } from '@/types/asset.types';
import type { LpMigrationConfig, LpMigrationState } from '@/types/lp-migration.types';
import { TransactionStatus } from '@/types/transaction.types';

/** ADA the treasury keeps for tx fees and change after every order. */
const TREASURY_ADA_BUFFER = 5_000_000n;
/** Rough upper bound of one order tx's fee. */
const ORDER_TX_FEE = 1_000_000n;
const VYFI_ORDER_ADA = 3_900_000n;
/** How long one execution run waits for a DEX to fill an order before handing back to the retry loop. */
const FILL_WAIT_MS = 2 * 60 * 1000;
const FILL_POLL_MS = 20 * 1000;
const DEFAULT_SLIPPAGE_BPS = 100;
/**
 * Same value as PROPOSAL_WAIT_CODE in evm-governance-execution.service (not imported: the governance
 * module imports this one, and a cycle would leave the constant undefined at load time).
 */
const PROPOSAL_WAIT_CODE = 'WAITING_FOR_VAULT_STATE';
/** Largest allowed gap between the Minswap price and the VyFi price of the same pair. */
const MAX_PRICE_DEVIATION_BPS = 500;
/** Asset name of the token that marks a genuine Minswap V2 pool UTxO ("MSP"). */
const MINSWAP_V2_POOL_AUTHEN_NAME = '4d5350';

/**
 * LP_MIGRATION proposals (Cardano): move a vault's liquidity from VyFi pools to Minswap V2.
 *
 *   extract  vault → treasury: the VyFi LP tokens and the tokens to deposit
 *   remove   treasury → VyFi remove-liquidity order per LP; wait until VyFi fills it
 *   deposit  treasury → Minswap V2 deposit order per pool; wait until Minswap fills it
 *   sync     the vault's asset rows follow the treasury balance
 *
 * Each step's tx hash is saved on the proposal before the next one starts, so a re-run (retry,
 * restart) resumes where it stopped and never sends the same order twice. DEX orders are filled
 * by the DEX's batcher, not by us: while one is open, the run returns false and the regular
 * retry loop calls it again later.
 */
@Injectable()
export class LpMigrationService {
  private readonly logger = new Logger(LpMigrationService.name);
  private readonly blockfrost: BlockFrostAPI;
  private readonly isMainnet: boolean;
  private readonly network: MinswapV2Network;

  constructor(
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    private readonly configService: ConfigService,
    private readonly vyfiService: VyfiService,
    private readonly treasuryWalletService: TreasuryWalletService,
    private readonly treasuryExtractionService: TreasuryExtractionService,
    private readonly transactionsService: TransactionsService
  ) {
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
    this.network = this.isMainnet ? 'mainnet' : 'testnet';
    this.blockfrost = createBlockfrostApi(this.configService);
  }

  // ---------------------------------------------------------------------------
  // Creation-time checks
  // ---------------------------------------------------------------------------

  /** Validates and normalizes the request; throws with a user-facing message. */
  async validateConfig(vaultId: string, raw: any): Promise<LpMigrationConfig> {
    const removals = Array.isArray(raw?.vyfiRemovals) ? raw.vyfiRemovals : [];
    const deposits = Array.isArray(raw?.minswapDeposits) ? raw.minswapDeposits : [];
    if (removals.length === 0 && deposits.length === 0) {
      throw new Error('Choose at least one VyFi pool to leave or one Minswap pool to deposit into');
    }
    if (removals.length > 0 && deposits.length > 0) {
      throw new Error('Leaving VyFi pools and depositing into Minswap are separate proposals: choose one');
    }
    const slippageBps = raw?.slippageBps == null ? DEFAULT_SLIPPAGE_BPS : Number(raw.slippageBps);
    if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 2000) {
      throw new Error('Slippage must be between 0.1% and 20%');
    }

    const config: LpMigrationConfig = { vyfiRemovals: [], minswapDeposits: [], slippageBps };

    for (const r of removals) {
      const tokenAUnit = normUnit(r?.tokenAUnit);
      const tokenBUnit = normUnit(r?.tokenBUnit);
      const pool = await this.vyfiService.getPoolByTokens(tokenAUnit, tokenBUnit);
      if (!pool?.lpTokenUnit || !pool.orderAddress) {
        throw new Error(`No VyFi pool found for ${tokenAUnit} / ${tokenBUnit}`);
      }
      if (!(await this.vaultHolds(vaultId, pool.lpTokenUnit))) {
        throw new Error(`The vault holds no LP tokens of the VyFi pool ${tokenAUnit} / ${tokenBUnit}`);
      }
      config.vyfiRemovals.push({ tokenAUnit, tokenBUnit, lpUnit: pool.lpTokenUnit.toLowerCase() });
    }

    for (const d of deposits) {
      const tokenAUnit = normUnit(d?.tokenAUnit);
      const tokenBUnit = normUnit(d?.tokenBUnit);
      if (tokenAUnit === tokenBUnit) throw new Error('A Minswap pool needs two different tokens');
      await this.minswapPool(tokenAUnit, tokenBUnit); // throws when the pool does not exist
      const maxAmountA = optionalAmount(d?.maxAmountA);
      const maxAmountB = optionalAmount(d?.maxAmountB);
      // The treasury's ADA pays for everything else too: never offer all of it by default.
      if ((tokenAUnit === 'lovelace' && !maxAmountA) || (tokenBUnit === 'lovelace' && !maxAmountB)) {
        throw new Error('Set how much ADA (in lovelace) the Minswap deposit may use');
      }
      config.minswapDeposits.push({ tokenAUnit, tokenBUnit, maxAmountA, maxAmountB });
    }
    return config;
  }

  private async vaultHolds(vaultId: string, unit: string): Promise<boolean> {
    const n = await this.assetRepository
      .createQueryBuilder('a')
      .where('a.vault_id = :vaultId', { vaultId })
      .andWhere('a.deleted = false')
      .andWhere('a.status IN (:...st)', { st: [AssetStatus.LOCKED, AssetStatus.EXTRACTED] })
      .andWhere('LOWER(a.policy_id || a.asset_id) = :unit', { unit: unit.toLowerCase() })
      .getCount();
    return n > 0;
  }

  // ---------------------------------------------------------------------------
  // Execution
  // ---------------------------------------------------------------------------

  /** Runs (or resumes) the migration. true = finished; false = waiting or failed, retry later. */
  async execute(proposal: Proposal): Promise<boolean> {
    const config: LpMigrationConfig | undefined = proposal.metadata?.lpMigration;
    if (!config) throw new Error(`Proposal ${proposal.id}: missing lpMigration metadata`);
    const treasuryAddress = proposal.vault?.treasury_wallet?.treasury_address;
    if (!treasuryAddress) throw new Error(`Treasury wallet not configured for vault ${proposal.vaultId}`);

    const state: LpMigrationState = proposal.metadata.lpMigrationState ?? {
      step: 'extract',
      removals: {},
      deposits: {},
    };
    // Re-read before writing: the execution service keeps its own bookkeeping in the same metadata.
    const writeMetadata = async (change: (m: Record<string, any>) => void) => {
      const fresh = await this.proposalRepository.findOne({ where: { id: proposal.id }, select: ['id', 'metadata'] });
      const metadata = { ...(fresh?.metadata ?? proposal.metadata) };
      change(metadata);
      proposal.metadata = metadata as Proposal['metadata'];
      await this.proposalRepository.update({ id: proposal.id }, { metadata: proposal.metadata });
    };
    const save = async (patch: Partial<LpMigrationState> = {}) => {
      Object.assign(state, patch, { updatedAt: new Date().toISOString() });
      await writeMetadata(m => {
        m.lpMigrationState = state;
      });
    };
    // A DEX order still open is not a failure: park the proposal in the execution service's wait
    // state, which re-checks every tick without spending the retry budget (and alerts if it drags on).
    const markWaiting = async (reason: string) => {
      await writeMetadata(m => {
        const previous = m.executionError?.errorCode === PROPOSAL_WAIT_CODE ? m.executionError : undefined;
        m.executionError = {
          message: `Waiting: ${reason}.`,
          reason,
          timestamp: new Date().toISOString(),
          errorCode: PROPOSAL_WAIT_CODE,
          userFriendlyMessage: 'Waiting for the DEX to fill the liquidity order. This can take a while.',
          waitingSince: previous?.waitingSince ?? new Date().toISOString(),
          waitingAlertedAt: previous?.waitingAlertedAt,
        };
        delete m._executionRetry;
      });
    };

    try {
      if (state.step === 'extract') {
        await this.extract(proposal, config, treasuryAddress, state, save);
        await save({ step: 'remove', lastError: undefined });
      }
      if (state.step === 'remove') {
        if (!(await this.removeFromVyfi(proposal, config, treasuryAddress, state, save))) {
          await markWaiting('VyFi has not filled the remove-liquidity order yet');
          return false;
        }
        await save({ step: 'deposit', lastError: undefined });
      }
      if (state.step === 'deposit') {
        if (!(await this.depositToMinswap(proposal, config, treasuryAddress, state, save))) {
          await markWaiting('Minswap has not filled the deposit order yet');
          return false;
        }
        await save({ step: 'sync', lastError: undefined });
      }
      if (state.step === 'sync') {
        await this.syncAssets(proposal.vaultId, config, treasuryAddress);
        await save({ step: 'done', lastError: undefined });
      }
      return state.step === 'done';
    } catch (err) {
      const message = (err as Error).message;
      this.logger.error(`LP migration ${proposal.id} (${state.step}) failed: ${message}`);
      await save({ lastError: message });
      throw err;
    }
  }

  private async extract(
    proposal: Proposal,
    config: LpMigrationConfig,
    treasuryAddress: string,
    state: LpMigrationState,
    save: (p?: Partial<LpMigrationState>) => Promise<void>
  ): Promise<void> {
    if (state.extractTransactionId) {
      // A previous run sent it: only wait for it.
      await this.waitExtraction(state.extractTransactionId, state.extractTxHash);
      return;
    }
    const units = new Set<string>();
    config.vyfiRemovals.forEach(r => units.add(r.lpUnit.toLowerCase()));
    for (const d of config.minswapDeposits) {
      for (const u of [d.tokenAUnit, d.tokenBUnit]) if (u !== 'lovelace') units.add(u.toLowerCase());
    }
    const assets = units.size
      ? await this.assetRepository
          .createQueryBuilder('a')
          .where('a.vault_id = :vaultId', { vaultId: proposal.vaultId })
          .andWhere('a.deleted = false')
          .andWhere('a.status = :st', { st: AssetStatus.LOCKED })
          .andWhere('LOWER(a.policy_id || a.asset_id) IN (:...units)', { units: [...units] })
          .getMany()
      : [];
    if (assets.length === 0) {
      this.logger.log(`LP migration ${proposal.id}: nothing locked in the vault to extract`);
      return;
    }
    const res = await this.treasuryExtractionService.extractAssetsFromVault({
      vaultId: proposal.vaultId,
      assetIds: assets.map(a => a.id),
      treasuryAddress,
      isBurn: false,
      skipOnchain: false,
    });
    await save({ extractTransactionId: res.transactionId, extractTxHash: res.txHash });
    await this.waitExtraction(res.transactionId, res.txHash);
  }

  private async waitExtraction(transactionId: string, txHash?: string): Promise<void> {
    const ok = await this.transactionsService.waitForTransactionStatus(
      transactionId,
      TransactionStatus.confirmed,
      10 * 60 * 1000
    );
    if (!ok) throw new Error(`Extraction tx ${txHash ?? transactionId} not confirmed yet`);
    await sleep(5000);
  }

  private async removeFromVyfi(
    proposal: Proposal,
    config: LpMigrationConfig,
    treasuryAddress: string,
    state: LpMigrationState,
    save: (p?: Partial<LpMigrationState>) => Promise<void>
  ): Promise<boolean> {
    for (const r of config.vyfiRemovals) {
      const key = r.lpUnit;
      let entry = state.removals[key];
      if (!entry) {
        const balances = await this.balances(treasuryAddress);
        const lpAmount = balances.get(r.lpUnit) ?? 0n;
        if (lpAmount === 0n) throw new Error(`Treasury holds no LP ${r.lpUnit}`);
        this.requireAda(balances, VYFI_ORDER_ADA + ORDER_TX_FEE, 'a VyFi remove order');

        const pool = await this.vyfiService.getPoolByTokens(r.tokenAUnit, r.tokenBUnit);
        if (!pool || pool.lpTokenUnit?.toLowerCase() !== r.lpUnit)
          throw new Error(`VyFi pool for ${r.lpUnit} not found`);
        const supply = BigInt((await this.blockfrost.assetsById(r.lpUnit)).quantity);
        const minA = applySlippage((lpAmount * BigInt(pool.reserveA)) / supply, config.slippageBps);
        const minB = applySlippage((lpAmount * BigInt(pool.reserveB)) / supply, config.slippageBps);

        const { privateKey } = await this.treasuryWalletService.getTreasuryWalletPrivateKey(proposal.vaultId);
        const { txHash, outputIndex } = await this.vyfiService.removeLiquidityFromWallet({
          walletAddress: treasuryAddress,
          signingKeyBech32: privateKey.to_bech32(),
          lpTokenUnit: r.lpUnit,
          lpAmount,
          orderAddress: pool.orderAddress,
          minTokenA: minA,
          minTokenB: minB,
        });
        entry = {
          txHash,
          outputIndex,
          lpAmount: lpAmount.toString(),
          minTokenA: minA.toString(),
          minTokenB: minB.toString(),
          status: 'submitted',
        };
        state.removals[key] = entry;
        await save();
      }
      if (entry.status === 'filled') continue;

      const outcome = await this.waitOrderSpent(entry.txHash, entry.outputIndex);
      if (outcome === 'open') {
        await save({ lastError: `Waiting for VyFi to fill order ${entry.txHash}` });
        return false;
      }
      // Spent: filled, or refunded (the LP is back on the treasury).
      const lpBack = (await this.balances(treasuryAddress)).get(r.lpUnit) ?? 0n;
      if (lpBack >= BigInt(entry.lpAmount)) {
        throw new Error(`VyFi returned the LP of order ${entry.txHash} without removing liquidity`);
      }
      entry.status = 'filled';
      await save();
    }
    return true;
  }

  private async depositToMinswap(
    proposal: Proposal,
    config: LpMigrationConfig,
    treasuryAddress: string,
    state: LpMigrationState,
    save: (p?: Partial<LpMigrationState>) => Promise<void>
  ): Promise<boolean> {
    for (const d of config.minswapDeposits) {
      const key = `${d.tokenAUnit}|${d.tokenBUnit}`;
      let entry = state.deposits[key];
      if (!entry) {
        const { pool, lpUnit } = await this.minswapPool(d.tokenAUnit, d.tokenBUnit);
        const balances = await this.balances(treasuryAddress);
        const orderAda = MINSWAP_V2_BATCHER_FEE + MINSWAP_V2_ORDER_DEPOSIT_ADA;
        const reservedAda = orderAda + ORDER_TX_FEE + TREASURY_ADA_BUFFER;

        // Pool order is (A, B); the request may name them either way.
        const unitA = assetToUnit(pool.assetA);
        const unitB = assetToUnit(pool.assetB);
        const capFor = (unit: string): bigint | undefined => {
          const raw = unit === d.tokenAUnit ? d.maxAmountA : d.maxAmountB;
          return raw != null ? BigInt(raw) : undefined;
        };
        const available = (unit: string): bigint => {
          const bal = balances.get(unit) ?? 0n;
          const free = unit === 'lovelace' ? bal - reservedAda : bal;
          const cap = capFor(unit);
          const v = cap != null && cap < free ? cap : free;
          return v > 0n ? v : 0n;
        };
        const wantA = available(unitA);
        const wantB = available(unitB);
        if (wantA === 0n || wantB === 0n) {
          throw new Error(`Treasury lacks ${wantA === 0n ? unitA : unitB} for the Minswap deposit`);
        }
        const dep = calculateDeposit({ amountA: wantA, amountB: wantB, ...pool });
        if (dep.lpAmount <= 0n) throw new Error('Deposit too small for any Minswap LP');
        await this.checkPoolPrice(unitA, unitB, pool, dep.amountA);
        this.requireAda(
          balances,
          orderAda + ORDER_TX_FEE + (unitA === 'lovelace' ? dep.amountA : 0n),
          'a Minswap deposit order'
        );
        const minimumLp = applySlippage(dep.lpAmount, config.slippageBps);

        const datum = encodeDepositOrderDatum({
          senderAddress: treasuryAddress,
          lpAsset: { policyId: MINSWAP_V2_ORDER_CONFIG[this.network].lpPolicyId, tokenName: lpUnit.slice(56) },
          amountA: dep.amountA,
          amountB: dep.amountB,
          minimumLp,
        });
        const value: Record<string, bigint> = { lovelace: orderAda };
        for (const [unit, amt] of [
          [unitA, dep.amountA],
          [unitB, dep.amountB],
        ] as const) {
          value[unit] = (value[unit] ?? 0n) + amt;
        }

        const lpBefore = balances.get(lpUnit) ?? 0n;
        const { privateKey } = await this.treasuryWalletService.getTreasuryWalletPrivateKey(proposal.vaultId);
        const network = lucidNetworkFromCardanoEnv(this.isMainnet);
        const lucid = await Lucid(
          createLucidBlockfrostProvider(this.configService.get<string>('BLOCKFROST_API_KEY'), network),
          network
        );
        lucid.selectWallet.fromAddress(treasuryAddress, await lucid.utxosAt(treasuryAddress));
        const tx = await lucid
          .newTx()
          .pay.ToContract(orderAddressFor(treasuryAddress, this.network), { kind: 'inline', value: datum }, value)
          .attachMetadata(674, { msg: [MINSWAP_V2_DEPOSIT_METADATA] })
          .complete({ changeAddress: treasuryAddress });
        const signed = await tx.sign.withPrivateKey(privateKey.to_bech32()).complete();
        const txHash = await signed.submit();
        this.logger.log(
          `LP migration ${proposal.id}: Minswap deposit ${unitA}=${dep.amountA} ${unitB}=${dep.amountB} ` +
            `minLP=${minimumLp} tx=${txHash}`
        );

        entry = {
          txHash,
          outputIndex: 0,
          lpUnit,
          amountA: dep.amountA.toString(),
          amountB: dep.amountB.toString(),
          minimumLp: minimumLp.toString(),
          lpBefore: lpBefore.toString(),
          status: 'submitted',
        };
        state.deposits[key] = entry;
        await save();
      }
      if (entry.status === 'filled') continue;

      const outcome = await this.waitOrderSpent(entry.txHash, entry.outputIndex);
      if (outcome === 'open') {
        await save({ lastError: `Waiting for Minswap to fill order ${entry.txHash}` });
        return false;
      }
      const lpNow = (await this.balances(treasuryAddress)).get(entry.lpUnit) ?? 0n;
      if (lpNow <= BigInt(entry.lpBefore)) {
        throw new Error(`Minswap refunded deposit order ${entry.txHash} (no LP received)`);
      }
      entry.lpReceived = (lpNow - BigInt(entry.lpBefore)).toString();
      entry.status = 'filled';
      await save();
    }
    return true;
  }

  /**
   * The vault's rows for every unit the migration touched follow the treasury: the old rows are
   * closed as SOLD and one EXTRACTED row per unit carries the treasury balance.
   */
  private async syncAssets(vaultId: string, config: LpMigrationConfig, treasuryAddress: string): Promise<void> {
    const units = new Set<string>();
    config.vyfiRemovals.forEach(r => {
      units.add(r.lpUnit.toLowerCase());
      [r.tokenAUnit, r.tokenBUnit].forEach(u => u !== 'lovelace' && units.add(u.toLowerCase()));
    });
    for (const d of config.minswapDeposits) {
      [d.tokenAUnit, d.tokenBUnit].forEach(u => u !== 'lovelace' && units.add(u.toLowerCase()));
      units.add((await this.minswapPool(d.tokenAUnit, d.tokenBUnit)).lpUnit.toLowerCase());
    }
    const balances = await this.balances(treasuryAddress);

    await this.assetRepository.manager.transaction(async em => {
      for (const unit of units) {
        const rows = await em
          .getRepository(Asset)
          .createQueryBuilder('a')
          .where('a.vault_id = :vaultId', { vaultId })
          .andWhere('a.deleted = false')
          .andWhere('a.status = :st', { st: AssetStatus.EXTRACTED })
          .andWhere('LOWER(a.policy_id || a.asset_id) = :unit', { unit })
          .getMany();
        const template = rows[0];
        if (rows.length) {
          await em.getRepository(Asset).update({ id: In(rows.map(r => r.id)) }, { status: AssetStatus.SOLD });
        }
        const qty = balances.get(unit) ?? 0n;
        if (qty === 0n) continue;
        await em.getRepository(Asset).save(
          em.getRepository(Asset).create({
            vault: { id: vaultId } as any,
            policy_id: unit.slice(0, 56),
            asset_id: unit.slice(56),
            type: AssetType.FT,
            quantity: Number(qty),
            status: AssetStatus.EXTRACTED,
            origin_type: template?.origin_type ?? AssetOriginType.BOUGHT,
            name: template?.name ?? undefined,
            decimals: template?.decimals ?? 0,
            image: template?.image ?? undefined,
          } as Partial<Asset>)
        );
      }
    });
  }

  /**
   * Guards against depositing at a skewed price (a thin or manipulated pool): the Minswap price must
   * be within MAX_PRICE_DEVIATION_BPS of the VyFi pool of the same pair; with no VyFi pool to compare,
   * the deposit may be at most as large as the pool itself, so a nearly empty pool cannot take it.
   */
  private async checkPoolPrice(unitA: string, unitB: string, pool: MinswapPoolState, amountA: bigint): Promise<void> {
    let ref: { a: bigint; b: bigint } | undefined;
    try {
      const vy = await this.vyfiService.getPoolByTokens(unitA, unitB);
      const [first] = (vy?.poolId ?? '').split('/');
      if (vy && BigInt(vy.reserveA) > 0n && BigInt(vy.reserveB) > 0n) {
        const flipped = first !== '' && normUnit(first) !== unitA;
        ref = flipped
          ? { a: BigInt(vy.reserveB), b: BigInt(vy.reserveA) }
          : { a: BigInt(vy.reserveA), b: BigInt(vy.reserveB) };
      }
    } catch (e) {
      this.logger.warn(`No VyFi reference price for ${unitA} / ${unitB}: ${(e as Error).message}`);
    }
    if (ref) {
      // |mB/mA − vB/vA| ≤ dev · vB/vA, in integers: |mB·vA − vB·mA| · 10000 ≤ dev · vB·mA
      const lhs = pool.reserveB * ref.a - ref.b * pool.reserveA;
      const diff = lhs < 0n ? -lhs : lhs;
      if (diff * 10_000n > BigInt(MAX_PRICE_DEVIATION_BPS) * ref.b * pool.reserveA) {
        throw new Error(
          `Minswap price of ${unitA} / ${unitB} is more than ${MAX_PRICE_DEVIATION_BPS / 100}% off the VyFi price`
        );
      }
      return;
    }
    if (amountA > pool.reserveA) {
      throw new Error(`Minswap pool ${unitA} / ${unitB} is shallower than the deposit: set smaller caps`);
    }
  }

  // ---------------------------------------------------------------------------
  // Chain helpers
  // ---------------------------------------------------------------------------

  /** Minswap V2 pool of a pair, read from its pool UTxO. Throws when the pool does not exist. */
  private async minswapPool(unitX: string, unitY: string): Promise<{ pool: MinswapPoolState; lpUnit: string }> {
    const [a, b] = normalizePair(unitX, unitY);
    const cfg = MINSWAP_V2_ORDER_CONFIG[this.network];
    const lpUnit = cfg.lpPolicyId + lpAssetName(a, b);
    let utxos: Awaited<ReturnType<BlockFrostAPI['addressesUtxosAsset']>> = [];
    try {
      utxos = await this.blockfrost.addressesUtxosAsset(cfg.poolScriptHashBech32, lpUnit);
    } catch (e) {
      if ((e as any)?.status_code !== 404) throw e;
    }
    // Anyone can send a UTxO with a made-up datum to the pool address: trust only the one that
    // carries the pool authentication token, and whose datum names this exact pair.
    const authen = cfg.lpPolicyId + MINSWAP_V2_POOL_AUTHEN_NAME;
    const utxo = utxos.find(u => u.inline_datum && u.amount.some(x => x.unit === authen && x.quantity === '1'));
    if (!utxo) throw new Error(`No Minswap V2 pool for ${assetToUnit(a)} / ${assetToUnit(b)}`);
    const pool = decodePoolDatum(utxo.inline_datum);
    if (assetToUnit(pool.assetA) !== assetToUnit(a) || assetToUnit(pool.assetB) !== assetToUnit(b)) {
      throw new Error(`Minswap V2 pool datum does not match ${assetToUnit(a)} / ${assetToUnit(b)}`);
    }
    return { pool, lpUnit };
  }

  private async balances(address: string): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    try {
      const info = await this.blockfrost.addresses(address);
      for (const a of info.amount) out.set(a.unit, BigInt(a.quantity));
    } catch (e) {
      if ((e as any)?.status_code !== 404) throw e;
    }
    return out;
  }

  private requireAda(balances: Map<string, bigint>, needed: bigint, what: string): void {
    const have = balances.get('lovelace') ?? 0n;
    if (have < needed + TREASURY_ADA_BUFFER) {
      throw new Error(
        `Treasury needs at least ${Number(needed + TREASURY_ADA_BUFFER) / 1e6} ADA for ${what}, has ${Number(have) / 1e6}`
      );
    }
  }

  /** Polls until the order output is spent (filled or refunded) or FILL_WAIT_MS passes. */
  private async waitOrderSpent(txHash: string, outputIndex: number): Promise<'spent' | 'open'> {
    const deadline = Date.now() + FILL_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        const utxos = (await this.blockfrost.txsUtxos(txHash)) as any;
        const out = utxos.outputs?.find((o: any) => o.output_index === outputIndex);
        if (out?.consumed_by_tx) return 'spent';
      } catch (e) {
        if ((e as any)?.status_code !== 404) throw e; // 404: order tx not indexed yet
      }
      await sleep(FILL_POLL_MS);
    }
    return 'open';
  }
}

function normUnit(u: unknown): string {
  if (typeof u !== 'string' || u.length === 0) throw new Error('Token unit is required');
  const s = u.trim().toLowerCase();
  if (s === 'lovelace' || s === 'ada') return 'lovelace';
  if (!/^[0-9a-f]{56,120}$/.test(s)) throw new Error(`Invalid token unit ${u}`);
  return s;
}

function optionalAmount(v: unknown): string | undefined {
  if (v == null || v === '') return undefined;
  const s = String(v);
  if (!/^\d+$/.test(s) || BigInt(s) <= 0n)
    throw new Error(`Invalid amount ${s}: use a positive whole number of base units`);
  return s;
}

function applySlippage(amount: bigint, bps: number): bigint {
  return (amount * BigInt(10_000 - bps)) / 10_000n;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
