import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { erc20Abi, formatUnits, getAddress, type Address, type Hex } from 'viem';

import { EvmAdminSigner } from './evm-admin-signer.service';
import { EvmContractReader } from './evm-contract-reader.service';
import { EvmLpExitService } from './evm-lp-exit.service';
import { VAULT_ABI } from './vault.abi';

import { Vault } from '@/database/vault.entity';
import { ChainType } from '@/types/vault.types';

/** `VaultTypes.VaultStatus` (vault-contract-solidity/src/libraries/VaultTypes.sol). */
const ONCHAIN_STATUS = [
  'Pending',
  'Active',
  'Locked',
  'Cancelled',
  'TerminationPreparing',
  'Terminating',
  'Terminated',
] as const;
/** `burnHeldVaultToken` reverts in these: termination rates are fixed against the supply of that moment. */
const BURN_BLOCKED_STATUSES = new Set([5, 6]);

export interface HeldVtState {
  vaultId: string;
  vaultAddress: Address;
  vaultToken: Address;
  decimals: number;
  onchainStatus: string;
  frozen: boolean;
  authority: Address;
  adminSigner: Address;
  supportsBurn: boolean;
  /** VT sitting on the vault contract itself: what a burn would destroy. */
  heldWei: string;
  held: string;
  totalSupplyWei: string;
  totalSupply: string;
  totalSupplyAfterBurn: string;
  /** `vaults.ft_token_supply` as stored; FDV is computed from this. */
  dbSupply: string | null;
  /** Reasons a burn would fail now. Empty = ready. */
  blockers: string[];
}

export interface HeldVtBurnResult {
  txHash: Hex | null;
  burnedWei: string;
  burned: string;
  totalSupplyWei: string;
  totalSupply: string;
  dbSupplyBefore: string | null;
  dbSupplyAfter: string;
}

/**
 * Manual, admin-triggered partial VT burn for EVM vaults (V12+).
 *
 * A holder transfers VT to the vault contract address; the authority then calls
 * `Vault.burnHeldVaultToken()`, which burns EVERYTHING the vault holds and shrinks `totalSupply`.
 * The DB supply (`ft_token_supply`, which FDV is computed from) is then re-read from chain.
 *
 * Guard rail: the caller passes the exact amount it expects to burn (base units). If the vault
 * holds anything else — a second transfer, a stray send — the call is refused, because the burn
 * cannot be partial and cannot be undone.
 */
@Injectable()
export class EvmHeldVtBurnService {
  private readonly logger = new Logger(EvmHeldVtBurnService.name);
  private running = false;

  constructor(
    @InjectRepository(Vault) private readonly vaultRepository: Repository<Vault>,
    private readonly contractReader: EvmContractReader,
    private readonly adminSigner: EvmAdminSigner,
    private readonly lpExitService: EvmLpExitService
  ) {}

  async getState(vaultId: string): Promise<HeldVtState> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ['id', 'chain_type', 'contract_address', 'ft_token_supply'],
    });
    if (!vault) throw new NotFoundException('Vault not found');
    if (vault.chain_type !== ChainType.robinhood) throw new BadRequestException('Not an EVM vault');
    if (!vault.contract_address) throw new BadRequestException('Vault has no contract address');

    const client = this.contractReader.publicClient;
    const vaultAddress = getAddress(vault.contract_address);

    const [supportsBurn, vaultToken, status, frozen, authority] = await Promise.all([
      this.lpExitService.vaultBurnsHeldVt(vaultAddress),
      client.readContract({ address: vaultAddress, abi: VAULT_ABI, functionName: 'vaultToken' }) as Promise<Address>,
      client.readContract({ address: vaultAddress, abi: VAULT_ABI, functionName: 'status' }) as Promise<number>,
      client.readContract({ address: vaultAddress, abi: VAULT_ABI, functionName: 'frozen' }) as Promise<boolean>,
      client.readContract({ address: vaultAddress, abi: VAULT_ABI, functionName: 'authority' }) as Promise<Address>,
    ]);
    const [held, totalSupply, decimals] = await Promise.all([
      client.readContract({
        address: vaultToken,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [vaultAddress],
      }) as Promise<bigint>,
      client.readContract({ address: vaultToken, abi: erc20Abi, functionName: 'totalSupply' }) as Promise<bigint>,
      client.readContract({ address: vaultToken, abi: erc20Abi, functionName: 'decimals' }) as Promise<number>,
    ]);

    const statusNum = Number(status);
    const blockers: string[] = [];
    if (!supportsBurn) blockers.push('vault code has no burnHeldVaultToken() (pre-V12)');
    if (BURN_BLOCKED_STATUSES.has(statusNum)) blockers.push(`vault is ${ONCHAIN_STATUS[statusNum]}`);
    if (frozen) blockers.push('vault is frozen');
    if (authority.toLowerCase() !== this.adminSigner.address.toLowerCase()) {
      blockers.push(`backend admin signer ${this.adminSigner.address} is not the vault authority ${authority}`);
    }
    if (held === 0n) blockers.push('vault holds no VT');

    return {
      vaultId: vault.id,
      vaultAddress,
      vaultToken,
      decimals,
      onchainStatus: ONCHAIN_STATUS[statusNum] ?? String(statusNum),
      frozen,
      authority,
      adminSigner: this.adminSigner.address,
      supportsBurn,
      heldWei: held.toString(),
      held: formatUnits(held, decimals),
      totalSupplyWei: totalSupply.toString(),
      totalSupply: formatUnits(totalSupply, decimals),
      totalSupplyAfterBurn: formatUnits(totalSupply - held, decimals),
      dbSupply: vault.ft_token_supply != null ? String(vault.ft_token_supply) : null,
      blockers,
    };
  }

  async burn(vaultId: string, expectedAmountWei: string): Promise<HeldVtBurnResult> {
    if (!/^[0-9]+$/.test(expectedAmountWei)) throw new BadRequestException('expectedAmountWei must be an integer');
    const expected = BigInt(expectedAmountWei);
    if (expected === 0n) throw new BadRequestException('expectedAmountWei must be > 0');

    if (this.running) throw new BadRequestException('A held-VT burn is already running');
    this.running = true;
    try {
      const state = await this.getState(vaultId);
      if (state.blockers.length) throw new BadRequestException(`Cannot burn: ${state.blockers.join('; ')}`);
      if (BigInt(state.heldWei) !== expected) {
        throw new BadRequestException(
          `Vault holds ${state.heldWei} VT base units, expected ${expectedAmountWei}. Nothing burned.`
        );
      }

      const tx = await this.adminSigner.sendAndConfirm(
        { address: state.vaultAddress, abi: VAULT_ABI, functionName: 'burnHeldVaultToken', args: [] },
        ['HeldVaultTokenBurned']
      );
      this.logger.warn(
        `Admin held-VT burn: vault=${vaultId} (${state.vaultAddress}) burned=${state.heldWei} tx=${tx.hash}`
      );

      const synced = await this.syncSupply(vaultId);
      return {
        txHash: tx.hash,
        burnedWei: state.heldWei,
        burned: state.held,
        totalSupplyWei: synced.totalSupplyWei,
        totalSupply: synced.totalSupply,
        dbSupplyBefore: state.dbSupply,
        dbSupplyAfter: synced.totalSupply,
      };
    } finally {
      this.running = false;
    }
  }

  /** Writes on-chain `totalSupply` into `ft_token_supply`. Safe to re-run (e.g. after a burn whose DB write failed). */
  async syncSupply(
    vaultId: string
  ): Promise<{ totalSupplyWei: string; totalSupply: string; dbSupplyBefore: string | null }> {
    const state = await this.getState(vaultId);
    await this.vaultRepository.update({ id: vaultId }, { ft_token_supply: state.totalSupply as unknown as number });
    this.logger.warn(`ft_token_supply synced: vault=${vaultId} ${state.dbSupply} -> ${state.totalSupply}`);
    return { totalSupplyWei: state.totalSupplyWei, totalSupply: state.totalSupply, dbSupplyBefore: state.dbSupply };
  }
}
