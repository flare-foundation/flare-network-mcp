import type { McpServer } from "@modelcontextprotocol/server";
import { BaseError, ContractFunctionRevertedError, formatEther, type Address } from "viem";
import { z } from "zod";
import { getPublicClient } from "../core/clients.js";
import { DEFAULT_NETWORK, getNetworkConfig, type NetworkName } from "../core/config.js";
import {
  describeTeeMachine,
  fetchProxy,
  FIRST_PUBLIC_EXTENSION_ID,
  fromBytes32Name,
  instructionsFromTx,
  opNameWarnings,
  teeManager,
  toBytes32Name,
} from "../protocols/fcc.js";
import { addressParam, amountOut, hexParam, networkOut, networkParam, readAnnotations, uintParam } from "./common.js";
import { defineTool } from "./define.js";

/** FCC is not on Flare mainnet yet: fall back to Coston2 when the server default is mainnet. */
const FCC_DEFAULT_NETWORK: NetworkName = DEFAULT_NETWORK === "flare" ? "coston2" : DEFAULT_NETWORK;

const fccNetworkParam = networkParam.describe(
  `Flare network with FCC deployed: coston2, coston or songbird. Not on flare mainnet yet, so it defaults to ${FCC_DEFAULT_NETWORK}.`,
);

const extensionIdParam = uintParam("Extension id (public extensions start at 65536 = 0x10000)");

/** One machine's proxy poll. A refused or unreachable URL is reported on that machine and does not hide the others. */
async function pollProxy(url: string, path: string) {
  try {
    return await fetchProxy(url, path);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const proxyResponseOut = z.object({
  url: z.string().describe("Proxy URL that was fetched"),
  httpStatus: z.number(),
  body: z.unknown().describe("JSON body, or the first 5000 characters of text"),
});

const teeMachineOut = z.object({
  teeId: z.string(),
  status: z.string().describe("NONE, TO_BE_ATTESTED, PRODUCTION, …"),
  extensionId: z.string(),
  owner: z.string(),
  proxyUrl: z.string(),
  codeHash: z.string(),
  simulatedCodeHash: z.boolean(),
  platform: z.string(),
  initialTeeId: z.string(),
  publicKey: z
    .object({ x: z.string(), y: z.string(), uncompressed: z.string() })
    .describe("secp256k1 key for ECIES-encrypting payloads to the enclave"),
  publicKeyMatchesTeeId: z.boolean(),
  availabilityCheckValidUntil: z.string().nullable(),
  lastSigningPolicyId: z.number(),
  lastStatusChange: z.string().nullable(),
});

const bytes32NameOut = z.object({ name: z.string(), bytes32: z.string() });

export function registerFccTools(server: McpServer) {
  defineTool(
    server,
    "fcc_get_info",
    {
      title: "FCC: overview",
      description:
        "Flare Confidential Compute (TEE extensions) overview from the FlareTeeManager diamond: address, number of public extensions, production mode, default instruction fee, " +
        "attestation/challenge validity, supported platforms and key types, global cosigners, and how many TEE machines are active.",
      inputSchema: z.object({ network: fccNetworkParam }),
      outputSchema: z.object({
        network: networkOut,
        flareTeeManager: z.string(),
        publicExtensions: z.string(),
        latestExtensionId: z.string().nullable(),
        nextPublicExtensionId: z.string(),
        productionMode: z.boolean(),
        defaultInstructionFee: z.string(),
        availabilityCheckValiditySeconds: z.string(),
        attestationChallengeValiditySeconds: z.string(),
        supportedPlatforms: z.array(z.string()),
        supportedKeyTypes: z.array(z.string()),
        cosigners: z.object({ addresses: z.array(z.string()), threshold: z.string() }).describe("Global cosigners"),
        activeTeeMachines: z.string(),
      }),
      annotations: readAnnotations,
    },
    async ({ network }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const client = getPublicClient(cfg.name);
      const tm = await teeManager(cfg.name);
      const [
        next,
        productionMode,
        [availabilitySeconds, challengeSeconds],
        defaultFee,
        platforms,
        keyTypes,
        [cosigners, cosignersThreshold],
        [, , activeMachines],
      ] = await Promise.all([
        client.readContract({ ...tm, functionName: "nextPublicExtensionId" }),
        client.readContract({ ...tm, functionName: "productionMode" }),
        client.readContract({ ...tm, functionName: "getSettings" }),
        client.readContract({ ...tm, functionName: "getDefaultFee" }),
        client.readContract({ ...tm, functionName: "getSystemSupportedPlatforms" }),
        client.readContract({ ...tm, functionName: "getSystemSupportedKeyTypes" }),
        client.readContract({ ...tm, functionName: "getCosigners" }),
        client.readContract({ ...tm, functionName: "getAllActiveTeeMachines", args: [0n, 0n] }),
      ]);
      return {
        network: cfg.name,
        flareTeeManager: tm.address,
        publicExtensions: next - FIRST_PUBLIC_EXTENSION_ID,
        latestExtensionId: next > FIRST_PUBLIC_EXTENSION_ID ? next - 1n : null,
        nextPublicExtensionId: next,
        productionMode,
        defaultInstructionFee: `${formatEther(defaultFee)} ${cfg.chain.nativeCurrency.symbol}`,
        availabilityCheckValiditySeconds: availabilitySeconds,
        attestationChallengeValiditySeconds: challengeSeconds,
        supportedPlatforms: platforms.map(fromBytes32Name),
        supportedKeyTypes: keyTypes.map(fromBytes32Name),
        cosigners: { addresses: cosigners, threshold: cosignersThreshold },
        activeTeeMachines: activeMachines,
      };
    },
  );

  defineTool(
    server,
    "fcc_list_extensions",
    {
      title: "FCC: list extensions",
      description:
        "List registered public TEE extensions (newest first by default) with owner, InstructionSender contract, active machine count and supported code hash count. " +
        "Filter by owner to find your own extensions.",
      inputSchema: z.object({
        network: fccNetworkParam,
        owner: addressParam("Only extensions owned by this address").optional(),
        fromId: uintParam("Start at this extension id (default: newest when descending, 65536 when ascending)").optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Extensions to scan (default 20)"),
        ascending: z.boolean().optional().describe("Scan oldest first (default false)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        scanned: z.number(),
        totalPublicExtensions: z.string(),
        extensions: z.array(
          z.object({
            extensionId: z.string(),
            owner: z.string(),
            instructionsSender: z.string().describe("The only contract that may send this extension's instructions"),
            activeTeeMachines: z.number(),
            supportedCodeHashes: z.number(),
          }),
        ),
        nextFromId: z.string().nullable().describe("Pass as fromId to continue the scan"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, owner, fromId, limit = 20, ascending = false }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const client = getPublicClient(cfg.name);
      const tm = await teeManager(cfg.name);
      const next = await client.readContract({ ...tm, functionName: "nextPublicExtensionId" });
      const ids: bigint[] = [];
      let id = fromId ?? (ascending ? FIRST_PUBLIC_EXTENSION_ID : next - 1n);
      while (ids.length < limit && id >= FIRST_PUBLIC_EXTENSION_ID && id < next) {
        ids.push(id);
        id += ascending ? 1n : -1n;
      }
      const rows = await Promise.all(
        ids.map(async (extensionId) => {
          const [extOwner, sender, [teeIds], codeHashes] = await Promise.all([
            client.readContract({ ...tm, functionName: "getExtensionOwner", args: [extensionId] }),
            client.readContract({ ...tm, functionName: "getTeeExtensionInstructionsSender", args: [extensionId] }),
            client.readContract({ ...tm, functionName: "getActiveTeeMachines", args: [extensionId] }),
            client.readContract({ ...tm, functionName: "getSupportedCodeHashes", args: [extensionId] }),
          ]);
          return {
            extensionId,
            owner: extOwner,
            instructionsSender: sender,
            activeTeeMachines: teeIds.length,
            supportedCodeHashes: codeHashes.length,
          };
        }),
      );
      const extensions = owner ? rows.filter((r) => r.owner.toLowerCase() === owner.toLowerCase()) : rows;
      const last = ids.at(-1);
      const nextFromId =
        last === undefined ? null : ascending ? (last + 1n < next ? last + 1n : null) : last > FIRST_PUBLIC_EXTENSION_ID ? last - 1n : null;
      return { network: cfg.name, scanned: ids.length, totalPublicExtensions: next - FIRST_PUBLIC_EXTENSION_ID, extensions, nextFromId };
    },
  );

  defineTool(
    server,
    "fcc_get_extension",
    {
      title: "FCC: get extension",
      description:
        "Details of one TEE extension: owner, operator, InstructionSender contract, state verifier, active TEE machines (id + proxy URL), whitelisted code hashes with version and platforms, " +
        "TEE governance signers/threshold, emergency pause state and owner allowlist flags.",
      inputSchema: z.object({ network: fccNetworkParam, extensionId: extensionIdParam }),
      outputSchema: z.object({
        network: networkOut,
        extensionId: z.string(),
        owner: z.string(),
        operator: z.string(),
        instructionsSender: z.string(),
        stateVerifier: z.string(),
        emergencyPaused: z.boolean(),
        activeTeeMachines: z.array(z.object({ teeId: z.string(), proxyUrl: z.string() })),
        supportedCodeHashes: z.array(
          z.object({ codeHash: z.string(), version: z.string(), platforms: z.array(z.string()), simulated: z.boolean() }),
        ),
        governance: z
          .object({ signers: z.array(z.string()), threshold: z.string(), safe: z.string() })
          .nullable()
          .describe("Latest TEE governance, or null when none is set"),
        governanceNote: z.string().optional(),
        allTeeMachineOwnersAllowed: z.boolean(),
        note: z.string().optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ network, extensionId }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const client = getPublicClient(cfg.name);
      const tm = await teeManager(cfg.name);
      const next = await client.readContract({ ...tm, functionName: "nextPublicExtensionId" });
      if (extensionId >= next) throw new Error(`Extension ${extensionId} does not exist yet on ${cfg.name} (next id is ${next}).`);
      const [owner, operator, sender, stateVerifier, [teeIds, urls], codeHashes, governance, paused, allMachineOwnersAllowed] =
        await Promise.all([
          client.readContract({ ...tm, functionName: "getExtensionOwner", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getExtensionOperator", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getTeeExtensionInstructionsSender", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getTeeExtensionStateVerifier", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getActiveTeeMachines", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getSupportedCodeHashes", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "getLatestTeeGovernance", args: [extensionId] }).then(
            ([signers, threshold, safe]) => ({ signers, threshold, safe }),
            (error: unknown) => {
              // InvalidGovernanceHash means no governance is set for this extension yet. Any other failure is a real error.
              const revert = error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError);
              const errorName = revert ? (revert as ContractFunctionRevertedError).data?.errorName : undefined;
              if (errorName !== "InvalidGovernanceHash") throw error;
              return { reverted: errorName };
            },
          ),
          client.readContract({ ...tm, functionName: "isExtensionEmergencyPaused", args: [extensionId] }),
          client.readContract({ ...tm, functionName: "allTeeMachineOwnersAllowed", args: [extensionId] }),
        ]);
      const codeHashInfo = await Promise.all(
        codeHashes.map(async (codeHash) => {
          const [version, platforms] = await client.readContract({ ...tm, functionName: "getCodeHashInfo", args: [extensionId, codeHash] });
          return {
            codeHash,
            version: fromBytes32Name(version),
            platforms: platforms.map(fromBytes32Name),
            simulated: codeHash.startsWith("0x194844cf"),
          };
        }),
      );
      return {
        network: cfg.name,
        extensionId,
        owner,
        operator,
        instructionsSender: sender,
        stateVerifier,
        emergencyPaused: paused,
        activeTeeMachines: teeIds.map((teeId, i) => ({ teeId, proxyUrl: urls[i] })),
        supportedCodeHashes: codeHashInfo,
        ...("reverted" in governance
          ? { governance: null, governanceNote: `No TEE governance set yet (getLatestTeeGovernance reverted with ${governance.reverted}).` }
          : { governance }),
        allTeeMachineOwnersAllowed: allMachineOwnersAllowed,
        ...(teeIds.length === 0
          ? {
              note: "No machine is in PRODUCTION for this extension, so instructions cannot be routed to it (getRandomTeeIds reverts with TooMany).",
            }
          : {}),
      };
    },
  );

  defineTool(
    server,
    "fcc_list_tee_machines",
    {
      title: "FCC: list TEE machines",
      description:
        "Active (PRODUCTION) TEE machines with their proxy URLs, for one extension or across all extensions, including status, extension id and code hash.",
      inputSchema: z.object({
        network: fccNetworkParam,
        extensionId: extensionIdParam.optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Max machines when listing all extensions (default 50)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        extensionId: z.string().nullable(),
        total: z.string(),
        machines: z.array(teeMachineOut),
      }),
      annotations: readAnnotations,
    },
    async ({ network, extensionId, limit = 50 }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const client = getPublicClient(cfg.name);
      const tm = await teeManager(cfg.name);
      let teeIds: readonly Address[];
      let total: bigint;
      if (extensionId !== undefined) {
        [teeIds] = await client.readContract({ ...tm, functionName: "getActiveTeeMachines", args: [extensionId] });
        total = BigInt(teeIds.length);
      } else {
        [teeIds, , total] = await client.readContract({ ...tm, functionName: "getAllActiveTeeMachines", args: [0n, BigInt(limit)] });
      }
      const machines = await Promise.all(teeIds.map((id) => describeTeeMachine(cfg.name, id)));
      return { network: cfg.name, extensionId: extensionId ?? null, total, machines };
    },
  );

  defineTool(
    server,
    "fcc_get_tee_machine",
    {
      title: "FCC: get TEE machine",
      description:
        "One TEE machine by teeId (its identity address): status (NONE/INITIALIZED/PRODUCTION/SUSPENDED/PAUSED/BANNED), extension, owner, proxy URL, attested code hash and platform, " +
        "public key (for ECIES-encrypting payloads to the enclave), availability-check validity. Optionally also GETs /info on the machine's registered proxy (https, public address only).",
      inputSchema: z.object({
        network: fccNetworkParam,
        teeId: addressParam("TEE machine id (identity address)"),
        fetchProxyInfo: z
          .boolean()
          .optional()
          .describe("Also GET /info on the proxy URL registered for this machine. https and a public address only (default false)"),
      }),
      outputSchema: teeMachineOut.extend({
        network: networkOut,
        proxyInfo: proxyResponseOut.optional().describe("GET /info on the machine's proxy"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, teeId, fetchProxyInfo = false }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const machine = await describeTeeMachine(cfg.name, teeId);
      if (machine.status === "NONE") throw new Error(`No TEE machine registered at ${teeId} on ${cfg.name}.`);
      return {
        network: cfg.name,
        ...machine,
        ...(fetchProxyInfo && machine.proxyUrl ? { proxyInfo: await fetchProxy(machine.proxyUrl, "/info") } : {}),
      };
    },
  );

  defineTool(
    server,
    "fcc_get_operation_fee",
    {
      title: "FCC: instruction fee",
      description:
        'Fee to send one instruction (msg.value your InstructionSender forwards to sendInstructions) for an OPType/OPCommand pair, e.g. opType="GREETING", opCommand="SAY_HELLO". ' +
        "With extensionId, also quotes the fee for routing to that many of its active machines. Flags reserved F_ OPTypes and system command names.",
      inputSchema: z.object({
        network: fccNetworkParam,
        opType: z.string().min(1).describe('OPType name as in bytes32("NAME"), or a 0x bytes32 value'),
        opCommand: z.string().min(1).describe('OPCommand name as in bytes32("NAME"), or a 0x bytes32 value'),
        extensionId: extensionIdParam.optional(),
        machineCount: z.number().int().min(1).max(20).optional().describe("Number of TEE machines to route to (default 1)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        opType: bytes32NameOut,
        opCommand: bytes32NameOut,
        operationFee: amountOut,
        warnings: z.array(z.string()),
        routedFee: amountOut
          .extend({ extensionId: z.string(), teeIds: z.array(z.string()) })
          .optional()
          .describe("Fee for routing to machineCount of the extension's machines"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, opType, opCommand, extensionId, machineCount = 1 }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      const client = getPublicClient(cfg.name);
      const tm = await teeManager(cfg.name);
      const type = toBytes32Name(opType);
      const command = toBytes32Name(opCommand);
      const native = (wei: bigint) => `${formatEther(wei)} ${cfg.chain.nativeCurrency.symbol}`;
      const operationFee = await client.readContract({ ...tm, functionName: "getOperationFee", args: [type, command] });
      const out = {
        network: cfg.name,
        opType: { name: fromBytes32Name(type), bytes32: type },
        opCommand: { name: fromBytes32Name(command), bytes32: command },
        operationFee: { raw: operationFee, formatted: native(operationFee) },
        warnings: opNameWarnings(fromBytes32Name(type), fromBytes32Name(command)),
      };
      if (extensionId === undefined) return out;
      const teeIds = await client.readContract({ ...tm, functionName: "getRandomTeeIds", args: [extensionId, BigInt(machineCount)] });
      const fee = await client.readContract({ ...tm, functionName: "calculateFeeByTeeIds", args: [type, command, teeIds] });
      return { ...out, routedFee: { extensionId, teeIds, raw: fee, formatted: native(fee) } };
    },
  );

  defineTool(
    server,
    "fcc_get_instruction",
    {
      title: "FCC: instruction status and result",
      description:
        "Track a TEE instruction. Give the hash of the transaction that called your InstructionSender: decodes the TeeInstructionsSent event (instruction id, extension, OPType/OPCommand, message, TEE machines, fee) " +
        "and polls each machine's on-chain proxy at /action/result/<instructionId>. Or give instructionId plus teeId to poll that machine's registered proxy. " +
        "Proxy fetches use only the https URL stored by FlareTeeManager and refuse private addresses. 404 means not processed yet (or never delivered).",
      inputSchema: z.object({
        network: fccNetworkParam,
        txHash: hexParam("Transaction hash of the InstructionSender call").optional(),
        instructionId: hexParam("Instruction id (bytes32)").optional(),
        teeId: addressParam("TEE machine whose registered proxy to poll (with instructionId)").optional(),
        fetchResult: z.boolean().optional().describe("Poll the machine's registered proxy for the result (default true)"),
      }),
      outputSchema: z.object({
        network: networkOut,
        txHash: z.string().optional(),
        instructions: z
          .array(
            z.object({
              instructionId: z.string(),
              extensionId: z.string(),
              rewardEpochId: z.number(),
              opType: z.string(),
              opCommand: z.string(),
              message: z.string(),
              teeMachines: z.array(z.object({ teeId: z.string(), teeProxyId: z.string(), url: z.string() })),
              cosigners: z.array(z.string()),
              cosignersThreshold: z.string(),
              fee: z.string(),
              results: z
                .array(proxyResponseOut.partial().extend({ teeId: z.string(), error: z.string().optional() }))
                .optional()
                .describe("Each machine's proxy result; 404 means not processed yet"),
            }),
          )
          .optional()
          .describe("Instructions in txHash"),
        instructionId: z.string().optional(),
        teeId: z.string().optional(),
        result: proxyResponseOut.optional().describe("Result polled for instructionId from teeId"),
      }),
      annotations: readAnnotations,
    },
    async ({ network, txHash, instructionId, teeId, fetchResult = true }) => {
      const cfg = getNetworkConfig(network ?? FCC_DEFAULT_NETWORK);
      if (txHash) {
        const instructions = await instructionsFromTx(cfg.name, txHash);
        if (!instructions.length) throw new Error(`No TeeInstructionsSent event from FlareTeeManager in ${txHash} on ${cfg.name}.`);
        const withResults = await Promise.all(
          instructions.map(async (ins) => ({
            ...ins,
            results: fetchResult
              ? await Promise.all(
                  ins.teeMachines.map(async (m) => ({
                    teeId: m.teeId,
                    ...(await pollProxy(m.url, `/action/result/${ins.instructionId}`)),
                  })),
                )
              : undefined,
          })),
        );
        return { network: cfg.name, txHash, instructions: withResults };
      }
      if (!instructionId || !teeId) throw new Error("Provide txHash, or instructionId with teeId.");
      const machine = await describeTeeMachine(cfg.name, teeId);
      if (!machine.proxyUrl) throw new Error(`TEE machine ${teeId} has no proxy URL on ${cfg.name}.`);
      return {
        network: cfg.name,
        instructionId,
        teeId,
        result: await fetchProxy(machine.proxyUrl, `/action/result/${instructionId}`),
      };
    },
  );
}
