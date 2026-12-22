import { BaseError, parseAbi, zeroAddress, type Address, type Hex } from 'viem';

const CREATOR_TOKEN_ABI = parseAbi(['function getTransferValidator() view returns (address)']);
const TRANSFER_VALIDATOR_ABI = parseAbi([
  'function validateTransfer(address caller, address from, address to, uint256 tokenId) view',
]);
const LISTING_PROBE_ABI = parseAbi(['function pendingListingProceeds() view returns (uint256)']);

/** Any externally owned address works as the recipient: only the sender rule is probed. */
const PROBE_RECIPIENT: Address = '0x000000000000000000000000000000000000dEaD';

function revertData(err: unknown): Hex | null {
  const found = err instanceof BaseError ? err.walk(e => typeof (e as any)?.data === 'string') : null;
  const data = (found as any)?.data;
  return typeof data === 'string' && data.length >= 10 ? (data as Hex) : null;
}

/**
 * Whether the collection's transfer validator (ERC721-C) refuses transfers a contract makes itself.
 * A vault then cannot hand the NFT over in an offer sale; only a marketplace the collection
 * authorizes can move it, i.e. an OpenSea listing. `contractAddress` must have code on-chain.
 * A failed read (RPC error) counts as "not blocked": the on-chain call is simulated before sending.
 */
export async function isContractTransferBlocked(
  client: any,
  nft: Address,
  tokenId: bigint,
  contractAddress: Address
): Promise<boolean> {
  const validator: Address = await client
    .readContract({ address: nft, abi: CREATOR_TOKEN_ABI, functionName: 'getTransferValidator' })
    .catch(() => zeroAddress);
  if (validator === zeroAddress) return false;
  try {
    await client.readContract({
      address: validator,
      abi: TRANSFER_VALIDATOR_ABI,
      functionName: 'validateTransfer',
      args: [contractAddress, contractAddress, PROBE_RECIPIENT, tokenId],
      // The validator looks the policy up by its caller, the collection.
      account: nft,
    });
    return false;
  } catch (err) {
    return revertData(err) !== null;
  }
}

/** Only vaults that can receive a sale directly from the marketplace have this getter. */
export async function vaultSupportsNftListing(client: any, vault: Address): Promise<boolean> {
  return client
    .readContract({ address: vault, abi: LISTING_PROBE_ABI, functionName: 'pendingListingProceeds' })
    .then(() => true)
    .catch((err: unknown) => {
      // Missing function: the call reverts or returns no data. Anything else is an RPC problem.
      if (err instanceof BaseError && err.walk(e => /Revert|ZeroData/.test((e as Error).name))) return false;
      throw err;
    });
}
