import { formatEther, parseEther, zeroAddress, type AbiParameter, type Address } from "viem";
import { z } from "zod";
import { iAssetManagerAbi, iFAssetAbi, iMintingTagManagerAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig, type NetworkName } from "../core/config.js";
import { AGENT_STATUS, readRedemptionCapacity, toUBA } from "../protocols/fassets.js";
import { coerceToAbi } from "../protocols/fdc.js";
import { amount, bipsToPercent } from "../core/format.js";
import { getFAsset } from "../core/registry.js";
import { writeContract } from "../core/tx.js";
import {
  addressParam,
  decimalAmountParam,
  fassetParam,
  fromParam,
  hexParam,
  networkParam,
  optionalAddressParam,
  preparedTxOut,
  proofParam,
  txAnnotations,
  uintParam,
  unsignedTxSentence,
} from "./common.js";
import { defineTool, type ToolList } from "./define.js";

/** Re-hydrates a JSON proof against the AssetManager function's own Proof parameter. */
function proofArg(functionName: string, proof: unknown) {
  const fn = iAssetManagerAbi.find((x) => x.type === "function" && x.name === functionName);
  if (!fn || fn.type !== "function") throw new Error(`AssetManager.${functionName} not in ABI`);
  return coerceToAbi(proof, fn.inputs[0] as AbiParameter) as never;
}

const nativeFeeParam = (description: string) => decimalAmountParam(`${description} (native FLR/SGB/C2FLR, e.g. "0.5")`).optional();

async function setup(network: NetworkName | undefined, fasset?: string) {
  const cfg = getNetworkConfig(network);
  const ctx = await getFAsset(cfg.name, fasset);
  const client = getPublicClient(cfg.name);
  const am = { address: ctx.assetManager, abi: iAssetManagerAbi } as const;
  const fmt = (raw: bigint) => amount(raw, ctx.decimals, ctx.symbol);
  const native = (wei: bigint) => `${formatEther(wei)} ${cfg.chain.nativeCurrency.symbol}`;
  return { cfg, ctx, client, am, fmt, native };
}

async function mintingTagManager(network: NetworkName | undefined, fasset?: string) {
  const s = await setup(network, fasset);
  const address = await s.client.readContract({ ...s.am, functionName: "getMintingTagManager" });
  return { ...s, tm: { address, abi: iMintingTagManagerAbi } as const };
}

export function registerFAssetsWriteTools(tools: ToolList) {
  // ---------------------------------------------------------------- Minting via Core Vault

  defineTool(
    tools,
    "fassets_build_execute_minting",
    {
      title: "Build Core Vault minting transaction",
      description: `Finalize a Core Vault minting on Flare with AssetManager.executeDirectMinting(XRPPayment proof). Anyone can execute after the preferred executor window; the executor earns the executor fee. If rate limits apply the call emits DirectMintingDelayed — retry with the same proof after executionAllowedAt. ${unsignedTxSentence}`,
      inputSchema: z.object({ network: networkParam, fasset: fassetParam, proof: proofParam, from: fromParam }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, proof, from }) => {
      const { cfg, am } = await setup(network, fasset);
      return writeContract({
        network: cfg.name,
        ...am,
        functionName: "executeDirectMinting",
        args: [proofArg("executeDirectMinting", proof)],
        from,
      });
    },
  );

  defineTool(
    tools,
    "fassets_build_mark_unblocked_minting_allowed",
    {
      title: "Build mark-unblocked-minting transaction",
      description: `After governance released delayed mintings (DirectMintingsUnblocked), reset the executor exclusive window for a delayed minting by XRPL transaction id. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        transactionId: hexParam("XRPL transaction hash as 0x-prefixed bytes32"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, transactionId, from }) => {
      const { cfg, am } = await setup(network, fasset);
      return writeContract({
        network: cfg.name,
        ...am,
        functionName: "markUnblockedDirectMintingAllowed",
        args: [transactionId],
        from,
      });
    },
  );

  // ---------------------------------------------------------------- Minting tags

  defineTool(
    tools,
    "fassets_build_reserve_minting_tag",
    {
      title: "Build reserve-minting-tag transaction",
      description: `Reserve the next XRPL destination tag in MintingTagManager (pays the reservation fee in native tokens). The tag's minting recipient defaults to the owner. ${unsignedTxSentence}`,
      inputSchema: z.object({ network: networkParam, fasset: fassetParam, from: fromParam }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, from }) => {
      const { cfg, client, tm, native } = await mintingTagManager(network, fasset);
      const [fee, next] = await Promise.all([
        client.readContract({ ...tm, functionName: "reservationFee" }),
        client.readContract({ ...tm, functionName: "nextAvailableTag" }),
      ]);
      return writeContract({
        network: cfg.name,
        ...tm,
        functionName: "reserve",
        args: [],
        value: fee,
        from,
        summary: { reservationFee: native(fee), expectedTag: next },
      });
    },
  );

  defineTool(
    tools,
    "fassets_build_set_minting_tag_recipient",
    {
      title: "Build set-minting-tag-recipient transaction",
      description: `Set the Flare address that receives FAssets minted with a destination tag (tag owner only). ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        tagId: uintParam("Minting tag id"),
        recipient: addressParam("New minting recipient"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, tagId, recipient, from }) => {
      const { cfg, tm } = await mintingTagManager(network, fasset);
      return writeContract({ network: cfg.name, ...tm, functionName: "setMintingRecipient", args: [tagId, recipient], from });
    },
  );

  defineTool(
    tools,
    "fassets_build_set_minting_tag_executor",
    {
      title: "Build set-minting-tag-executor transaction",
      description: `Restrict which executor may finalize mintings for a tag (zero address = anyone). Takes effect after a 10-minute cooldown. Tag owner only. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        tagId: uintParam("Minting tag id"),
        executor: optionalAddressParam("Executor address; omit for anyone"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, tagId, executor, from }) => {
      const { cfg, tm } = await mintingTagManager(network, fasset);
      return writeContract({
        network: cfg.name,
        ...tm,
        functionName: "setAllowedExecutor",
        args: [tagId, executor ?? zeroAddress],
        from,
        summary: { note: "New executor becomes active after a 10-minute cooldown." },
      });
    },
  );

  defineTool(
    tools,
    "fassets_build_transfer_minting_tag",
    {
      title: "Build transfer-minting-tag transaction",
      description: `Transfer a minting tag NFT to another address. Resets the recipient to the new owner and clears the allowed executor. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        tagId: uintParam("Minting tag id"),
        to: addressParam("New owner"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, tagId, to, from }) => {
      const { cfg, tm } = await mintingTagManager(network, fasset);
      return writeContract({ network: cfg.name, ...tm, functionName: "transfer", args: [to, tagId], from });
    },
  );

  // ---------------------------------------------------------------- Legacy minting (collateral reservation)

  defineTool(
    tools,
    "fassets_build_legacy_reserve_collateral",
    {
      title: "Build legacy collateral-reservation transaction",
      description: `Legacy minting step 1: reserve agent collateral for N lots, paying the collateral reservation fee (+ optional executor fee). If agentVault is omitted the cheapest NORMAL agent with enough free lots is chosen. The CollateralReserved event gives the reservation id, agent underlying address, payment reference and deadline. Prefer minting via the Core Vault (fassets_prepare_minting_payment) for XRP. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        lots: uintParam("Number of lots to mint"),
        agentVault: optionalAddressParam("Agent vault; omit to auto-select"),
        maxMintingFeeBIPS: uintParam("Max agent minting fee in BIPS you accept (default: the agent's current fee)").optional(),
        executor: optionalAddressParam("Executor allowed to call executeMinting for you"),
        executorFee: nativeFeeParam("Fee paid to the executor"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, lots, agentVault, maxMintingFeeBIPS, executor, executorFee, from }) => {
      const { cfg, client, am, fmt, native } = await setup(network, fasset);
      let agent = agentVault;
      let feeBIPS = maxMintingFeeBIPS;
      if (!agent) {
        const [agents] = await client.readContract({ ...am, functionName: "getAvailableAgentsDetailedList", args: [0n, 500n] });
        const best = agents
          .filter((a) => a.status === 0 && a.freeCollateralLots >= lots)
          .sort((a, b) => (a.feeBIPS < b.feeBIPS ? -1 : a.feeBIPS > b.feeBIPS ? 1 : 0))[0];
        if (!best) throw new Error(`No available NORMAL agent has ${lots} free lots.`);
        agent = best.agentVault;
        feeBIPS ??= best.feeBIPS;
      }
      const [info, crf, settings] = await Promise.all([
        client.readContract({ ...am, functionName: "getAgentInfo", args: [agent] }),
        client.readContract({ ...am, functionName: "collateralReservationFee", args: [lots] }),
        client.readContract({ ...am, functionName: "getSettings" }),
      ]);
      feeBIPS ??= info.feeBIPS;
      const executorFeeWei = executorFee ? parseEther(executorFee) : 0n;
      if (executorFeeWei > 0n && !executor) throw new Error("executorFee requires an executor address.");
      const valueUBA = lots * settings.lotSizeAMG * settings.assetMintingGranularityUBA;
      return writeContract({
        network: cfg.name,
        ...am,
        functionName: "reserveCollateral",
        args: [agent, lots, feeBIPS, (executor ?? zeroAddress) as Address],
        value: crf + executorFeeWei,
        from,
        summary: {
          agentVault: agent,
          agentStatus: AGENT_STATUS[info.status],
          agentFee: bipsToPercent(info.feeBIPS),
          lots,
          mintAmount: fmt(valueUBA),
          approxUnderlyingToPay: fmt(valueUBA + (valueUBA * info.feeBIPS) / 10000n),
          collateralReservationFee: native(crf),
          executorFee: native(executorFeeWei),
          nextSteps:
            "Pay the agent's underlying address with the payment reference from CollateralReserved before the deadline, then fdc_prepare_request (Payment) → fdc_build_attestation_request → fdc_get_proof → fassets_build_legacy_execute_minting.",
        },
      });
    },
  );

  defineTool(
    tools,
    "fassets_build_legacy_execute_minting",
    {
      title: "Build legacy minting transaction",
      description: `Legacy minting step 2: finalize a collateral reservation with an FDC Payment proof of the underlying payment to the agent (AssetManager.executeMinting). ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        collateralReservationId: uintParam("Collateral reservation id from CollateralReserved"),
        proof: proofParam,
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, collateralReservationId, proof, from }) => {
      const { cfg, am } = await setup(network, fasset);
      return writeContract({
        network: cfg.name,
        ...am,
        functionName: "executeMinting",
        args: [proofArg("executeMinting", proof), collateralReservationId],
        from,
      });
    },
  );

  // ---------------------------------------------------------------- Redemption

  defineTool(
    tools,
    "fassets_build_redeem",
    {
      title: "Build redeem transaction",
      description: `Burn FAssets and receive the underlying asset (e.g. XRP) from agents, paid from redemption queue tickets. Check fassets_get_redemption_info → redeemableNow first: one call uses at most maxRedeemedTickets tickets, and any amount beyond their value is not redeemed. Choose one of: lots (AssetManager.redeem), amount (redeemAmount, any amount ≥ minimum), or amount + destinationTag (redeemWithTag, for exchange addresses that need an XRP destination tag). Emits RedemptionRequested per agent ticket; RedemptionAmountIncomplete if only partially served. Track each request with fassets_get_redemption_request until the agent pays. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        underlyingAddress: z.string().min(1).describe("Your address on the underlying chain (e.g. XRPL r-address) to receive the payout"),
        lots: uintParam("Redeem whole lots").optional(),
        amount: decimalAmountParam('Redeem this FAsset amount, e.g. "25.5"').optional(),
        destinationTag: uintParam("XRP destination tag for the payout (uses redeemWithTag)").optional(),
        executor: optionalAddressParam("Executor allowed to handle redemption defaults for you"),
        executorFee: nativeFeeParam("Fee paid to the executor"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, underlyingAddress, lots, amount: amountStr, destinationTag, executor, executorFee, from }) => {
      if ((lots === undefined) === (amountStr === undefined)) throw new Error("Provide exactly one of lots or amount.");
      if (destinationTag !== undefined && amountStr === undefined)
        throw new Error("destinationTag requires amount (redeemWithTag is amount-based).");
      const { cfg, ctx, client, am, fmt, native } = await setup(network, fasset);
      const executorFeeWei = executorFee ? parseEther(executorFee) : 0n;
      if (executorFeeWei > 0n && !executor) throw new Error("executorFee requires an executor address.");
      const exec = (executor ?? zeroAddress) as Address;

      const [settings, minimum, balance, queue] = await Promise.all([
        client.readContract({ ...am, functionName: "getSettings" }),
        client.readContract({ ...am, functionName: "minimumRedeemAmountUBA" }),
        from ? client.readContract({ address: ctx.fAsset, abi: iFAssetAbi, functionName: "balanceOf", args: [from] }) : undefined,
        readRedemptionCapacity(cfg.name, ctx),
      ]);
      const lotSizeUBA = settings.lotSizeAMG * settings.assetMintingGranularityUBA;
      const redeemUBA = lots !== undefined ? lots * lotSizeUBA : toUBA(amountStr!, ctx);
      const warnings: string[] = [];
      if (amountStr !== undefined && redeemUBA < minimum)
        throw new Error(`Amount is below the minimum redeem amount ${fmt(minimum).formatted}.`);
      if (balance !== undefined && balance < redeemUBA)
        warnings.push(`Balance ${fmt(balance).formatted} is less than ${fmt(redeemUBA).formatted}.`);
      if (redeemUBA > queue.perCallUBA) {
        warnings.push(
          `Only ${fmt(queue.perCallUBA).formatted} can be redeemed in one call (first ${queue.maxRedeemedTickets} redemption queue tickets). ` +
            `The remaining ${fmt(redeemUBA - queue.perCallUBA).formatted} will not be redeemed and stays in your balance.`,
        );
      }

      const servedUBA = redeemUBA < queue.perCallUBA ? redeemUBA : queue.perCallUBA;
      const summary = {
        redeem: fmt(redeemUBA),
        redeemableNowFromQueue: fmt(queue.perCallUBA),
        redemptionFee: bipsToPercent(settings.redemptionFeeBIPS),
        approxUnderlyingReceived: fmt(servedUBA - (servedUBA * BigInt(settings.redemptionFeeBIPS)) / 10000n),
        underlyingAddress,
        destinationTag,
        executorFee: native(executorFeeWei),
        warnings,
      };
      const common = { network: cfg.name, ...am, value: executorFeeWei, from, summary } as const;

      if (destinationTag !== undefined) {
        const supported = await client.readContract({ ...am, functionName: "redeemWithTagSupported" });
        if (!supported) throw new Error(`redeemWithTag is not supported for ${ctx.symbol} on ${cfg.name}.`);
        return writeContract({ ...common, functionName: "redeemWithTag", args: [redeemUBA, underlyingAddress, exec, destinationTag] });
      }
      if (lots !== undefined) {
        return writeContract({ ...common, functionName: "redeem", args: [lots, underlyingAddress, exec] });
      }
      return writeContract({ ...common, functionName: "redeemAmount", args: [redeemUBA, underlyingAddress, exec] });
    },
  );

  defineTool(
    tools,
    "fassets_build_redemption_payment_default",
    {
      title: "Build redemption-default transaction",
      description: `If the agent did not pay a redemption in time, claim compensation from the agent's collateral with a non-payment proof. Use attestationType XRPPaymentNonexistence (→ xrpRedemptionPaymentDefault, for XRP redemptions incl. redeemWithTag) or ReferencedPaymentNonexistence (→ redemptionPaymentDefault). ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        redemptionRequestId: uintParam("Redemption request id"),
        attestationType: z.enum(["XRPPaymentNonexistence", "ReferencedPaymentNonexistence"]),
        proof: proofParam,
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, redemptionRequestId, attestationType, proof, from }) => {
      const { cfg, am } = await setup(network, fasset);
      if (attestationType === "XRPPaymentNonexistence") {
        return writeContract({
          network: cfg.name,
          ...am,
          functionName: "xrpRedemptionPaymentDefault",
          args: [proofArg("xrpRedemptionPaymentDefault", proof), redemptionRequestId],
          from,
        });
      }
      return writeContract({
        network: cfg.name,
        ...am,
        functionName: "redemptionPaymentDefault",
        args: [proofArg("redemptionPaymentDefault", proof), redemptionRequestId],
        from,
      });
    },
  );

  // ---------------------------------------------------------------- Token

  defineTool(
    tools,
    "fassets_build_transfer",
    {
      title: "Build FAsset transfer transaction",
      description: `Transfer FAsset tokens (e.g. FXRP) to another Flare address. ${unsignedTxSentence}`,
      inputSchema: z.object({
        network: networkParam,
        fasset: fassetParam,
        to: addressParam("Recipient"),
        amount: decimalAmountParam('Amount, e.g. "12.5"'),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, fasset, to, amount: amountStr, from }) => {
      const { cfg, ctx, fmt } = await setup(network, fasset);
      const value = toUBA(amountStr, ctx);
      return writeContract({
        network: cfg.name,
        address: ctx.fAsset,
        abi: iFAssetAbi,
        functionName: "transfer",
        args: [to, value],
        from,
        summary: { amount: fmt(value), to },
      });
    },
  );
}
