import type { McpServer } from "@modelcontextprotocol/server";
import { parseEther } from "viem";
import { wNatAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig, type NetworkName } from "../core/config.js";
import { amount } from "../core/format.js";
import { getContractAddress } from "../core/registry.js";
import { writeContract } from "../core/tx.js";
import {
  addressParam,
  amountOut,
  decimalAmountParam,
  fromParam,
  networkOut,
  networkParam,
  optionalAddressParam,
  preparedTxOut,
  readAnnotations,
  txAnnotations,
  unsignedTxSentence,
} from "./common.js";
import { defineTool } from "./define.js";
import { z } from "zod";

/** WNat address plus the native and wrapped symbols (FLR/WFLR, SGB/WSGB, C2FLR/WC2FLR, …). */
export async function wNatContext(network: NetworkName | undefined) {
  const cfg = getNetworkConfig(network);
  const address = await getContractAddress(cfg.name, "WNat");
  const symbol = await getPublicClient(cfg.name).readContract({ address, abi: wNatAbi, functionName: "symbol" });
  return { cfg, address, symbol, native: cfg.chain.nativeCurrency.symbol, wnat: { address, abi: wNatAbi } as const };
}

export function registerWNatTools(server: McpServer) {
  defineTool(
    server,
    "wnat_get_balance",
    {
      title: "Wrapped native: balances",
      description:
        "Native (FLR/SGB/C2FLR) and wrapped (WFLR/WSGB/WC2FLR) balances of an address, plus WNat total supply. " +
        "Wrapped tokens are needed for FTSO delegation and governance vote power; use delegation_get_status for delegations.",
      inputSchema: z.object({ network: networkParam, address: addressParam("Account address") }),
      outputSchema: z.object({
        network: networkOut,
        address: z.string(),
        wNat: z.string().describe("WNat contract address"),
        native: amountOut,
        wrapped: amountOut,
        total: amountOut.describe("Native plus wrapped"),
        wNatTotalSupply: amountOut,
      }),
      annotations: readAnnotations,
    },
    async ({ network, address }) => {
      const { cfg, address: wnat, symbol, native, wnat: c } = await wNatContext(network);
      const client = getPublicClient(cfg.name);
      const [nativeBalance, wrapped, totalSupply] = await Promise.all([
        client.getBalance({ address }),
        client.readContract({ ...c, functionName: "balanceOf", args: [address] }),
        client.readContract({ ...c, functionName: "totalSupply" }),
      ]);
      return {
        network: cfg.name,
        address,
        wNat: wnat,
        native: amount(nativeBalance, 18, native),
        wrapped: amount(wrapped, 18, symbol),
        total: amount(nativeBalance + wrapped, 18, native),
        wNatTotalSupply: amount(totalSupply, 18, symbol),
      };
    },
  );

  defineTool(
    server,
    "wnat_build_wrap",
    {
      title: "Build wrap transaction",
      description:
        "Wrap native FLR/SGB/C2FLR into WFLR/WSGB/WC2FLR 1:1 with WNat.deposit() (or depositTo(recipient)). Keep some native balance for gas. " +
        unsignedTxSentence,
      inputSchema: z.object({
        network: networkParam,
        amount: decimalAmountParam('Native amount to wrap, e.g. "100"'),
        recipient: optionalAddressParam("Credit the wrapped tokens to this address instead of the sender (depositTo)"),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, amount: amountStr, recipient, from }) => {
      const { cfg, address, symbol, native, wnat } = await wNatContext(network);
      const value = parseEther(amountStr);
      if (value === 0n) throw new Error("Amount must be greater than 0.");
      const summary: Record<string, unknown> = {
        wrap: amount(value, 18, native),
        receive: amount(value, 18, symbol),
        recipient: recipient ?? from ?? "sender",
      };
      if (from) {
        const balance = await getPublicClient(cfg.name).getBalance({ address: from });
        summary.nativeBalance = amount(balance, 18, native);
        if (balance <= value) summary.warning = `Wrapping leaves no ${native} for gas.`;
      }
      const common = { network: cfg.name, address, abi: wnat.abi, value, from, summary } as const;
      return recipient
        ? writeContract({ ...common, functionName: "depositTo", args: [recipient] })
        : writeContract({ ...common, functionName: "deposit", args: [] });
    },
  );

  defineTool(
    server,
    "wnat_build_unwrap",
    {
      title: "Build unwrap transaction",
      description:
        "Unwrap WFLR/WSGB/WC2FLR back to native 1:1 with WNat.withdraw(amount). Unwrapping lowers vote power, and so FTSO delegation rewards, from the next vote power block. " +
        unsignedTxSentence,
      inputSchema: z.object({
        network: networkParam,
        amount: decimalAmountParam('Wrapped amount to unwrap, e.g. "100". Omit to unwrap the whole balance of the sender.').optional(),
        from: fromParam,
      }),
      outputSchema: preparedTxOut,
      annotations: txAnnotations,
    },
    async ({ network, amount: amountStr, from }) => {
      const { cfg, address, symbol, native, wnat } = await wNatContext(network);
      const balance = from
        ? await getPublicClient(cfg.name).readContract({ ...wnat, functionName: "balanceOf", args: [from] })
        : undefined;
      let value: bigint;
      if (amountStr) value = parseEther(amountStr);
      else if (balance !== undefined) value = balance;
      else throw new Error("Pass amount, or pass from to unwrap the whole balance.");
      if (value === 0n) throw new Error("Nothing to unwrap.");
      return writeContract({
        network: cfg.name,
        address,
        abi: wnat.abi,
        functionName: "withdraw",
        args: [value],
        from,
        summary: {
          unwrap: amount(value, 18, symbol),
          receive: amount(value, 18, native),
          ...(balance !== undefined ? { wrappedBalance: amount(balance, 18, symbol) } : {}),
          ...(balance !== undefined && balance < value ? { warning: `Balance is lower than the amount to unwrap.` } : {}),
        },
      });
    },
  );
}
