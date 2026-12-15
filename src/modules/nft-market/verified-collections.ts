import type { Repository } from 'typeorm';

import type { TokenVerification } from '@/database/token-verification.entity';

/** Robinhood testnet: every collection counts as verified, as Cardano preprod does. */
const RH_TESTNET_CHAIN_ID = 46630;

/**
 * Robinhood NFT collections a vault may hold or buy: rows of `token_verifications` (managed in
 * the admin, like Cardano policies) whose `policy_id` is the ERC-721 contract address and
 * `is_verified` is true. Returns the addresses that are NOT verified, as given.
 */
export async function unverifiedEvmCollections(
  repo: Repository<TokenVerification>,
  chainId: number,
  addresses: string[]
): Promise<string[]> {
  if (chainId === RH_TESTNET_CHAIN_ID || addresses.length === 0) return [];
  const wanted = [...new Set(addresses.map(a => a.toLowerCase()))];
  const rows = await repo
    .createQueryBuilder('t')
    .select('LOWER(t.policy_id)', 'address')
    .where('LOWER(t.policy_id) IN (:...wanted)', { wanted })
    .andWhere('t.is_verified = true')
    .getRawMany<{ address: string }>();
  const verified = new Set(rows.map(r => r.address));
  return addresses.filter(a => !verified.has(a.toLowerCase()));
}

const ERC165_ABI = [
  {
    type: 'function',
    name: 'supportsInterface',
    stateMutability: 'view',
    inputs: [{ name: 'interfaceId', type: 'bytes4' }],
    outputs: [{ type: 'bool' }],
  },
] as const;
const ERC721_INTERFACE_ID = '0x80ac58cd';
const ERC1155_INTERFACE_ID = '0xd9b67a26';

/** The addresses that are ERC-721 / ERC-1155 contracts (ERC-165); ERC-20s and EOAs are dropped. */
export async function nftContractsOf(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  addresses: string[]
): Promise<string[]> {
  const flags = await Promise.all(
    addresses.map(async address => {
      const supports = (id: string) =>
        client
          .readContract({ address, abi: ERC165_ABI, functionName: 'supportsInterface', args: [id] })
          .catch(() => false);
      const [is721, is1155] = await Promise.all([supports(ERC721_INTERFACE_ID), supports(ERC1155_INTERFACE_ID)]);
      return Boolean(is721 || is1155);
    })
  );
  return addresses.filter((_, i) => flags[i]);
}
