import { formatEther } from "viem";
import { z } from "zod";
import { iFastUpdateIncentiveManagerAbi, iFastUpdaterAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig } from "../core/config.js";
import {
  assertFeedsSupported,
  splitSupportedFeeds,
  unsupportedFeedsError,
  decodeFeedId,
  encodeFeedId,
  FEED_CATEGORIES,
  formatFeedValue,
  getAnchorFeeds,
  listFeeds,
  readFeeds,
  resolveFeedId,
  verifyAnchorFeed,
  type FeedCategory,
} from "../protocols/ftso.js";
import { getContractAddress } from "../core/registry.js";
import { writeContract } from "../core/tx.js";
import {
  amountOut,
  fromParam,
  networkOut,
  networkParam,
  preparedTxOut,
  pureAnnotations,
  readAnnotations,
  txAnnotations,
  uintParam,
  unsignedTxSentence,
} from "./common.js";
import { defineTool, type ToolList } from "./define.js";

const categoryParam = z
  .enum(Object.keys(FEED_CATEGORIES) as [FeedCategory, ...FeedCategory[]])
  .optional()
  .describe("Feed category used when encoding names (default crypto). Ignored for 0x feed ids.");

const feedsParam = z
  .array(z.string().min(1))
  .min(1)
  .max(50)
  .describe(
    'Feed names or bytes21 feed ids, e.g. ["FLR/USD", "BTC", "0x015852502f55534400000000000000000000000000"]. A bare symbol means <SYMBOL>/USD.',
  );

/** FastUpdates fixed-point formats: SampleSize and Range are 8x120, Precision and Scale are 1x127. */
const fromFixed = (raw: bigint, fractionBits: number) => Number(raw) / 2 ** fractionBits;

const timestampInfo = (timestamp: bigint) => ({
  timestamp,
  time: new Date(Number(timestamp) * 1000).toISOString(),
  ageSeconds: Math.max(0, Math.round(Date.now() / 1000) - Number(timestamp)),
});

const feedIdOut = z.object({
  feedId: z.string().describe("bytes21 feed id"),
  name: z.string().describe('Feed name, e.g. "FLR/USD"'),
  category: z.string().describe("crypto, forex, commodity, stock or custom"),
});

const timestampOut = {
  timestamp: z.string().describe("Unix seconds"),
  time: z.string().describe("ISO 8601"),
  ageSeconds: z.number(),
};

const anchorBodyOut = z.object({
  votingRoundId: z.number(),
  id: z.string(),
  value: z.number(),
  turnoutBIPS: z.number(),
  decimals: z.number(),
});

export function registerFtsoTools(tools: ToolList) {
  defineTool(
    tools,
    "ftso_list_feeds",
    {
      title: "FTSO: list feeds",
      description:
        "List the FTSO block-latency feeds configured on the network (FastUpdatesConfiguration.getFeedIds) with index, bytes21 feed id, name and category. " +
        "Anchor (Scaling) feeds use the same ids.",
      inputSchema: z.object({
        network: networkParam,
        filter: z.string().optional().describe('Case-insensitive substring of the feed name, e.g. "BTC" or "/EUR"'),
        category: z.enum(["crypto", "forex", "commodity", "stock", "custom"]).optional().describe("Only feeds in this category"),
      }),
      outputSchema: z.object({
        network: networkOut,
        count: z.number(),
        feeds: z.array(feedIdOut.extend({ index: z.number().describe("FastUpdates index") })),
      }),
      annotations: readAnnotations,
    },
    async ({ network, filter, category }) => {
      const cfg = getNetworkConfig(network);
      let feeds = await listFeeds(cfg.name);
      if (filter) feeds = feeds.filter((f) => f.name.toLowerCase().includes(filter.toLowerCase()));
      if (category) feeds = feeds.filter((f) => f.category === category);
      return { network: cfg.name, count: feeds.length, feeds };
    },
  );

  defineTool(
    tools,
    "ftso_feed_id",
    {
      title: "FTSO: encode or decode feed id",
      description:
        'Convert between a feed name and its bytes21 feed id (category byte + UTF-8 name, right-padded). "BTC" → "BTC/USD" → 0x014254432f555344…; a 0x feed id is decoded back to category and name. Offline, no RPC call.',
      inputSchema: z.object({
        feed: z.string().min(1).describe('Feed name ("FLR/USD", "eth") or bytes21 feed id'),
        category: categoryParam,
      }),
      outputSchema: feedIdOut,
      annotations: pureAnnotations,
    },
    async ({ feed, category }) => decodeFeedId(resolveFeedId(feed, category)),
  );

  defineTool(
    tools,
    "ftso_lookup_feed",
    {
      title: "FTSO: look up a feed",
      description:
        "Everything about one feed in a single call: bytes21 id, category, whether it is a block-latency feed (and its FastUpdates index), current block-latency value and decimals, " +
        'the latest anchor (Scaling) value with turnout, and how to read it from Solidity. Accepts a name ("FLR/USD"), bare symbol ("btc") or 0x feed id; ' +
        "without a category every category is tried. Unknown names return close matches.",
      inputSchema: z.object({
        network: networkParam,
        feed: z.string().min(1).describe('Feed name, bare symbol or bytes21 feed id, e.g. "XRP/USD", "eth", "EUR/USD"'),
        category: categoryParam,
      }),
      outputSchema: feedIdOut.extend({
        network: networkOut,
        blockLatency: z
          .union([
            z.object({
              index: z.number(),
              value: z.string(),
              decimals: z.number(),
              price: z.string(),
              ...timestampOut,
              updateFrequency: z.string(),
            }),
            z.object({ supported: z.boolean() }),
          ])
          .describe("Current block-latency value from FtsoV2"),
        anchor: z
          .union([
            z.object({
              votingRoundId: z.number(),
              value: z.number(),
              decimals: z.number(),
              price: z.string(),
              turnout: z.string(),
              updateFrequency: z.string(),
            }),
            z.object({ available: z.boolean() }),
          ])
          .describe("Latest anchor (Scaling) value"),
        solidity: z.string().optional().describe("Snippet that reads this feed on-chain"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, feed, category }, signal) => {
      const cfg = getNetworkConfig(network);
      const configured = await listFeeds(cfg.name);
      const categories = category ? [category] : (Object.keys(FEED_CATEGORIES) as FeedCategory[]);
      const candidates = [...new Set(categories.map((c) => resolveFeedId(feed, c)))];
      const match = configured.find((f) => candidates.includes(f.feedId.toLowerCase() as (typeof candidates)[number]));
      const feedId = match?.feedId ?? candidates[0];

      const anchor = await getAnchorFeeds(cfg.name, [feedId], undefined, signal).then(
        (a) => a[0],
        () => undefined,
      );
      if (!match && !anchor) {
        const term = feed.trim().toUpperCase().split("/")[0];
        const similar = configured.filter((f) => f.name.toUpperCase().includes(term)).map((f) => f.name);
        throw new Error(
          `${decodeFeedId(feedId).name} is not an FTSO feed on ${cfg.name}.${similar.length ? ` Similar: ${similar.slice(0, 15).join(", ")}.` : " Use ftso_list_feeds to see supported feeds."}`,
        );
      }

      const current = match ? await readFeeds(cfg.name, [feedId]) : undefined;
      return {
        network: cfg.name,
        ...decodeFeedId(feedId),
        blockLatency: current
          ? {
              index: match!.index,
              value: current.values[0],
              decimals: current.decimals[0],
              price: formatFeedValue(current.values[0], current.decimals[0]),
              ...timestampInfo(current.timestamp),
              updateFrequency: "every block (~1.8s)",
            }
          : { supported: false },
        anchor: anchor
          ? {
              votingRoundId: anchor.body.votingRoundId,
              value: anchor.body.value,
              decimals: anchor.body.decimals,
              price: formatFeedValue(BigInt(anchor.body.value), anchor.body.decimals),
              turnout: `${anchor.body.turnoutBIPS / 100}%`,
              updateFrequency: "every voting round (90s), with a Merkle proof (ftso_get_anchor_feeds)",
            }
          : { available: false },
        solidity: match
          ? `FtsoV2Interface ftsoV2 = ContractRegistry.getFtsoV2(); uint256 fee = ftsoV2.calculateFeeByIds(ids /* bytes21[] with this id */); (uint256 value, int8 decimals, uint64 timestamp) = ftsoV2.getFeedById{value: fee}(${feedId});`
          : undefined,
      };
    },
  );

  defineTool(
    tools,
    "ftso_get_feeds",
    {
      title: "FTSO: get block-latency feed values",
      description:
        "Read current FTSO block-latency feed values (updated every block, ~1.8s) via FtsoV2.getFeedsById. Returns raw value, decimals, the decimal price, and the shared timestamp. " +
        "Free read: on mainnet any per-feed fee is only attached to the simulated call, never paid.",
      inputSchema: z.object({ network: networkParam, feeds: feedsParam, category: categoryParam }),
      outputSchema: z.object({
        network: networkOut,
        ftsoV2: z.string(),
        ...timestampOut,
        onChainFee: z.string().describe("Fee a contract would pay for this read"),
        feeds: z.array(
          z.object({
            name: z.string(),
            feedId: z.string(),
            value: z.string().describe("Integer value; price = value / 10^decimals"),
            decimals: z.number(),
            price: z.string(),
          }),
        ),
        unknownFeeds: z
          .array(z.object({ name: z.string(), feedId: z.string() }))
          .optional()
          .describe("Requested feeds that are not block-latency feeds on this network; the others are still returned"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, feeds, category }) => {
      const cfg = getNetworkConfig(network);
      const requested = feeds.map((f) => resolveFeedId(f, category));
      const { known: feedIds, unknown } = await splitSupportedFeeds(cfg.name, requested);
      if (!feedIds.length) throw unsupportedFeedsError(cfg.name, unknown);
      const { ftsoV2, fee, timestamp, values, decimals } = await readFeeds(cfg.name, feedIds);
      return {
        network: cfg.name,
        ftsoV2,
        ...timestampInfo(timestamp),
        onChainFee: `${formatEther(fee)} ${cfg.chain.nativeCurrency.symbol}`,
        feeds: feedIds.map((feedId, i) => ({
          name: decodeFeedId(feedId).name,
          feedId,
          value: values[i],
          decimals: decimals[i],
          price: formatFeedValue(values[i], decimals[i]),
        })),
        ...(unknown.length ? { unknownFeeds: unknown.map((feedId) => ({ name: decodeFeedId(feedId).name, feedId })) } : {}),
      };
    },
  );

  defineTool(
    tools,
    "ftso_get_cross_rate",
    {
      title: "FTSO: cross rate",
      description:
        'Price of one asset in another from two FTSO feeds that share a quote currency, e.g. base="BTC", quote="ETH" → BTC/USD ÷ ETH/USD. Both feeds are read in the same block.',
      inputSchema: z.object({
        network: networkParam,
        base: z.string().min(1).describe('Base asset symbol, e.g. "BTC"'),
        quote: z.string().min(1).describe('Quote asset symbol, e.g. "ETH"'),
        via: z.string().optional().describe('Common quote currency of both feeds (default "USD")'),
        category: categoryParam,
      }),
      outputSchema: z.object({
        network: networkOut,
        pair: z.string(),
        rate: z.string(),
        ...timestampOut,
        inputs: z.array(z.object({ name: z.string(), feedId: z.string(), price: z.string() })),
      }),
      annotations: readAnnotations,
    },
    async ({ network, base, quote, via = "USD", category }) => {
      const cfg = getNetworkConfig(network);
      const names = [base, quote].map((s) => `${s.trim().toUpperCase()}/${via.toUpperCase()}`);
      const feedIds = names.map((n) => encodeFeedId(n, category));
      await assertFeedsSupported(cfg.name, feedIds);
      const { timestamp, values, decimals } = await readFeeds(cfg.name, feedIds);
      // Work in 18 decimals: rate = (base / 10^db) / (quote / 10^dq).
      const SCALE = 18;
      const exponent = SCALE + decimals[1] - decimals[0];
      const numerator = exponent >= 0 ? values[0] * 10n ** BigInt(exponent) : values[0] / 10n ** BigInt(-exponent);
      if (values[1] === 0n) throw new Error(`${names[1]} returned 0.`);
      const rate = numerator / values[1];
      return {
        network: cfg.name,
        pair: `${base.toUpperCase()}/${quote.toUpperCase()}`,
        rate: formatFeedValue(rate, SCALE),
        ...timestampInfo(timestamp),
        inputs: names.map((name, i) => ({ name, feedId: feedIds[i], price: formatFeedValue(values[i], decimals[i]) })),
      };
    },
  );

  defineTool(
    tools,
    "ftso_get_anchor_feeds",
    {
      title: "FTSO: get anchor (Scaling) feeds",
      description:
        "Fetch FTSO Scaling anchor feed values (commit-reveal median, every 90s voting round) with Merkle proofs from the Data Availability Layer, and verify each against the on-chain Merkle root with FtsoV2.verifyFeedData. " +
        "The returned { body, proof } can be passed to a contract that calls verifyFeedData.",
      inputSchema: z.object({
        network: networkParam,
        feeds: feedsParam,
        category: categoryParam,
        votingRoundId: uintParam("Voting round (default: latest finalized round)").optional(),
        verify: z.boolean().optional().describe("Verify each value on-chain with FtsoV2.verifyFeedData (default true)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        feeds: z.array(
          z.object({
            name: z.string(),
            feedId: z.string(),
            votingRoundId: z.number(),
            value: z.number(),
            decimals: z.number(),
            price: z.string(),
            turnout: z.string(),
            verified: z.boolean().optional().describe("FtsoV2.verifyFeedData result"),
            feedDataWithProof: z
              .object({ body: anchorBodyOut, proof: z.array(z.string()) })
              .describe("Pass to a contract that calls verifyFeedData"),
          }),
        ),
        missing: z.array(z.string()).optional().describe("Requested feeds the DA Layer did not return"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, feeds, category, votingRoundId, verify = true }, signal) => {
      const cfg = getNetworkConfig(network);
      const feedIds = feeds.map((f) => resolveFeedId(f, category));
      const anchors = await getAnchorFeeds(cfg.name, feedIds, votingRoundId, signal);
      const results = await Promise.all(
        anchors.map(async (a) => ({
          name: decodeFeedId(a.body.id).name,
          feedId: a.body.id,
          votingRoundId: a.body.votingRoundId,
          value: a.body.value,
          decimals: a.body.decimals,
          price: formatFeedValue(BigInt(a.body.value), a.body.decimals),
          turnout: `${a.body.turnoutBIPS / 100}%`,
          verified: verify ? await verifyAnchorFeed(cfg.name, a) : undefined,
          feedDataWithProof: { body: a.body, proof: a.proof },
        })),
      );
      const returned = new Set(anchors.map((a) => a.body.id.toLowerCase()));
      const missing = feedIds.filter((id) => !returned.has(id.toLowerCase())).map((id) => decodeFeedId(id).name);
      return { network: cfg.name, feeds: results, ...(missing.length ? { missing } : {}) };
    },
  );

  defineTool(
    tools,
    "ftso_get_volatility_incentive",
    {
      title: "FTSO: volatility incentive status",
      description:
        "Show the FastUpdateIncentiveManager state: current price to increase the expected sample size, expected sample size, precision, range, incentive duration, " +
        "plus recent per-block update counts from FastUpdater.",
      inputSchema: z.object({
        network: networkParam,
        historyBlocks: z.number().int().min(1).max(100).optional().describe("How many recent blocks of update counts to show (default 10)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        fastUpdateIncentiveManager: z.string(),
        fastUpdater: z.string(),
        sampleSizeIncreasePrice: amountOut,
        expectedSampleSize: z.number(),
        sampleIncreaseLimit: z.number(),
        precision: z.number(),
        scale: z.number(),
        range: z.number(),
        rangeIncreaseLimit: z.number(),
        incentiveDurationBlocks: z.string(),
        submissionWindowBlocks: z.number(),
        recentUpdatesPerBlock: z.array(z.string()),
      }),
      annotations: readAnnotations,
    },
    async ({ network, historyBlocks = 10 }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const [manager, updater] = await Promise.all([
        getContractAddress(cfg.name, "FastUpdateIncentiveManager"),
        getContractAddress(cfg.name, "FastUpdater"),
      ]);
      const im = { address: manager, abi: iFastUpdateIncentiveManagerAbi } as const;
      const [
        price,
        expectedSampleSize,
        precision,
        scale,
        range,
        duration,
        sampleIncreaseLimit,
        rangeIncreaseLimit,
        updates,
        submissionWindow,
      ] = await Promise.all([
        client.readContract({ ...im, functionName: "getCurrentSampleSizeIncreasePrice" }),
        client.readContract({ ...im, functionName: "getExpectedSampleSize" }),
        client.readContract({ ...im, functionName: "getPrecision" }),
        client.readContract({ ...im, functionName: "getScale" }),
        client.readContract({ ...im, functionName: "getRange" }),
        client.readContract({ ...im, functionName: "getIncentiveDuration" }),
        client.readContract({ ...im, functionName: "sampleIncreaseLimit" }),
        client.readContract({ ...im, functionName: "rangeIncreaseLimit" }),
        client.readContract({ address: updater, abi: iFastUpdaterAbi, functionName: "numberOfUpdates", args: [BigInt(historyBlocks)] }),
        client.readContract({ address: updater, abi: iFastUpdaterAbi, functionName: "submissionWindow" }),
      ]);
      return {
        network: cfg.name,
        fastUpdateIncentiveManager: manager,
        fastUpdater: updater,
        sampleSizeIncreasePrice: { raw: price, formatted: `${formatEther(price)} ${cfg.chain.nativeCurrency.symbol}` },
        expectedSampleSize: fromFixed(expectedSampleSize, 120),
        sampleIncreaseLimit: fromFixed(sampleIncreaseLimit, 120),
        precision: fromFixed(precision, 127),
        scale: fromFixed(scale, 127),
        range: fromFixed(range, 120),
        rangeIncreaseLimit: fromFixed(rangeIncreaseLimit, 120),
        incentiveDurationBlocks: duration,
        submissionWindowBlocks: submissionWindow,
        recentUpdatesPerBlock: updates,
      };
    },
  );

  defineTool(
    tools,
    "ftso_build_volatility_incentive",
    {
      title: "Build FTSO volatility-incentive transaction",
      description:
        "Pay to temporarily increase the expected sample size of FTSO block-latency feeds during high volatility: FastUpdateIncentiveManager.offerIncentive({ rangeIncrease: 0, rangeLimit: 0 }) " +
        `with the current getCurrentSampleSizeIncreasePrice() as value. ${unsignedTxSentence}`,
      inputSchema: z.object({ network: networkParam, from: fromParam }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, from }) => {
      const cfg = getNetworkConfig(network);
      const manager = await getContractAddress(cfg.name, "FastUpdateIncentiveManager");
      const price = await getPublicClient(cfg.name).readContract({
        address: manager,
        abi: iFastUpdateIncentiveManagerAbi,
        functionName: "getCurrentSampleSizeIncreasePrice",
      });
      return writeContract({
        network: cfg.name,
        address: manager,
        abi: iFastUpdateIncentiveManagerAbi,
        functionName: "offerIncentive",
        args: [{ rangeIncrease: 0n, rangeLimit: 0n }],
        value: price,
        from,
        summary: { incentivePrice: `${formatEther(price)} ${cfg.chain.nativeCurrency.symbol}` },
      });
    },
  );
}
