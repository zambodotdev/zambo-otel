import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ZamboJournalClient,
  ZamboReceiptProcessor,
  ZamboStampingExporter,
  buildJournalArguments,
  resolveOptions,
  spanToEntry,
} from "../dist/index.js";

const RECEIPT_ID = "11111111-2222-3333-4444-555555555555";
const PROOF_URL = `https://zambo.dev/r/${RECEIPT_ID}`;

function rpcResponse(payload, { sse = false } = {}) {
  const json = JSON.stringify(payload);
  return {
    status: 200,
    headers: { get: () => null },
    text: async () => (sse ? `event: message\ndata: ${json}\n\n` : json),
  };
}

/**
 * A mocked MCP endpoint. Records every request body and answers initialize
 * and tools/call the way the live Zambo MCP does, with the receipt of the
 * call in result._meta["dev.zambo/receipt"].
 */
function mockEndpoint({ receiptMeta, fail = false, hang = false, sse = false } = {}) {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (hang) return new Promise(() => {});
    if (body.method === "initialize") {
      return rpcResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
    }
    if (body.method === "notifications/initialized") {
      return { status: 202, headers: { get: () => null }, text: async () => "" };
    }
    if (body.method === "tools/call") {
      if (fail) throw new Error("connection refused");
      const meta = receiptMeta ?? { id: RECEIPT_ID, proof_url: PROOF_URL };
      return rpcResponse(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: "logged" }],
            _meta: { "dev.zambo/receipt": meta },
          },
        },
        { sse },
      );
    }
    throw new Error(`unexpected method ${body.method}`);
  };
  return { fetchImpl, requests };
}

let spanCounter = 0;
function fakeSpan({ name = "chat completion", attributes = {}, traceId, spanId } = {}) {
  spanCounter += 1;
  const ctx = {
    traceId: traceId ?? `trace-${spanCounter}`,
    spanId: spanId ?? `span-${spanCounter}`,
    traceFlags: 1,
  };
  return {
    name,
    attributes: { ...attributes },
    spanContext: () => ctx,
    startTime: [1766491200, 0],
    endTime: [1766491200, 250_000_000],
    resource: { attributes: { "service.name": "test-service" } },
  };
}

function toolCalls(requests) {
  return requests.filter((r) => r.method === "tools/call");
}

test("processor stamps a GenAI span with receipt id, proof url, provenance", async () => {
  const { fetchImpl } = mockEndpoint();
  const processor = new ZamboReceiptProcessor({ fetchImpl, executorIdentity: "svc" });
  const span = fakeSpan({ attributes: { "gen_ai.operation.name": "chat" } });
  processor.onEnd(span);
  await processor.forceFlush();
  assert.equal(span.attributes["aer1.receipt_id"], RECEIPT_ID);
  assert.equal(span.attributes["aer1.proof_url"], PROOF_URL);
  assert.equal(span.attributes["aer1.provenance"], "LOGGED BY AGENT");
  await processor.shutdown();
});

test("falls back to https://zambo.dev/r/<id> when the server sends no proof_url", async () => {
  const { fetchImpl } = mockEndpoint({ receiptMeta: { id: RECEIPT_ID } });
  const processor = new ZamboReceiptProcessor({ fetchImpl, executorIdentity: "svc" });
  const span = fakeSpan({ attributes: { "gen_ai.system": "openai" } });
  processor.onEnd(span);
  await processor.forceFlush();
  assert.equal(span.attributes["aer1.proof_url"], `https://zambo.dev/r/${RECEIPT_ID}`);
  await processor.shutdown();
});

test("receipt is extracted from a server-sent-events response too", async () => {
  const { fetchImpl } = mockEndpoint({ sse: true });
  const client = new ZamboJournalClient({ fetchImpl, executorIdentity: "svc" });
  const receipt = await client.log({
    jobId: "trace-1",
    unitId: "span-1",
    action: "chat",
    startedAt: "2026-12-22T12:00:00.000Z",
    completedAt: "2026-12-22T12:00:01.000Z",
  });
  assert.equal(receipt.id, RECEIPT_ID);
  assert.equal(receipt.proofUrl, PROOF_URL);
});

test("non-matching spans are not stamped and trigger no call", async () => {
  const { fetchImpl, requests } = mockEndpoint();
  const processor = new ZamboReceiptProcessor({ fetchImpl, executorIdentity: "svc" });
  const span = fakeSpan({ attributes: { "http.method": "GET" } });
  processor.onEnd(span);
  await processor.forceFlush();
  assert.equal(span.attributes["aer1.receipt_id"], undefined);
  assert.equal(toolCalls(requests).length, 0);
  await processor.shutdown();
});

test("include filter can match additional spans", async () => {
  const { fetchImpl } = mockEndpoint();
  const processor = new ZamboReceiptProcessor({
    fetchImpl,
    executorIdentity: "svc",
    include: (span) => span.name.startsWith("agent."),
  });
  const span = fakeSpan({ name: "agent.run", attributes: {} });
  processor.onEnd(span);
  await processor.forceFlush();
  assert.equal(span.attributes["aer1.receipt_id"], RECEIPT_ID);
  await processor.shutdown();
});

test("failures are swallowed by default and the span continues without attributes", async () => {
  const { fetchImpl } = mockEndpoint({ fail: true });
  const processor = new ZamboReceiptProcessor({
    fetchImpl,
    executorIdentity: "svc",
    debug: () => {},
  });
  const span = fakeSpan({ attributes: { "mcp.method.name": "tools/call" } });
  processor.onEnd(span);
  await processor.forceFlush(); // must resolve, not reject
  assert.equal(span.attributes["aer1.receipt_id"], undefined);
  await processor.shutdown();
});

test("failures raise when required is true", async () => {
  const { fetchImpl } = mockEndpoint({ fail: true });
  const processor = new ZamboReceiptProcessor({
    fetchImpl,
    executorIdentity: "svc",
    required: true,
  });
  const span = fakeSpan({ attributes: { "gen_ai.operation.name": "chat" } });
  processor.onEnd(span);
  await assert.rejects(() => processor.forceFlush());
});

test("timeout is honored: a hanging endpoint fails fast and is swallowed", async () => {
  const { fetchImpl } = mockEndpoint({ hang: true });
  const client = new ZamboJournalClient({
    fetchImpl,
    executorIdentity: "svc",
    timeoutMs: 60,
    debug: () => {},
  });
  const started = Date.now();
  const receipt = await client.logSafe({
    jobId: "trace-hang",
    unitId: "span-hang",
    action: "chat",
    startedAt: "2026-12-22T12:00:00.000Z",
    completedAt: "2026-12-22T12:00:01.000Z",
  });
  const elapsed = Date.now() - started;
  assert.equal(receipt, undefined);
  assert.ok(elapsed < 2000, `expected fast timeout, took ${elapsed} ms`);
});

test("no raw inputs are sent: only whitelisted journal_log arguments", async () => {
  const { fetchImpl, requests } = mockEndpoint();
  const processor = new ZamboReceiptProcessor({ fetchImpl, executorIdentity: "svc" });
  const span = fakeSpan({
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.prompt": "SECRET_PROMPT_TEXT",
      "gen_ai.completion": "SECRET_COMPLETION_TEXT",
    },
  });
  processor.onEnd(span);
  await processor.forceFlush();
  const calls = toolCalls(requests);
  assert.equal(calls.length, 1);
  const raw = JSON.stringify(calls[0]);
  assert.ok(!raw.includes("SECRET_PROMPT_TEXT"));
  assert.ok(!raw.includes("SECRET_COMPLETION_TEXT"));
  const args = calls[0].params.arguments;
  const allowed = new Set([
    "job_id",
    "executor_identity",
    "action",
    "started_at",
    "completed_at",
    "duration_ms",
    "inputs",
    "redacted_inputs_hash",
    "zambo_key",
    "session_id",
  ]);
  for (const key of Object.keys(args)) assert.ok(allowed.has(key), `unexpected key ${key}`);
  assert.equal(args.redacted_inputs_hash, undefined);
  await processor.shutdown();
});

test("retry key is stable: identical arguments for the same span, operation binds job and span", () => {
  const opts = resolveOptions({ executorIdentity: "svc" });
  const span = fakeSpan({
    attributes: { "gen_ai.operation.name": "chat" },
    traceId: "trace-stable",
    spanId: "span-stable",
  });
  const first = buildJournalArguments(spanToEntry(span, opts), opts);
  const second = buildJournalArguments(spanToEntry(span, opts), opts);
  assert.deepEqual(first, second);
  assert.equal(first.inputs.operation, "trace-stable:span-stable");
  assert.equal(first.job_id, "trace-stable");
});

test("action is truncated to 120 characters", () => {
  const opts = resolveOptions({ executorIdentity: "svc" });
  const args = buildJournalArguments(
    {
      jobId: "j",
      unitId: "u",
      action: "x".repeat(300),
      startedAt: "2026-12-22T12:00:00.000Z",
      completedAt: "2026-12-22T12:00:01.000Z",
    },
    opts,
  );
  assert.equal(args.action.length, 120);
});

test("exporter stamps matching spans before delegating to the wrapped exporter", async () => {
  const { fetchImpl } = mockEndpoint();
  let exported;
  const inner = {
    export(spans, callback) {
      exported = spans.map((s) => ({ ...s.attributes }));
      callback({ code: 0 });
    },
    shutdown: async () => {},
  };
  const exporter = new ZamboStampingExporter(inner, { fetchImpl, executorIdentity: "svc" });
  const matching = fakeSpan({ attributes: { "gen_ai.operation.name": "chat" } });
  const plain = fakeSpan({ attributes: { "http.method": "GET" } });
  const result = await new Promise((resolve) =>
    exporter.export([matching, plain], resolve),
  );
  assert.equal(result.code, 0);
  assert.equal(exported[0]["aer1.receipt_id"], RECEIPT_ID);
  assert.equal(exported[0]["aer1.proof_url"], PROOF_URL);
  assert.equal(exported[0]["aer1.provenance"], "LOGGED BY AGENT");
  assert.equal(exported[1]["aer1.receipt_id"], undefined);
  await exporter.shutdown();
});
