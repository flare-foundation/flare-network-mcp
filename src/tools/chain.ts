import type { McpServer } from "@modelcontextprotocol/server";
import {
  BaseError,
  encodeEventTopics,
  formatGwei,
  getAddress,
  isAddress,
  parseAbiItem,
  type AbiEvent,
  type Address,
  type Hex,
  type Log,
  type Transaction,
  type TransactionReceipt,
} from "viem";
import { z } from "zod";
import { iFlareSystemsManagerAbi } from "../core/abis.js";
import {
  contractNames,
  decodeCalldata,
  decodeLog,
  decodeRevertData,
  isoTime,
  labelAddress,
  LOGS_CHUNK_BLOCKS,
  LOGS_MAX_BLOCKS,
  lookupSignatures,
  parseBlockRef,
  tokenInfo,
} from "../protocols/chain.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig, NETWORKS, type NetworkName } from "../core/config.js";
import { amount } from "../core/format.js";
import { getContractAddress } from "../core/registry.js";
import { amountOut, networkOut, networkParam, readAnnotations } from "./common.js";
import { defineTool } from "./define.js";

const txHashParam = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "Expected a 0x-prefixed 32-byte transaction hash")
  .transform((v) => v as Hex);
const blockParam = z
  .union([z.string(), z.number().int().nonnegative()])
  .optional()
  .describe('Block number (e.g. 41234567 or "0x…"), 32-byte block hash, or tag: latest (default), finalized, safe, earliest, pending');

const explorerUrl = (network: NetworkName, path: string) => {
  const base = getNetworkConfig(network).chain.blockExplorers?.default.url;
  return base ? `${base.replace(/\/$/, "")}/${path}` : undefined;
};

type DecodedLog = Awaited<ReturnType<typeof formatLog>>;

const ERC20_VALUE_EVENTS = new Set([
  "Transfer(address from, address to, uint256 value)",
  "Approval(address owner, address spender, uint256 value)",
]);

async function formatLog(network: NetworkName, log: Log, names: Map<string, string>, extra?: AbiEvent[], decode = true) {
  const decoded = decode ? await decodeLog(log, extra) : null;
  // ERC-20 Transfer/Approval: label the token and format the amount
  const isTokenEvent = decoded && ERC20_VALUE_EVENTS.has(decoded.signature);
  const token = isTokenEvent ? await tokenInfo(network, log.address) : null;
  const value = token ? (decoded!.args as Record<string, unknown>).value : undefined;
  return {
    logIndex: log.logIndex,
    ...(log.blockNumber !== undefined ? { blockNumber: log.blockNumber } : {}),
    ...(log.transactionHash ? { transactionHash: log.transactionHash } : {}),
    emitter: { ...labelAddress(names, log.address)!, ...(token ? { token: token.symbol } : {}) },
    ...(decoded
      ? { event: decoded.eventName, signature: decoded.signature, args: decoded.args }
      : {
          topics: log.topics,
          data: log.data,
          ...(decode && log.topics[0]
            ? await lookupSignatures("event", log.topics[0]).then((g) => (g.length ? { possibleEvent: g } : {}))
            : {}),
        }),
    ...(token && typeof value === "bigint" ? { amount: amount(value, token.decimals, token.symbol).formatted } : {}),
  };
}

/**
 * Replays a reverted transaction to recover its revert reason: at the parent block when the node still has that state,
 * otherwise (public Flare RPCs prune state quickly) at the latest block. Either way the reason is indicative only.
 */
async function revertReason(network: NetworkName, tx: Transaction) {
  if (!tx.blockNumber) return null;
  const client = getPublicClient(network);
  const replay = (blockNumber?: bigint) =>
    client.call({
      account: tx.from,
      to: tx.to ?? undefined,
      data: tx.input,
      value: tx.value,
      gas: tx.gas,
      ...(blockNumber !== undefined ? { blockNumber } : {}),
    });
  const stateMissing = (e: unknown) =>
    e instanceof BaseError && /missing trie node|not available|state.*pruned|header not found/i.test(`${e.details} ${e.message}`);

  let replayedAt: string = `parent block ${tx.blockNumber - 1n}`;
  try {
    try {
      await replay(tx.blockNumber - 1n);
    } catch (error) {
      if (!stateMissing(error)) throw error;
      replayedAt = "latest block (the RPC no longer has the historical state)";
      await replay();
    }
    return {
      replayedAt,
      note: "The replay succeeded, so the revert depended on state that has since changed (or on earlier transactions in the same block).",
    };
  } catch (error) {
    const raw =
      error instanceof BaseError
        ? (error.walk((e) => typeof (e as { data?: unknown }).data === "string") as { data?: Hex } | null)?.data
        : undefined;
    const decoded = raw ? await decodeRevertData(raw) : null;
    const message = decoded?.errorName
      ? `Reverted with ${decoded.errorName}`
      : error instanceof BaseError
        ? error.shortMessage
        : String(error);
    return { message, ...(decoded ? { decoded } : {}), replayedAt, note: "Reason recovered by replaying the call; indicative only." };
  }
}

async function findTransaction(hash: Hex, network: NetworkName | undefined) {
  const order: NetworkName[] = network ? [network] : [getNetworkConfig().name, ...NETWORKS.filter((n) => n !== getNetworkConfig().name)];
  for (const n of order) {
    const tx = await getPublicClient(n)
      .getTransaction({ hash })
      .catch(() => null);
    if (tx) return { network: n, tx };
  }
  const where = network ?? `any network (${order.join(", ")})`;
  throw new Error(`Transaction ${hash} not found on ${where}.`);
}

const labeledAddressOut = z.object({
  address: z.string(),
  contract: z.string().optional().describe("FlareContractRegistry name, when registered"),
});

const decodedArgsOut = z.record(z.string(), z.unknown()).describe("Decoded arguments by name (arg0, arg1, … when unnamed)");

const decodedCallOut = z.object({
  selector: z.string(),
  functionName: z.string().nullable().describe("Null when the selector is unknown"),
  signature: z.string().optional(),
  args: decodedArgsOut.optional(),
  source: z.string().optional().describe("Set when the ABI came from the public signature database (unverified)"),
  note: z.string().optional(),
});

const revertReasonOut = z.object({
  message: z.string().optional(),
  decoded: z
    .object({
      errorName: z.string().nullable(),
      signature: z.string().optional(),
      args: z.union([decodedArgsOut, z.array(z.unknown())]).optional(),
      source: z.string().optional(),
      selector: z.string().optional(),
      data: z.string().optional(),
    })
    .optional(),
  replayedAt: z.string().describe("Block the call was replayed at"),
  note: z.string(),
});

const logOut = z.object({
  logIndex: z.number().nullable(),
  blockNumber: z.string().nullable().optional(),
  transactionHash: z.string().optional(),
  emitter: labeledAddressOut.extend({ token: z.string().optional().describe("Token symbol for ERC-20 Transfer/Approval") }),
  event: z.string().optional(),
  signature: z.string().optional(),
  args: decodedArgsOut.optional(),
  topics: z.array(z.string()).optional().describe("Raw topics, when the log was not decoded"),
  data: z.string().optional().describe("Raw data, when the log was not decoded"),
  possibleEvent: z.array(z.string()).optional().describe("Candidate signatures from the public signature database"),
  amount: z.string().optional().describe("Formatted token amount for ERC-20 Transfer/Approval"),
});

export function registerChainTools(server: McpServer) {
  defineTool(
    server,
    "chain_get_status",
    {
      title: "Chain status",
      description:
        "Health and status of a Flare network via its RPC: chain id, client version, sync state, latest block (number, hash, age), " +
        "average block time, gas price and base fee, RPC latency, and the current Flare Systems Protocol voting round and reward epoch.",
      inputSchema: z.object({ network: networkParam }),
      outputSchema: z.object({
        network: networkOut,
        healthy: z.boolean(),
        issues: z.array(z.string()).optional(),
        rpcUrl: z.string(),
        rpcLatencyMs: z.number(),
        chainId: z.number(),
        clientVersion: z.string().nullable(),
        syncing: z.unknown().describe("false, or the node's eth_syncing status"),
        latestBlock: z.object({
          number: z.string(),
          hash: z.string(),
          timestamp: z.string(),
          ageSeconds: z.number(),
          transactions: z.number(),
          gasUsed: z.string(),
          gasLimit: z.string(),
        }),
        avgBlockTimeSeconds: z.number().nullable(),
        gasPriceGwei: z.string(),
        baseFeeGwei: z.string().nullable(),
        flareSystemsProtocol: z.object({ votingRoundId: z.number().nullable(), rewardEpochId: z.number().nullable() }).nullable(),
        explorer: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const started = Date.now();
      const latest = await client.getBlock({ blockTag: "latest" });
      const latencyMs = Date.now() - started;
      const sample = 100n;
      const fsm = await getContractAddress(cfg.name, "FlareSystemsManager").catch(() => null);
      const [chainId, clientVersion, syncing, gasPrice, past, votingRoundId, rewardEpochId] = await Promise.all([
        client.getChainId(),
        client.request({ method: "web3_clientVersion" }).catch(() => null),
        (client.request as (a: { method: string }) => Promise<unknown>)({ method: "eth_syncing" }).catch(() => null),
        client.getGasPrice(),
        latest.number > sample ? client.getBlock({ blockNumber: latest.number - sample }) : null,
        fsm
          ? client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "getCurrentVotingEpochId" }).catch(() => null)
          : null,
        fsm
          ? client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "getCurrentRewardEpochId" }).catch(() => null)
          : null,
      ]);
      const ageSeconds = Math.max(0, Math.round(Date.now() / 1000 - Number(latest.timestamp)));
      const avgBlockTimeSeconds = past ? Number(latest.timestamp - past.timestamp) / Number(sample) : null;
      const chainIdMatches = chainId === cfg.chain.id;
      const healthy = chainIdMatches && !syncing && ageSeconds < 60;
      return {
        network: cfg.name,
        healthy,
        ...(healthy
          ? {}
          : {
              issues: [
                ...(chainIdMatches ? [] : [`RPC chain id ${chainId} does not match ${cfg.name} (${cfg.chain.id}).`]),
                ...(syncing ? ["Node is syncing."] : []),
                ...(ageSeconds >= 60 ? [`Latest block is ${ageSeconds}s old.`] : []),
              ],
            }),
        rpcUrl: cfg.rpcUrl,
        rpcLatencyMs: latencyMs,
        chainId,
        clientVersion,
        syncing: syncing || false,
        latestBlock: {
          number: latest.number,
          hash: latest.hash,
          timestamp: isoTime(latest.timestamp),
          ageSeconds,
          transactions: latest.transactions.length,
          gasUsed: latest.gasUsed,
          gasLimit: latest.gasLimit,
        },
        avgBlockTimeSeconds: avgBlockTimeSeconds !== null ? Number(avgBlockTimeSeconds.toFixed(3)) : null,
        gasPriceGwei: formatGwei(gasPrice),
        baseFeeGwei: latest.baseFeePerGas != null ? formatGwei(latest.baseFeePerGas) : null,
        flareSystemsProtocol: fsm ? { votingRoundId, rewardEpochId } : null,
        explorer: cfg.chain.blockExplorers?.default.url,
      };
    },
  );

  defineTool(
    server,
    "chain_get_block",
    {
      title: "Get block",
      description:
        "Block details by number, hash or tag (default latest): hash, parent, timestamp, gas use, base fee, miner and transactions. " +
        "With includeTransactions, each transaction is summarised (from, to with registry contract name, value, decoded method).",
      inputSchema: z.object({
        network: networkParam,
        block: blockParam,
        includeTransactions: z.boolean().optional().describe("Summarise the block's transactions (default false: hashes only)"),
        limit: z.number().int().min(1).max(500).optional().describe("Max transactions to list (default 50)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        number: z.string().nullable(),
        hash: z.string().nullable(),
        parentHash: z.string(),
        timestamp: z.string().nullable(),
        ageSeconds: z.number(),
        miner: z.string(),
        gasUsed: z.string(),
        gasLimit: z.string(),
        gasUtilization: z.string().nullable(),
        baseFeeGwei: z.string().nullable(),
        size: z.string(),
        transactionCount: z.number(),
        truncated: z.string().optional(),
        transactions: z
          .array(
            z.union([
              z.string(),
              z.object({ hash: z.string(), from: z.string(), to: labeledAddressOut.nullable(), value: z.string(), method: z.string() }),
            ]),
          )
          .describe("Hashes, or summaries with includeTransactions"),
        explorer: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, block, includeTransactions, limit = 50 }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const ref = parseBlockRef(block);
      const b = await client.getBlock({ ...ref, includeTransactions: !!includeTransactions } as Parameters<typeof client.getBlock>[0]);
      const native = cfg.chain.nativeCurrency;
      const names = includeTransactions ? await contractNames(cfg.name) : new Map<string, string>();
      const txs = b.transactions.slice(0, limit);
      const transactions = includeTransactions
        ? await Promise.all(
            (txs as Transaction[]).map(async (tx) => {
              const method = tx.input && tx.input !== "0x" ? await decodeCalldata(tx.input) : null;
              return {
                hash: tx.hash,
                from: getAddress(tx.from),
                to: labelAddress(names, tx.to),
                value: amount(tx.value, native.decimals, native.symbol).formatted,
                method: method?.functionName ?? (method ? method.selector : tx.to ? "transfer" : "contract creation"),
              };
            }),
          )
        : (txs as Hex[]);
      return {
        network: cfg.name,
        number: b.number,
        hash: b.hash,
        parentHash: b.parentHash,
        timestamp: b.timestamp !== undefined ? isoTime(b.timestamp) : null,
        ageSeconds: Math.max(0, Math.round(Date.now() / 1000 - Number(b.timestamp))),
        miner: b.miner,
        gasUsed: b.gasUsed,
        gasLimit: b.gasLimit,
        gasUtilization: b.gasLimit ? `${((Number(b.gasUsed) / Number(b.gasLimit)) * 100).toFixed(2)}%` : null,
        baseFeeGwei: b.baseFeePerGas != null ? formatGwei(b.baseFeePerGas) : null,
        size: b.size,
        transactionCount: b.transactions.length,
        ...(b.transactions.length > limit ? { truncated: `Showing ${limit} of ${b.transactions.length} transactions.` } : {}),
        transactions,
        explorer: b.number !== null ? explorerUrl(cfg.name, `block/${b.number}`) : undefined,
      };
    },
  );

  defineTool(
    server,
    "chain_get_transaction",
    {
      title: "Get transaction",
      description:
        "Transaction and receipt by hash: status, block, confirmations, from/to (with registry contract names), value, gas and fee, " +
        "decoded method call, and decoded event logs (Flare protocol, FAssets, FDC, FTSO, Smart Accounts and ERC-20/721 events). " +
        "For a reverted transaction it also replays the call to recover the revert reason. Without network it searches the default network first, then the others.",
      inputSchema: z.object({
        hash: txHashParam.describe("Transaction hash (0x…)"),
        network: networkParam,
        includeInput: z.boolean().optional().describe("Include the full raw calldata (default false; it is truncated)"),
        decodeLogs: z.boolean().optional().describe("Decode logs against known ABIs (default true)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        hash: z.string(),
        status: z.enum(["pending", "success", "reverted"]),
        revertReason: revertReasonOut.nullable().optional(),
        blockNumber: z.string().nullable(),
        blockHash: z.string().nullable(),
        timestamp: z.string().nullable(),
        confirmations: z.string(),
        from: z.string(),
        to: labeledAddressOut.nullable(),
        contractCreated: z.string().optional(),
        value: amountOut,
        nonce: z.number(),
        type: z.string(),
        transactionIndex: z.number().nullable(),
        gas: z.object({
          limit: z.string(),
          used: z.string().nullable(),
          effectivePriceGwei: z.string().nullable(),
          maxFeeGwei: z.string().optional(),
          maxPriorityFeeGwei: z.string().optional(),
        }),
        fee: amountOut.nullable(),
        method: decodedCallOut.nullable(),
        input: z.string().describe("Calldata, truncated unless includeInput"),
        logCount: z.number(),
        logs: z.array(logOut),
        explorer: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ hash, network, includeInput, decodeLogs = true }) => {
      const { network: net, tx } = await findTransaction(hash, network);
      const cfg = getNetworkConfig(net);
      const client = getPublicClient(net);
      const native = cfg.chain.nativeCurrency;
      const [receipt, latest, names, method] = await Promise.all([
        tx.blockNumber !== null ? client.getTransactionReceipt({ hash }).catch(() => null as TransactionReceipt | null) : null,
        client.getBlockNumber(),
        contractNames(net),
        tx.input && tx.input !== "0x" ? decodeCalldata(tx.input) : null,
      ]);
      const block = tx.blockNumber !== null ? await client.getBlock({ blockNumber: tx.blockNumber }) : null;
      const status: "pending" | "success" | "reverted" = !receipt ? "pending" : receipt.status === "success" ? "success" : "reverted";
      const fee = receipt ? receipt.gasUsed * receipt.effectiveGasPrice : null;
      const logs = receipt ? await Promise.all(receipt.logs.map((l) => formatLog(net, l as Log, names, undefined, decodeLogs))) : [];
      const input =
        includeInput || tx.input.length <= 2 + 2 * 256
          ? tx.input
          : `${tx.input.slice(0, 2 + 2 * 256)}… (${(tx.input.length - 2) / 2} bytes; includeInput=true for all)`;
      return {
        network: net,
        hash,
        status,
        ...(status === "reverted" ? { revertReason: await revertReason(net, tx) } : {}),
        blockNumber: tx.blockNumber,
        blockHash: tx.blockHash,
        timestamp: block ? isoTime(block.timestamp) : null,
        confirmations: tx.blockNumber !== null ? latest - tx.blockNumber + 1n : 0n,
        from: getAddress(tx.from),
        to: labelAddress(names, tx.to),
        ...(receipt?.contractAddress ? { contractCreated: receipt.contractAddress } : {}),
        value: amount(tx.value, native.decimals, native.symbol),
        nonce: tx.nonce,
        type: tx.type,
        transactionIndex: tx.transactionIndex,
        gas: {
          limit: tx.gas,
          used: receipt?.gasUsed ?? null,
          effectivePriceGwei: receipt ? formatGwei(receipt.effectiveGasPrice) : null,
          ...(tx.maxFeePerGas != null
            ? { maxFeeGwei: formatGwei(tx.maxFeePerGas), maxPriorityFeeGwei: formatGwei(tx.maxPriorityFeePerGas ?? 0n) }
            : {}),
        },
        fee: fee !== null ? amount(fee, native.decimals, native.symbol) : null,
        method,
        input,
        logCount: logs.length,
        logs,
        explorer: explorerUrl(net, `tx/${hash}`),
      };
    },
  );

  defineTool(
    server,
    "chain_get_logs",
    {
      title: "Get logs",
      description:
        "Query event logs (eth_getLogs) by contract address, event and indexed arguments over a block range, decoded against known ABIs. " +
        'event takes a Solidity signature, e.g. "Transfer(address indexed from, address indexed to, uint256 value)", and args filters its indexed parameters. ' +
        `Public Flare RPCs allow only ${LOGS_CHUNK_BLOCKS} blocks per request, so the range is scanned in chunks (newest first, up to ${LOGS_MAX_BLOCKS} blocks); ` +
        "the most recent `limit` logs are returned. Default range: the last 30 blocks.",
      inputSchema: z.object({
        network: networkParam,
        address: z
          .union([z.string(), z.array(z.string()).max(20)])
          .optional()
          .describe('Emitting contract address(es), or a FlareContractRegistry name such as "AssetManagerFXRP" or "FdcHub"'),
        event: z.string().optional().describe('Event signature, e.g. "Transfer(address indexed from, address indexed to, uint256 value)"'),
        args: z.record(z.string(), z.unknown()).optional().describe('Indexed argument filters for event, e.g. {"to": "0x…"}'),
        topics: z
          .array(z.union([z.string(), z.array(z.string()), z.null()]))
          .max(4)
          .optional()
          .describe("Raw topic filters (instead of event/args): [topic0, topic1, …]; null matches anything"),
        fromBlock: z
          .union([z.string(), z.number().int().nonnegative()])
          .optional()
          .describe("Start block (number); default toBlock - blocks + 1"),
        toBlock: z.union([z.string(), z.number().int().nonnegative()]).optional().describe("End block (number or latest); default latest"),
        blocks: z.number().int().min(1).optional().describe("Range length when fromBlock is omitted (default 30)"),
        limit: z.number().int().min(1).max(1000).optional().describe("Max logs returned; the most recent are kept (default 100)"),
        decode: z.boolean().optional().describe("Decode logs (default true)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        range: z.object({ fromBlock: z.string(), toBlock: z.string(), scannedFromBlock: z.string() }),
        address: z.array(labeledAddressOut.nullable()).optional(),
        event: z.string().optional(),
        topic0: z
          .union([z.string(), z.array(z.string())])
          .nullable()
          .optional(),
        count: z.number(),
        truncated: z.string().optional(),
        logs: z.array(logOut).describe("Chronological"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, address, event, args, topics, fromBlock, toBlock, blocks = 30, limit = 100, decode = true }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);

      // addresses: accept registry names
      const addresses: Address[] | undefined = address
        ? await Promise.all(
            (Array.isArray(address) ? address : [address]).map(async (a) =>
              isAddress(a) ? getAddress(a) : getContractAddress(cfg.name, a),
            ),
          )
        : undefined;

      // topics
      let eventAbi: AbiEvent | undefined;
      let topicFilter: (Hex | Hex[] | null)[] | undefined;
      if (event) {
        const sig = event.trim().replace(/^event\s+/, "");
        try {
          eventAbi = parseAbiItem(`event ${sig}`) as AbiEvent;
        } catch (error) {
          throw new Error(`Cannot parse event signature "${sig}": ${(error as Error).message.split("\n")[0]}`);
        }
        topicFilter = encodeEventTopics({ abi: [eventAbi], eventName: eventAbi.name, args: args as never }) as (Hex | Hex[] | null)[];
      } else if (topics) {
        if (args) throw new Error("args needs event.");
        topicFilter = topics as (Hex | Hex[] | null)[];
      } else if (args) {
        throw new Error("args needs event.");
      }

      // range
      const latest = await client.getBlockNumber();
      const parseNum = (v: string | number | undefined, name: string) => {
        if (v === undefined || v === "latest") return undefined;
        const ref = parseBlockRef(v);
        if (!("blockNumber" in ref)) throw new Error(`${name} must be a block number${name === "toBlock" ? " or latest" : ""}.`);
        return ref.blockNumber;
      };
      const to = parseNum(toBlock, "toBlock") ?? latest;
      const from = parseNum(fromBlock, "fromBlock") ?? (to + 1n > BigInt(blocks) ? to + 1n - BigInt(blocks) : 0n);
      if (from > to) throw new Error(`fromBlock ${from} is after toBlock ${to}.`);
      if (to > latest) throw new Error(`toBlock ${to} is ahead of the latest block ${latest}.`);
      const span = to - from + 1n;
      if (span > LOGS_MAX_BLOCKS) {
        throw new Error(`Range of ${span} blocks exceeds the ${LOGS_MAX_BLOCKS}-block limit (LOGS_MAX_BLOCKS). Narrow fromBlock/toBlock.`);
      }

      // newest-first chunks, a few in parallel, until `limit` logs are collected
      const chunks: [bigint, bigint][] = [];
      for (let hi = to; hi >= from; hi -= LOGS_CHUNK_BLOCKS) {
        const lo = hi - LOGS_CHUNK_BLOCKS + 1n > from ? hi - LOGS_CHUNK_BLOCKS + 1n : from;
        chunks.push([lo, hi]);
        if (lo === from) break;
      }
      const collected: Log[] = [];
      let scannedFrom = to + 1n;
      const PARALLEL = 5;
      for (let i = 0; i < chunks.length && collected.length < limit; i += PARALLEL) {
        const batch = chunks.slice(i, i + PARALLEL);
        const results = await Promise.all(
          batch.map(([lo, hi]) =>
            client.request({
              method: "eth_getLogs",
              params: [
                {
                  fromBlock: `0x${lo.toString(16)}`,
                  toBlock: `0x${hi.toString(16)}`,
                  ...(addresses ? { address: addresses } : {}),
                  ...(topicFilter ? { topics: topicFilter } : {}),
                },
              ],
            }),
          ),
        );
        for (const r of results) collected.push(...(r as unknown as Log[]));
        scannedFrom = batch[batch.length - 1][0];
      }

      const parsed = collected
        .map((l) => ({
          ...l,
          blockNumber: BigInt(l.blockNumber as unknown as string),
          logIndex: Number(l.logIndex as unknown as string),
        }))
        .sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1));
      const kept = parsed.slice(0, limit);
      const truncated = parsed.length > limit || scannedFrom > from;
      const names = await contractNames(cfg.name);
      const logs: DecodedLog[] = await Promise.all(
        kept.map((l) => formatLog(cfg.name, l as unknown as Log, names, eventAbi ? [eventAbi] : undefined, decode)),
      );
      logs.reverse(); // chronological

      return {
        network: cfg.name,
        range: { fromBlock: from, toBlock: to, scannedFromBlock: scannedFrom },
        ...(addresses ? { address: addresses.map((a) => labelAddress(names, a)) } : {}),
        ...(eventAbi ? { event: eventAbi.name, topic0: topicFilter?.[0] } : {}),
        count: logs.length,
        ...(truncated
          ? {
              truncated:
                scannedFrom > from
                  ? `Reached ${limit} logs; blocks ${from}–${scannedFrom - 1n} were not scanned. Raise limit or narrow the range.`
                  : `Found ${parsed.length} logs; returning the ${limit} most recent. Raise limit or narrow the range.`,
            }
          : {}),
        logs,
      };
    },
  );
}
