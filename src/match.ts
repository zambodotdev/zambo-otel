import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import type { JournalEntry, ResolvedOptions } from "./client.js";

export interface ZamboOtelOptions {
  /**
   * Extra matcher. A span is stamped when it carries a GenAI or MCP
   * attribute, or when this function returns true for it.
   */
  include?: (span: ReadableSpan) => boolean;
}

const MATCH_ATTRIBUTES = [
  "gen_ai.operation.name",
  "gen_ai.system",
  "mcp.method.name",
] as const;

export function isAgentSpan(span: ReadableSpan, include?: ZamboOtelOptions["include"]): boolean {
  const attributes = span.attributes ?? {};
  for (const key of MATCH_ATTRIBUTES) {
    if (attributes[key] !== undefined) return true;
  }
  if (include) {
    try {
      return include(span) === true;
    } catch {
      return false;
    }
  }
  return false;
}

function hrTimeToIso(hrTime: [number, number]): string {
  const ms = hrTime[0] * 1000 + hrTime[1] / 1e6;
  return new Date(ms).toISOString();
}

function resourceServiceName(span: ReadableSpan): string | undefined {
  const attributes = (span as any)?.resource?.attributes;
  const name = attributes?.["service.name"];
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

/** Map a finished span to a journal_log entry. No attribute values are copied. */
export function spanToEntry(
  span: ReadableSpan,
  opts: ResolvedOptions,
): JournalEntry {
  const context = span.spanContext();
  return {
    jobId: context.traceId,
    unitId: context.spanId,
    executorIdentity: opts.executorIdentity ?? resourceServiceName(span) ?? "otel-service",
    action: span.name ?? "span",
    startedAt: hrTimeToIso(span.startTime),
    completedAt: hrTimeToIso(span.endTime),
  };
}

export const ATTR_RECEIPT_ID = "aer1.receipt_id";
export const ATTR_PROOF_URL = "aer1.proof_url";
export const ATTR_PROVENANCE = "aer1.provenance";
