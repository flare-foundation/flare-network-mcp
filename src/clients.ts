import { createPublicClient, http, type PublicClient, type WalletClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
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

/** No signer is configured. Transaction builders return an unsigned transaction. */
export function getAccount(): PrivateKeyAccount | undefined {
  return undefined;
}

export function getWalletClient(_network?: NetworkName): WalletClient {
  throw new Error("No signer configured. The tool returns an unsigned transaction for you to sign.");
}
