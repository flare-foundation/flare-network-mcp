import { getNetworkConfig, type NetworkName } from "./config.js";

/** P-chain amounts are in nanoFLR (9 decimals), unlike the 18-decimal C-chain. */
export const P_CHAIN_DECIMALS = 9;

/** The primary network: the P-chain's own validator set. */
const PRIMARY_NETWORK_ID = "11111111111111111111111111111111LpoYY";

export interface PChainOwner {
  locktime: string;
  threshold: string;
  addresses: string[];
}

export interface PChainDelegator {
  txID: string;
  startTime: string;
  endTime: string;
  weight: string;
  nodeID: string;
  rewardOwner?: PChainOwner;
  potentialReward?: string;
}

export interface PChainValidator {
  txID: string;
  nodeID: string;
  startTime: string;
  endTime: string;
  weight: string;
  delegationFee: string;
  uptime: string;
  connected: boolean;
  potentialReward?: string;
  accruedDelegateeReward?: string;
  validationRewardOwner?: PChainOwner;
  delegationRewardOwner?: PChainOwner;
  signer?: { publicKey: string; proofOfPossession: string };
  delegatorCount?: string;
  delegatorWeight?: string;
  delegators?: PChainDelegator[] | null;
}

let requestId = 0;

/** Calls a platform.* JSON-RPC method on the network's P-chain endpoint. */
export async function pChainCall<T>(network: NetworkName, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const url = getNetworkConfig(network).pChainUrl;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`P-chain ${url} returned ${res.status} for ${method}: ${text.slice(0, 300)}`);
  const json = JSON.parse(text) as { result?: T; error?: { message: string } };
  if (json.error) throw new Error(`P-chain ${method} failed: ${json.error.message}`);
  return json.result as T;
}

const VALIDATORS_TTL_MS = 60_000;
const validatorCache = new Map<NetworkName, { at: number; validators: Promise<PChainValidator[]> }>();

/** Current validators with their delegators. The full set is a few MB on mainnet, so it is cached for a minute. */
export function getCurrentValidators(network: NetworkName): Promise<PChainValidator[]> {
  const cached = validatorCache.get(network);
  if (cached && Date.now() - cached.at < VALIDATORS_TTL_MS) return cached.validators;
  const validators = pChainCall<{ validators: PChainValidator[] }>(network, "platform.getCurrentValidators").then((r) => r.validators);
  validatorCache.set(network, { at: Date.now(), validators });
  validators.catch(() => validatorCache.delete(network));
  return validators;
}

export async function getStakingParameters(network: NetworkName) {
  const [height, totalStake, minStake] = await Promise.all([
    pChainCall<{ height: string }>(network, "platform.getHeight"),
    pChainCall<{ stake?: string; weight: string }>(network, "platform.getTotalStake", { subnetID: PRIMARY_NETWORK_ID }),
    pChainCall<{ minValidatorStake: string; minDelegatorStake: string }>(network, "platform.getMinStake").catch(() => undefined),
  ]);
  return {
    pChainHeight: Number(height.height),
    totalStake: BigInt(totalStake.stake ?? totalStake.weight),
    minValidatorStake: minStake ? BigInt(minStake.minValidatorStake) : undefined,
    minDelegatorStake: minStake ? BigInt(minStake.minDelegatorStake) : undefined,
  };
}

export async function getBalanceAndStake(network: NetworkName, addresses: string[]) {
  const [balance, stake] = await Promise.all([
    pChainCall<{ balance: string; unlocked: string; lockedStakeable: string; lockedNotStakeable: string }>(network, "platform.getBalance", {
      addresses,
    }),
    pChainCall<{ staked: string }>(network, "platform.getStake", { addresses }),
  ]);
  return {
    balance: BigInt(balance.balance),
    unlocked: BigInt(balance.unlocked),
    lockedStakeable: BigInt(balance.lockedStakeable),
    lockedNotStakeable: BigInt(balance.lockedNotStakeable),
    staked: BigInt(stake.staked),
  };
}
