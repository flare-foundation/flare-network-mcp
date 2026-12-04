import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionData,
  erc20Abi,
  erc721Abi,
  getAddress,
  isHex,
  parseAbiItem,
  sliceHex,
  toEventSelector,
  toFunctionSelector,
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type Address,
  type BlockTag,
  type Hex,
  type Log,
} from "viem";
import { formatAbiItem } from "viem/utils";
import { fassetsErrorsAbi } from "../core/errors.js";
import { getPublicClient } from "../core/clients.js";
import type { NetworkName } from "../core/config.js";
import { getAllContracts } from "../core/registry.js";
import { executeDirectMintingWithDataAbi } from "./smart-accounts.js";

// ------------------------------------------------------------------ known ABIs (for decoding)

type AbiError = Extract<Abi[number], { type: "error" }>;

interface KnownAbis {
  events: Map<Hex, AbiEvent[]>;
  functions: Map<Hex, AbiFunction[]>;
  errors: Map<Hex, AbiError[]>;
}

let knownAbis: Promise<KnownAbis> | undefined;

/** Loads every ABI in the Flare periphery package (the package index is not importable, so files are imported one by one). */
async function loadPeripheryAbis(): Promise<Abi[]> {
  const require = createRequire(import.meta.url);
  const dir = dirname(require.resolve("@flarenetwork/flare-wagmi-periphery-package/contracts/coston2/IFdcHub"));
  const files = readdirSync(dir).filter((f) => f.endsWith(".js") && f !== "index.js");
  const modules: Record<string, unknown>[] = [];
  for (const f of files) modules.push((await import(pathToFileURL(join(dir, f)).href)) as Record<string, unknown>);
  return modules.flatMap((m) =>
    Object.entries(m)
      .filter(([k, v]) => k.endsWith("Abi") && Array.isArray(v))
      .map(([, v]) => v as Abi),
  );
}

/** Indexes events by topic0 and functions/errors by selector. Standard ERC-20/721 come first so Transfer/Approval decode as tokens. */
export function getKnownAbis(): Promise<KnownAbis> {
  knownAbis ??= (async () => {
    const abis: Abi[] = [erc20Abi, erc721Abi, fassetsErrorsAbi, executeDirectMintingWithDataAbi, ...(await loadPeripheryAbis())];
    const out: KnownAbis = { events: new Map(), functions: new Map(), errors: new Map() };
    const seen = new Set<string>();
    const add = <T>(map: Map<Hex, T[]>, key: Hex, item: T, id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      map.set(key, [...(map.get(key) ?? []), item]);
    };
    for (const item of abis.flat()) {
      if (item.type === "event") {
        // indexed flags matter for decoding (ERC-20 vs ERC-721 Transfer), so they are part of the identity
        add(out.events, toEventSelector(item), item, `e:${formatAbiItem(item)}:${item.inputs.map((i) => (i.indexed ? 1 : 0)).join("")}`);
      } else if (item.type === "function") {
        add(out.functions, toFunctionSelector(item), item, `f:${formatAbiItem(item)}`);
      } else if (item.type === "error") {
        add(out.errors, toFunctionSelector(formatAbiItem(item)), item, `x:${formatAbiItem(item)}`);
      }
    }
    return out;
  })();
  return knownAbis;
}

const signature = (item: AbiEvent | AbiFunction | AbiError) => formatAbiItem(item, { includeName: true });

/** Names positional arguments after the ABI inputs (unnamed ones become arg0, arg1, …). */
function namedArgs(inputs: readonly { name?: string }[], args: readonly unknown[] | undefined) {
  if (!args) return {};
  return Object.fromEntries(args.map((v, i) => [inputs[i]?.name || `arg${i}`, v]));
}

/** Decodes a log with the extra ABI first, then every known Flare/ERC ABI. Null when nothing matches. */
export async function decodeLog(log: Pick<Log, "data" | "topics">, extra?: AbiEvent[]) {
  const topic0 = log.topics[0];
  if (!topic0) return null;
  const known = await getKnownAbis();
  const candidates = [...(extra ?? []).filter((e) => toEventSelector(e) === topic0), ...(known.events.get(topic0) ?? [])];
  for (const event of candidates) {
    try {
      const decoded = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
      const args = Array.isArray(decoded.args) ? namedArgs(event.inputs, decoded.args) : decoded.args;
      return { eventName: decoded.eventName, signature: signature(event), args };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

// ------------------------------------------------------------------ public signature database (fallback)

const SIGNATURE_LOOKUP = process.env.SIGNATURE_LOOKUP?.trim().toLowerCase() !== "false";
const OPENCHAIN_URL = "https://api.openchain.xyz/signature-database/v1/lookup";
const signatureCache = new Map<string, Promise<string[]>>();

/**
 * Text signatures for a 4-byte selector (functions and custom errors) or an event topic0 from the
 * openchain.xyz signature database. Selectors are not unique, so results are candidates. Empty when disabled or unreachable.
 */
export function lookupSignatures(kind: "function" | "event", hash: Hex): Promise<string[]> {
  if (!SIGNATURE_LOOKUP) return Promise.resolve([]);
  const key = `${kind}:${hash.toLowerCase()}`;
  let hit = signatureCache.get(key);
  if (!hit) {
    hit = fetch(`${OPENCHAIN_URL}?${kind}=${hash}&filter=true`, { signal: AbortSignal.timeout(5000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { result?: Record<string, Record<string, { name: string }[] | null>> } | null) =>
        (body?.result?.[kind]?.[hash.toLowerCase()] ?? []).map((x) => x.name),
      )
      .catch(() => {
        signatureCache.delete(key); // retry next time
        return [];
      });
    signatureCache.set(key, hit);
  }
  return hit;
}

/** Decodes transaction calldata against every known ABI, then the public signature database. */
export async function decodeCalldata(data: Hex) {
  if (!isHex(data) || data.length < 10) return null;
  const selector = sliceHex(data, 0, 4);
  const known = await getKnownAbis();
  for (const fn of known.functions.get(selector) ?? []) {
    try {
      const decoded = decodeFunctionData({ abi: [fn], data });
      return { selector, functionName: decoded.functionName, signature: signature(fn), args: namedArgs(fn.inputs, decoded.args) };
    } catch {
      // try the next candidate
    }
  }
  const guesses = await lookupSignatures("function", selector);
  for (const sig of guesses) {
    try {
      const fn = parseAbiItem(`function ${sig}`) as AbiFunction;
      const decoded = decodeFunctionData({ abi: [fn], data });
      return {
        selector,
        functionName: decoded.functionName,
        signature: sig,
        args: namedArgs(fn.inputs, decoded.args),
        source: "openchain signature database (unverified guess)",
      };
    } catch {
      // signature does not fit the calldata
    }
  }
  return {
    selector,
    functionName: null,
    note: "Unknown selector (not in the Flare periphery or ERC-20/721 ABIs, nor the public signature database).",
  };
}

/** Decodes revert data: Error(string), Panic(uint256), a known custom error, or a custom error from the public signature database. */
export async function decodeRevertData(data: Hex) {
  if (!isHex(data) || data.length < 10) return null;
  const selector = sliceHex(data, 0, 4);
  const known = await getKnownAbis();
  const custom = known.errors.get(selector) ?? [];
  try {
    const decoded = decodeErrorResult({ abi: custom, data });
    const item = custom.find((e) => e.name === decoded.errorName);
    return { errorName: decoded.errorName, args: item ? namedArgs(item.inputs, decoded.args) : decoded.args };
  } catch {
    // fall through to the signature database
  }
  for (const sig of await lookupSignatures("function", selector)) {
    try {
      const item = parseAbiItem(`error ${sig}`) as AbiError;
      const decoded = decodeErrorResult({ abi: [item], data });
      return {
        errorName: decoded.errorName,
        signature: sig,
        args: namedArgs(item.inputs, decoded.args),
        source: "openchain signature database (unverified guess)",
      };
    } catch {
      // signature does not fit
    }
  }
  return { errorName: null, selector, data };
}

// ------------------------------------------------------------------ registry names for addresses

const nameCache = new Map<NetworkName, { at: number; names: Map<string, string> }>();
const NAME_TTL_MS = 10 * 60 * 1000;

/** Address → FlareContractRegistry name (lowercased keys), cached for 10 minutes. Empty on failure. */
export async function contractNames(network: NetworkName): Promise<Map<string, string>> {
  const hit = nameCache.get(network);
  if (hit && Date.now() - hit.at < NAME_TTL_MS) return hit.names;
  try {
    const all = await getAllContracts(network);
    const names = new Map(all.map((c) => [c.address.toLowerCase(), c.name]));
    nameCache.set(network, { at: Date.now(), names });
    return names;
  } catch {
    return hit?.names ?? new Map();
  }
}

export const labelAddress = (names: Map<string, string>, address: Address | null | undefined) =>
  address
    ? { address: getAddress(address), ...(names.get(address.toLowerCase()) ? { contract: names.get(address.toLowerCase()) } : {}) }
    : null;

// ------------------------------------------------------------------ block references

type BlockRef = { blockHash: Hex } | { blockNumber: bigint } | { blockTag: BlockTag };

const BLOCK_TAGS = ["latest", "earliest", "pending", "safe", "finalized"] as const;

/** Parses a block number (decimal or 0x), a 32-byte block hash, or a tag. */
export function parseBlockRef(value: string | number | undefined): BlockRef {
  if (value === undefined || value === "") return { blockTag: "latest" };
  const v = String(value).trim();
  if ((BLOCK_TAGS as readonly string[]).includes(v)) return { blockTag: v as BlockTag };
  if (/^0x[0-9a-fA-F]{64}$/.test(v)) return { blockHash: v as Hex };
  try {
    const n = BigInt(v);
    if (n >= 0n) return { blockNumber: n };
  } catch {
    // fall through
  }
  throw new Error(`Invalid block "${v}": use a number, a 0x block hash, or one of ${BLOCK_TAGS.join(", ")}.`);
}

/** Public Flare RPCs cap eth_getLogs at 30 blocks per request. */
export const LOGS_CHUNK_BLOCKS = BigInt(process.env.LOGS_CHUNK_BLOCKS?.trim() || 30);
/** Upper bound on the block span one chain_get_logs call will scan. */
export const LOGS_MAX_BLOCKS = BigInt(process.env.LOGS_MAX_BLOCKS?.trim() || 3000);

const tokenCache = new Map<string, Promise<{ symbol: string; decimals: number } | null>>();

/** ERC-20 symbol and decimals of an address, cached; null when it is not a token. */
export function tokenInfo(network: NetworkName, address: Address) {
  const key = `${network}:${address.toLowerCase()}`;
  let hit = tokenCache.get(key);
  if (!hit) {
    const client = getPublicClient(network);
    hit = Promise.all([
      client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
      client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
    ]).then(
      ([symbol, decimals]) => ({ symbol, decimals }),
      () => null,
    );
    tokenCache.set(key, hit);
  }
  return hit;
}

export const isoTime = (ts: bigint) => new Date(Number(ts) * 1000).toISOString();
