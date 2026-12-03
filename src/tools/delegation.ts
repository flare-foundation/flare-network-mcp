import type { McpServer } from "@modelcontextprotocol/server";
import { getAddress, zeroAddress, type Address } from "viem";
import { z } from "zod";
import {
  iEntityManagerAbi,
  iFlareSystemsManagerAbi,
  iPChainStakeMirrorAbi,
  iRewardManagerAbi,
  iVoterRegistryAbi,
  iWNatDelegationFeeAbi,
} from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig, type NetworkName } from "../core/config.js";
import { amount, bipsToPercent } from "../core/format.js";
import { getContractAddress } from "../core/registry.js";
import { CLAIM_TYPES, DELEGATION_MODES, formatNodeId, getProviderNames, MAX_DELEGATES, MULTICALL3 } from "../protocols/staking.js";
import { writeContract } from "../core/tx.js";
import {
  addressParam,
  amountOut,
  fromParam,
  networkOut,
  networkParam,
  optionalAddressParam,
  preparedTxOut,
  readAnnotations,
  txAnnotations,
  uintParam,
  unsignedTxSentence,
} from "./common.js";
import { defineTool } from "./define.js";
import { wNatContext } from "./wnat.js";

const percentToBips = (percent: string) => {
  if (!/^\d+(\.\d{1,2})?$/.test(percent)) throw new Error(`Invalid percentage "${percent}": use up to two decimals, e.g. 50 or 12.5`);
  return BigInt(Math.round(Number(percent) * 100));
};

async function currentRewardEpoch(network: NetworkName) {
  const fsm = await getContractAddress(network, "FlareSystemsManager");
  const client = getPublicClient(network);
  const [epochId, duration, firstStart] = await Promise.all([
    client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "getCurrentRewardEpochId" }),
    client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "rewardEpochDurationSeconds" }),
    client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "firstRewardEpochStartTs" }),
  ]);
  const start = Number(firstStart) + epochId * Number(duration);
  return {
    rewardEpochId: epochId,
    durationSeconds: Number(duration),
    startedAt: new Date(start * 1000).toISOString(),
    endsAt: new Date((start + Number(duration)) * 1000).toISOString(),
  };
}

/**
 * Describes the FTSO data provider behind a delegation address. EntityManager.getVoterForDelegationAddress
 * echoes back any unknown address, so the voter only counts if its own delegation address matches and it is
 * registered in the reward epoch.
 */
async function describeDelegate(network: NetworkName, delegate: Address, rewardEpochId: number) {
  const client = getPublicClient(network);
  const [entityManager, voterRegistry, feeContract, names, block] = await Promise.all([
    getContractAddress(network, "EntityManager"),
    getContractAddress(network, "VoterRegistry"),
    getContractAddress(network, "WNatDelegationFee"),
    getProviderNames(network),
    client.getBlockNumber(),
  ]);
  const em = { address: entityManager, abi: iEntityManagerAbi } as const;
  const candidate = await client.readContract({ ...em, functionName: "getVoterForDelegationAddress", args: [delegate, block] });
  const [delegationAddress, registered] = await Promise.all([
    client.readContract({ ...em, functionName: "getDelegationAddressOf", args: [candidate] }),
    client.readContract({
      address: voterRegistry,
      abi: iVoterRegistryAbi,
      functionName: "isVoterRegistered",
      args: [candidate, BigInt(rewardEpochId)],
    }),
  ]);
  const isProvider = candidate !== zeroAddress && registered && delegationAddress.toLowerCase() === delegate.toLowerCase();
  const feeBips = isProvider
    ? await client.readContract({
        address: feeContract,
        abi: iWNatDelegationFeeAbi,
        functionName: "getVoterCurrentFeePercentage",
        args: [candidate],
      })
    : undefined;
  return {
    name: names.get(delegate.toLowerCase())?.name ?? null,
    voter: isProvider ? candidate : null,
    registeredThisEpoch: isProvider,
    fee: feeBips === undefined ? null : bipsToPercent(feeBips),
  };
}

async function readStakes(network: NetworkName, owner: Address) {
  const client = getPublicClient(network);
  let mirror: Address;
  try {
    mirror = await getContractAddress(network, "PChainStakeMirror");
  } catch {
    return null;
  }
  const [[nodeIds, amounts], entityManager, block] = await Promise.all([
    client.readContract({ address: mirror, abi: iPChainStakeMirrorAbi, functionName: "stakesOf", args: [owner] }),
    getContractAddress(network, "EntityManager"),
    client.getBlockNumber(),
  ]);
  const voters = nodeIds.length
    ? await client.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: false,
        contracts: nodeIds.map((nodeId) => ({
          address: entityManager,
          abi: iEntityManagerAbi,
          functionName: "getVoterForNodeId" as const,
          args: [nodeId, block] as const,
        })),
      })
    : [];
  return {
    pChainStakeMirror: mirror,
    stakes: nodeIds.map((nodeId, i) => ({
      nodeId: formatNodeId(nodeId),
      nodeIdHex: nodeId,
      amount: amount(amounts[i], 18, getNetworkConfig(network).chain.nativeCurrency.symbol),
      voter: voters[i] === zeroAddress ? null : voters[i],
    })),
    total: amounts.reduce((a, b) => a + b, 0n),
  };
}

async function readRewardStates(network: NetworkName, owner: Address) {
  const client = getPublicClient(network);
  const rewardManager = await getContractAddress(network, "RewardManager");
  const rm = { address: rewardManager, abi: iRewardManagerAbi } as const;
  const [states, nextClaimable] = await Promise.all([
    client.readContract({ ...rm, functionName: "getStateOfRewards", args: [owner] }),
    client.readContract({ ...rm, functionName: "getNextClaimableRewardEpochId", args: [owner] }),
  ]);
  const epochs = states
    .filter((s) => s.length)
    .map((s) => ({
      rewardEpochId: s[0].rewardEpochId,
      total: s.reduce((a, r) => a + r.amount, 0n),
      claims: s.map((r) => ({
        claimType: CLAIM_TYPES[r.claimType] ?? r.claimType,
        beneficiary: r.beneficiary,
        amount: r.amount,
        initialised: r.initialised,
      })),
    }));
  return { rewardManager, nextClaimable, epochs };
}

const delegationsParam = z
  .array(
    z.object({
      to: addressParam("Delegation address of the FTSO data provider (see delegation_list_providers)"),
      percent: z.union([z.string(), z.number()]).transform(String).describe('Share of your vote power, e.g. "50" or 100'),
    }),
  )
  .min(1)
  .max(MAX_DELEGATES)
  .describe(`Up to ${MAX_DELEGATES} providers. Replaces all current delegations; percentages must sum to at most 100.`);

const rewardEpochOut = z.object({
  rewardEpochId: z.number(),
  durationSeconds: z.number(),
  startedAt: z.string(),
  endsAt: z.string(),
});

const delegateOut = z.object({
  name: z.string().nullable().describe("Provider name from the community list (not on-chain)"),
  voter: z.string().nullable().describe("Voter address, or null when the address is not a registered FTSO data provider"),
  registeredThisEpoch: z.boolean(),
  fee: z.string().nullable().describe("Current delegation fee, e.g. 15%"),
});

const stakesOut = z.object({
  pChainStakeMirror: z.string(),
  stakes: z.array(
    z.object({
      nodeId: z.string(),
      nodeIdHex: z.string(),
      amount: amountOut,
      voter: z.string().nullable().describe("FTSO data provider voter behind the node"),
    }),
  ),
  total: amountOut,
});

export function registerDelegationTools(server: McpServer) {
  defineTool(
    server,
    "delegation_list_providers",
    {
      title: "Delegation: list FTSO data providers",
      description:
        "FTSO data providers (voters registered in VoterRegistry) for the current or a given reward epoch: delegation address to delegate to, " +
        "name (from the community provider list used by wallets; not on-chain), delegation fee (WNatDelegationFee), WNat vote power and share, and node count. Sorted by vote power.",
      inputSchema: z.object({
        network: networkParam,
        rewardEpochId: uintParam("Reward epoch (default: current)").optional(),
        search: z.string().optional().describe("Case-insensitive filter on name, voter or delegation address"),
        limit: z.number().int().min(1).max(200).optional().describe("Max providers to return (default 100)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        rewardEpochId: z.string(),
        currentRewardEpoch: rewardEpochOut,
        registeredVoters: z.number(),
        totalWNatVotePower: amountOut,
        returned: z.number(),
        providers: z
          .array(
            z.object({
              name: z.string().nullable(),
              url: z.string().optional(),
              voter: z.string(),
              delegationAddress: z.string().describe("Pass this to delegation_build_delegate"),
              fee: z.string(),
              votePower: amountOut,
              votePowerShare: z.string().nullable(),
              nodes: z.number(),
            }),
          )
          .describe("Largest vote power first"),
        note: z.string(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, rewardEpochId, search, limit = 100 }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const epoch = await currentRewardEpoch(cfg.name);
      const epochId = rewardEpochId ?? BigInt(epoch.rewardEpochId);
      const [voterRegistry, entityManager, feeContract, { wnat, symbol }, names] = await Promise.all([
        getContractAddress(cfg.name, "VoterRegistry"),
        getContractAddress(cfg.name, "EntityManager"),
        getContractAddress(cfg.name, "WNatDelegationFee"),
        wNatContext(cfg.name),
        getProviderNames(cfg.name),
      ]);
      const voters = await client.readContract({
        address: voterRegistry,
        abi: iVoterRegistryAbi,
        functionName: "getRegisteredVoters",
        args: [epochId],
      });
      const mc = { multicallAddress: MULTICALL3, allowFailure: false } as const;
      const [delegationAddresses, fees, nodeIds, totalVotePower] = await Promise.all([
        client.multicall({
          ...mc,
          contracts: voters.map((v) => ({
            address: entityManager,
            abi: iEntityManagerAbi,
            functionName: "getDelegationAddressOf" as const,
            args: [v] as const,
          })),
        }),
        client.multicall({
          ...mc,
          contracts: voters.map((v) => ({
            address: feeContract,
            abi: iWNatDelegationFeeAbi,
            functionName: "getVoterCurrentFeePercentage" as const,
            args: [v] as const,
          })),
        }),
        client.multicall({
          ...mc,
          contracts: voters.map((v) => ({
            address: entityManager,
            abi: iEntityManagerAbi,
            functionName: "getNodeIdsOf" as const,
            args: [v] as const,
          })),
        }),
        client.readContract({ ...wnat, functionName: "totalVotePower" }),
      ]);
      const votePowers = await client.multicall({
        ...mc,
        contracts: delegationAddresses.map((d) => ({ ...wnat, functionName: "votePowerOf" as const, args: [d] as const })),
      });
      let providers = voters.map((voter, i) => {
        const meta = names.get(delegationAddresses[i].toLowerCase()) ?? names.get(voter.toLowerCase());
        return {
          name: meta?.name ?? null,
          url: meta?.url,
          voter,
          delegationAddress: delegationAddresses[i],
          fee: bipsToPercent(fees[i]),
          votePower: amount(votePowers[i], 18, symbol),
          votePowerShare: totalVotePower ? `${(Number((votePowers[i] * 1_000_000n) / totalVotePower) / 10_000).toFixed(2)}%` : null,
          nodes: nodeIds[i].length,
          _vp: votePowers[i],
        };
      });
      providers.sort((a, b) => (b._vp > a._vp ? 1 : b._vp < a._vp ? -1 : 0));
      if (search) {
        const q = search.toLowerCase();
        providers = providers.filter((p) => [p.name ?? "", p.voter, p.delegationAddress].some((s) => s.toLowerCase().includes(q)));
      }
      return {
        network: cfg.name,
        rewardEpochId: epochId,
        currentRewardEpoch: epoch,
        registeredVoters: voters.length,
        totalWNatVotePower: amount(totalVotePower, 18, symbol),
        returned: Math.min(limit, providers.length),
        providers: providers.slice(0, limit).map(({ _vp, ...p }) => p),
        note: "Rewards also depend on each provider's performance and any vote power cap; the fee is taken from rewards earned with your delegation.",
      };
    },
  );

  defineTool(
    server,
    "delegation_get_status",
    {
      title: "Delegation: account status",
      description:
        "An account's WNat balance, vote power, current FTSO delegations (provider, percentage, delegated vote power, fee, registered this epoch) " +
        "and P-chain stakes mirrored to the C-chain (PChainStakeMirror).",
      inputSchema: z.object({ network: networkParam, address: addressParam("Account address") }),
      outputSchema: z.object({
        network: networkOut,
        address: z.string(),
        wNat: z.string(),
        wrappedBalance: amountOut,
        votePower: amountOut,
        undelegatedVotePower: amountOut,
        delegationMode: z.string(),
        delegatedPercent: z.string(),
        delegations: z.array(delegateOut.extend({ to: z.string(), percent: z.string(), votePower: amountOut })),
        pChainStakes: z.union([stakesOut, z.string()]).describe("Mirrored P-chain stakes, or a note when the mirror is not deployed"),
        currentRewardEpoch: rewardEpochOut,
        hint: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, address }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const { wnat, symbol, address: wnatAddress } = await wNatContext(cfg.name);
      const [balance, votePower, undelegated, [delegates, bips, , mode], epoch, stakes] = await Promise.all([
        client.readContract({ ...wnat, functionName: "balanceOf", args: [address] }),
        client.readContract({ ...wnat, functionName: "votePowerOf", args: [address] }),
        client.readContract({ ...wnat, functionName: "undelegatedVotePowerOf", args: [address] }),
        client.readContract({ ...wnat, functionName: "delegatesOf", args: [address] }),
        currentRewardEpoch(cfg.name),
        readStakes(cfg.name, address),
      ]);
      const delegations = await Promise.all(
        delegates.map(async (to, i) => ({
          to,
          percent: bipsToPercent(bips[i]),
          votePower: amount(await client.readContract({ ...wnat, functionName: "votePowerFromTo", args: [address, to] }), 18, symbol),
          ...(await describeDelegate(cfg.name, to, epoch.rewardEpochId)),
        })),
      );
      const delegatedBips = bips.reduce((a, b) => a + b, 0n);
      return {
        network: cfg.name,
        address,
        wNat: wnatAddress,
        wrappedBalance: amount(balance, 18, symbol),
        votePower: amount(votePower, 18, symbol),
        undelegatedVotePower: amount(undelegated, 18, symbol),
        delegationMode: DELEGATION_MODES[Number(mode)] ?? mode,
        delegatedPercent: bipsToPercent(delegatedBips),
        delegations,
        pChainStakes: stakes
          ? { ...stakes, total: amount(stakes.total, 18, cfg.chain.nativeCurrency.symbol) }
          : "PChainStakeMirror is not deployed on this network",
        currentRewardEpoch: epoch,
        ...(balance > 0n && delegatedBips === 0n
          ? { hint: "Wrapped balance is not delegated: delegation_build_delegate earns FTSO rewards." }
          : {}),
      };
    },
  );

  defineTool(
    server,
    "delegation_build_delegate",
    {
      title: "Build delegation transaction",
      description:
        `Delegate WNat vote power to up to ${MAX_DELEGATES} FTSO data providers with WNat.batchDelegate, replacing all existing delegations. ` +
        `Tokens stay in your wallet; delegation takes effect from the next reward epoch's vote power block. ${unsignedTxSentence}`,
      inputSchema: z.object({ network: networkParam, delegations: delegationsParam, from: fromParam }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, delegations, from }) => {
      const cfg = getNetworkConfig(network);
      const { address, wnat, symbol } = await wNatContext(cfg.name);
      const tos = delegations.map((d) => getAddress(d.to));
      if (new Set(tos.map((t) => t.toLowerCase())).size !== tos.length) throw new Error("Each provider may appear only once.");
      const bips = delegations.map((d) => percentToBips(d.percent));
      const totalBips = bips.reduce((a, b) => a + b, 0n);
      if (bips.some((b) => b === 0n))
        throw new Error("Percentages must be greater than 0; use delegation_build_undelegate_all to remove delegations.");
      if (totalBips > 10_000n) throw new Error(`Percentages sum to ${bipsToPercent(totalBips)}; the maximum is 100%.`);

      const epoch = await currentRewardEpoch(cfg.name);
      const providers = await Promise.all(tos.map((to) => describeDelegate(cfg.name, to, epoch.rewardEpochId)));
      const client = getPublicClient(cfg.name);
      const [current, balance] = from
        ? await Promise.all([
            client.readContract({ ...wnat, functionName: "delegatesOf", args: [from] }),
            client.readContract({ ...wnat, functionName: "balanceOf", args: [from] }),
          ])
        : [undefined, undefined];
      const warnings = [
        ...providers.flatMap((p, i) =>
          p.voter
            ? []
            : [
                `${tos[i]} is not the delegation address of an FTSO data provider registered in reward epoch ${epoch.rewardEpochId}: delegating to it earns no rewards. Use delegation_list_providers.`,
              ],
        ),
        ...(balance === 0n ? [`The sender holds no ${symbol}: wrap first with wnat_build_wrap.`] : []),
      ];
      return writeContract({
        network: cfg.name,
        address,
        abi: wnat.abi,
        functionName: "batchDelegate",
        args: [tos, bips],
        from,
        summary: {
          delegations: tos.map((to, i) => ({ to, percent: bipsToPercent(bips[i]), ...providers[i] })),
          undelegatedAfter: bipsToPercent(10_000n - totalBips),
          ...(current ? { replaces: current[0].map((to, i) => ({ to, percent: bipsToPercent(current[1][i]) })) } : {}),
          ...(balance !== undefined ? { wrappedBalance: amount(balance, 18, symbol) } : {}),
          ...(warnings.length ? { warnings } : {}),
        },
      });
    },
  );

  defineTool(
    server,
    "delegation_build_undelegate_all",
    {
      title: "Build undelegate transaction",
      description: `Remove every FTSO delegation of the sender with WNat.undelegateAll(). ${unsignedTxSentence}`,
      inputSchema: z.object({ network: networkParam, from: fromParam }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, from }) => {
      const cfg = getNetworkConfig(network);
      const { address, wnat } = await wNatContext(cfg.name);
      const current = from
        ? await getPublicClient(cfg.name).readContract({ ...wnat, functionName: "delegatesOf", args: [from] })
        : undefined;
      return writeContract({
        network: cfg.name,
        address,
        abi: wnat.abi,
        functionName: "undelegateAll",
        args: [],
        from,
        summary: current ? { removes: current[0].map((to, i) => ({ to, percent: bipsToPercent(current[1][i]) })) } : undefined,
      });
    },
  );

  defineTool(
    server,
    "rewards_get_state",
    {
      title: "Rewards: unclaimed delegation and staking rewards",
      description:
        "Unclaimed rewards of an address in the RewardManager, per reward epoch and claim type (WNAT = FTSO delegation, MIRROR = P-chain staking, FEE = provider fee, DIRECT, CCHAIN), " +
        "with whether each weight-based claim is initialised (claimable without Merkle proofs). Rewards expire after about 25 reward epochs.",
      inputSchema: z.object({ network: networkParam, address: addressParam("Reward owner address") }),
      outputSchema: z.object({
        network: networkOut,
        address: z.string(),
        rewardManager: z.string(),
        currentRewardEpoch: rewardEpochOut,
        nextClaimableRewardEpochId: z.string(),
        totalUnclaimed: amountOut,
        epochs: z.array(
          z.object({
            rewardEpochId: z.number(),
            total: amountOut,
            claims: z.array(
              z.object({
                claimType: z.union([z.string(), z.number()]).describe("DIRECT, FEE, WNAT, MIRROR or CCHAIN"),
                beneficiary: z.string(),
                amount: amountOut,
                initialised: z.boolean().describe("Claimable without Merkle proofs"),
              }),
            ),
          }),
        ),
        note: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, address }) => {
      const cfg = getNetworkConfig(network);
      const native = cfg.chain.nativeCurrency.symbol;
      const [{ rewardManager, nextClaimable, epochs }, epoch] = await Promise.all([
        readRewardStates(cfg.name, address),
        currentRewardEpoch(cfg.name),
      ]);
      const total = epochs.reduce((a, e) => a + e.total, 0n);
      const uninitialised = epochs.flatMap((e) => e.claims.filter((c) => !c.initialised && c.amount > 0n).map(() => e.rewardEpochId));
      return {
        network: cfg.name,
        address,
        rewardManager,
        currentRewardEpoch: epoch,
        nextClaimableRewardEpochId: nextClaimable,
        totalUnclaimed: amount(total, 18, native),
        epochs: epochs.map((e) => ({
          rewardEpochId: e.rewardEpochId,
          total: amount(e.total, 18, native),
          claims: e.claims.map((c) => ({ ...c, amount: amount(c.amount, 18, native) })),
        })),
        ...(uninitialised.length
          ? {
              note: `Epochs ${[...new Set(uninitialised)].join(", ")} have uninitialised claims that need Merkle proofs from the published reward distribution; rewards_build_claim only claims initialised ones.`,
            }
          : {}),
      };
    },
  );

  defineTool(
    server,
    "rewards_build_claim",
    {
      title: "Build reward-claim transaction",
      description:
        "Claim delegation (WNAT), staking (MIRROR) and fee rewards with RewardManager.claim for every epoch up to rewardEpochId, without Merkle proofs (initialised claims only). " +
        `The sender must be the reward owner or one of its claim executors. wrap=true pays out WNat instead of native. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        rewardOwner: optionalAddressParam("Whose rewards to claim (default: the sender)"),
        recipient: optionalAddressParam("Where to send the rewards (default: the reward owner)"),
        rewardEpochId: uintParam("Claim all epochs up to and including this one (default: latest epoch with rewards)").optional(),
        wrap: z.boolean().optional().describe("Receive the rewards as WNat (default false: native)"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, rewardOwner, recipient, rewardEpochId, wrap = false, from }) => {
      const cfg = getNetworkConfig(network);
      const native = cfg.chain.nativeCurrency.symbol;
      const owner = rewardOwner ?? from;
      if (!owner) throw new Error("Pass rewardOwner (or from) so the claimable rewards can be read.");
      const { rewardManager, epochs } = await readRewardStates(cfg.name, owner);
      if (!epochs.length) throw new Error(`${owner} has no unclaimed rewards on ${cfg.name}.`);
      const upTo = rewardEpochId ?? BigInt(Math.max(...epochs.map((e) => e.rewardEpochId)));
      const included = epochs.filter((e) => BigInt(e.rewardEpochId) <= upTo);
      const claimable = included.reduce((a, e) => a + e.claims.filter((c) => c.initialised).reduce((s, c) => s + c.amount, 0n), 0n);
      const needsProofs = included.reduce((a, e) => a + e.claims.filter((c) => !c.initialised).reduce((s, c) => s + c.amount, 0n), 0n);
      return writeContract({
        network: cfg.name,
        address: rewardManager,
        abi: iRewardManagerAbi,
        functionName: "claim",
        args: [owner, recipient ?? owner, Number(upTo), wrap, []],
        from,
        summary: {
          rewardOwner: owner,
          recipient: recipient ?? owner,
          epochs: included.map((e) => e.rewardEpochId),
          claimable: amount(claimable, 18, wrap ? `W${native}` : native),
          ...(needsProofs > 0n
            ? {
                notClaimed: amount(needsProofs, 18, native),
                warning: "Some claims are not initialised yet and need Merkle proofs; they are not claimed by this call.",
              }
            : {}),
        },
      });
    },
  );

  defineTool(
    server,
    "staking_get_stakes",
    {
      title: "Staking: P-chain stakes",
      description:
        "P-chain stakes and validator delegations of an address as mirrored to the C-chain by PChainStakeMirror (Flare and Coston2): node id, amount and the FTSO voter that registered the node. " +
        "Staking itself happens on the P-chain (Flare Portal or the flare-stake tool); staking rewards show up as MIRROR claims in rewards_get_state.",
      inputSchema: z.object({
        network: networkParam,
        address: addressParam("C-chain address derived from the same key as the P-chain staking address"),
      }),
      outputSchema: stakesOut.extend({ network: networkOut, address: z.string() }),
      annotations: readAnnotations,
    },
    async ({ network, address }) => {
      const cfg = getNetworkConfig(network);
      const stakes = await readStakes(cfg.name, address);
      if (!stakes)
        throw new Error(`PChainStakeMirror is not registered on ${cfg.name}; P-chain staking is available on flare and coston2.`);
      return { network: cfg.name, address, ...stakes, total: amount(stakes.total, 18, cfg.chain.nativeCurrency.symbol) };
    },
  );
}
