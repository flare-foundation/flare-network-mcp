import { isAddress, zeroAddress, type Address } from "viem";
import { iAssetManagerAbi, iFAssetAbi, iAssetManagerControllerAbi, iFlareContractRegistryAbi } from "./abis.js";
import { getPublicClient } from "./clients.js";
import { FLARE_CONTRACT_REGISTRY, getNetworkConfig, type NetworkName } from "./config.js";

const addressCache = new Map<string, Address>();

/** Resolves a contract address by name from the FlareContractRegistry. Throws if it is not registered. */
export async function getContractAddress(network: NetworkName | undefined, name: string): Promise<Address> {
  const cfg = getNetworkConfig(network);
  const key = `${cfg.name}:${name}`;
  const cached = addressCache.get(key);
  if (cached) return cached;

  const address = await getPublicClient(cfg.name).readContract({
    address: FLARE_CONTRACT_REGISTRY,
    abi: iFlareContractRegistryAbi,
    functionName: "getContractAddressByName",
    args: [name],
  });
  if (!isAddress(address) || address === zeroAddress) {
    throw new Error(`Contract "${name}" is not registered in FlareContractRegistry on ${cfg.name}.`);
  }
  addressCache.set(key, address);
  return address;
}

export async function getAllContracts(network: NetworkName | undefined) {
  const cfg = getNetworkConfig(network);
  const [names, addresses] = await getPublicClient(cfg.name).readContract({
    address: FLARE_CONTRACT_REGISTRY,
    abi: iFlareContractRegistryAbi,
    functionName: "getAllContracts",
  });
  return names.map((name, i) => ({ name, address: addresses[i] }));
}

export interface FAssetContext {
  network: NetworkName;
  assetManager: Address;
  fAsset: Address;
  symbol: string;
  name: string;
  decimals: number;
}

const fassetCache = new Map<string, FAssetContext>();

async function describeAssetManager(network: NetworkName, assetManager: Address): Promise<FAssetContext> {
  const client = getPublicClient(network);
  const fAsset = await client.readContract({ address: assetManager, abi: iAssetManagerAbi, functionName: "fAsset" });
  const [symbol, name, decimals] = await Promise.all([
    client.readContract({ address: fAsset, abi: iFAssetAbi, functionName: "symbol" }),
    client.readContract({ address: fAsset, abi: iFAssetAbi, functionName: "name" }),
    client.readContract({ address: fAsset, abi: iFAssetAbi, functionName: "decimals" }),
  ]);
  return { network, assetManager, fAsset, symbol, name, decimals };
}

/** Lists every FAsset deployed on the network via AssetManagerController.getAssetManagers(). */
export async function listFAssets(network: NetworkName | undefined): Promise<FAssetContext[]> {
  const cfg = getNetworkConfig(network);
  const controller = await getContractAddress(cfg.name, "AssetManagerController");
  const managers = await getPublicClient(cfg.name).readContract({
    address: controller,
    abi: iAssetManagerControllerAbi,
    functionName: "getAssetManagers",
  });
  const contexts = await Promise.all(managers.map((am) => describeAssetManager(cfg.name, am)));
  for (const ctx of contexts) fassetCache.set(`${cfg.name}:${ctx.symbol.toUpperCase()}`, ctx);
  return contexts;
}

/**
 * Resolves an FAsset (e.g. "FXRP") to its AssetManager and token.
 * Tries the registry name `AssetManager<SYMBOL>` first, then falls back to scanning the controller.
 * Testnet tokens may carry a prefix (e.g. "FTestXRP"), so the scan also matches on suffix.
 */
export async function getFAsset(network: NetworkName | undefined, symbol = "FXRP"): Promise<FAssetContext> {
  const cfg = getNetworkConfig(network);
  const wanted = symbol.toUpperCase();
  const cached = fassetCache.get(`${cfg.name}:${wanted}`);
  if (cached) return cached;

  let ctx: FAssetContext | undefined;
  try {
    const assetManager = await getContractAddress(cfg.name, `AssetManager${wanted}`);
    ctx = await describeAssetManager(cfg.name, assetManager);
  } catch {
    const all = await listFAssets(cfg.name);
    const underlying = wanted.replace(/^F/, "");
    ctx = all.find((f) => f.symbol.toUpperCase() === wanted)
      ?? all.find((f) => f.symbol.toUpperCase().endsWith(underlying));
  }
  if (!ctx) throw new Error(`FAsset "${symbol}" not found on ${cfg.name}. Use fassets_list to see what is deployed.`);
  fassetCache.set(`${cfg.name}:${wanted}`, ctx);
  return ctx;
}
