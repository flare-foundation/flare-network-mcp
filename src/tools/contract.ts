import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  parseAbi,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from "viem";
import { formatAbiItem } from "viem/utils";
import { z } from "zod";
import { contractNames, decodeRevertData, lookupSignatures, parseBlockRef } from "../protocols/chain.js";
import { getPublicClient } from "../core/clients.js";
import { bytecodeSelectors, fetchExplorerContract, readProxySlots, resolveAbi, resolveContract } from "../protocols/contract.js";
import { getNetworkConfig, type NetworkName } from "../core/config.js";
import { coerceToAbi } from "../protocols/fdc.js";
import { feedNamesIn } from "../protocols/ftso.js";
import { amount, describeError } from "../core/format.js";
import { MULTICALL3 } from "../protocols/staking.js";
import { amountOut, networkOut, networkParam, optionalAddressParam, readAnnotations } from "./common.js";
import { defineTool, type ToolList } from "./define.js";

const contractParam = z
  .string()
  .min(1)
  .describe('Contract address, or a FlareContractRegistry name such as "WNat", "FtsoV2" or "AssetManagerFXRP"');

const ERC165 = parseAbi(["function supportsInterface(bytes4) view returns (bool)"]);
const INTERFACES = { "ERC-721": "0x80ac58cd", "ERC-1155": "0xd9b67a26", "ERC-2981 (royalties)": "0x2a55205a" } as const;

const params = (ps: readonly AbiParameter[]) =>
  ps
    .map((p) =>
      formatAbiItem({ type: "function", name: "x", inputs: [p], outputs: [], stateMutability: "view" }, { includeName: true }).slice(2, -1),
    )
    .join(", ");

/** "name(type arg, …) view returns (type out, …)" */
const describeFunction = (f: AbiFunction) =>
  `${f.name}(${params(f.inputs)})${f.stateMutability === "nonpayable" ? "" : ` ${f.stateMutability}`}${f.outputs.length ? ` returns (${params(f.outputs)})` : ""}`;

/** Single output → the value; several → an object keyed by output name (or index). */
/** `{ feedNames }` when a value holds FTSO feed ids, else nothing. */
function withFeedNames(value: unknown) {
  const feedNames = feedNamesIn(value);
  return Object.keys(feedNames).length ? { feedNames } : {};
}

function shapeOutput(fn: AbiFunction, result: unknown) {
  if (fn.outputs.length > 1 && Array.isArray(result)) return Object.fromEntries(fn.outputs.map((o, i) => [o.name || `${i}`, result[i]]));
  return result;
}

/** JSON args → ABI values: integers to bigint, "true"/"false" to bool, tuples and arrays recursively. */
function coerceArg(value: unknown, param: AbiParameter): unknown {
  if (param.type === "bool" && typeof value === "string") return value === "true";
  if (param.type.endsWith("]") && Array.isArray(value)) {
    const inner = { ...param, type: param.type.slice(0, param.type.lastIndexOf("[")) } as AbiParameter;
    return value.map((v) => coerceArg(v, inner));
  }
  return coerceToAbi(value, param);
}

async function inspectAddress(network: NetworkName, address: Address) {
  const base = getNetworkConfig(network).chain.blockExplorers?.default.url;
  if (!base) return null;
  try {
    const r = await fetch(`${base}/api/v2/addresses/${address}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const j = (await r.json()) as Record<string, unknown>;
    return {
      creator: (j.creator_address_hash as string) ?? null,
      creationTx: (j.creation_transaction_hash ?? j.creation_tx_hash) as string | null,
    };
  } catch {
    return null;
  }
}

export function registerContractTools(tools: ToolList) {
  defineTool(
    tools,
    "contract_explore",
    {
      title: "Contract: explore",
      description:
        "Explore any address: EOA vs contract (and EIP-7702 delegation), registry name, verification and compiler from the block explorer, creator, " +
        "proxy type with implementation/admin/beacon (EIP-1967, EIP-1167, EIP-2535 diamond facets), ERC-20/721/1155 detection, " +
        "the functions (read and write, with selectors) and events of its ABI, and the current value of every no-argument view function. " +
        "Unverified contracts are matched against Flare periphery/ERC ABIs by the selectors in their bytecode, with signature-database guesses for the rest.",
      inputSchema: z.object({
        network: networkParam,
        contract: contractParam,
        filter: z.string().optional().describe('Only list functions/events whose name contains this (case-insensitive), e.g. "redeem"'),
        readState: z.boolean().optional().describe("Call every no-argument view function and show the results (default true)"),
        maxReads: z.number().int().min(0).max(200).optional().describe("Max view functions to call for state (default 60)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        address: z.string(),
        registryName: z.string().nullable().describe("FlareContractRegistry name, when registered"),
        explorer: z.string().optional(),
        balance: amountOut,
        type: z.enum(["EOA", "EOA with EIP-7702 delegation", "contract"]),
        nonce: z.number(),
        note: z.string().optional(),
        delegatedTo: z.string().optional().describe("EIP-7702 delegate"),
        codeSize: z.number().optional().describe("Bytes"),
        verification: z
          .union([
            z.object({
              name: z.string().nullable(),
              verified: z.boolean(),
              compiler: z.string().optional(),
              language: z.string().optional(),
              license: z.string().optional(),
              verifiedAt: z.string().optional(),
            }),
            z.string(),
          ])
          .optional()
          .describe("Block explorer verification, or a note when the explorer is unreachable"),
        creator: z.string().nullable().optional(),
        creationTx: z.string().nullable().optional(),
        proxy: z
          .object({
            type: z.string().nullable().optional().describe("eip1967, eip1967-beacon, eip1167, or the explorer's proxy type (eip2535, …)"),
            implementation: z.string().optional(),
            admin: z.string().optional(),
            beacon: z.string().optional(),
            implementations: z.array(z.object({ address: z.string(), name: z.string().nullable() })).optional(),
          })
          .nullable()
          .optional(),
        token: z
          .object({ name: z.string().optional(), symbol: z.string(), decimals: z.number(), totalSupply: amountOut.optional() })
          .optional(),
        interfaces: z.array(z.string()).optional().describe("ERC-165 interfaces the contract reports"),
        abiSource: z.string().optional(),
        functions: z
          .object({ read: z.array(z.string()), write: z.array(z.string()) })
          .optional()
          .describe("Human-readable signatures; [facet] marks the diamond facet"),
        events: z.array(z.string()).optional(),
        state: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Result of each no-argument view function, or { error } when it reverted"),
        stateNote: z.string().optional(),
        feedNames: z.record(z.string(), z.string()).optional().describe("FTSO feed ids in the state, decoded to names"),
        unknownSelectors: z.array(z.object({ selector: z.string(), guesses: z.array(z.string()) })).optional(),
        unknownSelectorsNote: z.string().optional(),
        hint: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, contract, filter, readState = true, maxReads = 60 }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const address = await resolveContract(cfg.name, contract);
      const explorerUrl = cfg.chain.blockExplorers?.default.url ? `${cfg.chain.blockExplorers.default.url}/address/${address}` : undefined;
      const [code, balance, nonce, names] = await Promise.all([
        client.getCode({ address }),
        client.getBalance({ address }),
        client.getTransactionCount({ address }),
        contractNames(cfg.name),
      ]);
      const native = cfg.chain.nativeCurrency.symbol;
      const base = {
        network: cfg.name,
        address,
        registryName: names.get(address.toLowerCase()) ?? null,
        explorer: explorerUrl,
        balance: amount(balance, 18, native),
      };

      if (!code || code === "0x")
        return {
          ...base,
          type: "EOA" as const,
          nonce,
          note: "No code at this address: an externally owned account (or a contract not deployed on this network).",
        };
      if (code.toLowerCase().startsWith("0xef0100") && code.length === 48) {
        return { ...base, type: "EOA with EIP-7702 delegation" as const, nonce, delegatedTo: `0x${code.slice(8)}` };
      }

      const [proxy, explorer, creation] = await Promise.all([
        readProxySlots(cfg.name, address, code),
        fetchExplorerContract(cfg.name, address),
        inspectAddress(cfg.name, address),
      ]);
      const { abi, source, origins } = await resolveAbi(cfg.name, address, code, proxy?.implementation);
      const fns = abi.filter((x): x is AbiFunction => x.type === "function");
      const q = filter?.toLowerCase();
      const visible = q ? fns.filter((f) => f.name.toLowerCase().includes(q)) : fns;
      const line = (f: AbiFunction) => {
        const origin = origins.get(formatAbiItem(f));
        return `${describeFunction(f)}${origin && explorer?.proxyType === "eip2535" ? ` [${origin}]` : ""}`;
      };
      const isRead = (f: AbiFunction) => f.stateMutability === "view" || f.stateMutability === "pure";
      const events = abi
        .filter((x) => x.type === "event")
        .filter((e) => !q || e.name.toLowerCase().includes(q))
        .map((e) => formatAbiItem(e, { includeName: true }).replace(/^event /, ""));

      // Token / interface detection
      const [erc20, interfaces] = await Promise.all([
        Promise.all(
          ["name", "symbol", "decimals", "totalSupply"].map((fn) =>
            client.readContract({ address, abi: erc20Abi, functionName: fn as "name" }).catch(() => undefined),
          ),
        ),
        Promise.all(
          Object.entries(INTERFACES).map(async ([label, id]) =>
            (await client.readContract({ address, abi: ERC165, functionName: "supportsInterface", args: [id] }).catch(() => false))
              ? label
              : null,
          ),
        ),
      ]);
      const [tokenName, symbol, decimals, totalSupply] = erc20 as [string?, string?, number?, bigint?];
      const token =
        symbol !== undefined && decimals !== undefined
          ? {
              name: tokenName,
              symbol,
              decimals,
              ...(totalSupply !== undefined ? { totalSupply: amount(totalSupply, decimals, symbol) } : {}),
            }
          : undefined;

      // State: every no-argument view function
      let state: Record<string, unknown> | undefined;
      let stateNote: string | undefined;
      if (readState) {
        const getters = fns.filter((f) => isRead(f) && f.inputs.length === 0 && (!q || f.name.toLowerCase().includes(q)));
        const selected = getters.slice(0, maxReads);
        if (getters.length > selected.length)
          stateNote = `Read ${selected.length} of ${getters.length} no-argument view functions (raise maxReads for more).`;
        if (selected.length) {
          const results = await client.multicall({
            multicallAddress: MULTICALL3,
            allowFailure: true,
            contracts: selected.map((f) => ({ address, abi: [f] as Abi, functionName: f.name })),
          });
          state = Object.fromEntries(
            selected.map((f, i) => {
              const r = results[i];
              return [f.name, r.status === "success" ? shapeOutput(f, r.result) : { error: describeError(r.error).split("\n")[0] }];
            }),
          );
        }
      }

      // Unverified contracts: guess the selectors no known ABI explains
      let unknownSelectors: { selector: Hex; guesses: string[] }[] | undefined;
      if (!source.startsWith("verified")) {
        const implCode = proxy?.implementation ? await client.getCode({ address: proxy.implementation }) : undefined;
        const known = new Set(fns.map((f) => toFunctionSelector(f)));
        const all = [...bytecodeSelectors(implCode ?? code)].filter((s) => !known.has(s));
        unknownSelectors = await Promise.all(
          all.slice(0, 40).map(async (selector) => ({ selector, guesses: (await lookupSignatures("function", selector)).slice(0, 3) })),
        );
        unknownSelectors = unknownSelectors.filter((u) => u.guesses.length);
      }

      return {
        ...base,
        type: "contract" as const,
        codeSize: (code.length - 2) / 2,
        nonce,
        verification: explorer
          ? {
              name: explorer.name,
              verified: explorer.verified,
              compiler: explorer.compilerVersion,
              language: explorer.language,
              license: explorer.license,
              verifiedAt: explorer.verifiedAt,
            }
          : "block explorer unreachable",
        ...(creation ? { creator: creation.creator, creationTx: creation.creationTx } : {}),
        proxy:
          proxy || explorer?.proxyType
            ? {
                type: proxy?.type ?? explorer?.proxyType,
                ...proxy,
                ...(explorer?.implementations.length ? { implementations: explorer.implementations } : {}),
              }
            : null,
        ...(token ? { token } : {}),
        ...(interfaces.some(Boolean) ? { interfaces: interfaces.filter((i) => i !== null) } : {}),
        abiSource: source,
        functions: {
          read: visible.filter(isRead).map(line),
          write: visible.filter((f) => !isRead(f)).map(line),
        },
        events,
        ...(state ? { state } : {}),
        ...(stateNote ? { stateNote } : {}),
        ...withFeedNames(state),
        ...(unknownSelectors?.length
          ? {
              unknownSelectors,
              unknownSelectorsNote:
                "Selectors in the bytecode not covered above, with unverified guesses from the openchain signature database (PUSH4 constants can also be non-selectors).",
            }
          : {}),
        hint: "Use contract_read to call any read function with arguments.",
      };
    },
  );

  defineTool(
    tools,
    "contract_read",
    {
      title: "Contract: read",
      description:
        "Call any function of a contract with eth_call and decode the result. The ABI comes from the block explorer (verified source, including proxy implementations and diamond facets), " +
        'the Flare periphery ABIs, or a signature you pass (e.g. "function balanceOf(address) view returns (uint256)"). ' +
        "Non-view functions are only simulated (nothing is sent); pass `from` to set msg.sender.",
      inputSchema: z.object({
        network: networkParam,
        contract: contractParam,
        function: z
          .string()
          .min(1)
          .describe(
            'Function name ("balanceOf"), signature ("balanceOf(address)"), or full human-readable ABI ("function balanceOf(address) view returns (uint256)")',
          ),
        args: z
          .array(z.unknown())
          .optional()
          .describe('Arguments in order; integers as strings or numbers, tuples as objects or arrays, e.g. ["0xabc…", "1000"]'),
        from: optionalAddressParam("msg.sender for the call"),
        block: z.union([z.string(), z.number()]).optional().describe("Block number, hash or tag (default latest)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        address: z.string(),
        function: z.string().describe("Human-readable signature that was called"),
        callType: z.enum(["view", "simulated (not sent)"]),
        args: z.record(z.string(), z.unknown()).describe("Arguments as encoded, by name"),
        result: z.unknown().describe("One output as a value; several as an object keyed by output name"),
        feedNames: z.record(z.string(), z.string()).optional().describe("FTSO feed ids in the result, decoded to names"),
        abiSource: z.string(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, contract, function: fnInput, args = [], from, block }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const address = await resolveContract(cfg.name, contract);
      const trimmed = fnInput.trim();

      let candidates: AbiFunction[];
      let abiSource: string;
      if (/^function\s/.test(trimmed)) {
        candidates = parseAbi([trimmed] as readonly string[]).filter((x): x is AbiFunction => x.type === "function");
        abiSource = "signature passed in";
      } else {
        const code = await client.getCode({ address });
        if (!code || code === "0x") throw new Error(`${address} has no code on ${cfg.name}.`);
        const proxy = await readProxySlots(cfg.name, address, code);
        const resolved = await resolveAbi(cfg.name, address, code, proxy?.implementation);
        abiSource = resolved.source;
        const name = trimmed.split("(")[0];
        const fns = resolved.abi.filter((x): x is AbiFunction => x.type === "function" && x.name === name);
        candidates = trimmed.includes("(")
          ? fns.filter(
              (f) =>
                formatAbiItem(f)
                  .replace(/^function /, "")
                  .replace(/\s.*$/, "")
                  .replace(/ \w+(?=[,)])/g, "") === trimmed.replace(/\s+/g, ""),
            )
          : fns;
        if (!fns.length) {
          throw new Error(
            `No function "${name}" in the ABI of ${address} (${resolved.source}). Pass the full signature, e.g. "function ${name}(uint256) view returns (uint256)".`,
          );
        }
        if (!candidates.length) candidates = fns;
      }
      const byArity = candidates.filter((f) => f.inputs.length === args.length);
      if (!byArity.length) {
        throw new Error(
          `Expected ${[...new Set(candidates.map((f) => f.inputs.length))].join(" or ")} argument(s): ${candidates.map(describeFunction).join(" | ")}`,
        );
      }
      if (byArity.length > 1) throw new Error(`Ambiguous overload, pass the signature: ${byArity.map(describeFunction).join(" | ")}`);
      const fn = byArity[0];
      const coerced = fn.inputs.map((p, i) => coerceArg(args[i], p));
      const data = encodeFunctionData({ abi: [fn], functionName: fn.name, args: coerced });

      const blockRef = parseBlockRef(block);
      try {
        const { data: ret } = await client.call({ to: address, data, account: from, ...blockRef } as never);
        const result = ret && ret !== "0x" ? decodeFunctionResult({ abi: [fn], functionName: fn.name, data: ret }) : undefined;
        return {
          network: cfg.name,
          address,
          function: describeFunction(fn),
          callType: fn.stateMutability === "view" || fn.stateMutability === "pure" ? ("view" as const) : ("simulated (not sent)" as const),
          args: Object.fromEntries(fn.inputs.map((p, i) => [p.name || `arg${i}`, coerced[i]])),
          result: shapeOutput(fn, result),
          ...withFeedNames(result),
          abiSource,
        };
      } catch (error) {
        const revertData = (error as { walk?: (fn: (e: unknown) => boolean) => { data?: Hex } | null }).walk?.(
          (e) => typeof (e as { data?: unknown }).data === "string",
        )?.data;
        const decoded = revertData ? await decodeRevertData(revertData) : null;
        throw new Error(
          `${describeFunction(fn)} reverted: ${decoded?.errorName ? `${decoded.errorName} ${JSON.stringify(decoded.args ?? {}, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}` : describeError(error)}`,
        );
      }
    },
  );
}
