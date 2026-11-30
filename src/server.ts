import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { DEFAULT_NETWORK } from "./config.js";
import { instrumentTools } from "./metrics.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { enableToolAliases } from "./tools/aliases.js";
import { registerChainTools } from "./tools/chain.js";
import { registerContractTools } from "./tools/contract.js";
import { registerDelegationTools } from "./tools/delegation.js";
import { registerDocsTools } from "./tools/docs.js";
import { registerFAssetsReadTools } from "./tools/fassets-read.js";
import { registerFAssetsWriteTools } from "./tools/fassets-write.js";
import { registerFccTools } from "./tools/fcc.js";
import { registerFdcTools } from "./tools/fdc.js";
import { registerFtsoTools } from "./tools/ftso.js";
import { registerGovernanceTools } from "./tools/governance.js";
import { registerPChainTools } from "./tools/pchain.js";
import { registerRegistryTools } from "./tools/registry.js";
import { registerRngTools } from "./tools/rng.js";
import { registerSmartAccountTools } from "./tools/smart-accounts.js";
import { registerWNatTools } from "./tools/wnat.js";

/** Loaded once. Each HTTP request builds a new server and attaches this same catalog. */
const skills = await loadSkills(fileURLToPath(new URL("../skills", import.meta.url)));

/** A fully configured MCP server. HTTP mode creates one per request (stateless). The server is read-only. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "flare-mcp", title: "Flare Network", version: "0.1.0" },
    {
      instructions: [
        "Tools for the Flare network. Contract addresses are always resolved at runtime from the FlareContractRegistry; never hardcode them.",
        "Docs: docs_search ranks Developer Hub sections with BM25 (heading, title, and text) and returns a link with a #anchor. docs_fetch reads that section when you pass the link or its anchor, or the whole page otherwise. Search the docs before describing a flow from memory.",
        `Default network: ${DEFAULT_NETWORK}${DEFAULT_NETWORK === "flare" ? " (mainnet)" : ""}. Pass network=coston2 for the Flare testnet, or network=flare for mainnet.`,
        "Chain: chain_get_status (RPC health, latest block, gas, FSP round), chain_get_block, chain_get_transaction (receipt + decoded method, logs and revert reason), chain_get_logs (filter by contract/event; chunked to the RPC's 30-block limit).",
        "Contracts: contract_explore (any address or registry name: verification, proxy/diamond implementations, token info, functions with selectors, current state) → contract_read (eth_call any function, ABI from the explorer or a passed signature).",
        "FAssets: balances, agents, settings, minting and redemption state. redeemableNow is redemption-queue capacity, not the Core Vault balance; one redeem call uses at most maxRedeemedTickets tickets.",
        "FDC (any data): fdc_prepare_request / fdc_prepare_evm_transaction / fdc_prepare_web2json → fdc_build_attestation_request → fdc_get_proof → fdc_verify_proof. fdc_lookup_attestation_type shows each type's request/response fields and sources.",
        "Web2Json: fdc_lookup_attestation_type, then a postProcessJq filter and matching abiSignature, fdc_prepare_web2json, fdc_build_attestation_request, fdc_get_proof once the voting round finalizes (~90-180s), fdc_decode_web2json, fdc_verify_proof, and a contract that calls FdcVerification.verifyWeb2Json.",
        "FCC (TEE extensions, Coston2/Coston/Songbird only): fcc_get_info, fcc_get_extension, fcc_get_tee_machine; fcc_get_instruction tracks an instruction from the InstructionSender tx hash, or from instructionId plus teeId. Proxy reads use only the machine's on-chain https URL and refuse private addresses. Instructions can only be sent by an extension's own InstructionSender contract.",
        "Smart Accounts (XRPL users on Flare without FLR; flare and coston2): sa_get_account by XRPL address; sa_encode_instruction for operator-wallet instructions; sa_build_custom_instruction for arbitrary calls via a Core Vault payment memo (never set a destination tag).",
        'FTSO: ftso_get_feeds reads block-latency prices (e.g. feeds=["FLR/USD"]); ftso_get_anchor_feeds returns Scaling values with Merkle proofs; ftso_list_feeds shows supported feeds; ftso_lookup_feed gives one feed\'s id, category, block-latency and anchor values.',
        "Wrapped native & delegation: wnat_get_balance, wnat_build_wrap / wnat_build_unwrap; delegation_list_providers → delegation_build_delegate (up to 2 providers, replaces existing) / delegation_build_undelegate_all; delegation_get_status; rewards_get_state → rewards_build_claim; staking_get_stakes reads P-chain stakes mirrored to the C-chain.",
        "P-chain: pchain_get_validators (stake, fee, uptime, FTSO provider per node), pchain_get_validator (one node with delegators), pchain_get_balance (P-… addresses). Read-only: staking itself happens in the Flare Portal.",
        "Governance: governance_list_proposals / governance_get_proposal for FIP, SIP and STP proposals.",
        "Resources: networks://index, contracts://{network}, feeds://{network}, fdc://attestation-types[/{type}], proposals://index. Prompts: mint-fxrp, redeem-fxrp, fdc-attest-web2json, delegate-and-claim, choose-validator.",
        "Skills: mint-fxrp, redeem-fxrp, delegate-and-claim, choose-validator. Load the matching skill before those workflows.",
        "RNG: rng_get_random_number reads the secure random number of the latest (or a given) voting round; check isSecure before relying on it.",
        "This server is read-only. Transaction builders (fassets_build_*, fdc_build_attestation_request, ftso_build_volatility_incentive, sa_build_executor_transaction, wnat_build_wrap, wnat_build_unwrap, delegation_build_delegate, delegation_build_undelegate_all, rewards_build_claim) return an unsigned transaction and a simulation. Sign and send that transaction in your own wallet.",
      ].join("\n"),
    },
  );

  // Before any tool registration: counts and times each tool, and wraps the tools/call handler McpServer installs on the first one.
  instrumentTools(server);
  enableToolAliases(server);

  registerRegistryTools(server);
  registerChainTools(server);
  registerContractTools(server);
  registerFAssetsReadTools(server);
  registerFAssetsWriteTools(server);
  registerFdcTools(server);
  registerFtsoTools(server);
  registerFccTools(server);
  registerSmartAccountTools(server);
  registerWNatTools(server);
  registerDelegationTools(server);
  registerRngTools(server);
  registerPChainTools(server);
  registerGovernanceTools(server);
  registerDocsTools(server);
  registerResources(server);
  registerPrompts(server);
  skills.attach(server);

  return server;
}
