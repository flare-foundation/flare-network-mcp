import { getAddress, isAddress, sliceHex, toFunctionSelector, zeroAddress, type Abi, type AbiFunction, type Address, type Hex } from "viem";
import { formatAbiItem } from "viem/utils";
import { getKnownAbis } from "./chain.js";
import { getPublicClient } from "./clients.js";
import { getNetworkConfig, type NetworkName } from "./config.js";
import { getAllContracts } from "./registry.js";

/** Accepts an address or a FlareContractRegistry name (case-insensitive, e.g. "wnat", "FtsoV2"). */
export async function resolveContract(network: NetworkName, contract: string) {
  const trimmed = contract.trim();
  if (isAddress(trimmed)) return getAddress(trimmed);
  const all = await getAllContracts(network);
  const hit = all.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
  if (!hit) {
    const close = all.filter((c) => c.name.toLowerCase().includes(trimmed.toLowerCase())).map((c) => c.name);
    throw new Error(
      `"${contract}" is neither an address nor a registry name on ${network}.${close.length ? ` Did you mean: ${close.slice(0, 10).join(", ")}?` : " Use registry_list_contracts."}`,
    );
  }
  return hit.address;
}

// ------------------------------------------------------------------ proxies

const SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeac2ee9f0bd2ba9e8a06b5c7",
} as const;

const slotAddress = (value: Hex | undefined) => {
  if (!value || /^0x0*$/.test(value)) return null;
  const a = getAddress(sliceHex(value, 12, 32));
  return a === zeroAddress ? null : a;
};

/** EIP-1967 implementation/admin/beacon slots and EIP-1167 minimal-proxy targets, read on-chain. */
export async function readProxySlots(network: NetworkName, address: Address, code: Hex) {
  const client = getPublicClient(network);
  const [impl, admin, beacon] = await Promise.all(
    Object.values(SLOTS).map((slot) => client.getStorageAt({ address, slot }).catch(() => undefined)),
  );
  const out: { type: string; implementation?: Address; admin?: Address; beacon?: Address } | null = (() => {
    const i = slotAddress(impl),
      a = slotAddress(admin),
      b = slotAddress(beacon);
    if (i || b)
      return {
        type: b ? "eip1967-beacon" : "eip1967",
        ...(i ? { implementation: i } : {}),
        ...(a ? { admin: a } : {}),
        ...(b ? { beacon: b } : {}),
      };
    const minimal = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
    if (minimal) return { type: "eip1167", implementation: getAddress(`0x${minimal[1]}`) };
    return null;
  })();
  return out;
}

// ------------------------------------------------------------------ block explorer (Blockscout)

export interface ExplorerContract {
  name: string | null;
  verified: boolean;
  abi: Abi | null;
  compilerVersion?: string;
  language?: string;
  license?: string;
  verifiedAt?: string;
  proxyType?: string | null;
  implementations: { address: Address; name: string | null }[];
}

const explorerCache = new Map<string, Promise<ExplorerContract | null>>();

/** Verified source metadata and ABI from the network's Blockscout explorer. Null when unreachable. */
export function fetchExplorerContract(network: NetworkName, address: Address): Promise<ExplorerContract | null> {
  const base = getNetworkConfig(network).chain.blockExplorers?.default.url;
  if (!base) return Promise.resolve(null);
  const key = `${network}:${address.toLowerCase()}`;
  let hit = explorerCache.get(key);
  if (!hit) {
    hit = fetch(`${base}/api/v2/smart-contracts/${address}`, { signal: AbortSignal.timeout(10_000) })
      .then(async (r) => {
        if (r.status === 404) return { name: null, verified: false, abi: null, implementations: [] };
        if (!r.ok) return null;
        const j = (await r.json()) as Record<string, unknown>;
        return {
          name: (j.name as string) ?? null,
          verified: Boolean(j.is_verified),
          abi: Array.isArray(j.abi) ? (j.abi as Abi) : null,
          compilerVersion: j.compiler_version as string | undefined,
          language: j.language as string | undefined,
          license: j.license_type as string | undefined,
          verifiedAt: j.verified_at as string | undefined,
          proxyType: (j.proxy_type as string) ?? null,
          implementations: ((j.implementations as { address_hash?: string; address?: string; name?: string }[]) ?? []).map((i) => ({
            address: getAddress((i.address_hash ?? i.address)!),
            name: i.name ?? null,
          })),
        };
      })
      .catch(() => null);
    hit.then((v) => v === null && explorerCache.delete(key));
    explorerCache.set(key, hit);
  }
  return hit;
}

// ------------------------------------------------------------------ bytecode selectors

/** 4-byte values pushed with PUSH4 in runtime code: a superset of the external function selectors. */
export function bytecodeSelectors(code: Hex): Set<Hex> {
  const bytes = Buffer.from(code.slice(2), "hex");
  const out = new Set<Hex>();
  for (let i = 0; i < bytes.length; i++) {
    const op = bytes[i];
    if (op === 0x63 && i + 4 < bytes.length) out.add(`0x${bytes.subarray(i + 1, i + 5).toString("hex")}` as Hex);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f; // skip PUSH1..PUSH32 data
  }
  return out;
}

// ------------------------------------------------------------------ ABI resolution

export interface ResolvedAbi {
  abi: Abi;
  source: string;
  /** For diamonds and proxies: which contract each function comes from. */
  origins: Map<string, string>;
}

const dedupe = (items: Abi[number][]) => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (item.type !== "function" && item.type !== "event" && item.type !== "error") return false;
    const id = `${item.type}:${formatAbiItem(item)}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

/**
 * Best available ABI: the explorer's verified ABI (merged with implementation/facet ABIs for proxies),
 * otherwise the Flare periphery and ERC ABIs matched against selectors found in the runtime bytecode.
 */
export async function resolveAbi(network: NetworkName, address: Address, code: Hex, implementation?: Address | null): Promise<ResolvedAbi> {
  const origins = new Map<string, string>();
  const explorer = await fetchExplorerContract(network, address);
  const targets = [
    ...(explorer?.implementations ?? []),
    ...(implementation && !explorer?.implementations.some((i) => i.address === implementation)
      ? [{ address: implementation, name: null }]
      : []),
  ];
  const parts: { label: string; abi: Abi }[] = [];
  if (explorer?.verified && explorer.abi) parts.push({ label: explorer.name ?? "contract", abi: explorer.abi });
  const implData = await Promise.all(targets.map(async (t) => ({ t, data: await fetchExplorerContract(network, t.address) })));
  for (const { t, data } of implData) {
    if (data?.verified && data.abi) parts.push({ label: t.name ?? data.name ?? t.address, abi: data.abi });
  }
  if (parts.length) {
    for (const p of parts) for (const item of p.abi) if (item.type === "function") origins.set(formatAbiItem(item), p.label);
    const verifiedImpls = implData.filter((d) => d.data?.verified).length;
    return {
      abi: dedupe(parts.flatMap((p) => [...p.abi])) as Abi,
      source: `verified on the block explorer${targets.length ? ` (${verifiedImpls}/${targets.length} implementations/facets verified)` : ""}`,
      origins,
    };
  }

  // Unverified: match selectors from the bytecode (the implementation's for a proxy) against known ABIs.
  const client = getPublicClient(network);
  const implCode = implementation ? await client.getCode({ address: implementation }) : undefined;
  const selectors = bytecodeSelectors(implCode ?? code);
  const known = await getKnownAbis();
  const matched: AbiFunction[] = [];
  for (const s of selectors) {
    const fns = known.functions.get(s);
    if (fns?.length) matched.push(fns[0]);
  }
  return { abi: matched, source: "not verified: functions matched from bytecode selectors against Flare periphery and ERC ABIs", origins };
}

export const functionSignature = (fn: AbiFunction) => formatAbiItem(fn);
export const selectorOf = (fn: AbiFunction) => toFunctionSelector(fn);
