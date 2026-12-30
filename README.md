# @zambo/otel

Stamp every finished agent span in OpenTelemetry with a Zambo verifiable receipt, so the work an AI did outside Zambo still leaves a record anyone can check. Receipts follow AER-1, the open standard for AI agent execution receipts, created by Brennan Zambo.

Zambo is the verifiable work layer for AI: https://zambo.dev

## Install

```bash
npm install @zambo/otel
```

## Usage

One line to enable, as a span processor:

```ts
import { NodeSDK } from "@opentelemetry/sdk-node";
import { zamboReceipts } from "@zambo/otel";

const sdk = new NodeSDK({ spanProcessors: [zamboReceipts()] });
sdk.start();
```

Attributes set after a span ends are not exported by the OpenTelemetry SDK, so when stamping must be guaranteed before export, wrap your exporter instead. The wrapper awaits each receipt (bounded by the timeout) and stamps the span before delegating:

```ts
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { withZamboStamping } from "@zambo/otel";

const processor = new SimpleSpanProcessor(
  withZamboStamping(new OTLPTraceExporter(), { executorIdentity: "my-agent" }),
);
```

Only spans that look like agent work are stamped: spans carrying `gen_ai.operation.name`, `gen_ai.system`, or `mcp.method.name`, plus anything your own `include(span)` filter accepts.

## What gets stamped

On each matching span:

- `aer1.receipt_id`: the id of the Zambo receipt created for the span.
- `aer1.proof_url`: the public proof page for that receipt.
- `aer1.provenance`: always `LOGGED BY AGENT` (see the honesty note below).

The add-on calls the Zambo MCP tool `journal_log`. It sends only the trace id, span id, service or agent name, span name, and timestamps. Raw prompts, inputs, and outputs are never sent. A SHA-256 hash of redacted output is sent only when you opt in with the `redactedInputsHash` option. Retries are safe: the same span always produces the same `inputs.operation`, so the server returns the original receipt instead of writing a duplicate.

## Environment variables

- `ZAMBO_MCP_URL`: MCP endpoint. Default `https://zambo.dev/mcp?full=true`.
- `ZAMBO_KEY`: your Zambo pass or trial key, passed as `zambo_key`.
- `ZAMBO_SESSION_ID`: optional Zambo session id.
- `ZAMBO_LIVE_TEST`: set to `1` to enable the live smoke test.

Options such as `executorIdentity`, `timeoutMs` (default 3000), and `required` can be passed to `zamboReceipts()` or `withZamboStamping()` and override the environment.

## Access

`journal_log` follows the normal Zambo access rules: the first job is free on select tools, then a 72-hour free trial or a pass (Day Pass $0.99, Zambo Pass $29, Lifetime $250) is required. Set `ZAMBO_KEY` to your key. The add-on never attempts payment on its own.

## Failure behavior

This add-on never breaks the host app. Network errors, timeouts, refusals, and quota limits are swallowed and logged at debug level, and the span continues without receipt attributes. Sends run in the background; `forceFlush()` and `shutdown()` on the processor wait for in-flight receipts. Pass `required: true` only if you want failures to raise instead.

## Honesty note

These receipts are agent-reported records, provenance class `LOGGED BY AGENT`. A verifiable receipt proves the saved record has not changed since it was saved. It does not prove the step happened exactly as described, and it does not prove the answer was correct.

Example proof page: https://zambo.dev/r/59d5b4de-116d-4a81-becb-6eb51fb1db19

## License

MIT. Created by Brennan Zambo.
