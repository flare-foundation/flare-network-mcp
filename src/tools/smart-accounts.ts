import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  encodeFunctionData,
  type Abi,
  formatEther,
  formatUnits,
  isHex,
  parseAbiItem,
  parseUnits,
  size,
  type AbiFunction,
  type Address,
  type Hex,
} from "viem";
import { z } from "zod";
import { iAssetManagerAbi, iMasterAccountControllerAbi, iMemoInstructionsFacetAbi } from "../abis.js";
import { getPublicClient } from "../clients.js";
import { getNetworkConfig, type NetworkName } from "../config.js";
import { fassetsErrorsAbi } from "../errors.js";
import { grossPaymentForNet, readMintingParams, toUBA } from "../fassets.js";
import { amount, handler } from "../format.js";
import { getFAsset } from "../registry.js";
import {
  assertValidNonceIncrease,
  decodeInstruction,
  encodeCustomInstructionMemo,
  encodeFastForwardNonce,
  encodeInstruction,
  encodeMemoFieldInstruction,
  encodeSkipMemo,
  encodeUserOp,
  executeDirectMintingWithDataAbi,
  INSTRUCTIONS,
  listVaults,
  masterAccountController,
  resolvePersonalAccount,
  vaultDecimals,
  XRPL_ADDRESS_REGEX,
  XRPL_MEMO_MAX_BYTES,
  type Call,
  type InstructionName,
} from "../smart-accounts.js";
import { writeContract } from "../tx.js";
import { coerceToAbi } from "../fdc.js";
import {
  addressParam,
  decimalAmountParam,
  executeParam,
  fromParam,
  hexParam,
  networkParam,
  proofParam,
  readAnnotations,
  uintParam,
  writeAnnotations,
} from "./common.js";

const saNetworkParam = networkParam.describe(
  "Flare network with Smart Accounts: flare (mainnet, default) or coston2. Not on Songbird/Coston.",
);

const xrplAddressParam = z
  .string()
  .regex(XRPL_ADDRESS_REGEX, "Expected an XRPL classic address (r…)")
  .describe("XRPL classic address (r…) that owns the smart account");

const walletIdParam = z.number().int().min(0).max(255).optional().describe("Operator-assigned wallet id (default 0)");

const executorFeeParam = decimalAmountParam(
  "Executor fee field in the memo header, in FXRP (default 0, as in Flare's examples)",
).optional();

const txIdParam = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, "Expected a 32-byte XRPL transaction hash")
  .transform((v) => (v.startsWith("0x") ? v : `0x${v}`).toLowerCase() as Hex)
  .describe("XRPL transaction hash (with or without 0x)");

const callParam = z.object({
  target: addressParam("Contract to call"),
  value: decimalAmountParam("Native FLR/C2FLR to send with the call (default 0)").optional(),
  data: hexParam("Raw calldata. Alternatively give signature + args.").optional(),
  signature: z
    .string()
    .optional()
    .describe('Function signature, e.g. "transfer(address,uint256)" or "function approve(address spender, uint256 amount)"'),
  args: z.array(z.unknown()).optional().describe("Arguments for signature (numbers as strings are fine)"),
});

const FXRP_DECIMALS = 6;

const getBalancesByAddressAbi = iMasterAccountControllerAbi.filter(
  (x) => x.type === "function" && x.name === "getBalances" && x.inputs[0]?.type === "address",
) as unknown as typeof iMasterAccountControllerAbi;

/** Core Vault payment for a direct mint to a smart account: net amount plus FAssets minting and executor fees. */
async function coreVaultPayment(network: NetworkName, netAmountXrp: string) {
  const ctx = await getFAsset(network, "FXRP");
  const p = await readMintingParams(network, ctx);
  const split = grossPaymentForNet(toUBA(netAmountXrp, ctx), p);
  const xrp = (uba: bigint) => formatUnits(uba, ctx.decimals);
  return {
    coreVaultAddress: p.paymentAddress,
    amountXrp: xrp(split.grossUBA),
    amountDrops: split.grossUBA,
    breakdown: {
      netMintedFxrp: xrp(toUBA(netAmountXrp, ctx)),
      grossUBA: split.grossUBA,
      feeBIPS: p.feeBIPS,
      minimumFeeUBA: p.minimumFeeUBA,
      executorFeeUBA: p.executorFeeUBA,
    },
  };
}

function buildCall(c: z.infer<typeof callParam>): Call {
  let data = c.data;
  if (!data) {
    if (!c.signature) throw new Error(`Call to ${c.target}: give data or signature.`);
    const sig = c.signature.trim().startsWith("function ") ? c.signature.trim() : `function ${c.signature.trim()}`;
    const item = parseAbiItem(sig) as AbiFunction;
    if (item.type !== "function") throw new Error(`"${c.signature}" is not a function signature.`);
    const args = (c.args ?? []).map((a, i) => coerceToAbi(a, item.inputs[i]!));
    data = encodeFunctionData({ abi: [item], functionName: item.name, args } as never);
  }
  return { target: c.target, value: c.value ? parseUnits(c.value, 18) : 0n, data };
}

const xrplPayment = (destination: string, amountXrp: string, memoData: Hex) => ({
  TransactionType: "Payment",
  Destination: destination,
  Amount: { xrp: amountXrp, drops: parseUnits(amountXrp, FXRP_DECIMALS).toString() },
  Memos: [{ Memo: { MemoData: memoData.slice(2).toUpperCase() } }],
  DestinationTag: "do not set: a destination tag credits the tag holder instead of the smart account",
});

export function registerSmartAccountTools(server: McpServer) {
  server.registerTool(
    "sa_get_info",
    {
      title: "Smart Accounts: overview",
      description:
        "Flare Smart Accounts (XRPL users acting on Flare without FLR) configuration from the MasterAccountController: operator XRPL wallets for payment-reference instructions, " +
        "Core Vault address for direct-minting memo instructions, executor and fee, per-instruction fees (in XRP), registered Firelight/Upshift vaults and agent vaults, pause state.",
      inputSchema: { network: saNetworkParam },
      annotations: readAnnotations,
    },
    handler(async ({ network }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const mac = await masterAccountController(cfg.name);
      const ctx = await getFAsset(cfg.name, "FXRP");
      const [operatorWallets, [executor, executorFee], defaultFee, paused, proofValidity, [agentIds, agentAddresses], vaults, coreVault] =
        await Promise.all([
          client.readContract({ ...mac, functionName: "getXrplProviderWallets" }),
          client.readContract({ ...mac, functionName: "getExecutorInfo" }),
          client.readContract({ ...mac, functionName: "getDefaultInstructionFee" }),
          client.readContract({ ...mac, functionName: "isPaused" }),
          client.readContract({ ...mac, functionName: "getPaymentProofValidityDurationSeconds" }),
          client.readContract({ ...mac, functionName: "getAgentVaults" }),
          listVaults(cfg.name),
          client.readContract({ address: ctx.assetManager, abi: iAssetManagerAbi, functionName: "directMintingPaymentAddress" }),
        ]);
      const instructionFees = await Promise.all(
        Object.entries(INSTRUCTIONS).map(async ([name, d]) => {
          const fee = await client
            .readContract({ ...mac, functionName: "getInstructionFee", args: [BigInt(d.id)] })
            .catch(() => defaultFee);
          return { instruction: name, id: `0x${d.id.toString(16).padStart(2, "0")}`, feeXrp: formatUnits(fee, FXRP_DECIMALS) };
        }),
      );
      return {
        network: cfg.name,
        masterAccountController: mac.address,
        paused,
        operatorXrplWallets: operatorWallets,
        coreVaultXrplAddress: coreVault,
        executor: { address: executor, fee: `${formatEther(executorFee)} ${cfg.chain.nativeCurrency.symbol}` },
        defaultInstructionFeeXrp: formatUnits(defaultFee, FXRP_DECIMALS),
        instructionFees,
        paymentProofValiditySeconds: proofValidity,
        vaults,
        agentVaults: agentIds.map((id, i) => ({ agentVaultId: Number(id), address: agentAddresses[i] })),
        flows: {
          paymentReference:
            "Send a 32-byte instruction (sa_encode_instruction) as the memo of an XRPL Payment to an operator wallet, paying the instruction fee.",
          directMinting:
            "Send an XRPL Payment to the Core Vault whose memo is a 0xFE/0xFF custom instruction (sa_build_custom_instruction); FXRP is minted to the smart account and the calls run atomically.",
        },
      };
    }),
  );

  server.registerTool(
    "sa_get_account",
    {
      title: "Smart Accounts: get account",
      description:
        "Look up a smart account by XRPL address (or check whether a Flare address is a smart account): personal account address (deterministic, valid before deployment), deployed or not, " +
        "memo-instruction nonce (the next PackedUserOperation must use it), pinned executor, and balances (FLR, WFLR, FXRP, vault shares/assets).",
      inputSchema: {
        network: saNetworkParam,
        xrplAddress: xrplAddressParam.optional(),
        address: addressParam("Flare address to check instead of an XRPL address").optional(),
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, xrplAddress, address }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const mac = await masterAccountController(cfg.name);
      let xrplOwner = xrplAddress;
      let personalAccount: Address;
      if (address && !xrplAddress) {
        const [isSmart, owner] = await client.readContract({ ...mac, functionName: "isSmartAccount", args: [address] });
        if (!isSmart) return { network: cfg.name, address, isSmartAccount: false };
        xrplOwner = owner;
        personalAccount = address;
      } else if (xrplAddress) {
        personalAccount = await resolvePersonalAccount(cfg.name, xrplAddress);
      } else throw new Error("Provide xrplAddress or address.");

      const [code, nonce, executor, balances] = await Promise.all([
        client.getCode({ address: personalAccount }),
        client.readContract({ ...mac, functionName: "getNonce", args: [personalAccount] }),
        client.readContract({ ...mac, functionName: "getExecutor", args: [personalAccount] }),
        // getBalances is overloaded (string XRPL owner | address); pin the address overload.
        client.readContract({ address: mac.address, abi: getBalancesByAddressAbi, functionName: "getBalances", args: [personalAccount] }),
      ]);
      const native = cfg.chain.nativeCurrency.symbol;
      return {
        network: cfg.name,
        xrplOwner,
        personalAccount,
        deployed: !!code && code !== "0x",
        nonce,
        pinnedExecutor: /^0x0+$/.test(executor) ? null : executor,
        balances: {
          [native]: amount(balances.natBalance, 18, native),
          [`W${native}`]: { token: balances.wNat.token, ...amount(balances.wNat.balance, 18) },
          FXRP: { token: balances.fXrp.token, ...amount(balances.fXrp.balance, FXRP_DECIMALS) },
          vaults: balances.vaults.map((v) => ({
            vaultId: Number(v.vaultId),
            address: v.vaultAddress,
            vaultType: v.vaultType,
            shares: v.shares,
            assets: amount(v.assets, FXRP_DECIMALS, "FXRP"),
          })),
        },
      };
    }),
  );

  server.registerTool(
    "sa_encode_instruction",
    {
      title: "Smart Accounts: encode instruction",
      description:
        "Encode a 32-byte payment-reference instruction for the proof-based flow and return the XRPL Payment to send to an operator wallet (amount = instruction fee, memo = instruction). " +
        "Instructions: fxrp_transfer (amount FXRP → recipient), fxrp_redeem (lots → XRP to the XRPL owner), firelight_deposit / upshift_deposit (amount FXRP), firelight_redeem / upshift_request_redeem (shares), " +
        "firelight_claim_withdraw (period), upshift_claim (date YYYYMMDD). Legacy collateral-reservation mints are not offered: mint with sa_build_custom_instruction or fassets_prepare_minting_payment. Does not send anything.",
      inputSchema: {
        network: saNetworkParam,
        instruction: z.enum(Object.keys(INSTRUCTIONS) as [InstructionName, ...InstructionName[]]),
        walletId: walletIdParam,
        amount: decimalAmountParam("FXRP amount (fxrp_transfer, *_deposit) or vault shares (*_redeem / *_request_redeem)").optional(),
        lots: uintParam("Lots to redeem (fxrp_redeem)").optional(),
        period: uintParam("Withdrawal period (firelight_claim_withdraw)").optional(),
        date: z
          .string()
          .regex(/^\d{8}$/)
          .optional()
          .describe("Claim date YYYYMMDD (upshift_claim)"),
        recipient: addressParam("Recipient Flare address (fxrp_transfer)").optional(),
        vaultId: z.number().int().min(0).max(65535).optional().describe("Vault id from sa_get_info (Firelight/Upshift instructions)"),
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, instruction, walletId = 0, amount: amountStr, lots, period, date, recipient, vaultId }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const mac = await masterAccountController(cfg.name);
      let value: bigint;
      switch (instruction) {
        case "fxrp_redeem":
          if (lots === undefined) throw new Error("fxrp_redeem needs lots.");
          value = lots;
          break;
        case "firelight_claim_withdraw":
          if (period === undefined) throw new Error("firelight_claim_withdraw needs period.");
          value = period;
          break;
        case "upshift_claim":
          if (!date) throw new Error("upshift_claim needs date (YYYYMMDD).");
          value = BigInt(date);
          break;
        case "firelight_redeem":
        case "upshift_request_redeem": {
          if (!amountStr || vaultId === undefined) throw new Error(`${instruction} needs amount (shares) and vaultId.`);
          const vault = (await listVaults(cfg.name)).find((v) => v.vaultId === vaultId);
          if (!vault) throw new Error(`Vault ${vaultId} is not registered. See sa_get_info.`);
          value = parseUnits(amountStr, vault.decimals ?? (await vaultDecimals(cfg.name, vault.address)));
          break;
        }
        default:
          if (!amountStr) throw new Error(`${instruction} needs amount (FXRP).`);
          value = parseUnits(amountStr, FXRP_DECIMALS);
      }
      const encoded = encodeInstruction(instruction, { walletId, value, recipient, vaultId });
      const [operators, fee] = await Promise.all([
        client.readContract({ ...mac, functionName: "getXrplProviderWallets" }),
        client.readContract({ ...mac, functionName: "getInstructionFee", args: [BigInt(INSTRUCTIONS[instruction].id)] }),
      ]);
      if (!operators.length) throw new Error(`No operator XRPL wallet is registered on ${cfg.name}.`);
      return {
        network: cfg.name,
        instruction,
        paymentReference: encoded,
        decoded: decodeInstruction(encoded),
        instructionFeeXrp: formatUnits(fee, FXRP_DECIMALS),
        xrplPayment: xrplPayment(operators[0], formatUnits(fee, FXRP_DECIMALS), encoded),
        note: "Sign and send the XRPL Payment from the smart account's XRPL owner wallet. The operator proves it with FDC and calls executeInstruction on Flare.",
      };
    }),
  );

  server.registerTool(
    "sa_decode_instruction",
    {
      title: "Smart Accounts: decode instruction",
      description:
        "Decode a 32-byte payment-reference instruction or a direct-minting memo (0xFE, 0xFF, 0xE0, 0xE1, 0xE2, 0xD0, 0xD1) into its fields. Offline.",
      inputSchema: { data: hexParam("Instruction or memo bytes (XRPL MemoData with 0x prefix)") },
      annotations: { readOnlyHint: true },
    },
    handler(async ({ data }) => decodeInstruction(data)),
  );

  server.registerTool(
    "sa_build_custom_instruction",
    {
      title: "Smart Accounts: build custom instruction",
      description:
        "Build a custom instruction: arbitrary Flare contract calls executed by the XRPL user's personal account (PersonalAccount.executeUserOp), triggered by one XRPL Payment to the Core Vault that also mints FXRP to the account. " +
        "variant fe (default, recommended): 42-byte memo with keccak256(userOp); give the returned userOpData to the executor for executeDirectMintingWithData. variant ff: the userOp rides inline in the memo (max 1024 bytes), any executor can relay. " +
        "Reads the current nonce, encodes the PackedUserOperation and returns the memo, the exact XRPL payment, and the native value the executor must attach. netMintAmount can be 0 for fee-only calls with variant fe. Does not send anything.",
      inputSchema: {
        network: saNetworkParam,
        xrplAddress: xrplAddressParam,
        calls: z.array(callParam).min(1).max(20).describe("Calls to run from the personal account, in order"),
        variant: z.enum(["fe", "ff"]).optional().describe("fe = hash commitment (default), ff = inline memo"),
        netMintAmount: decimalAmountParam(
          'FXRP to mint to the personal account alongside the calls, in XRP (default "0" for fe, required > 0 for ff)',
        ).optional(),
        walletId: walletIdParam,
        executorFee: executorFeeParam,
        nonce: uintParam("Override the nonce (default: current getNonce)").optional(),
      },
      annotations: readAnnotations,
    },
    handler(
      async ({ network, xrplAddress, calls: rawCalls, variant = "fe", netMintAmount, walletId = 0, executorFee, nonce: nonceOverride }) => {
        const cfg = getNetworkConfig(network);
        const client = getPublicClient(cfg.name);
        const mac = await masterAccountController(cfg.name);
        const personalAccount = await resolvePersonalAccount(cfg.name, xrplAddress);
        const [currentNonce, pinnedExecutor, nativeBalance] = await Promise.all([
          client.readContract({ ...mac, functionName: "getNonce", args: [personalAccount] }),
          client.readContract({ ...mac, functionName: "getExecutor", args: [personalAccount] }),
          client.getBalance({ address: personalAccount }),
        ]);
        const nonce = nonceOverride ?? currentNonce;
        const calls = rawCalls.map(buildCall);
        const totalValue = calls.reduce((a, c) => a + c.value, 0n);
        const executorFeeUBA = executorFee ? parseUnits(executorFee, FXRP_DECIMALS) : 0n;
        const userOpData = encodeUserOp(personalAccount, nonce, calls);
        const memoData =
          variant === "fe"
            ? encodeCustomInstructionMemo(walletId, executorFeeUBA, userOpData)
            : encodeMemoFieldInstruction(walletId, executorFeeUBA, userOpData);
        const net = netMintAmount ?? "0";
        const payment = await coreVaultPayment(cfg.name, net);

        const warnings: string[] = [];
        if (nonce !== currentNonce)
          warnings.push(
            `nonce ${nonce} differs from the current nonce ${currentNonce}; the instruction reverts with InvalidNonce unless the nonce reaches ${nonce} first.`,
          );
        if (variant === "ff" && size(memoData) > XRPL_MEMO_MAX_BYTES)
          warnings.push(`Memo is ${size(memoData)} bytes, over the XRPL ${XRPL_MEMO_MAX_BYTES}-byte cap. Use variant fe.`);
        if (variant === "ff" && Number(net) <= 0)
          warnings.push("variant ff with netMintAmount 0: fee-only direct mints are only documented for the fe variant.");
        if (!/^0x0+$/.test(pinnedExecutor))
          warnings.push(`The account has a pinned executor ${pinnedExecutor}; only it can execute (WrongExecutor otherwise).`);
        warnings.push(
          "Do not send another custom instruction with the same nonce until this one has executed or been recovered (0xE0/0xE1).",
        );

        return {
          network: cfg.name,
          xrplOwner: xrplAddress,
          personalAccount,
          variant,
          nonce,
          calls,
          userOpData,
          userOpHash: variant === "fe" ? `0x${memoData.slice(-64)}` : undefined,
          memoData,
          memoBytes: size(memoData),
          executorMsgValue: {
            raw: totalValue,
            formatted: `${formatEther(totalValue)} ${cfg.chain.nativeCurrency.symbol}`,
            note: "Sum of call values; the executor attaches it to executeDirectMintingWithData / executeDirectMinting.",
          },
          personalAccountNativeBalance: `${formatEther(nativeBalance)} ${cfg.chain.nativeCurrency.symbol}`,
          xrplPayment: xrplPayment(payment.coreVaultAddress, payment.amountXrp, memoData),
          paymentBreakdown: payment.breakdown,
          nextSteps:
            variant === "fe"
              ? "1) Send the XRPL Payment. 2) The executor proves it (fdc_prepare_request XRPPayment → fdc_request_attestation → fdc_get_proof) and calls sa_execute_custom_instruction with the proof and userOpData."
              : "1) Send the XRPL Payment. 2) Any executor proves it with FDC and calls fassets_execute_minting (executeDirectMinting) with the proof.",
          warnings,
        };
      },
    ),
  );

  server.registerTool(
    "sa_build_recovery_instruction",
    {
      title: "Smart Accounts: build recovery memo",
      description:
        "Build a recovery memo for a stuck custom instruction. skip_memo (0xE0): mark a stuck XRPL payment so its next direct mint credits FXRP without running its user operation (only while the stuck tx id is unused). " +
        "fast_forward_nonce (0xE1): move the account nonce past an abandoned user operation (after the stuck payment is minted). Both payments must mint a positive net amount (default 1 XRP). Does not send anything.",
      inputSchema: {
        network: saNetworkParam,
        xrplAddress: xrplAddressParam,
        kind: z.enum(["skip_memo", "fast_forward_nonce"]),
        targetTxId: txIdParam.optional(),
        newNonce: uintParam("New nonce for fast_forward_nonce (default: current nonce + 1)").optional(),
        netMintAmount: decimalAmountParam('FXRP minted by the recovery payment, in XRP (default "1", must be > 0)').optional(),
        walletId: walletIdParam,
        executorFee: executorFeeParam,
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, xrplAddress, kind, targetTxId, newNonce, netMintAmount = "1", walletId = 0, executorFee }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const mac = await masterAccountController(cfg.name);
      if (!(Number(netMintAmount) > 0))
        throw new Error("Recovery payments must mint a positive net amount (fee-only direct mints revert).");
      const personalAccount = await resolvePersonalAccount(cfg.name, xrplAddress);
      const executorFeeUBA = executorFee ? parseUnits(executorFee, FXRP_DECIMALS) : 0n;
      const out: Record<string, unknown> = { network: cfg.name, xrplOwner: xrplAddress, personalAccount, kind };
      let memoData: Hex;
      if (kind === "skip_memo") {
        if (!targetTxId) throw new Error("skip_memo needs targetTxId (the stuck XRPL payment).");
        const used = await client.readContract({ ...mac, functionName: "isTransactionIdUsed", args: [targetTxId] });
        if (used)
          throw new Error(
            `XRPL transaction ${targetTxId} is already used on-chain, so there is nothing to skip. If its user operation was abandoned, use fast_forward_nonce.`,
          );
        memoData = encodeSkipMemo(walletId, executorFeeUBA, targetTxId);
        out.targetTxId = targetTxId;
        out.nextSteps =
          "1) Send the XRPL Payment. 2) The executor calls sa_execute_custom_instruction with the recovery proof and data 0x (emits IgnoreMemoSet). " +
          "3) The executor re-submits the stuck payment's proof (0xFE: with the original userOpData; 0xFF: data 0x); FXRP is minted without running the old user operation.";
      } else {
        const current = await client.readContract({ ...mac, functionName: "getNonce", args: [personalAccount] });
        const target = newNonce ?? current + 1n;
        assertValidNonceIncrease(current, target);
        if (targetTxId) {
          const used = await client.readContract({ ...mac, functionName: "isTransactionIdUsed", args: [targetTxId] });
          if (!used)
            throw new Error(`Stuck payment ${targetTxId} is not minted yet. Run skip_memo recovery first, then fast-forward the nonce.`);
        }
        memoData = encodeFastForwardNonce(walletId, executorFeeUBA, target);
        Object.assign(out, { currentNonce: current, newNonce: target });
        out.nextSteps =
          "1) Send the XRPL Payment. 2) The executor calls sa_execute_custom_instruction with its proof and data 0x (emits NonceIncreased). 3) Build the next custom instruction with the new nonce.";
      }
      const payment = await coreVaultPayment(cfg.name, netMintAmount);
      return {
        ...out,
        memoData,
        xrplPayment: xrplPayment(payment.coreVaultAddress, payment.amountXrp, memoData),
        paymentBreakdown: payment.breakdown,
      };
    }),
  );

  server.registerTool(
    "sa_execute_custom_instruction",
    {
      title: "Smart Accounts: execute custom instruction (executor)",
      description:
        "Executor side of a 0xFE custom instruction or 0xE0/0xE1 recovery: AssetManager.executeDirectMintingWithData(XRPPayment proof, data). Mints FXRP to the personal account and atomically runs the user operation " +
        "(data = userOpData from sa_build_custom_instruction; 0x for recovery memos). value must cover the sum of call values. Returns an unsigned tx unless execute=true.",
      inputSchema: {
        network: saNetworkParam,
        proof: proofParam,
        data: hexParam("userOpData (abi.encode(PackedUserOperation)) or 0x"),
        value: decimalAmountParam("Native value to attach = sum of call values (default 0)").optional(),
        execute: executeParam,
        from: fromParam,
      },
      annotations: writeAnnotations,
    },
    handler(async ({ network, proof, data, value, execute, from }) => {
      const cfg = getNetworkConfig(network);
      const ctx = await getFAsset(cfg.name, "FXRP");
      // The function plus MasterAccountController memo errors/events, so reverts like InvalidNonce decode by name.
      const abi: Abi = [
        ...executeDirectMintingWithDataAbi,
        ...iMemoInstructionsFacetAbi.filter((x) => x.type !== "function"),
        ...fassetsErrorsAbi,
      ];
      const proofArg = coerceToAbi(proof, executeDirectMintingWithDataAbi[0]!.inputs[0]!) as never;
      if (!isHex(data)) throw new Error("data must be hex.");
      return writeContract({
        network: cfg.name,
        address: ctx.assetManager,
        abi,
        functionName: "executeDirectMintingWithData",
        args: [proofArg, data],
        value: value ? parseUnits(value, 18) : 0n,
        execute,
        from,
        summary: { assetManager: ctx.assetManager, dataBytes: size(data) },
      });
    }),
  );

  server.registerTool(
    "sa_check_transaction",
    {
      title: "Smart Accounts: check XRPL transaction",
      description:
        "Whether an XRPL payment has already been consumed by the MasterAccountController (isTransactionIdUsed). Use it before recovery: unused → skip_memo; used → fast_forward_nonce if its user operation was abandoned.",
      inputSchema: { network: saNetworkParam, transactionId: txIdParam },
      annotations: readAnnotations,
    },
    handler(async ({ network, transactionId }) => {
      const cfg = getNetworkConfig(network);
      const mac = await masterAccountController(cfg.name);
      const used = await getPublicClient(cfg.name).readContract({ ...mac, functionName: "isTransactionIdUsed", args: [transactionId] });
      return { network: cfg.name, transactionId, used };
    }),
  );
}
