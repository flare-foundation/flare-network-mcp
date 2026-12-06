import type { Chain } from "viem";
import { flare, flareTestnet, songbird, songbirdTestnet } from "viem/chains";

export const NETWORKS = ["flare", "coston2", "songbird", "coston"] as const;
export type NetworkName = (typeof NETWORKS)[number];

interface NetworkConfig {
  name: NetworkName;
  chain: Chain;
  rpcUrl: string;
  /** Data Availability Layer base URL (FDC proofs). */
  daLayerUrl: string;
  /** FDC verifier base URL (prepareRequest). */
  verifierUrl: string;
  /** P-chain JSON-RPC endpoint (platform.* methods). */
  pChainUrl: string;
  /** FDC source id prefix for the XRP Ledger on this network. */
  xrpSourceId: "XRP" | "testXRP";
  testnet: boolean;
}

/** Same address on every Flare network. */
export const FLARE_CONTRACT_REGISTRY = "0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019" as const;

/** Public verifier API key documented on the Flare Developer Hub. */
const PUBLIC_VERIFIER_API_KEY = "00000000-0000-0000-0000-000000000000";

const env = (key: string) => process.env[key]?.trim() || undefined;

const MAINNET_VERIFIER = "https://fdc-verifiers-mainnet.flare.network";
const TESTNET_VERIFIER = "https://fdc-verifiers-testnet.flare.network";

function build(name: NetworkName, chain: Chain, daLayerUrl: string, pChainUrl: string, testnet: boolean): NetworkConfig {
  const upper = name.toUpperCase();
  return {
    name,
    chain,
    rpcUrl: env(`${upper}_RPC_URL`) ?? chain.rpcUrls.default.http[0],
    daLayerUrl: env(`${upper}_DA_LAYER_URL`) ?? daLayerUrl,
    verifierUrl: env(`${upper}_VERIFIER_URL`) ?? (testnet ? TESTNET_VERIFIER : MAINNET_VERIFIER),
    pChainUrl: env(`${upper}_P_CHAIN_URL`) ?? pChainUrl,
    xrpSourceId: testnet ? "testXRP" : "XRP",
    testnet,
  };
}

export const NETWORK_CONFIGS: Record<NetworkName, NetworkConfig> = {
  flare: build("flare", flare, "https://flr-data-availability.flare.network", "https://flare-api.flare.network/ext/P", false),
  coston2: build("coston2", flareTestnet, "https://ctn2-data-availability.flare.network", "https://coston2-api.flare.network/ext/P", true),
  songbird: build("songbird", songbird, "https://sgb-data-availability.flare.network", "https://songbird-api.flare.network/ext/P", false),
  coston: build("coston", songbirdTestnet, "https://ctn-data-availability.flare.network", "https://coston-api.flare.network/ext/P", true),
};

/** `--http` or MCP_TRANSPORT=http serves Streamable HTTP; otherwise stdio. */
export const HTTP_MODE = process.argv.includes("--http") || env("MCP_TRANSPORT")?.toLowerCase() === "http";

/** Longest a tool may wait in one call. The GKE gateway ends HTTP requests after 30 s, so HTTP stays well under it. */
export const MAX_WAIT_SECONDS = HTTP_MODE ? 20 : 600;

export const DEFAULT_NETWORK: NetworkName = (() => {
  const n = env("NETWORK") as NetworkName | undefined;
  return n && NETWORKS.includes(n) ? n : "flare";
})();

export const VERIFIER_API_KEY = env("FLARE_VERIFIER_API_KEY") ?? PUBLIC_VERIFIER_API_KEY;
export const DA_LAYER_API_KEY = env("FLARE_DA_LAYER_API_KEY");

export const LOG_ANONYMIZE = /^(1|true|yes)$/i.test(env("MCP_LOG_ANONYMIZE") ?? "");
export const LOG_SECRET = env("MCP_LOG_SECRET");

export function getNetworkConfig(network?: NetworkName): NetworkConfig {
  return NETWORK_CONFIGS[network ?? DEFAULT_NETWORK];
}
