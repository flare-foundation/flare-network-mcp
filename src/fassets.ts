import { concatHex, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { iAssetManagerAbi, iFAssetAbi } from "./abis.js";
import { getPublicClient } from "./clients.js";
import type { NetworkName } from "./config.js";
import type { FAssetContext } from "./registry.js";

export const AGENT_STATUS = ["NORMAL", "LIQUIDATION", "FULL_LIQUIDATION", "DESTROYING", "DESTROYED"] as const;
export const COLLATERAL_RESERVATION_STATUS = ["ACTIVE", "SUCCESSFUL", "DEFAULTED", "EXPIRED"] as const;
export const REDEMPTION_STATUS = [
  "ACTIVE",
  "DEFAULTED_UNCONFIRMED",
  "SUCCESSFUL",
  "DEFAULTED_FAILED",
  "BLOCKED",
  "REJECTED",
] as const;
export const COLLATERAL_CLASS = ["NONE", "POOL", "VAULT"] as const;
export const EMERGENCY_PAUSE_LEVEL = ["NONE", "START_OPERATIONS", "FULL", "FULL_AND_TRANSFER"] as const;
export const DIRECT_MINTING_DELAY_STATE = ["NotDelayed", "Delayed", "Released"] as const;

export const label = (names: readonly string[], i: number | bigint) => names[Number(i)] ?? `UNKNOWN(${i})`;

/** 8-byte memo prefixes for minting via the Core Vault (XRP). */
export const DIRECT_MINTING_PREFIX = "0x4642505266410018" as const;
export const DIRECT_MINTING_EX_PREFIX = "0x4642505266410021" as const;

/**
 * Builds the XRPL MemoData for minting via the Core Vault.
 * - recipient only: 32 bytes = prefix(8) + zero padding(4) + recipient(20); anyone may execute.
 * - with executor: 48 bytes = prefix(8) + recipient(20) + executor(20).
 */
export function encodeMintingMemo(recipient: Address, executor?: Address): Hex {
  if (executor === undefined) {
    return concatHex([DIRECT_MINTING_PREFIX, "0x00000000", recipient]).toLowerCase() as Hex;
  }
  return concatHex([DIRECT_MINTING_EX_PREFIX, recipient, executor]).toLowerCase() as Hex;
}

export const toUBA = (amount: string, ctx: FAssetContext) => parseUnits(amount, ctx.decimals);

const HOURLY_WINDOW_SECONDS = 3600n;
const DAILY_WINDOW_SECONDS = 86400n;
const subOrZero = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** Reads all minting-via-Core-Vault parameters pinned to the latest block. */
export async function readMintingParams(network: NetworkName, ctx: FAssetContext) {
  const client = getPublicClient(network);
  const block = await client.getBlock();
  const blockNumber = block.number;
  const am = { address: ctx.assetManager, abi: iAssetManagerAbi, blockNumber } as const;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const read = (functionName: string) => client.readContract({ ...am, functionName } as never) as Promise<any>;

  const [
    paymentAddress,
    feeBIPS,
    minimumFeeUBA,
    executorFeeUBA,
    feeReceiver,
    othersCanExecuteAfterSeconds,
    hourlyLimitUBA,
    dailyLimitUBA,
    hourlyState,
    dailyState,
    unblockUntil,
    largeThresholdUBA,
    largeDelaySeconds,
    mintingTagManager,
    smartAccountManager,
    settings,
    mintingPaused,
    totalSupply,
  ] = await Promise.all([
    read("directMintingPaymentAddress") as Promise<string>,
    read("getDirectMintingFeeBIPS") as Promise<bigint>,
    read("getDirectMintingMinimumFeeUBA") as Promise<bigint>,
    read("getDirectMintingExecutorFeeUBA") as Promise<bigint>,
    read("getDirectMintingFeeReceiver") as Promise<Address>,
    read("getDirectMintingOthersCanExecuteAfterSeconds") as Promise<bigint>,
    read("getDirectMintingHourlyLimitUBA") as Promise<bigint>,
    read("getDirectMintingDailyLimitUBA") as Promise<bigint>,
    read("getDirectMintingHourlyLimiterState") as Promise<readonly [bigint, bigint]>,
    read("getDirectMintingDailyLimiterState") as Promise<readonly [bigint, bigint]>,
    read("getDirectMintingsUnblockUntilTimestamp") as Promise<bigint>,
    read("getDirectMintingLargeMintingThresholdUBA") as Promise<bigint>,
    read("getDirectMintingLargeMintingDelaySeconds") as Promise<bigint>,
    read("getMintingTagManager") as Promise<Address>,
    read("getSmartAccountManager") as Promise<Address>,
    read("getSettings") as Promise<{ assetMintingGranularityUBA: bigint; mintingCapAMG: bigint }>,
    read("mintingPaused") as Promise<boolean>,
    client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "totalSupply", blockNumber }),
  ]);

  const now = block.timestamp;
  const granularity = settings.assetMintingGranularityUBA;

  const window = (limitUBA: bigint, state: readonly [bigint, bigint], size: bigint) => {
    const [windowStart, mintedAmg] = state;
    let effectiveStart = windowStart;
    let usedUBA = mintedAmg * granularity;
    if (windowStart > 0n && now >= windowStart + size) {
      const elapsed = (now - windowStart) / size;
      effectiveStart = windowStart + elapsed * size;
      usedUBA = subOrZero(usedUBA, elapsed * limitUBA);
    }
    const remainingUBA = subOrZero(limitUBA, usedUBA);
    return {
      limitUBA,
      usedUBA,
      remainingUBA,
      // The on-chain check is `minted < limit`, so the largest immediate mint is one AMG below headroom.
      maxWithoutDelayUBA: subOrZero(remainingUBA, granularity),
      windowStart: effectiveStart,
      resetsAt: effectiveStart + size,
    };
  };

  const hourly = window(hourlyLimitUBA, hourlyState, HOURLY_WINDOW_SECONDS);
  const daily = window(dailyLimitUBA, dailyState, DAILY_WINDOW_SECONDS);
  const mintingCapUBA = settings.mintingCapAMG * granularity;
  const capHeadroomUBA =
    settings.mintingCapAMG === 0n
      ? undefined
      : subOrZero(settings.mintingCapAMG, totalSupply / granularity) * granularity;

  let maxImmediateMintUBA = min(min(hourly.maxWithoutDelayUBA, daily.maxWithoutDelayUBA), subOrZero(largeThresholdUBA, granularity));
  if (capHeadroomUBA !== undefined) maxImmediateMintUBA = min(maxImmediateMintUBA, capHeadroomUBA);

  return {
    blockNumber,
    now,
    paymentAddress,
    feeBIPS,
    minimumFeeUBA,
    executorFeeUBA,
    feeReceiver,
    othersCanExecuteAfterSeconds,
    hourly,
    daily,
    unblockUntil,
    largeThresholdUBA,
    largeDelaySeconds,
    mintingTagManager,
    smartAccountManager: smartAccountManager === zeroAddress ? null : smartAccountManager,
    granularity,
    mintingCapUBA: settings.mintingCapAMG === 0n ? null : mintingCapUBA,
    capHeadroomUBA: capHeadroomUBA ?? null,
    totalSupply,
    maxImmediateMintUBA,
    mintingPaused,
  };
}

export type MintingParams = Awaited<ReturnType<typeof readMintingParams>>;

/**
 * Minting fee = max(minimumFee, received * feeBIPS / 10000); executor fee is flat; both come out of the payment.
 * Returns the gross underlying payment needed so that `netUBA` FAssets reach the recipient.
 */
export function grossPaymentForNet(netUBA: bigint, p: Pick<MintingParams, "feeBIPS" | "minimumFeeUBA" | "executorFeeUBA">) {
  const base = netUBA + p.executorFeeUBA;
  // gross - gross*bips/10000 >= base  ->  gross >= base*10000/(10000-bips), rounded up
  const denom = 10000n - p.feeBIPS;
  let gross = (base * 10000n + denom - 1n) / denom;
  if ((gross * p.feeBIPS) / 10000n < p.minimumFeeUBA) gross = base + p.minimumFeeUBA;
  return { grossUBA: gross, ...splitPayment(gross, p) };
}

/** How a gross underlying payment is split by the contract. */
export function splitPayment(grossUBA: bigint, p: Pick<MintingParams, "feeBIPS" | "minimumFeeUBA" | "executorFeeUBA">) {
  if (grossUBA < p.minimumFeeUBA) {
    return { mintingFeeUBA: grossUBA, executorFeeUBA: 0n, mintedUBA: 0n, belowMinimumFee: true };
  }
  const mintingFeeUBA = max((grossUBA * p.feeBIPS) / 10000n, p.minimumFeeUBA);
  const afterFee = grossUBA - mintingFeeUBA;
  const executorFeeUBA = min(afterFee, p.executorFeeUBA);
  return { mintingFeeUBA, executorFeeUBA, mintedUBA: afterFee - executorFeeUBA, belowMinimumFee: false };
}

/** Predicts whether a mint of `amountUBA` (gross, as received by the Core Vault) executes immediately. */
export function preflightMint(amountUBA: bigint, p: MintingParams) {
  const proposed = (amountUBA / p.granularity) * p.granularity;
  if (p.capHeadroomUBA !== null && proposed > p.capHeadroomUBA) {
    return { outcome: "reverts", reason: "MintingCapExceeded: global minting cap has no headroom (checked before rate limits)" };
  }
  if (proposed >= p.largeThresholdUBA) {
    return {
      outcome: "delayed",
      event: "LargeDirectMintingDelayed",
      reason: "amount is at or above the large-mint threshold",
      executionAllowedAt: p.now + p.largeDelaySeconds,
    };
  }
  const at = (w: MintingParams["hourly"], size: bigint) => {
    if (w.limitUBA === 0n) return p.now;
    const after = w.usedUBA + proposed;
    return after < w.limitUBA ? p.now : w.windowStart + (size * after) / w.limitUBA;
  };
  const hourlyAt = at(p.hourly, HOURLY_WINDOW_SECONDS);
  const dailyAt = at(p.daily, DAILY_WINDOW_SECONDS);
  const executionAllowedAt = max(hourlyAt, dailyAt);
  if (executionAllowedAt <= p.now) return { outcome: "immediate" };
  const reasons = [hourlyAt > p.now && "hourly window", dailyAt > p.now && "daily window"].filter(Boolean);
  return { outcome: "delayed", event: "DirectMintingDelayed", reason: reasons.join(" + "), executionAllowedAt };
}

export const isoTime = (ts: bigint) => (ts > 0n ? new Date(Number(ts) * 1000).toISOString() : null);


/** Safety cap when walking the redemption queue (pages × page size tickets). */
const QUEUE_PAGE_SIZE = 100n;
const QUEUE_MAX_PAGES = 50;

/**
 * Agent-path redemption capacity from the redemption ticket queue. Redemptions are paid from tickets in
 * queue order, and one redeem call consumes at most `maxRedeemedTickets` tickets; anything beyond that is
 * left unredeemed (RedemptionRequestIncomplete) and stays with the redeemer.
 */
export async function readRedemptionCapacity(network: NetworkName, ctx: FAssetContext) {
  const client = getPublicClient(network);
  const am = { address: ctx.assetManager, abi: iAssetManagerAbi } as const;
  const settings = await client.readContract({ ...am, functionName: "getSettings" });
  const lotSizeUBA = settings.lotSizeAMG * settings.assetMintingGranularityUBA;
  const maxTickets = Number(settings.maxRedeemedTickets);

  const tickets: { agentVault: Address; valueUBA: bigint }[] = [];
  let next = 0n;
  let complete = false;
  for (let page = 0; page < QUEUE_MAX_PAGES; page++) {
    const [queue, nextId] = await client.readContract({ ...am, functionName: "redemptionQueue", args: [next, QUEUE_PAGE_SIZE] });
    tickets.push(...queue.map((t) => ({ agentVault: t.agentVault, valueUBA: t.ticketValueUBA })));
    if (nextId === 0n) {
      complete = true;
      break;
    }
    next = nextId;
  }

  const sum = (list: typeof tickets) => list.reduce((acc, t) => acc + t.valueUBA, 0n);
  const totalUBA = sum(tickets);
  const perCallUBA = sum(tickets.slice(0, maxTickets));
  return {
    lotSizeUBA,
    maxRedeemedTickets: maxTickets,
    ticketCount: tickets.length,
    agentCount: new Set(tickets.map((t) => t.agentVault.toLowerCase())).size,
    totalUBA,
    /** Most one redeem/redeemAmount call can be served before hitting maxRedeemedTickets. */
    perCallUBA,
    perCallLots: perCallUBA / lotSizeUBA,
    complete,
  };
}
