import { Buffer } from 'buffer';

import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Address, FixedTransaction, PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { Blockfrost, Lucid } from '@lucid-evolution/lucid';
import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { firstValueFrom } from 'rxjs';
import { Repository } from 'typeorm';

import { BlockchainService } from '../vaults/processing-tx/onchain/blockchain.service';
import { MissingUtxoException } from '../vaults/processing-tx/onchain/exceptions/utxo-missing.exception';
import { getAddressFromHash, getUtxosExtract } from '../vaults/processing-tx/onchain/utils/lib';

import { cardanoApiBaseUrl, createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { Claim } from '@/database/claim.entity';
import { Transaction } from '@/database/transaction.entity';
import { Vault } from '@/database/vault.entity';
import { ClaimStatus, ClaimType } from '@/types/claim.types';
import { TransactionStatus, TransactionType } from '@/types/transaction.types';

/**
 * Thrown when the VyFi API itself is unreachable or returns a gateway error (502/503/504/429,
 * network error, timeout). Distinct from "pool does not exist" so callers never confuse an
 * outage with a missing pool.
 */
export class VyfiApiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VyfiApiUnavailableError';
  }
}

const VYFI_TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const VYFI_TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN']);
const VYFI_RETRY_DELAY_MS = 1_000;
/** After a confirmed outage, skip VyFi calls for this long so one pricing pass does not hammer a dead API. */
const VYFI_OUTAGE_COOLDOWN_MS = 2 * 60 * 1_000;

function isTransientVyfiError(error: any): boolean {
  const status = error?.response?.status;
  if (status !== undefined) return VYFI_TRANSIENT_HTTP_STATUSES.has(status);
  return VYFI_TRANSIENT_NETWORK_CODES.has(error?.code);
}

/**
 * Pool configuration stored as stringified JSON in VyFiPoolData.json field
 * Parse with: JSON.parse(poolData.json) as VyFiPoolConfig
 */
export interface VyFiPoolConfig {
  bAsset: {
    tokenName: string;
    currencySymbol: string;
  };
  mainNFT: {
    tokenName: string;
    currencySymbol: string;
  };
  operatorToken: {
    tokenName: string;
    currencySymbol: string;
  };
  lpTokenName: {
    unTokenName: string;
  };
  aAsset: {
    tokenName: string;
    currencySymbol: string;
  };
  feesSettings: {
    barFee: number;
    processFee: number;
    liqFee: number;
  };
  stakeKey: string;
}

/**
 * VyFi pool data returned by /lp endpoint
 */
export interface VyFiPoolData {
  unitsPair: string;
  poolValidatorUtxoAddress: string;
  'lpPolicyId-assetId': string;
  json: string; // Stringified VyFiPoolConfig
  pair: string;
  isLive: boolean;
  orderValidatorUtxoAddress: string;
  tokenAQuantity: number;
  tokenAQuantityBarFee: number;
  tokenBQuantity: number;
  tokenBQuantityBarFee: number;
  lpQuantity: number;
}

// Constants for VyFi pool creation
const VYFI_CONSTANTS = {
  PROCESSING_FEE: 1_900_000, // 1.9 ADA in lovelace
  MIN_POOL_ADA: 2_000_000, // 2 ADA in lovelace
  MIN_RETURN_ADA: 2_000_000, // 2 ADA in lovelace
  TOTAL_REQUIRED_ADA: 5_900_000, // 5.9 ADA in lovelace
  MIN_REMOVAL_LP_ADA: 3_900_000, // 3.9 ADA in lovelace (fee + return minimum for remove/zap operations)
  MIN_ZAP_ADA: 3_900_000, // 3.9 ADA minimum for ZAP operations (same as removal)
  METADATA_LABEL: '53554741',
};

@Injectable()
export class VyfiService {
  private readonly logger = new Logger(VyfiService.name);
  private vyfiUnavailableUntil = 0;
  private readonly vyfiApiUrl = 'https://api-v3.vyfi.io';
  private readonly adminSKey: string;
  private readonly adminAddress: string;
  private readonly adminHash: string;
  private readonly blockfrost: BlockFrostAPI;
  private readonly poolAddress: string;
  private readonly isMainnet: boolean;
  private readonly networkId: number;

  constructor(
    @InjectRepository(Claim)
    private claimRepository: Repository<Claim>,
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    @InjectRepository(Vault)
    private vaultRepository: Repository<Vault>,
    private readonly httpService: HttpService,
    private readonly blockchainService: BlockchainService,
    private readonly configService: ConfigService
  ) {
    this.adminSKey = this.configService.get<string>('ADMIN_S_KEY');
    this.adminAddress = this.configService.get<string>('ADMIN_ADDRESS');
    this.adminHash = this.configService.get<string>('ADMIN_KEY_HASH');
    this.poolAddress = this.configService.get<string>('POOL_ADDRESS');
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
    this.networkId = Number(this.configService.get<string>('NETWORK_ID')) || 0;
    this.blockfrost = createBlockfrostApi(this.configService);

    // Warn if POOL_ADDRESS is not configured (required for LP creation)
    if (!this.poolAddress) {
      this.logger.warn('POOL_ADDRESS environment variable is not set - LP creation will fail');
    }
  }

  async checkPool({ tokenAUnit, tokenBUnit }: { tokenAUnit: string; tokenBUnit: string }): Promise<
    | {
        exists: boolean;
        data: VyFiPoolData[];
        error?: undefined;
      }
    | {
        exists: boolean;
        data?: undefined;
        error: string;
      }
  > {
    const url = `${this.vyfiApiUrl}/lp`;
    const queryParams = new URLSearchParams({
      networkId: this.networkId.toString(),
      tokenAUnit,
      tokenBUnit,
      v2: 'true',
    });

    if (Date.now() < this.vyfiUnavailableUntil) {
      throw new VyfiApiUnavailableError('VyFi API unavailable (recent outage, cooling down)');
    }

    const requestUrl = `${url}?${queryParams.toString()}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await firstValueFrom(this.httpService.get(requestUrl));
        return {
          exists: true,
          data: response.data,
        };
      } catch (error) {
        if (error.response?.status === 500 || error.response?.status === 404) {
          return {
            exists: false,
            error: 'Pool does not exist',
          };
        }
        if (!isTransientVyfiError(error)) {
          throw new Error(`Failed to check VyFi pool: ${error.message}`);
        }
        if (attempt === 1) {
          await new Promise(resolve => setTimeout(resolve, VYFI_RETRY_DELAY_MS));
          continue;
        }
        // Concurrent callers may all hit this; only the first one logs.
        if (Date.now() >= this.vyfiUnavailableUntil) {
          this.logger.warn(
            `VyFi API unavailable (${error.message}); pausing VyFi lookups for ${VYFI_OUTAGE_COOLDOWN_MS / 1000}s`
          );
        }
        this.vyfiUnavailableUntil = Date.now() + VYFI_OUTAGE_COOLDOWN_MS;
        throw new VyfiApiUnavailableError(`VyFi API unavailable: ${error.message}`);
      }
    }
  }

  async getPoolInfo(poolId: string): Promise<any> {
    try {
      const response = await firstValueFrom(this.httpService.get(`${this.vyfiApiUrl}/pool/${poolId}`));
      return response.data;
    } catch (error) {
      throw new Error(`Failed to get VyFi pool info: ${error.message}`);
    }
  }

  /**
   * Get pool data by LP token unit.
   *
   * Note: VyFi API doesn't currently provide a reverse-lookup endpoint for LP token units,
   * so this method returns null for now.
   *
   * @param lpTokenUnit - Full LP token unit (policyId + assetName in hex)
   * @returns VyFi pool data or null (always null until reverse lookup is implemented)
   */
  async getPoolByLpToken(lpTokenUnit: string): Promise<VyFiPoolData | null> {
    try {
      // Extract policy and asset from full unit
      const policyId = lpTokenUnit.substring(0, 56);
      const assetName = lpTokenUnit.substring(56);
      const lpTokenIdentifier = `${policyId}-${assetName}`;

      // VyFi doesn't have a direct endpoint for LP token lookup
      // We need to try to parse the asset name to extract token pair
      // Asset name format: "VyFi_VLRM/ORACLE_LP" or similar
      // But we can also use the checkPool endpoint by iterating through possible pairs
      // For now, let's use a more direct approach - query VyFi's all pools endpoint if available
      // Or we can check if the LP token identifier matches

      this.logger.debug(`Looking up VyFi pool for LP token: ${lpTokenIdentifier}`);

      // Try to decode the asset name to get token pair hints
      // Asset name is in hex, decode it
      const decodedAssetName = Buffer.from(assetName, 'hex').toString('utf8');
      this.logger.debug(`Decoded LP token name: ${decodedAssetName}`);

      // The problem is we need to know the token pair to query VyFi
      // VyFi doesn't have a reverse lookup endpoint
      // For now, return null and let caller handle it differently
      // In the future, could implement a cache or registry of known pools

      return null;
    } catch (error) {
      this.logger.error(`Failed to get pool by LP token: ${error.message}`);
      return null;
    }
  }

  /**
   * Get VyFi pool data directly from API by token units
   * This method returns the raw VyFi pool data with quantities in base units
   * @param tokenAUnit - First token unit (hex)
   * @param tokenBUnit - Second token unit (hex or 'lovelace' for ADA)
   * @returns Raw VyFi pool data with quantities or null
   */
  async getVyFiPoolData(tokenAUnit: string, tokenBUnit: string = 'lovelace'): Promise<VyFiPoolData | null> {
    try {
      const poolCheck = await this.checkPool({
        tokenAUnit,
        tokenBUnit,
      });

      if (!poolCheck.exists || !poolCheck.data) {
        return null;
      }

      // VyFi API returns an array, get the first pool
      const poolData: VyFiPoolData | undefined = Array.isArray(poolCheck.data) ? poolCheck.data[0] : poolCheck.data;

      return poolData || null;
    } catch (error) {
      if (error instanceof VyfiApiUnavailableError) throw error;
      this.logger.error(`Failed to get VyFi pool data: ${error.message}`);
      return null;
    }
  }

  /**
   * Get pool info by token pair
   * Returns pool data including pool validator address, order validator address, LP token unit, and reserves
   */
  async getPoolByTokens(
    tokenAUnit: string,
    tokenBUnit: string = 'lovelace'
  ): Promise<{
    poolId: string;
    poolAddress: string;
    orderAddress: string;
    lpTokenUnit: string;
    reserveA: string;
    reserveB: string;
    tokenAUnit: string;
    tokenBUnit: string;
  } | null> {
    try {
      const poolCheck = await this.checkPool({
        tokenAUnit,
        tokenBUnit,
      });

      if (!poolCheck.exists || !poolCheck.data) {
        return null;
      }

      // VyFi API returns an array, get the first pool
      const poolData: VyFiPoolData | undefined = Array.isArray(poolCheck.data) ? poolCheck.data[0] : poolCheck.data;

      if (!poolData) {
        return null;
      }

      // Extract LP token policy and asset from "policyId-assetId" format
      const lpTokenParts = poolData['lpPolicyId-assetId']?.split('-') || [];
      const lpTokenUnit = lpTokenParts.length === 2 ? `${lpTokenParts[0]}${lpTokenParts[1]}` : '';

      return {
        poolId: poolData.unitsPair || '',
        poolAddress: poolData.poolValidatorUtxoAddress, // Where vault tokens are locked in the pool
        orderAddress: poolData.orderValidatorUtxoAddress, // Where add/remove liquidity orders are sent
        lpTokenUnit: lpTokenUnit,
        reserveA: poolData.tokenAQuantity?.toString() || '0',
        reserveB: poolData.tokenBQuantity?.toString() || '0',
        tokenAUnit: tokenAUnit,
        tokenBUnit: tokenBUnit,
      };
    } catch (error) {
      this.logger.error(`Failed to get pool by tokens: ${error.message}`);
      return null;
    }
  }

  /**
   * Build CBOR datum for VyFi remove liquidity
   *
   * Datum structure (based on VyFi specification):
   * - Outer constructor (0): Contains return address + action
   * - Inner constructor (1): Remove liquidity action
   *   - Contains constructor (0) with minTokenA and minTokenB
   *
   * Correct structure:
   * Constructor 0 [
   *   address_bytes,
   *   Constructor 1 [
   *     Constructor 0 [ minTokenA, minTokenB ]
   *   ]
   * ]
   *
   * Example from VyFi:
   * d8799f5838{address}d87a9fd8799f1a{minA}1b{minB}ffffff
   *
   * @param returnAddress - Bech32 address where tokens should be returned
   * @param minTokenA - Minimum amount of tokenA to receive (0 for no slippage protection)
   * @param minTokenB - Minimum amount of tokenB/ADA to receive (0 for no slippage protection)
   */
  buildRemoveLiquidityDatum(
    returnAddress: string,
    minTokenA: number | bigint = 0,
    minTokenB: number | bigint = 0
  ): string {
    // Convert bech32 address to raw bytes
    const addressObj = Address.from_bech32(returnAddress);
    const addressBytesWithPrefix = addressObj.to_bytes();

    // VyFi requires address bytes WITHOUT the network prefix byte
    // Skip the first byte (network/address type) as per VyFi specification
    const addressBytes = addressBytesWithPrefix.slice(1);

    // Build CBOR datum manually
    // Structure: Constructor 0 [ addressBytes, Constructor 1 [ Constructor 0 [ minTokenA, minTokenB ] ] ]

    let datum = '';

    // Start outer constructor 0 with indefinite array
    datum += 'd8799f'; // Tag 121 (constructor 0) + 9f (indefinite array start)

    // Add address as byte string (without network prefix)
    const addrHex = Buffer.from(addressBytes).toString('hex');
    const addrLength = addressBytes.length;

    if (addrLength <= 23) {
      // Short byte string (length in single byte)
      datum += (0x40 + addrLength).toString(16).padStart(2, '0');
    } else if (addrLength <= 255) {
      // Byte string with 1-byte length
      datum += '58' + addrLength.toString(16).padStart(2, '0');
    } else {
      // Byte string with 2-byte length
      datum += '59' + addrLength.toString(16).padStart(4, '0');
    }
    datum += addrHex;

    // Inner constructor 1 (remove liquidity action) with indefinite array
    datum += 'd87a9f'; // Tag 122 (constructor 1) + 9f (indefinite array start)

    // Nested constructor 0 for min amounts (this was missing!)
    datum += 'd8799f'; // Tag 121 (constructor 0) + 9f (indefinite array start)

    datum += cborUint(BigInt(minTokenA));
    datum += cborUint(BigInt(minTokenB));

    // Close nested constructor 0 (min amounts)
    datum += 'ff';

    // Close inner constructor 1 (action)
    datum += 'ff';

    // Close outer constructor 0
    datum += 'ff';

    return datum;
  }

  /**
   * Remove liquidity from VyFi pool
   *
   * Sends LP tokens to the pool's order validator address with a remove liquidity datum.
   * VyFi will process the order and return tokenA (VT) + tokenB (ADA) to the specified return address.
   *
   * Requirements (from VyFi):
   * - Must send to pool's orderValidatorUtxoAddress
   * - Must include minimum 2 ADA + 1.9 ADA processor fee = 3.9 ADA total
   *
   * @param lpTokenUnit - Full unit of LP token (policyId + assetName)
   * @param lpAmount - Amount of LP tokens to remove
   * @param returnAddress - Address where VT + ADA should be returned (defaults to admin)
   * @param orderAddress - Pool's order validator address (defaults to configured pool address)
   * @param minTokenA - Minimum VT to receive (0 = no slippage protection)
   * @param minTokenB - Minimum ADA to receive (0 = no slippage protection)
   */
  async removeLiquidity({
    lpTokenUnit,
    lpAmount,
    returnAddress,
    orderAddress,
    minTokenA = 0,
    minTokenB = 0,
  }: {
    lpTokenUnit: string;
    lpAmount: number;
    orderAddress: string;
    returnAddress?: string;
    minTokenA?: number;
    minTokenB?: number;
  }): Promise<{ txHash: string }> {
    const effectiveReturnAddress = returnAddress || this.adminAddress;

    if (!orderAddress) {
      throw new Error('Order address is required for removing liquidity');
    }

    // Build the remove liquidity datum
    const datumHex = this.buildRemoveLiquidityDatum(effectiveReturnAddress, minTokenA, minTokenB);
    this.logger.log(`Remove liquidity datum: ${datumHex}`);

    // Initialize Lucid with Blockfrost provider
    const network = this.networkId === 1 ? 'Mainnet' : 'Preprod';

    const lucid = await Lucid(
      new Blockfrost(
        cardanoApiBaseUrl(network, this.configService.get<string>('CARDANO_API_URL')),
        this.configService.get<string>('BLOCKFROST_API_KEY')
      ),
      network
    );

    const adminUtxos = await lucid.utxosAt(this.adminAddress);
    lucid.selectWallet.fromAddress(this.adminAddress, adminUtxos);

    // Prepare metadata
    const metadata = {
      msg: ['VyFi: LP Remove Liquidity Order Request'],
    };

    // Build transaction using Lucid Evolution
    const tx = await lucid
      .newTx()
      .pay.ToAddressWithData(
        orderAddress,
        { kind: 'asHash', value: datumHex },
        {
          lovelace: BigInt(VYFI_CONSTANTS.MIN_REMOVAL_LP_ADA),
          [lpTokenUnit]: BigInt(lpAmount),
        }
      )
      .attachMetadata(674, metadata)
      .complete({ changeAddress: this.adminAddress });

    // Sign the transaction with admin key
    const signedTx = await tx.sign.withPrivateKey(this.adminSKey).complete();

    // Submit the transaction
    const txHash = await signedTx.submit();

    this.logger.log(`Remove liquidity transaction submitted successfully: ${txHash}`);

    return {
      txHash: txHash,
    };
  }

  /**
   * Remove-liquidity order paid and signed by any wallet (e.g. a vault treasury): inputs, change and
   * the pool's payout all go to `walletAddress`, never to the admin wallet.
   */
  async removeLiquidityFromWallet(p: {
    walletAddress: string;
    signingKeyBech32: string;
    lpTokenUnit: string;
    lpAmount: bigint;
    orderAddress: string;
    minTokenA: bigint;
    minTokenB: bigint;
  }): Promise<{ txHash: string; outputIndex: number }> {
    if (!p.orderAddress) throw new Error('Order address is required for removing liquidity');
    if (p.lpAmount <= 0n) throw new Error('LP amount must be positive');

    const datumHex = this.buildRemoveLiquidityDatum(p.walletAddress, p.minTokenA, p.minTokenB);
    const network = this.networkId === 1 ? 'Mainnet' : 'Preprod';
    const lucid = await Lucid(
      new Blockfrost(
        cardanoApiBaseUrl(network, this.configService.get<string>('CARDANO_API_URL')),
        this.configService.get<string>('BLOCKFROST_API_KEY')
      ),
      network
    );
    lucid.selectWallet.fromAddress(p.walletAddress, await lucid.utxosAt(p.walletAddress));

    const tx = await lucid
      .newTx()
      .pay.ToAddressWithData(
        p.orderAddress,
        { kind: 'asHash', value: datumHex },
        { lovelace: BigInt(VYFI_CONSTANTS.MIN_REMOVAL_LP_ADA), [p.lpTokenUnit]: p.lpAmount }
      )
      .attachMetadata(674, { msg: ['VyFi: LP Remove Liquidity Order Request'] })
      .complete({ changeAddress: p.walletAddress });

    const signed = await tx.sign.withPrivateKey(p.signingKeyBech32).complete();
    const txHash = await signed.submit();
    this.logger.log(`VyFi remove-liquidity order from ${p.walletAddress}: ${txHash}`);
    // The order is the first output (pay.* outputs come before change).
    return { txHash, outputIndex: 0 };
  }

  /**
   * Remove liquidity for a vault by looking up pool info
   *
   * @param vaultId - The vault ID to remove liquidity for
   * @param minTokenA - Minimum VT to receive (optional)
   * @param minTokenB - Minimum ADA to receive (optional)
   */
  async removeLiquidityForVault(
    vaultId: string,
    minTokenA: number = 0,
    minTokenB: number = 0
  ): Promise<{
    txHash: string;
    lpAmount: string;
    poolInfo: any;
  }> {
    // Get the LP claim for this vault
    const lpClaim = await this.claimRepository.findOne({
      where: {
        vault: { id: vaultId },
        type: ClaimType.LP,
        status: ClaimStatus.CLAIMED,
      },
      relations: ['vault'],
    });

    if (!lpClaim) {
      throw new NotFoundException(`No claimed LP tokens found for vault ${vaultId}`);
    }

    // Get pool info by token pair
    const vtUnit = `${lpClaim.vault.script_hash}${lpClaim.vault.asset_vault_name}`;
    const poolInfo = await this.getPoolByTokens(vtUnit);

    if (!poolInfo) {
      throw new Error(`Pool not found for vault token ${vtUnit}`);
    }

    // Get LP token balance in admin wallet
    const adminUtxos = await this.blockfrost.addressesUtxos(this.adminAddress);
    let lpBalance = BigInt(0);

    for (const utxo of adminUtxos) {
      const lpAmount = utxo.amount.find(a => a.unit === poolInfo.lpTokenUnit);
      if (lpAmount) {
        lpBalance += BigInt(lpAmount.quantity);
      }
    }

    if (lpBalance === BigInt(0)) {
      throw new Error(`No LP tokens found in admin wallet for pool ${poolInfo.poolId}`);
    }

    this.logger.log(`Found ${lpBalance} LP tokens for vault ${vaultId}`);
    this.logger.log(`Pool order address: ${poolInfo.orderAddress}`);

    // Execute remove liquidity - use the pool's specific order address
    const result = await this.removeLiquidity({
      lpTokenUnit: poolInfo.lpTokenUnit,
      lpAmount: Number(lpBalance),
      returnAddress: this.adminAddress,
      orderAddress: poolInfo.orderAddress, // Use pool-specific order validator address
      minTokenA,
      minTokenB,
    });

    return {
      txHash: result.txHash,
      lpAmount: lpBalance.toString(),
      poolInfo,
    };
  }

  /**
   * Build CBOR datum for VyFi ZapA (add liquidity with ADA only)
   *
   * Datum structure:
   * Constructor 0 [
   *   address_bytes,
   *   Constructor 5 [ minLpOut ]
   * ]
   *
   * @param returnAddress - Bech32 address where LP tokens should be returned
   * @param minLpOut - Minimum LP tokens to receive (0 for no slippage protection)
   */
  buildZapADatum(returnAddress: string, minLpOut: number = 0): string {
    // Convert bech32 address to raw bytes (without network prefix)
    const addressObj = Address.from_bech32(returnAddress);
    const addressBytesWithPrefix = addressObj.to_bytes();
    const addressBytes = addressBytesWithPrefix.slice(1);

    let datum = '';

    // Start outer constructor 0
    datum += 'd8799f'; // Tag 121 (constructor 0) + 9f (indefinite array)

    // Add address bytes
    const addrHex = Buffer.from(addressBytes).toString('hex');
    const addrLength = addressBytes.length;

    if (addrLength <= 23) {
      datum += (0x40 + addrLength).toString(16).padStart(2, '0');
    } else if (addrLength <= 255) {
      datum += '58' + addrLength.toString(16).padStart(2, '0');
    } else {
      datum += '59' + addrLength.toString(16).padStart(4, '0');
    }
    datum += addrHex;

    // Constructor 5 (ZapA action) with indefinite array
    datum += 'd87e9f'; // Tag 125 (constructor 5) + 9f (indefinite array)

    // Add minLpOut as unsigned integer
    if (minLpOut === 0) {
      datum += '00';
    } else if (minLpOut <= 23) {
      datum += minLpOut.toString(16).padStart(2, '0');
    } else if (minLpOut <= 255) {
      datum += '18' + minLpOut.toString(16).padStart(2, '0');
    } else if (minLpOut <= 65535) {
      datum += '19' + minLpOut.toString(16).padStart(4, '0');
    } else if (minLpOut <= 4294967295) {
      datum += '1a' + minLpOut.toString(16).padStart(8, '0');
    } else {
      datum += '1b' + BigInt(minLpOut).toString(16).padStart(16, '0');
    }

    // Close constructor 5
    datum += 'ff';

    // Close outer constructor 0
    datum += 'ff';

    return datum;
  }

  /**
   * Build CBOR datum for VyFi ZapB (add liquidity with Token only)
   *
   * Datum structure:
   * Constructor 0 [
   *   address_bytes,
   *   Constructor 6 [ minLpOut ]
   * ]
   *
   * @param returnAddress - Bech32 address where LP tokens should be returned
   * @param minLpOut - Minimum LP tokens to receive (0 for no slippage protection)
   */
  buildZapBDatum(returnAddress: string, minLpOut: number = 0): string {
    // Convert bech32 address to raw bytes (without network prefix)
    const addressObj = Address.from_bech32(returnAddress);
    const addressBytesWithPrefix = addressObj.to_bytes();
    const addressBytes = addressBytesWithPrefix.slice(1);

    let datum = '';

    // Start outer constructor 0
    datum += 'd8799f'; // Tag 121 (constructor 0) + 9f (indefinite array)

    // Add address bytes
    const addrHex = Buffer.from(addressBytes).toString('hex');
    const addrLength = addressBytes.length;

    if (addrLength <= 23) {
      datum += (0x40 + addrLength).toString(16).padStart(2, '0');
    } else if (addrLength <= 255) {
      datum += '58' + addrLength.toString(16).padStart(2, '0');
    } else {
      datum += '59' + addrLength.toString(16).padStart(4, '0');
    }
    datum += addrHex;

    // Constructor 6 (ZapB action) with indefinite array
    datum += 'd87f9f'; // Tag 126 (constructor 6) + 9f (indefinite array)

    // Add minLpOut as unsigned integer
    if (minLpOut === 0) {
      datum += '00';
    } else if (minLpOut <= 23) {
      datum += minLpOut.toString(16).padStart(2, '0');
    } else if (minLpOut <= 255) {
      datum += '18' + minLpOut.toString(16).padStart(2, '0');
    } else if (minLpOut <= 65535) {
      datum += '19' + minLpOut.toString(16).padStart(4, '0');
    } else if (minLpOut <= 4294967295) {
      datum += '1a' + minLpOut.toString(16).padStart(8, '0');
    } else {
      datum += '1b' + BigInt(minLpOut).toString(16).padStart(16, '0');
    }

    // Close constructor 6
    datum += 'ff';

    // Close outer constructor 0
    datum += 'ff';

    return datum;
  }

  /**
   * ZapA: Add liquidity to VyFi pool using ADA only
   *
   * VyFi will automatically:
   * 1. Split the ADA in half
   * 2. Swap half for the token
   * 3. Add both as liquidity
   * 4. Return LP tokens to returnAddress
   *
   * Requirements:
   * - Must send to pool's orderValidatorUtxoAddress
   * - Must include minimum 2 ADA + 1.9 ADA processor fee = 3.9 ADA total + zap amount
   *
   * @param adaAmount - Amount of ADA to zap (in lovelace)
   * @param orderAddress - Pool's order validator address
   * @param returnAddress - Address where LP tokens should be returned (defaults to admin)
   * @param minLpOut - Minimum LP tokens to receive (0 = no slippage protection)
   */
  async zapInAda({
    adaAmount,
    orderAddress,
    returnAddress,
    minLpOut = 0,
  }: {
    adaAmount: number;
    orderAddress: string;
    returnAddress?: string;
    minLpOut?: number;
  }): Promise<{ txHash: string }> {
    const effectiveReturnAddress = returnAddress || this.adminAddress;

    if (!orderAddress) {
      throw new Error('Order address is required for ZapA');
    }

    // Build the ZapA datum
    const datumHex = this.buildZapADatum(effectiveReturnAddress, minLpOut);
    this.logger.log(`ZapA datum: ${datumHex}`);

    // Initialize Lucid with Blockfrost provider
    const network = this.networkId === 1 ? 'Mainnet' : 'Preprod';

    const lucid = await Lucid(
      new Blockfrost(
        cardanoApiBaseUrl(network, this.configService.get<string>('CARDANO_API_URL')),
        this.configService.get<string>('BLOCKFROST_API_KEY')
      ),
      network
    );

    const adminUtxos = await lucid.utxosAt(this.adminAddress);
    lucid.selectWallet.fromAddress(this.adminAddress, adminUtxos);

    // Total ADA = zap amount + processor fee + return minimum
    const totalAdaRequired = adaAmount + VYFI_CONSTANTS.MIN_REMOVAL_LP_ADA;

    // Prepare metadata
    const metadata = {
      msg: ['VyFi: ZapA Order Request'],
    };

    // Build transaction using Lucid Evolution
    const tx = await lucid
      .newTx()
      .pay.ToAddressWithData(
        orderAddress,
        { kind: 'asHash', value: datumHex },
        {
          lovelace: BigInt(totalAdaRequired),
        }
      )
      .attachMetadata(674, metadata)
      .complete({ changeAddress: this.adminAddress });

    // Sign the transaction with admin key
    const signedTx = await tx.sign.withPrivateKey(this.adminSKey).complete();

    // Submit the transaction
    const txHash = await signedTx.submit();

    this.logger.log(`ZapA transaction submitted successfully: ${txHash}`);

    return {
      txHash: txHash,
    };
  }

  /**
   * ZapB: Add liquidity to VyFi pool using Token only
   *
   * VyFi will automatically:
   * 1. Split the tokens in half
   * 2. Swap half for ADA
   * 3. Add both as liquidity
   * 4. Return LP tokens to returnAddress
   *
   * Requirements:
   * - Must send to pool's orderValidatorUtxoAddress
   * - Must include minimum 2 ADA + 1.9 ADA processor fee = 3.9 ADA total
   * - Must send the token amount to zap
   *
   * @param tokenUnit - Full unit of token to zap (policyId + assetName)
   * @param tokenAmount - Amount of tokens to zap
   * @param orderAddress - Pool's order validator address
   * @param returnAddress - Address where LP tokens should be returned (defaults to admin)
   * @param minLpOut - Minimum LP tokens to receive (0 = no slippage protection)
   */
  async zapInToken({
    tokenUnit,
    tokenAmount,
    orderAddress,
    returnAddress,
    minLpOut = 0,
  }: {
    tokenUnit: string;
    tokenAmount: number;
    orderAddress: string;
    returnAddress?: string;
    minLpOut?: number;
  }): Promise<{ txHash: string }> {
    const effectiveReturnAddress = returnAddress || this.adminAddress;

    if (!orderAddress) {
      throw new Error('Order address is required for ZapB');
    }

    // Build the ZapB datum
    const datumHex = this.buildZapBDatum(effectiveReturnAddress, minLpOut);
    this.logger.log(`ZapB datum: ${datumHex}`);

    // Initialize Lucid with Blockfrost provider
    const network = this.networkId === 1 ? 'Mainnet' : 'Preprod';

    const lucid = await Lucid(
      new Blockfrost(
        cardanoApiBaseUrl(network, this.configService.get<string>('CARDANO_API_URL')),
        this.configService.get<string>('BLOCKFROST_API_KEY')
      ),
      network
    );

    const adminUtxos = await lucid.utxosAt(this.adminAddress);
    lucid.selectWallet.fromAddress(this.adminAddress, adminUtxos);

    // Prepare metadata
    const metadata = {
      msg: ['VyFi: ZapB Order Request'],
    };

    // Build transaction using Lucid Evolution
    const tx = await lucid
      .newTx()
      .pay.ToAddressWithData(
        orderAddress,
        { kind: 'asHash', value: datumHex },
        {
          lovelace: BigInt(VYFI_CONSTANTS.MIN_REMOVAL_LP_ADA),
          [tokenUnit]: BigInt(tokenAmount),
        }
      )
      .attachMetadata(674, metadata)
      .complete({ changeAddress: this.adminAddress });

    // Sign the transaction with admin key
    const signedTx = await tx.sign.withPrivateKey(this.adminSKey).complete();

    // Submit the transaction
    const txHash = await signedTx.submit();

    this.logger.log(`ZapB transaction submitted successfully: ${txHash}`);

    return {
      txHash: txHash,
    };
  }

  /**
   * ZapA for vault: Add liquidity using ADA only
   *
   * Convenience method that looks up the pool and zaps with ADA
   *
   * @param vaultId - The vault ID
   * @param adaAmount - Amount of ADA to zap (in lovelace, excluding the 3.9 ADA fees)
   * @param minLpOut - Minimum LP tokens to receive (optional)
   */
  async zapInAdaForVault(
    vaultId: string,
    adaAmount: number,
    minLpOut: number = 0
  ): Promise<{
    txHash: string;
    poolInfo: any;
  }> {
    // Get vault to find pool
    const vault: Pick<Vault, 'id' | 'script_hash' | 'asset_vault_name'> = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ['id', 'script_hash', 'asset_vault_name'],
    });

    if (!vault) {
      throw new NotFoundException(`Vault not found for ID ${vaultId}`);
    }

    // Get pool info by token pair
    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;
    const poolInfo = await this.getPoolByTokens(vtUnit);

    if (!poolInfo) {
      throw new Error(`Pool not found for vault token ${vtUnit}`);
    }

    this.logger.log(`ZapA for vault ${vaultId} with ${adaAmount} lovelace`);
    this.logger.log(`Pool order address: ${poolInfo.orderAddress}`);

    // Execute ZapA
    const result = await this.zapInAda({
      adaAmount,
      orderAddress: poolInfo.orderAddress,
      returnAddress: this.adminAddress,
      minLpOut,
    });

    return {
      txHash: result.txHash,
      poolInfo,
    };
  }

  /**
   * ZapB for vault: Add liquidity using Vault Tokens only
   *
   * Convenience method that looks up the pool and zaps with vault tokens
   *
   * @param vaultId - The vault ID
   * @param tokenAmount - Amount of vault tokens to zap
   * @param minLpOut - Minimum LP tokens to receive (optional)
   */
  async zapInTokenForVault(
    vaultId: string,
    tokenAmount: number,
    minLpOut: number = 0
  ): Promise<{
    txHash: string;
    poolInfo: any;
  }> {
    // Get vault to find pool
    const vault: Pick<Vault, 'id' | 'script_hash' | 'asset_vault_name'> = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ['id', 'script_hash', 'asset_vault_name'],
    });

    if (!vault) {
      throw new NotFoundException(`Vault not found for ID ${vaultId}`);
    }

    // Get pool info by token pair
    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;
    const poolInfo = await this.getPoolByTokens(vtUnit);

    if (!poolInfo) {
      throw new Error(`Pool not found for vault token ${vtUnit}`);
    }

    this.logger.log(`ZapB for vault ${vaultId} with ${tokenAmount} tokens`);
    this.logger.log(`Pool order address: ${poolInfo.orderAddress}`);

    // Execute ZapB
    const result = await this.zapInToken({
      tokenUnit: vtUnit,
      tokenAmount,
      orderAddress: poolInfo.orderAddress,
      returnAddress: this.adminAddress,
      minLpOut,
    });

    return {
      txHash: result.txHash,
      poolInfo,
    };
  }

  /**
   * Step 1: Withdraw ADA from dispatch script to admin address
   * Handles backend restart scenarios by checking for existing withdrawal transactions
   */
  async withdrawAdaFromDispatch(vaultId: string): Promise<{
    txHash: string | null;
    withdrawnAmount: number;
    skipped: boolean;
    reason?: string;
  }> {
    const claim = await this.claimRepository.findOne({
      where: { vault: { id: vaultId }, type: ClaimType.LP, status: ClaimStatus.AVAILABLE },
      relations: ['vault'],
    });

    if (!claim || !claim.vault?.dispatch_parametized_hash) {
      throw new NotFoundException('Vault or dispatch script not found');
    }

    // Check if withdrawal transaction already exists (backend restart scenario)
    const existingWithdrawal = await this.transactionRepository.findOne({
      where: {
        vault_id: vaultId,
        type: TransactionType.extractDispatch,
        status: TransactionStatus.confirmed,
        metadata: { purpose: 'lp_creation' } as any,
      },
      order: { created_at: 'DESC' },
    });

    if (existingWithdrawal) {
      this.logger.log(
        `Found existing withdrawal transaction ${existingWithdrawal.tx_hash} for vault ${vaultId}. ` +
          `Skipping withdrawal step (backend restart scenario).`
      );
      return {
        txHash: existingWithdrawal.tx_hash,
        withdrawnAmount: existingWithdrawal.metadata?.withdrawnAmount || 0,
        skipped: true,
        reason: 'existing_transaction',
      };
    }

    const DISPATCH_ADDRESS = getAddressFromHash(claim.vault.dispatch_parametized_hash, this.networkId);

    // Get dispatch UTXOs
    const dispatchUtxos = await this.blockfrost.addressesUtxos(DISPATCH_ADDRESS);

    // Check if dispatch is empty - this means withdrawal already happened or was never needed
    if (!dispatchUtxos || dispatchUtxos.length === 0) {
      this.logger.log(
        `No UTXOs found at dispatch address for vault ${vaultId}. ` +
          `Withdrawal already completed or not required. Skipping withdrawal step.`
      );
      return {
        txHash: null,
        withdrawnAmount: 0,
        skipped: true,
        reason: 'dispatch_empty',
      };
    }

    // Calculate total ADA to withdraw
    let totalDispatchAda = 0;
    const validDispatchUtxos: any[] = [];

    for (const utxo of dispatchUtxos) {
      const adaAmount = parseInt(utxo.amount.find(a => a.unit === 'lovelace')?.quantity || '0');
      if (adaAmount > 0) {
        totalDispatchAda += adaAmount;
        validDispatchUtxos.push(utxo);
      }
    }

    // If no ADA in dispatch UTXOs, skip withdrawal
    if (totalDispatchAda === 0) {
      this.logger.log(`No ADA available in dispatch script for vault ${vaultId}. ` + `Skipping withdrawal step.`);
      return {
        txHash: null,
        withdrawnAmount: 0,
        skipped: true,
        reason: 'no_ada',
      };
    }

    // Create transaction record before submission
    const withdrawalTx = await this.transactionRepository.save({
      vault_id: vaultId,
      type: TransactionType.extractDispatch,
      status: TransactionStatus.created,
      metadata: {
        purpose: 'lp_creation',
        withdrawnAmount: totalDispatchAda,
        dispatchAddress: DISPATCH_ADDRESS,
        adminAddress: this.adminAddress,
      },
    });

    this.logger.log(`Created withdrawal transaction record ${withdrawalTx.id} for vault ${vaultId}`);

    // Retry loop for spent admin UTXOs
    const MAX_UTXO_RETRIES = 3;
    let utxoRetryCount = 0;
    const excludedUtxos: Set<string> = new Set();

    while (utxoRetryCount <= MAX_UTXO_RETRIES) {
      try {
        // Get admin UTXOs for fees (pass excludeUtxoRefs to filter known spent UTXOs)
        const { utxos: adminUtxos } = await getUtxosExtract(Address.from_bech32(this.adminAddress), this.blockfrost, {
          minAda: 2_000_000,
          excludeUtxoRefs: excludedUtxos.size > 0 ? excludedUtxos : undefined,
        });

        if (excludedUtxos.size > 0) {
          this.logger.log(`Fetched admin UTXOs for withdrawal with ${excludedUtxos.size} excluded refs`);
        }

        if (adminUtxos.length === 0) {
          throw new Error('No valid admin UTXOs available after filtering spent UTXOs');
        }

        // Build withdrawal transaction
        const input = {
          changeAddress: this.adminAddress,
          message: 'Withdraw ADA from dispatch for LP creation',
          utxos: adminUtxos,
          preloadedScripts: [claim.vault.dispatch_preloaded_script.preloadedScript],
          scriptInteractions: [
            // Spend all dispatch UTXOs
            ...validDispatchUtxos.map(utxo => ({
              purpose: 'spend',
              hash: claim.vault.dispatch_parametized_hash,
              outputRef: {
                txHash: utxo.tx_hash,
                index: utxo.output_index,
              },
              redeemer: {
                type: 'json',
                value: null,
              },
            })),
            // Withdraw rewards
            {
              purpose: 'withdraw',
              hash: claim.vault.dispatch_parametized_hash,
              redeemer: {
                type: 'json',
                value: null,
              },
            },
          ],
          outputs: [
            // Send all ADA to admin address
            {
              address: this.adminAddress,
              lovelace: totalDispatchAda,
            },
          ],
          requiredSigners: [this.adminHash],
          referenceInputs: [
            {
              txHash: claim.vault.last_update_tx_hash,
              index: 0,
            },
          ],
          validityInterval: {
            start: true,
            end: true,
          },
          network: this.isMainnet ? 'mainnet' : 'preprod',
        };

        const buildResponse = await this.blockchainService.buildTransaction(input);
        const txToSubmitOnChain = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
        txToSubmitOnChain.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

        const submitResponse = await this.blockchainService.submitTransaction({
          transaction: txToSubmitOnChain.to_hex(),
          signatures: [],
        });

        // Update transaction record with tx hash
        await this.transactionRepository.update(
          { id: withdrawalTx.id },
          {
            tx_hash: submitResponse.txHash,
            status: TransactionStatus.submitted,
          }
        );

        this.logger.log(
          `Successfully withdrew ${totalDispatchAda} lovelace from dispatch script. Tx: ${submitResponse.txHash}`
        );

        // Wait for confirmation
        await new Promise(resolve => setTimeout(resolve, 2000));
        const confirmed = await this.blockchainService.waitForTransactionConfirmation(submitResponse.txHash);

        if (confirmed) {
          await this.transactionRepository.update({ id: withdrawalTx.id }, { status: TransactionStatus.confirmed });
          this.logger.log(`Withdrawal transaction ${submitResponse.txHash} confirmed`);
        } else {
          this.logger.warn(`Withdrawal transaction ${submitResponse.txHash} not confirmed yet`);
        }

        return {
          txHash: submitResponse.txHash,
          withdrawnAmount: totalDispatchAda,
          skipped: false,
        };
      } catch (error) {
        // Check if this is a MissingUtxoException and we can retry
        if (error instanceof MissingUtxoException && error.fullTxHash && utxoRetryCount < MAX_UTXO_RETRIES) {
          const spentUtxoRef = error.getUtxoReference();
          this.logger.warn(
            `Detected spent admin UTXO in withdrawal: ${spentUtxoRef}, ` +
              `removing from pool and retrying (attempt ${utxoRetryCount + 1}/${MAX_UTXO_RETRIES})`
          );
          excludedUtxos.add(spentUtxoRef);
          utxoRetryCount++;

          // Wait for Blockfrost to index UTXO changes
          // Anvil queries Blockfrost directly during tx building, so we need to wait
          // for Blockfrost to fully index spent UTXOs (15 seconds for reliable indexing)
          const waitTime = 25000;
          this.logger.log(`Waiting ${waitTime / 1000} seconds for Blockfrost to index UTXO changes...`);
          await new Promise(resolve => setTimeout(resolve, waitTime));
          continue;
        }

        // Non-retryable error or max retries reached - update transaction as failed
        await this.transactionRepository.update(
          { id: withdrawalTx.id },
          {
            status: TransactionStatus.failed,
            metadata: {
              purpose: 'lp_creation',
              error: error.message,
              excludedUtxos: Array.from(excludedUtxos),
            } as any,
          }
        );

        throw error;
      }
    }

    // Should not reach here, but just in case
    throw new Error('Max UTXO retries exceeded for withdrawal');
  }

  /**
   * Step 2: Create VyFi liquidity pool using admin UTXOs only
   * Uses Lucid Evolution to build and submit the transaction
   * (No script interactions, so admin address will be first input)
   */
  async createLiquidityPoolSimple(vaultId: string): Promise<{
    txHash: string;
  }> {
    const claim = await this.claimRepository.findOne({
      where: { vault: { id: vaultId }, type: ClaimType.LP, status: ClaimStatus.AVAILABLE },
      relations: ['vault'],
    });

    if (!claim) {
      throw new NotFoundException('Liquidity pool claim not found');
    }

    // Check if pool exists
    const poolCheck = await this.checkPool({
      tokenAUnit: `${claim.vault.script_hash}${claim.vault.asset_vault_name}`,
      tokenBUnit: 'lovelace',
    });

    if (poolCheck.exists) {
      throw new Error('Pool already exists');
    }

    // Validate pool address is configured
    if (!this.poolAddress) {
      throw new Error(
        'POOL_ADDRESS environment variable is not configured. Cannot create VyFi liquidity pool without target address.'
      );
    }

    // Calculate required ADA
    const requiredLpAda = Number(claim.lovelace_amount || 0);

    if (requiredLpAda < VYFI_CONSTANTS.MIN_POOL_ADA) {
      throw new Error(
        `Insufficient ADA for pool creation. Minimum required is ${VYFI_CONSTANTS.MIN_POOL_ADA} lovelace`
      );
    }

    // Generate metadata
    const metadataText = this.formatMetadataText(
      {
        policyId: claim.vault.script_hash,
        assetName: claim.vault.asset_vault_name,
      },
      claim.vault.vault_token_ticker
    );

    // Initialize Lucid with Blockfrost provider
    const network = this.networkId === 1 ? 'Mainnet' : 'Preprod';

    const lucid = await Lucid(
      new Blockfrost(
        cardanoApiBaseUrl(network, this.configService.get<string>('CARDANO_API_URL')),
        this.configService.get<string>('BLOCKFROST_API_KEY')
      ),
      network
    );

    const adminUtxos = await lucid.utxosAt(this.adminAddress);
    lucid.selectWallet.fromAddress(this.adminAddress, adminUtxos);

    // Retry loop for spent admin UTXOs
    const MAX_UTXO_RETRIES = 3;
    let utxoRetryCount = 0;
    const excludedUtxos: Set<string> = new Set();

    while (utxoRetryCount <= MAX_UTXO_RETRIES) {
      try {
        // Get all admin UTXOs from Lucid
        const addr = await lucid.wallet().address();

        if (addr !== this.adminAddress) {
          throw new Error('Admin address mismatch in Lucid wallet selection');
        }

        const vaultTokenUnit = `${claim.vault.script_hash}${claim.vault.asset_vault_name}`;
        const targetAmount = BigInt(claim.amount);

        // Build transaction using Lucid Evolution
        // Lucid will automatically select appropriate UTXOs
        const tx = await lucid
          .newTx()
          .pay.ToAddress(this.poolAddress, {
            lovelace: BigInt(requiredLpAda),
            [vaultTokenUnit]: targetAmount,
          })
          .attachMetadata(674, metadataText)
          .complete({ changeAddress: this.adminAddress });

        // Sign the transaction with admin key
        const signedTx = await tx.sign.withPrivateKey(this.adminSKey).complete();

        // Submit the transaction
        const txHash = await signedTx.submit();

        this.logger.log(`LP creation transaction submitted successfully: ${txHash}`);

        // Mark claim as claimed
        await this.claimRepository.update({ id: claim.id }, { status: ClaimStatus.CLAIMED });

        return {
          txHash: txHash,
        };
      } catch (error) {
        // Check if this is a spent UTXO error and we can retry
        const errorMessage = error.message || String(error);

        // Lucid throws errors with UTXO references in various formats
        // Try to extract txHash#index pattern
        const utxoRefMatch = errorMessage.match(/([a-f0-9]{64})#(\d+)/);

        if (utxoRefMatch && utxoRetryCount < MAX_UTXO_RETRIES) {
          const spentUtxoRef = `${utxoRefMatch[1]}#${utxoRefMatch[2]}`;
          this.logger.warn(
            `Detected spent UTXO in LP creation: ${spentUtxoRef}, ` +
              `removing from pool and retrying (attempt ${utxoRetryCount + 1}/${MAX_UTXO_RETRIES})`
          );
          excludedUtxos.add(spentUtxoRef);
          utxoRetryCount++;

          // Wait for Blockfrost to index UTXO changes
          // Lucid queries Blockfrost directly during tx building, so we need to wait
          // for Blockfrost to fully index spent UTXOs (15 seconds for reliable indexing)
          const waitTime = 15000;
          this.logger.log(`Waiting ${waitTime / 1000} seconds for Blockfrost to index UTXO changes...`);
          await new Promise(resolve => setTimeout(resolve, waitTime));
          continue;
        }

        // Non-retryable error or max retries reached
        this.logger.error(`Failed to create LP transaction: ${errorMessage}`);
        throw error;
      }
    }

    // Should not reach here, but just in case
    throw new Error('Max UTXO retries exceeded for LP creation');
  }

  /**
   * Combined flow: Withdraw then create LP
   */
  async createLiquidityPoolWithWithdrawal(vaultId: string): Promise<{
    withdrawalTxHash: string | null;
    lpCreationTxHash: string;
    withdrawalSkipped: boolean;
  }> {
    // Step 1: Withdraw ADA from dispatch
    const { txHash: withdrawalTxHash, skipped } = await this.withdrawAdaFromDispatch(vaultId);

    // Wait for withdrawal to confirm only if it happened
    if (!skipped && withdrawalTxHash) {
      this.logger.log('Waiting 90s for withdrawal confirmation before creating LP...');
      await new Promise(resolve => setTimeout(resolve, 90000));
    } else {
      this.logger.log('Withdrawal skipped, proceeding directly to LP creation');
    }

    // Step 2: Create LP using admin UTXOs only
    const { txHash: lpCreationTxHash } = await this.createLiquidityPoolSimple(vaultId);

    return {
      withdrawalTxHash,
      lpCreationTxHash,
      withdrawalSkipped: skipped,
    };
  }

  private formatMetadataText(tokenA: { policyId?: string; assetName: string }, ticker: string): any {
    // VyFi requires specific format: 'L4VA: LP Factory Create Pool Order Request -- {assetId tokenA}/{assetId tokenB} --- {ticker tokenA}/{ticker tokenB}'
    // Must split into chunks of max 64 characters due to Cardano metadata limits
    const tokenAId = tokenA.policyId ? `${tokenA.policyId}.${tokenA.assetName}` : 'lovelace';
    const fullMessage = `L4VA: LP Factory Create Pool Order Request -- /${tokenAId} --- ADA/${ticker}`;

    // Split into chunks of max 64 characters
    const chunks: string[] = [];
    let remaining = fullMessage;

    while (remaining.length > 0) {
      if (remaining.length <= 64) {
        chunks.push(remaining);
        break;
      }
      // Find a good break point (prefer breaking at word boundaries)
      let breakPoint = 64;
      // Try to break at a space, dot, or slash near the 64 char limit
      const searchSpace = remaining.substring(0, 65);
      const lastSpace = searchSpace.lastIndexOf(' ');
      const lastDot = searchSpace.lastIndexOf('.');
      const lastSlash = searchSpace.lastIndexOf('/');

      const breakOptions = [lastSpace, lastDot, lastSlash].filter(i => i > 50 && i <= 64);
      if (breakOptions.length > 0) {
        breakPoint = Math.max(...breakOptions) + 1;
      }

      chunks.push(remaining.substring(0, breakPoint).trimEnd());
      remaining = remaining.substring(breakPoint).trimStart();
    }

    return { msg: chunks };
  }

  // Original TX with only creating LP
  // async createLiquidityPool(claimId: string): Promise<{
  //   txHash: string;
  // }> {
  //   const claim = await this.claimRepository.findOne({
  //     where: { id: claimId, type: ClaimType.LP, status: ClaimStatus.AVAILABLE },
  //     relations: ['vault'],
  //   });

  //   if (!claim) {
  //     throw new NotFoundException('Liquidity pool claim not found');
  //   }

  //   // First check if pool exists
  //   const poolCheck = await this.checkPool({
  //     tokenAUnit: `${claim.vault.script_hash}${claim.vault.asset_vault_name}`,
  //     tokenBUnit: 'lovelace',
  //   });

  //   if (poolCheck.exists) {
  //     throw new Error('Pool already exists');
  //   }

  //   // Generate metadata
  //   const metadataText = this.formatMetadataText(
  //     {
  //       policyId: claim.vault.script_hash,
  //       assetName: claim.vault.asset_vault_name,
  //     },
  //     claim.vault.vault_token_ticker
  //   );

  //   // Get UTxOs
  //   const { utxos: adminUtxos, requiredInputs } = await getUtxosExtract(
  //     Address.from_bech32(this.adminAddress),
  //     this.blockfrost,
  //    {
  //      targetAssets: [{ token: `${claim.vault.script_hash}${claim.vault.asset_vault_name}`, amount: +claim.amount }],
  //    }
  //   );

  //   if (adminUtxos.length === 0) {
  //     throw new Error('No UTXOs found.');
  //   }

  //   // Construct transaction input with proper ADA amounts
  //   const input = {
  //     changeAddress: this.adminAddress,
  //     message: metadataText,
  //     utxos: adminUtxos,
  //     outputs: [
  //       {
  //         address: VYFI_CONSTANTS.POOL_ADDRESS,
  //         assets: [
  //           {
  //             assetName: { name: claim.vault.asset_vault_name, format: 'hex' },
  //             policyId: claim.vault.script_hash,
  //             quantity: +claim.amount,
  //           },
  //         ],
  //         lovelace: VYFI_CONSTANTS.TOTAL_REQUIRED_ADA + Number(claim.lovelace_amount || 0),
  //       },
  //     ],
  //     metadata: {
  //       [674]: metadataText,
  //     },
  //     requiredSigners: [this.adminHash],
  //     requiredInputs,
  //   };

  //   const buildResponse = await this.blockchainService.buildTransaction(input);
  //   const txToSubmitOnChain = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
  //   txToSubmitOnChain.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

  //   // Submit the transaction
  //   const submitResponse = await this.blockchainService.submitTransaction({
  //     transaction: txToSubmitOnChain.to_hex(),
  //     signatures: [],
  //   });

  //   return {
  //     txHash: submitResponse.txHash,
  //   };
  // }

  /**
   * Create VyFi Liquidity Pool with Dispatch Withdrawal
   *
   * Currently doesn`t work, because first input is SC_ADDRESS, which Vyfi takes as address to send LP tokens
   * In future they will add logic to explicitly set return address for LP tokens
   *
   * This is the enhanced version that combines:
   * 1. Withdrawal of ADA from vault dispatch script
   * 2. Collection of vault tokens from admin address
   * 3. Creation of VyFi liquidity pool in single transaction
   *
   * Transaction Flow:
   * - Inputs: Admin UTXOs (vault tokens + fees) + Dispatch UTXOs (ADA)
   * - Outputs: VyFi pool (tokens + ADA) + Admin change
   *
   *
   * @param vaultId - ID of the vault to process
   * @returns Transaction hash of submitted LP creation
   * @throws NotFoundException if claim not found
   * @throws Error if pool already exists or insufficient funds
   *
   */
  // async createLiquidityPool(vaultId: string): Promise<{
  //   txHash: string;
  // }> {
  //   const claim = await this.claimRepository.findOne({
  //     where: { vault: { id: vaultId }, type: ClaimType.LP, status: ClaimStatus.AVAILABLE },
  //     relations: ['vault'],
  //   });

  //   if (!claim) {
  //     throw new NotFoundException('Liquidity pool claim not found');
  //   }

  //   // First check if pool exists
  //   const poolCheck = await this.checkPool({
  //     tokenAUnit: `${claim.vault.script_hash}${claim.vault.asset_vault_name}`,
  //     tokenBUnit: 'lovelace',
  //   });

  //   if (poolCheck.exists) {
  //     throw new Error('Pool already exists');
  //   }

  //   if (!claim.vault?.dispatch_parametized_hash) {
  //     throw new Error('Vault does not have dispatch script configured');
  //   }

  //   const DISPATCH_ADDRESS = getAddressFromHash(claim.vault.dispatch_parametized_hash);
  //   // Get dispatch UTXOs to withdraw ADA from
  //   const dispatchUtxos = await this.blockfrost.addressesUtxos(DISPATCH_ADDRESS);
  //   if (!dispatchUtxos || dispatchUtxos.length === 0) {
  //     throw new Error('No UTXOs found at dispatch address');
  //   }

  //   // Calculate total available ADA from dispatch script
  //   let totalDispatchAda = 0;
  //   const validDispatchUtxos: any[] = [];

  //   for (const utxo of dispatchUtxos) {
  //     const adaAmount = parseInt(utxo.amount.find(a => a.unit === 'lovelace')?.quantity || '0');
  //     if (adaAmount > 0) {
  //       totalDispatchAda += adaAmount;
  //       validDispatchUtxos.push(utxo);
  //     }
  //   }

  //   // Calculate required ADA for LP creation
  //   const requiredLpAda = Number(claim.lovelace_amount || 0);

  //   if (totalDispatchAda < requiredLpAda) {
  //     throw new Error(
  //       `Insufficient ADA in dispatch script. Need ${requiredLpAda} lovelace, but only ${totalDispatchAda} available`
  //     );
  //   }

  //   // Generate metadata
  //   const metadataText = this.formatMetadataText(
  //     {
  //       policyId: claim.vault.script_hash,
  //       assetName: claim.vault.asset_vault_name,
  //     },
  //     claim.vault.vault_token_ticker
  //   );

  //   // Get admin UTXOs (for transaction fees and vault tokens)
  //   const { utxos: adminUtxos, requiredInputs } = await getUtxosExtract(
  //     Address.from_bech32(this.adminAddress),
  //     this.blockfrost,
  //    {
  //      targetAssets: [{ token: `${claim.vault.script_hash}${claim.vault.asset_vault_name}`, amount: +claim.amount }],
  //    }
  //   );

  //   if (adminUtxos.length === 0) {
  //     throw new Error('No admin UTXOs found.');
  //   }

  //   if (requiredLpAda < VYFI_CONSTANTS.MIN_POOL_ADA) {
  //   throw new Error(
  //     `Insufficient ADA for pool creation. Minimum required is ${VYFI_CONSTANTS.MIN_POOL_ADA} lovelace`
  //   );
  // }

  //   // Build combined transaction
  //   const input = {
  //     changeAddress: this.adminAddress,
  //     message: metadataText,
  //     utxos: adminUtxos,
  //     preloadedScripts: [claim.vault.dispatch_preloaded_script.preloadedScript],
  //     scriptInteractions: [
  //       // Withdraw from all dispatch UTXOs
  //       ...validDispatchUtxos.map(utxo => ({
  //         purpose: 'spend',
  //         hash: claim.vault.dispatch_parametized_hash,
  //         outputRef: {
  //           txHash: utxo.tx_hash,
  //           index: utxo.output_index,
  //         },
  //         redeemer: {
  //           type: 'json',
  //           value: null,
  //         },
  //       })),
  //       // Withdraw rewards from dispatch script
  //       {
  //         purpose: 'withdraw',
  //         hash: claim.vault.dispatch_parametized_hash,
  //         redeemer: {
  //           type: 'json',
  //           value: null,
  //         },
  //       },
  //     ],
  //     outputs: [
  //       // Send tokens + ADA to VyFi pool FROM ADMIN
  //       {
  //         address: VYFI_CONSTANTS.POOL_ADDRESS,
  //         assets: [
  //           {
  //             assetName: { name: claim.vault.asset_vault_name, format: 'hex' },
  //             policyId: claim.vault.script_hash,
  //             quantity: +claim.amount,
  //           },
  //         ],
  //         lovelace: requiredLpAda, // Use exact required amount
  //       },
  //       // If there's leftover ADA after LP creation, keep it in admin
  //       ...(totalDispatchAda > requiredLpAda
  //         ? [
  //             {
  //               address: this.adminAddress,
  //               lovelace: totalDispatchAda - requiredLpAda,
  //             },
  //           ]
  //         : []),
  //     ],
  //     metadata: {
  //       [674]: metadataText,
  //     },
  //     requiredSigners: [this.adminHash],
  //     requiredInputs, // For vault tokens from admin
  //     referenceInputs: [
  //       {
  //         txHash: claim.vault.last_update_tx_hash,
  //         index: 0,
  //       },
  //     ],
  //     validityInterval: {
  //       start: true,
  //       end: true,
  //     },
  //     network: this.isMainnet ? 'mainnet' : 'preprod',
  //   };

  //   const buildResponse = await this.blockchainService.buildTransaction(input);
  //   const txToSubmitOnChain = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
  //   txToSubmitOnChain.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

  //   // Submit the transaction
  //   const submitResponse = await this.blockchainService.submitTransaction({
  //     transaction: txToSubmitOnChain.to_hex(),
  //     signatures: [],
  //   });

  //   await this.claimRepository.update({ id: claim.id }, { status: ClaimStatus.CLAIMED });

  //   return {
  //     txHash: submitResponse.txHash,
  //   };
  // }
}

/** CBOR major type 0 (unsigned int), canonical length. */
function cborUint(n: bigint): string {
  if (n < 0n) throw new Error('Negative CBOR uint');
  if (n <= 23n) return n.toString(16).padStart(2, '0');
  if (n <= 0xffn) return '18' + n.toString(16).padStart(2, '0');
  if (n <= 0xffffn) return '19' + n.toString(16).padStart(4, '0');
  if (n <= 0xffffffffn) return '1a' + n.toString(16).padStart(8, '0');
  if (n <= 0xffffffffffffffffn) return '1b' + n.toString(16).padStart(16, '0');
  throw new Error('CBOR uint too large');
}
