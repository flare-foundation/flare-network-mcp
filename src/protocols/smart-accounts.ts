import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBigInt,
  hexToBytes,
  isHex,
  keccak256,
  padHex,
  size,
  sliceHex,
  toHex,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from "viem";
import { iAssetManagerAbi, iMasterAccountControllerAbi, iPersonalAccountAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import type { NetworkName } from "../core/config.js";
import { getContractAddress } from "../core/registry.js";

export async function masterAccountController(network: NetworkName) {
  const address = await getContractAddress(network, "MasterAccountController").catch(() => {
    throw new Error(`Smart Accounts are not deployed on ${network} (no MasterAccountController in the registry). Use flare or coston2.`);
  });
  return { address, abi: iMasterAccountControllerAbi } as const;
}

/** XRPL classic address (r…, base58). */
export const XRPL_ADDRESS_REGEX = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

/** XRPL memo size cap per memo. */
export const XRPL_MEMO_MAX_BYTES = 1024;

// ------------------------------------------------------------------ payment-reference instructions

/**
 * 32-byte payment-reference instructions sent to an operator XRPL wallet (proof-based flow).
 * Layout from py-flare-common smart_accounts.encoder: [id | walletId | value uint80 | params].
 */
export const INSTRUCTIONS = {
  fxrp_transfer: { id: 0x01, label: "FXRP transfer", value: "amount in drops (FXRP UBA)" },
  fxrp_redeem: { id: 0x02, label: "FXRP redeem", value: "lots" },
  firelight_deposit: { id: 0x11, label: "Firelight deposit", value: "assets in drops (FXRP UBA)" },
  firelight_redeem: { id: 0x12, label: "Firelight redeem (initiate withdrawal)", value: "shares (vault share units)" },
  firelight_claim_withdraw: { id: 0x13, label: "Firelight claim withdraw", value: "period" },
  upshift_deposit: { id: 0x21, label: "Upshift deposit", value: "assets in drops (FXRP UBA)" },
  upshift_request_redeem: { id: 0x22, label: "Upshift request redeem", value: "shares (vault share units)" },
  upshift_claim: { id: 0x23, label: "Upshift claim", value: "date YYYYMMDD" },
} as const;
export type InstructionName = keyof typeof INSTRUCTIONS;

/** Legacy collateral-reservation instructions: decoded for inspection, not offered for encoding. */
const LEGACY_INSTRUCTIONS: Record<number, string> = {
  0x00: "FXRP collateral reservation (legacy CRT)",
  0x10: "Firelight collateral reservation + deposit (legacy CRT)",
  0x20: "Upshift collateral reservation + deposit (legacy CRT)",
};

const UINT80_MAX = 2n ** 80n - 1n;

export function encodeInstruction(
  name: InstructionName,
  p: { walletId: number; value: bigint; recipient?: Address; vaultId?: number },
): Hex {
  const def = INSTRUCTIONS[name];
  if (p.value < 0n || p.value > UINT80_MAX) throw new Error("value does not fit in uint80.");
  const bytes = new Uint8Array(32);
  bytes[0] = def.id;
  bytes[1] = p.walletId;
  bytes.set(hexToBytes(toHex(p.value, { size: 10 })), 2);
  if (name === "fxrp_transfer") {
    if (!p.recipient) throw new Error("fxrp_transfer needs recipient.");
    bytes.set(hexToBytes(p.recipient), 12);
  } else if (name !== "fxrp_redeem") {
    if (p.vaultId === undefined) throw new Error(`${name} needs vaultId.`);
    bytes.set(hexToBytes(toHex(p.vaultId, { size: 2 })), 14);
  }
  return toHex(bytes);
}

// ------------------------------------------------------------------ memo instructions (direct-minting flow)

const MEMO_OPCODES = {
  0xfe: "Custom instruction (keccak256(userOp) commitment; executor delivers the userOp bytes)",
  0xff: "Memo field custom instruction (userOp inline in the memo)",
  0xe0: "Skip memo of a stuck XRPL transaction",
  0xe1: "Fast-forward memo-instruction nonce",
  0xe2: "Replace executor fee of a stuck XRPL transaction",
  0xd0: "Pin executor",
  0xd1: "Unpin executor",
} as const;

/** EIP-4337 v0.7 PackedUserOperation; only sender, nonce and callData are checked on-chain. */
const PACKED_USER_OPERATION = {
  type: "tuple",
  components: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "signature", type: "bytes" },
  ],
} as const;

export interface Call {
  target: Address;
  value: bigint;
  data: Hex;
}

const ZERO_BYTES32 = padHex("0x00", { size: 32 });

/** abi.encode(PackedUserOperation) for PersonalAccount.executeUserOp(calls). */
export function encodeUserOp(sender: Address, nonce: bigint, calls: Call[]): Hex {
  const callData = encodeFunctionData({ abi: iPersonalAccountAbi, functionName: "executeUserOp", args: [calls] });
  return encodeAbiParameters(
    [PACKED_USER_OPERATION],
    [
      {
        sender,
        nonce,
        initCode: "0x",
        callData,
        accountGasLimits: ZERO_BYTES32,
        preVerificationGas: 0n,
        gasFees: ZERO_BYTES32,
        paymasterAndData: "0x",
        signature: "0x",
      },
    ],
  );
}

/** 10-byte memo header: [opcode | walletId | executorFeeUBA uint64]. */
const memoHeader = (opcode: number, walletId: number, executorFeeUBA: bigint) =>
  concatHex([toHex(opcode, { size: 1 }), toHex(walletId, { size: 1 }), toHex(executorFeeUBA, { size: 8 })]);

export const encodeCustomInstructionMemo = (walletId: number, executorFeeUBA: bigint, userOp: Hex) =>
  concatHex([memoHeader(0xfe, walletId, executorFeeUBA), keccak256(userOp)]);

export const encodeMemoFieldInstruction = (walletId: number, executorFeeUBA: bigint, userOp: Hex) =>
  concatHex([memoHeader(0xff, walletId, executorFeeUBA), userOp]);

export const encodeSkipMemo = (walletId: number, executorFeeUBA: bigint, targetTxId: Hex) =>
  concatHex([memoHeader(0xe0, walletId, executorFeeUBA), padHex(targetTxId, { size: 32 })]);

export const encodeFastForwardNonce = (walletId: number, executorFeeUBA: bigint, newNonce: bigint) =>
  concatHex([memoHeader(0xe1, walletId, executorFeeUBA), toHex(newNonce, { size: 32 })]);

export function assertValidNonceIncrease(currentNonce: bigint, newNonce: bigint) {
  if (newNonce <= currentNonce) throw new Error(`newNonce ${newNonce} must be greater than the current nonce ${currentNonce}.`);
  if (newNonce - currentNonce > 2n ** 32n - 1n)
    throw new Error(`Nonce jump ${newNonce - currentNonce} exceeds uint32 max (InvalidNonceIncrease).`);
}

/** Decodes a 32-byte payment reference or a direct-minting memo. Only structure, no chain reads. */
export function decodeInstruction(data: Hex) {
  if (!isHex(data) || size(data) === 0) throw new Error("Expected 0x-prefixed hex.");
  const id = Number(hexToBigInt(sliceHex(data, 0, 1)));
  const len = size(data);

  if (id in MEMO_OPCODES && len >= 10) {
    const walletId = Number(hexToBigInt(sliceHex(data, 1, 2)));
    const executorFeeUBA = hexToBigInt(sliceHex(data, 2, 10));
    const body = len > 10 ? sliceHex(data, 10) : "0x";
    const base = {
      kind: "memo" as const,
      opcode: toHex(id, { size: 1 }),
      description: MEMO_OPCODES[id as keyof typeof MEMO_OPCODES],
      walletId,
      executorFeeUBA,
      length: len,
    };
    if (id === 0xfe)
      return { ...base, userOpHash: body, ...(len !== 42 ? { warning: "0xFE memos must be exactly 42 bytes (InvalidMemoData)." } : {}) };
    if (id === 0xe0) return { ...base, targetTxId: body };
    if (id === 0xe1) return { ...base, newNonce: len === 42 ? hexToBigInt(body) : body };
    if (id === 0xff)
      return {
        ...base,
        userOpData: body,
        ...(len > XRPL_MEMO_MAX_BYTES ? { warning: `Memo is ${len} bytes; XRPL caps a memo at ${XRPL_MEMO_MAX_BYTES}.` } : {}),
      };
    return { ...base, body };
  }

  if (len !== 32)
    throw new Error(
      `Payment-reference instructions are 32 bytes; got ${len}. Memo instructions start with 0xFE/0xFF/0xE0/0xE1/0xE2/0xD0/0xD1.`,
    );
  const walletId = Number(hexToBigInt(sliceHex(data, 1, 2)));
  const value = hexToBigInt(sliceHex(data, 2, 12));
  const entry = Object.entries(INSTRUCTIONS).find(([, d]) => d.id === id);
  if (!entry && !(id in LEGACY_INSTRUCTIONS)) throw new Error(`Unknown instruction id 0x${id.toString(16).padStart(2, "0")}.`);
  return {
    kind: "paymentReference" as const,
    instructionId: toHex(id, { size: 1 }),
    instruction: entry ? entry[0] : LEGACY_INSTRUCTIONS[id],
    description: entry ? entry[1].label : LEGACY_INSTRUCTIONS[id],
    walletId,
    value,
    valueUnit: entry ? entry[1].value : "lots",
    ...(id === 0x01 ? { recipient: getAddress(sliceHex(data, 12, 32)) } : {}),
    ...([0x00, 0x10, 0x20].includes(id) ? { agentVaultId: Number(hexToBigInt(sliceHex(data, 12, 14))) } : {}),
    ...(id >= 0x10 ? { vaultId: Number(hexToBigInt(sliceHex(data, 14, 16))) } : {}),
  };
}

// ------------------------------------------------------------------ chain reads

export async function resolvePersonalAccount(network: NetworkName, xrplAddress: string) {
  const mac = await masterAccountController(network);
  return getPublicClient(network).readContract({ ...mac, functionName: "getPersonalAccount", args: [xrplAddress] });
}

/** ERC-20 decimals of a vault's share token (ERC-4626 vaults are their own share token). */
export async function vaultDecimals(network: NetworkName, vault: Address) {
  return getPublicClient(network).readContract({ address: vault, abi: erc20Abi, functionName: "decimals" });
}

export async function listVaults(network: NetworkName) {
  const client = getPublicClient(network);
  const mac = await masterAccountController(network);
  const [ids, addresses, types] = await client.readContract({ ...mac, functionName: "getVaults" });
  return Promise.all(
    ids.map(async (id, i) => {
      const address = addresses[i];
      const [name, symbol, decimals] = await Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: "name" }).catch(() => null),
        client.readContract({ address, abi: erc20Abi, functionName: "symbol" }).catch(() => null),
        client.readContract({ address, abi: erc20Abi, functionName: "decimals" }).catch(() => null),
      ]);
      return { vaultId: Number(id), address, vaultType: types[i], name, symbol, decimals };
    }),
  );
}

/** AssetManager.executeDirectMintingWithData(proof, data): not in the periphery ABI yet, so derived from executeDirectMinting. */
export const executeDirectMintingWithDataAbi = (() => {
  const base = iAssetManagerAbi.find((x) => x.type === "function" && x.name === "executeDirectMinting");
  if (!base || base.type !== "function") throw new Error("AssetManager.executeDirectMinting not in ABI");
  const fn: AbiFunction = {
    type: "function",
    name: "executeDirectMintingWithData",
    stateMutability: "payable",
    inputs: [base.inputs[0] as AbiParameter, { name: "_data", type: "bytes", internalType: "bytes" }],
    outputs: [],
  };
  return [fn];
})();
