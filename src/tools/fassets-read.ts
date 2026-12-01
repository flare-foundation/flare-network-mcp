import type { McpServer } from "@modelcontextprotocol/server";
import { formatUnits, zeroAddress, type Address } from "viem";
import { z } from "zod";
import { iAgentOwnerRegistryAbi, iAssetManagerAbi, iFAssetAbi, iMintingTagManagerAbi } from "../abis.js";
import { getPublicClient } from "../clients.js";
import { getNetworkConfig } from "../config.js";
import {
  AGENT_STATUS,
  COLLATERAL_CLASS,
  COLLATERAL_RESERVATION_STATUS,
  DIRECT_MINTING_DELAY_STATE,
  EMERGENCY_PAUSE_LEVEL,
  encodeMintingMemo,
  grossPaymentForNet,
  isoTime,
  label,
  preflightMint,
  readMintingParams,
  readRedemptionCapacity,
  REDEMPTION_STATUS,
  splitPayment,
  toUBA,
} from "../fassets.js";
import { amount, bipsToPercent, handler } from "../format.js";
import { getFAsset, listFAssets, type FAssetContext } from "../registry.js";
import {
  addressParam,
  decimalAmountParam,
  fassetParam,
  hexParam,
  networkParam,
  optionalAddressParam,
  readAnnotations,
  uintParam,
} from "./common.js";

async function context(network: Parameters<typeof getNetworkConfig>[0], fasset?: string) {
  const cfg = getNetworkConfig(network);
  const ctx = await getFAsset(cfg.name, fasset);
  const client = getPublicClient(cfg.name);
  const am = { address: ctx.assetManager, abi: iAssetManagerAbi } as const;
  const fmt = (raw: bigint) => amount(raw, ctx.decimals, ctx.symbol);
  return { cfg, ctx, client, am, fmt };
}

/** "FXRP" → "XRP", testnet "FTestXRP" → "XRP". */
const underlyingSymbol = (ctx: FAssetContext) => ctx.symbol.replace(/^F(Test)?/i, "");

const fassetSummary = (ctx: FAssetContext) => ({
  symbol: ctx.symbol,
  name: ctx.name,
  decimals: ctx.decimals,
  assetManager: ctx.assetManager,
  fAsset: ctx.fAsset,
});

async function agentOwnerDetails(network: Parameters<typeof getNetworkConfig>[0], ctx: FAssetContext, managementAddress: Address) {
  const client = getPublicClient(network);
  const settings = await client.readContract({ address: ctx.assetManager, abi: iAssetManagerAbi, functionName: "getSettings" });
  const registry = { address: settings.agentOwnerRegistry, abi: iAgentOwnerRegistryAbi } as const;
  const [name, description, iconUrl, termsOfUseUrl] = await Promise.all([
    client.readContract({ ...registry, functionName: "getAgentName", args: [managementAddress] }),
    client.readContract({ ...registry, functionName: "getAgentDescription", args: [managementAddress] }),
    client.readContract({ ...registry, functionName: "getAgentIconUrl", args: [managementAddress] }),
    client.readContract({ ...registry, functionName: "getAgentTermsOfUseUrl", args: [managementAddress] }),
  ]).catch(() => ["", "", "", ""] as const);
  return { name, description, iconUrl, termsOfUseUrl };
}

export function registerFAssetsReadTools(server: McpServer) {
  server.registerTool(
    "fassets_list",
    {
      title: "List FAssets",
      description:
        "List all FAssets deployed on a network (via AssetManagerController.getAssetManagers), with AssetManager and token addresses, supply and pause state.",
      inputSchema: z.object({ network: networkParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const fassets = await listFAssets(cfg.name);
      const rows = await Promise.all(
        fassets.map(async (ctx) => {
          const [totalSupply, mintingPaused, pauseLevel] = await Promise.all([
            client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "totalSupply" }),
            client.readContract({ address: ctx.assetManager, abi: iAssetManagerAbi, functionName: "mintingPaused" }),
            client.readContract({ address: ctx.assetManager, abi: iAssetManagerAbi, functionName: "emergencyPauseLevel" }),
          ]);
          return {
            ...fassetSummary(ctx),
            totalSupply: amount(totalSupply, ctx.decimals, ctx.symbol),
            mintingPaused,
            emergencyPauseLevel: label(EMERGENCY_PAUSE_LEVEL, pauseLevel),
          };
        }),
      );
      return { network: cfg.name, fassets: rows };
    }),
  );

  server.registerTool(
    "fassets_get_info",
    {
      title: "Get FAsset info",
      description:
        "Overview of one FAsset: AssetManager and token addresses (resolved via FlareContractRegistry → AssetManager<SYMBOL> → fAsset()), lot size, total supply, minting cap, pause state and key fees.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const [settings, totalSupply, mintingPaused, pauseLevel, pausedUntil, controller, currentBlock] = await Promise.all([
        client.readContract({ ...am, functionName: "getSettings" }),
        client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "totalSupply" }),
        client.readContract({ ...am, functionName: "mintingPaused" }),
        client.readContract({ ...am, functionName: "emergencyPauseLevel" }),
        client.readContract({ ...am, functionName: "emergencyPausedUntil" }),
        client.readContract({ ...am, functionName: "assetManagerController" }),
        client.readContract({ ...am, functionName: "currentUnderlyingBlock" }),
      ]);
      const lotSizeUBA = settings.lotSizeAMG * settings.assetMintingGranularityUBA;
      return {
        network: cfg.name,
        ...fassetSummary(ctx),
        assetManagerController: controller,
        underlying: { symbol: underlyingSymbol(ctx), decimals: settings.assetDecimals },
        lotSize: fmt(lotSizeUBA),
        totalSupply: fmt(totalSupply),
        mintingCap: settings.mintingCapAMG === 0n ? "unlimited" : fmt(settings.mintingCapAMG * settings.assetMintingGranularityUBA),
        mintingPaused,
        emergencyPause: { level: label(EMERGENCY_PAUSE_LEVEL, pauseLevel), until: isoTime(pausedUntil) },
        redemptionFee: bipsToPercent(settings.redemptionFeeBIPS),
        collateralReservationFee: bipsToPercent(settings.collateralReservationFeeBIPS),
        currentUnderlyingBlock: { number: currentBlock[0], timestamp: isoTime(currentBlock[1]) },
      };
    }),
  );

  server.registerTool(
    "fassets_get_settings",
    {
      title: "Get FAsset settings",
      description:
        "Full AssetManager getSettings() struct for an FAsset (lot size, decimals, collateral ratios, fees, timings, linked contracts).",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const settings = await client.readContract({ ...am, functionName: "getSettings" });
      return {
        network: cfg.name,
        ...fassetSummary(ctx),
        lotSize: fmt(settings.lotSizeAMG * settings.assetMintingGranularityUBA),
        settings,
      };
    }),
  );

  server.registerTool(
    "fassets_get_collateral_types",
    {
      title: "Get collateral types",
      description: "Collateral types accepted by an FAsset's agents (vault stablecoins and pool WNat), with minimum collateral ratios.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset }) => {
      const { cfg, ctx, client, am } = await context(network, fasset);
      const types = await client.readContract({ ...am, functionName: "getCollateralTypes" });
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        collateralTypes: types.map((t) => ({
          class: label(COLLATERAL_CLASS, t.collateralClass),
          token: t.token,
          decimals: t.decimals,
          tokenFtsoSymbol: t.tokenFtsoSymbol,
          assetFtsoSymbol: t.assetFtsoSymbol,
          directPricePair: t.directPricePair,
          minCollateralRatio: bipsToPercent(t.minCollateralRatioBIPS),
          safetyMinCollateralRatio: bipsToPercent(t.safetyMinCollateralRatioBIPS),
          validUntil: t.validUntil === 0n ? null : isoTime(t.validUntil),
        })),
      };
    }),
  );

  server.registerTool(
    "fassets_list_agents",
    {
      title: "List FAsset agents",
      description:
        "List FAsset agents. By default returns publicly available agents with fee, free collateral lots and status (useful to choose an agent for legacy minting). Set all=true to list every agent vault address.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        all: z.boolean().optional().describe("List all agent vaults (addresses only) instead of available agents"),
        start: z.number().int().min(0).optional().describe("Start index (default 0)"),
        limit: z.number().int().min(1).max(500).optional().describe("Max agents to return (default 100)"),
        withNames: z.boolean().optional().describe("Also resolve agent names from AgentOwnerRegistry (default true)"),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, all, start = 0, limit = 100, withNames = true }) => {
      const { cfg, ctx, client, am } = await context(network, fasset);
      const end = BigInt(start + limit);
      if (all) {
        const [agents, total] = await client.readContract({ ...am, functionName: "getAllAgents", args: [BigInt(start), end] });
        return { network: cfg.name, fasset: ctx.symbol, total, agents };
      }
      const [agents, total] = await client.readContract({
        ...am,
        functionName: "getAvailableAgentsDetailedList",
        args: [BigInt(start), end],
      });
      const rows = await Promise.all(
        agents.map(async (a) => ({
          agentVault: a.agentVault,
          ownerManagementAddress: a.ownerManagementAddress,
          name: withNames ? (await agentOwnerDetails(cfg.name, ctx, a.ownerManagementAddress)).name : undefined,
          status: label(AGENT_STATUS, a.status),
          mintingFee: bipsToPercent(a.feeBIPS),
          feeBIPS: a.feeBIPS,
          freeCollateralLots: a.freeCollateralLots,
          mintingVaultCollateralRatio: bipsToPercent(a.mintingVaultCollateralRatioBIPS),
          mintingPoolCollateralRatio: bipsToPercent(a.mintingPoolCollateralRatioBIPS),
        })),
      );
      return { network: cfg.name, fasset: ctx.symbol, total, agents: rows };
    }),
  );

  server.registerTool(
    "fassets_get_agent_info",
    {
      title: "Get agent info",
      description:
        "Detailed state of an agent vault (status, collateral, ratios, minted/redeeming amounts, underlying address) plus owner name/description/icon/terms from AgentOwnerRegistry.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam, agentVault: addressParam("Agent vault address") }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, agentVault }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const info = await client.readContract({ ...am, functionName: "getAgentInfo", args: [agentVault] });
      const owner = await agentOwnerDetails(cfg.name, ctx, info.ownerManagementAddress);
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        agentVault,
        owner,
        status: label(AGENT_STATUS, info.status),
        underlyingAddress: info.underlyingAddressString,
        publiclyAvailable: info.publiclyAvailable,
        mintingFee: bipsToPercent(info.feeBIPS),
        freeCollateralLots: info.freeCollateralLots,
        vaultCollateralRatio: bipsToPercent(info.vaultCollateralRatioBIPS),
        poolCollateralRatio: bipsToPercent(info.poolCollateralRatioBIPS),
        minted: fmt(info.mintedUBA),
        reserved: fmt(info.reservedUBA),
        redeeming: fmt(info.redeemingUBA),
        info,
      };
    }),
  );

  server.registerTool(
    "fassets_get_minting_info",
    {
      title: "Get minting info (Core Vault)",
      description:
        "Everything needed to mint via the Core Vault (the standard XRP minting path): XRPL payment address, minting/executor fees, live hourly/daily rate-limit windows, large-mint threshold, minting cap headroom, MintingTagManager address. Rate-limit windows are replayed off-chain so values are current.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset }) => {
      const { cfg, ctx, fmt } = await context(network, fasset);
      const p = await readMintingParams(cfg.name, ctx);
      const win = (w: typeof p.hourly) => ({
        limit: fmt(w.limitUBA),
        used: fmt(w.usedUBA),
        remaining: fmt(w.remainingUBA),
        maxWithoutDelay: fmt(w.maxWithoutDelayUBA),
        windowStart: isoTime(w.windowStart),
        resetsAt: isoTime(w.resetsAt),
      });
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        blockNumber: p.blockNumber,
        blockTime: isoTime(p.now),
        mintingPaused: p.mintingPaused,
        coreVaultPaymentAddress: p.paymentAddress,
        fees: {
          mintingFee: bipsToPercent(p.feeBIPS),
          mintingFeeBIPS: p.feeBIPS,
          minimumMintingFee: fmt(p.minimumFeeUBA),
          executorFee: fmt(p.executorFeeUBA),
          feeReceiver: p.feeReceiver,
        },
        othersCanExecuteAfterSeconds: p.othersCanExecuteAfterSeconds,
        rateLimits: {
          hourly: win(p.hourly),
          daily: win(p.daily),
          largeMintingThreshold: fmt(p.largeThresholdUBA),
          largeMintingDelaySeconds: p.largeDelaySeconds,
          governanceUnblockedBefore: isoTime(p.unblockUntil),
        },
        mintingCap: p.mintingCapUBA === null ? "unlimited" : fmt(p.mintingCapUBA),
        mintingCapHeadroom: p.capHeadroomUBA === null ? "unlimited" : fmt(p.capHeadroomUBA),
        maxImmediateMint: fmt(p.maxImmediateMintUBA),
        mintingTagManager: p.mintingTagManager,
        smartAccountManager: p.smartAccountManager,
        memoFormats: {
          recipientOnly: "0x4642505266410018 + 00000000 + <20-byte recipient> (32 bytes, anyone may execute)",
          withExecutor: "0x4642505266410021 + <20-byte recipient> + <20-byte executor> (48 bytes)",
        },
      };
    }),
  );

  server.registerTool(
    "fassets_prepare_minting_payment",
    {
      title: "Prepare minting payment (Core Vault)",
      description:
        "Plan an XRPL payment to mint FAssets via the Core Vault. Give either the net FAsset amount you want to receive or the gross underlying amount you will send. Returns the Core Vault address, exact gross amount, fee split, encoded memo (or destination-tag instructions), and a rate-limit preflight. Does not send anything.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        recipient: addressParam("Flare address that will receive the FAssets"),
        netAmount: decimalAmountParam('Net FAsset amount to receive, e.g. "10" (fees are added on top)').optional(),
        grossAmount: decimalAmountParam('Gross underlying amount you will pay, e.g. "10.5" (fees are deducted)').optional(),
        executor: optionalAddressParam("Restrict execution to this executor (uses the 48-byte memo). Omit to let anyone execute."),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, recipient, netAmount, grossAmount, executor }) => {
      if (!netAmount === !grossAmount) throw new Error("Provide exactly one of netAmount or grossAmount.");
      const { cfg, ctx, fmt } = await context(network, fasset);
      const p = await readMintingParams(cfg.name, ctx);
      const split = netAmount
        ? grossPaymentForNet(toUBA(netAmount, ctx), p)
        : { grossUBA: toUBA(grossAmount!, ctx), ...splitPayment(toUBA(grossAmount!, ctx), p) };
      const preflight = preflightMint(split.grossUBA, p);
      const warnings: string[] = [];
      if (p.mintingPaused) warnings.push("Minting is currently paused.");
      if (split.belowMinimumFee)
        warnings.push("Payment is below the minimum minting fee: NOTHING will be minted and the whole payment goes to the fee receiver.");
      else if (split.executorFeeUBA < p.executorFeeUBA)
        warnings.push("Payment does not fully cover the executor fee; executors may not finalize it.");
      if (preflight.outcome === "reverts") warnings.push(preflight.reason!);
      if (cfg.testnet) warnings.push("Testnet: pay from an XRPL Testnet account.");
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        recipient,
        payment: {
          destination: p.paymentAddress,
          amount: fmt(split.grossUBA),
          amountDrops: split.grossUBA,
          memoData: encodeMintingMemo(recipient, executor),
          alternative:
            "Instead of a memo you may use a reserved destination tag (see fassets_build_reserve_minting_tag / fassets_get_minting_tags).",
        },
        split: {
          mintingFee: fmt(split.mintingFeeUBA),
          executorFee: fmt(split.executorFeeUBA),
          minted: fmt(split.mintedUBA),
        },
        preflight: {
          ...preflight,
          executionAllowedAt: "executionAllowedAt" in preflight ? isoTime(preflight.executionAllowedAt!) : undefined,
        },
        nextSteps: [
          `Send ${`${formatUnits(split.grossUBA, ctx.decimals)} ${underlyingSymbol(ctx)}`} on the XRP Ledger to ${p.paymentAddress} with MemoData ${encodeMintingMemo(recipient, executor)}.`,
          "An executor finalizes it on Flare. To do it yourself: fdc_prepare_request (XRPPayment) → fdc_build_attestation_request → fdc_get_proof → fassets_build_execute_minting.",
        ],
        warnings,
      };
    }),
  );

  server.registerTool(
    "fassets_encode_minting_memo",
    {
      title: "Encode minting memo",
      description:
        "Encode the XRPL MemoData for minting via the Core Vault: 32-byte (recipient only) or 48-byte (recipient + executor). Pure function, no network calls.",
      inputSchema: z.object({
        recipient: addressParam("Flare address that will receive the FAssets"),
        executor: optionalAddressParam("Executor allowed to finalize (48-byte format). Zero address = anyone."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler(async ({ recipient, executor }) => {
      const memo = encodeMintingMemo(recipient, executor);
      return {
        memoData: memo,
        lengthBytes: (memo.length - 2) / 2,
        format: executor ? "DIRECT_MINTING_EX (48 bytes)" : "DIRECT_MINTING (32 bytes)",
      };
    }),
  );

  server.registerTool(
    "fassets_get_minting_status",
    {
      title: "Get minting status",
      description:
        "Delay state of a Core Vault minting by XRPL transaction id (NotDelayed / Delayed / Released) and when it may be executed.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        transactionId: hexParam("XRPL transaction hash as 0x-prefixed bytes32"),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, transactionId }) => {
      const { cfg, ctx, client, am } = await context(network, fasset);
      const [state, allowedAt, startedAt] = await client.readContract({
        ...am,
        functionName: "directMintingDelayState",
        args: [transactionId],
      });
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        transactionId,
        delayState: label(DIRECT_MINTING_DELAY_STATE, state),
        executionAllowedAt: isoTime(allowedAt),
        delayStartedAt: isoTime(startedAt),
        note: "NotDelayed means either not yet executed or executed without delay; check DirectMintingExecuted events or the recipient balance to confirm.",
      };
    }),
  );

  server.registerTool(
    "fassets_get_minting_tags",
    {
      title: "Get minting tags",
      description:
        "Look up XRPL destination-tag minting tags in MintingTagManager: either a single tag (recipient, allowed executor, owner, pending executor change) or all tags owned by an address. Also returns the current reservation fee.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        tagId: uintParam("Tag id to inspect").optional(),
        owner: optionalAddressParam("List tags owned by this address"),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, tagId, owner }) => {
      const { cfg, ctx, client, am } = await context(network, fasset);
      const tm = {
        address: await client.readContract({ ...am, functionName: "getMintingTagManager" }),
        abi: iMintingTagManagerAbi,
      } as const;
      const [reservationFee, nextAvailableTag] = await Promise.all([
        client.readContract({ ...tm, functionName: "reservationFee" }),
        client.readContract({ ...tm, functionName: "nextAvailableTag" }),
      ]);
      const describe = async (id: bigint) => {
        const [tagOwner, recipient, allowedExecutor, pending] = await Promise.all([
          client.readContract({ ...tm, functionName: "ownerOf", args: [id] }),
          client.readContract({ ...tm, functionName: "mintingRecipient", args: [id] }),
          client.readContract({ ...tm, functionName: "allowedExecutor", args: [id] }),
          client.readContract({ ...tm, functionName: "pendingAllowedExecutorChange", args: [id] }),
        ]);
        return {
          tagId: id,
          owner: tagOwner,
          mintingRecipient: recipient,
          allowedExecutor: allowedExecutor === zeroAddress ? "anyone" : allowedExecutor,
          pendingExecutorChange: pending[0] ? { newExecutor: pending[1], activeAfter: isoTime(pending[2]) } : null,
        };
      };
      const tags: bigint[] = [];
      if (tagId !== undefined) tags.push(tagId);
      if (owner) tags.push(...(await client.readContract({ ...tm, functionName: "reservedTagsForOwner", args: [owner] })));
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        mintingTagManager: tm.address,
        reservationFee: amount(reservationFee, 18, cfg.chain.nativeCurrency.symbol),
        nextAvailableTag,
        tags: await Promise.all(tags.map(describe)),
      };
    }),
  );

  server.registerTool(
    "fassets_get_collateral_reservation",
    {
      title: "Get collateral reservation",
      description:
        "Legacy minting: details of a collateral reservation (agent, payment address & reference, amount, fees, deadlines, status). Optionally also quote the collateral reservation fee for a number of lots.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        collateralReservationId: uintParam("Collateral reservation id").optional(),
        lots: uintParam("Quote the reservation fee for this many lots").optional(),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, collateralReservationId, lots }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const out: Record<string, unknown> = { network: cfg.name, fasset: ctx.symbol };
      if (lots !== undefined) {
        const fee = await client.readContract({ ...am, functionName: "collateralReservationFee", args: [lots] });
        out.collateralReservationFee = { lots, fee: amount(fee, 18, cfg.chain.nativeCurrency.symbol) };
      }
      if (collateralReservationId !== undefined) {
        const r = await client.readContract({ ...am, functionName: "collateralReservationInfo", args: [collateralReservationId] });
        out.reservation = {
          ...r,
          status: label(COLLATERAL_RESERVATION_STATUS, r.status),
          value: fmt(r.valueUBA),
          mintingFee: fmt(r.mintingFeeUBA),
          totalToPay: fmt(r.valueUBA + r.mintingFeeUBA),
          lastUnderlyingTime: isoTime(r.lastUnderlyingTimestamp),
        };
      }
      if (lots === undefined && collateralReservationId === undefined) throw new Error("Provide collateralReservationId and/or lots.");
      return out;
    }),
  );

  server.registerTool(
    "fassets_get_redemption_info",
    {
      title: "Get redemption info",
      description:
        'Use this to answer "how much can I redeem (now)?". Immediate redemption (redeem / redeemAmount / redeemWithTag) is paid by agents from redemption queue tickets, ' +
        "so the amount redeemable now is the redemption queue capacity in redeemableNow, NOT the Core Vault balance. One redeem call consumes at most maxRedeemedTickets tickets; " +
        "the rest of a larger request is not redeemed and stays with the redeemer. Core Vault redemption is a separate, slower path with a high minimum and is reported under coreVaultRedemption. " +
        "Pass address to cap redeemableNow by that account's FAsset balance.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        address: optionalAddressParam("Redeemer address: include its FAsset balance and the amount it can redeem now"),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, address }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const [settings, minimumRedeem, withTag, cvMinLots, cvFee, extension, [cvImmediate, cvTotal], queue, balance] = await Promise.all([
        client.readContract({ ...am, functionName: "getSettings" }),
        client.readContract({ ...am, functionName: "minimumRedeemAmountUBA" }),
        client.readContract({ ...am, functionName: "redeemWithTagSupported" }),
        client.readContract({ ...am, functionName: "getCoreVaultMinimumRedeemLots" }),
        client.readContract({ ...am, functionName: "getCoreVaultRedemptionFeeBIPS" }),
        client.readContract({ ...am, functionName: "redemptionPaymentExtensionSeconds" }),
        client.readContract({ ...am, functionName: "coreVaultAvailableAmount" }),
        readRedemptionCapacity(cfg.name, ctx),
        address ? client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "balanceOf", args: [address] }) : undefined,
      ]);
      const lotSizeUBA = queue.lotSizeUBA;
      const cvMinimumUBA = cvMinLots * lotSizeUBA;

      let redeemer: Record<string, unknown> | undefined;
      if (address && balance !== undefined) {
        const viaAgentsUBA = balance < queue.perCallUBA ? balance : queue.perCallUBA;
        const lotsByBalance = balance / lotSizeUBA;
        const viaCoreVaultLots = lotsByBalance < cvImmediate / lotSizeUBA ? lotsByBalance : cvImmediate / lotSizeUBA;
        redeemer = {
          address,
          balance: fmt(balance),
          redeemableNow: {
            amount: fmt(viaAgentsUBA < minimumRedeem ? 0n : viaAgentsUBA),
            lots: viaAgentsUBA / lotSizeUBA,
            limitedBy: balance <= queue.perCallUBA ? "balance" : "redemption queue (maxRedeemedTickets per call)",
          },
          coreVaultRedemption: {
            lots: viaCoreVaultLots >= cvMinLots ? viaCoreVaultLots : 0n,
            amount: fmt(viaCoreVaultLots >= cvMinLots ? viaCoreVaultLots * lotSizeUBA : 0n),
            ...(viaCoreVaultLots < cvMinLots
              ? { note: `Below the Core Vault minimum of ${cvMinLots} lots (${fmt(cvMinimumUBA).formatted}).` }
              : {}),
          },
        };
      }

      return {
        network: cfg.name,
        fasset: ctx.symbol,
        redeemableNow: {
          source: "redemption queue tickets (agents pay out via redeem / redeemAmount / redeemWithTag)",
          maxInOneRedeemCall: { amount: fmt(queue.perCallUBA), lots: queue.perCallLots, maxRedeemedTickets: queue.maxRedeemedTickets },
          totalInQueue: fmt(queue.totalUBA),
          tickets: queue.ticketCount,
          agents: queue.agentCount,
          ...(queue.complete ? {} : { note: "Queue is longer than the scan limit; totalInQueue is a lower bound." }),
        },
        ...(redeemer ? { redeemer } : {}),
        lotSize: fmt(lotSizeUBA),
        minimumRedeemAmount: fmt(minimumRedeem),
        redemptionFee: bipsToPercent(settings.redemptionFeeBIPS),
        redeemWithTagSupported: withTag,
        underlyingSecondsForPayment: settings.underlyingSecondsForPayment,
        redemptionPaymentExtensionSeconds: extension,
        redemptionDefaultFactorVaultCollateral: bipsToPercent(settings.redemptionDefaultFactorVaultCollateralBIPS),
        coreVaultRedemption: {
          note: "Not immediate redemption: a separate redeemFromCoreVault path with a high minimum. Do not report this as the amount redeemable now.",
          availableImmediately: fmt(cvImmediate),
          availableTotal: fmt(cvTotal),
          minimumRedeemLots: cvMinLots,
          minimumRedeemAmount: fmt(cvMinimumUBA),
          redemptionFee: bipsToPercent(cvFee),
        },
      };
    }),
  );

  server.registerTool(
    "fassets_get_redemption_request",
    {
      title: "Get redemption request",
      description: "Status and details of a redemption request (agent, payment address & reference, value, fee, deadlines).",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam, redemptionRequestId: uintParam("Redemption request id") }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, redemptionRequestId }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const r = await client.readContract({ ...am, functionName: "redemptionRequestInfo", args: [redemptionRequestId] });
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        ...r,
        status: label(REDEMPTION_STATUS, r.status),
        value: fmt(r.valueUBA),
        fee: fmt(r.feeUBA),
        agentPays: fmt(r.valueUBA - r.feeUBA),
        requestedAt: isoTime(r.timestamp),
        lastUnderlyingTime: isoTime(r.lastUnderlyingTimestamp),
      };
    }),
  );

  server.registerTool(
    "fassets_get_redemption_queue",
    {
      title: "Get redemption queue",
      description:
        "Page through the redemption ticket queue (globally or for one agent). Shows which agents will pay out the next redemptions.",
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        agentVault: optionalAddressParam("Only this agent's tickets"),
        firstTicketId: uintParam("Ticket id to start from (0 = head of queue)").optional(),
        pageSize: z.number().int().min(1).max(100).optional().describe("Tickets per page (default 20)"),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, agentVault, firstTicketId = 0n, pageSize = 20 }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const [queue, next] = agentVault
        ? await client.readContract({ ...am, functionName: "agentRedemptionQueue", args: [agentVault, firstTicketId, BigInt(pageSize)] })
        : await client.readContract({ ...am, functionName: "redemptionQueue", args: [firstTicketId, BigInt(pageSize)] });
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        tickets: queue.map((t) => ({ ticketId: t.redemptionTicketId, agentVault: t.agentVault, value: fmt(t.ticketValueUBA) })),
        nextTicketId: next === 0n ? null : next,
      };
    }),
  );

  server.registerTool(
    "fassets_get_core_vault_info",
    {
      title: "Get Core Vault info",
      description:
        "Core Vault parameters for an FAsset: manager contract, available amount, donation tag, transfer/redemption fees, minimum amount left and time extensions.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset }) => {
      const { cfg, ctx, client, am, fmt } = await context(network, fasset);
      const r = (functionName: string) => client.readContract({ ...am, functionName } as never) as Promise<bigint & string>;
      const [
        [immediatelyAvailable, totalAvailable],
        manager,
        donationTag,
        minLeft,
        transferFee,
        extension,
        minRedeemLots,
        redemptionFee,
        nativeAddress,
        paymentAddress,
      ] = await Promise.all([
        client.readContract({ ...am, functionName: "coreVaultAvailableAmount" }),
        r("getCoreVaultManager"),
        r("getCoreVaultDonationTag"),
        r("getCoreVaultMinimumAmountLeftBIPS"),
        r("getCoreVaultTransferDefaultPenaltyBIPS"),
        r("getCoreVaultTransferTimeExtensionSeconds"),
        r("getCoreVaultMinimumRedeemLots"),
        r("getCoreVaultRedemptionFeeBIPS"),
        r("getCoreVaultNativeAddress"),
        r("directMintingPaymentAddress"),
      ]);
      return {
        network: cfg.name,
        fasset: ctx.symbol,
        coreVaultManager: manager,
        coreVaultUnderlyingAddress: paymentAddress,
        coreVaultNativeAddress: nativeAddress,
        availableForRedemption: { immediately: fmt(immediatelyAvailable), total: fmt(totalAvailable) },
        donationTag,
        minimumAmountLeft: bipsToPercent(BigInt(minLeft)),
        transferDefaultPenalty: bipsToPercent(BigInt(transferFee)),
        transferTimeExtensionSeconds: extension,
        minimumRedeemLots: minRedeemLots,
        redemptionFee: bipsToPercent(BigInt(redemptionFee)),
      };
    }),
  );

  server.registerTool(
    "fassets_get_balance",
    {
      title: "Get FAsset balance",
      description: "FAsset token balance (and native FLR/SGB balance) of an address.",
      inputSchema: z.object({ network: networkParam, fasset: fassetParam, address: addressParam("Account address") }),
      annotations: readAnnotations,
    },
    handler(async ({ network, fasset, address }) => {
      const { cfg, ctx, client, fmt } = await context(network, fasset);
      const [balance, native] = await Promise.all([
        client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "balanceOf", args: [address] }),
        client.getBalance({ address }),
      ]);
      return {
        network: cfg.name,
        address,
        [ctx.symbol]: fmt(balance),
        [cfg.chain.nativeCurrency.symbol]: amount(native, 18, cfg.chain.nativeCurrency.symbol),
      };
    }),
  );
}
