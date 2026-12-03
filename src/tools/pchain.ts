import type { McpServer } from "@modelcontextprotocol/server";
import { zeroAddress, type Address } from "viem";
import { z } from "zod";
import { iEntityManagerAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig, type NetworkName } from "../core/config.js";
import { amount } from "../core/format.js";
import {
  getBalanceAndStake,
  getCurrentValidators,
  getStakingParameters,
  P_CHAIN_DECIMALS,
  type PChainOwner,
  type PChainValidator,
} from "../protocols/pchain.js";
import { getContractAddress } from "../core/registry.js";
import { getProviderNames, MULTICALL3, parseNodeId } from "../protocols/staking.js";
import { amountOut, networkOut, networkParam, readAnnotations } from "./common.js";
import { defineTool } from "./define.js";

const nodeIdParam = z
  .string()
  .regex(/^NodeID-[1-9A-HJ-NP-Za-km-z]+$/, 'Expected a node id such as "NodeID-4h6PNpK5oo9pjmE8zKSbm31S2LStg4tyF"');

const pChainAddressParam = z
  .string()
  .regex(/^P-[a-z]+1[02-9ac-hj-np-z]{38}$/, 'Expected a bech32 P-chain address such as "P-flare1…" or "P-costwo1…"');

const SORTS = ["stake", "delegated", "uptime", "fee", "endTime", "delegators"] as const;

const time = (seconds: string) => new Date(Number(seconds) * 1000).toISOString();
const owner = (o?: PChainOwner) => (o ? (o.addresses.length === 1 && o.threshold === "1" ? o.addresses[0] : o) : undefined);

/**
 * FTSO data provider behind each node, via EntityManager (node id → voter → delegation address → community name list).
 * Best effort: networks or nodes without an entity just get null.
 */
async function providersForNodes(network: NetworkName, nodeIds: string[]) {
  const result = new Map<string, { voter: Address; name: string | null }>();
  if (!nodeIds.length) return result;
  try {
    const client = getPublicClient(network);
    const [entityManager, names, block] = await Promise.all([
      getContractAddress(network, "EntityManager"),
      getProviderNames(network),
      client.getBlockNumber(),
    ]);
    const em = { address: entityManager, abi: iEntityManagerAbi } as const;
    const voters = await client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: nodeIds.map((id) => ({ ...em, functionName: "getVoterForNodeId" as const, args: [parseNodeId(id), block] as const })),
    });
    const known = nodeIds
      .map((id, i) => ({ id, voter: voters[i].status === "success" ? (voters[i].result as Address) : zeroAddress }))
      .filter((v) => v.voter !== zeroAddress);
    const delegationAddresses = await client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: known.map((v) => ({ ...em, functionName: "getDelegationAddressOf" as const, args: [v.voter] as const })),
    });
    known.forEach((v, i) => {
      const delegation = delegationAddresses[i].status === "success" ? (delegationAddresses[i].result as Address) : undefined;
      result.set(v.id, { voter: v.voter, name: (delegation && names.get(delegation.toLowerCase())?.name) ?? null });
    });
  } catch {
    // EntityManager missing or RPC failure: leave providers unknown.
  }
  return result;
}

function summarize(v: PChainValidator, symbol: string, provider?: { voter: Address; name: string | null }) {
  const own = BigInt(v.weight);
  const delegated = BigInt(v.delegatorWeight ?? 0);
  return {
    nodeId: v.nodeID,
    provider: provider ?? null,
    ownStake: amount(own, P_CHAIN_DECIMALS, symbol),
    delegated: amount(delegated, P_CHAIN_DECIMALS, symbol),
    totalStake: amount(own + delegated, P_CHAIN_DECIMALS, symbol),
    delegatorCount: Number(v.delegatorCount ?? v.delegators?.length ?? 0),
    delegationFee: `${Number(v.delegationFee)}%`,
    uptime: `${Number(v.uptime)}%`,
    connected: v.connected,
    startTime: time(v.startTime),
    endTime: time(v.endTime),
  };
}

const ownerOut = z
  .union([z.string(), z.object({ locktime: z.string(), threshold: z.string(), addresses: z.array(z.string()) })])
  .optional()
  .describe("Reward owner: one P-chain address, or the full owner when it is a multisig or time-locked");

const validatorSummaryOut = z.object({
  nodeId: z.string(),
  provider: z
    .object({ voter: z.string(), name: z.string().nullable() })
    .nullable()
    .describe("FTSO data provider that registered the node, from EntityManager"),
  ownStake: amountOut,
  delegated: amountOut,
  totalStake: amountOut,
  delegatorCount: z.number(),
  delegationFee: z.string().describe('Percentage, e.g. "10%"'),
  uptime: z.string().describe('Percentage, e.g. "99.8%"'),
  connected: z.boolean(),
  startTime: z.string(),
  endTime: z.string(),
});

export function registerPChainTools(server: McpServer) {
  defineTool(
    server,
    "pchain_get_validators",
    {
      title: "P-chain: list validators",
      description:
        "Current P-chain validators (platform.getCurrentValidators) with own stake, delegated stake, delegator count, delegation fee, uptime, connection and staking period, " +
        "plus network totals and minimum stakes. Each node is labelled with the FTSO data provider that registered it (EntityManager), when there is one. " +
        "Use it to pick a validator to delegate stake to; staking itself happens on the P-chain (Flare Portal).",
      inputSchema: z.object({
        network: networkParam,
        nodeIds: z.array(nodeIdParam).max(100).optional().describe("Only these nodes"),
        provider: z.string().optional().describe("Case-insensitive substring of the FTSO provider name"),
        connectedOnly: z.boolean().optional().describe("Skip nodes that are currently disconnected"),
        sortBy: z
          .enum(SORTS)
          .optional()
          .describe("stake (total, default), delegated, uptime, fee (lowest first), endTime (soonest first), delegators"),
        limit: z.number().int().min(1).max(500).optional().describe("Max validators returned (default 25)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        pChainHeight: z.number(),
        validatorCount: z.number(),
        connectedCount: z.number(),
        totalStake: amountOut,
        totalDelegated: amountOut,
        minValidatorStake: amountOut.nullable(),
        minDelegatorStake: amountOut.nullable(),
        matched: z.number().describe("Validators that passed the filters, before limit"),
        validators: z.array(validatorSummaryOut),
        notFound: z.array(z.string()).optional().describe("Requested node ids that are not current validators"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, nodeIds, provider, connectedOnly, sortBy = "stake", limit = 25 }) => {
      const cfg = getNetworkConfig(network);
      const symbol = cfg.chain.nativeCurrency.symbol;
      const [all, params] = await Promise.all([getCurrentValidators(cfg.name), getStakingParameters(cfg.name)]);
      const wanted = nodeIds ? new Set(nodeIds) : undefined;
      let validators = all.filter((v) => (!wanted || wanted.has(v.nodeID)) && (!connectedOnly || v.connected));
      const providers = await providersForNodes(
        cfg.name,
        validators.map((v) => v.nodeID),
      );
      if (provider) validators = validators.filter((v) => providers.get(v.nodeID)?.name?.toLowerCase().includes(provider.toLowerCase()));

      const total = (v: PChainValidator) => BigInt(v.weight) + BigInt(v.delegatorWeight ?? 0);
      const compare: Record<(typeof SORTS)[number], (a: PChainValidator, b: PChainValidator) => number> = {
        stake: (a, b) => (total(b) > total(a) ? 1 : total(b) < total(a) ? -1 : 0),
        delegated: (a, b) => Number(BigInt(b.delegatorWeight ?? 0) - BigInt(a.delegatorWeight ?? 0)),
        uptime: (a, b) => Number(b.uptime) - Number(a.uptime),
        fee: (a, b) => Number(a.delegationFee) - Number(b.delegationFee),
        endTime: (a, b) => Number(a.endTime) - Number(b.endTime),
        delegators: (a, b) => Number(b.delegatorCount ?? 0) - Number(a.delegatorCount ?? 0),
      };
      validators.sort(compare[sortBy]);

      const delegatedTotal = all.reduce((sum, v) => sum + BigInt(v.delegatorWeight ?? 0), 0n);
      return {
        network: cfg.name,
        pChainHeight: params.pChainHeight,
        validatorCount: all.length,
        connectedCount: all.filter((v) => v.connected).length,
        totalStake: amount(params.totalStake, P_CHAIN_DECIMALS, symbol),
        totalDelegated: amount(delegatedTotal, P_CHAIN_DECIMALS, symbol),
        minValidatorStake: params.minValidatorStake === undefined ? null : amount(params.minValidatorStake, P_CHAIN_DECIMALS, symbol),
        minDelegatorStake: params.minDelegatorStake === undefined ? null : amount(params.minDelegatorStake, P_CHAIN_DECIMALS, symbol),
        matched: validators.length,
        validators: validators.slice(0, limit).map((v) => summarize(v, symbol, providers.get(v.nodeID))),
        ...(wanted ? { notFound: [...wanted].filter((id) => !all.some((v) => v.nodeID === id)) } : {}),
      };
    },
  );

  defineTool(
    server,
    "pchain_get_validator",
    {
      title: "P-chain: validator details",
      description:
        "One P-chain validator in detail: stake, delegation fee, uptime, staking period, reward owners, potential and accrued rewards, BLS signer key, " +
        "the FTSO data provider that registered it, and its delegators (largest first).",
      inputSchema: z.object({
        network: networkParam,
        nodeId: nodeIdParam.describe('Node id, e.g. "NodeID-4h6PNpK5oo9pjmE8zKSbm31S2LStg4tyF"'),
        delegatorLimit: z.number().int().min(0).max(1000).optional().describe("Max delegators listed (default 50; 0 to omit)"),
      }),
      outputSchema: validatorSummaryOut.extend({
        network: networkOut,
        txId: z.string(),
        validationRewardOwner: ownerOut,
        delegationRewardOwner: ownerOut,
        potentialReward: amountOut.optional(),
        accruedDelegateeReward: amountOut.optional(),
        blsPublicKey: z.string().optional(),
        delegators: z
          .array(z.object({ txId: z.string(), stake: amountOut, rewardOwner: ownerOut, startTime: z.string(), endTime: z.string() }))
          .describe("Largest first"),
        delegatorsOmitted: z.number().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, nodeId, delegatorLimit = 50 }) => {
      const cfg = getNetworkConfig(network);
      const symbol = cfg.chain.nativeCurrency.symbol;
      parseNodeId(nodeId);
      const v = (await getCurrentValidators(cfg.name)).find((x) => x.nodeID === nodeId);
      if (!v) throw new Error(`${nodeId} is not a current validator on ${cfg.name}. Its staking period may have ended or not started yet.`);
      const provider = (await providersForNodes(cfg.name, [nodeId])).get(nodeId);
      const delegators = [...(v.delegators ?? [])].sort((a, b) => (BigInt(b.weight) > BigInt(a.weight) ? 1 : -1));
      return {
        network: cfg.name,
        ...summarize(v, symbol, provider),
        txId: v.txID,
        validationRewardOwner: owner(v.validationRewardOwner),
        delegationRewardOwner: owner(v.delegationRewardOwner),
        potentialReward: v.potentialReward === undefined ? undefined : amount(BigInt(v.potentialReward), P_CHAIN_DECIMALS, symbol),
        accruedDelegateeReward:
          v.accruedDelegateeReward === undefined ? undefined : amount(BigInt(v.accruedDelegateeReward), P_CHAIN_DECIMALS, symbol),
        blsPublicKey: v.signer?.publicKey,
        delegators: delegators.slice(0, delegatorLimit).map((d) => ({
          txId: d.txID,
          stake: amount(BigInt(d.weight), P_CHAIN_DECIMALS, symbol),
          rewardOwner: owner(d.rewardOwner),
          startTime: time(d.startTime),
          endTime: time(d.endTime),
        })),
        ...(delegators.length > delegatorLimit ? { delegatorsOmitted: delegators.length - delegatorLimit } : {}),
      };
    },
  );

  defineTool(
    server,
    "pchain_get_balance",
    {
      title: "P-chain: balance and stake",
      description:
        "Balance (unlocked and locked) and currently staked amount of P-chain addresses (platform.getBalance + platform.getStake). " +
        "P-chain addresses are bech32 (P-flare1…, P-costwo1…); for the C-chain view of the same stakes use staking_get_stakes with the 0x address.",
      inputSchema: z.object({
        network: networkParam,
        addresses: z
          .array(pChainAddressParam)
          .min(1)
          .max(20)
          .describe('P-chain addresses, e.g. ["P-flare1…"]. Totals are summed across them.'),
      }),
      outputSchema: z.object({
        network: networkOut,
        addresses: z.array(z.string()),
        balance: amountOut,
        unlocked: amountOut,
        lockedStakeable: amountOut,
        lockedNotStakeable: amountOut,
        staked: amountOut,
      }),
      annotations: readAnnotations,
    },
    async ({ network, addresses }) => {
      const cfg = getNetworkConfig(network);
      const symbol = cfg.chain.nativeCurrency.symbol;
      const b = await getBalanceAndStake(cfg.name, addresses);
      const fmt = (raw: bigint) => amount(raw, P_CHAIN_DECIMALS, symbol);
      return {
        network: cfg.name,
        addresses,
        balance: fmt(b.balance),
        unlocked: fmt(b.unlocked),
        lockedStakeable: fmt(b.lockedStakeable),
        lockedNotStakeable: fmt(b.lockedNotStakeable),
        staked: fmt(b.staked),
      };
    },
  );
}
