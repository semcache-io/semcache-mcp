import * as z from "zod";

const cacheIdField = z
  .string()
  .min(1)
  .optional()
  .describe("Target cache UUID. Optional when a default SEMCACHE_CACHE_ID is configured.");

// --- Shared building-block schemas ---

export const actorSchema = z.object({
  kind: z.enum(["api_key", "user", "system"]),
  id: z.string().optional(),
  label: z.string().optional(),
});

export const trustStatusSchema = z.enum(["auto_cached", "human_verified", "human_edited"]);

export const sourceCitationSchema = z.object({
  doc: z.string().min(1),
  section: z.string().optional(),
  page: z.string().optional(),
});

export const entryProvenanceSchema = z.object({
  agent: z.string().optional(),
  model: z.string().optional(),
  prompt_version: z.string().optional(),
  citations: z.array(sourceCitationSchema).optional(),
  trace_id: z.string().optional(),
  custom: z.unknown().optional(),
});

export const documentManifestEntrySchema = z.object({
  doc_id: z.string().min(1).optional().describe("Stable logical document identifier across revisions."),
  title: z.string().optional().describe("Human-readable document title."),
  filename: z.string().min(1).describe("Source document filename."),
  description: z.string().optional().describe("Short description of the source document."),
  hash: z.string().min(1).describe("Content hash (for example sha256:...) of the source document."),
  size_bytes: z.number().int().nonnegative().describe("Document size in bytes."),
  mime_type: z.string().optional().describe("Optional MIME type (for example application/pdf)."),
  source_url: z.string().optional().describe("Optional external source URL."),
  created_at: z.string().optional().describe("Optional RFC 3339 creation timestamp."),
  updated_at: z.string().optional().describe("Optional RFC 3339 last-modified timestamp."),
});

export const documentDiffItemSchema = z.object({
  doc_key: z.string(),
  status: z.enum(["unchanged", "modified", "added", "removed"]),
  from: documentManifestEntrySchema.optional(),
  to: documentManifestEntrySchema.optional(),
});

export const textDiffSegmentSchema = z.object({
  op: z.enum(["equal", "insert", "delete"]),
  text: z.string(),
});

export const textDiffPayloadSchema = z.object({
  changed: z.boolean(),
  granularity: z.enum(["word", "line", "summary_only"]),
  segments: z.array(textDiffSegmentSchema),
  inserted_chars: z.number().int().nonnegative(),
  deleted_chars: z.number().int().nonnegative(),
});

export const candidateSchema = z.object({
  question: z.string(),
  answer: z.string(),
  etag: z.string(),
  revision: z.number().int(),
  probability: z.number(),
  matched_by: z.enum(["exact_text", "meaning"]),
  trust_status: trustStatusSchema.optional(),
  provenance: entryProvenanceSchema.optional(),
});

export const goldenLockMetaSchema = z.object({
  golden_version: z.string(),
  bypassed: z.boolean(),
});

// --- cache_get ---

export const cacheGetInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Logical document or knowledge bundle identifier."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional bundle version identifier. When omitted, standard caches default to "default", while Answer Store caches automatically serve the Golden-Locked version or the newest non-empty version.',
    ),
  question: z.string().min(1).describe("Question to look up (exact or rephrased)."),
  k: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe("Maximum number of matched candidates to return (1–5, default 1)."),
  consistent: z
    .boolean()
    .optional()
    .describe("Set true for read-your-writes consistency right after storing an answer."),
});

export const cacheGetOutputSchema = z.object({
  hit: z.boolean(),
  cache_id: z.string(),
  encrypted: z.boolean(),
  served_bundle_id: z.string().optional(),
  served_bundle_version: z.string().optional(),
  golden_lock: goldenLockMetaSchema.optional(),
  reason: z.enum(["no_entries", "no_match", "unavailable"]).optional(),
  candidates: z.array(candidateSchema),
});

// --- cache_set ---

export const cacheSetInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Logical document or knowledge bundle identifier."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional bundle version identifier. When omitted, standard caches default to "default", while Answer Store caches auto-select "v1" or stage into an open draft when Golden-Locked.',
    ),
  question: z.string().min(1).describe("Canonical question text to store."),
  answer: z
    .string()
    .refine((v) => v.trim().length > 0, {
      message: "answer must not be empty or whitespace-only",
    })
    .describe("Answer text to cache (encrypted locally with AES-256-GCM when a keyring is configured)."),
  expire_in_seconds: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Relative TTL in seconds (> 0). Mutually exclusive with expire_at."),
  expire_at: z
    .string()
    .min(1)
    .optional()
    .describe("Absolute RFC 3339 expiration timestamp in the future. Mutually exclusive with expire_in_seconds."),
  only_if_new: z
    .boolean()
    .optional()
    .describe("Store only if this exact question is not already cached. Mutually exclusive with if_match and if_revision."),
  if_match: z
    .string()
    .min(1)
    .optional()
    .describe("Update only if the stored entry ETag matches. Mutually exclusive with only_if_new and if_revision."),
  if_revision: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Update only if the stored entry revision equals this integer (>= 1). Mutually exclusive with only_if_new and if_match."),
});

export const cacheSetOutputSchema = z.object({
  cache_id: z.string(),
  stored: z.boolean(),
  etag: z.string().optional(),
  revision: z.number().int().optional(),
  bundle_version: z.string().optional(),
});

// --- cache_diff ---

export const diffSideSchema = z.object({
  bundle_version: z.string(),
  candidate: candidateSchema.optional(),
  answer_digest: z.string().optional(),
  reason: z.enum(["no_entries", "no_match", "unavailable"]).optional(),
});

export const cacheDiffInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to compare across versions."),
  from_version: z.string().min(1).describe("Baseline bundle version."),
  to_version: z.string().min(1).describe("Target bundle version to compare against."),
  question: z.string().min(1).describe("Question to compare across both versions."),
});

export const cacheDiffOutputSchema = z.object({
  cache_id: z.string(),
  encrypted: z.boolean(),
  question: z.string(),
  answer_changed: z.boolean().optional(),
  from: diffSideSchema,
  to: diffSideSchema,
});

// --- cache_delete ---

export const cacheDeleteInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier containing the entry."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe('Optional bundle version (defaults to "default" when omitted).'),
  question: z.string().min(1).describe("Exact saved question text to delete."),
  if_revision: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      "Optional expected entry revision guard (>= 1). Delete only if the live entry revision equals this integer; returns deleted: false on a stale revision.",
    ),
});

export const cacheDeleteOutputSchema = z.object({
  cache_id: z.string(),
  deleted: z.boolean(),
});

// --- cache_delete_bundle ---

export const cacheDeleteBundleInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z
    .string()
    .min(1)
    .describe("Bundle identifier to delete completely, including all versions and entries."),
});

export const cacheDeleteBundleOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  deleted: z.boolean(),
});

// --- cache_list_entries ---

export const entryRecordSchema = z.object({
  id: z.string(),
  bundle_id: z.string(),
  bundle_version: z.string(),
  question: z.string(),
  answer: z.string().optional(),
  answer_bytes: z.number().int(),
  etag: z.string(),
  revision: z.number().int(),
  trust_status: trustStatusSchema.optional(),
  verified_by: actorSchema.optional(),
  verified_at: z.string().optional(),
  verification_reason: z.string().optional(),
  provenance: entryProvenanceSchema.optional(),
  hits_30d: z.number().int().nonnegative().optional(),
  pending_v2_update: z.boolean().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string().optional(),
});

export const cacheListEntriesInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).optional().describe("Optional filter by bundle identifier."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe("Optional filter by bundle version (omitted automatically if all_versions is true)."),
  match: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive wildcard pattern (* and ?) matched against stored questions."),
  include_answers: z
    .boolean()
    .optional()
    .describe("Include saved answers in returned records (default false: metadata only)."),
  all_versions: z
    .boolean()
    .optional()
    .describe("Include older bundle versions instead of only the latest version per entry (default false)."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum entries to return per page."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const cacheListEntriesOutputSchema = z.object({
  cache_id: z.string(),
  encrypted: z.boolean(),
  items: z.array(entryRecordSchema),
  next_cursor: z.string().optional(),
});

// --- cache_list_bundles ---

export const bundleSummarySchema = z.object({
  bundle_id: z.string(),
  created_at: z.string(),
  version_count: z.number().int(),
  entry_count: z.number().int(),
});

export const cacheListBundlesInputSchema = z.object({
  cache_id: cacheIdField,
  match: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive wildcard pattern (* and ?) matched against bundle_id."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum bundles to return per page."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const cacheListBundlesOutputSchema = z.object({
  cache_id: z.string(),
  items: z.array(bundleSummarySchema),
  next_cursor: z.string().optional(),
});

// --- cache_bundle_versions ---

export const bundleVersionRecordSchema = z.object({
  bundle_version: z.string(),
  previous_version: z.string().optional(),
  first_seen_at: z.string(),
  is_golden: z.boolean().optional(),
  frozen_for_review: z.boolean().optional(),
  entry_count: z.number().int().nonnegative().optional(),
  version_hash: z.string().optional(),
  version_label: z.string().optional(),
  change_note: z.string().optional(),
  documents: z.array(documentManifestEntrySchema).optional(),
});

export const cacheBundleVersionsInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier whose recorded versions to list."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum versions to return per page."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const cacheBundleVersionsOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  items: z.array(bundleVersionRecordSchema),
  next_cursor: z.string().optional(),
});

// --- list_regions ---

export const listRegionsInputSchema = z.object({});

export const regionInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  short_label: z.string(),
  endpoint: z.string(),
  accepts_new_caches: z.boolean(),
});

export const listRegionsOutputSchema = z.object({
  global_endpoint: z.string(),
  regions: z.array(regionInfoSchema),
});

// --- compute_bundle_version ---

export const computeBundleVersionInputSchema = z.object({
  parts: z
    .array(
      z.object({
        name: z.string().min(1).describe("Stable document or file name (e.g. 'handbook.md')."),
        content: z.string().describe("Document text or content digest to include in the fingerprint."),
      }),
    )
    .min(1)
    .describe("Named content parts hashed into a deterministic order-independent bundle_version."),
});

export const computeBundleVersionOutputSchema = z.object({
  bundle_version: z.string(),
  part_count: z.number().int(),
});

// ===========================================================================
// Enterprise Answer Store & Golden Lock schemas
// ===========================================================================

export const goldenLockActionSchema = z.enum([
  "locked",
  "frozen",
  "unfrozen",
  "approved",
  "rolled_back",
  "unlocked",
]);

export const goldenLockRecordSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  locked: z.boolean(),
  golden_version: z.string().optional(),
  version_hash: z.string().optional(),
  lock_revision: z.number().int().nonnegative(),
  entry_count: z.number().int().nonnegative(),
  locked_at: z.string().optional(),
  locked_by: actorSchema.optional(),
  reason: z.string().optional(),
});

export const pendingVersionSummarySchema = z.object({
  bundle_version: z.string(),
  entry_count: z.number().int().nonnegative(),
  first_seen_at: z.string(),
  frozen_for_review: z.boolean(),
  version_hash: z.string(),
  version_label: z.string().optional(),
  change_note: z.string().optional(),
});

// --- answer_store_faq_query ---

export const livingFaqEntrySchema = z.object({
  entry_id: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  question: z.string(),
  answer: z.string(),
  trust_status: trustStatusSchema,
  verified_at: z.string().optional(),
  hits_30d: z.number().int().nonnegative(),
  provenance: entryProvenanceSchema.optional(),
  confidence: z.number().optional(),
});

export const livingFaqBundleGroupSchema = z.object({
  bundle_id: z.string(),
  bundle_version: z.string(),
  title: z.string().optional(),
  owner_team: z.string().optional(),
  tags: z.array(z.string()),
  golden_version: z.string().optional(),
  documents: z.array(documentManifestEntrySchema),
  entries: z.array(livingFaqEntrySchema),
});

export const answerStoreFaqQueryInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).optional().describe("Optional filter to a single knowledge bundle."),
  query: z.string().min(1).optional().describe("Optional natural-language search query across Living FAQ entries."),
  verified_or_locked_only: z
    .boolean()
    .optional()
    .describe("When true (default), return only human-verified, human-edited, or Golden-Locked answers."),
  owner_team: z.string().min(1).optional().describe("Optional filter by bundle owner team."),
  tag: z.string().min(1).optional().describe("Optional filter by bundle tag."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum matching entries to return per page (1–200)."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
});

export const answerStoreFaqQueryOutputSchema = z.object({
  cache_id: z.string(),
  groups: z.array(livingFaqBundleGroupSchema),
  next_cursor: z.string().optional(),
});

// --- answer_store_faq_export ---

export const livingFaqExportFormatSchema = z.enum(["markdown", "pdf", "csv", "json"]);

export const answerStoreFaqExportInputSchema = z.object({
  cache_id: cacheIdField,
  format: livingFaqExportFormatSchema.describe("Export format: markdown, csv, json (UTF-8 text), or pdf (base64)."),
  bundle_id: z.string().min(1).optional().describe("Optional filter to export a single bundle."),
  verified_or_locked_only: z
    .boolean()
    .optional()
    .describe("When true (default), include only human-verified, human-edited, or Golden-Locked answers."),
  owner_team: z.string().min(1).optional().describe("Optional filter by bundle owner team."),
  tag: z.string().min(1).optional().describe("Optional filter by bundle tag."),
});

export const answerStoreFaqExportOutputSchema = z.object({
  cache_id: z.string(),
  format: livingFaqExportFormatSchema,
  content_type: z.string(),
  filename: z.string().optional(),
  encoding: z.enum(["utf-8", "base64"]),
  bytes: z.number().int().nonnegative(),
  content: z.string(),
});

// --- golden_lock_status ---

export const goldenLockStatusInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to inspect Golden Lock status for."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const goldenLockStatusOutputSchema = goldenLockRecordSchema.extend({
  pending_versions: z.array(pendingVersionSummarySchema),
  rollback_versions: z.array(pendingVersionSummarySchema),
});

// --- golden_lock_list ---

export const goldenLockStatusSummarySchema = z.object({
  bundle_id: z.string(),
  title: z.string().optional(),
  golden_version: z.string(),
  lock_revision: z.number().int().nonnegative(),
  entry_count: z.number().int().nonnegative(),
  locked_at: z.string(),
  pending_version_count: z.number().int().nonnegative(),
  newest_pending_version: pendingVersionSummarySchema.optional(),
});

export const goldenLockListInputSchema = z.object({
  cache_id: cacheIdField,
  match: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive wildcard pattern (* and ?) matched against bundle_id."),
  pending_only: z
    .boolean()
    .optional()
    .describe("When true, list only locked bundles with staged candidate versions awaiting review."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum locked bundles to return per page (1–200)."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const goldenLockListOutputSchema = z.object({
  cache_id: z.string(),
  items: z.array(goldenLockStatusSummarySchema),
  next_cursor: z.string().optional(),
});

// --- golden_lock_review ---

export const goldenReviewItemStatusSchema = z.enum([
  "unchanged",
  "changed",
  "missing_in_candidate",
  "added_in_candidate",
]);

export const goldenReviewSummarySchema = z.object({
  golden_version: z.string(),
  golden_version_hash: z.string(),
  candidate_version: z.string(),
  candidate_version_hash: z.string(),
  candidate_frozen_for_review: z.boolean(),
  golden_entry_count: z.number().int().nonnegative(),
  candidate_entry_count: z.number().int().nonnegative(),
  unchanged_count: z.number().int().nonnegative(),
  changed_count: z.number().int().nonnegative(),
  missing_in_candidate_count: z.number().int().nonnegative(),
  added_in_candidate_count: z.number().int().nonnegative(),
  ready_to_approve: z.boolean(),
});

export const goldenReviewSideSchema = z.object({
  answer: z.string().optional(),
  answer_digest: z.string(),
  answer_bytes: z.number().int().nonnegative(),
  etag: z.string(),
  revision: z.number().int(),
  trust_status: trustStatusSchema,
  updated_at: z.string(),
});

export const goldenReviewItemSchema = z.object({
  question: z.string(),
  status: goldenReviewItemStatusSchema,
  golden: goldenReviewSideSchema.optional(),
  candidate: goldenReviewSideSchema.optional(),
  text_diff: textDiffPayloadSchema.optional(),
});

export const goldenLockReviewInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Locked bundle identifier to review."),
  candidate_version: z.string().min(1).describe("Staged candidate version to compare against the active Golden version."),
  status_filter: z
    .array(goldenReviewItemStatusSchema)
    .min(1)
    .optional()
    .describe("Optional list of item statuses to include (unchanged, changed, missing_in_candidate, added_in_candidate)."),
  match: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive wildcard pattern (* and ?) matched against question text."),
  include_answers: z
    .boolean()
    .optional()
    .describe("Include answer text on review sides (default true on server; set false for metadata-only diff)."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum review rows to return per page (1–200)."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const goldenLockReviewOutputSchema = z.object({
  cache_id: z.string(),
  encrypted: z.boolean(),
  bundle_id: z.string(),
  summary: goldenReviewSummarySchema,
  document_diffs: z.array(documentDiffItemSchema),
  items: z.array(goldenReviewItemSchema),
  next_cursor: z.string().optional(),
});

// --- golden_lock_history ---

export const goldenLockHistoryRecordSchema = z.object({
  id: z.string(),
  action: goldenLockActionSchema,
  from_version: z.string().optional(),
  to_version: z.string().optional(),
  version_hash: z.string().optional(),
  lock_revision: z.number().int().nonnegative(),
  actor: actorSchema,
  reason: z.string().optional(),
  created_at: z.string(),
});

export const goldenLockHistoryInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier whose Golden Lock audit history to list."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum history events to return per page (1–200)."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const goldenLockHistoryOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  items: z.array(goldenLockHistoryRecordSchema),
  next_cursor: z.string().optional(),
});

// --- answer_store_find_duplicates ---

export const duplicateEntryPairRecordSchema = z.object({
  primary_question: z.string(),
  duplicate_question: z.string(),
  confidence: z.number(),
  answers_match: z.boolean(),
});

export const answerStoreFindDuplicatesInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to scan for near-duplicate questions."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe('Optional bundle version (defaults to "default" when omitted).'),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum duplicate pairs to return (1–200)."),
});

export const answerStoreFindDuplicatesOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  bundle_version: z.string(),
  pairs: z.array(duplicateEntryPairRecordSchema),
});

// --- answer_store_bundle_aliases ---

export const bundleAliasRecordSchema = z.object({
  source_bundle_id: z.string(),
  target_bundle_id: z.string(),
  created_by: actorSchema,
  created_at: z.string(),
});

export const answerStoreBundleAliasesInputSchema = z.object({
  cache_id: cacheIdField,
  target_bundle_id: z
    .string()
    .min(1)
    .optional()
    .describe("Optional filter to list only aliases pointing to this canonical target bundle_id."),
  consistent: z.boolean().optional().describe("Set true for read-your-writes consistency."),
});

export const answerStoreBundleAliasesOutputSchema = z.object({
  cache_id: z.string(),
  aliases: z.array(bundleAliasRecordSchema),
});

// --- answer_store_verify_entry ---

export const answerStoreVerifyEntryInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier containing the entry to verify."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe('Optional bundle version (defaults to "default" when omitted).'),
  question: z.string().min(1).describe("Exact stored question text to mark as human_verified."),
  reason: z.string().optional().describe("Optional governance reason recorded in the audit trail."),
});

export const answerStoreVerifyEntryOutputSchema = z.object({
  cache_id: z.string(),
  encrypted: z.boolean().optional(),
  entry: entryRecordSchema,
});

// --- answer_store_edit_entry ---

export const collidingEntryRecordSchema = z.object({
  entry_id: z.string(),
  question: z.string(),
  confidence: z.number(),
});

export const equivalenceCheckResultSchema = z.object({
  equivalent: z.boolean(),
  confidence: z.number(),
  colliding_entries: z.array(collidingEntryRecordSchema),
});

export const answerStoreEditEntryInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier containing the entry to edit."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe('Optional bundle version (defaults to "default" when omitted).'),
  original_question: z.string().min(1).describe("Exact stored question text to edit."),
  new_question: z
    .string()
    .min(1)
    .optional()
    .describe("Optional updated canonical question wording (checked for meaning equivalence and sibling collisions)."),
  new_answer: z
    .string()
    .refine((v) => v.trim().length > 0, {
      message: "new_answer must not be empty or whitespace-only",
    })
    .optional()
    .describe("Optional updated answer text (must be non-blank when supplied)."),
  allow_meaning_change: z
    .boolean()
    .optional()
    .describe("Set true to permit a question rewrite that changes the original question meaning."),
  reason: z.string().optional().describe("Optional edit rationale recorded in the audit trail."),
  if_match: z.string().min(1).optional().describe("Optional expected entry ETag guard."),
  if_revision: z.number().int().min(1).optional().describe("Optional expected entry revision guard (>= 1)."),
});

export const answerStoreEditEntryOutputSchema = z.object({
  cache_id: z.string(),
  entry: entryRecordSchema,
  equivalence: equivalenceCheckResultSchema.optional(),
});

// --- answer_store_set_bundle_metadata ---

export const answerStoreSetBundleMetadataInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to update metadata for."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe("Optional bundle version when updating version_label, change_note, or documents manifest."),
  title: z
    .string()
    .optional()
    .describe("Human-readable bundle title. Catalog fields (title, description, tags, owner_team) are replaced together; omitting title clears any existing title."),
  description: z
    .string()
    .optional()
    .describe("Bundle description. Replaced together with title, tags, and owner_team; omitting description clears any existing description."),
  tags: z
    .array(z.string())
    .optional()
    .describe("Tags for Living FAQ filtering. Replaced together with title, description, and owner_team; omitting tags clears existing tags."),
  owner_team: z
    .string()
    .optional()
    .describe("Owning team name for governance and Living FAQ filtering. Replaced together with title, description, and tags; omitting owner_team clears any existing owner_team."),
  version_label: z.string().optional().describe("Human-readable label for bundle_version (for example 'Q4 2026 Policy')."),
  change_note: z.string().optional().describe("Release/change note for bundle_version."),
  documents: z
    .array(documentManifestEntrySchema)
    .optional()
    .describe("Metadata-only manifest of source documents for this bundle version (no raw file contents)."),
});

export const answerStoreSetBundleMetadataOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  bundle_version: z.string().optional(),
  updated: z.boolean(),
});

// --- golden_lock_lock ---

export const goldenLockLockInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to lock."),
  bundle_version: z.string().min(1).describe("Baseline bundle version to pin as the active Golden version."),
  expected_version_hash: z
    .string()
    .min(1)
    .optional()
    .describe("Optional version_hash guard from cache_bundle_versions to prevent locking a modified snapshot."),
  reason: z.string().optional().describe("Optional governance reason recorded in the Golden Lock audit trail."),
});

export const goldenLockLockOutputSchema = goldenLockRecordSchema;

// --- golden_lock_freeze / golden_lock_unfreeze ---

export const goldenLockFreezeInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Locked bundle identifier."),
  bundle_version: z.string().min(1).describe("Staged candidate version to freeze or unfreeze for review."),
  reason: z.string().optional().describe("Optional audit reason."),
});

export const goldenLockFreezeOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  bundle_version: z.string(),
  frozen_for_review: z.boolean(),
  version_hash: z.string(),
  entry_count: z.number().int().nonnegative(),
  frozen_at: z.string().optional(),
});

// --- golden_lock_copy_version ---

export const goldenLockCopyVersionInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier."),
  from_version: z.string().min(1).describe("Source version to copy entries from (for example the active Golden version)."),
  to_version: z.string().min(1).describe("Target unfrozen candidate version to copy entries into."),
  questions: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional subset of exact question texts to copy (omitting copies all entries from from_version)."),
  overwrite: z
    .boolean()
    .optional()
    .describe("When true, overwrite existing entries in to_version; defaults to false (skip existing)."),
});

export const goldenLockCopyVersionOutputSchema = z.object({
  cache_id: z.string(),
  bundle_id: z.string(),
  from_version: z.string(),
  to_version: z.string(),
  copied_count: z.number().int().nonnegative(),
  skipped_count: z.number().int().nonnegative(),
  to_version_hash: z.string(),
});

// --- golden_lock_approve ---

export const goldenLockApproveInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Locked bundle identifier."),
  bundle_version: z
    .string()
    .min(1)
    .describe("Candidate version to promote OR previously approved rollback version to restore."),
  expected_version_hash: z
    .string()
    .min(1)
    .describe("Required version_hash from golden_lock_review, golden_lock_freeze, or golden_lock_status (rollback_versions)."),
  expected_golden_version: z
    .string()
    .min(1)
    .optional()
    .describe("Optional guard ensuring the currently active Golden version still matches before swapping."),
  expected_lock_revision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Optional guard ensuring the Golden Lock revision has not changed concurrently."),
  allow_missing_keys: z
    .boolean()
    .optional()
    .describe("Set true to permit promotion even when candidate omits questions present in the current Golden version."),
  reason: z.string().optional().describe("Optional approval or rollback rationale recorded in the audit trail."),
});

export const goldenLockApproveOutputSchema = goldenLockRecordSchema.extend({
  previous_golden_version: z.string(),
  action: goldenLockActionSchema,
  missing_keys_count: z.number().int().nonnegative(),
});

// --- golden_lock_unlock ---

export const goldenLockUnlockInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Locked bundle identifier to unlock."),
  expected_golden_version: z
    .string()
    .min(1)
    .optional()
    .describe("Optional guard verifying the active Golden version before unlocking."),
  expected_lock_revision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Optional guard verifying the current Golden Lock revision before unlocking."),
  reason: z.string().optional().describe("Optional audit reason for unlocking the bundle."),
});

export const goldenLockUnlockOutputSchema = goldenLockRecordSchema;

// --- prompts ---

export const compareBundleVersionsPromptArgsSchema = z.object({
  bundle_id: z.string().min(1).describe("Bundle identifier to compare."),
  from_version: z.string().min(1).describe("Baseline bundle version."),
  to_version: z.string().min(1).describe("Revised bundle version."),
  questions: z
    .string()
    .min(1)
    .describe("Comma- or newline-separated questions to compare between the two versions."),
  cache_id: cacheIdField,
});
