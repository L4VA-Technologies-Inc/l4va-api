/** Public IPFS HTTP gateway root (`IPFS_GATEWAY`, trailing slash). Default: ipfs.io. */
export function ipfsGatewayBase(): string {
  const raw = process.env.IPFS_GATEWAY?.trim() || 'https://ipfs.io/ipfs/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/** Gateway URL for a CID (optionally with a path after it). */
export function ipfsGatewayUrl(cidPath: string): string {
  return `${ipfsGatewayBase()}${cidPath.replace(/^\/+/, '')}`;
}
