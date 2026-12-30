export {
  DEFAULT_ENDPOINT,
  PROOF_URL_BASE,
  PROVENANCE,
  RECEIPT_META_KEY,
  ZamboJournalClient,
  ZamboReceiptError,
  buildJournalArguments,
  resolveOptions,
  type JournalEntry,
  type ReceiptRef,
  type ResolvedOptions,
  type ZamboOptions,
} from "./client.js";
export {
  ATTR_PROOF_URL,
  ATTR_PROVENANCE,
  ATTR_RECEIPT_ID,
  isAgentSpan,
  spanToEntry,
  type ZamboOtelOptions,
} from "./match.js";
export {
  ZamboReceiptProcessor,
  zamboReceipts,
  type ZamboReceiptProcessorOptions,
} from "./processor.js";
export {
  ZamboStampingExporter,
  withZamboStamping,
  type ZamboStampingExporterOptions,
} from "./exporter.js";
