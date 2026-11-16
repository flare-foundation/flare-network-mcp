import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DEFAULT_NETWORK } from "./config.js";
import { isReadOnly } from "./mode.js";

const networkArg = z.string().optional().describe(`flare (mainnet), coston2, songbird or coston. Default ${DEFAULT_NETWORK}.`);

function confirm(): string {
  return isReadOnly()
    ? "This server is read-only. Transaction builders return an unsigned transaction and a simulation. Show me that transaction so I can sign it in my own wallet. Do not try to broadcast it."
    : "Transaction builders return an unsigned transaction with a simulation by default. Show me the summary and wait for my explicit confirmation before calling any tool with execute=true. " +
        "If no signer is configured, give me the unsigned transaction to sign in my own wallet instead.";
}

const user = (lines: Array<string | false | undefined>): GetPromptResult => ({
  messages: [{ role: "user", content: { type: "text", text: lines.filter(Boolean).join("\n") } }],
});

const given = (label: string, value?: string) => (value ? `${label}: ${value}` : `${label}: ask me`);

/** Guided multi-step workflows, exposed as MCP prompts (slash commands in most clients). */
export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "mint-fxrp",
    {
      title: "Mint FXRP from XRP",
      description: "Walk through minting FXRP by paying XRP to the Core Vault, then track and (if needed) execute the minting.",
      argsSchema: {
        network: networkArg,
        recipient: z.string().optional().describe("Flare address that receives the FXRP"),
        amount: z.string().optional().describe('Net FXRP amount to receive, e.g. "100"'),
      },
    },
    ({ network, recipient, amount }) =>
      user([
        "Help me mint FXRP from XRP through the FAssets Core Vault.",
        given("Network", network ?? DEFAULT_NETWORK),
        given("Recipient on Flare", recipient),
        given("Net FXRP amount", amount),
        "",
        "Steps:",
        "1. fassets_get_minting_info: show the minting and executor fees, the rate-limit windows and minting cap headroom, and check that the amount fits.",
        "2. fassets_prepare_minting_payment with recipient and netAmount: show me the exact XRPL payment (destination, amount in XRP, memo). Never add a destination tag unless the tool says so.",
        "3. I send that payment from my XRPL wallet and give you the XRPL transaction hash.",
        "4. fassets_get_minting_status with the hash: report whether the minting is delayed by rate limits and when it may be executed. An executor normally finalizes it; check the balance with fassets_get_balance.",
        "5. Only if no executor has finalized it once it may be executed: fdc_prepare_request (attestationType XRPPayment, transactionId) → fdc_build_attestation_request → fdc_get_proof → fassets_build_execute_minting with the proof.",
        "6. fassets_get_balance for the recipient to confirm the FXRP arrived.",
        "",
        confirm(),
      ]),
  );

  server.registerPrompt(
    "redeem-fxrp",
    {
      title: "Redeem FXRP for XRP",
      description:
        "Check how much FXRP can be redeemed now, redeem it to an XRPL address and follow the redemption requests until agents pay.",
      argsSchema: {
        network: networkArg,
        address: z.string().optional().describe("Flare address holding the FXRP"),
        amount: z.string().optional().describe('FXRP amount to redeem, e.g. "25" (or "all")'),
        xrplAddress: z.string().optional().describe("XRPL r-address that receives the XRP"),
      },
    },
    ({ network, address, amount, xrplAddress }) =>
      user([
        "Help me redeem FXRP back to XRP.",
        given("Network", network ?? DEFAULT_NETWORK),
        given("Flare address holding FXRP", address),
        given("Amount", amount),
        given("XRPL payout address", xrplAddress),
        "",
        "Steps:",
        "1. fassets_get_redemption_info with my address: show my balance, redeemableNow (redemption queue capacity, NOT the Core Vault balance), the fee and maxRedeemedTickets.",
        "2. If the amount exceeds redeemableNow, tell me and suggest splitting it into several redeem calls or redeeming less.",
        "3. fassets_build_redeem with underlyingAddress and amount (or lots). Ask whether the XRPL address needs a destination tag (exchanges usually do) and pass destinationTag if so.",
        "4. After it is executed, read the RedemptionRequested events from the result and check each request with fassets_get_redemption_request until the agent has paid.",
        "5. If an agent misses the payment deadline, explain fassets_build_redemption_payment_default (needs an XRPPaymentNonexistence proof) and offer to prepare it.",
        "",
        confirm(),
      ]),
  );

  server.registerPrompt(
    "fdc-attest-web2json",
    {
      title: "Bring Web2 API data on-chain with FDC",
      description:
        "Design a Web2Json attestation for a public JSON API: jq filter, ABI struct, request, proof and how a contract verifies it.",
      argsSchema: {
        network: networkArg,
        url: z.string().optional().describe("Public JSON API URL"),
        data: z.string().optional().describe('What to extract, e.g. "the temperature and city name"'),
      },
    },
    ({ network, url, data }) =>
      user([
        "Help me prove data from a Web2 JSON API on Flare with the FDC Web2Json attestation type.",
        given("Network", network ?? "coston2 (recommended for a first try)"),
        given("API URL", url),
        given("Data to extract", data),
        "",
        "Steps:",
        "1. fdc_lookup_attestation_type (Web2Json) to recall the request fields.",
        "2. Propose a postProcessJq filter that returns exactly the fields I need, and the matching abiSignature tuple (Solidity types; scale decimals to integers).",
        "3. fdc_prepare_web2json with url, httpMethod, postProcessJq and abiSignature. If the verifier rejects it, adjust the jq filter or types and retry.",
        "4. fdc_build_attestation_request with the abiEncodedRequest (pays the request fee).",
        "5. fdc_get_proof with the requestTxHash once the voting round finalizes (~90-180s), then fdc_decode_web2json to show me the decoded values.",
        "6. fdc_verify_proof, and show a minimal Solidity contract that calls FdcVerification.verifyWeb2Json(proof) and abi.decodes proof.data.responseBody.abiEncodedData into my struct.",
        "",
        confirm(),
      ]),
  );

  server.registerPrompt(
    "delegate-and-claim",
    {
      title: "Delegate WFLR and claim rewards",
      description: "Review delegation and unclaimed rewards of an address, pick FTSO providers, delegate, and claim rewards.",
      argsSchema: {
        network: networkArg,
        address: z.string().optional().describe("Flare address that delegates and owns the rewards"),
      },
    },
    ({ network, address }) =>
      user([
        "Help me manage FTSO delegation and rewards.",
        given("Network", network ?? DEFAULT_NETWORK),
        given("Address", address),
        "",
        "Steps:",
        "1. delegation_get_status: show my WFLR balance, vote power, current delegations and P-chain stakes.",
        "2. rewards_get_state: show unclaimed rewards per epoch and claim type, and the next claimable epoch.",
        "3. If I want to (re)delegate: delegation_list_providers and recommend up to 2 providers, weighing fee, registration this epoch and vote power. Explain that delegation_build_delegate replaces all current delegations.",
        "4. If I hold FLR but little WFLR, offer wnat_build_wrap first (keep some FLR for gas).",
        "5. rewards_build_claim for the unclaimed epochs; ask whether to receive them wrapped (wrap=true).",
        "",
        confirm(),
      ]),
  );

  server.registerPrompt(
    "choose-validator",
    {
      title: "Choose a P-chain validator",
      description: "Compare P-chain validators by stake, fee, uptime and remaining staking period to pick one for staking FLR.",
      argsSchema: {
        network: networkArg,
        amount: z.string().optional().describe('FLR you plan to stake, e.g. "50000"'),
        days: z.string().optional().describe("Planned staking duration in days"),
      },
    },
    ({ network, amount, days }) =>
      user([
        "Help me pick a P-chain validator to stake (delegate) FLR to.",
        given("Network", network ?? DEFAULT_NETWORK),
        given("Amount", amount),
        given("Duration in days", days),
        "",
        "Steps:",
        "1. pchain_get_validators with connectedOnly=true: show the totals and minDelegatorStake, and check my amount meets it.",
        "2. Shortlist validators whose endTime is after my staking period ends (a delegation cannot outlast the validator), with high uptime and a reasonable delegation fee. Prefer nodes run by registered FTSO providers.",
        "3. pchain_get_validator for the top 3: compare own stake, delegated stake, delegators and reward owners.",
        "4. Recommend one and explain the trade-offs. Staking itself is a P-chain transaction done in the Flare Portal or with flare-stake; this server only reads P-chain data.",
        "5. After I stake, staking_get_stakes with my C-chain address shows the mirrored stake, and rewards appear as MIRROR claims in rewards_get_state.",
      ]),
  );
}
