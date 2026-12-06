// Request logs and spans with MCP_LOG_ANONYMIZE (production): no caller IP, address or hash in clear, and never a
// Web2Json header, query parameter or body. Run after `pnpm run build`.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// Read once at import, so set before loading the build.
Object.assign(process.env, { MCP_LOG_ANONYMIZE: "true", MCP_LOG_SECRET: "test-secret", HOST: "127.0.0.1", PORT: "0" });
const spans = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
trace.setGlobalTracerProvider(tracerProvider);
const { argsForLog, ipForLog, pseudonym } = await import("../dist/core/privacy.js");
const { instrument } = await import("../dist/core/metrics.js");

const EVM = "0xABC0000000000000000000000000000000000001"; // EIP-55 checksummed, mixed case
const XRPL = "rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY";
const TX = "A".repeat(64);
const PCHAIN = "P-flare1qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9";
const FEED_ID = "0x01464c522f55534400000000000000000000000000";

describe("argsForLog", () => {
  it("replaces addresses and hashes with daily pseudonyms and keeps everything else", () => {
    const args = {
      network: "flare",
      address: EVM,
      xrpl: XRPL,
      transactionId: TX,
      proof: [`0x${TX}`],
      pchain: PCHAIN,
      feeds: ["FLR/USD", FEED_ID],
      lots: 2,
    };
    const logged = JSON.parse(argsForLog(args));
    assert.deepEqual(logged, {
      network: "flare",
      address: pseudonym("id", EVM),
      xrpl: pseudonym("id", XRPL),
      transactionId: pseudonym("id", TX),
      proof: [pseudonym("id", `0x${TX}`)],
      pchain: pseudonym("id", PCHAIN),
      feeds: ["FLR/USD", FEED_ID],
      lots: 2,
    });
    assert.match(logged.address, /^id_[0-9a-f]{12}$/);
    assert.equal(pseudonym("id", EVM.toLowerCase()), logged.address, "a checksummed and a lowercase address get one pseudonym");
    assert.notEqual(pseudonym("id", "0x" + "0".repeat(39) + "2"), logged.address);
  });

  it("redacts Web2Json headers, query parameters, body and URL queries, also without anonymizing", () => {
    for (const anonymize of [true, false]) {
      const args = {
        url: "https://api.example.com/price?apikey=SECRET",
        headers: { "x-api-key": "SECRET" },
        queryParams: { token: "SECRET" },
        body: "SECRET",
        requestBody: { headers: '{"Authorization":"Bearer SECRET"}' },
      };
      const logged = argsForLog(args, anonymize);
      assert.doesNotMatch(logged, /SECRET/, `anonymize=${anonymize}`);
      assert.deepEqual(JSON.parse(logged), {
        url: "https://api.example.com/price?[redacted]",
        headers: "[redacted]",
        queryParams: "[redacted]",
        body: "[redacted]",
        requestBody: { headers: "[redacted]" },
      });
    }
  });

  it("shortens hex longer than 64 bytes, so a key inside an ABI-encoded request is not readable", () => {
    const key = Buffer.from('{"Authorization":"Bearer SECRET"}').toString("hex");
    const abiEncodedRequest = `0x57656232${"00".repeat(60)}${key}`;
    const bytes = (abiEncodedRequest.length - 2) / 2;
    for (const anonymize of [true, false]) {
      assert.deepEqual(JSON.parse(argsForLog({ abiEncodedRequest, transactionId: TX }, anonymize)), {
        abiEncodedRequest: `0x57656232…(${bytes} bytes)`,
        transactionId: anonymize ? pseudonym("id", TX) : TX,
      });
    }
  });

  it("leaves addresses in clear when anonymizing is off (staging)", () => {
    assert.equal(argsForLog({ address: EVM }, false), `{"address":"${EVM}"}`);
  });
});

describe("ipForLog", () => {
  it("gives one caller one pseudonym, and staging keeps the IP", () => {
    assert.equal(ipForLog("203.0.113.7"), ipForLog("203.0.113.7"));
    assert.notEqual(ipForLog("203.0.113.7"), ipForLog("203.0.113.8"));
    assert.match(ipForLog("203.0.113.7"), /^ip_[0-9a-f]{12}$/);
    assert.equal(ipForLog("203.0.113.7", false), "203.0.113.7");
    assert.equal(ipForLog(undefined), undefined);
  });
});

describe("spans and request logs", () => {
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

  it("an error message keeps no address in the span status or exception", async () => {
    const run = instrument("test_privacy", async () => {
      throw new Error(`${EVM} is not a smart account`);
    });
    await assert.rejects(run({ address: EVM }, {}));
    await tracerProvider.forceFlush();
    const span = spans.getFinishedSpans().findLast((s) => s.name === "tools/call test_privacy");
    const recorded = JSON.stringify([span.attributes, span.status, span.events]);
    assert.doesNotMatch(recorded, new RegExp(EVM, "i"));
    assert.match(span.status.message, new RegExp(pseudonym("id", EVM)));
  });

  it("the request log and the span carry pseudonyms, not the caller's IP or address", async () => {
    const client = new Client({ name: "privacy-test", version: "1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)));
    const result = await client.callTool({ name: "fassets_encode_minting_memo", arguments: { recipient: EVM } });
    await client.close();
    assert.equal(result.isError, undefined, result.content?.[0]?.text);

    const line = logs.map((l) => JSON.parse(l)).findLast((l) => l.msg === "mcp_request" && l.tool === "fassets_encode_minting_memo");
    assert.equal(line.ip, ipForLog("127.0.0.1"));
    assert.equal(line.args, JSON.stringify({ recipient: pseudonym("id", EVM) }));
    await tracerProvider.forceFlush();
    const span = spans.getFinishedSpans().findLast((s) => s.name === "tools/call fassets_encode_minting_memo");
    assert.doesNotMatch(JSON.stringify(span.attributes), new RegExp(EVM, "i"));
  });
});
