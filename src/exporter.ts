import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import {
  PROVENANCE,
  ZamboJournalClient,
  type ZamboOptions,
} from "./client.js";
import {
  ATTR_PROOF_URL,
  ATTR_PROVENANCE,
  ATTR_RECEIPT_ID,
  isAgentSpan,
  spanToEntry,
  type ZamboOtelOptions,
} from "./match.js";

export type ZamboStampingExporterOptions = ZamboOptions & ZamboOtelOptions;

/**
 * Exporter wrapper that guarantees stamping before export. Attributes set
 * after a span ends are not exported by the OpenTelemetry SDK, so this
 * wrapper awaits each matching span's receipt (bounded by the configured
 * timeout) and stamps aer1.receipt_id, aer1.proof_url, and aer1.provenance
 * before delegating to the wrapped exporter.
 */
export class ZamboStampingExporter implements SpanExporter {
  private readonly inner: SpanExporter;
  private readonly client: ZamboJournalClient;
  private readonly include?: ZamboOtelOptions["include"];

  constructor(inner: SpanExporter, options: ZamboStampingExporterOptions = {}) {
    this.inner = inner;
    this.client = new ZamboJournalClient(options);
    this.include = options.include;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    void (async () => {
      let firstError: unknown;
      await Promise.all(
        spans.map(async (span) => {
          try {
            if (!isAgentSpan(span, this.include)) return;
            const attributes = (span as any).attributes ?? {};
            if (attributes[ATTR_RECEIPT_ID]) return;
            const receipt = await this.client.logSafe(
              spanToEntry(span, this.client.resolved),
            );
            if (receipt) {
              attributes[ATTR_RECEIPT_ID] = receipt.id;
              attributes[ATTR_PROOF_URL] = receipt.proofUrl;
              attributes[ATTR_PROVENANCE] = PROVENANCE;
            }
          } catch (error) {
            // Only reachable when options.required is true.
            if (firstError === undefined) firstError = error;
          }
        }),
      );
      if (firstError !== undefined) {
        resultCallback({ code: ExportResultCode.FAILED, error: firstError as Error });
        return;
      }
      this.inner.export(spans, resultCallback);
    })();
  }

  async shutdown(): Promise<void> {
    await this.inner.shutdown();
  }

  async forceFlush(): Promise<void> {
    await this.inner.forceFlush?.();
  }
}

/** Wrap an exporter so spans are stamped with their receipt before export. */
export function withZamboStamping(
  exporter: SpanExporter,
  options: ZamboStampingExporterOptions = {},
): ZamboStampingExporter {
  return new ZamboStampingExporter(exporter, options);
}
