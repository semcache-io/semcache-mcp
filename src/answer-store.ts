import {
  SemcacheError,
  parseRetryAfterMs,
  type ErrorKind,
  type FieldError,
  type RetryPolicy,
} from "@semcache/sdk";
import {
  SERVER_NAME,
  SERVER_VERSION,
  resolveEffectiveEndpoint,
  type SemcacheMcpConfig,
} from "./config.js";

const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;
// Unicode General Category Cc excluding \n (0x0A), \r (0x0D), \t (0x09).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export function sanitizeQuestion(raw: string): string {
  return raw.replace(DISALLOWED_CONTROL_CHARS_RE, "");
}

const STATUS_TO_KIND: Record<number, ErrorKind> = {
  400: "invalid_input",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  408: "deadline_exceeded",
  409: "conflict",
  413: "payload_too_large",
  421: "wrong_region",
  422: "invalid_input",
  429: "rate_limited",
  502: "unavailable",
  503: "unavailable",
  504: "deadline_exceeded",
};

const VALID_ERROR_KINDS: ReadonlySet<string> = new Set<ErrorKind>([
  "invalid_input",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "payload_too_large",
  "wrong_region",
  "rate_limited",
  "unavailable",
  "deadline_exceeded",
  "internal",
]);

const DEFAULT_EXPORT_CONTENT_TYPES: Record<LivingFaqExportFormat, string> = {
  markdown: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  pdf: "application/pdf",
};

interface ResolvedRetryPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
}

export interface AnswerStoreCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Extended `SemcacheError` carrying optional RFC 9457 machine-readable sub-codes
 * (for example `golden_locked`, `candidate_changed`, `missing_golden_keys`) and
 * structured conflict details returned by Enterprise Answer Store and Golden Lock endpoints.
 */
export class AnswerStoreError extends SemcacheError {
  readonly code?: string;
  readonly details?: unknown;

  constructor(params: {
    kind: ErrorKind;
    status: number;
    detail: string;
    fields?: FieldError[];
    requestId?: string;
    retryAfterMs?: number;
    region?: string;
    endpoint?: string;
    code?: string;
    details?: unknown;
  }) {
    super(params);
    this.code = params.code;
    this.details = params.details;
  }
}

// --- Shared wire types (exact snake_case matching public OpenAPI contract) ---

export type ActorKind = "api_key" | "user" | "system";
export type TrustStatus = "auto_cached" | "human_verified" | "human_edited";
export type LivingFaqExportFormat = "markdown" | "pdf" | "csv" | "json";
export type GoldenLockAction =
  | "locked"
  | "frozen"
  | "unfrozen"
  | "approved"
  | "rolled_back"
  | "unlocked";
export type GoldenReviewItemStatus =
  | "unchanged"
  | "changed"
  | "missing_in_candidate"
  | "added_in_candidate";
export type TextDiffOp = "equal" | "insert" | "delete";
export type TextDiffGranularity = "word" | "line" | "summary_only";
export type DocumentDiffStatus = "unchanged" | "modified" | "added" | "removed";

export interface Actor {
  kind: ActorKind;
  id?: string;
  label?: string;
}

export interface SourceCitation {
  doc: string;
  section?: string;
  page?: string;
}

export interface EntryProvenance {
  agent?: string;
  model?: string;
  prompt_version?: string;
  citations?: SourceCitation[];
  trace_id?: string;
  custom?: unknown;
}

export interface DocumentManifestEntry {
  doc_id?: string;
  title?: string;
  filename: string;
  description?: string;
  hash: string;
  size_bytes: number;
  mime_type?: string;
  source_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface DocumentDiffItem {
  doc_key: string;
  status: DocumentDiffStatus;
  from?: DocumentManifestEntry;
  to?: DocumentManifestEntry;
}

export interface TextDiffSegment {
  op: TextDiffOp;
  text: string;
}

export interface TextDiffPayload {
  changed: boolean;
  granularity: TextDiffGranularity;
  segments: TextDiffSegment[];
  inserted_chars: number;
  deleted_chars: number;
}

export interface WireCacheGetRequest {
  bundle_id: string;
  bundle_version?: string;
  question: string;
  k?: number;
  consistent?: boolean;
}

export interface WireCacheCandidate {
  question: string;
  answer: string;
  etag: string;
  revision: number;
  probability: number;
  matched_by: "exact_text" | "meaning";
  trust_status?: TrustStatus | null;
  provenance?: EntryProvenance | null;
}

export interface WireGoldenLockMeta {
  golden_version: string;
  bypassed: boolean;
}

export interface WireCacheGetResponse {
  cache_id: string;
  encrypted: boolean;
  served_bundle_id?: string | null;
  served_bundle_version?: string | null;
  golden_lock?: WireGoldenLockMeta | null;
  candidates: WireCacheCandidate[];
  reason?: "no_entries" | "no_match" | "unavailable" | null;
}

export interface AnswerStoreEntryRecord {
  id: string;
  bundle_id: string;
  bundle_version: string;
  question: string;
  answer?: string;
  answer_bytes: number;
  etag: string;
  revision: number;
  trust_status?: TrustStatus;
  verified_by?: Actor;
  verified_at?: string;
  verification_reason?: string;
  provenance?: EntryProvenance;
  hits_30d?: number;
  pending_v2_update?: boolean;
  created_at: string;
  updated_at: string;
  expires_at?: string;
}

export interface BundleVersionRecord {
  bundle_version: string;
  previous_version?: string;
  first_seen_at: string;
  is_golden?: boolean;
  frozen_for_review?: boolean;
  entry_count?: number;
  version_hash?: string;
  version_label?: string;
  change_note?: string;
  documents?: DocumentManifestEntry[];
}

export interface VersionsRequest {
  bundle_id: string;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface VersionsPage {
  items: BundleVersionRecord[];
  next_cursor?: string;
}

export type LivingFaqVerificationFilter = "all" | "verified" | "unverified";
export type LivingFaqSearchMode = "auto" | "text" | "semantic";

export interface LivingFaqQueryRequest {
  bundle_id?: string;
  query?: string;
  verified_or_locked_only?: boolean;
  verification?: LivingFaqVerificationFilter;
  search_mode?: LivingFaqSearchMode;
  owner_team?: string;
  tag?: string;
  limit?: number;
  cursor?: string;
}

export interface LivingFaqEntry {
  entry_id?: string;
  revision?: number;
  question: string;
  answer: string;
  trust_status: TrustStatus;
  verified_at?: string;
  hits_30d: number;
  provenance?: EntryProvenance;
  confidence?: number;
}

export interface LivingFaqBundleGroup {
  bundle_id: string;
  bundle_version: string;
  title?: string;
  owner_team?: string;
  tags: string[];
  golden_version?: string;
  documents: DocumentManifestEntry[];
  entries: LivingFaqEntry[];
}

export interface LivingFaqQueryResponse {
  cache_id: string;
  groups: LivingFaqBundleGroup[];
  next_cursor?: string;
}

export interface LivingFaqExportRequest {
  format: LivingFaqExportFormat;
  bundle_id?: string;
  verified_or_locked_only?: boolean;
  owner_team?: string;
  tag?: string;
}

export interface LivingFaqExportResult {
  cache_id: string;
  format: LivingFaqExportFormat;
  content_type: string;
  filename?: string;
  encoding: "utf-8" | "base64";
  bytes: number;
  content: string;
}

export interface GoldenLockRecord {
  cache_id: string;
  bundle_id: string;
  locked: boolean;
  golden_version?: string;
  version_hash?: string;
  lock_revision: number;
  entry_count: number;
  locked_at?: string;
  locked_by?: Actor;
  reason?: string;
}

export interface PendingVersionSummary {
  bundle_version: string;
  entry_count: number;
  first_seen_at: string;
  frozen_for_review: boolean;
  version_hash: string;
  version_label?: string;
  change_note?: string;
}

export interface GoldenStatusRequest {
  bundle_id: string;
  consistent?: boolean;
}

export interface GoldenStatusResponse extends GoldenLockRecord {
  pending_versions: PendingVersionSummary[];
  rollback_versions: PendingVersionSummary[];
}

export interface GoldenListRequest {
  match?: string;
  pending_only?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenLockStatusSummary {
  bundle_id: string;
  title?: string;
  golden_version: string;
  lock_revision: number;
  entry_count: number;
  locked_at: string;
  pending_version_count: number;
  newest_pending_version?: PendingVersionSummary;
}

export interface GoldenListPage {
  items: GoldenLockStatusSummary[];
  next_cursor?: string;
}

export interface GoldenReviewRequest {
  bundle_id: string;
  candidate_version: string;
  status_filter?: GoldenReviewItemStatus[];
  match?: string;
  include_answers?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenReviewSummary {
  golden_version: string;
  golden_version_hash: string;
  candidate_version: string;
  candidate_version_hash: string;
  candidate_frozen_for_review: boolean;
  golden_entry_count: number;
  candidate_entry_count: number;
  unchanged_count: number;
  changed_count: number;
  missing_in_candidate_count: number;
  added_in_candidate_count: number;
  ready_to_approve: boolean;
}

export interface GoldenReviewSide {
  answer?: string;
  answer_digest: string;
  answer_bytes: number;
  etag: string;
  revision: number;
  trust_status: TrustStatus;
  updated_at: string;
}

export interface GoldenReviewItem {
  question: string;
  status: GoldenReviewItemStatus;
  golden?: GoldenReviewSide;
  candidate?: GoldenReviewSide;
  text_diff?: TextDiffPayload;
}

export interface GoldenReviewResponse {
  cache_id: string;
  encrypted: boolean;
  bundle_id: string;
  summary: GoldenReviewSummary;
  document_diffs: DocumentDiffItem[];
  items: GoldenReviewItem[];
  next_cursor?: string;
}

export interface GoldenHistoryRequest {
  bundle_id: string;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenLockHistoryRecord {
  id: string;
  action: GoldenLockAction;
  from_version?: string;
  to_version?: string;
  version_hash?: string;
  lock_revision: number;
  actor: Actor;
  reason?: string;
  created_at: string;
}

export interface GoldenHistoryPage {
  items: GoldenLockHistoryRecord[];
  next_cursor?: string;
}

export interface FindDuplicateEntriesRequest {
  bundle_id: string;
  bundle_version?: string;
  limit?: number;
}

export interface DuplicateEntryPairRecord {
  primary_question: string;
  duplicate_question: string;
  confidence: number;
  answers_match: boolean;
}

export interface FindDuplicateEntriesResponse {
  cache_id: string;
  bundle_id: string;
  bundle_version: string;
  pairs: DuplicateEntryPairRecord[];
}

export interface BundleAliasesRequest {
  target_bundle_id?: string;
  consistent?: boolean;
}

export interface BundleAliasRecord {
  source_bundle_id: string;
  target_bundle_id: string;
  created_by: Actor;
  created_at: string;
}

export interface BundleAliasesResponse {
  cache_id: string;
  aliases: BundleAliasRecord[];
}

export interface VerifyEntryRequest {
  bundle_id: string;
  bundle_version?: string;
  question: string;
  reason?: string;
}

export interface VerifyEntryResponse {
  cache_id: string;
  encrypted?: boolean;
  entry: AnswerStoreEntryRecord;
}

export interface CollidingEntryRecord {
  entry_id: string;
  question: string;
  confidence: number;
}

export interface EquivalenceCheckResult {
  equivalent: boolean;
  confidence: number;
  colliding_entries: CollidingEntryRecord[];
}

export interface EditEntryRequest {
  bundle_id: string;
  bundle_version?: string;
  original_question: string;
  new_question?: string;
  new_answer?: string;
  allow_meaning_change?: boolean;
  reason?: string;
  if_match?: string;
  if_revision?: number;
}

export interface EditEntryResponse {
  cache_id: string;
  entry: AnswerStoreEntryRecord;
  equivalence?: EquivalenceCheckResult;
}

export interface UpsertBundleMetadataRequest {
  bundle_id: string;
  bundle_version?: string;
  title?: string;
  description?: string;
  tags?: string[];
  owner_team?: string;
  version_label?: string;
  change_note?: string;
  documents?: DocumentManifestEntry[];
}

export interface UpsertBundleMetadataResponse {
  cache_id: string;
  bundle_id: string;
  bundle_version?: string;
  updated: boolean;
}

export interface GoldenLockRequest {
  bundle_id: string;
  bundle_version: string;
  expected_version_hash?: string;
  reason?: string;
}

export interface GoldenFreezeRequest {
  bundle_id: string;
  bundle_version: string;
  reason?: string;
}

export interface GoldenFreezeResponse {
  cache_id: string;
  bundle_id: string;
  bundle_version: string;
  frozen_for_review: boolean;
  version_hash: string;
  entry_count: number;
  frozen_at?: string;
}

export interface GoldenCopyVersionRequest {
  bundle_id: string;
  from_version: string;
  to_version: string;
  questions?: string[];
  overwrite?: boolean;
}

export interface GoldenCopyVersionResponse {
  cache_id: string;
  bundle_id: string;
  from_version: string;
  to_version: string;
  copied_count: number;
  skipped_count: number;
  to_version_hash: string;
}

export interface GoldenApproveRequest {
  bundle_id: string;
  bundle_version: string;
  expected_version_hash: string;
  expected_golden_version?: string;
  expected_lock_revision?: number;
  allow_missing_keys?: boolean;
  reason?: string;
}

export interface GoldenApproveResponse extends GoldenLockRecord {
  previous_golden_version: string;
  action: GoldenLockAction;
  missing_keys_count: number;
}

export interface GoldenUnlockRequest {
  bundle_id: string;
  expected_golden_version?: string;
  expected_lock_revision?: number;
  reason?: string;
}

// --- Internal helpers ---

function resolveRetryPolicy(policy?: RetryPolicy): ResolvedRetryPolicy {
  const maxAttempts = policy?.maxAttempts ?? 3;
  const initialBackoffMs = policy?.initialBackoffMs ?? 100;
  const maxBackoffMs = policy?.maxBackoffMs ?? 1000;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("retry.maxAttempts must be a finite integer >= 1");
  }
  if (!Number.isFinite(initialBackoffMs) || initialBackoffMs < 0) {
    throw new Error("retry.initialBackoffMs must be >= 0");
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < initialBackoffMs) {
    throw new Error("retry.maxBackoffMs must be >= initialBackoffMs");
  }
  return { maxAttempts, initialBackoffMs, maxBackoffMs };
}

export function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

function redactUnknown(value: unknown, secret: string): unknown {
  if (!secret || value === undefined || value === null) return value;
  if (typeof value === "string") return redactSecret(value, secret);
  if (Array.isArray(value)) return value.map((v) => redactUnknown(v, secret));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, secret);
    }
    return out;
  }
  return value;
}

function compactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Recursively strips `null` values from objects (preserving explicit arrays and `custom` blobs)
 * so server responses with nullable optional properties match strict Zod `.optional()` schemas.
 */
function stripNullishFields<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripNullishFields(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val === null || val === undefined) continue;
    out[key] = key === "custom" ? val : stripNullishFields(val);
  }
  return out as T;
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^"(.*)"$/, "$1"));
      if (decoded.length > 0) return decoded;
    } catch {
      // fall through to plain filename parameter
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header);
  if (quotedMatch?.[1]) {
    return quotedMatch[1];
  }
  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  const bare = bareMatch?.[1]?.trim();
  return bare && bare.length > 0 ? bare : undefined;
}

function computeBackoffMs(
  attempt: number,
  policy: ResolvedRetryPolicy,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) return Math.max(0, retryAfterMs);
  const cap = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** Math.max(0, attempt - 1));
  if (cap <= 0) return 0;
  return Math.random() * cap;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new AnswerStoreError({
      kind: "deadline_exceeded",
      status: 504,
      detail: "request aborted by caller",
    });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new AnswerStoreError({
          kind: "deadline_exceeded",
          status: 504,
          detail: "request aborted by caller",
        }),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function decodeErrorResponse(resp: Response, apiKey: string): Promise<AnswerStoreError> {
  const status = resp.status;
  const headerReqId = resp.headers.get("x-request-id") ?? undefined;

  if (resp.type === "opaqueredirect" || (status >= 300 && status < 400)) {
    return new AnswerStoreError({
      kind: "internal",
      status: status || 302,
      detail: `unexpected HTTP redirect (status ${status || 302})`,
      requestId: headerReqId,
    });
  }

  let retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"));
  const contentType = resp.headers.get("content-type") ?? "";

  if (contentType.includes("json")) {
    try {
      const body = (await resp.json()) as Record<string, unknown>;
      const rawKind = typeof body.kind === "string" ? body.kind : undefined;
      const kind: ErrorKind =
        rawKind && VALID_ERROR_KINDS.has(rawKind)
          ? (rawKind as ErrorKind)
          : (STATUS_TO_KIND[status] ?? "internal");
      const rawDetail =
        typeof body.detail === "string"
          ? body.detail
          : typeof body.title === "string"
            ? body.title
            : `HTTP ${status} error`;
      const detail = redactSecret(rawDetail, apiKey);
      const fields: FieldError[] = [];
      if (Array.isArray(body.fields)) {
        for (const entry of body.fields) {
          if (entry && typeof entry === "object") {
            const rec = entry as Record<string, unknown>;
            if (typeof rec.field === "string" && typeof rec.message === "string") {
              fields.push({
                field: redactSecret(rec.field, apiKey),
                message: redactSecret(rec.message, apiKey),
              });
            }
          }
        }
      } else if (body.fields && typeof body.fields === "object") {
        for (const [field, msg] of Object.entries(body.fields as Record<string, unknown>)) {
          fields.push({
            field: redactSecret(field, apiKey),
            message: redactSecret(String(msg), apiKey),
          });
        }
      }
      const requestId = typeof body.request_id === "string" ? body.request_id : headerReqId;
      if (typeof body.retry_after_ms === "number") {
        retryAfterMs = body.retry_after_ms;
      }
      const region = typeof body.region === "string" ? body.region : undefined;
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : undefined;
      const code = typeof body.code === "string" ? body.code : undefined;
      const details =
        body.details !== undefined && body.details !== null
          ? redactUnknown(body.details, apiKey)
          : undefined;
      return new AnswerStoreError({
        kind,
        status,
        detail,
        fields,
        requestId,
        retryAfterMs,
        region,
        endpoint,
        code,
        details,
      });
    } catch {
      // fall through to generic status error
    }
  }

  return new AnswerStoreError({
    kind: STATUS_TO_KIND[status] ?? "internal",
    status,
    detail: `HTTP ${status} error`,
    requestId: headerReqId,
    retryAfterMs,
  });
}

function assertObjectResponse(decoded: unknown, requestId?: string): Record<string, unknown> {
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new AnswerStoreError({
      kind: "internal",
      status: 500,
      detail: "unexpected non-object JSON response from server",
      requestId,
    });
  }
  return decoded as Record<string, unknown>;
}

/**
 * Zero-extra-dependency typed HTTP client for Enterprise Answer Store and Golden Lock endpoints.
 * Reuses the MCP server's resolved endpoint/region, API key, timeout, retry policy, and fetch transport.
 */
export class AnswerStoreClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly callTimeoutMs: number;
  private readonly retry: ResolvedRetryPolicy;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(config: SemcacheMcpConfig, fetchImpl?: typeof globalThis.fetch) {
    this.baseUrl = resolveEffectiveEndpoint(config);
    this.apiKey = config.apiKey;
    this.callTimeoutMs = config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (!Number.isFinite(this.callTimeoutMs) || this.callTimeoutMs <= 0) {
      throw new Error("callTimeoutMs must be a finite number > 0");
    }
    this.retry = resolveRetryPolicy(config.retry);
    const baseFetch = fetchImpl ?? config.fetch ?? globalThis.fetch;
    this.fetchImpl = (input, init) => baseFetch(input, init);
  }

  private async executePost<T>(params: {
    cacheId: string;
    opPath: string;
    body: Record<string, unknown>;
    accept: string;
    retryable: boolean;
    idempotencyKey?: string;
    opts?: AnswerStoreCallOptions;
    parseOk: (resp: Response, signal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    const timeoutMs = params.opts?.timeoutMs ?? this.callTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new AnswerStoreError({
        kind: "invalid_input",
        status: 400,
        detail: "timeoutMs must be a finite number > 0",
      });
    }

    const url = `${this.baseUrl}/v1/caches/${encodeURIComponent(params.cacheId)}/${params.opPath}`;
    const payload = JSON.stringify(compactObject(params.body));
    const deadline = Date.now() + timeoutMs;
    const maxAttempts = params.retryable ? this.retry.maxAttempts : 1;
    const callerSignal = params.opts?.signal;

    let attempt = 1;
    while (attempt <= maxAttempts) {
      if (callerSignal?.aborted) {
        throw new AnswerStoreError({
          kind: "deadline_exceeded",
          status: 504,
          detail: "request aborted by caller",
        });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new AnswerStoreError({
          kind: "deadline_exceeded",
          status: 504,
          detail: "request deadline exceeded",
        });
      }

      const timeoutSignal = AbortSignal.timeout(
        Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(remaining))),
      );
      const combinedSignal = callerSignal
        ? AbortSignal.any([callerSignal, timeoutSignal])
        : timeoutSignal;

      let err: AnswerStoreError;
      try {
        const headers: Record<string, string> = {
          accept: params.accept,
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          "user-agent": `${SERVER_NAME}/${SERVER_VERSION}`,
        };
        if (params.idempotencyKey !== undefined) {
          headers["Idempotency-Key"] = params.idempotencyKey;
        }
        const resp = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: payload,
          redirect: "manual",
          signal: combinedSignal,
        });

        if (resp.ok) {
          return await params.parseOk(resp, combinedSignal);
        }
        err = await decodeErrorResponse(resp, this.apiKey);
      } catch (caught) {
        if (caught instanceof AnswerStoreError) {
          throw caught;
        }
        if (caught instanceof SemcacheError) {
          throw new AnswerStoreError({
            kind: caught.kind,
            status: caught.status,
            detail: redactSecret(caught.detail, this.apiKey),
            fields: caught.fields,
            requestId: caught.requestId,
            retryAfterMs: caught.retryAfterMs,
            region: caught.region,
            endpoint: caught.endpoint,
          });
        }
        if (callerSignal?.aborted) {
          throw new AnswerStoreError({
            kind: "deadline_exceeded",
            status: 504,
            detail: "request aborted by caller",
          });
        }
        const isTimeout =
          timeoutSignal.aborted ||
          (caught instanceof Error && (caught.name === "TimeoutError" || caught.name === "AbortError"));
        const rawMsg = caught instanceof Error ? caught.message : String(caught);
        err = new AnswerStoreError({
          kind: isTimeout ? "deadline_exceeded" : "unavailable",
          status: isTimeout ? 504 : 503,
          detail: redactSecret(rawMsg, this.apiKey),
        });
      }

      if (attempt >= maxAttempts || !err.isRetryable()) {
        throw err;
      }

      const waitMs = computeBackoffMs(attempt, this.retry, err.retryAfterMs);
      const left = deadline - Date.now();
      if (left <= 0 || waitMs >= left) {
        throw err;
      }
      await sleepWithSignal(waitMs, callerSignal);
      attempt++;
    }

    throw new AnswerStoreError({
      kind: "internal",
      status: 500,
      detail: "retry loop exhausted",
    });
  }

  private postJson<T>(
    cacheId: string,
    opPath: string,
    body: Record<string, unknown>,
    retryable: boolean,
    opts?: AnswerStoreCallOptions,
    idempotencyKey?: string,
  ): Promise<T> {
    return this.executePost<T>({
      cacheId,
      opPath,
      body,
      accept: "application/json",
      retryable,
      idempotencyKey,
      opts,
      parseOk: async (resp, signal) => {
        const reqId = resp.headers.get("x-request-id") ?? undefined;
        // Read response body outside JSON-parse try/catch so mid-body socket drops
        // fall into the outer transport catch (retryable 503) instead of 500 (BB-291).
        const rawText = await resp.text();
        try {
          const decoded = JSON.parse(rawText);
          const obj = assertObjectResponse(decoded, reqId);
          return stripNullishFields(obj) as T;
        } catch (decodeErr) {
          if (decodeErr instanceof AnswerStoreError || signal.aborted) {
            throw decodeErr;
          }
          const rawMsg =
            decodeErr instanceof Error
              ? `failed decoding JSON response: ${decodeErr.message}`
              : "failed decoding JSON response";
          throw new AnswerStoreError({
            kind: "internal",
            status: 500,
            detail: redactSecret(rawMsg, this.apiKey),
            requestId: reqId,
          });
        }
      },
    });
  }

  // --- Read-only operations ---

  async bundleVersions(
    cacheId: string,
    req: VersionsRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<VersionsPage> {
    const raw = await this.postJson<VersionsPage>(
      cacheId,
      "versions",
      {
        bundle_id: req.bundle_id,
        limit: req.limit,
        cursor: req.cursor,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      ...(raw.next_cursor !== undefined ? { next_cursor: raw.next_cursor } : {}),
    };
  }

  async faqQuery(
    cacheId: string,
    req: LivingFaqQueryRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<LivingFaqQueryResponse> {
    const raw = await this.postJson<LivingFaqQueryResponse>(
      cacheId,
      "faq/query",
      {
        bundle_id: req.bundle_id,
        query: req.query,
        verified_or_locked_only: req.verified_or_locked_only,
        verification: req.verification,
        search_mode: req.search_mode,
        owner_team: req.owner_team,
        tag: req.tag,
        limit: req.limit,
        cursor: req.cursor,
      },
      true,
      opts,
    );
    return {
      cache_id: raw.cache_id ?? cacheId,
      groups: Array.isArray(raw.groups)
        ? raw.groups.map((g) => ({
            ...g,
            tags: Array.isArray(g.tags) ? g.tags : [],
            documents: Array.isArray(g.documents) ? g.documents : [],
            entries: Array.isArray(g.entries)
              ? g.entries.map((e) => ({
                  ...e,
                  trust_status: e.trust_status ?? "auto_cached",
                }))
              : [],
          }))
        : [],
      ...(raw.next_cursor !== undefined ? { next_cursor: raw.next_cursor } : {}),
    };
  }

  async faqExport(
    cacheId: string,
    req: LivingFaqExportRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<LivingFaqExportResult> {
    return this.executePost<LivingFaqExportResult>({
      cacheId,
      opPath: "faq/export",
      body: {
        format: req.format,
        bundle_id: req.bundle_id,
        verified_or_locked_only: req.verified_or_locked_only,
        owner_team: req.owner_team,
        tag: req.tag,
      },
      accept: "*/*",
      retryable: true,
      opts,
      parseOk: async (resp) => {
        const buffer = new Uint8Array(await resp.arrayBuffer());
        const contentType =
          resp.headers.get("content-type")?.trim() || DEFAULT_EXPORT_CONTENT_TYPES[req.format];
        const filename = parseContentDispositionFilename(resp.headers.get("content-disposition"));
        const isBinary = req.format === "pdf";
        const content = isBinary
          ? Buffer.from(buffer).toString("base64")
          : new TextDecoder("utf-8").decode(buffer);
        return {
          cache_id: cacheId,
          format: req.format,
          content_type: contentType,
          ...(filename !== undefined ? { filename } : {}),
          encoding: isBinary ? "base64" : "utf-8",
          bytes: buffer.byteLength,
          content,
        };
      },
    });
  }

  async goldenStatus(
    cacheId: string,
    req: GoldenStatusRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenStatusResponse> {
    const raw = await this.postJson<GoldenStatusResponse>(
      cacheId,
      "golden-lock/status",
      {
        bundle_id: req.bundle_id,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      ...raw,
      pending_versions: Array.isArray(raw.pending_versions) ? raw.pending_versions : [],
      rollback_versions: Array.isArray(raw.rollback_versions) ? raw.rollback_versions : [],
    };
  }

  async goldenList(
    cacheId: string,
    req: GoldenListRequest = {},
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenListPage> {
    const raw = await this.postJson<GoldenListPage>(
      cacheId,
      "golden-lock/list",
      {
        match: req.match,
        pending_only: req.pending_only,
        limit: req.limit,
        cursor: req.cursor,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      ...(raw.next_cursor !== undefined ? { next_cursor: raw.next_cursor } : {}),
    };
  }

  async goldenReview(
    cacheId: string,
    req: GoldenReviewRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenReviewResponse> {
    const raw = await this.postJson<GoldenReviewResponse>(
      cacheId,
      "golden-lock/review",
      {
        bundle_id: req.bundle_id,
        candidate_version: req.candidate_version,
        status_filter: req.status_filter,
        match: req.match,
        include_answers: req.include_answers,
        limit: req.limit,
        cursor: req.cursor,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      ...raw,
      document_diffs: Array.isArray(raw.document_diffs) ? raw.document_diffs : [],
      items: Array.isArray(raw.items)
        ? raw.items.map((item) => ({
            ...item,
            ...(item.golden
              ? {
                  golden: {
                    ...item.golden,
                    trust_status: item.golden.trust_status ?? "auto_cached",
                  },
                }
              : {}),
            ...(item.candidate
              ? {
                  candidate: {
                    ...item.candidate,
                    trust_status: item.candidate.trust_status ?? "auto_cached",
                  },
                }
              : {}),
          }))
        : [],
    };
  }

  async goldenHistory(
    cacheId: string,
    req: GoldenHistoryRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenHistoryPage> {
    const raw = await this.postJson<GoldenHistoryPage>(
      cacheId,
      "golden-lock/history",
      {
        bundle_id: req.bundle_id,
        limit: req.limit,
        cursor: req.cursor,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      ...(raw.next_cursor !== undefined ? { next_cursor: raw.next_cursor } : {}),
    };
  }

  async findDuplicateEntries(
    cacheId: string,
    req: FindDuplicateEntriesRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<FindDuplicateEntriesResponse> {
    const raw = await this.postJson<FindDuplicateEntriesResponse>(
      cacheId,
      "entries/duplicates",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        limit: req.limit,
      },
      true,
      opts,
    );
    return {
      cache_id: raw.cache_id ?? cacheId,
      bundle_id: raw.bundle_id ?? req.bundle_id,
      bundle_version: raw.bundle_version ?? req.bundle_version ?? "default",
      pairs: Array.isArray(raw.pairs) ? raw.pairs : [],
    };
  }

  async bundleAliases(
    cacheId: string,
    req: BundleAliasesRequest = {},
    opts?: AnswerStoreCallOptions,
  ): Promise<BundleAliasesResponse> {
    const raw = await this.postJson<BundleAliasesResponse>(
      cacheId,
      "bundles/aliases",
      {
        target_bundle_id: req.target_bundle_id,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      cache_id: raw.cache_id ?? cacheId,
      aliases: Array.isArray(raw.aliases) ? raw.aliases : [],
    };
  }

  // --- Write / Governance operations (never auto-retried) ---

  async deleteEntry(
    cacheId: string,
    req: {
      bundle_id: string;
      bundle_version?: string;
      question: string;
      if_revision?: number;
    },
    opts?: AnswerStoreCallOptions,
  ): Promise<{ cache_id: string; deleted: boolean }> {
    if (req.if_revision !== undefined) {
      if (
        typeof req.if_revision !== "number" ||
        !Number.isSafeInteger(req.if_revision) ||
        req.if_revision < 1
      ) {
        throw new AnswerStoreError({
          kind: "invalid_input",
          status: 400,
          detail: "if_revision must be a finite integer >= 1",
          fields: [{ field: "if_revision", message: "must be an integer >= 1" }],
        });
      }
    }
    const raw = await this.postJson<{ cache_id: string; deleted: boolean }>(
      cacheId,
      "delete",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        question: sanitizeQuestion(req.question),
        if_revision: req.if_revision,
      },
      req.if_revision === undefined,
      opts,
      globalThis.crypto.randomUUID(),
    );
    return {
      cache_id: raw.cache_id ?? cacheId,
      deleted: Boolean(raw.deleted),
    };
  }

  async verifyEntry(
    cacheId: string,
    req: VerifyEntryRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<VerifyEntryResponse> {
    return this.postJson<VerifyEntryResponse>(
      cacheId,
      "entries/verify",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        question: req.question,
        reason: req.reason,
      },
      false,
      opts,
    );
  }

  async editEntry(
    cacheId: string,
    req: EditEntryRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<EditEntryResponse> {
    const raw = await this.postJson<EditEntryResponse>(
      cacheId,
      "entries/edit",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        original_question: req.original_question,
        new_question: req.new_question,
        new_answer: req.new_answer,
        allow_meaning_change: req.allow_meaning_change,
        reason: req.reason,
        if_match: req.if_match,
        if_revision: req.if_revision,
      },
      false,
      opts,
    );
    return {
      ...raw,
      ...(raw.equivalence
        ? {
            equivalence: {
              ...raw.equivalence,
              colliding_entries: Array.isArray(raw.equivalence.colliding_entries)
                ? raw.equivalence.colliding_entries
                : [],
            },
          }
        : {}),
    };
  }

  async setBundleMetadata(
    cacheId: string,
    req: UpsertBundleMetadataRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<UpsertBundleMetadataResponse> {
    return this.postJson<UpsertBundleMetadataResponse>(
      cacheId,
      "bundles/metadata",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        title: req.title,
        description: req.description,
        tags: req.tags,
        owner_team: req.owner_team,
        version_label: req.version_label,
        change_note: req.change_note,
        documents: req.documents,
      },
      false,
      opts,
    );
  }

  async goldenLock(
    cacheId: string,
    req: GoldenLockRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenLockRecord> {
    return this.postJson<GoldenLockRecord>(
      cacheId,
      "golden-lock/lock",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        expected_version_hash: req.expected_version_hash,
        reason: req.reason,
      },
      false,
      opts,
    );
  }

  async goldenFreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.postJson<GoldenFreezeResponse>(
      cacheId,
      "golden-lock/freeze",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        reason: req.reason,
      },
      false,
      opts,
    );
  }

  async goldenUnfreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.postJson<GoldenFreezeResponse>(
      cacheId,
      "golden-lock/unfreeze",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        reason: req.reason,
      },
      false,
      opts,
    );
  }

  async goldenCopyVersion(
    cacheId: string,
    req: GoldenCopyVersionRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenCopyVersionResponse> {
    return this.postJson<GoldenCopyVersionResponse>(
      cacheId,
      "golden-lock/copy-version",
      {
        bundle_id: req.bundle_id,
        from_version: req.from_version,
        to_version: req.to_version,
        questions: req.questions,
        overwrite: req.overwrite,
      },
      false,
      opts,
    );
  }

  async goldenApprove(
    cacheId: string,
    req: GoldenApproveRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenApproveResponse> {
    return this.postJson<GoldenApproveResponse>(
      cacheId,
      "golden-lock/approve",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        expected_version_hash: req.expected_version_hash,
        expected_golden_version: req.expected_golden_version,
        expected_lock_revision: req.expected_lock_revision,
        allow_missing_keys: req.allow_missing_keys,
        reason: req.reason,
      },
      false,
      opts,
    );
  }

  async cacheGet(
    cacheId: string,
    req: WireCacheGetRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<WireCacheGetResponse> {
    return this.postJson<WireCacheGetResponse>(
      cacheId,
      "get",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        question: sanitizeQuestion(req.question),
        k: req.k,
        consistent: req.consistent,
      },
      true,
      opts,
    );
  }

  async cacheSet(
    cacheId: string,
    req: {
      bundle_id: string;
      bundle_version?: string;
      question: string;
      answer: string;
      answer_encrypted?: boolean;
      only_if_new?: boolean;
      if_match?: string;
      if_revision?: number;
      expire_in_seconds?: number;
      expire_at?: string;
    },
    opts?: AnswerStoreCallOptions,
  ): Promise<{
    cache_id: string;
    stored: boolean;
    etag?: string;
    revision?: number;
    bundle_version?: string;
  }> {
    const isConditional = Boolean(
      req.only_if_new || req.if_match !== undefined || req.if_revision !== undefined,
    );
    return this.postJson(
      cacheId,
      "set",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.bundle_version,
        question: sanitizeQuestion(req.question),
        answer: req.answer,
        answer_encrypted: req.answer_encrypted,
        only_if_new: req.only_if_new,
        if_match: req.if_match,
        if_revision: req.if_revision,
        expire_in_seconds: req.expire_in_seconds,
        expire_at: req.expire_at,
      },
      !isConditional,
      opts,
      crypto.randomUUID(),
    );
  }

  async listEntries(
    cacheId: string,
    req: {
      bundle_id?: string;
      bundle_version?: string;
      match?: string;
      include_answers?: boolean;
      all_versions?: boolean;
      limit?: number;
      cursor?: string;
      consistent?: boolean;
    },
    opts?: AnswerStoreCallOptions,
  ): Promise<{
    cache_id: string;
    encrypted: boolean;
    items: Array<{
      id: string;
      bundle_id: string;
      bundle_version: string;
      question: string;
      answer?: string;
      answer_bytes: number;
      etag: string;
      revision: number;
      trust_status?: TrustStatus;
      verified_by?: Actor;
      verified_at?: string;
      verification_reason?: string;
      provenance?: EntryProvenance;
      hits_30d?: number;
      pending_v2_update?: boolean;
      created_at: string;
      updated_at: string;
      expires_at?: string;
    }>;
    next_cursor?: string;
  }> {
    const raw = await this.postJson<{
      cache_id?: string;
      encrypted?: boolean;
      items?: Array<{
        id: string;
        bundle_id: string;
        bundle_version: string;
        question: string;
        answer?: string;
        answer_bytes: number;
        etag: string;
        revision?: number;
        trust_status?: TrustStatus;
        verified_by?: Actor;
        verified_at?: string;
        verification_reason?: string;
        provenance?: EntryProvenance;
        hits_30d?: number;
        pending_v2_update?: boolean;
        created_at: string;
        updated_at: string;
        expires_at?: string;
      }>;
      next_cursor?: string;
    }>(
      cacheId,
      "entries",
      {
        bundle_id: req.bundle_id,
        bundle_version: req.all_versions ? undefined : req.bundle_version,
        match: req.match,
        include_answers: req.include_answers,
        all_versions: req.all_versions,
        limit: req.limit,
        cursor: req.cursor,
        consistent: req.consistent,
      },
      true,
      opts,
    );
    return {
      cache_id: raw.cache_id ?? cacheId,
      encrypted: Boolean(raw.encrypted),
      items: Array.isArray(raw.items)
        ? raw.items.map((item) => ({
            ...item,
            revision: item.revision ?? 1,
          }))
        : [],
      ...(raw.next_cursor !== undefined ? { next_cursor: raw.next_cursor } : {}),
    };
  }

  async goldenUnlock(
    cacheId: string,
    req: GoldenUnlockRequest,
    opts?: AnswerStoreCallOptions,
  ): Promise<GoldenLockRecord> {
    return this.postJson<GoldenLockRecord>(
      cacheId,
      "golden-lock/unlock",
      {
        bundle_id: req.bundle_id,
        expected_golden_version: req.expected_golden_version,
        expected_lock_revision: req.expected_lock_revision,
        reason: req.reason,
      },
      false,
      opts,
    );
  }
}
