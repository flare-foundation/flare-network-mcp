import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_NETWORK } from "../core/config.js";
import type { ToolList } from "../tools/define.js";
import { PROMPT_NAMES, registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { skillCatalog } from "./skills.js";
import { registerChainTools } from "../tools/chain.js";
import { registerContractTools } from "../tools/contract.js";
import { registerDelegationTools } from "../tools/delegation.js";
import { registerDocsTools } from "../tools/docs.js";
import { registerFAssetsReadTools } from "../tools/fassets-read.js";
import { registerFAssetsWriteTools } from "../tools/fassets-write.js";
import { registerFccTools } from "../tools/fcc.js";
import { registerFdcTools } from "../tools/fdc.js";
import { registerFtsoTools } from "../tools/ftso.js";
import { registerGovernanceTools } from "../tools/governance.js";
import { registerPChainTools } from "../tools/pchain.js";
import { registerRegistryTools } from "../tools/registry.js";
import { registerRngTools } from "../tools/rng.js";
import { registerSmartAccountTools } from "../tools/smart-accounts.js";
import { registerWNatTools } from "../tools/wnat.js";

/** The lists and server/discover change only on redeploy. resources/read keeps the default (private, 0): it is live data. */
const STATIC = { cacheScope: "public", ttlMs: 60 * 60 * 1000 } as const;

const skillNames = skillCatalog?.entries.map((skill) => skill.frontmatter.name) ?? [];

const tools: ToolList = [];
for (const define of [
  registerRegistryTools,
  registerChainTools,
  registerContractTools,
  registerFAssetsReadTools,
  registerFAssetsWriteTools,
  registerFdcTools,
  registerFtsoTools,
  registerFccTools,
  registerSmartAccountTools,
  registerWNatTools,
  registerDelegationTools,
  registerRngTools,
  registerPChainTools,
  registerGovernanceTools,
  registerDocsTools,
]) {
  define(tools);
}

/** Reported as serverInfo.version. The release commit bumps package.json with the chart. */
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

/** A fully configured MCP server. HTTP mode creates one per request (stateless). The server is read-only. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "flare-mcp", title: "Flare Network", version },
    {
      cacheHints: {
        "tools/list": STATIC,
        "prompts/list": STATIC,
        "resources/list": STATIC,
        "resources/templates/list": STATIC,
        "server/discover": STATIC,
      },
      instructions: [
        "Tools for the Flare network. Contract addresses are always resolved at runtime from the FlareContractRegistry; never hardcode them.",
        "This server is read-only and never signs or sends. fassets_prepare_minting_payment, sa_encode_instruction and sa_build_*_instruction return an XRPL payment; the other *_build_* tools return an unsigned EVM transaction and a simulation. The user signs either in their own wallet. Never add a destination tag to these XRPL payments unless the tool returned it.",
        "Docs: docs_search returns Developer Hub sections with a #anchor link; docs_fetch reads that section, or the whole page. Search the docs before describing a flow from memory.",
        `Default network: ${DEFAULT_NETWORK}${DEFAULT_NETWORK === "flare" ? " (mainnet)" : ""}. Pass network=coston2 for the Flare testnet, or network=flare for mainnet.`,
        "Chain: chain_get_status (RPC health, latest block, gas, FSP round), chain_get_block, chain_get_transaction (receipt + decoded method, logs and revert reason), chain_get_logs (filter by contract/event; chunked to the RPC's 30-block limit).",
        "Contracts: contract_explore (any address or registry name: verification, proxy/diamond implementations, token info, functions with selectors, current state) → contract_read (eth_call any function, ABI from the explorer or a passed signature).",
        "FAssets: balances, agents, settings, minting and redemption state. redeemableNow is redemption-queue capacity, not the Core Vault balance; one redeem call uses at most maxRedeemedTickets tickets.",
        "FDC (any data): fdc_prepare_request / fdc_prepare_evm_transaction / fdc_prepare_web2json → fdc_build_attestation_request → fdc_get_proof → fdc_verify_proof. fdc_lookup_attestation_type shows each type's request/response fields and sources.",
        "Web2Json: choose a postProcessJq filter and matching abiSignature for fdc_prepare_web2json; the proof is ready once the voting round finalizes (~90-180s); fdc_decode_web2json reads it; contracts verify with FdcVerification.verifyWeb2Json.",
        "FCC (TEE extensions, Coston2/Coston/Songbird only): fcc_get_info, fcc_get_extension, fcc_get_tee_machine; fcc_get_instruction tracks an instruction by InstructionSender tx hash, or instructionId plus teeId. Proxy reads use only the machine's on-chain https URL and refuse private addresses. Only an extension's own InstructionSender contract can send instructions.",
        "Smart Accounts (XRPL users on Flare without FLR; flare and coston2): sa_get_account by XRPL address; sa_encode_instruction for operator-wallet instructions; sa_build_custom_instruction for arbitrary calls via a Core Vault payment memo (never set a destination tag).",
        'FTSO: ftso_get_feeds reads block-latency prices (e.g. feeds=["FLR/USD"]); ftso_get_anchor_feeds returns Scaling values with Merkle proofs; ftso_list_feeds shows supported feeds; ftso_lookup_feed gives one feed\'s id, category, block-latency and anchor values.',
        "Wrapped native & delegation: wnat_get_balance, wnat_build_wrap / wnat_build_unwrap; delegation_list_providers → delegation_build_delegate (up to 2 providers, replaces existing) / delegation_build_undelegate_all; delegation_get_status; rewards_get_state → rewards_build_claim; staking_get_stakes reads P-chain stakes mirrored to the C-chain.",
        "P-chain: pchain_get_validators (stake, fee, uptime, FTSO provider per node), pchain_get_validator (one node with delegators), pchain_get_balance (P-… addresses). Read-only: staking itself happens in the Flare Portal.",
        "Governance: governance_list_proposals / governance_get_proposal for FIP, SIP and STP proposals.",
        "Resources: networks://index, contracts://{network}, feeds://{network}, fdc://attestation-types[/{type}], proposals://index.",
        `Prompts: ${PROMPT_NAMES.join(", ")}.`,
        ...(skillNames.length ? [`Skills (load the matching one before that workflow): ${skillNames.join(", ")}.`] : []),
        "RNG: rng_get_random_number reads the secure random number of the latest (or a given) voting round; check isSecure before relying on it.",
      ].join("\n"),
    },
  );

  for (const { name, config, handler } of tools) server.registerTool(name, config, handler as never);
  registerResources(server);
  registerPrompts(server);
  skillCatalog?.attach(server);

  return server;
}
