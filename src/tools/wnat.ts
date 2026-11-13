import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseEther, type Address } from "viem";
import { wNatAbi } from "../abis.js";
import { getAccount, getPublicClient } from "../clients.js";
import { getNetworkConfig, type NetworkName } from "../config.js";
import { amount, handler } from "../format.js";
import { getContractAddress } from "../registry.js";
import { writeContract } from "../tx.js";
import {
  addressParam,
  decimalAmountParam,
  executeParam,
  fromParam,
  networkParam,
  optionalAddressParam,
  readAnnotations,
  writeAnnotations,
} from "./common.js";

/** WNat address plus the native and wrapped symbols (FLR/WFLR, SGB/WSGB, C2FLR/WC2FLR, …). */
export async function wNatContext(network: NetworkName | undefined) {
  const cfg = getNetworkConfig(network);
  const address = await getContractAddress(cfg.name, "WNat");
  const symbol = await getPublicClient(cfg.name).readContract({ address, abi: wNatAbi, functionName: "symbol" });
  return { cfg, address, symbol, native: cfg.chain.nativeCurrency.symbol, wnat: { address, abi: wNatAbi } as const };
}

export function registerWNatTools(server: McpServer) {
  server.registerTool(
    "wnat_get_balance",
    {
      title: "Wrapped native: balances",
      description:
        "Native (FLR/SGB/C2FLR) and wrapped (WFLR/WSGB/WC2FLR) balances of an address, plus WNat total supply. " +
        "Wrapped tokens are needed for FTSO delegation and governance vote power; use delegation_get_status for delegations.",
      inputSchema: { network: networkParam, address: addressParam("Account address") },
      annotations: readAnnotations,
    },
    handler(async ({ network, address }) => {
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
    }),
  );

  server.registerTool(
    "wnat_wrap",
    {
      title: "Wrapped native: wrap",
      description:
        "Wrap native FLR/SGB/C2FLR into WFLR/WSGB/WC2FLR 1:1 with WNat.deposit() (or depositTo(recipient)). Keep some native balance for gas. " +
        "Write operation: returns an unsigned tx unless execute=true.",
      inputSchema: {
        network: networkParam,
        amount: decimalAmountParam('Native amount to wrap, e.g. "100"'),
        recipient: optionalAddressParam("Credit the wrapped tokens to this address instead of the sender (depositTo)"),
        execute: executeParam,
        from: fromParam,
      },
      annotations: writeAnnotations,
    },
    handler(async ({ network, amount: amountStr, recipient, execute, from }) => {
      const { cfg, address, symbol, native, wnat } = await wNatContext(network);
      const value = parseEther(amountStr);
      if (value === 0n) throw new Error("Amount must be greater than 0.");
      const sender = getAccount()?.address ?? from;
      const summary: Record<string, unknown> = {
        wrap: amount(value, 18, native),
        receive: amount(value, 18, symbol),
        recipient: recipient ?? sender ?? "sender",
      };
      if (sender) {
        const balance = await getPublicClient(cfg.name).getBalance({ address: sender });
        summary.nativeBalance = amount(balance, 18, native);
        if (balance <= value) summary.warning = `Wrapping leaves no ${native} for gas.`;
      }
      const common = { network: cfg.name, address, abi: wnat.abi, value, execute, from, summary } as const;
      return recipient
        ? writeContract({ ...common, functionName: "depositTo", args: [recipient] })
        : writeContract({ ...common, functionName: "deposit", args: [] });
    }),
  );

  server.registerTool(
    "wnat_unwrap",
    {
      title: "Wrapped native: unwrap",
      description:
        "Unwrap WFLR/WSGB/WC2FLR back to native 1:1 with WNat.withdraw(amount). Unwrapping lowers vote power, and so FTSO delegation rewards, from the next vote power block. " +
        "Write operation: returns an unsigned tx unless execute=true.",
      inputSchema: {
        network: networkParam,
        amount: decimalAmountParam('Wrapped amount to unwrap, e.g. "100". Omit to unwrap the whole balance of the sender.').optional(),
        execute: executeParam,
        from: fromParam,
      },
      annotations: writeAnnotations,
    },
    handler(async ({ network, amount: amountStr, execute, from }) => {
      const { cfg, address, symbol, native, wnat } = await wNatContext(network);
      const sender: Address | undefined = getAccount()?.address ?? from;
      const balance = sender
        ? await getPublicClient(cfg.name).readContract({ ...wnat, functionName: "balanceOf", args: [sender] })
        : undefined;
      let value: bigint;
      if (amountStr) value = parseEther(amountStr);
      else if (balance !== undefined) value = balance;
      else throw new Error("Pass amount, or pass from (or configure a signer) to unwrap the whole balance.");
      if (value === 0n) throw new Error("Nothing to unwrap.");
      return writeContract({
        network: cfg.name,
        address,
        abi: wnat.abi,
        functionName: "withdraw",
        args: [value],
        execute,
        from,
        summary: {
          unwrap: amount(value, 18, symbol),
          receive: amount(value, 18, native),
          ...(balance !== undefined ? { wrappedBalance: amount(balance, 18, symbol) } : {}),
          ...(balance !== undefined && balance < value ? { warning: `Balance is lower than the amount to unwrap.` } : {}),
        },
      });
    }),
  );
}
