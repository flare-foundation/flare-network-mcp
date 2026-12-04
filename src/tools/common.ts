import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { NETWORKS } from "../core/config.js";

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

/** Closing sentence for a transaction-builder description. */
export const unsignedTxSentence =
  "Transaction builder: returns an unsigned transaction and an eth_call simulation. This server does not sign or broadcast.";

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

export const fromParam = optionalAddressParam("Address to simulate the transaction from (your wallet address).");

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

export const readAnnotations = { readOnlyHint: true, openWorldHint: true } as const;

/** Encoders and decoders that compute locally and call no external service. */
export const pureAnnotations = { readOnlyHint: true, openWorldHint: false } as const;

/** Transaction builders return an unsigned transaction. They do not sign or broadcast. */
export const txAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

// Output schemas. They describe the JSON a tool returns: bigints are decimal strings, addresses are 0x strings.

export const networkOut = z.enum(NETWORKS).describe("Network the result is for");

/** A raw integer amount and its human-readable form, as built by amount() in format.ts. */
export const amountOut = z.object({
  raw: z.string().describe("Integer amount in base units"),
  formatted: z.string().describe("Decimal amount, with the symbol when known"),
});

/** The result of writeContract in tx.ts: an unsigned transaction and its eth_call simulation. */
export const preparedTxOut = z.object({
  network: networkOut,
  function: z.string().describe("Contract function the transaction calls"),
  args: z.array(z.unknown()).describe("Function arguments, in ABI order"),
  from: z.string().nullable().describe("Address the simulation ran as, or null"),
  summary: z.record(z.string(), z.unknown()).optional().describe("Human-readable context: amounts, fees, balances and warnings"),
  transaction: z
    .object({
      chainId: z.number(),
      to: z.string(),
      data: z.string(),
      value: z.string().describe("Native value in wei"),
      valueFormatted: z.string(),
    })
    .describe("Unsigned transaction for the user's wallet to sign"),
  simulation: z
    .discriminatedUnion("success", [
      z.object({ success: z.literal(true), result: z.unknown().optional() }),
      z.object({ success: z.literal(false), error: z.string().describe("Decoded revert reason") }),
    ])
    .describe("eth_call simulation of the transaction"),
  status: z.literal("prepared"),
  note: z.string(),
});
