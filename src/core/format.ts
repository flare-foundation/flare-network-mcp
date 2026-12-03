import type { CallToolResult } from "@modelcontextprotocol/server";
import { BaseError, ContractFunctionRevertedError, formatUnits } from "viem";

/** JSON.stringify that renders bigints as decimal strings. */
export function toJson(value: unknown, indent = 2): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), indent);
}

/** Human-readable error text, including decoded custom revert errors (e.g. "InvalidRequestId()"). */
export function describeError(error: unknown): string {
  if (!(error instanceof BaseError)) return error instanceof Error ? error.message : String(error);
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (reverted?.data?.errorName && reverted.data.errorName !== "Error" && reverted.data.errorName !== "Panic") {
    const args = reverted.data.args?.length ? toJson(reverted.data.args).replace(/\s+/g, " ") : "";
    return `${error.shortMessage.replace(/\.$/, "")} with custom error ${reverted.data.errorName}(${args.replace(/^\[|\]$/g, "")})`;
  }
  // An error not in the ABI: viem puts its selector on a second line, which one-line callers would drop.
  const signature = (reverted as { signature?: string } | null)?.signature;
  if (signature)
    return `${error.shortMessage.split("\n")[0].replace(/ with the following signature:$/, "")} with unknown custom error ${signature}`;
  const details = error.details && error.details !== error.shortMessage ? `\n${error.details}` : "";
  return error.shortMessage + details;
}

export function fail(error: unknown): CallToolResult {
  return { content: [{ type: "text", text: `Error: ${describeError(error)}` }], isError: true };
}

/** A raw integer amount together with its human-readable form. */
export function amount(raw: bigint, decimals: number | bigint, symbol?: string) {
  const formatted = formatUnits(raw, Number(decimals));
  return { raw, formatted: symbol ? `${formatted} ${symbol}` : formatted };
}

export const bipsToPercent = (bips: bigint | number) => `${Number(bips) / 100}%`;
