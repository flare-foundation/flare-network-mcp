import { ResourceTemplate } from "@modelcontextprotocol/server";
import type { McpServer, ReadResourceResult } from "@modelcontextprotocol/server";
import { FLARE_CONTRACT_REGISTRY, NETWORKS, type NetworkName } from "../core/config.js";
import { ATTESTATION_TYPES, describeAttestationType, type AttestationType } from "../protocols/fdc.js";
import { toJson } from "../core/format.js";
import { listFeeds } from "../protocols/ftso.js";
import { listProposals } from "../protocols/governance.js";
import { getAllContracts } from "../core/registry.js";
import { networkInfo } from "../tools/registry.js";

const json = (uri: URL, data: unknown): ReadResourceResult => ({
  contents: [{ uri: uri.href, mimeType: "application/json", text: toJson(data) }],
});

function networkVariable(value: string | string[]): NetworkName {
  const network = String(value) as NetworkName;
  if (!NETWORKS.includes(network)) throw new Error(`Unknown network "${network}". Use one of: ${NETWORKS.join(", ")}.`);
  return network;
}

/** One resource template per network-scoped dataset, listed for every network. */
function perNetwork(
  server: McpServer,
  name: string,
  scheme: string,
  title: string,
  description: string,
  read: (network: NetworkName) => Promise<unknown>,
) {
  server.registerResource(
    name,
    new ResourceTemplate(`${scheme}://{network}`, {
      list: async () => ({
        resources: NETWORKS.map((network) => ({
          uri: `${scheme}://${network}`,
          name: `${name}-${network}`,
          title: `${title} (${network})`,
          mimeType: "application/json",
        })),
      }),
      complete: { network: (value) => NETWORKS.filter((n) => n.startsWith(value)) },
    }),
    { title, description, mimeType: "application/json" },
    async (uri, { network }) => json(uri, await read(networkVariable(network))),
  );
}

/**
 * Read-only reference data as MCP resources, so clients can attach it as context without a tool call.
 * Everything is read live (chain, DA Layer, GitHub), like the equivalent tools.
 */
export function registerResources(server: McpServer) {
  server.registerResource(
    "networks",
    "networks://index",
    {
      title: "Flare networks",
      description:
        "Chain ids, native tokens, C-chain/P-chain RPCs, explorers, DA Layer and FDC verifier URLs of flare, coston2, songbird and coston.",
      mimeType: "application/json",
    },
    async (uri) => json(uri, networkInfo()),
  );

  perNetwork(
    server,
    "contracts",
    "contracts",
    "FlareContractRegistry contracts",
    `Every contract name and address registered in the FlareContractRegistry (${FLARE_CONTRACT_REGISTRY}) on the network.`,
    async (network) => ({ network, registry: FLARE_CONTRACT_REGISTRY, contracts: await getAllContracts(network) }),
  );

  perNetwork(
    server,
    "feeds",
    "feeds",
    "FTSO block-latency feeds",
    "FTSO feeds configured on the network (FastUpdatesConfiguration) with index, bytes21 feed id, name and category.",
    async (network) => ({ network, feeds: await listFeeds(network) }),
  );

  server.registerResource(
    "fdc-attestation-types",
    "fdc://attestation-types",
    {
      title: "FDC attestation types",
      description: "Every FDC attestation type with what it proves, supported source chains and the tool that prepares it.",
      mimeType: "application/json",
    },
    async (uri) =>
      json(
        uri,
        ATTESTATION_TYPES.map((type) => {
          const { summary, sources, prepareWith, usedFor } = describeAttestationType(type);
          return { attestationType: type, uri: `fdc://attestation-types/${type}`, summary, sources, prepareWith, usedFor };
        }),
      ),
  );

  server.registerResource(
    "fdc-attestation-type",
    new ResourceTemplate("fdc://attestation-types/{type}", {
      list: async () => ({
        resources: ATTESTATION_TYPES.map((type) => ({
          uri: `fdc://attestation-types/${type}`,
          name: `fdc-${type}`,
          title: `FDC ${type}`,
          mimeType: "application/json",
        })),
      }),
      complete: { type: (value) => ATTESTATION_TYPES.filter((t) => t.toLowerCase().startsWith(value.toLowerCase())) },
    }),
    {
      title: "FDC attestation type schema",
      description: "Request and response struct fields of one FDC attestation type, an example requestBody and the request flow.",
      mimeType: "application/json",
    },
    async (uri, { type }) => {
      const name = String(type) as AttestationType;
      if (!ATTESTATION_TYPES.includes(name))
        throw new Error(`Unknown attestation type "${name}". Use one of: ${ATTESTATION_TYPES.join(", ")}.`);
      return json(uri, describeAttestationType(name));
    },
  );

  server.registerResource(
    "governance-proposals",
    "proposals://index",
    {
      title: "Flare governance proposals",
      description: "All FIP, SIP and STP governance proposals with title, status, voting outcome and links (proposals.flare.network).",
      mimeType: "application/json",
    },
    async (uri) => json(uri, await listProposals()),
  );
}
