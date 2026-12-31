import { McpServer } from "@modelcontextprotocol/server";
import {
  DEFAULT_BUNDLE_VERSION,
  SemcacheClient,
  SemcacheError,
  bundleVersion,
  decodeBase64,
  decryptAnswer,
  encodeBase64,
  encryptAnswer,
  type Candidate,
  type DiffSide,
  type Keyring,
} from "@semcache/sdk";
import {
  AnswerStoreClient,
  AnswerStoreError,
  redactSecret,
  sanitizeQuestion,
  type GoldenReviewSide,
} from "./answer-store.js";
import {
  SERVER_NAME,
  SERVER_VERSION,
  buildPublicConfigSummary,
  validateUuid,
  type SemcacheMcpConfig,
} from "./config.js";
import {
  answerStoreBundleAliasesInputSchema,
  answerStoreBundleAliasesOutputSchema,
  answerStoreEditEntryInputSchema,
  answerStoreEditEntryOutputSchema,
  answerStoreFaqExportInputSchema,
  answerStoreFaqExportOutputSchema,
  answerStoreFaqQueryInputSchema,
  answerStoreFaqQueryOutputSchema,
  answerStoreFindDuplicatesInputSchema,
  answerStoreFindDuplicatesOutputSchema,
  answerStoreSetBundleMetadataInputSchema,
  answerStoreSetBundleMetadataOutputSchema,
  answerStoreVerifyEntryInputSchema,
  answerStoreVerifyEntryOutputSchema,
  cacheBundleVersionsInputSchema,
  cacheBundleVersionsOutputSchema,
  cacheDeleteBundleInputSchema,
  cacheDeleteBundleOutputSchema,
  cacheDeleteInputSchema,
  cacheDeleteOutputSchema,
  cacheDiffInputSchema,
  cacheDiffOutputSchema,
  cacheGetInputSchema,
  cacheGetOutputSchema,
  cacheListBundlesInputSchema,
  cacheListBundlesOutputSchema,
  cacheListEntriesInputSchema,
  cacheListEntriesOutputSchema,
  cacheSetInputSchema,
  cacheSetOutputSchema,
  compareBundleVersionsPromptArgsSchema,
  computeBundleVersionInputSchema,
  computeBundleVersionOutputSchema,
  goldenLockApproveInputSchema,
  goldenLockApproveOutputSchema,
  goldenLockCopyVersionInputSchema,
  goldenLockCopyVersionOutputSchema,
  goldenLockFreezeInputSchema,
  goldenLockFreezeOutputSchema,
  goldenLockHistoryInputSchema,
  goldenLockHistoryOutputSchema,
  goldenLockListInputSchema,
  goldenLockListOutputSchema,
  goldenLockLockInputSchema,
  goldenLockLockOutputSchema,
  goldenLockReviewInputSchema,
  goldenLockReviewOutputSchema,
  goldenLockStatusInputSchema,
  goldenLockStatusOutputSchema,
  goldenLockUnlockInputSchema,
  goldenLockUnlockOutputSchema,
  listRegionsInputSchema,
  listRegionsOutputSchema,
} from "./schemas.js";

const STDERR_LOGGER = {
  debug: (...args: unknown[]) => console.error("[semcache-mcp:debug]", ...args),
  info: (...args: unknown[]) => console.error("[semcache-mcp:info]", ...args),
  warn: (...args: unknown[]) => console.error("[semcache-mcp:warn]", ...args),
  error: (...args: unknown[]) => console.error("[semcache-mcp:error]", ...args),
};

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function mapCandidate(c: Candidate) {
  return {
    question: c.question,
    answer: c.answer,
    etag: c.etag,
    revision: c.revision,
    probability: c.probability,
    matched_by: c.matchedBy,
  };
}

type MissReason = "no_entries" | "no_match" | "unavailable";

function normalizeMissReason(reason: string | undefined): MissReason | undefined {
  if (reason === "no_entries" || reason === "no_match" || reason === "unavailable") {
    return reason;
  }
  return undefined;
}

function formatMissText(reason: MissReason | undefined): string {
  if (reason === "unavailable") {
    return "Cache MISS (semantic matching temporarily unavailable).";
  }
  return `Cache MISS${reason ? ` (${reason})` : ""}.`;
}

function mapDiffSide(side: DiffSide) {
  const reason = normalizeMissReason(side.reason);
  return {
    bundle_version: side.bundleVersion,
    ...(side.candidate ? { candidate: mapCandidate(side.candidate) } : {}),
    ...(side.answerDigest !== undefined ? { answer_digest: side.answerDigest } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function resolveCacheId(provided: string | undefined, defaultCacheId: string | undefined): string {
  const raw = provided?.trim() || defaultCacheId;
  if (!raw) {
    throw new Error(
      "cache_id is required because no default SEMCACHE_CACHE_ID was configured on this server.",
    );
  }
  return validateUuid("cache_id", raw);
}

function formatJsonToolResult<T extends Record<string, unknown>>(summary: string, structured: T) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${summary}\n${JSON.stringify(structured, null, 2)}`,
      },
    ],
    structuredContent: structured,
  };
}

function formatToolError(
  err: unknown,
  apiKey: string,
): { isError: true; content: Array<{ type: "text"; text: string }> } {
  let message: string;
  if (err instanceof SemcacheError) {
    const parts = [`Semcache API error (${err.kind}, HTTP ${err.status}): ${err.detail}`];
    if (err instanceof AnswerStoreError && err.code) {
      parts.push(`Code: ${err.code}`);
    }
    if (err.fields.length > 0) {
      parts.push(`Fields: ${err.fields.map((f) => `${f.field}: ${f.message}`).join("; ")}`);
    }
    if (err instanceof AnswerStoreError && err.details !== undefined) {
      try {
        parts.push(`Details: ${JSON.stringify(err.details)}`);
      } catch {
        // ignore non-serializable details
      }
    }
    if (err.kind === "wrong_region") {
      if (err.region || err.endpoint) {
        parts.push(
          `Hint: this cache belongs to region '${err.region ?? "unknown"}' (${err.endpoint ?? "see region endpoint"}). Configure SEMCACHE_REGION or SEMCACHE_ENDPOINT accordingly.`,
        );
      } else {
        parts.push(
          "Hint: this cache belongs to another region. Configure SEMCACHE_REGION or SEMCACHE_ENDPOINT to match the cache region.",
        );
      }
    }
    if (err.retryAfterMs !== undefined) {
      parts.push(`Retry after: ${err.retryAfterMs}ms`);
    }
    if (err.requestId) {
      parts.push(`Request ID: ${err.requestId}`);
    }
    message = parts.join("\n");
  } else if (err instanceof Error) {
    message = err.message;
  } else {
    message = String(err);
  }

  // Defense in depth: never echo the API key in any error message.
  const redacted = redactSecret(message, apiKey);
  return {
    isError: true,
    content: [{ type: "text", text: redacted }],
  };
}

function buildServerInstructions(config: SemcacheMcpConfig): string {
  const lines = [
    "Semcache stores verified answers scoped to versioned bundles (bundle_id + optional bundle_version) and matches both identical and rephrased questions.",
    "Use cache_get before running expensive multi-step research or tool calls on a known document bundle, and cache_diff to compare how an answer changed between two document versions.",
    "When a source document changes, pass a new bundle_version (or generate a deterministic one with compute_bundle_version) rather than overwriting old versions in place.",
    "For Enterprise Answer Store and Golden Lock workflows: query curated answers with answer_store_faq_query and export packets (markdown/csv/json/pdf) with answer_store_faq_export; inspect locked bundles, staged candidates (pending_versions), and rollback baselines (rollback_versions) with golden_lock_status and golden_lock_list; diff candidate changes with golden_lock_review and audit transitions with golden_lock_history; detect near-duplicate questions with answer_store_find_duplicates and list merge redirects with answer_store_bundle_aliases.",
  ];
  if (!config.readOnly) {
    lines.push(
      "To govern production answers: mark entries verified with answer_store_verify_entry, edit canonical questions/answers with answer_store_edit_entry, attach titles/tags/documents with answer_store_set_bundle_metadata, and manage Golden Locks with golden_lock_lock, golden_lock_copy_version, golden_lock_freeze, golden_lock_unfreeze, golden_lock_approve (for both forward promotion and 1-click rollback using expected_version_hash), and golden_lock_unlock.",
    );
  }
  if (config.defaultCacheId) {
    lines.push(
      `A default cache_id (${config.defaultCacheId}) is configured, so cache_id may be omitted on tool calls.`,
    );
  }
  if (config.readOnly) {
    lines.push(
      "This server is running in read-only mode; write, delete, and governance mutation tools are disabled.",
    );
  }
  return lines.join(" ");
}

function checkEncryptionContract(encrypted: boolean, hasKeyring: boolean): string | null {
  if (encrypted && !hasKeyring) {
    return "This cache is encrypted, but SEMCACHE_ENCRYPTION_KEY is not configured on the MCP server. Configure SEMCACHE_ENCRYPTION_KEY to decrypt answers locally.";
  }
  if (!encrypted && hasKeyring) {
    return "SEMCACHE_ENCRYPTION_KEY is configured on this MCP server, but the cache returned a plaintext response. Remove SEMCACHE_ENCRYPTION_KEY or target an encrypted cache.";
  }
  return null;
}

function getUndecryptableCount(res: object): number {
  const raw = (res as { undecryptableCount?: unknown }).undecryptableCount;
  return typeof raw === "number" && raw > 0 ? raw : 0;
}

async function decryptReviewSideIfNeeded(
  side: GoldenReviewSide | undefined,
  encrypted: boolean,
  keyring: Keyring | undefined,
  cacheId: string,
  bundleId: string,
  bundleVersionStr: string,
  question: string,
): Promise<{ side: GoldenReviewSide | undefined; failed: boolean }> {
  if (!side || !encrypted || !keyring || side.answer === undefined) {
    return { side, failed: false };
  }
  try {
    const plaintext = await decryptAnswer(
      keyring,
      { cacheId, bundleId, bundleVersion: bundleVersionStr, question },
      decodeBase64(side.answer),
    );
    return { side: { ...side, answer: plaintext }, failed: false };
  } catch {
    return { side, failed: true };
  }
}

/**
 * Creates a transport-agnostic MCP v2 (`2026-07-28`, backward-compatible with `2025-11-25`)
 * `McpServer` instance wired to `@semcache/sdk` and the Enterprise Answer Store / Golden Lock API.
 *
 * Pass `() => createSemcacheMcpServer(config)` directly to `serveStdio(...)` for local stdio
 * usage or `createMcpHandler(...)` for HTTP transports.
 */
export function createSemcacheMcpServer(config: SemcacheMcpConfig): McpServer {
  const baseFetch = config.fetch ?? globalThis.fetch;
  const mcpFetch: typeof globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("user-agent", `${SERVER_NAME}/${SERVER_VERSION}`);
    return baseFetch(input, { ...init, headers });
  };

  const client = new SemcacheClient({
    endpoint: config.endpoint,
    region: config.region,
    apiKey: config.apiKey,
    keyring: config.keyring,
    callTimeoutMs: config.callTimeoutMs,
    retry: config.retry,
    fetch: mcpFetch,
  });

  const answerStore = new AnswerStoreClient(config, mcpFetch);

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: buildServerInstructions(config),
      logger: STDERR_LOGGER,
      cacheHints: {
        "server/discover": { ttlMs: 300_000, cacheScope: "private" },
        "tools/list": { ttlMs: 300_000, cacheScope: "private" },
        "resources/list": { ttlMs: 300_000, cacheScope: "private" },
        "prompts/list": { ttlMs: 300_000, cacheScope: "private" },
      },
    },
  );

  // --- Static configuration resource (redacted; never exposes secrets) ---
  server.registerResource(
    "config",
    "semcache://config",
    {
      title: "Semcache MCP Configuration",
      description: "Active non-secret runtime settings for this Semcache MCP server.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 60_000, cacheScope: "private" },
    },
    async (uri) => {
      const summary = await buildPublicConfigSummary(config);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(summary, null, 2),
          },
        ],
      };
    },
  );

  // =========================================================================
  // Classic Read-only tools (always registered)
  // =========================================================================

  server.registerTool(
    "cache_get",
    {
      title: "Look up cached answer",
      description:
        "Look up a cached answer in Semcache for an exact or rephrased question within a bundle and optional version.",
      inputSchema: cacheGetInputSchema,
      outputSchema: cacheGetOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.cacheGet(
          cacheId,
          {
            bundle_id: args.bundle_id,
            bundle_version: args.bundle_version,
            question: args.question,
            k: args.k,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const contractErr = checkEncryptionContract(res.encrypted, Boolean(config.keyring));
        if (contractErr) {
          return formatToolError(new Error(contractErr), config.apiKey);
        }
        const servedBundleId =
          typeof res.served_bundle_id === "string" && res.served_bundle_id.length > 0
            ? res.served_bundle_id
            : undefined;
        const servedBundleVersion =
          typeof res.served_bundle_version === "string" && res.served_bundle_version.length > 0
            ? res.served_bundle_version
            : undefined;
        const effectiveBundleId = servedBundleId ?? args.bundle_id;
        const effectiveBundleVersion = servedBundleVersion ?? args.bundle_version ?? "default";

        const mappedCandidates: Array<ReturnType<typeof mapCandidate> & {
          trust_status?: "auto_cached" | "human_verified" | "human_edited";
          provenance?: NonNullable<typeof res.candidates[number]["provenance"]>;
        }> = [];
        let undecryptable = 0;
        for (const raw of res.candidates ?? []) {
          let answer = raw.answer;
          if (res.encrypted && config.keyring) {
            try {
              answer = await decryptAnswer(
                config.keyring,
                {
                  cacheId,
                  bundleId: effectiveBundleId,
                  bundleVersion: effectiveBundleVersion,
                  question: raw.question,
                },
                decodeBase64(raw.answer),
              );
            } catch {
              undecryptable++;
              continue;
            }
          }
          mappedCandidates.push({
            question: raw.question,
            answer,
            etag: raw.etag,
            revision: raw.revision,
            probability: raw.probability,
            matched_by: raw.matched_by,
            ...(raw.trust_status ? { trust_status: raw.trust_status } : {}),
            ...(raw.provenance ? { provenance: raw.provenance } : {}),
          });
        }

        if (
          undecryptable > 0 ||
          (res.encrypted &&
            Boolean(config.keyring) &&
            mappedCandidates.length === 0 &&
            res.reason === undefined)
        ) {
          return formatToolError(
            new Error(
              "Cache matched encrypted answer(s), but decryption failed with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS (encryption key mismatch or bundle/version AAD binding mismatch). Verify your encryption key(s) and bundle version.",
            ),
            config.apiKey,
          );
        }
        const reason = normalizeMissReason(res.reason ?? undefined);
        const goldenLock = res.golden_lock ?? undefined;
        const structured = {
          hit: mappedCandidates.length > 0,
          cache_id: res.cache_id,
          encrypted: res.encrypted,
          ...(servedBundleId !== undefined ? { served_bundle_id: servedBundleId } : {}),
          ...(servedBundleVersion !== undefined
            ? { served_bundle_version: servedBundleVersion }
            : {}),
          ...(goldenLock !== undefined ? { golden_lock: goldenLock } : {}),
          ...(reason !== undefined ? { reason } : {}),
          candidates: mappedCandidates,
        };
        const bundleDiffers = servedBundleId !== undefined && servedBundleId !== args.bundle_id;
        const versionDiffers =
          servedBundleVersion !== undefined &&
          ((args.bundle_version !== undefined && servedBundleVersion !== args.bundle_version) ||
            (args.bundle_version === undefined && goldenLock !== undefined && !goldenLock.bypassed));
        const routingNote =
          bundleDiffers || versionDiffers
            ? `; served ${effectiveBundleId}@${effectiveBundleVersion}${
                goldenLock && !goldenLock.bypassed ? " via Golden Lock" : ""
              }${
                args.bundle_version !== undefined &&
                servedBundleVersion !== undefined &&
                servedBundleVersion !== args.bundle_version
                  ? `, requested ${args.bundle_version}`
                  : ""
              }`
            : "";
        const text = structured.hit
          ? structured.candidates.length > 1
            ? `Cache HIT (${structured.candidates[0]!.matched_by}${routingNote}): ${structured.candidates[0]!.answer}\n${JSON.stringify(structured, null, 2)}`
            : `Cache HIT (${structured.candidates[0]!.matched_by}${routingNote}): ${structured.candidates[0]!.answer}`
          : formatMissText(reason);
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
        };
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "cache_diff",
    {
      title: "Compare answers across bundle versions",
      description:
        "Compare cached answers for a single question between two versions (from_version and to_version) of the same bundle.",
      inputSchema: cacheDiffInputSchema,
      outputSchema: cacheDiffOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await client.diff(
          cacheId,
          {
            bundleId: args.bundle_id,
            fromVersion: args.from_version,
            toVersion: args.to_version,
            question: args.question,
          },
          { signal: ctx.mcpReq.signal },
        );
        const contractErr = checkEncryptionContract(res.encrypted, Boolean(config.keyring));
        if (contractErr) {
          return formatToolError(new Error(contractErr), config.apiKey);
        }
        const undecryptable = getUndecryptableCount(res);
        const hiddenSideFailure =
          res.encrypted &&
          Boolean(config.keyring) &&
          ((res.from.candidate === undefined && res.from.reason === undefined) ||
            (res.to.candidate === undefined && res.to.reason === undefined));
        if (undecryptable > 0 || hiddenSideFailure) {
          return formatToolError(
            new Error(
              "Cache diff returned encrypted answer(s) that could not be decrypted with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).",
            ),
            config.apiKey,
          );
        }
        const from = mapDiffSide(res.from);
        const to = mapDiffSide(res.to);
        const structured = {
          cache_id: res.cacheId,
          encrypted: res.encrypted,
          question: res.question,
          ...(res.answerChanged !== undefined ? { answer_changed: res.answerChanged } : {}),
          from,
          to,
        };
        const hasUnavailableSide = from.reason === "unavailable" || to.reason === "unavailable";
        const statusText =
          structured.answer_changed === true
            ? "Answer CHANGED between versions."
            : structured.answer_changed === false
              ? "Answer UNCHANGED between versions."
              : hasUnavailableSide
                ? "Comparison incomplete (semantic matching was temporarily unavailable for one or both versions)."
                : "Comparison incomplete (one or both versions had no matching answer).";
        return formatJsonToolResult(statusText, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "cache_list_entries",
    {
      title: "List cached entries",
      description:
        "List stored questions and metadata in a Semcache cache with optional bundle filtering, wildcard matching (* and ?), and answer inclusion.",
      inputSchema: cacheListEntriesInputSchema,
      outputSchema: cacheListEntriesOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.listEntries(
          cacheId,
          {
            bundle_id: args.bundle_id,
            bundle_version: args.all_versions ? undefined : args.bundle_version,
            match: args.match,
            include_answers: args.include_answers,
            all_versions: args.all_versions,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const hasAnswers =
          Boolean(args.include_answers) || res.items.some((item) => item.answer !== undefined);
        if (hasAnswers) {
          const contractErr = checkEncryptionContract(res.encrypted, Boolean(config.keyring));
          if (contractErr) {
            return formatToolError(new Error(contractErr), config.apiKey);
          }
        }
        let undecryptable = 0;
        const decryptedItems = await Promise.all(
          res.items.map(async (item) => {
            let answer = item.answer;
            if (res.encrypted && config.keyring && answer !== undefined) {
              try {
                answer = await decryptAnswer(
                  config.keyring,
                  {
                    cacheId,
                    bundleId: item.bundle_id,
                    bundleVersion: item.bundle_version,
                    question: item.question,
                  },
                  decodeBase64(answer),
                );
              } catch {
                undecryptable += 1;
                answer = undefined;
              }
            }
            return {
              id: item.id,
              bundle_id: item.bundle_id,
              bundle_version: item.bundle_version,
              question: item.question,
              ...(answer !== undefined ? { answer } : {}),
              answer_bytes: item.answer_bytes,
              etag: item.etag,
              revision: item.revision,
              ...(item.trust_status !== undefined ? { trust_status: item.trust_status } : {}),
              ...(item.verified_by !== undefined ? { verified_by: item.verified_by } : {}),
              ...(item.verified_at !== undefined ? { verified_at: item.verified_at } : {}),
              ...(item.verification_reason !== undefined
                ? { verification_reason: item.verification_reason }
                : {}),
              ...(item.provenance !== undefined ? { provenance: item.provenance } : {}),
              ...(item.hits_30d !== undefined ? { hits_30d: item.hits_30d } : {}),
              ...(item.pending_v2_update !== undefined
                ? { pending_v2_update: item.pending_v2_update }
                : {}),
              created_at: item.created_at,
              updated_at: item.updated_at,
              ...(item.expires_at !== undefined ? { expires_at: item.expires_at } : {}),
            };
          }),
        );
        if (hasAnswers && undecryptable > 0) {
          return formatToolError(
            new Error(
              "One or more encrypted cache entries could not be decrypted with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).",
            ),
            config.apiKey,
          );
        }
        const structured = {
          cache_id: res.cache_id,
          encrypted: res.encrypted,
          items: decryptedItems,
          ...(res.next_cursor !== undefined ? { next_cursor: res.next_cursor } : {}),
        };
        const summary = `Returned ${structured.items.length} entry record(s)${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "cache_list_bundles",
    {
      title: "List cache bundles",
      description:
        "List active bundles in a Semcache cache with version and entry counts, optionally filtered by a wildcard pattern (* and ?).",
      inputSchema: cacheListBundlesInputSchema,
      outputSchema: cacheListBundlesOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await client.listBundles(
          cacheId,
          {
            match: args.match,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const structured = {
          cache_id: cacheId,
          items: res.items.map((b) => ({
            bundle_id: b.bundleId,
            created_at: b.createdAt,
            version_count: b.versionCount,
            entry_count: b.entryCount,
          })),
          ...(res.nextCursor !== undefined ? { next_cursor: res.nextCursor } : {}),
        };
        const summary = `Returned ${structured.items.length} bundle(s)${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "cache_bundle_versions",
    {
      title: "List bundle versions",
      description:
        "List recorded versions of a single bundle in a Semcache cache, including version_hash and Golden Lock metadata when present.",
      inputSchema: cacheBundleVersionsInputSchema,
      outputSchema: cacheBundleVersionsOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.bundleVersions(
          cacheId,
          {
            bundle_id: args.bundle_id,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const structured = {
          cache_id: cacheId,
          bundle_id: args.bundle_id,
          items: res.items,
          ...(res.next_cursor !== undefined ? { next_cursor: res.next_cursor } : {}),
        };
        const summary = `Bundle '${args.bundle_id}' has ${structured.items.length} version(s) on this page${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "list_regions",
    {
      title: "List available deployment regions",
      description: "List active Semcache API regions and endpoints available for your account.",
      inputSchema: listRegionsInputSchema,
      outputSchema: listRegionsOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, ctx) => {
      try {
        const res = await client.listRegions({ signal: ctx.mcpReq.signal });
        const structured = {
          global_endpoint: res.globalEndpoint,
          regions: res.regions.map((r) => ({
            id: r.id,
            label: r.label,
            short_label: r.shortLabel,
            endpoint: r.endpoint,
            accepts_new_caches: r.acceptsNewCaches,
          })),
        };
        const summary = `Available regions: ${structured.regions.map((r) => `${r.id} (${r.label})`).join(", ")}`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "compute_bundle_version",
    {
      title: "Compute deterministic bundle version",
      description:
        "Compute a deterministic, order-independent sha256 bundle_version fingerprint from named document parts, identical across all Semcache SDKs.",
      inputSchema: computeBundleVersionInputSchema,
      outputSchema: computeBundleVersionOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const pairs = args.parts.map((p) => [p.name, p.content] as const);
        const ver = await bundleVersion(pairs);
        const structured = {
          bundle_version: ver,
          part_count: args.parts.length,
        };
        return {
          content: [{ type: "text", text: ver }],
          structuredContent: structured,
        };
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  // =========================================================================
  // Enterprise Answer Store & Golden Lock Read-only tools (always registered)
  // =========================================================================

  server.registerTool(
    "answer_store_faq_query",
    {
      title: "Query Living FAQ",
      description:
        "Query curated, bundle-grouped Living FAQ entries in an Enterprise Answer Store with optional natural-language search, team/tag filtering, and verification gating.",
      inputSchema: answerStoreFaqQueryInputSchema,
      outputSchema: answerStoreFaqQueryOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.faqQuery(
          cacheId,
          {
            bundle_id: args.bundle_id,
            query: args.query,
            verified_or_locked_only: args.verified_or_locked_only,
            owner_team: args.owner_team,
            tag: args.tag,
            limit: args.limit,
            cursor: args.cursor,
          },
          { signal: ctx.mcpReq.signal },
        );
        const entryCount = res.groups.reduce((acc, g) => acc + g.entries.length, 0);
        const summary = `Returned ${entryCount} Living FAQ entry(s) across ${res.groups.length} bundle group(s)${res.next_cursor ? ` (next_cursor: ${res.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, { ...res });
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "answer_store_faq_export",
    {
      title: "Export Living FAQ packet",
      description:
        "Export a Living FAQ packet in markdown, csv, json (returned as UTF-8 text), or pdf (returned as base64) with optional bundle, team, tag, and verification filters.",
      inputSchema: answerStoreFaqExportInputSchema,
      outputSchema: answerStoreFaqExportOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.faqExport(
          cacheId,
          {
            format: args.format,
            bundle_id: args.bundle_id,
            verified_or_locked_only: args.verified_or_locked_only,
            owner_team: args.owner_team,
            tag: args.tag,
          },
          { signal: ctx.mcpReq.signal },
        );
        const text =
          res.encoding === "base64"
            ? `Exported Living FAQ ${res.format.toUpperCase()} (${res.bytes} bytes${res.filename ? `, ${res.filename}` : ""}) as base64:\n${res.content}`
            : res.content;
        return {
          content: [{ type: "text", text }],
          structuredContent: { ...res },
        };
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "golden_lock_status",
    {
      title: "Inspect Golden Lock status",
      description:
        "Inspect the active Golden Lock state for a bundle, including pending_versions (unreviewed candidates) and rollback_versions (previously approved rollback baselines).",
      inputSchema: goldenLockStatusInputSchema,
      outputSchema: goldenLockStatusOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.goldenStatus(
          cacheId,
          {
            bundle_id: args.bundle_id,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const summary = res.locked
          ? `Bundle '${res.bundle_id}' is LOCKED on version '${res.golden_version ?? "unknown"}' (lock_revision ${res.lock_revision}, ${res.pending_versions.length} pending, ${res.rollback_versions.length} rollback baseline(s)).`
          : `Bundle '${res.bundle_id}' is UNLOCKED (${res.pending_versions.length} pending, ${res.rollback_versions.length} rollback baseline(s)).`;
        return formatJsonToolResult(summary, { ...res });
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "golden_lock_list",
    {
      title: "List Golden Locked bundles",
      description:
        "List bundles currently protected by a Golden Lock in a cache, with optional wildcard match and pending_only filtering.",
      inputSchema: goldenLockListInputSchema,
      outputSchema: goldenLockListOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.goldenList(
          cacheId,
          {
            match: args.match,
            pending_only: args.pending_only,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const structured = {
          cache_id: cacheId,
          items: res.items,
          ...(res.next_cursor !== undefined ? { next_cursor: res.next_cursor } : {}),
        };
        const summary = `Returned ${structured.items.length} Golden Locked bundle(s)${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "golden_lock_review",
    {
      title: "Review candidate changes against Golden Lock",
      description:
        "Compare a staged candidate_version against the active Golden version of a locked bundle, returning summary counts, document_diffs, per-question diffs, and candidate_version_hash for approval.",
      inputSchema: goldenLockReviewInputSchema,
      outputSchema: goldenLockReviewOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.goldenReview(
          cacheId,
          {
            bundle_id: args.bundle_id,
            candidate_version: args.candidate_version,
            status_filter: args.status_filter,
            match: args.match,
            include_answers: args.include_answers,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );

        const hasAnswers =
          args.include_answers !== false ||
          res.items.some(
            (item) => item.golden?.answer !== undefined || item.candidate?.answer !== undefined,
          );
        if (hasAnswers) {
          const contractErr = checkEncryptionContract(res.encrypted, Boolean(config.keyring));
          if (contractErr) {
            return formatToolError(new Error(contractErr), config.apiKey);
          }
        }

        let items = res.items;
        if (res.encrypted && config.keyring && hasAnswers) {
          const effectiveBundleId = res.bundle_id || args.bundle_id;
          let failedDecryptions = 0;
          const decryptedItems = [];
          for (const item of res.items) {
            const g = await decryptReviewSideIfNeeded(
              item.golden,
              true,
              config.keyring,
              cacheId,
              effectiveBundleId,
              res.summary.golden_version,
              item.question,
            );
            const c = await decryptReviewSideIfNeeded(
              item.candidate,
              true,
              config.keyring,
              cacheId,
              effectiveBundleId,
              res.summary.candidate_version,
              item.question,
            );
            if (g.failed || c.failed) {
              failedDecryptions++;
            }
            decryptedItems.push({
              ...item,
              ...(g.side !== undefined ? { golden: g.side } : {}),
              ...(c.side !== undefined ? { candidate: c.side } : {}),
            });
          }
          if (failedDecryptions > 0) {
            return formatToolError(
              new Error(
                "One or more encrypted Golden Lock review answers could not be decrypted with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).",
              ),
              config.apiKey,
            );
          }
          items = decryptedItems;
        }

        const structured = { ...res, items };
        const s = structured.summary;
        const summary = `Change Review for '${structured.bundle_id}' (${s.golden_version} -> ${s.candidate_version}): ${s.changed_count} changed, ${s.added_in_candidate_count} added, ${s.missing_in_candidate_count} missing, ${s.unchanged_count} unchanged (ready_to_approve: ${s.ready_to_approve}).`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "golden_lock_history",
    {
      title: "List Golden Lock audit history",
      description:
        "Retrieve the immutable audit timeline of Golden Lock transitions (locked, frozen, unfrozen, approved, rolled_back, unlocked) for a bundle.",
      inputSchema: goldenLockHistoryInputSchema,
      outputSchema: goldenLockHistoryOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.goldenHistory(
          cacheId,
          {
            bundle_id: args.bundle_id,
            limit: args.limit,
            cursor: args.cursor,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const structured = {
          cache_id: cacheId,
          bundle_id: args.bundle_id,
          items: res.items,
          ...(res.next_cursor !== undefined ? { next_cursor: res.next_cursor } : {}),
        };
        const summary = `Returned ${structured.items.length} Golden Lock history event(s) for '${args.bundle_id}'${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return formatJsonToolResult(summary, structured);
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "answer_store_find_duplicates",
    {
      title: "Find duplicate questions in bundle",
      description:
        "Scan a bundle version for near-duplicate stored questions and report confidence scores and whether their answers match.",
      inputSchema: answerStoreFindDuplicatesInputSchema,
      outputSchema: answerStoreFindDuplicatesOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.findDuplicateEntries(
          cacheId,
          {
            bundle_id: args.bundle_id,
            bundle_version: args.bundle_version,
            limit: args.limit,
          },
          { signal: ctx.mcpReq.signal },
        );
        const summary = `Found ${res.pairs.length} duplicate question pair(s) in '${res.bundle_id}' (version '${res.bundle_version}').`;
        return formatJsonToolResult(summary, { ...res });
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "answer_store_bundle_aliases",
    {
      title: "List bundle redirect aliases",
      description:
        "List active bundle redirect aliases (source_bundle_id -> target_bundle_id) created by bundle merges, optionally filtered by target_bundle_id.",
      inputSchema: answerStoreBundleAliasesInputSchema,
      outputSchema: answerStoreBundleAliasesOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await answerStore.bundleAliases(
          cacheId,
          {
            target_bundle_id: args.target_bundle_id,
            consistent: args.consistent,
          },
          { signal: ctx.mcpReq.signal },
        );
        const summary = `Returned ${res.aliases.length} active bundle alias(es).`;
        return formatJsonToolResult(summary, { ...res });
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  // =========================================================================
  // Mutating & Governance tools (omitted entirely in read-only mode)
  // =========================================================================

  if (!config.readOnly) {
    server.registerTool(
      "cache_set",
      {
        title: "Store cached answer",
        description:
          "Store a question and verified answer in Semcache under a bundle and optional version, overwriting any existing entry for that exact question unless conditional-write guards (only_if_new, if_match, if_revision) are provided.",
        inputSchema: cacheSetInputSchema,
        outputSchema: cacheSetOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const expireInSeconds =
            args.expire_in_seconds === undefined && args.expire_at === undefined
              ? config.defaultExpireInSeconds
              : args.expire_in_seconds;
          // Sanitize question before sealing AAD so it matches server-side sanitization (BB-294),
          // and route directly through answerStore.cacheSet so bundle_version is returned (BB-292).
          const cleanQuestion = sanitizeQuestion(args.question);
          let wireAnswer = args.answer;
          let answerEncrypted: boolean | undefined;
          if (config.keyring) {
            const sealed = await encryptAnswer(
              config.keyring,
              {
                cacheId,
                bundleId: args.bundle_id,
                bundleVersion: args.bundle_version ?? DEFAULT_BUNDLE_VERSION,
                question: cleanQuestion,
              },
              args.answer,
            );
            wireAnswer = encodeBase64(sealed);
            answerEncrypted = true;
          }
          const res = await answerStore.cacheSet(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              question: cleanQuestion,
              answer: wireAnswer,
              answer_encrypted: answerEncrypted,
              only_if_new: args.only_if_new,
              if_match: args.if_match,
              if_revision: args.if_revision,
              expire_in_seconds: expireInSeconds,
              expire_at: args.expire_at,
            },
            { signal: ctx.mcpReq.signal },
          );
          const structured = {
            cache_id: res.cache_id,
            stored: res.stored,
            ...(res.etag !== undefined ? { etag: res.etag } : {}),
            ...(res.revision !== undefined ? { revision: res.revision } : {}),
            ...(res.bundle_version !== undefined ? { bundle_version: res.bundle_version } : {}),
          };
          const versionNote = structured.bundle_version
            ? ` in version '${structured.bundle_version}'`
            : "";
          const text = structured.stored
            ? `Stored entry${versionNote} (revision ${structured.revision ?? 1}).`
            : "Entry was not stored (conditional write precondition did not match).";
          return {
            content: [{ type: "text", text }],
            structuredContent: structured,
          };
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "cache_delete",
      {
        title: "Delete a cached entry",
        description:
          "Delete a single cached question entry by exact saved question text, bundle_id, and optional bundle_version. Pass if_revision (>= 1) to delete only if the stored revision still matches.",
        inputSchema: cacheDeleteInputSchema,
        outputSchema: cacheDeleteOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const structured =
            args.if_revision !== undefined
              ? await answerStore.deleteEntry(
                  cacheId,
                  {
                    bundle_id: args.bundle_id,
                    bundle_version: args.bundle_version,
                    question: args.question,
                    if_revision: args.if_revision,
                  },
                  { signal: ctx.mcpReq.signal },
                )
              : (() =>
                  client
                    .delete(
                      cacheId,
                      {
                        bundleId: args.bundle_id,
                        bundleVersion: args.bundle_version,
                        question: args.question,
                      },
                      { signal: ctx.mcpReq.signal },
                    )
                    .then((res) => ({
                      cache_id: res.cacheId,
                      deleted: res.deleted,
                    })))();
          const resolved = await structured;
          return {
            content: [
              {
                type: "text",
                text: resolved.deleted
                  ? "Entry deleted."
                  : args.if_revision !== undefined
                    ? "Entry was not deleted (not found or revision did not match if_revision)."
                    : "No matching entry was found to delete.",
              },
            ],
            structuredContent: resolved,
          };
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "cache_delete_bundle",
      {
        title: "Delete an entire bundle",
        description:
          "Permanently remove an entire bundle and all of its recorded versions and cached answers from a cache.",
        inputSchema: cacheDeleteBundleInputSchema,
        outputSchema: cacheDeleteBundleOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await client.deleteBundle(cacheId, args.bundle_id, {
            signal: ctx.mcpReq.signal,
          });
          const structured = {
            cache_id: res.cacheId,
            bundle_id: args.bundle_id,
            deleted: res.deleted,
          };
          return {
            content: [
              {
                type: "text",
                text: structured.deleted
                  ? `Bundle '${args.bundle_id}' deleted.`
                  : `Bundle '${args.bundle_id}' was not found.`,
              },
            ],
            structuredContent: structured,
          };
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    // --- Enterprise Answer Store curation & metadata tools ---

    server.registerTool(
      "answer_store_verify_entry",
      {
        title: "Verify an Answer Store entry",
        description:
          "Mark an existing stored Q&A entry as human_verified and record optional governance rationale in the audit trail.",
        inputSchema: answerStoreVerifyEntryInputSchema,
        outputSchema: answerStoreVerifyEntryOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.verifyEntry(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              question: args.question,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const encrypted = Boolean(res.encrypted);
          let entry = res.entry;
          if (entry.answer !== undefined) {
            const contractErr = checkEncryptionContract(encrypted, Boolean(config.keyring));
            if (contractErr) {
              return formatToolError(
                new Error(
                  `Entry in '${entry.bundle_id}' (version '${entry.bundle_version}', revision ${entry.revision}) was verified on the server, but its answer could not be displayed: ${contractErr}`,
                ),
                config.apiKey,
              );
            }
            if (encrypted && config.keyring) {
              try {
                const plaintext = await decryptAnswer(
                  config.keyring,
                  {
                    cacheId,
                    bundleId: entry.bundle_id,
                    bundleVersion: entry.bundle_version,
                    question: entry.question,
                  },
                  decodeBase64(entry.answer),
                );
                entry = { ...entry, answer: plaintext };
              } catch {
                return formatToolError(
                  new Error(
                    `Entry in '${entry.bundle_id}' (version '${entry.bundle_version}', revision ${entry.revision}) was verified on the server, but its answer could not be decrypted with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).`,
                  ),
                  config.apiKey,
                );
              }
            }
          }
          const structured = { ...res, entry };
          const summary = `Verified entry in '${entry.bundle_id}' (version '${entry.bundle_version}', trust_status: ${entry.trust_status ?? "human_verified"}, revision ${entry.revision}).`;
          return formatJsonToolResult(summary, structured);
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "answer_store_edit_entry",
      {
        title: "Edit an Answer Store entry",
        description:
          "Edit the canonical question wording and/or answer text of a stored entry, marking it human_edited with automatic meaning-equivalence and sibling-collision protection.",
        inputSchema: answerStoreEditEntryInputSchema,
        outputSchema: answerStoreEditEntryOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          if (args.new_question === undefined && args.new_answer === undefined) {
            return formatToolError(
              new Error("At least one of new_question or new_answer must be provided."),
              config.apiKey,
            );
          }
          if (config.keyring && args.new_answer !== undefined) {
            return formatToolError(
              new Error(
                "Refusing to send plaintext new_answer because a local encryption key (SEMCACHE_ENCRYPTION_KEY) is configured. answer_store_edit_entry does not support client-side encrypted answer updates; use cache_set to store a locally encrypted answer instead.",
              ),
              config.apiKey,
            );
          }
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.editEntry(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              original_question: args.original_question,
              new_question: args.new_question,
              new_answer: args.new_answer,
              allow_meaning_change: args.allow_meaning_change,
              reason: args.reason,
              if_match: args.if_match,
              if_revision: args.if_revision,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Edited entry in '${res.entry.bundle_id}' (version '${res.entry.bundle_version}', revision ${res.entry.revision}, trust_status: ${res.entry.trust_status ?? "human_edited"}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "answer_store_set_bundle_metadata",
      {
        title: "Replace bundle metadata and document manifest",
        description:
          "Replace bundle-level catalog metadata (title, description, tags, owner_team — all four catalog fields are replaced together; any omitted field clears its existing value) and optionally update version metadata (version_label, change_note, metadata-only source documents manifest) for a bundle.",
        inputSchema: answerStoreSetBundleMetadataInputSchema,
        outputSchema: answerStoreSetBundleMetadataOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.setBundleMetadata(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              title: args.title,
              description: args.description,
              tags: args.tags,
              owner_team: args.owner_team,
              version_label: args.version_label,
              change_note: args.change_note,
              documents: args.documents,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Updated metadata for bundle '${res.bundle_id}'${res.bundle_version ? ` (version '${res.bundle_version}')` : ""}.`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    // --- Golden Lock lifecycle tools ---

    server.registerTool(
      "golden_lock_lock",
      {
        title: "Lock bundle to a Golden version",
        description:
          "Pin a bundle to a baseline bundle_version as its active Golden version so production lookups serve only approved answers until a newer candidate is reviewed and promoted.",
        inputSchema: goldenLockLockInputSchema,
        outputSchema: goldenLockLockOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenLock(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              expected_version_hash: args.expected_version_hash,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Locked bundle '${res.bundle_id}' to Golden version '${res.golden_version ?? args.bundle_version}' (lock_revision ${res.lock_revision}, ${res.entry_count} entries).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "golden_lock_freeze",
      {
        title: "Freeze candidate version for review",
        description:
          "Freeze a staged candidate version so no further edits or writes can alter it during Change Review, returning its immutable version_hash.",
        inputSchema: goldenLockFreezeInputSchema,
        outputSchema: goldenLockFreezeOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenFreeze(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Froze candidate version '${res.bundle_version}' of bundle '${res.bundle_id}' (${res.entry_count} entries, version_hash: ${res.version_hash}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "golden_lock_unfreeze",
      {
        title: "Unfreeze candidate version",
        description:
          "Unfreeze a previously frozen candidate version so additional edits or entries can be staged before re-freezing for approval.",
        inputSchema: goldenLockFreezeInputSchema,
        outputSchema: goldenLockFreezeOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenUnfreeze(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Unfroze candidate version '${res.bundle_version}' of bundle '${res.bundle_id}' (frozen_for_review: ${res.frozen_for_review}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "golden_lock_copy_version",
      {
        title: "Copy entries between bundle versions",
        description:
          "Carry unchanged entries forward from from_version into an unfrozen candidate to_version without regenerating unchanged answers.",
        inputSchema: goldenLockCopyVersionInputSchema,
        outputSchema: goldenLockCopyVersionOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenCopyVersion(
            cacheId,
            {
              bundle_id: args.bundle_id,
              from_version: args.from_version,
              to_version: args.to_version,
              questions: args.questions,
              overwrite: args.overwrite,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Copied ${res.copied_count} entry(s) from '${res.from_version}' to '${res.to_version}' in bundle '${res.bundle_id}' (skipped ${res.skipped_count}, to_version_hash: ${res.to_version_hash}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "golden_lock_approve",
      {
        title: "Approve candidate or roll back Golden Lock",
        description:
          "Atomically promote a reviewed candidate version to become the active Golden version, or perform a 1-click rollback to a previously approved rollback baseline, guarded by expected_version_hash.",
        inputSchema: goldenLockApproveInputSchema,
        outputSchema: goldenLockApproveOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenApprove(
            cacheId,
            {
              bundle_id: args.bundle_id,
              bundle_version: args.bundle_version,
              expected_version_hash: args.expected_version_hash,
              expected_golden_version: args.expected_golden_version,
              expected_lock_revision: args.expected_lock_revision,
              allow_missing_keys: args.allow_missing_keys,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const verb = res.action === "rolled_back" ? "Rolled back" : "Approved";
          const summary = `${verb} bundle '${res.bundle_id}' from '${res.previous_golden_version}' to '${res.golden_version ?? args.bundle_version}' (lock_revision ${res.lock_revision}, missing_keys_count: ${res.missing_keys_count}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );

    server.registerTool(
      "golden_lock_unlock",
      {
        title: "Unlock a Golden Locked bundle",
        description:
          "Remove the active Golden Lock from a bundle so lookups resume serving caller-requested bundle versions directly.",
        inputSchema: goldenLockUnlockInputSchema,
        outputSchema: goldenLockUnlockOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) => {
        try {
          const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
          const res = await answerStore.goldenUnlock(
            cacheId,
            {
              bundle_id: args.bundle_id,
              expected_golden_version: args.expected_golden_version,
              expected_lock_revision: args.expected_lock_revision,
              reason: args.reason,
            },
            { signal: ctx.mcpReq.signal },
          );
          const summary = `Unlocked bundle '${res.bundle_id}' (lock_revision ${res.lock_revision}).`;
          return formatJsonToolResult(summary, { ...res });
        } catch (err) {
          return formatToolError(err, config.apiKey);
        }
      },
    );
  }

  // --- Reusable MCP Prompt ---
  server.registerPrompt(
    "compare-bundle-versions",
    {
      title: "Compare Bundle Versions",
      description:
        "Guide an assistant to compare cached answers between two versions of a bundle using cache_diff and summarize material changes.",
      argsSchema: compareBundleVersionsPromptArgsSchema,
    },
    ({ bundle_id, from_version, to_version, questions, cache_id }) => {
      const targetCache = cache_id ?? config.defaultCacheId;
      const cacheClause = targetCache ? ` in cache '${targetCache}'` : "";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Compare answers for bundle '${bundle_id}'${cacheClause} from version '${from_version}' to '${to_version}'.`,
                `Call the cache_diff tool for each of these questions:`,
                questions,
                "",
                "Then present a clear summary separating:",
                "1. Answers that changed (showing old vs. new answer)",
                "2. Answers that stayed unchanged",
                "3. Questions missing in either version",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}
