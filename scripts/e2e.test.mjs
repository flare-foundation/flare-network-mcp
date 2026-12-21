/**
 * End-to-end checks for merge-request CI, on Node's test runner.
 *
 * One MCP SDK client holds one stdio connection to `node dist/index.js` for the whole run.
 * `steps` is a table: tool, arguments, expected values, and values to keep for later steps.
 * One generic runner turns each row into a test. `rejections` is the same for calls that must fail.
 * The server is read-only on stdio and HTTP. Every tool has readOnlyHint true and no execute property.
 * Every listed tool, including transaction builders, is called. A builder must return status "prepared" and must not broadcast.
 *
 * Requires `pnpm run build` first (the server under test is dist/index.js).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { encodeAbiParameters, hexToString } from "viem";
import { FLARE_CONTRACT_REGISTRY, NETWORK_CONFIGS } from "../dist/core/config.js";
import { ATTESTATION_TYPES, proofAbiParam } from "../dist/protocols/fdc.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixtures = JSON.parse(readFileSync(new URL("./e2e-fixtures.json", import.meta.url), "utf8"));

const ACCOUNT = FLARE_CONTRACT_REGISTRY;
const XRPL_ADDRESS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const ZERO_TX = `0x${"00".repeat(32)}`;
const CALL_TIMEOUT_MS = 180_000;
const MODERN_VERSION = "2026-07-28";
/** Tools that compute locally and call no external service (pureAnnotations). */
const PURE_TOOLS = [
  "ftso_feed_id",
  "fdc_lookup_attestation_type",
  "sa_decode_instruction",
  "network_get_info",
  "fassets_encode_minting_memo",
];
/** chain_get_logs scans at most 3000 blocks per call. Discovery walks back this many windows before using a fixture. */
const LOG_WINDOW_BLOCKS = 3000;
const LOG_WINDOWS = 4;
/** Blocks behind head for the sample transaction, so every RPC node and the FDC verifier have indexed it. */
const SETTLED_DEPTH = 20;
/** Blocks behind head for FDC requests, so their voting round is finalized (90s rounds, final within ~180s). */
const FINALIZED_DEPTH = 400;
const REDEMPTION_EVENT =
  "RedemptionRequested(address indexed agentVault, address indexed redeemer, uint256 indexed requestId, string paymentAddress, uint256 valueUBA, uint256 feeUBA, uint256 firstUnderlyingBlock, uint256 lastUnderlyingBlock, uint256 lastUnderlyingTimestamp, bytes32 paymentReference, address executor, uint256 executorFeeNatWei)";
/** keccak256 of TeeInstructionsSent(...). Used only to find a recent coston2 tx. */
const TEE_INSTRUCTIONS_TOPIC = "0xf770e69a9fc05b7180797556ec4cedb6108ce2c56ffa76c84aa087efeb5e6963";
/** An outage or rate limit on a live service, as opposed to a wrong answer. Retried after each of RETRY_DELAYS_MS. */
const TRANSIENT =
  /\b(429|502|503|504)\b|rate limit|too many requests|timed out|timeout|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;
const RETRY_DELAYS_MS = [10_000, 30_000];
/** Pause before every call. The public Flare RPC answers 429 when the whole suite runs without one. */
const CALL_GAP_MS = 300;
/** @type {Client} */
let client;
/** Values kept by earlier steps for later ones. */
const ctx = {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (value, path) => (path ? path.split(".").reduce((v, key) => v?.[key], value) : value);
const isHex = (v) => typeof v === "string" && v.startsWith("0x");
/** Literal comparison. Numbers and their string form are equal, and 0x values ignore case. */
const matches = (got, want) => (isHex(got) && isHex(want) ? got.toLowerCase() === want.toLowerCase() : String(got) === String(want));
/** Expect the value an earlier step saved under `key`. */
const from = (key) => (got, c) => matches(got, c[key]);
const has0x = (got) => isHex(got);
/** A transaction builder returns an unsigned transaction. It must not broadcast. */
const prepared = {
  status: "prepared",
  "transaction.to": has0x,
  "transaction.data": has0x,
  note: (v) => String(v).includes("Not broadcast"),
};

/** A zeroed proof of `attestationType`, shaped like FdcVerification's Proof tuple. Enough to encode a call; the simulation may revert. */
function blank(param) {
  const { type } = param;
  if (type.endsWith("[]")) return [];
  if (type.endsWith("]")) {
    const length = Number(type.slice(type.lastIndexOf("[") + 1, -1));
    const inner = { ...param, type: type.slice(0, type.lastIndexOf("[")) };
    return Array.from({ length }, () => blank(inner));
  }
  if (type === "tuple") return Object.fromEntries(param.components.map((component) => [component.name, blank(component)]));
  if (type === "address") return `0x${"0".repeat(40)}`;
  if (type === "bool") return false;
  if (type === "string") return "";
  if (/^bytes\d+$/.test(type)) return `0x${"00".repeat(Number(type.slice(5)))}`;
  if (type === "bytes") return "0x";
  if (/^u?int/.test(type)) return "0";
  throw new Error(`No blank value for ${type}`);
}

const proofFor = (attestationType) => blank(proofAbiParam(attestationType));
const big = (v) => BigInt(v ?? 0);
const pAddress = (owner) => (typeof owner === "string" ? [owner] : (owner?.addresses ?? [])).find((a) => String(a).startsWith("P-"));

/** Paths present in the text result but not in structuredContent: fields the tool's outputSchema does not list. */
function schemaGaps(text, structured, path = "") {
  if (Array.isArray(text)) return text.flatMap((v, i) => schemaGaps(v, structured?.[i], `${path}[${i}]`));
  if (text === null || typeof text !== "object") return [];
  return Object.entries(text).flatMap(([key, v]) => {
    const at = path ? `${path}.${key}` : key;
    return structured !== null && typeof structured === "object" && Object.hasOwn(structured, key)
      ? schemaGaps(v, structured[key], at)
      : [at];
  });
}

/** One tools/call. Returns { ok: true, value } or { ok: false, text } and does not throw on a tool error. */
async function call(name, args = {}) {
  assert.ok(!Object.hasOwn(args, "execute"), `${name} must not set execute`);
  for (let attempt = 0; ; attempt++) {
    await sleep(CALL_GAP_MS);
    let outcome;
    try {
      const result = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
      const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
      if (result.isError) outcome = { ok: false, text: text || "tool error" };
      else {
        let value;
        try {
          value = JSON.parse(text);
        } catch {
          value = text;
        }
        // Every tool declares an outputSchema, so a success carries structuredContent that matches the text exactly.
        const gaps = result.structuredContent === undefined ? ["(no structuredContent)"] : schemaGaps(value, result.structuredContent);
        outcome = gaps.length
          ? {
              ok: false,
              text: `outputSchema is missing ${gaps.slice(0, 5).join(", ")}${gaps.length > 5 ? ` and ${gaps.length - 5} more` : ""}`,
            }
          : { ok: true, value };
      }
    } catch (error) {
      outcome = { ok: false, text: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.ok || attempt === RETRY_DELAYS_MS.length || !TRANSIENT.test(outcome.text)) return outcome;
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}

/** A call that must succeed. */
async function tool(name, args) {
  const outcome = await call(name, args);
  if (!outcome.ok) assert.fail(`${name}: ${outcome.text}`);
  return outcome.value;
}

/** Runs one row of `steps`: call the tool, compare `expect`, keep `save` in ctx. */
async function runStep({ tool: name, args, expect = {}, save = {}, run }, t) {
  if (run) return run(t);
  const result = await tool(name, typeof args === "function" ? args(ctx) : args);
  for (const [path, want] of Object.entries(expect)) {
    const got = get(result, path);
    const wanted = typeof want === "function" ? "" : `, expected ${JSON.stringify(want)}`;
    assert.ok(
      typeof want === "function" ? want(got, ctx) : matches(got, want),
      `${name}: ${path || "result"} is ${JSON.stringify(got)?.slice(0, 300)}${wanted}`,
    );
  }
  for (const [key, source] of Object.entries(save)) {
    ctx[key] = typeof source === "function" ? source(result) : get(result, source);
    assert.ok(ctx[key] != null && ctx[key] !== "" && !Number.isNaN(ctx[key]), `${name}: nothing to keep as ${key}`);
  }
}

/** Newest-first logs matching `query`, walking back LOG_WINDOWS windows. Returns [] when there are none. */
async function recentLogs(query, toBlock, limit = 1) {
  for (let window = 0; window < LOG_WINDOWS; window++) {
    const found = await tool("chain_get_logs", { ...query, ...(toBlock ? { toBlock } : {}), blocks: LOG_WINDOW_BLOCKS, limit });
    if (found.logs?.length) return found.logs.reverse();
    toBlock = Number(found.range.fromBlock) - 1;
  }
  return [];
}

/** Calls `name` with live arguments when discovery found some, else with the fixture. Skips when the fixture no longer exists on chain. */
async function liveOrFixture(t, name, liveArgs, fixtureArgs, gone) {
  if (liveArgs) return tool(name, liveArgs);
  const pinned = await call(name, fixtureArgs);
  if (pinned.ok) return;
  if (gone.test(pinned.text)) return t.skip(`no live data in the last ${LOG_WINDOWS * LOG_WINDOW_BLOCKS} blocks, and the fixture is gone`);
  assert.fail(`${name}: ${pinned.text}`);
}

/** Keeps a ready proof in ctx.fdc: for a recent FdcHub request if one has a proof, else for the pinned round. */
async function fdcProof(t) {
  const logs = await recentLogs(
    { address: "FdcHub", event: "AttestationRequest(bytes data, uint256 fee)" },
    ctx.latest - FINALIZED_DEPTH,
    20,
  );
  const requests = logs
    .map((log) => ({
      abiEncodedRequest: log.args?.data,
      requestTxHash: log.transactionHash,
      attestationType: hexToString(String(log.args?.data).slice(0, 66), { size: 32 }),
    }))
    .filter((request) => ATTESTATION_TYPES.includes(request.attestationType));
  // Requests the data providers rejected have no proof, so a few are tried.
  for (const request of requests.slice(0, 5)) {
    const live = await call("fdc_get_proof", { ...request, timeoutSeconds: 0 });
    if (live.ok && live.value.status === "ready") {
      ctx.fdc = { attestationType: request.attestationType, proof: live.value.proof };
      return t.diagnostic(`proof for a live ${request.attestationType} request in ${request.requestTxHash}`);
    }
  }
  const { attestationType, abiEncodedRequest, roundId } = fixtures.fdc;
  const pinned = await tool("fdc_get_proof", { attestationType, abiEncodedRequest, roundId, timeoutSeconds: 0 });
  assert.equal(pinned.status, "ready", `no live FDC proof found, and the fixture proof is ${pinned.status}`);
  ctx.fdc = { attestationType, proof: pinned.proof };
}

async function redemptionRequest(t) {
  const [log] = await recentLogs({ address: "AssetManagerFXRP", event: REDEMPTION_EVENT });
  const live = log?.args?.requestId;
  await liveOrFixture(
    t,
    "fassets_get_redemption_request",
    live && { redemptionRequestId: live },
    { redemptionRequestId: fixtures.redemptionRequestId },
    /InvalidRequestId/,
  );
}

/** Section search: explicit anchor, the #anchor on the result URL, and the whole page without one. */
async function docsSection() {
  const section = await tool("docs_fetch", { url: ctx.docUrl, section: ctx.docSection });
  assert.equal(section.section, "proof-based-flow-payment-reference");
  assert.ok(section.words > 20 && section.words < 500, `section is ${section.words} words`);
  assert.match(section.markdown, /payment reference/);
  assert.ok(section.markdown.length < 8000, `section markdown is ${section.markdown.length} characters`);

  const viaHash = await tool("docs_fetch", { url: ctx.docUrl });
  assert.equal(viaHash.section, section.section);
  assert.equal(viaHash.markdown, section.markdown);

  const page = await tool("docs_fetch", { url: String(ctx.docUrl).split("#")[0] });
  assert.equal(page.section, undefined);
  assert.ok(page.markdown.length > section.markdown.length, "the page should be longer than one section");
  assert.match(page.markdown, /Dispatch on Flare/);
}

async function fccInstruction(t) {
  const [log] = await recentLogs({ network: "coston2", address: "FlareTeeManager", topics: [TEE_INSTRUCTIONS_TOPIC], decode: false });
  const args = (txHash) => ({ network: "coston2", txHash, fetchResult: false });
  await liveOrFixture(
    t,
    "fcc_get_instruction",
    log && args(log.transactionHash),
    args(fixtures.fccInstructionTx),
    /not found|No TeeInstructionsSent/i,
  );
}

/** Builds a reward claim for the first listed provider that still has unclaimed rewards. */
async function rewardClaim(t) {
  const listed = await tool("delegation_list_providers", { limit: 100 });
  for (const provider of listed.providers ?? []) {
    const state = await call("rewards_get_state", { address: provider.voter });
    if (!state.ok || !state.value.epochs?.length) continue;
    const built = await tool("rewards_build_claim", { rewardOwner: provider.voter, from: provider.voter });
    assert.equal(built.status, "prepared");
    assert.equal(built.hash, undefined);
    assert.ok(isHex(built.transaction?.data), "rewards_build_claim returned no transaction data");
    assert.match(built.note, /Not broadcast/);
    return t.diagnostic(`claim prepared for ${provider.name ?? provider.voter}`);
  }
  return t.skip("no listed FTSO provider has unclaimed rewards");
}

const steps = [
  {
    tool: "network_get_info",
    expect: {
      networks: (r) => r?.some((n) => n.network === "flare" && n.chainId === 14 && n.nativeCurrency === "FLR" && n.testnet === false),
    },
  },
  {
    tool: "registry_list_contracts",
    expect: { registry: FLARE_CONTRACT_REGISTRY },
    save: { assetManager: (r) => r.contracts?.find((c) => c.name === "AssetManagerFXRP")?.address },
  },
  { tool: "registry_get_contract_address", args: { name: "WNat" }, expect: { network: "flare", name: "WNat" }, save: { wnat: "address" } },
  { tool: "registry_get_contract_address", args: { name: "AssetManagerFXRP" }, expect: { address: from("assetManager") } },
  { tool: "chain_get_status", save: { latest: (r) => Number(r.latestBlock?.number) } },
  {
    tool: "chain_get_block",
    args: (c) => ({ block: c.latest - SETTLED_DEPTH, limit: 5 }),
    save: { txHash: (r) => r.transactions?.[0] ?? fixtures.flareTransactionHash },
  },
  { tool: "chain_get_transaction", args: (c) => ({ hash: c.txHash }), expect: { hash: from("txHash") } },
  {
    tool: "chain_get_logs",
    args: { address: "WNat", event: "Transfer(address indexed from, address indexed to, uint256 value)", blocks: 30, limit: 5 },
  },
  {
    tool: "contract_explore",
    args: { contract: "WNat", maxReads: 5 },
    expect: { "functions.read": (v) => v?.some((line) => /^\w+\(\)/.test(String(line))) },
  },
  { tool: "contract_read", args: { contract: "WNat", function: "symbol" }, expect: { result: "WFLR" } },
  {
    tool: "contract_read",
    args: { contract: "FtsoV2", function: "getFeedId", args: ["0"] },
    expect: { "": (r) => Object.values(r.feedNames ?? {}).includes("FLR/USD") },
  },
  {
    tool: "fassets_list",
    expect: { "": (r, c) => r.fassets?.some((f) => f.symbol === "FXRP" && f.decimals === 6 && matches(f.assetManager, c.assetManager)) },
    save: { fAsset: (r) => r.fassets?.find((f) => f.symbol === "FXRP")?.fAsset },
  },
  {
    tool: "fassets_get_info",
    expect: { symbol: "FXRP", decimals: 6, "underlying.symbol": "XRP", assetManager: from("assetManager"), fAsset: from("fAsset") },
  },
  { tool: "contract_read", args: (c) => ({ contract: c.fAsset, function: "symbol" }), expect: { result: "FXRP" } },
  { tool: "contract_read", args: (c) => ({ contract: c.fAsset, function: "assetManager" }), expect: { result: from("assetManager") } },
  { tool: "fassets_get_settings" },
  { tool: "fassets_get_collateral_types" },
  {
    tool: "fassets_list_agents",
    args: { limit: 1 },
    expect: { "lotSize.formatted": (v) => String(v).endsWith("FXRP") },
    save: { agent: "agents.0.agentVault" },
  },
  { tool: "fassets_get_agent_info", args: (c) => ({ agentVault: c.agent }) },
  { tool: "fassets_get_minting_info" },
  {
    tool: "fassets_prepare_minting_payment",
    args: { recipient: ACCOUNT, netAmount: "10" },
    expect: {
      "split.minted.formatted": "10 FXRP",
      "split.minted.raw": 10_000_000, // 1 FXRP is 10^6 base units
      "": (r) => big(r.payment?.amount?.raw) === big(r.split.minted.raw) + big(r.split.mintingFee?.raw) + big(r.split.executorFee?.raw),
    },
    save: { mintDestination: "payment.destination" },
  },
  { tool: "fassets_encode_minting_memo", args: { recipient: ACCOUNT } },
  { tool: "fassets_get_minting_status", args: { transactionId: ZERO_TX } },
  { tool: "fassets_get_minting_tags" },
  { tool: "fassets_get_collateral_reservation", args: { lots: 1 } },
  { tool: "fassets_get_redemption_info" },
  { tool: "fassets_get_redemption_queue", args: { pageSize: 1 } },
  { tool: "fassets_get_core_vault_info", expect: { coreVaultUnderlyingAddress: from("mintDestination") } },
  { tool: "fassets_get_balance", args: { address: ACCOUNT } },
  { tool: "fassets_get_redemption_request", run: redemptionRequest },
  { tool: "fdc_lookup_attestation_type", expect: { attestationTypes: (r) => r?.some((t) => t.attestationType === "EVMTransaction") } },
  { tool: "fdc_get_round_status" },
  {
    tool: "fdc_prepare_request",
    args: { attestationType: "AddressValidity", address: XRPL_ADDRESS },
    expect: { abiEncodedRequest: has0x },
    save: { attestationRequest: "abiEncodedRequest" },
  },
  { tool: "fdc_prepare_evm_transaction", args: (c) => ({ transactionHash: c.txHash }), expect: { abiEncodedRequest: has0x } },
  { tool: "fdc_get_proof", run: fdcProof },
  { tool: "fdc_verify_proof", args: (c) => c.fdc, expect: { valid: true } },
  { tool: "ftso_list_feeds" },
  { tool: "ftso_feed_id", args: { feed: "FLR/USD" }, expect: { name: "FLR/USD", feedId: has0x }, save: { feedId: "feedId" } },
  { tool: "ftso_lookup_feed", args: { feed: "FLR/USD" }, expect: { feedId: from("feedId") } },
  {
    tool: "ftso_get_feeds",
    args: { feeds: ["FLR/USD"] },
    expect: { "feeds.0.feedId": from("feedId"), "feeds.0.price": (v) => Number(v) > 0 },
  },
  {
    tool: "ftso_get_feeds",
    args: { feeds: ["FLR/USD", "NOTAFEEDZZZ/USD"] },
    expect: { "feeds.length": 1, "unknownFeeds.0.name": "NOTAFEEDZZZ/USD" },
  },
  { tool: "ftso_get_cross_rate", args: { base: "BTC", quote: "ETH" } },
  { tool: "ftso_get_anchor_feeds", args: { feeds: ["FLR/USD"] } },
  { tool: "ftso_get_volatility_incentive" },
  { tool: "rng_get_random_number" },
  { tool: "sa_get_info" },
  { tool: "sa_get_account", args: { address: ACCOUNT } },
  {
    tool: "sa_encode_instruction",
    args: { instruction: "fxrp_transfer", amount: "1", recipient: ACCOUNT },
    expect: { "decoded.instruction": "fxrp_transfer", "decoded.recipient": ACCOUNT, "decoded.value": 1_000_000 },
    save: { instruction: "paymentReference" },
  },
  {
    tool: "sa_decode_instruction",
    args: (c) => ({ data: c.instruction }),
    expect: { instruction: "fxrp_transfer", recipient: ACCOUNT, value: 1_000_000 },
  },
  {
    tool: "sa_build_custom_instruction",
    args: (c) => ({ xrplAddress: XRPL_ADDRESS, calls: [{ target: c.wnat, signature: "symbol() view returns (string)" }] }),
  },
  { tool: "sa_build_recovery_instruction", args: { xrplAddress: XRPL_ADDRESS, kind: "fast_forward_nonce" } },
  { tool: "sa_check_transaction", args: { transactionId: ZERO_TX } },
  {
    tool: "wnat_get_balance",
    args: { address: ACCOUNT },
    expect: { wNat: from("wnat"), "wrapped.formatted": (v) => String(v).endsWith(" WFLR") },
  },
  { tool: "delegation_list_providers", args: { limit: 1 }, save: { delegate: "providers.0.delegationAddress" } },
  { tool: "delegation_get_status", args: { address: ACCOUNT } },
  { tool: "rewards_get_state", args: { address: ACCOUNT } },
  { tool: "staking_get_stakes", args: { address: ACCOUNT } },
  { tool: "pchain_get_validators", args: { limit: 1 }, save: { nodeId: "validators.0.nodeId" } },
  {
    tool: "pchain_get_validator",
    args: (c) => ({ nodeId: c.nodeId, delegatorLimit: 1 }),
    save: { pAddress: (r) => pAddress(r.validationRewardOwner) ?? pAddress(r.delegators?.[0]?.rewardOwner) },
  },
  { tool: "pchain_get_balance", args: (c) => ({ addresses: [c.pAddress] }) },
  {
    tool: "governance_list_proposals",
    args: { series: "FIP", limit: 2 },
    expect: { count: 2, total: (v) => v >= 2 },
    save: { proposalId: "proposals.0.id" },
  },
  { tool: "governance_get_proposal", args: (c) => ({ id: c.proposalId }) },
  {
    tool: "docs_search",
    args: { query: "proof-based flow", limit: 5 },
    expect: {
      "results.0.section": "proof-based-flow-payment-reference",
      "results.0.url": (v) => String(v).includes("/smart-accounts/overview#proof-based-flow-payment-reference"),
      "results.0.words": (v) => Number(v) > 20 && Number(v) < 500,
      "results.0.heading": (v) => Array.isArray(v) && v.some((part) => String(part).toLowerCase().includes("proof-based")),
      "results.0.excerpt": (v) => typeof v === "string" && /payment reference|operator wallet|core vault/i.test(v),
    },
    save: { docUrl: "results.0.url", docSection: "results.0.section" },
  },
  { tool: "docs_fetch", run: docsSection },
  { tool: "fcc_get_info" },
  // Mainnet has FCC but no extensions or machines yet: the rest reads Coston2.
  { tool: "fcc_list_extensions", args: { network: "coston2", limit: 5 }, save: { extensionId: "extensions.0.extensionId" } },
  { tool: "fcc_get_extension", args: (c) => ({ network: "coston2", extensionId: c.extensionId }) },
  { tool: "fcc_list_tee_machines", args: { network: "coston2", limit: 1 }, save: { teeId: "machines.0.teeId" } },
  { tool: "fcc_get_tee_machine", args: (c) => ({ network: "coston2", teeId: c.teeId }) },
  { tool: "fcc_get_operation_fee", args: { network: "coston2", opType: "GREETING", opCommand: "SAY_HELLO" } },
  { tool: "fcc_get_instruction", run: fccInstruction },
  { tool: "fassets_build_execute_minting", args: { proof: proofFor("XRPPayment"), from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_mark_unblocked_minting_allowed", args: { transactionId: ZERO_TX, from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_reserve_minting_tag", args: { from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_set_minting_tag_recipient", args: { tagId: "0", recipient: ACCOUNT, from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_set_minting_tag_executor", args: { tagId: "0", executor: ACCOUNT, from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_transfer_minting_tag", args: { tagId: "0", to: ACCOUNT, from: ACCOUNT }, expect: prepared },
  { tool: "fassets_build_legacy_reserve_collateral", args: (c) => ({ lots: 1, agentVault: c.agent, from: ACCOUNT }), expect: prepared },
  {
    tool: "fassets_build_legacy_execute_minting",
    args: { collateralReservationId: "1", proof: proofFor("Payment"), from: ACCOUNT },
    expect: prepared,
  },
  { tool: "fassets_build_redeem", args: { underlyingAddress: XRPL_ADDRESS, lots: 1, from: ACCOUNT }, expect: prepared },
  {
    tool: "fassets_build_redemption_payment_default",
    args: { redemptionRequestId: "1", attestationType: "XRPPaymentNonexistence", proof: proofFor("XRPPaymentNonexistence"), from: ACCOUNT },
    expect: prepared,
  },
  { tool: "fassets_build_transfer", args: { to: ACCOUNT, amount: "1", from: ACCOUNT }, expect: prepared },
  { tool: "fdc_build_attestation_request", args: (c) => ({ abiEncodedRequest: c.attestationRequest, from: ACCOUNT }), expect: prepared },
  { tool: "ftso_build_volatility_incentive", args: { from: ACCOUNT }, expect: prepared },
  { tool: "sa_build_executor_transaction", args: { proof: proofFor("XRPPayment"), data: "0x", from: ACCOUNT }, expect: prepared },
  { tool: "wnat_build_wrap", args: { amount: "1", from: ACCOUNT }, expect: prepared },
  { tool: "wnat_build_unwrap", args: { amount: "1", from: ACCOUNT }, expect: prepared },
  {
    tool: "delegation_build_delegate",
    args: (c) => ({ delegations: [{ to: c.delegate, percent: "100" }], from: ACCOUNT }),
    expect: prepared,
  },
  { tool: "delegation_build_undelegate_all", args: { from: ACCOUNT }, expect: prepared },
  { tool: "rewards_build_claim", run: rewardClaim },
];

/** [tool, arguments, phrase the error must contain]. A success here fails the run. */
const rejections = [
  ["network_get_info", { network: "mainnet" }, /Invalid option: expected one of/],
  ["wnat_get_balance", { address: "not-an-address" }, /Invalid EVM address/],
  ["registry_get_contract_address", { name: "NotAContract" }, /not registered/],
  ["fassets_get_info", { fasset: "NOPE" }, /not found/],
  ["fassets_prepare_minting_payment", { recipient: ACCOUNT }, /exactly one of netAmount or grossAmount/],
  ["fassets_get_redemption_request", { redemptionRequestId: "1" }, /InvalidRequestId/],
  ["fdc_prepare_request", { attestationType: "AddressValidity" }, /AddressValidity needs address/],
  ["contract_read", { contract: "WNat", function: "notAFunction" }, /No function .*notAFunction/],
  ["ftso_lookup_feed", { feed: "NOTAFEEDZZZ" }, /is not an FTSO feed/],
  ["docs_fetch", { url: "https://example.com" }, /Only https:\/\/dev\.flare\.network/],
  [
    "docs_fetch",
    { url: "https://dev.flare.network/smart-accounts/overview", section: "not-a-real-section" },
    /No section "not-a-real-section"/,
  ],
  ["governance_get_proposal", { id: "nope" }, /Invalid proposal id/],
  ["sa_encode_instruction", { instruction: "fxrp_transfer", amount: "1" }, /fxrp_transfer needs recipient/],
];

/** Listed names a catalog call must include. */
const RESOURCES = [
  "networks://index",
  "contracts://flare",
  "feeds://flare",
  "fdc://attestation-types",
  "proposals://index",
  "fdc://attestation-types/EVMTransaction",
];
// Every skills/<name>/SKILL.md is served as a skill and as the prompt of the same name. Throws if skills/ is missing.
const SKILLS = readdirSync(new URL("../skills", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(new URL(`../skills/${entry.name}/SKILL.md`, import.meta.url)))
  .map((entry) => entry.name)
  .sort();
const PROMPTS = SKILLS;
const missing = (wanted, listed) => wanted.filter((name) => !listed.includes(name));

before(async () => {
  client = new Client({ name: "flare-mcp-e2e", version: "1.0.0" });
  const env = { ...process.env, NETWORK: "flare" };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], cwd: root, env, stderr: "ignore" }));
});
after(() => client?.close());

describe("catalog", () => {
  it("retired Web2Json support is unavailable, including generic FDC requests", async () => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((tool) => /web2/i.test(tool.name)));
    const { prompts } = await client.listPrompts();
    assert.ok(!prompts.some((prompt) => /web2/i.test(prompt.name)));
    const { resources } = await client.listResources();
    assert.ok(!resources.some((resource) => /web2/i.test(resource.uri)));
    await assert.rejects(client.readResource({ uri: "fdc://attestation-types/Web2Json" }));
    for (const args of [
      { attestationType: "Web2Json", requestBody: { url: "https://example.com" } },
      { attestationType: "AddressValidity", sourceChain: "web2", requestBody: {} },
    ]) {
      const outcome = await call("fdc_prepare_request", args);
      assert.ok(!outcome.ok, "retired attestation type and source must fail input validation");
      assert.match(outcome.text, /Invalid|validation/i);
    }
  });

  it("initialize reports flare-mcp", () => assert.equal(client.getServerVersion()?.name, "flare-mcp"));
  it("serverInfo.version is the release version in package.json and Chart.yaml", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const chart = readFileSync(new URL("../helm/flare-network-mcp/Chart.yaml", import.meta.url), "utf8").match(
      /^version: "?([^"\n]+)"?$/m,
    )?.[1];
    assert.equal(client.getServerVersion()?.version, version);
    assert.equal(chart, version, "bump package.json and Chart.yaml together");
  });

  // Claude Code cuts server instructions after 4,096 characters.
  it("instructions fit in 4,096 characters", () => assert.ok(client.getInstructions()?.length <= 4096, "instructions are too long"));

  it("every tool is read-only and matches the steps table", async () => {
    const { tools } = await client.listTools();
    for (const entry of tools) {
      assert.equal(entry.annotations?.readOnlyHint, true, `${entry.name} is not read-only`);
      assert.equal(entry.inputSchema?.type, "object", `${entry.name} inputSchema is not an object schema`);
      assert.equal(entry.inputSchema?.properties?.execute, undefined, `${entry.name} exposes execute`);
      assert.equal(entry.outputSchema?.type, "object", `${entry.name} has no object outputSchema`);
    }
    const names = tools.map((entry) => entry.name);
    const planned = steps.map((step) => step.tool);
    assert.deepEqual(missing(names, planned), [], "tools with no row in steps");
    assert.deepEqual(missing(planned, names), [], "rows for tools the server does not list");
  });

  it("pure tools say openWorldHint false, and builders say destructiveHint false", async () => {
    const { tools } = await client.listTools();
    const pure = tools.filter((t) => t.annotations?.openWorldHint === false).map((t) => t.name);
    assert.deepEqual(pure.sort(), [...PURE_TOOLS].sort(), "tools with openWorldHint false");
    for (const t of tools.filter((t) => /_build_|^sa_encode_instruction$/.test(t.name))) {
      assert.equal(t.annotations?.destructiveHint, false, `${t.name} is a builder without txAnnotations`);
      assert.equal(t.annotations?.openWorldHint, true, `${t.name} reads the chain, so openWorldHint should be true`);
    }
  });

  it("resources are listed and readable", async () => {
    const { resources } = await client.listResources();
    assert.deepEqual(
      missing(
        RESOURCES,
        resources.map((resource) => resource.uri),
      ),
      [],
      "resources/list is missing entries",
    );
    for (const uri of ["networks://index", "fdc://attestation-types/EVMTransaction"])
      JSON.parse((await client.readResource({ uri })).contents[0].text);
  });

  it("prompts are listed and mint-fxrp returns messages", async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(
      missing(
        PROMPTS,
        prompts.map((prompt) => prompt.name),
      ),
      [],
      "prompts/list is missing entries",
    );
    const { messages } = await client.getPrompt({ name: "mint-fxrp", arguments: { amount: "100" } });
    const text = messages?.[0]?.content?.text ?? "";
    assert.match(text, /Net FXRP amount: 100/, "prompts/get mint-fxrp ignored its argument");
    assert.match(text, /fassets_prepare_minting_payment/, "prompts/get mint-fxrp is not built from its SKILL.md");
  });

  it("skills/list returns every skill folder", async () => {
    assert.ok(SKILLS.length > 0, "skills/ has no skill folders");
    const { skills } = await new SkillsClient(client).list();
    // Sorted copies: the SDK orders by URI, which differs from name order for names like mint and mint-fxrp.
    const names = skills.map((skill) => skill.frontmatter.name).sort();
    assert.deepEqual(names, SKILLS, "skills/list names");
    assert.deepEqual(skills.map((skill) => skill.uri).sort(), SKILLS.map((name) => `skill://${name}/SKILL.md`).sort());
  });
});

// Rows run in order and share ctx: a later row uses what an earlier one saved.
describe("read-only tools", () => {
  for (const step of steps) it(step.tool, (t) => runStep(step, t));
});

describe("rejected calls", () => {
  for (const [name, args, pattern] of rejections) {
    it(`${name} ${JSON.stringify(args)}`, async () => {
      const outcome = await call(name, args);
      assert.ok(!outcome.ok, `${name} should have failed`);
      assert.match(outcome.text, pattern);
    });
  }
});

/** Starts `dist/index.js` in HTTP mode on a free port and waits for GET /health. */
async function startHttpServer(extraEnv = {}) {
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const env = {
    ...process.env,
    MCP_TRANSPORT: "http",
    HOST: "127.0.0.1",
    PORT: String(port),
    NETWORK: "flare",
    MCP_ALLOWED_HOSTS: "127.0.0.1",
    MCP_ALLOWED_ORIGINS: "127.0.0.1",
    ...extraEnv,
  };
  const child = spawn(process.execPath, ["dist/index.js"], { cwd: root, env, stdio: "ignore" });
  let health;
  try {
    for (let attempt = 0; attempt < 75 && !health; attempt++) {
      assert.equal(child.exitCode, null, "HTTP server exited before /health answered");
      health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => sleep(200));
    }
    assert.equal(health?.status, 200, "GET /health did not return 200");
  } catch (error) {
    // The caller's finally never runs if startup fails, so stop the server here or it keeps the test run alive.
    child.kill("SIGKILL");
    throw error;
  }
  return { port, child, health };
}

/** A fetch for the client transport that records each request's JSON-RPC method and MCP headers in `log`. */
function recordingFetch(log) {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    const method = typeof init.body === "string" ? JSON.parse(init.body).method : undefined;
    const response = await fetch(input, init);
    log.push({
      httpMethod: init.method ?? "GET",
      method,
      mcpMethod: headers.get("mcp-method"),
      mcpName: headers.get("mcp-name"),
      version: headers.get("mcp-protocol-version"),
      status: response.status,
    });
    return response;
  };
}

const FAKE_REQUEST = { attestationType: "EVMTransaction", abiEncodedRequest: "0x00" };

/** A DA Layer where `round` started 152 s ago, so the server expects it about 8 s from now. It has the round from `publishAt` on. */
async function fakeDaLayer() {
  const now = Math.floor(Date.now() / 1000);
  const da = { round: 1000, calls: [], publishAt: Infinity };
  const dataParam = proofAbiParam("EVMTransaction").components.find((c) => c.name === "data");
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      da.calls.push(Date.now());
      const published = Date.now() >= da.publishAt;
      const json = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/api/v0/fsp/status") {
        const latest = published ? da.round : da.round - 1;
        return json(200, {
          active: { voting_round_id: da.round, start_timestamp: now - 152 },
          latest_fdc: { voting_round_id: latest, start_timestamp: now - 152 - (da.round - latest) * 90 },
        });
      }
      if (!published) return json(400, { error: "attestation request not found" });
      json(200, { response_hex: encodeAbiParameters([dataParam], [blank(dataParam)]), proof: [] });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(da, { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
}

describe("http", () => {
  it("GET /health is 200, tools/list works over Streamable HTTP, and a foreign Origin is refused", async () => {
    const { port, child, health } = await startHttpServer();
    const remote = new Client({ name: "flare-mcp-e2e-http", version: "1.0.0" });
    try {
      const body = await health.json();
      assert.equal(body.status, "ok");
      assert.equal(body.readOnly, true);
      const homeGet = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(homeGet.status, 405, "GET / without Accept: text/html should stay 405");
      const home = await fetch(`http://127.0.0.1:${port}/`, { headers: { Accept: "text/html" } });
      assert.equal(home.status, 200, "GET / with Accept: text/html did not return 200");
      assert.match(home.headers.get("content-type") ?? "", /text\/html/);
      const html = await home.text();
      assert.match(html, /Flare MCP Server/);
      assert.match(html, /https:\/\/mcp\.flare\.network"/);
      assert.match(html, /\/media\/flare-mcp-use-cases-16x9\.mp4/);
      assert.match(html, /\/media\/flare-mcp-use-cases-16x9-light\.mp4/);
      const light = await fetch(`http://127.0.0.1:${port}/media/flare-mcp-use-cases-16x9-light.mp4`);
      assert.equal(light.status, 200, "light launch video did not return 200");
      assert.match(light.headers.get("content-type") ?? "", /video\/mp4/);
      await light.body?.cancel();
      const media = await fetch(`http://127.0.0.1:${port}/media/flare-mcp-use-cases-16x9.mp4`);
      assert.equal(media.status, 200, "launch video did not return 200");
      assert.match(media.headers.get("content-type") ?? "", /video\/mp4/);
      assert.equal(media.headers.get("accept-ranges"), "bytes");
      await media.body?.cancel();
      const ranged = await fetch(`http://127.0.0.1:${port}/media/flare-mcp-use-cases-16x9.mp4`, { headers: { Range: "bytes=0-11" } });
      assert.equal(ranged.status, 206, "a Range request for the launch video did not return 206");
      assert.match(ranged.headers.get("content-range") ?? "", /^bytes 0-11\//);
      const header = Buffer.from(await ranged.arrayBuffer());
      assert.equal(header.length, 12);
      assert.equal(header.subarray(4, 8).toString(), "ftyp", "launch video is not an MP4; a Git LFS pointer was checked out instead");
      const mcpGet = await fetch(`http://127.0.0.1:${port}/mcp`);
      assert.equal(mcpGet.status, 405, "GET /mcp without Accept: text/html should stay 405");
      const browserMcp = await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { Accept: "text/html" } });
      assert.equal(browserMcp.status, 200);
      assert.match(await browserMcp.text(), /Flare MCP Server/);
      await remote.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const { tools } = await remote.listTools();
      assert.ok(tools.length, "http tools/list returned no tools");
      for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is not read-only over HTTP`);
        assert.equal(tool.inputSchema?.properties?.execute, undefined, `${tool.name} exposes execute over HTTP`);
      }
      const foreign = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Origin: "https://evil.example" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(foreign.status, 403, "a request from an Origin outside MCP_ALLOWED_ORIGINS was not refused");
    } finally {
      await remote.close().catch(() => {});
      child.kill("SIGKILL");
    }
  });

  it("a 2026 client (versionNegotiation auto) gets the 2026 protocol over HTTP", async () => {
    const { port, child } = await startHttpServer();
    const log = [];
    const modern = new Client({ name: "flare-mcp-e2e-2026", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    try {
      await modern.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { fetch: recordingFetch(log) }));
      const [probe] = log;
      assert.equal(probe?.method, "server/discover", "the client did not probe with server/discover");
      assert.equal(probe.mcpMethod, "server/discover", "the probe carries no Mcp-Method header");
      assert.equal(probe.version, MODERN_VERSION);
      assert.equal(modern.getProtocolEra(), "modern");

      const list = await modern.listTools();
      assert.ok(
        list.tools.some((t) => t.name === "ftso_feed_id"),
        "tools/list is missing ftso_feed_id",
      );
      for (const [name, result] of [
        ["server/discover", modern.getDiscoverResult()],
        ["tools/list", list],
      ]) {
        assert.equal(result?.cacheScope, "public", `${name} cacheScope`);
        assert.ok(result?.ttlMs > 0, `${name} ttlMs is ${result?.ttlMs}`);
      }
      const read = await modern.readResource({ uri: "networks://index" });
      assert.deepEqual([read.cacheScope, read.ttlMs], ["private", 0], "resources/read is live data and must not be cached");
      const feed = await modern.callTool({ name: "ftso_feed_id", arguments: { feed: "btc" } });
      assert.equal(feed.isError, undefined);
      assert.equal(feed.structuredContent?.name, "BTC/USD");

      const posts = log.slice(1).filter((r) => r.httpMethod === "POST");
      assert.equal(modern.getNegotiatedProtocolVersion(), MODERN_VERSION);
      assert.ok(modern.getDiscoverResult()?.supportedVersions?.includes(MODERN_VERSION), "server/discover does not offer 2026-07-28");
      assert.ok(!posts.some((r) => r.method === "initialize"), "a 2026 connection sent initialize");
      for (const r of posts) {
        assert.equal(r.mcpMethod, r.method, `${r.method} was sent with Mcp-Method ${r.mcpMethod}`);
        assert.equal(r.version, MODERN_VERSION, `${r.method} was sent with MCP-Protocol-Version ${r.version}`);
        assert.ok(r.status < 300, `${r.method} returned ${r.status}`);
      }
      assert.equal(posts.find((r) => r.method === "tools/call")?.mcpName, "ftso_feed_id", "tools/call carries no Mcp-Name header");
    } finally {
      await modern.close().catch(() => {});
      child.kill("SIGKILL");
    }
  });

  // The GKE gateway ends HTTP requests after 30 s, so fdc_get_proof must answer pending quickly when a round is not ready.
  it("fdc_get_proof answers pending at once for a round the DA Layer does not have yet", async () => {
    const { active } = await (await fetch(`${NETWORK_CONFIGS.flare.daLayerUrl}/api/v0/fsp/status`)).json();
    const { port, child } = await startHttpServer();
    const remote = new Client({ name: "flare-mcp-e2e-fdc", version: "1.0.0" });
    try {
      await remote.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      for (const roundId of [String(active.voting_round_id), "999999999"]) {
        const start = Date.now();
        const { structuredContent: result } = await remote.callTool({ name: "fdc_get_proof", arguments: { ...FAKE_REQUEST, roundId } });
        assert.ok(Date.now() - start < 5000, `round ${roundId} took ${Date.now() - start} ms`);
        assert.equal(result?.status, "pending", `round ${roundId}`);
        assert.ok(result.nextStep, `round ${roundId} has no nextStep`);
      }
    } finally {
      await remote.close().catch(() => {});
      child.kill("SIGKILL");
    }
  });

  it("fdc_get_proof waits for the round to reach the DA Layer, and stops when the client disconnects", async () => {
    const da = await fakeDaLayer();
    const { port, child } = await startHttpServer({ FLARE_DA_LAYER_URL: da.url });
    const remote = new Client({ name: "flare-mcp-e2e-fdc", version: "1.0.0" });
    try {
      await remote.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      // The round reaches the DA Layer during the wait: the proof comes back ready, not as an error.
      da.publishAt = Date.now() + 3000;
      const ready = await remote.callTool({ name: "fdc_get_proof", arguments: { ...FAKE_REQUEST, roundId: String(da.round) } });
      assert.equal(ready.structuredContent?.status, "ready", ready.content?.[0]?.text);

      // A client that goes away during the wait leaves no further DA Layer calls.
      Object.assign(da, { publishAt: Infinity, calls: [] });
      await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        signal: AbortSignal.timeout(2000),
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "fdc_get_proof", arguments: { ...FAKE_REQUEST, roundId: String(da.round) } },
        }),
      }).catch(() => {});
      const gone = Date.now() + 500;
      await sleep(10_000);
      assert.ok(da.calls.length > 0, "the fake DA Layer saw no calls, so the check proves nothing");
      assert.equal(da.calls.filter((t) => t > gone).length, 0, "DA Layer calls kept coming after the client disconnected");
    } finally {
      await remote.close().catch(() => {});
      child.kill("SIGKILL");
      da.close();
    }
  });
});

describe("upstream failures", () => {
  it("a hung or non-JSON DA Layer and verifier come back as tool errors that name the service", async () => {
    // Under /html the fake answers 200 with an HTML page; under /hang it never answers.
    const fake = createHttpServer((req, res) => {
      req.resume();
      if (req.url.startsWith("/html/")) res.writeHead(200, { "Content-Type": "text/html" }).end("<html>502 Bad Gateway</html>");
    });
    await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${fake.address().port}`;
    const connect = async (path) => {
      const upstream = new Client({ name: "flare-mcp-e2e-upstream", version: "1.0.0" });
      const env = { ...process.env, NETWORK: "flare", FLARE_DA_LAYER_URL: `${base}/${path}`, FLARE_VERIFIER_URL: `${base}/${path}` };
      await upstream.connect(
        new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], cwd: root, env, stderr: "ignore" }),
      );
      return upstream;
    };
    const [html, hang] = await Promise.all([connect("html"), connect("hang")]);
    const feeds = { name: "ftso_get_anchor_feeds", arguments: { feeds: ["FLR/USD"] } };
    try {
      const anchor = await html.callTool(feeds);
      assert.equal(anchor.isError, true);
      assert.match(
        anchor.content[0].text,
        /DA Layer \/api\/v0\/ftso\/anchor-feeds-with-proof returned 200 with a body that is not JSON: <html>/,
      );

      const prepared = await html.callTool({
        name: "fdc_prepare_request",
        arguments: { attestationType: "XRPPayment", transactionId: "a".repeat(64) },
      });
      assert.equal(prepared.isError, true);
      assert.match(prepared.content[0].text, /Verifier \S+\/prepareRequest returned 200 with a body that is not JSON/);

      const start = Date.now();
      const hung = await hang.callTool(feeds);
      assert.equal(hung.isError, true);
      assert.match(hung.content[0].text, /DA Layer \S+ did not answer within 10 s/);
      assert.ok(Date.now() - start < 15_000, `a hung DA Layer held the call for ${Date.now() - start} ms`);
    } finally {
      await Promise.all([html.close().catch(() => {}), hang.close().catch(() => {})]);
      fake.closeAllConnections();
      fake.close();
    }
  });
});

describe("stdio", () => {
  it("a 2026 client (versionNegotiation auto) gets the 2026 protocol over stdio", async () => {
    const modern = new Client(
      { name: "flare-mcp-e2e-2026-stdio", version: "1.0.0" },
      { versionNegotiation: { mode: "auto", probe: { timeoutMs: 10_000 } } },
    );
    const env = { ...process.env, NETWORK: "flare" };
    try {
      await modern.connect(
        new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], cwd: root, env, stderr: "ignore" }),
      );
      assert.equal(modern.getProtocolEra(), "modern");
      assert.equal(modern.getNegotiatedProtocolVersion(), MODERN_VERSION);
      assert.ok(modern.getDiscoverResult()?.supportedVersions?.includes(MODERN_VERSION), "server/discover does not offer 2026-07-28");
      const feed = await modern.callTool({ name: "ftso_feed_id", arguments: { feed: "btc" } });
      assert.equal(feed.structuredContent?.name, "BTC/USD");
    } finally {
      await modern.close().catch(() => {});
    }
  });
});
