import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FLARE_CONTRACT_REGISTRY, getNetworkConfig, NETWORK_CONFIGS, type NetworkName } from "../core/config.js";
import { getAllContracts, getContractAddress } from "../core/registry.js";
import { networkOut, networkParam, readAnnotations } from "./common.js";
import { defineTool } from "./define.js";

/** Endpoints and chain details of one network, or all of them. */
export function networkInfo(network?: NetworkName) {
  const list = network ? [getNetworkConfig(network)] : Object.values(NETWORK_CONFIGS);
  return list.map((c) => ({
    network: c.name,
    chainId: c.chain.id,
    chainName: c.chain.name,
    nativeCurrency: c.chain.nativeCurrency.symbol,
    rpcUrl: c.rpcUrl,
    pChainUrl: c.pChainUrl,
    explorer: c.chain.blockExplorers?.default.url,
    daLayerUrl: c.daLayerUrl,
    verifierUrl: c.verifierUrl,
    testnet: c.testnet,
  }));
}

const networkInfoOut = z.object({
  network: networkOut,
  chainId: z.number(),
  chainName: z.string(),
  nativeCurrency: z.string().describe("Native token symbol"),
  rpcUrl: z.string(),
  pChainUrl: z.string(),
  explorer: z.string().optional(),
  daLayerUrl: z.string().describe("Data Availability Layer (FDC proofs)"),
  verifierUrl: z.string().describe("FDC verifier"),
  testnet: z.boolean(),
});

export function registerRegistryTools(server: McpServer) {
  defineTool(
    server,
    "registry_get_contract_address",
    {
      title: "Get contract address",
      description:
        `Resolve a Flare protocol contract address by name from the FlareContractRegistry (${FLARE_CONTRACT_REGISTRY}). ` +
        'Examples: "FtsoV2", "FdcHub", "FdcVerification", "Relay", "AssetManagerController", "AssetManagerFXRP", "WNat".',
      inputSchema: z.object({
        name: z.string().min(1).describe("Contract name as registered, e.g. AssetManagerFXRP"),
        network: networkParam,
      }),
      outputSchema: z.object({ network: networkOut, name: z.string(), address: z.string() }),
      annotations: readAnnotations,
    },
    async ({ name, network }) => {
      const cfg = getNetworkConfig(network);
      const address = await getContractAddress(cfg.name, name);
      return { network: cfg.name, name, address };
    },
  );

  defineTool(
    server,
    "registry_list_contracts",
    {
      title: "List registered contracts",
      description:
        "List all contracts in the FlareContractRegistry with their addresses. Optionally filter by a case-insensitive substring.",
      inputSchema: z.object({
        network: networkParam,
        filter: z.string().optional().describe('Case-insensitive substring filter, e.g. "fdc" or "asset"'),
      }),
      outputSchema: z.object({
        network: networkOut,
        registry: z.string().describe("FlareContractRegistry address"),
        count: z.number(),
        contracts: z.array(z.object({ name: z.string(), address: z.string() })),
      }),
      annotations: readAnnotations,
    },
    async ({ network, filter }) => {
      const cfg = getNetworkConfig(network);
      let contracts = await getAllContracts(cfg.name);
      if (filter) contracts = contracts.filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()));
      return { network: cfg.name, registry: FLARE_CONTRACT_REGISTRY, count: contracts.length, contracts };
    },
  );

  defineTool(
    server,
    "network_get_info",
    {
      title: "Get network info",
      description:
        "Show chain id, C-chain and P-chain RPC, explorer, native token, DA Layer and FDC verifier endpoints for the Flare networks this server supports.",
      inputSchema: z.object({ network: networkParam }),
      outputSchema: z.object({ networks: z.array(networkInfoOut) }),
      annotations: { readOnlyHint: true },
    },
    async ({ network }) => ({ networks: networkInfo(network) }),
  );
}
