import {
  encodeFunctionData,
  formatEther,
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
} from "viem";
import { getPublicClient } from "./clients.js";
import { getNetworkConfig, type NetworkName } from "./config.js";
import { describeError } from "./format.js";

export interface WriteRequest<abi extends Abi, fn extends ContractFunctionName<abi, "nonpayable" | "payable">> {
  network?: NetworkName;
  address: Address;
  abi: abi;
  functionName: fn;
  args: ContractFunctionArgs<abi, "nonpayable" | "payable", fn>;
  value?: bigint;
  /** Address to simulate from (the caller's wallet). */
  from?: Address;
  /** Extra context shown alongside the transaction (amounts, fees, warnings). */
  summary?: Record<string, unknown>;
}

/**
 * Builds an unsigned contract transaction and simulates it with eth_call.
 * This server does not sign or broadcast. The caller signs `transaction` in their own wallet.
 */
export async function writeContract<const abi extends Abi, fn extends ContractFunctionName<abi, "nonpayable" | "payable">>(
  req: WriteRequest<abi, fn>,
) {
  const cfg = getNetworkConfig(req.network);
  const client = getPublicClient(cfg.name);
  const sender = req.from;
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
  try {
    const sim = await client.simulateContract({
      address: req.address,
      abi: req.abi,
      functionName: req.functionName,
      args: req.args,
      value,
      account: sender,
    } as never);
    simulation = { success: true, result: (sim as { result: unknown }).result };
  } catch (error) {
    simulation = { success: false, error: describeError(error) };
  }

  return {
    network: cfg.name,
    function: req.functionName,
    args: req.args,
    from: sender ?? null,
    summary: req.summary,
    transaction,
    simulation,
    status: "prepared" as const,
    note: `Not broadcast. Sign and send this transaction with your wallet.${sender ? "" : " Pass `from` to simulate as your address."}`,
  };
}
