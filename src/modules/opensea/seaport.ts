import { encodeAbiParameters, hashStruct, type Address, type Hex } from 'viem';

/** Seaport 1.6, same address on Robinhood mainnet (4663) and testnet (46630). */
export const SEAPORT_1_6: Address = '0x0000000000000068F116a894984e2DB1123eB395';

/** OpenSea's marketplace-fee recipient in Seaport orders (same on every chain). */
export const OPENSEA_FEE_RECIPIENT: Address = '0x0000a26b00c1F0DF003000390027140000fAa719';

export interface OrderFeeSplit {
  /** Paid to OpenSea. */
  marketplaceFeeWei: string;
  /** Paid to everyone else except the seller: collection royalties. */
  royaltyFeeWei: string;
}

/**
 * Splits the fee items of an order into the OpenSea fee and creator royalties. `seller` receives
 * the rest of the price; for a WETH offer pass null (every WETH consideration item is a fee).
 */
export function splitOrderFees(order: SeaportSignedOrderJson, seller: string | null): OrderFeeSplit {
  const p = order.parameters;
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const sellerAddr = seller ?? p.offerer;
  let marketplace = 0n;
  let royalty = 0n;
  for (const c of p.consideration) {
    const t = Number(c.itemType);
    if (t !== SeaportItemType.NATIVE && t !== SeaportItemType.ERC20) continue;
    if (seller !== null && eq(c.recipient, sellerAddr)) continue;
    if (eq(c.recipient, OPENSEA_FEE_RECIPIENT)) marketplace += BigInt(c.endAmount);
    else royalty += BigInt(c.endAmount);
  }
  return { marketplaceFeeWei: marketplace.toString(), royaltyFeeWei: royalty.toString() };
}

export enum SeaportItemType {
  NATIVE = 0,
  ERC20 = 1,
  ERC721 = 2,
  ERC1155 = 3,
  ERC721_WITH_CRITERIA = 4,
  ERC1155_WITH_CRITERIA = 5,
}

export enum SeaportSide {
  OFFER = 0,
  CONSIDERATION = 1,
}

/** JSON form of a Seaport item (numbers as decimal strings), as OpenSea returns it. */
export interface SeaportOfferItemJson {
  itemType: number;
  token: string;
  identifierOrCriteria: string;
  startAmount: string;
  endAmount: string;
}

export interface SeaportConsiderationItemJson extends SeaportOfferItemJson {
  recipient: string;
}

/** `OrderComponents` (what is signed) plus `totalOriginalConsiderationItems` (what is filled). */
export interface SeaportOrderParametersJson {
  offerer: string;
  zone: string;
  offer: SeaportOfferItemJson[];
  consideration: SeaportConsiderationItemJson[];
  orderType: number;
  startTime: string;
  endTime: string;
  zoneHash: string;
  salt: string;
  conduitKey: string;
  counter: string;
  totalOriginalConsiderationItems?: string | number;
}

/** A signed order: OpenSea's `protocol_data`, and what the app stores for its own offers. */
export interface SeaportSignedOrderJson {
  parameters: SeaportOrderParametersJson;
  signature: string;
  /** Zone extra data (OpenSea signed-zone orders get it from the fulfillment endpoint). */
  extraData?: string;
}

export interface SeaportCriteriaResolverJson {
  orderIndex: string | number;
  side: number;
  index: string | number;
  identifier: string;
  criteriaProof: string[];
}

export const SEAPORT_EIP712_TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' },
    { name: 'zone', type: 'address' },
    { name: 'offer', type: 'OfferItem[]' },
    { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' },
    { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' },
    { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
  ],
  ConsiderationItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
} as const;

export function seaportDomain(chainId: number, seaport: Address = SEAPORT_1_6) {
  return { name: 'Seaport', version: '1.6', chainId, verifyingContract: seaport } as const;
}

/** The order's typed-data message (bigints), for `verifyTypedData` / `hashStruct`. */
export function orderComponentsMessage(p: SeaportOrderParametersJson) {
  return {
    offerer: p.offerer as Address,
    zone: p.zone as Address,
    offer: p.offer.map(o => ({
      itemType: Number(o.itemType),
      token: o.token as Address,
      identifierOrCriteria: BigInt(o.identifierOrCriteria),
      startAmount: BigInt(o.startAmount),
      endAmount: BigInt(o.endAmount),
    })),
    consideration: p.consideration.map(c => ({
      itemType: Number(c.itemType),
      token: c.token as Address,
      identifierOrCriteria: BigInt(c.identifierOrCriteria),
      startAmount: BigInt(c.startAmount),
      endAmount: BigInt(c.endAmount),
      recipient: c.recipient as Address,
    })),
    orderType: Number(p.orderType),
    startTime: BigInt(p.startTime),
    endTime: BigInt(p.endTime),
    zoneHash: p.zoneHash as Hex,
    salt: BigInt(p.salt),
    conduitKey: p.conduitKey as Hex,
    counter: BigInt(p.counter),
  };
}

/** Seaport's order hash (= `Seaport.getOrderHash`), computed locally. */
export function seaportOrderHash(p: SeaportOrderParametersJson): Hex {
  return hashStruct({ data: orderComponentsMessage(p), primaryType: 'OrderComponents', types: SEAPORT_EIP712_TYPES });
}

// ---------------------------------------------------------------------------
// ABI encoding for SeaportNftAdapter.protocolParams
// ---------------------------------------------------------------------------

const ITEM_COMPONENTS = [
  { name: 'itemType', type: 'uint8' },
  { name: 'token', type: 'address' },
  { name: 'identifierOrCriteria', type: 'uint256' },
  { name: 'startAmount', type: 'uint256' },
  { name: 'endAmount', type: 'uint256' },
] as const;

const ADVANCED_ORDER = {
  name: 'order',
  type: 'tuple',
  components: [
    {
      name: 'parameters',
      type: 'tuple',
      components: [
        { name: 'offerer', type: 'address' },
        { name: 'zone', type: 'address' },
        { name: 'offer', type: 'tuple[]', components: ITEM_COMPONENTS },
        {
          name: 'consideration',
          type: 'tuple[]',
          components: [...ITEM_COMPONENTS, { name: 'recipient', type: 'address' }],
        },
        { name: 'orderType', type: 'uint8' },
        { name: 'startTime', type: 'uint256' },
        { name: 'endTime', type: 'uint256' },
        { name: 'zoneHash', type: 'bytes32' },
        { name: 'salt', type: 'uint256' },
        { name: 'conduitKey', type: 'bytes32' },
        { name: 'totalOriginalConsiderationItems', type: 'uint256' },
      ],
    },
    { name: 'numerator', type: 'uint120' },
    { name: 'denominator', type: 'uint120' },
    { name: 'signature', type: 'bytes' },
    { name: 'extraData', type: 'bytes' },
  ],
} as const;

const CRITERIA_RESOLVERS = {
  name: 'resolvers',
  type: 'tuple[]',
  components: [
    { name: 'orderIndex', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'index', type: 'uint256' },
    { name: 'identifier', type: 'uint256' },
    { name: 'criteriaProof', type: 'bytes32[]' },
  ],
} as const;

function advancedOrderValue(order: SeaportSignedOrderJson) {
  const m = orderComponentsMessage(order.parameters);
  const rest: Partial<typeof m> = { ...m };
  delete rest.counter;
  return {
    parameters: {
      ...rest,
      totalOriginalConsiderationItems: BigInt(
        order.parameters.totalOriginalConsiderationItems ?? order.parameters.consideration.length
      ),
    },
    numerator: 1n,
    denominator: 1n,
    signature: (order.signature || '0x') as Hex,
    extraData: (order.extraData || '0x') as Hex,
  };
}

function resolversValue(resolvers: SeaportCriteriaResolverJson[]) {
  return resolvers.map(r => ({
    orderIndex: BigInt(r.orderIndex),
    side: Number(r.side),
    index: BigInt(r.index),
    identifier: BigInt(r.identifier),
    criteriaProof: r.criteriaProof as Hex[],
  }));
}

/**
 * A collection/trait offer names the NFT by criteria; the fulfiller must resolve it to the token
 * being sold. A wildcard (criteria 0) needs no proof; a trait merkle root needs one from OpenSea.
 */
export function defaultResolvers(order: SeaportSignedOrderJson, tokenId: bigint): SeaportCriteriaResolverJson[] {
  return order.parameters.consideration
    .map((c, index) => ({ c, index }))
    .filter(({ c }) => Number(c.itemType) === SeaportItemType.ERC721_WITH_CRITERIA)
    .map(({ index }) => ({
      orderIndex: 0,
      side: SeaportSide.CONSIDERATION,
      index,
      identifier: tokenId.toString(),
      criteriaProof: [],
    }));
}

/** `sellNft` / `openPosition` params: `abi.encode(AdvancedOrder, CriteriaResolver[])`. */
export function encodeOrderParams(order: SeaportSignedOrderJson, resolvers: SeaportCriteriaResolverJson[]): Hex {
  return encodeAbiParameters([ADVANCED_ORDER, CRITERIA_RESOLVERS], [
    advancedOrderValue(order),
    resolversValue(resolvers),
  ] as any);
}

/** `closePosition` params: `abi.encode(address nft, uint256 tokenId, AdvancedOrder, CriteriaResolver[])`. */
export function encodeCloseParams(
  nft: Address,
  tokenId: bigint,
  order: SeaportSignedOrderJson,
  resolvers: SeaportCriteriaResolverJson[]
): Hex {
  return encodeAbiParameters(
    [{ name: 'nft', type: 'address' }, { name: 'tokenId', type: 'uint256' }, ADVANCED_ORDER, CRITERIA_RESOLVERS],
    [nft, tokenId, advancedOrderValue(order), resolversValue(resolvers)] as any
  );
}

// ---------------------------------------------------------------------------
// Order inspection
// ---------------------------------------------------------------------------

export interface OfferSummary {
  /** WETH the buyer pays in total. */
  price: bigint;
  /** WETH paid out of it to fee / royalty recipients. */
  fees: bigint;
  /** What the seller (the adapter) keeps: price − fees. */
  sellerGross: bigint;
}

/**
 * Checks that `order` is a WETH offer for `nft`/`tokenId` in the shape `SeaportNftAdapter` accepts
 * and returns its amounts. Throws with a readable reason otherwise.
 */
export function inspectWethOffer(
  order: SeaportSignedOrderJson,
  weth: string,
  nft: string,
  tokenId: bigint,
  allowedFeeRecipients?: string[],
  allowTraitCriteria = false
): OfferSummary {
  const p = order.parameters;
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (p.offer.length !== 1) throw new Error('offer must have exactly one item');
  const o = p.offer[0];
  if (Number(o.itemType) !== SeaportItemType.ERC20 || !eq(o.token, weth)) throw new Error('offer must be in WETH');
  if (o.startAmount !== o.endAmount) throw new Error('offer amount must be fixed');

  let nftSeen = false;
  let fees = 0n;
  for (const c of p.consideration) {
    const t = Number(c.itemType);
    if (t === SeaportItemType.ERC20) {
      if (!eq(c.token, weth)) throw new Error('fees must be in WETH');
      if (allowedFeeRecipients && !allowedFeeRecipients.some(r => eq(r, c.recipient))) {
        throw new Error(`fee recipient ${c.recipient} is not allowed`);
      }
      // A fee that moves over time would be paid at its fill-time amount, not the one counted here.
      if (BigInt(c.startAmount) !== BigInt(c.endAmount)) throw new Error('fee amounts must be fixed');
      fees += BigInt(c.endAmount);
    } else if (t === SeaportItemType.ERC721 || t === SeaportItemType.ERC721_WITH_CRITERIA) {
      if (nftSeen || !eq(c.token, nft) || c.endAmount !== '1') throw new Error('order must ask for exactly this NFT');
      if (t === SeaportItemType.ERC721 && BigInt(c.identifierOrCriteria) !== tokenId) {
        throw new Error('order is for a different token');
      }
      if (t === SeaportItemType.ERC721_WITH_CRITERIA && BigInt(c.identifierOrCriteria) !== 0n && !allowTraitCriteria) {
        // Trait offers need a merkle proof only OpenSea can supply; they are filled through its
        // fulfillment data, not built here.
        throw new Error('trait offers are not supported');
      }
      if (!eq(c.recipient, p.offerer)) throw new Error('NFT must go to the offerer');
      nftSeen = true;
    } else {
      throw new Error('unsupported consideration item');
    }
  }
  if (!nftSeen) throw new Error('order does not ask for an NFT');
  const price = BigInt(o.endAmount);
  if (fees >= price) throw new Error('fees exceed the offer');
  return { price, fees, sellerGross: price - fees };
}

/** Checks a native-priced listing of one ERC-721 and returns its total price and the NFT. */
export function inspectEthListing(order: SeaportSignedOrderJson): { price: bigint; nft: Address; tokenId: bigint } {
  const p = order.parameters;
  if (p.offer.length !== 1 || Number(p.offer[0].itemType) !== SeaportItemType.ERC721) {
    throw new Error('listing must offer exactly one ERC-721');
  }
  let price = 0n;
  for (const c of p.consideration) {
    if (Number(c.itemType) !== SeaportItemType.NATIVE) throw new Error('listing must be priced in ETH');
    if (c.startAmount !== c.endAmount) throw new Error('listing price must be fixed');
    price += BigInt(c.endAmount);
  }
  if (price === 0n) throw new Error('listing has no price');
  return { price, nft: p.offer[0].token as Address, tokenId: BigInt(p.offer[0].identifierOrCriteria) };
}

export const SEAPORT_ABI = [
  {
    type: 'function',
    name: 'getOrderStatus',
    stateMutability: 'view',
    inputs: [{ name: 'orderHash', type: 'bytes32' }],
    outputs: [
      { name: 'isValidated', type: 'bool' },
      { name: 'isCancelled', type: 'bool' },
      { name: 'totalFilled', type: 'uint256' },
      { name: 'totalSize', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'getCounter',
    stateMutability: 'view',
    inputs: [{ name: 'offerer', type: 'address' }],
    outputs: [{ name: 'counter', type: 'uint256' }],
  },
] as const;

export const SEAPORT_NFT_ADAPTER_ABI = [
  {
    type: 'function',
    name: 'holderOf',
    stateMutability: 'view',
    inputs: [{ name: 'vault', type: 'address' }],
    outputs: [{ type: 'address' }],
  },
  {
    type: 'function',
    name: 'predictHolder',
    stateMutability: 'view',
    inputs: [{ name: 'vault', type: 'address' }],
    outputs: [{ type: 'address' }],
  },
  {
    type: 'event',
    name: 'NftBought',
    inputs: [
      { name: 'vault', type: 'address', indexed: true },
      { name: 'nft', type: 'address', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'seller', type: 'address', indexed: false },
      { name: 'cost', type: 'uint256', indexed: false },
    ],
  },
] as const;

export const ERC721_MIN_ABI = [
  {
    type: 'function',
    name: 'ownerOf',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ type: 'address' }],
  },
] as const;

export const ERC20_MIN_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'o', type: 'address' },
      { name: 's', type: 'address' },
    ],
    outputs: [{ type: 'uint256' }],
  },
] as const;

// ---------------------------------------------------------------------------
// Fixed-price listings by the vault (SeaportNftListingAdapter)
// ---------------------------------------------------------------------------

/** Conduit OpenSea listings on Robinhood use; it moves the NFT when the order is filled. */
export const OPENSEA_LISTING_CONDUIT_KEY: Hex = '0x61159fefdfada89302ed55f8b9e89e2d67d8258712b3a3f89aa88525877f1d5e';

const ORDER_COMPONENTS = {
  name: 'order',
  type: 'tuple',
  components: [
    { name: 'offerer', type: 'address' },
    { name: 'zone', type: 'address' },
    { name: 'offer', type: 'tuple[]', components: ITEM_COMPONENTS },
    {
      name: 'consideration',
      type: 'tuple[]',
      components: [...ITEM_COMPONENTS, { name: 'recipient', type: 'address' }],
    },
    { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' },
    { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' },
    { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
} as const;

/** `protocolParams` of SeaportNftListingAdapter: `abi.encode(OrderComponents)`. */
export function encodeListingParams(p: SeaportOrderParametersJson): Hex {
  return encodeAbiParameters([ORDER_COMPONENTS], [orderComponentsMessage(p)]);
}
