import { McpServer } from "@modelcontextprotocol/server";
import {
  SemcacheClient,
  SemcacheError,
  bundleVersion,
  type Candidate,
  type DiffSide,
} from "@semcache/sdk";
import {
  SERVER_NAME,
  SERVER_VERSION,
  buildPublicConfigSummary,
  validateUuid,
  type SemcacheMcpConfig,
} from "./config.js";
import {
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
  listRegionsInputSchema,
  listRegionsOutputSchema,
} from "./schemas.js";

const STDERR_LOGGER = {
  debug: (...args: unknown[]) => console.error("[semcache-mcp:debug]", ...args),
  info: (...args: unknown[]) => console.error("[semcache-mcp:info]", ...args),
  warn: (...args: unknown[]) => console.error("[semcache-mcp:warn]", ...args),
  error: (...args: unknown[]) => console.error("[semcache-mcp:error]", ...args),
};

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

function formatToolError(err: unknown, apiKey: string): { isError: true; content: Array<{ type: "text"; text: string }> } {
  let message: string;
  if (err instanceof SemcacheError) {
    const parts = [`Semcache API error (${err.kind}, HTTP ${err.status}): ${err.detail}`];
    if (err.fields.length > 0) {
      parts.push(`Fields: ${err.fields.map((f) => `${f.field}: ${f.message}`).join("; ")}`);
    }
    if (err.kind === "wrong_region" && (err.region || err.endpoint)) {
      parts.push(
        `Hint: this cache belongs to region '${err.region ?? "unknown"}' (${err.endpoint ?? "see region endpoint"}). Configure SEMCACHE_REGION or SEMCACHE_ENDPOINT accordingly.`,
      );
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
  const redacted = apiKey ? message.split(apiKey).join("[REDACTED]") : message;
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
  ];
  if (config.defaultCacheId) {
    lines.push(`A default cache_id (${config.defaultCacheId}) is configured, so cache_id may be omitted on tool calls.`);
  }
  if (config.readOnly) {
    lines.push("This server is running in read-only mode; write and delete tools are disabled.");
  }
  return lines.join(" ");
}

/**
 * Creates a transport-agnostic MCP v2 (`2026-07-28`, backward-compatible with `2025-11-25`)
 * `McpServer` instance wired to `@semcache/sdk`.
 *
 * Pass `() => createSemcacheMcpServer(config)` directly to `serveStdio(...)` for local stdio
 * usage or `createMcpHandler(...)` for HTTP transports.
 */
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

  // --- Read-only tools (always registered) ---

  server.registerTool(
    "cache_get",
    {
      title: "Look up cached answer",
      description:
        "Look up a cached answer in Semcache for an exact or rephrased question within a bundle and optional version.",
      inputSchema: cacheGetInputSchema,
      outputSchema: cacheGetOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await client.get(
          cacheId,
          {
            bundleId: args.bundle_id,
            bundleVersion: args.bundle_version,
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
        const undecryptable = getUndecryptableCount(res);
        if (
          undecryptable > 0 ||
          (res.encrypted &&
            Boolean(config.keyring) &&
            res.candidates.length === 0 &&
            res.reason === undefined)
        ) {
          return formatToolError(
            new Error(
              "Cache matched encrypted answer(s), but decryption failed with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).",
            ),
            config.apiKey,
          );
        }
        const reason = normalizeMissReason(res.reason);
        const structured = {
          hit: res.candidates.length > 0,
          cache_id: res.cacheId,
          encrypted: res.encrypted,
          ...(reason !== undefined ? { reason } : {}),
          candidates: res.candidates.map(mapCandidate),
        };
        const text = structured.hit
          ? structured.candidates.length > 1
            ? `Cache HIT (${structured.candidates[0]!.matched_by}): ${structured.candidates[0]!.answer}\n${JSON.stringify(structured, null, 2)}`
            : `Cache HIT (${structured.candidates[0]!.matched_by}): ${structured.candidates[0]!.answer}`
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return {
          content: [{ type: "text", text: `${statusText}\n${JSON.stringify(structured, null, 2)}` }],
          structuredContent: structured,
        };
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await client.listEntries(
          cacheId,
          {
            bundleId: args.bundle_id,
            bundleVersion: args.all_versions ? undefined : args.bundle_version,
            match: args.match,
            includeAnswers: args.include_answers,
            allVersions: args.all_versions,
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
          const undecryptable = getUndecryptableCount(res);
          const missingDecryptedAnswer =
            res.encrypted &&
            Boolean(config.keyring) &&
            Boolean(args.include_answers) &&
            res.items.some((item) => item.answer === undefined);
          if (undecryptable > 0 || missingDecryptedAnswer) {
            return formatToolError(
              new Error(
                "One or more encrypted cache entries could not be decrypted with the configured SEMCACHE_ENCRYPTION_KEY / SEMCACHE_PREVIOUS_ENCRYPTION_KEYS. Verify your encryption key(s).",
              ),
              config.apiKey,
            );
          }
        }
        const structured = {
          cache_id: res.cacheId,
          encrypted: res.encrypted,
          items: res.items.map((item) => ({
            id: item.id,
            bundle_id: item.bundleId,
            bundle_version: item.bundleVersion,
            question: item.question,
            ...(item.answer !== undefined ? { answer: item.answer } : {}),
            answer_bytes: item.answerBytes,
            etag: item.etag,
            revision: item.revision,
            created_at: item.createdAt,
            updated_at: item.updatedAt,
            ...(item.expiresAt !== undefined ? { expires_at: item.expiresAt } : {}),
          })),
          ...(res.nextCursor !== undefined ? { next_cursor: res.nextCursor } : {}),
        };
        const summary = `Returned ${structured.items.length} entry record(s)${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return {
          content: [
            {
              type: "text",
              text: `${summary}\n${JSON.stringify(structured, null, 2)}`,
            },
          ],
          structuredContent: structured,
        };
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return {
          content: [
            {
              type: "text",
              text: `${summary}\n${JSON.stringify(structured, null, 2)}`,
            },
          ],
          structuredContent: structured,
        };
      } catch (err) {
        return formatToolError(err, config.apiKey);
      }
    },
  );

  server.registerTool(
    "cache_bundle_versions",
    {
      title: "List bundle versions",
      description: "List recorded versions of a single bundle in a Semcache cache.",
      inputSchema: cacheBundleVersionsInputSchema,
      outputSchema: cacheBundleVersionsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      try {
        const cacheId = resolveCacheId(args.cache_id, config.defaultCacheId);
        const res = await client.bundleVersions(
          cacheId,
          {
            bundleId: args.bundle_id,
            limit: args.limit,
            cursor: args.cursor,
          },
          { signal: ctx.mcpReq.signal },
        );
        const structured = {
          cache_id: cacheId,
          bundle_id: args.bundle_id,
          items: res.items.map((v) => ({
            bundle_version: v.bundleVersion,
            ...(v.previousVersion !== undefined ? { previous_version: v.previousVersion } : {}),
            first_seen_at: v.firstSeenAt,
          })),
          ...(res.nextCursor !== undefined ? { next_cursor: res.nextCursor } : {}),
        };
        const summary = `Bundle '${args.bundle_id}' has ${structured.items.length} version(s) on this page${structured.next_cursor ? ` (next_cursor: ${structured.next_cursor})` : ""}.`;
        return {
          content: [
            {
              type: "text",
              text: `${summary}\n${JSON.stringify(structured, null, 2)}`,
            },
          ],
          structuredContent: structured,
        };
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return {
          content: [
            {
              type: "text",
              text: `${summary}\n${JSON.stringify(structured, null, 2)}`,
            },
          ],
          structuredContent: structured,
        };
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

  // --- Mutating tools (omitted entirely in read-only mode) ---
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
          const res = await client.set(
            cacheId,
            {
              bundleId: args.bundle_id,
              bundleVersion: args.bundle_version,
              question: args.question,
              answer: args.answer,
              onlyIfNew: args.only_if_new,
              ifMatch: args.if_match,
              ifRevision: args.if_revision,
              expireInSeconds,
              expireAt: args.expire_at,
            },
            { signal: ctx.mcpReq.signal },
          );
          const structured = {
            cache_id: res.cacheId,
            stored: res.stored,
            ...(res.etag !== undefined ? { etag: res.etag } : {}),
            ...(res.revision !== undefined ? { revision: res.revision } : {}),
          };
          const text = structured.stored
            ? `Stored entry (revision ${structured.revision ?? 1}).`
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
          "Delete a single cached question entry by exact saved question text, bundle_id, and optional bundle_version.",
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
          const res = await client.delete(
            cacheId,
            {
              bundleId: args.bundle_id,
              bundleVersion: args.bundle_version,
              question: args.question,
            },
            { signal: ctx.mcpReq.signal },
          );
          const structured = {
            cache_id: res.cacheId,
            deleted: res.deleted,
          };
          return {
            content: [
              {
                type: "text",
                text: structured.deleted
                  ? "Entry deleted."
                  : "No matching entry was found to delete.",
              },
            ],
            structuredContent: structured,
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
