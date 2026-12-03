// Temporary: old (main) vs new (branch) Docker images, side by side. Deleted after the run.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer as createHttp } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const IMAGES = { old: { image: "flare-mcp:old", port: 3101, otlp: 4318 }, new: { image: "flare-mcp:new", port: 3102, otlp: 4319 } };
const ADDR = "0x000000000000000000000000000000000000dEaD";
const results = [];
const row = (section, check, old, neu, ok = true) => results.push({ section, check, old: String(old), new: String(neu), ok });

// ---------- OTLP/HTTP JSON sinks
const sinks = {};
const attr = (attrs = []) => Object.fromEntries(attrs.map((a) => [a.key, Object.values(a.value ?? {})[0]]));
for (const [name, { otlp }] of Object.entries(IMAGES)) {
  const sink = (sinks[name] = { spans: [], metrics: new Map(), requests: 0 });
  createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      sink.requests++;
      try {
        const j = JSON.parse(body);
        for (const rs of j.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) sink.spans.push({ name: s.name, attributes: attr(s.attributes), status: s.status?.code });
        for (const rm of j.resourceMetrics ?? [])
          for (const sm of rm.scopeMetrics ?? [])
            for (const m of sm.metrics ?? []) {
              const points = (m.histogram ?? m.sum ?? m.gauge)?.dataPoints ?? [];
              sink.metrics.set(m.name, points.map((p) => ({ attributes: attr(p.attributes), count: Number(p.count ?? p.asInt ?? p.asDouble ?? 0) })));
            }
      } catch {}
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  }).listen(otlp, "0.0.0.0");
}

// ---------- start containers
const run = promisify(execFile);
const memMiB = async (name) => {
  const { stdout } = await run("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", name]);
  const v = stdout.split("/")[0].trim();
  const n = parseFloat(v);
  return v.endsWith("GiB") ? n * 1024 : v.endsWith("KiB") ? n / 1024 : n;
};
for (const [name, c] of Object.entries(IMAGES)) {
  try { docker("rm", "-f", `cmp-${name}`); } catch {}
  const t = Date.now();
  docker("run", "-d", "--name", `cmp-${name}`, "--network", "host", "--memory", "384m", "-e", "HOST=127.0.0.1", "-e", `PORT=${c.port}`,
    "-e", "MCP_ALLOWED_ORIGINS=127.0.0.1", "-e", `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${c.otlp}`,
    "-e", "OTEL_EXPORTER_OTLP_PROTOCOL=http/json", "-e", "OTEL_METRIC_EXPORT_INTERVAL=2000", "-e", "OTEL_BSP_SCHEDULE_DELAY=500",
    "-e", `OTEL_SERVICE_NAME=flare-mcp-${name}`, c.image);
  for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${c.port}/health`).then((r) => r.ok, () => false)) break; await sleep(100); }
  c.startupMs = Date.now() - t;
}
await sleep(5000);
const idle = { old: await memMiB("cmp-old"), new: await memMiB("cmp-new") };
row("startup", "time to healthy /health (ms)", IMAGES.old.startupMs, IMAGES.new.startupMs);
row("startup", "idle memory (MiB)", idle.old.toFixed(1), idle.new.toFixed(1));
const size = (img) => (Number(docker("image", "inspect", img, "--format", "{{.Size}}")) / 1e6).toFixed(0);
row("startup", "image size (MB)", size("flare-mcp:old"), size("flare-mcp:new"));

// ---------- protocol
const base = (n) => `http://127.0.0.1:${IMAGES[n].port}`;
async function connect(n, auto) {
  const c = new Client({ name: auto ? "cmp-2026" : "cmp-2025", version: "1" }, auto ? { versionNegotiation: { mode: "auto" } } : {});
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base(n)}/mcp`)));
  return c;
}
const c25 = { old: await connect("old", false), new: await connect("new", false) };
const c26 = { old: await connect("old", true), new: await connect("new", true) };
row("protocol", "plain 2025 client: version", c25.old.getNegotiatedProtocolVersion(), c25.new.getNegotiatedProtocolVersion());
row("protocol", "2026 client (auto): era / version", `${c26.old.getProtocolEra()} ${c26.old.getNegotiatedProtocolVersion()}`, `${c26.new.getProtocolEra()} ${c26.new.getNegotiatedProtocolVersion()}`, c26.new.getProtocolEra() === "modern");
const d = c26.new.getDiscoverResult();
row("protocol", "server/discover cache hint", "n/a", `${d?.cacheScope} ${d?.ttlMs}ms`, d?.cacheScope === "public");
const lt = { old: await c25.old.listTools(), new: await c25.new.listTools() };
row("protocol", "tools/list: tools / same names+order", lt.old.tools.length, `${lt.new.tools.length} / ${isDeepStrictEqual(lt.old.tools.map((t) => t.name), lt.new.tools.map((t) => t.name))}`);
row("protocol", "tools with outputSchema", lt.old.tools.filter((t) => t.outputSchema).length, lt.new.tools.filter((t) => t.outputSchema).length);
row("protocol", "tools/list bytes", JSON.stringify(lt.old.tools).length, JSON.stringify(lt.new.tools).length);

// ---------- tool calls
const shape = (v) => (Array.isArray(v) ? (v.length ? [shape(v[0])] : []) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : v === null ? "null" : typeof v);
const call = async (client, name, args) => {
  try {
    const r = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    const text = r.content?.map((c) => c.text ?? "").join("") ?? "";
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { ok: !r.isError, text, json, structured: r.structuredContent };
  } catch (e) { return { ok: false, text: e.message }; }
};
const deterministic = [["ftso_feed_id", { feed: "btc" }], ["fassets_encode_minting_memo", { recipient: ADDR }], ["sa_decode_instruction", { data: "0x01000000000000000000000a000000000000000000000000000000000000dead" }], ["fdc_lookup_attestation_type", { attestationType: "Web2Json" }], ["registry_get_contract_address", { name: "WNat" }]];
const live = [["chain_get_status", {}], ["chain_get_block", {}], ["registry_list_contracts", { filter: "fdc" }], ["contract_explore", { contract: "WNat", readState: false }], ["contract_read", { contract: "WNat", function: "totalSupply" }], ["ftso_get_feeds", { feeds: ["FLR/USD", "BTC/USD"] }], ["ftso_lookup_feed", { feed: "XRP/USD" }], ["ftso_get_cross_rate", { base: "BTC", quote: "ETH" }], ["ftso_get_anchor_feeds", { feeds: ["FLR/USD"], verify: false }], ["ftso_list_feeds", { filter: "BTC" }], ["rng_get_random_number", {}], ["wnat_get_balance", { address: ADDR }], ["fassets_list", {}], ["fassets_get_info", {}], ["fassets_get_settings", {}], ["fassets_get_minting_info", {}], ["fassets_get_redemption_info", {}], ["fassets_get_core_vault_info", {}], ["fassets_get_balance", { address: ADDR }], ["fassets_list_agents", { limit: 3 }], ["fassets_get_redemption_queue", { pageSize: 3 }], ["fdc_get_round_status", {}], ["delegation_list_providers", { limit: 3 }], ["delegation_get_status", { address: ADDR }], ["rewards_get_state", { address: ADDR }], ["staking_get_stakes", { address: ADDR }], ["pchain_get_validators", { limit: 3 }], ["governance_list_proposals", { query: "inflation" }], ["docs_search", { query: "FTSO price feeds", limit: 3 }], ["sa_get_info", {}], ["fcc_get_info", { network: "coston2" }], ["fcc_list_extensions", { network: "coston2", limit: 3 }], ["fcc_get_extension", { network: "coston2", extensionId: "67458" }], ["wnat_build_wrap", { amount: "1" }], ["delegation_build_undelegate_all", {}]];
let same = 0, structuredOk = 0, diffs = [];
for (const [name, args] of [...deterministic, ...live]) {
  const [o, n] = await Promise.all([call(c25.old, name, args), call(c25.new, name, args)]);
  const det = deterministic.some(([d]) => d === name);
  const equal = o.ok && n.ok && (det ? isDeepStrictEqual(o.json, n.json) : isDeepStrictEqual(shape(o.json), shape(n.json)));
  if (equal) same++; else diffs.push(`${name}: old ${o.ok ? "ok" : "ERR " + o.text.slice(0, 70)} / new ${n.ok ? "ok" : "ERR " + n.text.slice(0, 70)}`);
  if (n.ok && isDeepStrictEqual(n.json, n.structured)) structuredOk++;
}
{
  const [o, n] = await Promise.all([call(c25.old, "docs_search", { query: "FTSO price feeds", limit: 3 }), call(c25.new, "docs_search", { query: "FTSO price feeds", limit: 3 })]);
  row("tools", "docs_search, warm retry", o.ok, n.ok && isDeepStrictEqual(o.json, n.json) ? "ok, identical" : n.ok);
}
const total = deterministic.length + live.length;
row("tools", `${total} calls: same result (exact or same structure)`, "-", `${same}/${total}`, same === total);
row("tools", "new: structuredContent equals text", "-", `${structuredOk}/${total}`);
const n26 = await call(c26.new, "ftso_feed_id", { feed: "eth" });
row("tools", "2026 client tool call", (await call(c26.old, "ftso_feed_id", { feed: "eth" })).ok, n26.ok && n26.structured?.name === "ETH/USD");

// ---------- errors
const post = (n, body, headers = {}, path = "/mcp") => fetch(`${base(n)}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", ...headers }, body }).then((r) => r.status, (e) => e.cause?.code ?? e.message);
const both = async (fn) => [await fn("old"), await fn("new")];
const rpc = (method, params = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const err = async (label, fn) => { const [o, n] = await both(fn); row("errors", label, o, n); };
await err("invalid tool input", async (n) => (await call(c25[n], "ftso_feed_id", { feed: "" })).ok ? "accepted" : "rejected");
await err("unknown tool", async (n) => (await call(c25[n], "no_such_tool", {})).text.slice(0, 30));
await err("tool error (unknown contract)", async (n) => (await call(c25[n], "registry_get_contract_address", { name: "Nope" })).ok ? "ok" : "tool error");
await err("old alias get_network_info", async (n) => (await call(c25[n], "get_network_info", {})).ok ? "works" : "not found");
await err("body over 1 MiB", (n) => post(n, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(1024 * 1024 + 10) } })));
await err("body 20 MB", (n) => post(n, "x".repeat(20 * 1024 * 1024)));
await err("invalid JSON", (n) => post(n, "{x"));
await err("GET /mcp (no html)", (n) => fetch(`${base(n)}/mcp`).then((r) => r.status));
await err("DELETE /mcp", (n) => fetch(`${base(n)}/mcp`, { method: "DELETE" }).then((r) => r.status));
await err("POST /unknown", (n) => post(n, rpc("tools/list"), {}, "/unknown"));
await err("foreign Origin", (n) => post(n, rpc("tools/list"), { Origin: "https://evil.example" }));
await err("2026 Mcp-Name mismatch", (n) => post(n, rpc("tools/call", { name: "ftso_feed_id", arguments: { feed: "btc" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "x", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } }), { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "other" }));
await err("health still OK after errors", (n) => fetch(`${base(n)}/health`).then((r) => r.status));
for (const c of [...Object.values(c25), ...Object.values(c26)]) await c.close();

// ---------- load + memory
const ENV26 = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "load", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
const work = [
  [rpc("tools/call", { name: "ftso_feed_id", arguments: { feed: "btc" } }), {}],
  [rpc("tools/call", { name: "fassets_encode_minting_memo", arguments: { recipient: ADDR } }), {}],
  [rpc("tools/list"), {}],
];
const work26 = [[rpc("tools/call", { name: "ftso_feed_id", arguments: { feed: "btc" }, _meta: ENV26 }), { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "ftso_feed_id" }]];
async function load(n, total, items) {
  const lat = []; let errors = 0, i = 0, peak = 0;
  let sampling = true;
  const sampler = (async () => { while (sampling) { peak = Math.max(peak, await memMiB(`cmp-${n}`).catch(() => 0)); } })();
  const t = Date.now();
  await Promise.all(Array.from({ length: 25 }, async () => {
    while (i < total) {
      const [body, headers] = items[i++ % items.length];
      const s = performance.now();
      const st = await post(n, body, headers).catch(() => 0);
      lat.push(performance.now() - s);
      if (st !== 200) errors++;
    }
  }));
  sampling = false;
  await sampler;
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.floor(q * (lat.length - 1))].toFixed(1);
  return { rps: (total / ((Date.now() - t) / 1000)).toFixed(0), p50: p(0.5), p95: p(0.95), p99: p(0.99), errors, peak };
}
const after = { old: [], new: [] };
for (let round = 1; round <= 5; round++) {
  for (const n of ["old", "new"]) {
    const r = await load(n, 2000, work);
    await sleep(10000);
    after[n].push(await memMiB(`cmp-${n}`));
    results.push({ section: "load", check: `round ${round} (2025, 2000 req, c=25): req/s | p50/p95/p99 ms | errors | peak MiB`, [n]: `${r.rps} | ${r.p50}/${r.p95}/${r.p99} | ${r.errors} | ${r.peak.toFixed(0)}`, ok: r.errors === 0 });
  }
}
const merged = [];
for (const r of results) {
  const prev = merged.find((m) => m.section === r.section && m.check === r.check);
  if (prev) Object.assign(prev, Object.fromEntries(Object.entries(r).filter(([k]) => k === "old" || k === "new")), { ok: prev.ok && r.ok });
  else merged.push({ ...r });
}
results.length = 0; results.push(...merged);
row("load", "memory after each round, settled (MiB)", after.old.map((m) => m.toFixed(0)).join(" → "), after.new.map((m) => m.toFixed(0)).join(" → "));
const r26 = await load("new", 2000, work26);
row("load", "2026 tools/call (2000 req, c=25): req/s | p50/p95/p99 | errors | peak MiB", "n/a", `${r26.rps} | ${r26.p50}/${r26.p95}/${r26.p99} | ${r26.errors} | ${r26.peak.toFixed(0)}`, r26.errors === 0);
const oom = (n) => docker("inspect", `cmp-${n}`, "--format", "{{.State.OOMKilled}} restarts={{.RestartCount}} running={{.State.Running}}");
row("load", "under 384 MiB limit: OOM-killed / restarts / running", oom("old"), oom("new"), oom("new").startsWith("false"));

// ---------- telemetry
await sleep(6000);
for (const n of ["old", "new"]) sinks[n].spanNames = new Set(sinks[n].spans.map((s) => s.name));
const toolSpans = (n) => sinks[n].spans.filter((s) => s.name.startsWith("tools/call"));
row("telemetry", "OTLP export requests received", sinks.old.requests, sinks.new.requests, sinks.new.requests > 0);
row("telemetry", "tool spans", toolSpans("old").length, toolSpans("new").length);
row("telemetry", "tool spans with mcp.protocol.version", toolSpans("old").filter((s) => s.attributes["mcp.protocol.version"]).length, `${toolSpans("new").filter((s) => s.attributes["mcp.protocol.version"]).length} (${[...new Set(toolSpans("new").map((s) => s.attributes["mcp.protocol.version"]))].join(", ")})`);
row("telemetry", "tool span error.type values", [...new Set(toolSpans("old").map((s) => s.attributes["error.type"]).filter(Boolean))].join(", ") || "-", [...new Set(toolSpans("new").map((s) => s.attributes["error.type"]).filter(Boolean))].join(", ") || "-");
const dur = (n) => sinks[n].metrics.get("mcp.server.operation.duration") ?? [];
row("telemetry", "operation.duration methods", [...new Set(dur("old").map((p) => p.attributes["mcp.method.name"]))].join(", "), [...new Set(dur("new").map((p) => p.attributes["mcp.method.name"]))].join(", "));
const sess = (n) => (sinks[n].metrics.get("mcp.sessions") ?? []).map((p) => `${p.attributes.client}=${p.count}`).join(", ");
row("telemetry", "mcp.sessions by client", sess("old") || "-", sess("new") || "-");
row("telemetry", "other metric names", [...sinks.old.metrics.keys()].filter((k) => !k.startsWith("mcp.")).length, [...sinks.new.metrics.keys()].filter((k) => !k.startsWith("mcp.")).length);

// ---------- shutdown
for (const n of ["old", "new"]) {
  const t = Date.now();
  await run("docker", ["stop", "-t", "10", `cmp-${n}`]);
  IMAGES[n].stopMs = Date.now() - t;
  IMAGES[n].exit = docker("inspect", `cmp-${n}`, "--format", "{{.State.ExitCode}}");
  docker("rm", `cmp-${n}`);
}
row("shutdown", "docker stop: ms / exit code", `${IMAGES.old.stopMs} / ${IMAGES.old.exit}`, `${IMAGES.new.stopMs} / ${IMAGES.new.exit}`, IMAGES.new.exit === "0");

// ---------- report
let section;
for (const r of results) {
  if (r.section !== section) console.log(`\n## ${(section = r.section)}`);
  console.log(`${r.ok ? " " : "!"} ${r.check}\n     old: ${r.old}\n     new: ${r.new}`);
}
if (diffs.length) console.log("\ndifferences:\n  " + diffs.join("\n  "));
process.exit(0);
