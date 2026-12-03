import type { McpServer } from "@modelcontextprotocol/server";
import { encodeAbiParameters, keccak256, numberToHex } from "viem";
import { z } from "zod";
import { iFlareSystemsManagerAbi, randomNumberV2InterfaceAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { getNetworkConfig } from "../core/config.js";
import { getContractAddress } from "../core/registry.js";
import { networkOut, networkParam, readAnnotations, uintParam } from "./common.js";
import { defineTool } from "./define.js";

/** Derives the i-th value in [min, max] from a 256-bit seed: keccak256(abi.encode(seed, i)) mod range + min. */
function derive(seed: bigint, index: number, min: bigint, max: bigint) {
  const hash = BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [seed, BigInt(index)])));
  return min + (hash % (max - min + 1n));
}

export function registerRngTools(server: McpServer) {
  defineTool(
    server,
    "rng_get_random_number",
    {
      title: "RNG: secure random number",
      description:
        "Read Flare's secure random number (RandomNumberV2 / Relay): a 256-bit value produced every voting round (~90s) by the FTSO commit-reveal protocol. " +
        "Returns the number, isSecure (false if any provider omitted its reveal, so do not use it for value-bearing outcomes) and its timestamp; " +
        "pass votingRoundId for a historical round. Optionally derives `count` integers in [min, max] as keccak256(abi.encode(random, i)) mod range + min, which anyone can recompute. " +
        "Contracts needing randomness should call getRandomNumber() themselves rather than trusting an off-chain value.",
      inputSchema: z.object({
        network: networkParam,
        votingRoundId: uintParam("Voting round to read (default: latest)").optional(),
        min: z
          .union([z.string(), z.number()])
          .transform((v) => BigInt(v))
          .optional()
          .describe("Lower bound of derived integers (inclusive, default 1 when max is set)"),
        max: z
          .union([z.string(), z.number()])
          .transform((v) => BigInt(v))
          .optional()
          .describe("Upper bound of derived integers (inclusive), e.g. 6 for a die roll"),
        count: z.number().int().min(1).max(100).optional().describe("How many derived integers (default 1; needs max)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        randomNumberV2: z.string().describe("RandomNumberV2 contract address"),
        votingRoundId: z.string(),
        randomNumber: z.string().describe("256-bit random number, decimal"),
        randomNumberHex: z.string(),
        isSecure: z.boolean().describe("False if any provider omitted its reveal; do not use for value-bearing outcomes"),
        timestamp: z.string().describe("Unix seconds"),
        time: z.string().describe("ISO 8601"),
        ageSeconds: z.number(),
        derived: z
          .object({ min: z.string(), max: z.string(), values: z.array(z.string()), method: z.string() })
          .optional()
          .describe("Integers derived from the random number, when max was passed"),
        warning: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, votingRoundId, min, max, count }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const [rng, fsm] = await Promise.all([
        getContractAddress(cfg.name, "RandomNumberV2"),
        getContractAddress(cfg.name, "FlareSystemsManager"),
      ]);
      const [[random, isSecure, timestamp], firstRoundStart, roundDuration] = await Promise.all([
        votingRoundId === undefined
          ? client.readContract({ address: rng, abi: randomNumberV2InterfaceAbi, functionName: "getRandomNumber" })
          : client.readContract({
              address: rng,
              abi: randomNumberV2InterfaceAbi,
              functionName: "getRandomNumberHistorical",
              args: [votingRoundId],
            }),
        client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "firstVotingRoundStartTs" }),
        client.readContract({ address: fsm, abi: iFlareSystemsManagerAbi, functionName: "votingEpochDurationSeconds" }),
      ]);
      if (timestamp === 0n) throw new Error(`No random number for voting round ${votingRoundId} on ${cfg.name}.`);

      let derived: { min: bigint; max: bigint; values: bigint[] } | undefined;
      if (max !== undefined || min !== undefined || count !== undefined) {
        if (max === undefined) throw new Error("Pass max (and optionally min) to derive integers.");
        const lo = min ?? 1n;
        if (max < lo) throw new Error("max must be greater than or equal to min.");
        derived = { min: lo, max, values: Array.from({ length: count ?? 1 }, (_, i) => derive(random, i, lo, max)) };
      }
      return {
        network: cfg.name,
        randomNumberV2: rng,
        votingRoundId: votingRoundId ?? (timestamp - firstRoundStart) / roundDuration,
        randomNumber: random,
        randomNumberHex: numberToHex(random, { size: 32 }),
        isSecure,
        timestamp,
        time: new Date(Number(timestamp) * 1000).toISOString(),
        ageSeconds: Math.max(0, Math.round(Date.now() / 1000) - Number(timestamp)),
        ...(derived
          ? { derived: { ...derived, method: "keccak256(abi.encode(randomNumber, index)) % (max - min + 1) + min, index = 0.." } }
          : {}),
        ...(isSecure ? {} : { warning: "Not secure for this round: do not use it for anything with value at stake." }),
      };
    },
  );
}
