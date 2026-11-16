import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { decodeAbiParameters, formatEther, zeroAddress, type AbiParameter, type Hex } from "viem";
import { z } from "zod";
import { iFdcHubAbi, iFdcRequestFeeConfigurationsAbi } from "../abis.js";
import { getPublicClient } from "../clients.js";
import { getNetworkConfig, type NetworkName } from "../config.js";
import {
  ATTESTATION_TYPES,
  defaultSourceChain,
  describeAttestationType,
  getProof,
  prepareRequest,
  roundIdForTx,
  roundStatus,
  SOURCE_CHAINS,
  verifyProof,
  type AttestationType,
  type SourceChain,
} from "../fdc.js";
import { handler } from "../format.js";
import { getContractAddress } from "../registry.js";
import { writeContract } from "../tx.js";
import {
  executeInput,
  fromParam,
  hexParam,
  networkParam,
  optionalAddressParam,
  proofParam,
  readAnnotations,
  txAnnotations,
  uintParam,
  unsignedTxSentence,
} from "./common.js";

/** XRPL transaction hashes are 64 hex chars without 0x; FDC wants a 0x-prefixed bytes32. */
const txIdParam = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, "Expected a 32-byte transaction hash")
  .transform((v) => (v.startsWith("0x") ? v : `0x${v}`).toLowerCase())
  .describe("Underlying-chain transaction hash (XRPL hash with or without 0x)");

/** Prepares a request with the verifier and quotes the FdcHub fee for it. */
async function prepareWithFee(network: NetworkName, chain: SourceChain, attestationType: AttestationType, body: Record<string, unknown>) {
  const cfg = getNetworkConfig(network);
  const prepared = await prepareRequest(cfg.name, chain, attestationType, body);
  const feeConfig = await getContractAddress(cfg.name, "FdcRequestFeeConfigurations");
  const fee = await getPublicClient(cfg.name).readContract({
    address: feeConfig,
    abi: iFdcRequestFeeConfigurationsAbi,
    functionName: "getRequestFee",
    args: [prepared.abiEncodedRequest],
  });
  return {
    network: cfg.name,
    attestationType,
    ...prepared,
    requestFee: `${formatEther(fee)} ${cfg.chain.nativeCurrency.symbol}`,
    nextStep: "Submit it with fdc_build_attestation_request, then fetch the proof with fdc_get_proof.",
  };
}

/** Web2Json abiSignature: a Solidity ABI tuple parameter, given as an object or JSON string. */
const abiSignatureParam = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .transform((v) => (typeof v === "string" ? v : JSON.stringify(v)))
  .describe(
    'ABI tuple describing the struct the postProcessJq output is encoded as, e.g. {"components":[{"internalType":"string","name":"name","type":"string"},{"internalType":"uint256","name":"height","type":"uint256"}],"internalType":"struct Dto","name":"dto","type":"tuple"}',
  );

const jsonMapParam = (description: string) =>
  z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .transform((v) => (v === undefined ? "{}" : typeof v === "string" ? v : JSON.stringify(v)))
    .describe(description);

export function registerFdcTools(server: McpServer) {
  server.registerTool(
    "fdc_prepare_request",
    {
      title: "FDC: prepare attestation request",
      description:
        "Build an ABI-encoded FDC attestation request via the Flare verifier and quote the FdcHub request fee. For minting via the Core Vault use attestationType=XRPPayment with the XRPL transactionId. " +
        "For legacy minting use Payment. For AddressValidity pass address. For redemption defaults use XRPPaymentNonexistence / ReferencedPaymentNonexistence with a custom requestBody. " +
        "For EVM transactions use fdc_prepare_evm_transaction, for Web2 APIs fdc_prepare_web2json.",
      inputSchema: {
        network: networkParam,
        attestationType: z.enum(ATTESTATION_TYPES).describe("FDC attestation type"),
        sourceChain: z
          .enum(SOURCE_CHAINS)
          .optional()
          .describe("Verifier source (default: xrp; web2 for Web2Json; this network's chain for EVMTransaction)"),
        transactionId: txIdParam.optional(),
        proofOwner: optionalAddressParam("XRPPayment only: address allowed to use the proof (default zero address = anyone)"),
        address: z.string().optional().describe("AddressValidity only: the address to validate on the source chain"),
        requestBody: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Raw requestBody for the verifier. Overrides the defaults built from the other fields."),
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, attestationType, sourceChain, transactionId, proofOwner, address, requestBody }) => {
      const cfg = getNetworkConfig(network);
      let body = requestBody;
      if (!body) {
        if (attestationType === "AddressValidity") {
          if (!address) throw new Error("AddressValidity needs address.");
          body = { addressStr: address };
        } else if (attestationType === "EVMTransaction") {
          if (!transactionId) throw new Error("Provide transactionId, or use fdc_prepare_evm_transaction.");
          body = { transactionHash: transactionId, requiredConfirmations: "1", provideInput: true, listEvents: true, logIndices: [] };
        } else if (attestationType === "XRPPayment") {
          if (!transactionId) throw new Error("Provide transactionId or requestBody.");
          body = { transactionId, proofOwner: proofOwner ?? zeroAddress };
        } else if (attestationType === "Payment") {
          if (!transactionId) throw new Error("Provide transactionId or requestBody.");
          body = { transactionId, inUtxo: "0", utxo: "0" };
        } else
          throw new Error(
            `${attestationType} needs an explicit requestBody${attestationType === "Web2Json" ? " (or use fdc_prepare_web2json)" : ""}.`,
          );
      }
      return prepareWithFee(cfg.name, sourceChain ?? defaultSourceChain(cfg.name, attestationType), attestationType, body);
    }),
  );

  server.registerTool(
    "fdc_lookup_attestation_type",
    {
      title: "FDC: describe attestation type",
      description:
        "Describe an FDC attestation type without calling the verifier: what it proves, supported source chains, which tool prepares it, an example requestBody, " +
        "and the request and response struct fields (names and Solidity types, read from the FdcVerification ABI). Omit attestationType to list all types.",
      inputSchema: {
        attestationType: z
          .enum(ATTESTATION_TYPES)
          .optional()
          .describe("Attestation type (omit to list all with their summaries and sources)"),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async ({ attestationType }) => {
      if (attestationType) return describeAttestationType(attestationType);
      return ATTESTATION_TYPES.map((type) => {
        const { summary, sources, prepareWith, usedFor } = describeAttestationType(type);
        return { attestationType: type, summary, sources, prepareWith, usedFor };
      });
    }),
  );

  server.registerTool(
    "fdc_prepare_evm_transaction",
    {
      title: "FDC: prepare EVMTransaction request",
      description:
        "Build an EVMTransaction attestation request: proves an EVM transaction (status, value, input, emitted events) on Ethereum, Flare or Songbird so a Flare contract can use it. " +
        "Testnets use Sepolia (eth), Coston2 (flr) and Coston (sgb). Returns the abiEncodedRequest and request fee.",
      inputSchema: {
        network: networkParam,
        sourceChain: z.enum(["eth", "flr", "sgb"]).optional().describe("Chain the transaction is on (default: this network's chain)"),
        transactionHash: hexParam("Transaction hash (0x…)"),
        requiredConfirmations: z
          .number()
          .int()
          .min(0)
          .max(65535)
          .optional()
          .describe("Confirmations required on the source chain (default 1)"),
        provideInput: z.boolean().optional().describe("Include the transaction input data (default false)"),
        listEvents: z.boolean().optional().describe("Include emitted events (default true)"),
        logIndices: z
          .array(z.number().int().min(0))
          .max(50)
          .optional()
          .describe("Only these log indices (block-level, sorted); empty = all, up to 50"),
      },
      annotations: readAnnotations,
    },
    handler(
      async ({
        network,
        sourceChain,
        transactionHash,
        requiredConfirmations = 1,
        provideInput = false,
        listEvents = true,
        logIndices = [],
      }) => {
        const cfg = getNetworkConfig(network);
        return prepareWithFee(cfg.name, sourceChain ?? defaultSourceChain(cfg.name, "EVMTransaction"), "EVMTransaction", {
          transactionHash,
          requiredConfirmations: String(requiredConfirmations),
          provideInput,
          listEvents,
          logIndices: [...logIndices].sort((a, b) => a - b),
        });
      },
    ),
  );

  server.registerTool(
    "fdc_prepare_web2json",
    {
      title: "FDC: prepare Web2Json request",
      description:
        "Build a Web2Json attestation request: data providers fetch a public Web2 API, transform the JSON with postProcessJq (restricted jq: no def, as-bindings, assignment, reduce or recurse) " +
        "and ABI-encode the result with abiSignature. The proof's responseBody.abiEncodedData can be decoded with fdc_decode_web2json. Returns the abiEncodedRequest and request fee.",
      inputSchema: {
        network: networkParam,
        url: z.string().url().describe("Public HTTPS API URL"),
        httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("HTTP method (default GET)"),
        headers: jsonMapParam("Request headers as an object or JSON string (default {})"),
        queryParams: jsonMapParam("Query parameters as an object or JSON string (default {})"),
        body: jsonMapParam("Request body as an object or JSON string (default {})"),
        postProcessJq: z
          .string()
          .min(1)
          .describe('jq filter producing the values to encode, e.g. "{name: .name, height: (.height | tonumber)}"'),
        abiSignature: abiSignatureParam,
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, url, httpMethod = "GET", headers, queryParams, body, postProcessJq, abiSignature }) => {
      const cfg = getNetworkConfig(network);
      return prepareWithFee(cfg.name, "web2", "Web2Json", { url, httpMethod, headers, queryParams, body, postProcessJq, abiSignature });
    }),
  );

  server.registerTool(
    "fdc_build_attestation_request",
    {
      title: "Build FDC attestation-request transaction",
      description:
        `Submit an ABI-encoded attestation request to FdcHub.requestAttestation, paying the fee from FdcRequestFeeConfigurations. When the transaction is confirmed, the receipt's voting round id is what fdc_get_proof needs. ${unsignedTxSentence()}`,
      inputSchema: {
        network: networkParam,
        abiEncodedRequest: hexParam("abiEncodedRequest from fdc_prepare_request"),
        ...executeInput(),
        from: fromParam,
      },
      annotations: txAnnotations(),
    },
    handler(async ({ network, abiEncodedRequest, execute, from }) => {
      const cfg = getNetworkConfig(network);
      const client = getPublicClient(cfg.name);
      const [hub, feeConfig] = await Promise.all([
        getContractAddress(cfg.name, "FdcHub"),
        getContractAddress(cfg.name, "FdcRequestFeeConfigurations"),
      ]);
      const fee = await client.readContract({
        address: feeConfig,
        abi: iFdcRequestFeeConfigurationsAbi,
        functionName: "getRequestFee",
        args: [abiEncodedRequest],
      });
      const result = await writeContract({
        network: cfg.name,
        address: hub,
        abi: iFdcHubAbi,
        functionName: "requestAttestation",
        args: [abiEncodedRequest],
        value: fee,
        execute,
        from,
        summary: { requestFee: `${formatEther(fee)} ${cfg.chain.nativeCurrency.symbol}` },
      });
      if ("hash" in result && result.status === "confirmed") {
        const roundId = await roundIdForTx(cfg.name, result.hash);
        return { ...result, roundId, nextStep: `Call fdc_get_proof with roundId=${roundId} once the round finalizes (~90-180s).` };
      }
      return { ...result, nextStep: "After the transaction is sent, call fdc_get_proof with requestTxHash (the round id is derived from it)." };
    }),
  );

  server.registerTool(
    "fdc_get_proof",
    {
      title: "FDC: get proof",
      description:
        "Wait for the FDC voting round to finalize and fetch the Merkle proof + decoded response from the Data Availability Layer. Returns the { merkleProof, data } object to pass to fassets_build_execute_minting, fassets_build_legacy_execute_minting or fassets_build_redemption_payment_default. Give roundId or the requestTxHash of the FdcHub submission.",
      inputSchema: {
        network: networkParam,
        attestationType: z.enum(ATTESTATION_TYPES).describe("Same attestation type as the request"),
        abiEncodedRequest: hexParam("The exact abiEncodedRequest that was submitted"),
        roundId: uintParam("Voting round id").optional(),
        requestTxHash: hexParam("Transaction hash of the FdcHub.requestAttestation call").optional(),
        timeoutSeconds: z.number().int().min(0).max(600).optional().describe("How long to wait for finalization (default 240)"),
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, attestationType, abiEncodedRequest, roundId, requestTxHash, timeoutSeconds = 240 }) => {
      const cfg = getNetworkConfig(network);
      const round = roundId ?? (requestTxHash ? await roundIdForTx(cfg.name, requestTxHash) : undefined);
      if (round === undefined) throw new Error("Provide roundId or requestTxHash.");
      const result = await getProof(cfg.name, attestationType, round, abiEncodedRequest, timeoutSeconds);
      return { network: cfg.name, attestationType, roundId: round, ...result };
    }),
  );

  server.registerTool(
    "fdc_verify_proof",
    {
      title: "FDC: verify proof",
      description:
        "Check an FDC proof against the Merkle root stored on-chain with FdcVerification.verify<attestationType>(). Use it before passing a proof to a contract, or to confirm a proof from fdc_get_proof is still valid.",
      inputSchema: {
        network: networkParam,
        attestationType: z.enum(ATTESTATION_TYPES).describe("Attestation type of the proof"),
        proof: proofParam,
      },
      annotations: readAnnotations,
    },
    handler(async ({ network, attestationType, proof }) => {
      const cfg = getNetworkConfig(network);
      return { network: cfg.name, attestationType, ...(await verifyProof(cfg.name, attestationType, proof)) };
    }),
  );

  server.registerTool(
    "fdc_get_round_status",
    {
      title: "FDC: voting round status",
      description:
        "Current FDC voting round (90s rounds) and whether a round is finalized on the Relay contract, i.e. whether proofs for requests submitted in it can be fetched. Defaults to the previous round.",
      inputSchema: { network: networkParam, roundId: uintParam("Voting round id (default: the round before the current one)").optional() },
      annotations: readAnnotations,
    },
    handler(async ({ network, roundId }) => {
      const cfg = getNetworkConfig(network);
      return { network: cfg.name, ...(await roundStatus(cfg.name, roundId)) };
    }),
  );

  server.registerTool(
    "fdc_decode_web2json",
    {
      title: "FDC: decode Web2Json data",
      description:
        "Decode the abiEncodedData from a Web2Json proof (data.responseBody.abiEncodedData) using the same abiSignature as the request. Offline.",
      inputSchema: {
        abiEncodedData: hexParam("data.responseBody.abiEncodedData from the proof"),
        abiSignature: abiSignatureParam,
      },
      annotations: { readOnlyHint: true },
    },
    handler(async ({ abiEncodedData, abiSignature }) => {
      const param = JSON.parse(abiSignature) as AbiParameter;
      const [decoded] = decodeAbiParameters([param], abiEncodedData as Hex);
      return { decoded };
    }),
  );
}
