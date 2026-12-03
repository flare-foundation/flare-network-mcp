import { setTimeout as sleep } from "node:timers/promises";
import { decodeAbiParameters, toHex, type AbiParameter, type Hex } from "viem";
import { iFdcVerificationAbi, iRelayAbi } from "../core/abis.js";
import { getPublicClient } from "../core/clients.js";
import { DA_LAYER_API_KEY, getNetworkConfig, VERIFIER_API_KEY, type NetworkName } from "../core/config.js";
import { getContractAddress } from "../core/registry.js";

export const ATTESTATION_TYPES = [
  "XRPPayment",
  "XRPPaymentNonexistence",
  "Payment",
  "ReferencedPaymentNonexistence",
  "BalanceDecreasingTransaction",
  "ConfirmedBlockHeightExists",
  "AddressValidity",
  "EVMTransaction",
  "Web2Json",
] as const;
export type AttestationType = (typeof ATTESTATION_TYPES)[number];

/** Verifier sources: UTXO/XRPL chains, EVM chains (EVMTransaction) and web2 (Web2Json). */
export const SOURCE_CHAINS = ["xrp", "btc", "doge", "eth", "flr", "sgb", "web2"] as const;
export type SourceChain = (typeof SOURCE_CHAINS)[number];

/** The source an attestation type uses when none is given: web2 for Web2Json, this network's own chain for EVMTransaction, else XRPL. */
export function defaultSourceChain(network: NetworkName, attestationType: AttestationType): SourceChain {
  if (attestationType === "Web2Json") return "web2";
  if (attestationType === "EVMTransaction") return network === "songbird" || network === "coston" ? "sgb" : "flr";
  return "xrp";
}

/** UTF-8 string right-padded to 32 bytes, as FDC encodes attestation types and source ids. */
const toBytes32 = (s: string) => toHex(s, { size: 32 });

function sourceInfo(network: NetworkName, chain: SourceChain) {
  const cfg = getNetworkConfig(network);
  if (chain === "web2") return { sourceId: "PublicWeb2", verifierBase: `${cfg.verifierUrl}/verifier/web2` };
  const ids = { xrp: "XRP", btc: "BTC", doge: "DOGE", eth: "ETH", flr: "FLR", sgb: "SGB" } as const;
  const id = cfg.testnet ? `test${ids[chain]}` : ids[chain];
  const path = chain === "btc" && cfg.testnet ? "btc_testnet4" : chain;
  return { sourceId: id, verifierBase: `${cfg.verifierUrl}/verifier/${path}` };
}

/** Calls the FDC verifier's prepareRequest endpoint and returns the ABI-encoded request. */
export async function prepareRequest(
  network: NetworkName,
  chain: SourceChain,
  attestationType: AttestationType,
  requestBody: Record<string, unknown>,
) {
  const { sourceId, verifierBase } = sourceInfo(network, chain);
  const url = `${verifierBase}/${attestationType}/prepareRequest`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": VERIFIER_API_KEY },
    body: JSON.stringify({
      attestationType: toBytes32(attestationType),
      sourceId: toBytes32(sourceId),
      requestBody,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Verifier ${url} returned ${res.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text) as { status: string; abiEncodedRequest?: Hex };
  if (json.status !== "VALID" || !json.abiEncodedRequest) {
    throw new Error(
      `Verifier rejected the request (status ${json.status}). Check the transaction id/parameters and that the transaction is confirmed.`,
    );
  }
  return { url, sourceId, status: json.status, abiEncodedRequest: json.abiEncodedRequest };
}

/** Voting round in which a request submitted at `timestamp` is processed. */
async function roundIdForTimestamp(network: NetworkName, timestamp: bigint) {
  const relay = await getContractAddress(network, "Relay");
  return getPublicClient(network).readContract({ address: relay, abi: iRelayAbi, functionName: "getVotingRoundId", args: [timestamp] });
}

export async function roundIdForTx(network: NetworkName, hash: Hex) {
  const client = getPublicClient(network);
  const receipt = await client.getTransactionReceipt({ hash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  return roundIdForTimestamp(network, block.timestamp);
}

async function isRoundFinalized(network: NetworkName, roundId: bigint) {
  const client = getPublicClient(network);
  const verification = await getContractAddress(network, "FdcVerification");
  const [protocolId, relay] = await Promise.all([
    client.readContract({ address: verification, abi: iFdcVerificationAbi, functionName: "fdcProtocolId" }),
    getContractAddress(network, "Relay"),
  ]);
  return client.readContract({ address: relay, abi: iRelayAbi, functionName: "isFinalized", args: [BigInt(protocolId), roundId] });
}

/** The `Proof` tuple ABI parameter for an attestation type, taken from FdcVerification.verify<Type>(). */
export function proofAbiParam(attestationType: AttestationType): AbiParameter & { components: readonly AbiParameter[] } {
  const fn = iFdcVerificationAbi.find((x) => x.type === "function" && x.name === `verify${attestationType}`);
  if (!fn || fn.type !== "function") throw new Error(`No FdcVerification.verify${attestationType} in ABI`);
  return fn.inputs[0] as AbiParameter & { components: readonly AbiParameter[] };
}

interface AttestationTypeInfo {
  summary: string;
  sources: readonly SourceChain[];
  /** The tool that builds the request for this type. */
  prepareWith: string;
  exampleRequestBody: Record<string, unknown>;
  usedFor?: string;
}

const UTXO_AND_XRPL = ["xrp", "btc", "doge"] as const;

const ATTESTATION_TYPE_INFO: Record<AttestationType, AttestationTypeInfo> = {
  XRPPayment: {
    summary:
      "A confirmed XRP Ledger payment, with its amount, memo, destination tag and an optional proof owner restricting who may use the proof.",
    sources: ["xrp"],
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: { transactionId: "0x<64 hex XRPL tx hash>", proofOwner: "0x0000000000000000000000000000000000000000" },
    usedFor: "FAssets minting via the Core Vault (fassets_build_execute_minting).",
  },
  XRPPaymentNonexistence: {
    summary: "No XRPL payment matching a destination, amount, memo or destination tag happened within a ledger range.",
    sources: ["xrp"],
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: {
      minimalBlockNumber: "<first ledger index>",
      deadlineBlockNumber: "<last ledger index>",
      deadlineTimestamp: "<unix seconds>",
      destinationAddressHash: "0x<keccak256 of the XRPL address>",
      amount: "<drops>",
      checkFirstMemoData: true,
      firstMemoDataHash: "0x<keccak256 of the memo data>",
      checkDestinationTag: false,
      destinationTag: "0",
      proofOwner: "0x0000000000000000000000000000000000000000",
    },
    usedFor: "FAssets redemption defaults when an agent did not pay (fassets_build_redemption_payment_default).",
  },
  Payment: {
    summary:
      "A confirmed payment on a UTXO chain or the XRPL, with sender, receiver, spent/received amounts and the standard payment reference.",
    sources: UTXO_AND_XRPL,
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: { transactionId: "0x<tx hash>", inUtxo: "0", utxo: "0" },
    usedFor: "Legacy FAssets minting through an agent (fassets_build_legacy_execute_minting).",
  },
  ReferencedPaymentNonexistence: {
    summary: "No payment carrying a given standard payment reference to a destination happened before a deadline.",
    sources: UTXO_AND_XRPL,
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: {
      minimalBlockNumber: "<first block>",
      deadlineBlockNumber: "<last block>",
      deadlineTimestamp: "<unix seconds>",
      destinationAddressHash: "0x…",
      amount: "<base units>",
      standardPaymentReference: "0x…",
      checkSourceAddresses: false,
      sourceAddressesRoot: "0x0000000000000000000000000000000000000000000000000000000000000000",
    },
    usedFor: "FAssets redemption defaults for non-XRPL assets.",
  },
  BalanceDecreasingTransaction: {
    summary:
      "A transaction that lowered the balance of an address (e.g. an agent's underlying address), with the spent amount and payment reference.",
    sources: UTXO_AND_XRPL,
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: { transactionId: "0x<tx hash>", sourceAddressIndicator: "0x<keccak of the source address or UTXO index>" },
    usedFor: "Reporting illegal payments by FAssets agents.",
  },
  ConfirmedBlockHeightExists: {
    summary: "A block exists at a height with enough confirmations, and the lowest timestamp/height within a query window.",
    sources: UTXO_AND_XRPL,
    prepareWith: "fdc_prepare_request",
    exampleRequestBody: { blockNumber: "<height>", queryWindow: "<seconds>" },
    usedFor: "Proving how far an underlying chain has progressed (e.g. payment deadlines).",
  },
  AddressValidity: {
    summary: "An address string is valid on the source chain, with its standard form and hash.",
    sources: UTXO_AND_XRPL,
    prepareWith: "fdc_prepare_request (address=…)",
    exampleRequestBody: { addressStr: "r… / bc1… / D…" },
  },
  EVMTransaction: {
    summary: "A confirmed EVM transaction with its input data and the requested event logs.",
    sources: ["eth", "flr", "sgb"],
    prepareWith: "fdc_prepare_evm_transaction",
    exampleRequestBody: {
      transactionHash: "0x<tx hash>",
      requiredConfirmations: "1",
      provideInput: true,
      listEvents: true,
      logIndices: [],
    },
    usedFor: "Acting on Ethereum (or Flare/Songbird) events in a Flare contract.",
  },
  Web2Json: {
    summary: "The result of fetching a public Web2 JSON API, transformed with a jq filter and ABI-encoded into a struct.",
    sources: ["web2"],
    prepareWith: "fdc_prepare_web2json",
    exampleRequestBody: {
      url: "https://api.example.com/data",
      httpMethod: "GET",
      headers: "{}",
      queryParams: "{}",
      body: "{}",
      postProcessJq: "{name: .name, height: .height}",
      abiSignature: '{"components":[…],"name":"dto","type":"tuple"}',
    },
    usedFor: "Bringing off-chain API data (prices, weather, sports results) on-chain.",
  },
};

interface AbiField {
  name: string;
  type: string;
  fields?: AbiField[];
}

const describeParam = (p: AbiParameter): AbiField => {
  const components = (p as { components?: readonly AbiParameter[] }).components;
  const type = (p as { internalType?: string }).internalType?.replace(/^struct [\w.]*?\.?(\w+)$/, "$1") ?? p.type;
  return { name: p.name ?? "", type: components ? type : p.type, ...(components ? { fields: components.map(describeParam) } : {}) };
};

/** Request and response fields of an attestation type, read from the FdcVerification.verify<Type> ABI. */
export function describeAttestationType(attestationType: AttestationType) {
  const response = proofAbiParam(attestationType).components.find((c) => c.name === "data") as AbiParameter & {
    components: readonly AbiParameter[];
  };
  const part = (name: string) => {
    const p = response.components.find((c) => c.name === name);
    return p ? (describeParam(p).fields ?? []) : [];
  };
  const info = ATTESTATION_TYPE_INFO[attestationType];
  return {
    attestationType,
    ...info,
    verifyFunction: `FdcVerification.verify${attestationType}`,
    requestBody: part("requestBody"),
    responseBody: part("responseBody"),
    responseHeader: response.components.filter((c) => c.name !== "requestBody" && c.name !== "responseBody").map(describeParam),
    flow: `${info.prepareWith.split(" ")[0]} → fdc_build_attestation_request → fdc_get_proof → fdc_verify_proof (or pass the proof to the consuming contract)`,
  };
}

type DaRound = { voting_round_id: number; start_timestamp: number };

/** Calls the DA Layer. Gives up after 4 s, or when `signal` aborts. */
async function daLayer<T>(network: NetworkName, path: string, signal?: AbortSignal, body?: unknown): Promise<T> {
  const timeout = AbortSignal.timeout(4_000);
  const res = await fetch(`${getNetworkConfig(network).daLayerUrl}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(DA_LAYER_API_KEY ? { "X-API-KEY": DA_LAYER_API_KEY } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`DA Layer returned ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

/**
 * Fetches the proof once the DA Layer has the round, decoded into the `{ merkleProof, data }` struct the AssetManager
 * expects. A round that is due within `timeoutSeconds` is waited for; otherwise the result is `pending` with when to
 * retry. Stops when `signal` aborts.
 */
export async function getProof(
  network: NetworkName,
  attestationType: AttestationType,
  roundId: bigint,
  abiEncodedRequest: Hex,
  timeoutSeconds: number,
  signal?: AbortSignal,
) {
  const round = Number(roundId);
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const { active, latest_fdc: latest } = await daLayer<{ active: DaRound; latest_fdc: DaRound }>(network, "/api/v0/fsp/status", signal);

    if (round <= latest.voting_round_id) {
      const res = await daLayer<{ response_hex: Hex; proof?: Hex[] }>(network, "/api/v1/fdc/proof-by-request-round-raw", signal, {
        votingRoundId: round,
        requestBytes: abiEncodedRequest,
      });
      const dataParam = proofAbiParam(attestationType).components.find((c) => c.name === "data")!;
      const [data] = decodeAbiParameters([dataParam], res.response_hex);
      return { status: "ready" as const, roundId, proof: { merkleProof: res.proof ?? [], data } };
    }
    if (round > active.voting_round_id) {
      return {
        status: "pending" as const,
        roundId,
        reason: `Round ${round} has not started yet; the current round is ${active.voting_round_id}.`,
        nextStep: "Check roundId, or pass requestTxHash so the round is derived from the FdcHub submission.",
      };
    }

    // Rounds last 90 s, and one reaches the DA Layer about 160 s after it starts.
    const readyAt = Math.max(Date.now() + 5_000, (latest.start_timestamp + (round - latest.voting_round_id) * 90 + 160) * 1000);
    if (readyAt > deadline) {
      const retryAfterSeconds = Math.ceil((readyAt - Date.now()) / 1000);
      return {
        status: "pending" as const,
        roundId,
        reason: `Round ${round} is not on the DA Layer yet.`,
        retryAfterSeconds,
        nextStep: `Call fdc_get_proof again in about ${retryAfterSeconds} s.`,
      };
    }
    await sleep(readyAt - Date.now(), undefined, { signal });
  }
}

/**
 * Proofs pass through JSON (bigints become strings). Re-hydrate a value against its ABI parameter
 * so viem can encode it: integers → bigint, tuples/arrays recursively.
 */
export function coerceToAbi(value: unknown, param: AbiParameter): unknown {
  const type = param.type;
  if (type.endsWith("]")) {
    const inner = { ...param, type: type.slice(0, type.lastIndexOf("[")) } as AbiParameter;
    if (!Array.isArray(value)) throw new Error(`Expected array for ${param.name ?? type}`);
    return value.map((v) => coerceToAbi(v, inner));
  }
  if (type === "tuple") {
    const components = (param as { components: readonly AbiParameter[] }).components;
    const obj = value as Record<string, unknown> | unknown[];
    const out: Record<string, unknown> = {};
    components.forEach((c, i) => {
      const v = Array.isArray(obj) ? obj[i] : obj?.[c.name!];
      if (v === undefined) throw new Error(`Proof is missing field "${c.name}"`);
      out[c.name!] = coerceToAbi(v, c);
    });
    return out;
  }
  if (/^u?int\d*$/.test(type)) return BigInt(value as string | number | bigint);
  return value;
}

function coerceProof(proof: unknown, attestationType: AttestationType) {
  return coerceToAbi(proof, proofAbiParam(attestationType));
}

/** Checks a proof against the Merkle root stored on-chain with FdcVerification.verify<Type>(). */
export async function verifyProof(network: NetworkName, attestationType: AttestationType, proof: unknown) {
  const verification = await getContractAddress(network, "FdcVerification");
  const valid = await getPublicClient(network).readContract({
    address: verification,
    abi: iFdcVerificationAbi,
    functionName: `verify${attestationType}`,
    args: [coerceProof(proof, attestationType)],
  } as never);
  return { fdcVerification: verification, valid: valid as boolean };
}

/** The voting round open at the latest block, and whether a given round is finalized. */
export async function roundStatus(network: NetworkName, roundId?: bigint) {
  const block = await getPublicClient(network).getBlock();
  const currentRoundId = await roundIdForTimestamp(network, block.timestamp);
  const round = roundId ?? currentRoundId - 1n;
  return { currentRoundId, blockTimestamp: block.timestamp, roundId: round, finalized: await isRoundFinalized(network, round) };
}
