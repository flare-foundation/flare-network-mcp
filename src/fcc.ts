import { resolve4, resolve6 } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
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

const MAX_PROXY_BODY = 256 * 1024;

/**
 * Non-global addresses. `::ffff:0:0/96` is not listed here: Node treats an IPv4 check as mapped,
 * so that prefix would block every public IPv4 address. Mapped addresses are unwrapped and checked as IPv4.
 */
const blockedAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedAddresses.addSubnet(address, prefix, "ipv6");
}

const ipv4Mapped = new BlockList();
ipv4Mapped.addSubnet("::ffff:0:0", 96, "ipv6");

const blockedHost = /^(localhost|metadata\.goog)$|\.(localhost|local|localdomain|internal|cluster\.local|home\.arpa|onion)$/i;

function refuseProxy(host: string, resolved = false): never {
  const name = JSON.stringify(host);
  throw new Error(
    resolved
      ? `Refusing TEE proxy host ${name}: it resolves to a non-public address.`
      : `Refusing TEE proxy host ${name}: it is not a public https address.`,
  );
}

/** Last 4 bytes of an IPv4-mapped IPv6 address, or null when it is not mapped. */
function ipv4FromMapped(address: string): string | null {
  if (isIP(address) !== 6 || !ipv4Mapped.check(address, "ipv6")) return null;
  const bytes = ipv6Bytes(address);
  if (!bytes) refuseProxy(address);
  return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
}

function ipv6Bytes(address: string): Buffer | null {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      if (part.includes(".")) {
        if (i !== parts.length - 1) return null;
        const nums = part.split(".").map(Number);
        if (nums.length !== 4 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push(((nums[0] ?? 0) << 8) | (nums[1] ?? 0), ((nums[2] ?? 0) << 8) | (nums[3] ?? 0));
      } else if (!/^[0-9a-f]{1,4}$/.test(part)) {
        return null;
      } else {
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };
  const head = parseSide(halves[0] ?? "");
  const tail = parseSide(halves[1] ?? "");
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = halves.length === 1 ? head : [...head, ...Array<number>(missing).fill(0), ...tail];
  if (groups.length !== 8 || groups.some((group) => group < 0 || group > 0xffff)) return null;
  const bytes = Buffer.alloc(16);
  groups.forEach((group, i) => bytes.writeUInt16BE(group, i * 2));
  return bytes;
}

function publicAddress(address: string, host: string): { address: string; family: 4 | 6 } {
  const mapped = ipv4FromMapped(address);
  const ip = mapped ?? address;
  const version = isIP(ip);
  if (version !== 4 && version !== 6) refuseProxy(host);
  const family = version === 4 ? "ipv4" : "ipv6";
  if (blockedAddresses.check(ip, family)) refuseProxy(host, host !== ip && host !== address);
  return { address: ip, family: version };
}

function proxyHost(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zone = host.indexOf("%");
  if (zone !== -1) host = host.slice(0, zone);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || (!isIP(host) && (!host.includes(".") || blockedHost.test(host) || host.split(".").some((label) => label === "")))) {
    refuseProxy(host || hostname);
  }
  return host;
}

function proxyTarget(base: string, path: string): URL {
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(path) || path.includes("//") || path.split("/").includes("..")) {
    throw new Error("TEE proxy path is not allowed.");
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error("TEE proxy URL is not valid.");
  }
  if (url.protocol !== "https:") throw new Error("TEE proxy URL must use https.");
  if (url.username || url.password) throw new Error("TEE proxy URL must not include credentials.");
  if (url.search || url.hash) throw new Error("TEE proxy URL must not include a query or fragment.");
  const prefix = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  if (prefix.includes("//") || prefix.includes("\\") || prefix.split("/").includes("..")) {
    throw new Error("TEE proxy URL path is not allowed.");
  }
  url.pathname = `${prefix}${path}`;
  url.search = "";
  url.hash = "";
  return url;
}

function isDnsMiss(error: unknown): boolean {
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
  return code === "ENOTFOUND" || code === "ENODATA" || code === "ESERVFAIL" || code === "EREFUSED" || code === "ENOTIMP";
}

/** `dns.resolve` does not apply search domains, so a single-label name cannot expand to an internal zone. */
async function resolveProxy(host: string): Promise<{ address: string; family: 4 | 6 }[]> {
  if (isIP(host)) return [publicAddress(host, host)];
  const records = await Promise.race([
    Promise.all([
      resolve4(host).catch((error: unknown) => (isDnsMiss(error) ? [] : Promise.reject(error))),
      resolve6(host).catch((error: unknown) => (isDnsMiss(error) ? [] : Promise.reject(error))),
    ]),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`TEE proxy host ${host} did not resolve in time.`)), 5_000)),
  ]);
  const addresses = [...records[0], ...records[1]];
  if (!addresses.length) throw new Error(`TEE proxy host ${host} did not resolve.`);
  return addresses.map((address) => publicAddress(address, host));
}

function proxyGet(target: URL, dest: { address: string; family: 4 | 6 }): Promise<{ status: number; text: string }> {
  const name = target.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    const req = https.request(
      {
        host: dest.address,
        family: dest.family,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        servername: isIP(name) ? undefined : name,
        headers: { host: target.host, accept: "application/json" },
        agent: false,
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > MAX_PROXY_BODY) {
            fail(new Error("TEE proxy response is too large."));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (error) => fail(error));
      },
    );
    req.on("timeout", () => fail(new Error("TEE proxy request timed out.")));
    req.on("error", (error) => fail(error));
    req.end();
  });
}

/**
 * GET a path on a TEE proxy registered by FlareTeeManager.
 * The URL has to be https, and every resolved address has to be public. The connection uses that
 * address (no second lookup) and does not follow redirects, so a registered proxy cannot point this
 * process at a private, link-local, or metadata address.
 */
export async function fetchProxy(url: string, path: string) {
  const target = proxyTarget(url, path);
  const host = proxyHost(target.hostname);
  const addresses = await resolveProxy(host);
  let last: unknown;
  let response: { status: number; text: string } | undefined;
  for (const dest of addresses.slice(0, 4)) {
    try {
      response = await proxyGet(target, dest);
      break;
    } catch (error) {
      last = error;
    }
  }
  if (!response) throw last instanceof Error ? last : new Error("TEE proxy request failed.");
  let body: unknown = response.text.length > 5000 ? response.text.slice(0, 5000) : response.text;
  try {
    body = JSON.parse(response.text);
  } catch {
    // leave as text
  }
  return { url: target.href, httpStatus: response.status, body };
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
