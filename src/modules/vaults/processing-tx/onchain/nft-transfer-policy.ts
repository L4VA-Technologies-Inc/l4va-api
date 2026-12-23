import { BaseError, encodeFunctionData, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from 'viem';

const CREATOR_TOKEN_ABI = parseAbi(['function getTransferValidator() view returns (address)']);
const TRANSFER_VALIDATOR_ABI = parseAbi([
  'function validateTransfer(address caller, address from, address to, uint256 tokenId) view',
]);
const LISTING_PROBE_ABI = parseAbi(['function nftListing(address nftContract, uint256 tokenId) view']);
const ADAPTER_PROBE_ABI = parseAbi([
  'function orderStatus(bytes32 orderId) view returns (bool filled, bool cancelled)',
]);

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
export async function vaultSupportsNftListing(client: any, vault: Address, adapter?: Address): Promise<boolean> {
  // Two generations: vaults that settle by marketplace order status return 5 words from
  // `nftListing` and need an adapter with `orderStatus`; the first listing vaults return 4
  // words and need the first adapter. A vault only lists through an adapter of its generation.
  const data = encodeFunctionData({
    abi: LISTING_PROBE_ABI,
    functionName: 'nftListing',
    args: [zeroAddress, 0n],
  });
  let words: number;
  try {
    const res = await client.call({ to: vault, data });
    words = res?.data ? (res.data.length - 2) / 64 : 0;
  } catch (err) {
    // Missing function: the call reverts. Anything else is an RPC problem.
    if (err instanceof BaseError && err.walk(e => /Revert|ZeroData/.test((e as Error).name))) return false;
    throw err;
  }
  if (words !== 4 && words !== 5) return false;
  if (!adapter) return true;
  const adapterHasOrderStatus = await client
    .readContract({ address: adapter, abi: ADAPTER_PROBE_ABI, functionName: 'orderStatus', args: [zeroHash] })
    .then(() => true)
    .catch(() => false);
  return adapterHasOrderStatus === (words === 5);
}
