import assert from "node:assert/strict";
import { test } from "node:test";
import { ZamboJournalClient } from "../dist/index.js";

// Live smoke test. Skipped unless ZAMBO_LIVE_TEST=1. It creates one real
// journal_log receipt against the live Zambo MCP and checks that the
// returned proof URL loads. Access follows the normal rules: the first job
// is free on select tools, then a 72-hour trial or a pass is required, so
// set ZAMBO_KEY when running this outside a fresh trial.
test(
  "live: journal_log returns a receipt whose proof url loads",
  { skip: process.env.ZAMBO_LIVE_TEST !== "1" },
  async () => {
    const client = new ZamboJournalClient({
      executorIdentity: "zambo-otel-live-test",
      timeoutMs: 15000,
    });
    const receipt = await client.log({
      jobId: `live-test-${Date.now()}`,
      unitId: "span-1",
      action: "zambo-otel live smoke test",
      startedAt: new Date(Date.now() - 1000).toISOString(),
      completedAt: new Date().toISOString(),
    });
    assert.ok(receipt.id);
    const response = await fetch(receipt.proofUrl, { redirect: "follow" });
    assert.ok(response.status < 400, `proof url returned ${response.status}`);
  },
);
