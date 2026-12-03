import { createPublicClient, http, type PublicClient } from "viem";
import { getNetworkConfig, type NetworkName } from "./config.js";

const publicClients = new Map<NetworkName, PublicClient>();

export function getPublicClient(network?: NetworkName): PublicClient {
  const cfg = getNetworkConfig(network);
  let client = publicClients.get(cfg.name);
  if (!client) {
    client = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl) }) as PublicClient;
    publicClients.set(cfg.name, client);
  }
  return client;
}
