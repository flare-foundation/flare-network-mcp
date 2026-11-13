/**
 * Headless MCP Inspector checks for merge-request CI.
 *
 * Catalog (initialize, tools/list --strict, resources, prompts), one call per
 * read-only tool against live networks, value checks on stable identities
 * (AssetManagerFXRP, WNat, FLR/USD, FXRP payment math), rejected calls that must
 * fail with a known message, then HTTP /health and tools/list.
 * Write tools are listed and not called. execute=true is never sent.
 *
 * Requires `pnpm run build` first (the server under test is dist/index.js).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters } from "viem";
import { FLARE_CONTRACT_REGISTRY } from "../dist/config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const inspector = fileURLToPath(new URL("../node_modules/@modelcontextprotocol/inspector/clients/launcher/build/index.js", import.meta.url));
const fixtures = JSON.parse(readFileSync(new URL("./inspector-fixtures.json", import.meta.url), "utf8"));

const ACCOUNT = FLARE_CONTRACT_REGISTRY;
const XRPL_ADDRESS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const CALL_TIMEOUT_MS = 180_000;
const REDEMPTION_EVENT =
  "RedemptionRequested(address indexed agentVault, address indexed redeemer, uint256 indexed requestId, string paymentAddress, uint256 valueUBA, uint256 feeUBA, uint256 firstUnderlyingBlock, uint256 lastUnderlyingBlock, uint256 lastUnderlyingTimestamp, bytes32 paymentReference, address executor, uint256 executorFeeNatWei)";
/** keccak256 of TeeInstructionsSent(...). Used only to find a recent coston2 tx; the fixture covers an empty window. */
const TEE_INSTRUCTIONS_TOPIC = "0xf770e69a9fc05b7180797556ec4cedb6108ce2c56ffa76c84aa087efeb5e6963";

const WEB2_ABI = {
  components: [
    { internalType: "string", name: "title", type: "string" },
    { internalType: "uint256", name: "id", type: "uint256" },
  ],
  name: "dto",
  type: "tuple",
};

const called = new Set();

function fail(message) {
  throw new Error(message);
}

function inspectorArgs({ method, tool, args, uri, prompt, strict, url }) {
  const flags = ["--cli", "--protocol-era", "auto", "--stored-auth-only", "--quiet", "--format", "json", "--method", method];
  if (strict) flags.push("--strict");
  if (tool) {
    if (args && Object.hasOwn(args, "execute")) fail(`${tool} must not set execute`);
    flags.push("--tool-name", tool, "--tool-args-json", JSON.stringify(args ?? {}));
  }
  if (uri) flags.push("--uri", uri);
  if (prompt) flags.push("--prompt-name", prompt);
  if (url) return [...flags, "--transport", "http", url];
  return [...flags, "-e", "NETWORK=flare", "node", "dist/index.js"];
}

function runInspector(spec, timeoutMs) {
  const args = inspectorArgs(spec);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [inspector, ...args], { cwd: root });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: 124, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function invoke(spec) {
  let result = await runInspector(spec, CALL_TIMEOUT_MS);
  if (result.code === 4) result = await runInspector(spec, CALL_TIMEOUT_MS);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 1200);
    fail(`${spec.tool ?? spec.method} failed (exit ${result.code}): ${detail}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    fail(`${spec.tool ?? spec.method} did not return JSON: ${result.stdout.slice(0, 400)}`);
  }
}

function unwrap(envelope, label) {
  const result = envelope.result ?? envelope;
  if (result.isError) {
    const text = (result.content ?? []).map((part) => part.text).join("\n");
    fail(`${label}: ${text || "tool error"}`);
  }
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (text === undefined) return result;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function tool(name, args) {
  called.add(name);
  return unwrap(await invoke({ method: "tools/call", tool: name, args }), name);
}

function must(value, message) {
  if (value === undefined || value === null || value === "") fail(message);
  return value;
}

function sameAddress(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

function expect(condition, message) {
  if (!condition) fail(message);
}

/** 1 FXRP is 10^6 base units. A transfer of "1" encodes value 1000000; a net mint of "10" encodes 10000000. */
const FXRP_UNIT = 1_000_000n;

async function expectError(name, args, pattern) {
  let result = await runInspector({ method: "tools/call", tool: name, args }, CALL_TIMEOUT_MS);
  if (result.code === 4) result = await runInspector({ method: "tools/call", tool: name, args }, CALL_TIMEOUT_MS);
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.code === 0) fail(`${name} should have failed: ${text.slice(0, 400)}`);
  if (result.code !== 5) fail(`${name} failed (exit ${result.code}): ${text.slice(0, 400)}`);
  if (!pattern.test(text)) fail(`${name} error did not match ${pattern}: ${text.slice(0, 500)}`);
}

function assertFxrpTransfer(decoded, label) {
  expect(decoded?.instruction === "fxrp_transfer", `${label} instruction is ${decoded?.instruction}`);
  expect(sameAddress(decoded?.recipient, ACCOUNT), `${label} recipient is ${decoded?.recipient}`);
  expect(String(decoded?.value) === String(FXRP_UNIT), `${label} value is ${decoded?.value}`);
}

function pChainAddress(owner) {
  if (typeof owner === "string" && owner.startsWith("P-")) return owner;
  if (owner && Array.isArray(owner.addresses)) return owner.addresses.find((address) => String(address).startsWith("P-"));
  return undefined;
}

async function catalog() {
  const initialized = unwrap(await invoke({ method: "initialize" }), "initialize");
  if (initialized.serverInfo?.name !== "flare-mcp") fail(`initialize serverInfo.name is ${initialized.serverInfo?.name}`);

  const listed = unwrap(await invoke({ method: "tools/list", strict: true }), "tools/list");
  const tools = listed.tools ?? [];
  if (!tools.length) fail("tools/list returned no tools");
  for (const entry of tools) {
    if (typeof entry.annotations?.readOnlyHint !== "boolean") fail(`${entry.name} is missing a boolean readOnlyHint`);
  }
  const reads = tools.filter((entry) => entry.annotations.readOnlyHint).map((entry) => entry.name);
  const writes = tools.filter((entry) => !entry.annotations.readOnlyHint).map((entry) => entry.name);
  if (!writes.length) fail("expected write tools to be listed");

  const planned = steps.map(([name]) => name);
  const missing = reads.filter((name) => !planned.includes(name));
  const extra = planned.filter((name) => !reads.includes(name));
  if (missing.length || extra.length || new Set(planned).size !== planned.length) {
    fail(`read-tool coverage mismatch. missing: ${missing.join(", ") || "none"}. extra: ${extra.join(", ") || "none"}`);
  }
  console.error(`catalog: ${reads.length} read tools, ${writes.length} write tools (not called)`);

  const resources = unwrap(await invoke({ method: "resources/list" }), "resources/list");
  const uris = new Set((resources.resources ?? []).map((resource) => resource.uri));
  for (const uri of ["networks://index", "contracts://flare", "feeds://flare", "fdc://attestation-types", "proposals://index", "fdc://attestation-types/Web2Json"]) {
    if (!uris.has(uri)) fail(`resources/list is missing ${uri}`);
  }
  for (const uri of ["networks://index", "fdc://attestation-types/Web2Json"]) {
    const read = unwrap(await invoke({ method: "resources/read", uri }), `resources/read ${uri}`);
    const text = read.contents?.[0]?.text;
    if (!text) fail(`resources/read ${uri} returned no text`);
    JSON.parse(text);
  }

  const prompts = unwrap(await invoke({ method: "prompts/list" }), "prompts/list");
  const names = new Set((prompts.prompts ?? []).map((prompt) => prompt.name));
  for (const name of ["mint-fxrp", "redeem-fxrp", "fdc-attest-web2json", "delegate-and-claim", "choose-validator"]) {
    if (!names.has(name)) fail(`prompts/list is missing ${name}`);
  }
  const prompt = unwrap(await invoke({ method: "prompts/get", prompt: "mint-fxrp" }), "prompts/get");
  if (!prompt.messages?.length) fail("prompts/get mint-fxrp returned no messages");
}

const ctx = {};

const steps = [
  ["network_get_info", async () => {
    const rows = await tool("network_get_info");
    const flare = (Array.isArray(rows) ? rows : [rows]).find((row) => row.network === "flare");
    expect(flare?.chainId === 14 && flare.nativeCurrency === "FLR" && flare.testnet === false, `network_get_info flare is ${JSON.stringify(flare)}`);
  }],
  ["registry_list_contracts", async () => {
    const listed = await tool("registry_list_contracts");
    expect(sameAddress(listed.registry, FLARE_CONTRACT_REGISTRY), `registry is ${listed.registry}`);
    const row = (listed.contracts ?? []).find((contract) => contract.name === "AssetManagerFXRP");
    expect(sameAddress(row?.address, fixtures.assetManagerFxrp), `registry list AssetManagerFXRP is ${row?.address}`);
  }],
  ["registry_get_contract_address", async () => {
    const wnat = await tool("registry_get_contract_address", { name: "WNat" });
    expect(wnat.network === "flare" && wnat.name === "WNat", `WNat lookup is ${JSON.stringify(wnat)}`);
    ctx.wnat = must(wnat.address, "WNat address missing");
    const assetManager = await tool("registry_get_contract_address", { name: "AssetManagerFXRP" });
    expect(assetManager.network === "flare" && assetManager.name === "AssetManagerFXRP", `AssetManagerFXRP lookup is ${JSON.stringify(assetManager)}`);
    expect(sameAddress(assetManager.address, fixtures.assetManagerFxrp), `AssetManagerFXRP is ${assetManager.address}, expected ${fixtures.assetManagerFxrp}`);
  }],
  ["chain_get_status", async () => tool("chain_get_status")],
  ["chain_get_block", async () => {
    const block = await tool("chain_get_block", { limit: 5 });
    const tx = (block.transactions ?? []).find((item) => typeof item === "string" && item.startsWith("0x"));
    ctx.txHash = tx ?? fixtures.flareTransactionHash;
    must(ctx.txHash, "no transaction hash from chain_get_block or the fixture");
  }],
  ["chain_get_transaction", async () => tool("chain_get_transaction", { hash: ctx.txHash })],
  ["chain_get_logs", async () => tool("chain_get_logs", {
    address: "WNat",
    event: "Transfer(address indexed from, address indexed to, uint256 value)",
    blocks: 30,
    limit: 5,
  })],
  ["contract_explore", async () => {
    ctx.explore = await tool("contract_explore", { contract: "WNat", maxReads: 5 });
  }],
  ["contract_read", async () => {
    const signature = (ctx.explore.functions?.read ?? []).map(String).find((line) => /^\w+\(\)/.test(line));
    const name = signature?.match(/^(\w+)\(\)/)?.[1];
    const read = await tool("contract_read", { contract: "WNat", function: must(name, "contract_explore returned no no-argument view") });
    const symbol = name === "symbol" ? read : await tool("contract_read", { contract: "WNat", function: "symbol" });
    expect(symbol.result === "WFLR", `WNat symbol() is ${symbol.result}`);
  }],
  ["fassets_list", async () => {
    const listed = await tool("fassets_list");
    const fxrp = (listed.fassets ?? []).find((row) => row.symbol === "FXRP");
    expect(fxrp, "fassets_list has no FXRP");
    expect(sameAddress(fxrp.assetManager, fixtures.assetManagerFxrp), `fassets_list assetManager is ${fxrp.assetManager}`);
    expect(sameAddress(fxrp.fAsset, fixtures.fAssetFxrp), `fassets_list fAsset is ${fxrp.fAsset}`);
    expect(fxrp.decimals === 6, `fassets_list FXRP decimals is ${fxrp.decimals}`);
    ctx.fAsset = fxrp.fAsset;
  }],
  ["fassets_get_info", async () => {
    const info = await tool("fassets_get_info");
    expect(info.symbol === "FXRP" && info.decimals === 6 && info.underlying?.symbol === "XRP", `fassets_get_info identity is ${info.symbol} ${info.decimals} ${info.underlying?.symbol}`);
    expect(sameAddress(info.assetManager, fixtures.assetManagerFxrp), `fassets_get_info assetManager is ${info.assetManager}`);
    expect(sameAddress(info.fAsset, ctx.fAsset), `fassets_get_info fAsset is ${info.fAsset}`);
    const symbol = await tool("contract_read", { contract: info.fAsset, function: "symbol" });
    expect(symbol.result === "FXRP", `FXRP token symbol() is ${symbol.result}`);
  }],
  ["fassets_get_settings", async () => tool("fassets_get_settings")],
  ["fassets_get_collateral_types", async () => tool("fassets_get_collateral_types")],
  ["fassets_list_agents", async () => {
    const listed = await tool("fassets_list_agents", { limit: 1 });
    ctx.agent = must(listed.agents?.[0]?.agentVault, "fassets_list_agents returned no agent vault");
  }],
  ["fassets_get_agent_info", async () => tool("fassets_get_agent_info", { agentVault: ctx.agent })],
  ["fassets_get_minting_info", async () => tool("fassets_get_minting_info")],
  ["fassets_prepare_minting_payment", async () => {
    const payment = await tool("fassets_prepare_minting_payment", { recipient: ACCOUNT, netAmount: "10" });
    const minted = BigInt(payment.split?.minted?.raw ?? "0");
    const fee = BigInt(payment.split?.mintingFee?.raw ?? "0") + BigInt(payment.split?.executorFee?.raw ?? "0");
    const gross = BigInt(payment.payment?.amount?.raw ?? "0");
    expect(minted === 10n * FXRP_UNIT && payment.split?.minted?.formatted === "10 FXRP", `minted is ${payment.split?.minted?.formatted} (${minted})`);
    expect(gross === minted + fee, `gross ${gross} is not minted ${minted} plus fee ${fee}`);
    ctx.mintDestination = must(payment.payment?.destination, "mint payment has no destination");
  }],
  ["fassets_encode_minting_memo", async () => tool("fassets_encode_minting_memo", { recipient: ACCOUNT })],
  ["fassets_get_minting_status", async () => tool("fassets_get_minting_status", { transactionId: `0x${"00".repeat(32)}` })],
  ["fassets_get_minting_tags", async () => tool("fassets_get_minting_tags")],
  ["fassets_get_collateral_reservation", async () => tool("fassets_get_collateral_reservation", { lots: 1 })],
  ["fassets_get_redemption_info", async () => tool("fassets_get_redemption_info")],
  ["fassets_get_redemption_queue", async () => tool("fassets_get_redemption_queue", { pageSize: 1 })],
  ["fassets_get_core_vault_info", async () => {
    const vault = await tool("fassets_get_core_vault_info");
    expect(vault.coreVaultUnderlyingAddress === ctx.mintDestination, `core vault ${vault.coreVaultUnderlyingAddress} != mint destination ${ctx.mintDestination}`);
  }],
  ["fassets_get_balance", async () => tool("fassets_get_balance", { address: ACCOUNT })],
  ["fassets_get_redemption_request", async () => {
    const logs = await tool("chain_get_logs", {
      address: "AssetManagerFXRP",
      event: REDEMPTION_EVENT,
      blocks: 3000,
      limit: 1,
    });
    const discovered = logs.logs?.[0]?.args?.requestId;
    const redemptionRequestId = discovered ?? fixtures.redemptionRequestId;
    await tool("fassets_get_redemption_request", { redemptionRequestId: must(redemptionRequestId, "no redemption request id") });
  }],
  ["fdc_lookup_attestation_type", async () => tool("fdc_lookup_attestation_type")],
  ["fdc_get_round_status", async () => tool("fdc_get_round_status")],
  ["fdc_prepare_request", async () => {
    const prepared = await tool("fdc_prepare_request", { attestationType: "AddressValidity", address: XRPL_ADDRESS });
    if (!String(prepared.abiEncodedRequest ?? "").startsWith("0x")) fail("fdc_prepare_request returned no abiEncodedRequest");
  }],
  ["fdc_prepare_evm_transaction", async () => {
    const prepared = await tool("fdc_prepare_evm_transaction", { transactionHash: ctx.txHash, requiredConfirmations: 0 });
    if (!String(prepared.abiEncodedRequest ?? "").startsWith("0x")) fail("fdc_prepare_evm_transaction returned no abiEncodedRequest");
  }],
  ["fdc_prepare_web2json", async () => {
    // Mainnet Web2Json only accepts the Ignite source, which the server does not use.
    // Coston2 accepts PublicWeb2, so a public URL prepares there.
    const prepared = await tool("fdc_prepare_web2json", {
      network: "coston2",
      url: "https://jsonplaceholder.typicode.com/todos/1",
      postProcessJq: "{title: .title, id: (.id | tonumber)}",
      abiSignature: WEB2_ABI,
    });
    if (!String(prepared.abiEncodedRequest ?? "").startsWith("0x")) fail("fdc_prepare_web2json returned no abiEncodedRequest");
  }],
  ["fdc_decode_web2json", async () => {
    const abiEncodedData = encodeAbiParameters([WEB2_ABI], [{ title: "flare", id: 1n }]);
    const decoded = await tool("fdc_decode_web2json", { abiEncodedData, abiSignature: WEB2_ABI });
    expect(decoded.decoded?.title === "flare" && String(decoded.decoded?.id) === "1", `decoded web2json is ${JSON.stringify(decoded.decoded)}`);
  }],
  ["fdc_get_proof", async () => {
    const proof = await tool("fdc_get_proof", {
      attestationType: fixtures.fdc.attestationType,
      abiEncodedRequest: fixtures.fdc.abiEncodedRequest,
      roundId: fixtures.fdc.roundId,
      timeoutSeconds: 0,
    });
    if (proof.status !== "ready") fail(`fdc_get_proof status is ${proof.status}`);
  }],
  ["fdc_verify_proof", async () => {
    const verified = await tool("fdc_verify_proof", { attestationType: fixtures.fdc.attestationType, proof: fixtures.fdc.proof });
    if (verified.valid !== true) fail("fdc_verify_proof did not report valid");
  }],
  ["ftso_list_feeds", async () => tool("ftso_list_feeds")],
  ["ftso_feed_id", async () => {
    ctx.feed = await tool("ftso_feed_id", { feed: "FLR/USD" });
    expect(ctx.feed.name === "FLR/USD" && String(ctx.feed.feedId).startsWith("0x"), `ftso_feed_id is ${JSON.stringify(ctx.feed)}`);
  }],
  ["ftso_lookup_feed", async () => {
    const looked = await tool("ftso_lookup_feed", { feed: "FLR/USD" });
    expect(String(looked.feedId).toLowerCase() === String(ctx.feed.feedId).toLowerCase(), `ftso_lookup_feed id ${looked.feedId} != ${ctx.feed.feedId}`);
  }],
  ["ftso_get_feeds", async () => {
    const feeds = await tool("ftso_get_feeds", { feeds: ["FLR/USD"] });
    const row = feeds.feeds?.[0];
    expect(String(row?.feedId).toLowerCase() === String(ctx.feed.feedId).toLowerCase(), `ftso_get_feeds id ${row?.feedId} != ${ctx.feed.feedId}`);
    expect(Number(row?.price) > 0, `FLR/USD price is ${row?.price}`);
  }],
  ["ftso_get_cross_rate", async () => tool("ftso_get_cross_rate", { base: "BTC", quote: "ETH" })],
  ["ftso_get_anchor_feeds", async () => tool("ftso_get_anchor_feeds", { feeds: ["FLR/USD"] })],
  ["ftso_get_volatility_incentive", async () => tool("ftso_get_volatility_incentive")],
  ["rng_get_random_number", async () => tool("rng_get_random_number")],
  ["sa_get_info", async () => tool("sa_get_info")],
  ["sa_get_account", async () => tool("sa_get_account", { address: ACCOUNT })],
  ["sa_encode_instruction", async () => {
    const encoded = await tool("sa_encode_instruction", { instruction: "fxrp_transfer", amount: "1", recipient: ACCOUNT });
    ctx.instruction = must(encoded.paymentReference, "sa_encode_instruction returned no paymentReference");
    assertFxrpTransfer(encoded.decoded, "sa_encode_instruction");
  }],
  ["sa_decode_instruction", async () => {
    assertFxrpTransfer(await tool("sa_decode_instruction", { data: ctx.instruction }), "sa_decode_instruction");
  }],
  ["sa_build_custom_instruction", async () => tool("sa_build_custom_instruction", {
    xrplAddress: XRPL_ADDRESS,
    calls: [{ target: ctx.wnat, signature: "symbol() view returns (string)" }],
  })],
  ["sa_build_recovery_instruction", async () => tool("sa_build_recovery_instruction", { xrplAddress: XRPL_ADDRESS, kind: "fast_forward_nonce" })],
  ["sa_check_transaction", async () => tool("sa_check_transaction", { transactionId: `0x${"00".repeat(32)}` })],
  ["wnat_get_balance", async () => {
    const balance = await tool("wnat_get_balance", { address: ACCOUNT });
    expect(sameAddress(balance.wNat, ctx.wnat), `wnat_get_balance wNat is ${balance.wNat}, registry is ${ctx.wnat}`);
    expect(String(balance.wrapped?.formatted).endsWith(" WFLR"), `wrapped balance is ${balance.wrapped?.formatted}`);
  }],
  ["delegation_list_providers", async () => tool("delegation_list_providers", { limit: 1 })],
  ["delegation_get_status", async () => tool("delegation_get_status", { address: ACCOUNT })],
  ["rewards_get_state", async () => tool("rewards_get_state", { address: ACCOUNT })],
  ["staking_get_stakes", async () => tool("staking_get_stakes", { address: ACCOUNT })],
  ["pchain_get_validators", async () => {
    const listed = await tool("pchain_get_validators", { limit: 1 });
    ctx.nodeId = must(listed.validators?.[0]?.nodeId, "pchain_get_validators returned no node");
  }],
  ["pchain_get_validator", async () => {
    const validator = await tool("pchain_get_validator", { nodeId: ctx.nodeId, delegatorLimit: 1 });
    ctx.pAddress = pChainAddress(validator.validationRewardOwner) ?? pChainAddress(validator.delegators?.[0]?.rewardOwner);
    must(ctx.pAddress, "pchain_get_validator returned no P-chain address");
  }],
  ["pchain_get_balance", async () => tool("pchain_get_balance", { addresses: [ctx.pAddress] })],
  ["governance_list_proposals", async () => {
    const listed = await tool("governance_list_proposals", { series: "FIP" });
    ctx.proposalId = must(listed.proposals?.[0]?.id, "governance_list_proposals returned no proposal");
  }],
  ["governance_get_proposal", async () => tool("governance_get_proposal", { id: ctx.proposalId })],
  ["docs_search", async () => {
    const found = await tool("docs_search", { query: "FTSO", limit: 1 });
    ctx.docUrl = must(found.results?.[0]?.url, "docs_search returned no page");
  }],
  ["docs_fetch", async () => tool("docs_fetch", { url: ctx.docUrl })],
  ["fcc_get_info", async () => tool("fcc_get_info")],
  ["fcc_list_extensions", async () => {
    const listed = await tool("fcc_list_extensions", { limit: 5 });
    ctx.extensionId = must(listed.extensions?.[0]?.extensionId, "fcc_list_extensions returned no extension");
  }],
  ["fcc_get_extension", async () => tool("fcc_get_extension", { extensionId: ctx.extensionId })],
  ["fcc_list_tee_machines", async () => {
    const listed = await tool("fcc_list_tee_machines", { limit: 1 });
    ctx.teeId = must(listed.machines?.[0]?.teeId, "fcc_list_tee_machines returned no machine");
  }],
  ["fcc_get_tee_machine", async () => tool("fcc_get_tee_machine", { teeId: ctx.teeId })],
  ["fcc_get_operation_fee", async () => tool("fcc_get_operation_fee", { opType: "GREETING", opCommand: "SAY_HELLO" })],
  ["fcc_get_instruction", async () => {
    const logs = await tool("chain_get_logs", {
      network: "coston2",
      address: "FlareTeeManager",
      topics: [TEE_INSTRUCTIONS_TOPIC],
      blocks: 3000,
      limit: 1,
      decode: false,
    });
    const txHash = logs.logs?.[0]?.transactionHash ?? fixtures.fccInstructionTx;
    await tool("fcc_get_instruction", { txHash: must(txHash, "no FCC instruction transaction"), fetchResult: false });
  }],
];

/** Calls that must fail, with a stable phrase from the tool error. A success here fails the run. */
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
  ["governance_get_proposal", { id: "nope" }, /Invalid proposal id/],
  ["sa_encode_instruction", { instruction: "fxrp_transfer", amount: "1" }, /fxrp_transfer needs recipient/],
  ["fcc_get_info", { network: "flare" }, /FCC is not deployed on flare/],
];

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function httpCheck() {
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: root,
    env: { ...process.env, MCP_TRANSPORT: "http", HOST: "127.0.0.1", PORT: String(port), NETWORK: "flare" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 15_000;
    let health;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) fail(`HTTP server exited ${child.exitCode}: ${stderr.slice(0, 500)}`);
      try {
        const response = await fetch(`${url}/health`);
        health = { status: response.status, body: await response.json() };
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    if (!health || health.status !== 200 || health.body?.status !== "ok") fail(`GET /health failed: ${JSON.stringify(health)}`);
    unwrap(await invoke({ method: "tools/list", strict: true, url: `${url}/mcp` }), "http tools/list");
    console.error(`http: /health 200 and tools/list --strict on :${port}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

try {
  await catalog();
  for (const [name, run] of steps) {
    const started = Date.now();
    process.stderr.write(`${name} ... `);
    await run();
    if (!called.has(name)) fail(`${name} did not record a call`);
    console.error(`ok ${Date.now() - started}ms`);
  }
  const planned = new Set(steps.map(([name]) => name));
  const uncalled = [...planned].filter((name) => !called.has(name));
  if (uncalled.length) fail(`read tools not called: ${uncalled.join(", ")}`);
  for (const [name, args, pattern] of rejections) {
    const started = Date.now();
    process.stderr.write(`reject ${name} ... `);
    await expectError(name, args, pattern);
    console.error(`ok ${Date.now() - started}ms`);
  }
  await httpCheck();
  console.error(`inspector checks passed (${steps.length} read tools, ${rejections.length} rejected calls)`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
