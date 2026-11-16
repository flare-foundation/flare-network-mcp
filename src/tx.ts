import {
  encodeFunctionData,
  formatEther,
  parseEventLogs,
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
} from "viem";
import { getAccount, getPublicClient, getWalletClient } from "./clients.js";
import { getNetworkConfig, type NetworkName } from "./config.js";
import { describeError } from "./format.js";
import { isReadOnly } from "./mode.js";

export interface WriteRequest<abi extends Abi, fn extends ContractFunctionName<abi, "nonpayable" | "payable">> {
  network?: NetworkName;
  address: Address;
  abi: abi;
  functionName: fn;
  args: ContractFunctionArgs<abi, "nonpayable" | "payable", fn>;
  value?: bigint;
  /** Broadcast the transaction. When false, only an unsigned transaction + simulation is returned. */
  execute?: boolean;
  /** Address to simulate from when no signer is configured (e.g. the user's wallet). */
  from?: Address;
  /** Extra context shown alongside the transaction (amounts, fees, warnings). */
  summary?: Record<string, unknown>;
}

/**
 * Prepares a contract write. By default it returns the unsigned transaction and a simulation result
 * so the user can review it; with `execute: true` and a signer configured it signs, broadcasts and
 * waits for the receipt, returning decoded events.
 */
export async function writeContract<const abi extends Abi, fn extends ContractFunctionName<abi, "nonpayable" | "payable">>(
  req: WriteRequest<abi, fn>,
) {
  if (req.execute && isReadOnly()) {
    throw new Error("This server is read-only. It returns an unsigned transaction for you to sign; it does not broadcast.");
  }

  const cfg = getNetworkConfig(req.network);
  const client = getPublicClient(cfg.name);
  const account = getAccount();
  const sender = account?.address ?? req.from;
  const value = req.value ?? 0n;

  const data = encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args } as never);
  const transaction = {
    chainId: cfg.chain.id,
    to: req.address,
    data,
    value,
    valueFormatted: `${formatEther(value)} ${cfg.chain.nativeCurrency.symbol}`,
  };

  let simulation: { success: true; result?: unknown } | { success: false; error: string };
  let request: unknown;
  try {
    const sim = await client.simulateContract({
      address: req.address,
      abi: req.abi,
      functionName: req.functionName,
      args: req.args,
      value,
      account: sender,
    } as never);
    request = (sim as { request: unknown }).request;
    simulation = { success: true, result: (sim as { result: unknown }).result };
  } catch (error) {
    simulation = { success: false, error: describeError(error) };
  }

  const base = {
    network: cfg.name,
    function: req.functionName,
    args: req.args,
    from: sender ?? null,
    summary: req.summary,
    transaction,
    simulation,
  };

  if (!req.execute) {
    return {
      ...base,
      status: "prepared",
      note:
        account && !isReadOnly()
          ? "Not broadcast. Call again with execute=true to sign and send with the configured account."
          : `Not broadcast. Sign and send this transaction with your wallet.${sender ? "" : " Pass `from` to simulate as your address."}`,
    };
  }

  if (!simulation.success) {
    throw new Error(`Simulation failed, transaction not sent: ${simulation.error}`);
  }

  const wallet = getWalletClient(cfg.name);
  const hash = await wallet.writeContract(request as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  const events = parseEventLogs({ abi: req.abi, logs: receipt.logs }).map((e) => ({
    event: e.eventName,
    address: e.address,
    args: e.args,
  }));

  return {
    ...base,
    status: receipt.status === "success" ? "confirmed" : "reverted",
    hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
    explorer: cfg.chain.blockExplorers?.default.url ? `${cfg.chain.blockExplorers.default.url}/tx/${hash}` : undefined,
    events,
  };
}
