/**
 * Minimal MCP client for the Zambo journal_log tool.
 *
 * journal_log records an action performed outside Zambo as an agent-reported
 * claim (provenance class "LOGGED BY AGENT"). The receipt Zambo returns proves
 * the saved record has not changed. It does not prove the action happened as
 * described, and this client never claims otherwise.
 */

export const DEFAULT_ENDPOINT = "https://zambo.dev/mcp?full=true";
export const PROOF_URL_BASE = "https://zambo.dev/r/";
export const PROVENANCE = "LOGGED BY AGENT";
export const RECEIPT_META_KEY = "dev.zambo/receipt";

export interface ZamboOptions {
  /** MCP endpoint. Default: env ZAMBO_MCP_URL or https://zambo.dev/mcp?full=true */
  endpoint?: string;
  /** Pass or trial key. Default: env ZAMBO_KEY. */
  zamboKey?: string;
  /** Optional Zambo session id. Default: env ZAMBO_SESSION_ID. */
  sessionId?: string;
  /** Per-request timeout in milliseconds. Default: 3000. */
  timeoutMs?: number;
  /** When true, receipt failures raise instead of being swallowed. Default: false. */
  required?: boolean;
  /** Who is reporting the action, for example a service or agent name. */
  executorIdentity?: string;
  /** Opt-in only: a SHA-256 hash of redacted output. Raw output is never sent. */
  redactedInputsHash?: string;
  /** Fetch implementation, injectable for tests. Default: global fetch. */
  fetchImpl?: typeof fetch;
  /** Debug logger for swallowed failures. Default: console.debug. */
  debug?: (message: string, error?: unknown) => void;
}

export interface ResolvedOptions {
  endpoint: string;
  zamboKey?: string;
  sessionId?: string;
  timeoutMs: number;
  required: boolean;
  executorIdentity?: string;
  redactedInputsHash?: string;
  fetchImpl: typeof fetch;
  debug: (message: string, error?: unknown) => void;
}

export function resolveOptions(options: ZamboOptions = {}): ResolvedOptions {
  const env = typeof process !== "undefined" ? process.env : {};
  return {
    endpoint: options.endpoint ?? env.ZAMBO_MCP_URL ?? DEFAULT_ENDPOINT,
    zamboKey: options.zamboKey ?? env.ZAMBO_KEY,
    sessionId: options.sessionId ?? env.ZAMBO_SESSION_ID,
    timeoutMs: options.timeoutMs ?? 3000,
    required: options.required ?? false,
    executorIdentity: options.executorIdentity,
    redactedInputsHash: options.redactedInputsHash,
    fetchImpl: options.fetchImpl ?? (globalThis.fetch as typeof fetch),
    debug:
      options.debug ??
      ((message: string, error?: unknown) => {
        if (error !== undefined) console.debug(message, error);
        else console.debug(message);
      }),
  };
}

export interface JournalEntry {
  /** Trace id or task id. Becomes journal_log job_id. */
  jobId: string;
  /** Span id or artifact id. Combined with jobId for retry safety. */
  unitId: string;
  /** Service or agent name. Falls back to options.executorIdentity. */
  executorIdentity?: string;
  /** Span name or task description. Truncated to 120 characters. */
  action: string;
  /** ISO 8601 timestamp. */
  startedAt: string;
  /** ISO 8601 timestamp. */
  completedAt: string;
  /** Opt-in per-call override of options.redactedInputsHash. */
  redactedInputsHash?: string;
}

export interface ReceiptRef {
  id: string;
  proofUrl: string;
}

export class ZamboReceiptError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ZamboReceiptError";
  }
}

/**
 * Build the exact journal_log arguments for an entry. Only whitelisted fields
 * are ever sent: no raw prompts, inputs, or outputs leave the host app.
 * Building twice for the same entry yields identical arguments, so a retry
 * carries the same inputs.operation and the server returns the original
 * receipt instead of writing a duplicate.
 */
export function buildJournalArguments(
  entry: JournalEntry,
  opts: ResolvedOptions,
): Record<string, unknown> {
  const executorIdentity = entry.executorIdentity ?? opts.executorIdentity;
  if (!executorIdentity) {
    throw new ZamboReceiptError(
      "executorIdentity is required (pass it in options or per entry)",
    );
  }
  const args: Record<string, unknown> = {
    job_id: entry.jobId,
    executor_identity: executorIdentity,
    action: entry.action.slice(0, 120),
    started_at: entry.startedAt,
    completed_at: entry.completedAt,
    inputs: { operation: `${entry.jobId}:${entry.unitId}` },
  };
  const start = Date.parse(entry.startedAt);
  const end = Date.parse(entry.completedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    args.duration_ms = end - start;
  }
  const hash = entry.redactedInputsHash ?? opts.redactedInputsHash;
  if (hash) args.redacted_inputs_hash = hash;
  if (opts.zamboKey) args.zambo_key = opts.zamboKey;
  if (opts.sessionId) args.session_id = opts.sessionId;
  return args;
}

function parseRpcBody(text: string, requestId: number): any {
  const trimmed = text.trim();
  if (!trimmed) throw new ZamboReceiptError("empty response from MCP endpoint");
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Streamable HTTP servers may answer with server-sent events. Take the
    // data payload that answers our request id, else the last one.
    const payloads: any[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        payloads.push(JSON.parse(data));
      } catch {
        /* ignore non-JSON event lines */
      }
    }
    if (payloads.length === 0) {
      throw new ZamboReceiptError("could not parse MCP response body");
    }
    parsed = payloads.find((p) => p && p.id === requestId) ?? payloads[payloads.length - 1];
  }
  return parsed;
}

export class ZamboJournalClient {
  private readonly opts: ResolvedOptions;
  private sessionHeader?: string;
  private initPromise?: Promise<void>;
  private nextId = 1;

  constructor(options: ZamboOptions = {}) {
    this.opts = resolveOptions(options);
  }

  get resolved(): ResolvedOptions {
    return this.opts;
  }

  private async post(payload: unknown, expectResponse: boolean): Promise<any> {
    const { fetchImpl, timeoutMs, endpoint } = this.opts;
    if (typeof fetchImpl !== "function") {
      throw new ZamboReceiptError("no fetch implementation available");
    }
    const controller = new AbortController();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionHeader) headers["mcp-session-id"] = this.sessionHeader;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {
          /* already aborted */
        }
        reject(
          new ZamboReceiptError(`Zambo MCP request timed out after ${timeoutMs} ms`),
        );
      }, timeoutMs);
    });
    try {
      const response: any = await Promise.race([
        fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        }),
        timeout,
      ]);
      const session = response?.headers?.get?.("mcp-session-id");
      if (session) this.sessionHeader = session;
      if (!expectResponse) return undefined;
      if (response && typeof response.status === "number" && response.status >= 400) {
        throw new ZamboReceiptError(`Zambo MCP endpoint returned HTTP ${response.status}`);
      }
      const text = typeof response?.text === "function" ? await response.text() : "";
      return text;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private ensureSession(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const id = this.nextId++;
        const text = await this.post(
          {
            jsonrpc: "2.0",
            id,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "zambo-addons", version: "0.1.0" },
            },
          },
          true,
        );
        if (text) parseRpcBody(String(text), id);
        await this.post(
          { jsonrpc: "2.0", method: "notifications/initialized" },
          false,
        ).catch(() => undefined);
      })().catch((error) => {
        // Allow a later call to retry the handshake.
        this.initPromise = undefined;
        throw error;
      });
    }
    return this.initPromise;
  }

  /** Call journal_log and return the receipt id and proof URL. Throws on failure. */
  async log(entry: JournalEntry): Promise<ReceiptRef> {
    const args = buildJournalArguments(entry, this.opts);
    await this.ensureSession();
    const id = this.nextId++;
    const text = await this.post(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "journal_log", arguments: args },
      },
      true,
    );
    const rpc = parseRpcBody(String(text ?? ""), id);
    if (rpc?.error) {
      throw new ZamboReceiptError(
        `journal_log returned an error: ${rpc.error.message ?? JSON.stringify(rpc.error)}`,
      );
    }
    const result = rpc?.result;
    if (!result) throw new ZamboReceiptError("journal_log response had no result");
    if (result.isError) {
      const detail =
        result.content?.find?.((c: any) => c?.type === "text")?.text ?? "tool error";
      throw new ZamboReceiptError(`journal_log failed: ${detail}`);
    }
    const meta = result._meta?.[RECEIPT_META_KEY];
    const receiptId: string | undefined =
      meta?.id ?? result.structuredContent?.receipt_id;
    if (!receiptId) {
      throw new ZamboReceiptError("journal_log response carried no receipt id");
    }
    const proofUrl: string =
      meta?.proof_url ??
      result.structuredContent?.proof_url ??
      result.structuredContent?.urls?.proof_url ??
      `${PROOF_URL_BASE}${receiptId}`;
    return { id: receiptId, proofUrl };
  }

  /**
   * log() with the package failure policy applied: failures are swallowed and
   * logged at debug level, unless options.required is true, in which case
   * they raise.
   */
  async logSafe(entry: JournalEntry): Promise<ReceiptRef | undefined> {
    try {
      return await this.log(entry);
    } catch (error) {
      if (this.opts.required) throw error;
      this.opts.debug("zambo: receipt not created, continuing without it", error);
      return undefined;
    }
  }
}
