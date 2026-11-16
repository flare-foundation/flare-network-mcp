import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { NETWORKS } from "../config.js";
import { isReadOnly } from "../mode.js";

export const networkParam = z
  .enum(NETWORKS)
  .optional()
  .describe(
    "Flare network: flare (mainnet), coston2 (Flare testnet), songbird, coston (Songbird testnet). Defaults to NETWORK or flare (mainnet).",
  );

export const fassetParam = z
  .string()
  .optional()
  .describe('FAsset symbol, e.g. "FXRP" (default). Use fassets_list to see what is deployed.');

/** Present on stdio transaction builders. Omitted entirely when the server is read-only. */
export function executeInput(): { execute: z.ZodOptional<z.ZodBoolean> } | Record<string, never> {
  if (isReadOnly()) return {};
  return {
    execute: z
      .boolean()
      .optional()
      .describe(
        "If true, sign and broadcast with the configured signer. If false or omitted, return an unsigned transaction with a simulation for review.",
      ),
  };
}

/** Closing sentence for a transaction-builder description. Depends on the mode set in createServer. */
export function unsignedTxSentence(): string {
  return isReadOnly()
    ? "Transaction builder: returns an unsigned transaction and an eth_call simulation. This server does not sign or broadcast."
    : "Transaction builder: returns an unsigned transaction and an eth_call simulation unless execute=true.";
}

export const addressParam = (description: string) =>
  z
    .string()
    .refine(isAddress, "Invalid EVM address")
    .transform((a) => getAddress(a) as Address)
    .describe(description);

export const optionalAddressParam = (description: string) =>
  z
    .string()
    .refine(isAddress, "Invalid EVM address")
    .transform((a) => getAddress(a) as Address)
    .optional()
    .describe(description);

export const uintParam = (description: string) =>
  z
    .union([z.string(), z.number()])
    .transform((v, ctx) => {
      try {
        const n = BigInt(v);
        if (n < 0n) throw new Error();
        return n;
      } catch {
        ctx.addIssue({ code: "custom", message: "Expected a non-negative integer" });
        return z.NEVER;
      }
    })
    .describe(description);

export const fromParam = optionalAddressParam(
  "Address to simulate the transaction from when no signer is configured (your wallet address).",
);

export const decimalAmountParam = (description: string) =>
  z
    .string()
    .regex(/^\d+(\.\d+)?$/, "Expected a decimal amount such as 10 or 12.5")
    .describe(description);

export const hexParam = (description: string) =>
  z
    .string()
    .refine((v) => isHex(v), "Expected 0x-prefixed hex")
    .transform((v) => v as Hex)
    .describe(description);

/** A FDC proof as returned by fdc_get_proof: { merkleProof: bytes32[], data: <response struct> }. */
export const proofParam = z
  .object({
    merkleProof: z.array(z.string()),
    data: z.record(z.string(), z.unknown()),
  })
  .describe("FDC proof object exactly as returned by the fdc_get_proof tool ({ merkleProof, data }).");

export const writeAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
export const readAnnotations = { readOnlyHint: true, openWorldHint: true } as const;

/** Transaction builders. Read-only servers (HTTP, Nook) cannot broadcast, so the hint is read-only there. */
export function txAnnotations() {
  return isReadOnly()
    ? ({ readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const)
    : writeAnnotations;
}
