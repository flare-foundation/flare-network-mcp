// fetchJson cases the e2e run does not cover: what it sends, an error status, a stalled body, and a cancel.
// The e2e run covers a non-JSON reply and no answer through the real tools. Run after `pnpm run build`.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { fetchJson } from "../dist/core/clients.js";

let base;
let server;
const received = [];

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ method: req.method, body, apiKey: req.headers["x-api-key"] });
      if (req.url === "/json") return res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      if (req.url === "/error") return res.writeHead(500).end("boom");
      if (req.url === "/stall-body") return res.writeHead(200, { "Content-Type": "application/json" }).write('{"ok":');
      // /hang: never answers
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

describe("fetchJson", () => {
  it("POSTs the body as JSON with the API key header, and GETs without a body", async () => {
    assert.deepEqual(await fetchJson("Fake", `${base}/json`, { body: { a: 1 }, headers: { "X-API-KEY": "k" } }), { ok: true });
    assert.deepEqual(await fetchJson("Fake", `${base}/json`), { ok: true });
    assert.deepEqual(received, [
      { method: "POST", body: '{"a":1}', apiKey: "k" },
      { method: "GET", body: "", apiKey: undefined },
    ]);
  });

  it("names the service and status on an error status", async () => {
    await assert.rejects(fetchJson("Fake", `${base}/error`), { message: "Fake returned 500: boom" });
  });

  it("times out on a body that stops halfway", async () => {
    await assert.rejects(fetchJson("Fake", `${base}/stall-body`, { timeoutMs: 300 }), { message: "Fake did not answer within 0.3 s" });
  });

  it("stops when the caller cancels, and does not call it a timeout", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(fetchJson("Fake", `${base}/hang`, { signal: controller.signal }), { name: "AbortError" });
  });
});
