import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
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

export type ZamboReceiptProcessorOptions = ZamboOptions & ZamboOtelOptions;

function stampSpan(span: ReadableSpan, receiptId: string, proofUrl: string): void {
  const attributes = (span as any).attributes;
  if (attributes && typeof attributes === "object") {
    attributes[ATTR_RECEIPT_ID] = receiptId;
    attributes[ATTR_PROOF_URL] = proofUrl;
    attributes[ATTR_PROVENANCE] = PROVENANCE;
  }
}

/**
 * Span processor that creates a Zambo verifiable receipt for each finished
 * GenAI, MCP, or agent span and stamps aer1.receipt_id, aer1.proof_url, and
 * aer1.provenance on it.
 *
 * Sends run in the background so agent latency is not blocked. Receipt
 * creation starts in onEnd; with a batching exporter the attributes usually
 * land before the batch flushes. When stamping must be guaranteed before
 * export, wrap your exporter with ZamboStampingExporter instead (or as well).
 * Failures are swallowed at debug level unless options.required is true, in
 * which case they surface through forceFlush and shutdown.
 */
export class ZamboReceiptProcessor implements SpanProcessor {
  private readonly client: ZamboJournalClient;
  private readonly include?: ZamboOtelOptions["include"];
  private readonly pending = new Set<Promise<void>>();
  private readonly errors: unknown[] = [];

  constructor(options: ZamboReceiptProcessorOptions = {}) {
    this.client = new ZamboJournalClient(options);
    this.include = options.include;
  }

  onStart(_span: Span, _parentContext: Context): void {
    // Nothing to do until the span finishes.
  }

  onEnd(span: ReadableSpan): void {
    if (!isAgentSpan(span, this.include)) return;
    const entry = spanToEntry(span, this.client.resolved);
    const task = (async () => {
      const receipt = await this.client.logSafe(entry);
      if (receipt) stampSpan(span, receipt.id, receipt.proofUrl);
    })().catch((error) => {
      // Only reachable when options.required is true (logSafe rethrows).
      this.errors.push(error);
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  /** The in-flight receipt promise for a span, if any. Used by the exporter. */
  pendingCount(): number {
    return this.pending.size;
  }

  async forceFlush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
    if (this.client.resolved.required && this.errors.length > 0) {
      throw this.errors[0];
    }
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
  }
}

/** One line to enable: pass the returned processor to your tracer provider. */
export function zamboReceipts(
  options: ZamboReceiptProcessorOptions = {},
): ZamboReceiptProcessor {
  return new ZamboReceiptProcessor(options);
}
