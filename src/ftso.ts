import { hexToString, isHex, pad, toHex, type Address, type Hex } from "viem";
import { ftsoV2InterfaceAbi, iFastUpdatesConfigurationAbi } from "./abis.js";
import { getPublicClient } from "./clients.js";
import { DA_LAYER_API_KEY, getNetworkConfig, type NetworkName } from "./config.js";
import { getContractAddress } from "./registry.js";

/** First byte of a feed id. Custom feeds (0x21) are deployed contracts and must be given by id. */
export const FEED_CATEGORIES = { crypto: 1, forex: 2, commodity: 3, stock: 4 } as const;
export type FeedCategory = keyof typeof FEED_CATEGORIES;

const CATEGORY_NAMES: Record<number, string> = { 1: "crypto", 2: "forex", 3: "commodity", 4: "stock", 0x21: "custom" };

/** Encodes a feed name such as "FLR/USD" as a bytes21 feed id: category byte + UTF-8 name, right-padded. */
export function encodeFeedId(name: string, category: FeedCategory = "crypto"): Hex {
  const nameHex = toHex(name);
  if ((nameHex.length - 2) / 2 > 20) throw new Error(`Feed name "${name}" is longer than 20 bytes.`);
  const categoryHex = FEED_CATEGORIES[category].toString(16).padStart(2, "0");
  return pad(`0x${categoryHex}${nameHex.slice(2)}`, { size: 21, dir: "right" });
}

export function decodeFeedId(feedId: Hex) {
  const categoryByte = parseInt(feedId.slice(2, 4), 16);
  const name = hexToString(`0x${feedId.slice(4)}`).replace(/\0+$/, "");
  return { feedId, name, category: CATEGORY_NAMES[categoryByte] ?? `0x${categoryByte.toString(16)}` };
}

/**
 * Accepts a bytes21 feed id or a feed name. Names are case-insensitive and default to a USD quote,
 * so "btc" → "BTC/USD".
 */
export function resolveFeedId(feed: string, category: FeedCategory = "crypto"): Hex {
  const trimmed = feed.trim();
  if (isHex(trimmed) && trimmed.length === 44) return trimmed.toLowerCase() as Hex;
  const name = trimmed.toUpperCase();
  return encodeFeedId(name.includes("/") ? name : `${name}/USD`, category);
}

/** Scales a feed value by its decimals. Decimals can be negative for very large values. */
export function formatFeedValue(value: bigint, decimals: number): string {
  if (decimals <= 0) return (value * 10n ** BigInt(-decimals)).toString();
  const s = value.toString().padStart(decimals + 1, "0");
  const fraction = s.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${s.slice(0, -decimals)}.${fraction}` : s.slice(0, -decimals);
}

/** Block-latency feeds currently configured in FastUpdatesConfiguration, in index order. */
export async function listFeeds(network: NetworkName) {
  const config = await getContractAddress(network, "FastUpdatesConfiguration");
  const ids = await getPublicClient(network).readContract({
    address: config,
    abi: iFastUpdatesConfigurationAbi,
    functionName: "getFeedIds",
  });
  // Removed feeds leave a zero id behind at their index.
  return ids
    .map((id, index) => ({ index, ...decodeFeedId(id) }))
    .filter((f) => !/^0x0+$/.test(f.feedId));
}

/** Throws a helpful error for feed ids that are not configured on the network. */
export async function assertFeedsSupported(network: NetworkName, feedIds: Hex[]) {
  const supported = new Set((await listFeeds(network)).map((f) => f.feedId.toLowerCase()));
  const missing = feedIds.filter((id) => !supported.has(id.toLowerCase()));
  if (missing.length) {
    const names = missing.map((id) => `${decodeFeedId(id).name} (${id})`).join(", ");
    throw new Error(`Not a block-latency feed on ${network}: ${names}. Use ftso_list_feeds to see supported feeds.`);
  }
}

/** Any funded-looking sender works: the balance is injected with a state override for the eth_call. */
const FEE_SIMULATION_SENDER: Address = "0x000000000000000000000000000000000000dEaD";

/**
 * Reads block-latency feeds from FtsoV2.getFeedsById. On mainnet the call is payable, so the fee from
 * calculateFeeByIds is attached to the eth_call (nothing is paid: it is a read-only simulation).
 */
export async function readFeeds(network: NetworkName, feedIds: Hex[]) {
  const client = getPublicClient(network);
  const ftso = await getContractAddress(network, "FtsoV2");
  const fee = await client.readContract({
    address: ftso,
    abi: ftsoV2InterfaceAbi,
    functionName: "calculateFeeByIds",
    args: [feedIds],
  });
  const { result } = await client.simulateContract({
    address: ftso,
    abi: ftsoV2InterfaceAbi,
    functionName: "getFeedsById",
    args: [feedIds],
    value: fee,
    ...(fee > 0n
      ? { account: FEE_SIMULATION_SENDER, stateOverride: [{ address: FEE_SIMULATION_SENDER, balance: fee * 2n }] }
      : {}),
  });
  const [values, decimals, timestamp] = result;
  return { ftsoV2: ftso, fee, timestamp, values, decimals };
}

export interface AnchorFeed {
  body: { votingRoundId: number; id: Hex; value: number; turnoutBIPS: number; decimals: number };
  proof: Hex[];
}

/** Scaling (anchor) feed values with Merkle proofs from the Data Availability Layer. Latest round by default. */
export async function getAnchorFeeds(network: NetworkName, feedIds: Hex[], votingRoundId?: bigint): Promise<AnchorFeed[]> {
  const cfg = getNetworkConfig(network);
  const query = votingRoundId === undefined ? "" : `?voting_round_id=${votingRoundId}`;
  const url = `${cfg.daLayerUrl}/api/v0/ftso/anchor-feeds-with-proof${query}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (DA_LAYER_API_KEY) headers["X-API-KEY"] = DA_LAYER_API_KEY;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ feed_ids: feedIds }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`DA Layer ${url} returned ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as AnchorFeed[];
}

/** Checks an anchor feed value against the Merkle root published on-chain (FtsoV2.verifyFeedData). */
export async function verifyAnchorFeed(network: NetworkName, feed: AnchorFeed) {
  const ftso = await getContractAddress(network, "FtsoV2");
  return getPublicClient(network).readContract({
    address: ftso,
    abi: ftsoV2InterfaceAbi,
    functionName: "verifyFeedData",
    args: [{ proof: feed.proof, body: feed.body }],
  });
}
