// Unit checks for tool tracing and metrics (src/core/metrics.ts, src/tools/define.ts). Run against the build:
// pnpm run build && pnpm run test:unit
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";

const spans = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });

class RpcTimeoutError extends Error {
  name = "RpcTimeoutError";
}

const tools = new Map();
const definitions = [];
let recordSession, describeRequest, measureRequest;

before(async () => {
  // The global providers must exist before metrics.js creates its meter and tracer.
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  ({ recordSession, describeRequest, measureRequest } = await import("../dist/core/metrics.js"));
  const { defineTool } = await import("../dist/tools/define.js");

  const define = (name, fn) =>
    defineTool(
      definitions,
      name,
      {
        title: name,
        description: name,
        inputSchema: z.object({ network: z.string().optional() }),
        outputSchema: z.object({ value: z.string() }),
        annotations: { readOnlyHint: true },
      },
      fn,
    );
  define("test_ok", async () => ({ value: 5n }));
  define("test_throws", async () => {
    throw new RpcTimeoutError("RPC timed out");
  });
  define("test_bad_shape", async () => ({ value: 5 }));
  for (const { name, handler } of definitions) tools.set(name, handler);
});

const call = (name, args = {}, ctx = { mcpReq: { id: 7 } }) => tools.get(name)(args, ctx);
async function spanFor(name) {
  await tracerProvider.forceFlush();
  return spans.getFinishedSpans().findLast((s) => s.name === `tools/call ${name}`);
}

async function metricPoints(name) {
  await reader.forceFlush();
  const all =
    metricExporter
      .getMetrics()
      .at(-1)
      ?.scopeMetrics.flatMap((s) => s.metrics) ?? [];
  return all.find((m) => m.descriptor.name === name)?.dataPoints ?? [];
}
const durationPoints = async (tool) =>
  (await metricPoints("mcp.server.operation.duration")).filter((p) => p.attributes["gen_ai.tool.name"] === tool);
const methodPoint = async (method, version) =>
  (await metricPoints("mcp.server.operation.duration")).find(
    (p) => p.attributes["mcp.method.name"] === method && p.attributes["mcp.protocol.version"] === version,
  );

describe("tool instrumentation", () => {
  it("a successful call returns structured output and an OK span", async () => {
    const result = await call("test_ok", { network: "coston2" });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { value: "5" });

    const span = await spanFor("test_ok");
    assert.equal(span.kind, SpanKind.SERVER);
    assert.equal(span.status.code, SpanStatusCode.UNSET);
    assert.equal(span.attributes["gen_ai.tool.name"], "test_ok");
    assert.equal(span.attributes["mcp.method.name"], "tools/call");
    assert.equal(span.attributes["flare.network"], "coston2");
    assert.equal(span.attributes["jsonrpc.request.id"], "7");
    assert.equal(span.attributes["gen_ai.tool.call.arguments"], '{"network":"coston2"}');
    assert.equal(span.attributes["error.type"], undefined);

    const [point] = await durationPoints("test_ok");
    assert.equal(point.value.count, 1);
    assert.equal(point.attributes["flare.network"], "coston2");
    assert.equal(point.attributes["error.type"], undefined);
  });

  it("a thrown error keeps its class name in error.type and becomes a tool error", async () => {
    const result = await call("test_throws");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /RPC timed out/);

    const span = await spanFor("test_throws");
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.status.message, "RPC timed out");
    assert.equal(span.attributes["error.type"], "RpcTimeoutError");
    assert.ok(
      span.events.some((e) => e.name === "exception"),
      "exception event recorded",
    );

    const [point] = await durationPoints("test_throws");
    assert.equal(point.attributes["error.type"], "RpcTimeoutError");
  });

  it("output that breaks the outputSchema is recorded as a ZodError", async () => {
    const result = await call("test_bad_shape");
    assert.equal(result.isError, true);
    assert.equal((await spanFor("test_bad_shape")).attributes["error.type"], "ZodError");
    assert.equal((await durationPoints("test_bad_shape"))[0].attributes["error.type"], "ZodError");
  });

  it("an unknown network is labelled default, and a missing request id is left out", async () => {
    await call("test_ok", { network: "mainnet" }, {});
    const span = await spanFor("test_ok");
    assert.equal(span.attributes["flare.network"], "default");
    assert.equal("jsonrpc.request.id" in span.attributes, false);
  });

  it("a tool span takes the protocol version from the 2026 envelope", async () => {
    await call("test_ok", {}, { mcpReq: { id: 1, envelope: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
    assert.equal((await spanFor("test_ok")).attributes["mcp.protocol.version"], "2026-07-28");
  });

  it("converts each schema to JSON Schema once, and it still validates", async () => {
    const { config } = definitions.find((d) => d.name === "test_ok");
    const json = config.outputSchema["~standard"].jsonSchema;
    assert.equal(json.output({ target: "draft-2020-12" }), json.output({ target: "draft-2020-12" }), "conversion is cached");
    assert.equal(json.output({ target: "draft-2020-12" }).properties.value.type, "string");
    assert.equal((await config.outputSchema["~standard"].validate({ value: 1 })).issues?.length, 1);
    assert.equal((await config.inputSchema["~standard"].validate({ network: "flare" })).value.network, "flare");
  });

  it("session client names are capped at 50 distinct values", async () => {
    for (let i = 0; i < 55; i++) recordSession(`client-${i}`);
    recordSession(undefined);
    await reader.forceFlush();
    const all = metricExporter
      .getMetrics()
      .at(-1)
      .scopeMetrics.flatMap((s) => s.metrics);
    const points = all.find((m) => m.descriptor.name === "mcp.sessions").dataPoints;
    const byClient = Object.fromEntries(points.map((p) => [p.attributes.client, p.value]));
    assert.equal(Object.keys(byClient).length, 51, "50 named clients plus other");
    assert.equal(byClient.other, 6, "5 overflow names and the missing name");
    assert.equal(byClient.unknown, undefined);
  });
});

describe("request info", () => {
  const META = "io.modelcontextprotocol/";

  it("reads the 2026 envelope, 2025 initialize, and the 2025 version header", () => {
    const envelope = { [`${META}protocolVersion`]: "2026-07-28", [`${META}clientInfo`]: { name: "cursor", version: "2.1" } };
    assert.deepEqual(describeRequest({ method: "tools/list", params: { _meta: envelope } }), {
      method: "tools/list",
      protocolVersion: "2026-07-28",
      clientName: "cursor",
      clientVersion: "2.1",
    });
    const init = { method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: "1" } } };
    assert.equal(describeRequest(init).clientName, "claude-code");
    assert.equal(describeRequest(init).protocolVersion, "2025-06-18");
    assert.equal(describeRequest({ method: "tools/list" }, "2025-11-25").protocolVersion, "2025-11-25");
  });

  it("bounds client-supplied values", () => {
    assert.equal(describeRequest({ method: "tools/list" }, "1999-01-01").protocolVersion, "other");
    assert.equal(describeRequest({ method: "x".repeat(500) }).method.length, 100);
    assert.equal(describeRequest(null).method, undefined);
    assert.equal(describeRequest([{ method: "tools/list" }]).method, undefined);
  });

  it("measures every method except tools/call and notifications", async () => {
    const ok = () => 200;
    await measureRequest({ method: "tools/list", protocolVersion: "2026-07-28" }, async () => {}, ok);
    await measureRequest(
      { method: "resources/read", protocolVersion: "2025-11-25" },
      async () => {},
      () => 400,
    );
    await measureRequest({ method: "evil/made-up", protocolVersion: "2026-07-28" }, async () => {}, ok);
    await measureRequest(
      { method: "notifications/initialized", protocolVersion: "2025-11-25" },
      async () => {},
      () => 202,
    );
    await measureRequest({ method: "tools/call", protocolVersion: "2099-01-01" }, async () => {}, ok);

    assert.equal((await methodPoint("tools/list", "2026-07-28"))?.attributes["error.type"], undefined);
    assert.equal((await methodPoint("resources/read", "2025-11-25"))?.attributes["error.type"], "400");
    assert.ok(await methodPoint("other", "2026-07-28"), "an unknown method is recorded as other");
    assert.equal(await methodPoint("notifications/initialized", "2025-11-25"), undefined);
    assert.equal(await methodPoint("tools/call", "2099-01-01"), undefined);
  });
});

describe("over HTTP", () => {
  let server;
  let url;
  const logs = [];
  const log = console.log;

  before(async () => {
    process.env.HOST = "127.0.0.1";
    process.env.PORT = "0";
    console.log = (line) => logs.push(line);
    const { startHttpServer } = await import("../dist/server/http.js");
    server = await startHttpServer();
    url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  });

  after(() => {
    console.log = log;
    server?.closeAllConnections();
    server?.close();
  });

  for (const [era, auto, version] of [
    ["2026", true, "2026-07-28"],
    ["2025", false, "2025-11-25"],
  ]) {
    it(`a ${era} client: the tool span has the protocol version, the log names the client, the connection is counted`, async () => {
      const client = new Client({ name: `e2e-${era}`, version: "3.0" }, auto ? { versionNegotiation: { mode: "auto" } } : {});
      await client.connect(new StreamableHTTPClientTransport(url));
      await client.listTools();
      await client.callTool({ name: "ftso_feed_id", arguments: { feed: "btc" } });
      await client.close();

      assert.equal((await spanFor("ftso_feed_id")).attributes["mcp.protocol.version"], version);
      const lines = logs.map((l) => JSON.parse(l)).filter((l) => l.msg === "mcp_request" && l.client === `e2e-${era}/3.0`);
      assert.ok(lines.length, `no request log line names e2e-${era}/3.0`);
      assert.equal(lines.at(-1).protocol, version);
      const sessions = await metricPoints("mcp.sessions");
      assert.ok(
        sessions.some((p) => [`e2e-${era}`, "other"].includes(p.attributes.client)),
        `e2e-${era} connection not counted`,
      );
      assert.ok(await methodPoint("tools/list", version), `no tools/list duration for ${version}`);
    });
  }
});
