// Abuse guards: the per-IP rate limit (src/server/http.ts), docs fetches that stay on the docs origin and never
// follow a redirect (src/protocols/docs.ts), internal hosts and addresses for the FCC TEE proxy (src/core/net.ts,
// src/protocols/fcc.ts, with node:dns/promises mocked), and the mcp.blocked counter (recordBlocked). No network.
// Run after `pnpm run build`, with --experimental-test-module-mocks (the test:unit script passes it).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it, mock } from "node:test";
import { metrics } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";

// Read at import, so set before loading the build. The meter provider must exist before metrics.js creates its meter.
Object.assign(process.env, { HOST: "127.0.0.1", PORT: "0", MCP_RATE_LIMIT_PER_MINUTE: "3" });
const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
const { fetchDoc, fetchDocFile } = await import("../dist/protocols/docs.js");
const { isNonPublicHost, normalizeHost } = await import("../dist/core/net.js");

// DNS for the TEE proxy. fcc.ts imports resolve4/resolve6 by name, which dns.setServers does not redirect, so mock the module.
const zone = {
  "rebind.example.com": { A: ["10.105.12.187"] },
  "metadata.example.com": { A: ["169.254.169.254"] },
  "loopback6.example.com": { AAAA: ["::1"] },
  "mapped6.example.com": { AAAA: ["::ffff:10.0.0.1"] },
  "ula6.example.com": { AAAA: ["fd00::1"] },
  "mixed.example.com": { A: ["1.1.1.1", "10.0.0.1"] },
  "dual.example.com": { A: ["1.1.1.1"], AAAA: ["fe80::1"] },
  "empty.example.com": {},
};
const lookups = [];
const answer = (type) => async (host) => {
  lookups.push(host);
  const records = zone[host];
  if (!records) throw Object.assign(new Error(`queryA ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  if (!records[type]) throw Object.assign(new Error(`queryA ENODATA ${host}`), { code: "ENODATA" });
  return records[type];
};
mock.module("node:dns/promises", { exports: { resolve4: answer("A"), resolve6: answer("AAAA") } });
const { fetchProxy } = await import("../dist/protocols/fcc.js");

/** Cumulative mcp.blocked count for one reason. */
async function blockedCount(reason) {
  await reader.forceFlush();
  const metric = exporter
    .getMetrics()
    .at(-1)
    ?.scopeMetrics.flatMap((s) => s.metrics)
    .find((m) => m.descriptor.name === "mcp.blocked");
  return metric?.dataPoints.find((p) => p.attributes.reason === reason)?.value ?? 0;
}

describe("docs fetches", () => {
  let server;
  let base;
  const hits = [];

  before(async () => {
    server = createServer((req, res) => {
      hits.push(req.url);
      if (req.url === "/page.md") return res.writeHead(200, { "Content-Type": "text/markdown" }).end("# Page");
      if (req.url === "/moved.md") return res.writeHead(302, { Location: `${base}/target` }).end();
      res.writeHead(200).end("followed");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it("reads a page that answers directly", async () => {
    assert.deepEqual(await fetchDocFile(`${base}/page.md`), { text: "# Page", type: "text/markdown" });
  });

  it("refuses a redirect and never requests its target", async () => {
    await assert.rejects(fetchDocFile(`${base}/moved.md`), /redirected .*\(302\)\. Redirects are not followed\./);
    assert.ok(!hits.includes("/target"), `the redirect target was requested: ${hits.join(", ")}`);
  });

  it("refuses URL-parser tricks that leave the docs origin, and counts them", async () => {
    // From the 2026-12-04 probing; example.com stands in for the attacker's canary.
    const tricks = [
      "https://dev.flare.network@example.com/x",
      "https://dev.flare.network%2f@example.com/x",
      "https://dev.flare.network\t@example.com/x",
      "https://dev.flare.network.example.com/x",
      "https://dev.flare.network:8443/x",
      "http://dev.flare.network/x",
      "https://example.com#dev.flare.network",
    ];
    for (const url of tricks) await assert.rejects(fetchDoc(url), /Only https:\/\/dev\.flare\.network pages can be fetched\./, url);
    assert.equal(await blockedCount("docs_origin"), tricks.length);
  });
});

describe("non-public hosts", () => {
  const nonPublic = (url) => isNonPublicHost(normalizeHost(new URL(url).hostname));

  it("flags internal names and private addresses", () => {
    const internal = [
      "https://10.105.12.187:3100/api-doc-json", // 2026-12-04 probing: the coston FSP provider
      "https://prometheus-operated.monitoring.svc:9090/api/v1/targets",
      "https://loki-read.monitoring.svc.cluster.local:3100/loki/api/v1/query",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://169.254.169.254/",
      "https://0xa696abb/", // 10.105.12.187 in hex, which URL decodes
      "https://localhost/",
      "https://[::1]/",
      "https://[::ffff:10.0.0.1]/",
      "https://grafana/",
    ];
    for (const url of internal) assert.equal(nonPublic(url), true, url);
  });

  it("lets public hosts through", () => {
    for (const host of ["jsonplaceholder.typicode.com", "webhook.site", "httpbin.org", "8.8.8.8", "2606:4700:4700::1111"]) {
      assert.equal(isNonPublicHost(normalizeHost(host)), false, host);
    }
  });
});

describe("TEE proxy addresses", () => {
  it("refuses a private or internal host before any lookup", async () => {
    lookups.length = 0;
    for (const url of [
      "https://127.0.0.1/",
      "https://0x7f000001/",
      "https://[::ffff:127.0.0.1]/",
      "https://169.254.169.254/",
      "https://metadata.google.internal/",
      "https://tee-proxy.default.svc/",
      "https://localhost/",
    ]) {
      await assert.rejects(fetchProxy(url, "/info"), /is not a public https address\./, url);
    }
    assert.deepEqual(lookups, []);
  });

  it("refuses a public name that resolves to a non-public address, on any of its records", async () => {
    for (const host of [
      "rebind.example.com",
      "metadata.example.com",
      "loopback6.example.com",
      "mapped6.example.com",
      "ula6.example.com",
      "mixed.example.com",
      "dual.example.com",
    ]) {
      await assert.rejects(fetchProxy(`https://${host}/`, "/info"), /resolves to a non-public address\./, host);
    }
  });

  it("fails a name that does not resolve", async () => {
    for (const host of ["empty.example.com", "missing.example.com"]) {
      await assert.rejects(fetchProxy(`https://${host}/`, "/info"), /did not resolve\./, host);
    }
  });

  it("refuses http, credentials, a query, and paths that climb", async () => {
    await assert.rejects(fetchProxy("http://1.1.1.1/", "/info"), /must use https/);
    await assert.rejects(fetchProxy("https://user:pw@1.1.1.1/", "/info"), /must not include credentials/);
    await assert.rejects(fetchProxy("https://1.1.1.1/?a=1", "/info"), /must not include a query/);
    for (const path of ["/../admin", "//evil.example/x", "/a?b", "info"]) {
      await assert.rejects(fetchProxy("https://1.1.1.1/", path), /path is not allowed/, path);
    }
  });
});

describe("HTTP rate limit", () => {
  let server;
  const logs = [];
  const log = console.log;

  before(async () => {
    console.log = (line) => logs.push(line);
    const { startHttpServer } = await import("../dist/server/http.js");
    server = await startHttpServer();
  });
  after(() => {
    console.log = log;
    server?.closeAllConnections();
    server?.close();
  });

  const request = (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
  const ping = (ip = "203.0.113.7") =>
    request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "CF-Connecting-IP": ip },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

  it("answers 429 with Retry-After over the limit, counts it and logs it as blocked", async () => {
    // 7 requests at 3 a minute: at least one is refused even if a new minute starts halfway through.
    const responses = [];
    for (let i = 0; i < 7; i++) {
      const res = await ping();
      responses.push({ status: res.status, retryAfter: res.headers.get("retry-after") });
      await res.body?.cancel();
    }
    const limited = responses.filter((r) => r.status === 429);
    assert.ok(limited.length >= 1, JSON.stringify(responses));
    for (const r of limited) assert.match(r.retryAfter ?? "", /^[1-9]\d*$/);
    assert.equal(await blockedCount("rate_limited"), limited.length);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the log line is written on close
    const blocked = logs.map((line) => JSON.parse(line)).filter((entry) => entry.blocked === "rate_limited");
    assert.deepEqual(
      blocked.map((entry) => entry.status),
      limited.map(() => 429),
    );
  });

  it("counts each caller IP on its own", async () => {
    const res = await ping("203.0.113.8");
    assert.notEqual(res.status, 429);
    await res.body?.cancel();
  });

  it("does not limit the health check", async () => {
    const res = await request("/health");
    assert.equal(res.status, 200);
    await res.body?.cancel();
  });
});
