import { createPublicClient, http, type PublicClient } from "viem";
import { DA_LAYER_API_KEY, getNetworkConfig, type NetworkName } from "./config.js";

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

type Options = { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number };

/**
 * GETs JSON from an outside service, or POSTs `body` as JSON. Gives up after `timeoutMs` (10 s) or when `signal` aborts.
 * Every error names the service: a bad status, no answer in time, or a reply that is not JSON.
 */
export async function fetchJson<T>(service: string, url: string, { body, headers, signal, timeoutMs = 10_000 }: Options = {}): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const timedOut = (error: unknown): never => {
    throw timeout.aborted ? new Error(`${service} did not answer within ${timeoutMs / 1000} s`) : error;
  };
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(timedOut);
  const text = await res.text().catch(timedOut);
  if (!res.ok) throw new Error(`${service} returned ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${service} returned ${res.status} with a body that is not JSON: ${text.slice(0, 300)}`);
  }
}

/** Calls the network's Data Availability Layer, with `FLARE_DA_LAYER_API_KEY` when it is set. */
export const daLayer = <T>(network: NetworkName, path: string, options: Omit<Options, "headers"> = {}) =>
  fetchJson<T>(`DA Layer ${path}`, `${getNetworkConfig(network).daLayerUrl}${path}`, {
    ...options,
    headers: DA_LAYER_API_KEY ? { "X-API-KEY": DA_LAYER_API_KEY } : {},
  });
