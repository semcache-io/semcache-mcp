import * as z from "zod";

const cacheIdField = z
  .string()
  .min(1)
  .optional()
  .describe("Target cache UUID. Optional when a default SEMCACHE_CACHE_ID is configured.");

export const candidateSchema = z.object({
  question: z.string(),
  answer: z.string(),
  etag: z.string(),
  revision: z.number().int(),
  probability: z.number(),
  matched_by: z.enum(["exact_text", "meaning"]),
});

// --- cache_get ---

export const cacheGetInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Logical document or knowledge bundle identifier."),
  bundle_version: z
    .string()
    .min(1)
    .optional()
    .describe('Optional bundle version identifier (defaults to "default" when omitted).'),
  question: z.string().min(1).describe("Question to look up (exact or rephrased)."),
  k: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Maximum number of matched candidates to return (default 1)."),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional match confidence threshold between 0 and 1."),
  consistent: z
    .boolean()
    .optional()
    .describe("Set true for read-your-writes consistency right after storing an answer."),
});

export const cacheGetOutputSchema = z.object({
  hit: z.boolean(),
  cache_id: z.string(),
  encrypted: z.boolean(),
  threshold_applied: z.number(),
  reason: z.enum(["no_entries", "no_match"]).optional(),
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
    .describe('Optional bundle version identifier (defaults to "default" when omitted).'),
  question: z.string().min(1).describe("Canonical question text to store."),
  answer: z
    .string()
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
});

// --- cache_diff ---

export const diffSideSchema = z.object({
  bundle_version: z.string(),
  candidate: candidateSchema.optional(),
  answer_digest: z.string().optional(),
  reason: z.enum(["no_entries", "no_match"]).optional(),
});

export const cacheDiffInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier to compare across versions."),
  from_version: z.string().min(1).describe("Baseline bundle version."),
  to_version: z.string().min(1).describe("Target bundle version to compare against."),
  question: z.string().min(1).describe("Question to compare across both versions."),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Optional match confidence threshold between 0 and 1."),
});

export const cacheDiffOutputSchema = z.object({
  cache_id: z.string(),
  encrypted: z.boolean(),
  question: z.string(),
  threshold: z.number(),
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
});

export const cacheBundleVersionsInputSchema = z.object({
  cache_id: cacheIdField,
  bundle_id: z.string().min(1).describe("Bundle identifier whose recorded versions to list."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum versions to return per page."),
  cursor: z.string().min(1).optional().describe("Pagination cursor returned by a previous call."),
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
