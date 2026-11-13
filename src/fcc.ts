import { hexToString, isHex, keccak256, parseEventLogs, toHex, type Address, type Hex } from "viem";
import { iFlareTeeManagerAbi } from "./abis.js";
import { getPublicClient } from "./clients.js";
import type { NetworkName } from "./config.js";
import { getContractAddress } from "./registry.js";

/** Public extension ids start here; lower ids are reserved for Flare system extensions. */
export const FIRST_PUBLIC_EXTENSION_ID = 0x10000n;

export const TEE_STATUS = ["NONE", "INITIALIZED", "PRODUCTION", "SUSPENDED", "PAUSED", "BANNED"] as const;

/** OPType values with this prefix are reserved for Flare system operations. */
export const RESERVED_OP_TYPE_PREFIX = "F_";
/** System command names: reusing them under a custom OPType silently drops the instruction. */
export const RESERVED_OP_COMMANDS = [
  "TEE_ATTESTATION",
  "TEE_INFO",
  "TEE_BACKUP",
  "KEY_GENERATE",
  "KEY_INFO",
  "KEY_PROOF",
  "KEY_DELETE",
  "KEY_DIRECT_BACKUP",
  "KEY_DIRECT_RESTORE",
  "KEY_DATA_PROVIDER_RESTORE",
  "INITIALIZE_POLICY",
  "UPDATE_POLICY",
  "SET_MACHINE_PATH_LIST",
  "PAY",
  "REISSUE",
  "VRF",
  "PROVE",
] as const;

export async function teeManager(network: NetworkName) {
  const address = await getContractAddress(network, "FlareTeeManager").catch(() => {
    throw new Error(`FCC is not deployed on ${network} (no FlareTeeManager in the registry). Use coston2, coston or songbird.`);
  });
  return { address, abi: iFlareTeeManagerAbi } as const;
}

/** Solidity bytes32("NAME"): UTF-8, right-padded. A 0x-prefixed 32-byte value is passed through. */
export function toBytes32Name(value: string): Hex {
  if (isHex(value) && value.length === 66) return value;
  if (new TextEncoder().encode(value).length > 31)
    throw new Error(`"${value}" is longer than 31 bytes; keep OPType/OPCommand names short.`);
  return toHex(value, { size: 32 });
}

/** bytes32("NAME") back to "NAME"; non-text values are returned as hex. */
export function fromBytes32Name(value: Hex): string {
  const text = hexToString(value).replace(/\0+$/, "");
  return /^[\x20-\x7e]*$/.test(text) && text ? text : value;
}

export function opNameWarnings(opType: string, opCommand: string): string[] {
  const warnings: string[] = [];
  if (opType.startsWith(RESERVED_OP_TYPE_PREFIX))
    warnings.push(`OPType "${opType}" uses the reserved ${RESERVED_OP_TYPE_PREFIX} prefix for Flare system operations.`);
  if ((RESERVED_OP_COMMANDS as readonly string[]).includes(opCommand) && !opType.startsWith(RESERVED_OP_TYPE_PREFIX)) {
    warnings.push(
      `OPCommand "${opCommand}" is a reserved system command name. Under a custom OPType the instruction is never delivered to the extension, with no error.`,
    );
  }
  return warnings;
}

/** Ethereum-style address of an uncompressed secp256k1 public key given as { x, y }. */
export const publicKeyAddress = (key: { x: Hex; y: Hex }) => `0x${keccak256(`0x${key.x.slice(2)}${key.y.slice(2)}`).slice(-40)}` as Address;

export async function describeTeeMachine(network: NetworkName, teeId: Address) {
  const client = getPublicClient(network);
  const tm = await teeManager(network);
  const [machine, status, owner, extensionId, publicKey, [validUntil, lastSigningPolicyId], lastStatusChange] = await Promise.all([
    client.readContract({ ...tm, functionName: "getTeeMachineWithAttestationData", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getTeeMachineStatus", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getTeeMachineOwner", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getExtensionId", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getPublicKey", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getAvailabilityCheckValidity", args: [teeId] }),
    client.readContract({ ...tm, functionName: "getLastStatusChangeTs", args: [teeId] }),
  ]);
  return {
    teeId,
    status: TEE_STATUS[status] ?? `UNKNOWN(${status})`,
    extensionId,
    owner,
    proxyUrl: machine.url,
    codeHash: machine.codeHash,
    simulatedCodeHash: machine.codeHash.startsWith("0x194844cf"),
    platform: fromBytes32Name(machine.platform),
    initialTeeId: machine.initialTeeId,
    publicKey: { ...publicKey, uncompressed: `0x04${publicKey.x.slice(2)}${publicKey.y.slice(2)}` },
    publicKeyMatchesTeeId: publicKeyAddress(publicKey).toLowerCase() === teeId.toLowerCase(),
    availabilityCheckValidUntil: validUntil > 0n ? new Date(Number(validUntil) * 1000).toISOString() : null,
    lastSigningPolicyId,
    lastStatusChange: lastStatusChange > 0n ? new Date(Number(lastStatusChange) * 1000).toISOString() : null,
  };
}

/** GET a TEE proxy endpoint. Responses come from a third-party server and are returned as data. */
export async function fetchProxy(url: string, path: string) {
  const target = `${url.replace(/\/+$/, "")}${path}`;
  const res = await fetch(target, { signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body: unknown = text.slice(0, 5000);
  try {
    body = JSON.parse(text);
  } catch {
    // leave as text
  }
  return { url: target, httpStatus: res.status, body };
}

/** Decodes TeeInstructionsSent events from a transaction that called an InstructionSender contract. */
export async function instructionsFromTx(network: NetworkName, hash: Hex) {
  const client = getPublicClient(network);
  const tm = await teeManager(network);
  const receipt = await client.getTransactionReceipt({ hash });
  return parseEventLogs({ abi: iFlareTeeManagerAbi, logs: receipt.logs, eventName: "TeeInstructionsSent" })
    .filter((e) => e.address.toLowerCase() === tm.address.toLowerCase())
    .map((e) => ({
      instructionId: e.args.instructionId,
      extensionId: e.args.extensionId,
      rewardEpochId: e.args.rewardEpochId,
      opType: fromBytes32Name(e.args.opType),
      opCommand: fromBytes32Name(e.args.opCommand),
      message: e.args.message,
      teeMachines: e.args.teeMachines,
      cosigners: e.args.cosigners,
      cosignersThreshold: e.args.cosignersThreshold,
      fee: e.args.fee,
    }));
}
