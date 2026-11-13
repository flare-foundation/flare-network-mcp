import { sha256, toBytes, type Address, type Hex } from "viem";
import { getNetworkConfig, type NetworkName } from "./config.js";

/** RewardsV2Interface.ClaimType. */
export const CLAIM_TYPES = ["DIRECT", "FEE", "WNAT", "MIRROR", "CCHAIN"] as const;

/** VPToken delegation modes: an address delegates either by percentage or (unused on Flare) by explicit amount. */
export const DELEGATION_MODES = ["NOTSET", "PERCENTAGE", "AMOUNT"] as const;

/** WNat allows percentage delegation to at most this many addresses. */
export const MAX_DELEGATES = 2;

/** Multicall3 is deployed at the canonical address on every Flare network (viem only knows it for flare/songbird). */
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** bytes20 node id → "NodeID-…" (CB58: base58 of the bytes followed by the last 4 bytes of their sha256). */
export function formatNodeId(nodeId: Hex): string {
  const bytes = toBytes(nodeId);
  const checksum = toBytes(sha256(bytes)).slice(-4);
  return `NodeID-${base58(new Uint8Array([...bytes, ...checksum]))}`;
}

/** "NodeID-…" → bytes20 node id, checking the CB58 checksum. */
export function parseNodeId(nodeId: string): Hex {
  const encoded = nodeId.trim().replace(/^NodeID-/, "");
  let n = 0n;
  for (const c of encoded) {
    const digit = BASE58.indexOf(c);
    if (digit < 0) throw new Error(`Invalid node id "${nodeId}": "${c}" is not a base58 character.`);
    n = n * 58n + BigInt(digit);
  }
  const hex = n.toString(16).padStart(48, "0");
  if (hex.length !== 48) throw new Error(`Invalid node id "${nodeId}": expected 20 bytes plus a 4-byte checksum.`);
  const id = `0x${hex.slice(0, 40)}` as Hex;
  if (formatNodeId(id) !== `NodeID-${encoded}`) throw new Error(`Invalid node id "${nodeId}": checksum mismatch.`);
  return id;
}

export interface ProviderMetadata {
  name: string;
  description?: string;
  url?: string;
  logoURI?: string;
}

const PROVIDER_LIST_URL =
  process.env.FTSO_PROVIDER_LIST_URL?.trim() ||
  "https://raw.githubusercontent.com/TowoLabs/ftso-signal-providers/master/bifrost-wallet.providerlist.json";

let providerListCache: Promise<Array<{ chainId: number; address: string } & ProviderMetadata>> | undefined;

/**
 * Names of FTSO data providers keyed by lowercased delegation address, from the community list used by wallets.
 * Names are not stored on-chain; a failed download just means no names.
 */
export async function getProviderNames(network: NetworkName): Promise<Map<string, ProviderMetadata>> {
  providerListCache ??= fetch(PROVIDER_LIST_URL, { signal: AbortSignal.timeout(5000) })
    .then((r) => (r.ok ? r.json() : { providers: [] }))
    .then((j: { providers?: Array<{ chainId: number; address: string } & ProviderMetadata> }) => j.providers ?? [])
    .catch(() => {
      providerListCache = undefined;
      return [];
    });
  const chainId = getNetworkConfig(network).chain.id;
  const map = new Map<string, ProviderMetadata>();
  for (const p of await providerListCache) {
    if (p.chainId === chainId)
      map.set(p.address.toLowerCase(), { name: p.name, description: p.description, url: p.url, logoURI: p.logoURI });
  }
  return map;
}
