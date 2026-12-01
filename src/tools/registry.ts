import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FLARE_CONTRACT_REGISTRY, getNetworkConfig, NETWORK_CONFIGS, type NetworkName } from "../config.js";
import { handler } from "../format.js";
import { getAllContracts, getContractAddress } from "../registry.js";
import { networkParam, readAnnotations } from "./common.js";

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

export function registerRegistryTools(server: McpServer) {
  server.registerTool(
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
      annotations: readAnnotations,
    },
    handler(async ({ name, network }) => {
      const cfg = getNetworkConfig(network);
      const address = await getContractAddress(cfg.name, name);
      return { network: cfg.name, name, address };
    }),
  );

  server.registerTool(
    "registry_list_contracts",
    {
      title: "List registered contracts",
      description:
        "List all contracts in the FlareContractRegistry with their addresses. Optionally filter by a case-insensitive substring.",
      inputSchema: z.object({
        network: networkParam,
        filter: z.string().optional().describe('Case-insensitive substring filter, e.g. "fdc" or "asset"'),
      }),
      annotations: readAnnotations,
    },
    handler(async ({ network, filter }) => {
      const cfg = getNetworkConfig(network);
      let contracts = await getAllContracts(cfg.name);
      if (filter) contracts = contracts.filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()));
      return { network: cfg.name, registry: FLARE_CONTRACT_REGISTRY, count: contracts.length, contracts };
    }),
  );

  server.registerTool(
    "network_get_info",
    {
      title: "Get network info",
      description:
        "Show chain id, C-chain and P-chain RPC, explorer, native token, DA Layer and FDC verifier endpoints for the Flare networks this server supports.",
      inputSchema: z.object({ network: networkParam }),
      annotations: { readOnlyHint: true },
    },
    handler(async ({ network }) => networkInfo(network)),
  );
}
