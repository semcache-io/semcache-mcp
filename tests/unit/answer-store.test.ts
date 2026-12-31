import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Keyring, encodeBase64, encryptAnswer } from "@semcache/sdk";
import { describe, expect, it } from "vitest";
import {
  AnswerStoreClient,
  AnswerStoreError,
  createSemcacheMcpServer,
  type SemcacheMcpConfig,
} from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";
const ENTRY_ID = "01960000-0000-7000-8000-0000000000aa";
const HIST_ID = "01960000-0000-7000-8000-0000000000bb";
const SECRET_API_KEY = "semc_live_super_secret_token_987654";

function jsonResp(body: unknown, status = 200, contentType = "application/json"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType, "x-request-id": "req_as_test_1" },
  });
}

async function connectClient(config: SemcacheMcpConfig) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createSemcacheMcpServer(config), {
    transport: serverTransport,
  });
  const client = new Client(
    { name: "answer-store-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(clientTransport);
  return {
    client,
    async close() {
      await client.close();
      await handle.close();
    },
  };
}

function createAnswerStoreMockFetch() {
  const recordedCalls: Array<{
    url: string;
    path: string;
    method: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }> = [];

  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00, 0xff, 0x25, 0x25, 0x45, 0x4f, 0x46]);

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    recordedCalls.push({ url: url.href, path: url.pathname, method, headers, body });

    const match = /^\/v1\/caches\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!match || !body) {
      return jsonResp({ kind: "not_found", detail: "unknown route" }, 404, "application/problem+json");
    }
    const cacheId = match[1]!;
    const op = match[2]!;

    if (op === "versions") {
      return jsonResp({
        items: [
          {
            bundle_version: "v2",
            previous_version: "v1",
            first_seen_at: "2026-12-26T10:00:00Z",
            is_golden: false,
            frozen_for_review: true,
            entry_count: 12,
            version_hash: "sha256:v2hash",
            version_label: "Q4 Amendment",
            change_note: "Updated payment window",
            documents: [
              {
                doc_id: "doc-1",
                title: "MSA 2026",
                filename: "msa-v2.pdf",
                hash: "sha256:doc2",
                size_bytes: 20480,
                mime_type: "application/pdf",
              },
            ],
          },
          {
            bundle_version: "v1",
            previous_version: null,
            first_seen_at: "2026-12-20T09:00:00Z",
            is_golden: true,
            frozen_for_review: false,
            entry_count: 12,
            version_hash: "sha256:v1hash",
          },
        ],
      });
    }

    if (op === "faq/query") {
      return jsonResp({
        cache_id: cacheId,
        groups: [
          {
            bundle_id: String(body.bundle_id ?? "policy-handbook"),
            bundle_version: "v2",
            title: "Employee Policy Handbook",
            owner_team: "legal",
            tags: ["hr", "compliance"],
            golden_version: "v2",
            documents: [
              {
                filename: "handbook.pdf",
                hash: "sha256:hb2",
                size_bytes: 102400,
              },
            ],
            entries: [
              {
                entry_id: ENTRY_ID,
                revision: 3,
                question: "What is the parental leave policy?",
                answer: "16 weeks fully paid leave.",
                trust_status: "human_verified",
                verified_at: "2026-12-25T12:00:00Z",
                hits_30d: 42,
                confidence: 0.98,
                provenance: {
                  agent: "policy-bot",
                  model: "gpt-5",
                  citations: [{ doc: "handbook.pdf", section: "4.2", page: "14" }],
                  trace_id: "trace-123",
                },
              },
            ],
          },
        ],
      });
    }

    if (op === "faq/export") {
      const fmt = String(body.format);
      if (fmt === "pdf") {
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="living-faq-policy.pdf"',
          },
        });
      }
      if (fmt === "markdown") {
        return new Response("# Living FAQ\n\n## Q: Price in €?\n\nA: €100 / 日本語 OK\n", {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": 'attachment; filename="living-faq.md"',
          },
        });
      }
      if (fmt === "csv") {
        return new Response("bundle_id,question,answer\npolicy,Q?,A!\n", {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": "attachment; filename=living-faq.csv",
          },
        });
      }
      return new Response(JSON.stringify({ groups: [{ bundle_id: "policy", entries: [] }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-disposition": "attachment; filename*=UTF-8''living-faq.json",
        },
      });
    }

    if (op === "golden-lock/status") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        locked: true,
        golden_version: "v2",
        version_hash: "sha256:v2hash",
        lock_revision: 3,
        entry_count: 15,
        locked_at: "2026-12-26T08:00:00Z",
        locked_by: { kind: "user", id: "usr_1", label: "alice@example.com" },
        reason: "Q4 sign-off",
        pending_versions: [
          {
            bundle_version: "v3-rc1",
            entry_count: 16,
            first_seen_at: "2026-12-27T09:00:00Z",
            frozen_for_review: true,
            version_hash: "sha256:v3rc1hash",
            version_label: "Q1 Draft",
            change_note: "Added security annex",
          },
        ],
        rollback_versions: [
          {
            bundle_version: "v1",
            entry_count: 14,
            first_seen_at: "2026-12-01T08:00:00Z",
            frozen_for_review: false,
            version_hash: "sha256:v1hash",
            version_label: "Q3 Baseline",
          },
        ],
      });
    }

    if (op === "golden-lock/list") {
      return jsonResp({
        items: [
          {
            bundle_id: "msa-acme",
            title: "Acme MSA",
            golden_version: "v2",
            lock_revision: 3,
            entry_count: 15,
            locked_at: "2026-12-26T08:00:00Z",
            pending_version_count: 1,
            newest_pending_version: {
              bundle_version: "v3-rc1",
              entry_count: 16,
              first_seen_at: "2026-12-27T09:00:00Z",
              frozen_for_review: true,
              version_hash: "sha256:v3rc1hash",
            },
          },
        ],
        next_cursor: "cur_next_1",
      });
    }

    if (op === "golden-lock/review") {
      return jsonResp({
        cache_id: cacheId,
        encrypted: false,
        bundle_id: String(body.bundle_id),
        summary: {
          golden_version: "v2",
          golden_version_hash: "sha256:v2hash",
          candidate_version: String(body.candidate_version),
          candidate_version_hash: "sha256:v3rc1hash",
          candidate_frozen_for_review: true,
          golden_entry_count: 15,
          candidate_entry_count: 16,
          unchanged_count: 14,
          changed_count: 1,
          missing_in_candidate_count: 0,
          added_in_candidate_count: 1,
          ready_to_approve: true,
        },
        document_diffs: [
          {
            doc_key: "doc-1",
            status: "modified",
            from: { filename: "msa-v2.pdf", hash: "sha256:doc2", size_bytes: 20480 },
            to: { filename: "msa-v3.pdf", hash: "sha256:doc3", size_bytes: 21504 },
          },
        ],
        items: [
          {
            question: "What is the notice period?",
            status: "changed",
            golden: {
              answer: "30 days written notice.",
              answer_digest: "dig_old",
              answer_bytes: 23,
              etag: "etag_1",
              revision: 2,
              trust_status: "human_verified",
              updated_at: "2026-12-20T09:00:00Z",
            },
            candidate: {
              answer: "60 days written notice.",
              answer_digest: "dig_new",
              answer_bytes: 23,
              etag: "etag_2",
              revision: 1,
              trust_status: "human_edited",
              updated_at: "2026-12-27T09:00:00Z",
            },
            text_diff: {
              changed: true,
              granularity: "word",
              segments: [
                { op: "delete", text: "30" },
                { op: "insert", text: "60" },
                { op: "equal", text: " days written notice." },
              ],
              inserted_chars: 2,
              deleted_chars: 2,
            },
          },
        ],
      });
    }

    if (op === "golden-lock/history") {
      return jsonResp({
        items: [
          {
            id: HIST_ID,
            action: "approved",
            from_version: "v1",
            to_version: "v2",
            version_hash: "sha256:v2hash",
            lock_revision: 2,
            actor: { kind: "user", id: "usr_1", label: "alice@example.com" },
            reason: "Legal approved Q4 update",
            created_at: "2026-12-26T08:00:00Z",
          },
        ],
      });
    }

    if (op === "entries/duplicates") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        bundle_version: String(body.bundle_version ?? "default"),
        pairs: [
          {
            primary_question: "What is the refund window?",
            duplicate_question: "How many days do customers have for a refund?",
            confidence: 0.94,
            answers_match: true,
          },
        ],
      });
    }

    if (op === "bundles/aliases") {
      return jsonResp({
        cache_id: cacheId,
        aliases: [
          {
            source_bundle_id: "msa-acme-old",
            target_bundle_id: String(body.target_bundle_id ?? "msa-acme"),
            created_by: { kind: "user", id: "usr_1", label: "alice@example.com" },
            created_at: "2026-12-22T15:00:00Z",
          },
        ],
      });
    }

    if (op === "entries/verify") {
      return jsonResp({
        cache_id: cacheId,
        entry: {
          id: ENTRY_ID,
          bundle_id: String(body.bundle_id),
          bundle_version: String(body.bundle_version ?? "default"),
          question: String(body.question),
          answer: "Net 30 days.",
          answer_bytes: 12,
          etag: "etag_ver_1",
          revision: 2,
          trust_status: "human_verified",
          verified_by: { kind: "api_key", id: "key_1", label: "curator-key" },
          verified_at: "2026-12-27T11:00:00Z",
          verification_reason: typeof body.reason === "string" ? body.reason : undefined,
          created_at: "2026-12-20T09:00:00Z",
          updated_at: "2026-12-27T11:00:00Z",
        },
      });
    }

    if (op === "entries/edit") {
      return jsonResp({
        cache_id: cacheId,
        entry: {
          id: ENTRY_ID,
          bundle_id: String(body.bundle_id),
          bundle_version: String(body.bundle_version ?? "default"),
          question: String(body.new_question ?? body.original_question),
          answer: String(body.new_answer ?? "Net 45 days."),
          answer_bytes: 12,
          etag: "etag_edit_2",
          revision: 3,
          trust_status: "human_edited",
          created_at: "2026-12-20T09:00:00Z",
          updated_at: "2026-12-27T11:15:00Z",
        },
        equivalence: {
          equivalent: true,
          confidence: 0.96,
          colliding_entries: [],
        },
      });
    }

    if (op === "bundles/metadata") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        bundle_version: typeof body.bundle_version === "string" ? body.bundle_version : undefined,
        updated: true,
      });
    }

    if (op === "golden-lock/lock") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        locked: true,
        golden_version: String(body.bundle_version),
        version_hash: String(body.expected_version_hash ?? "sha256:v1hash"),
        lock_revision: 1,
        entry_count: 14,
        locked_at: "2026-12-27T12:00:00Z",
        locked_by: { kind: "api_key", id: "key_1" },
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
    }

    if (op === "golden-lock/freeze") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        bundle_version: String(body.bundle_version),
        frozen_for_review: true,
        version_hash: "sha256:v3rc1hash",
        entry_count: 16,
        frozen_at: "2026-12-27T12:05:00Z",
      });
    }

    if (op === "golden-lock/unfreeze") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        bundle_version: String(body.bundle_version),
        frozen_for_review: false,
        version_hash: "sha256:v3rc1hash",
        entry_count: 16,
      });
    }

    if (op === "golden-lock/copy-version") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        from_version: String(body.from_version),
        to_version: String(body.to_version),
        copied_count: 14,
        skipped_count: 1,
        to_version_hash: "sha256:v3copiedhash",
      });
    }

    if (op === "golden-lock/approve") {
      const targetVersion = String(body.bundle_version);
      const isRollback = targetVersion === "v1";
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        locked: true,
        golden_version: targetVersion,
        version_hash: String(body.expected_version_hash),
        lock_revision: isRollback ? 5 : 4,
        entry_count: isRollback ? 14 : 16,
        locked_at: "2026-12-27T12:15:00Z",
        locked_by: { kind: "api_key", id: "key_1" },
        reason: typeof body.reason === "string" ? body.reason : undefined,
        previous_golden_version: isRollback ? "v3-rc1" : "v2",
        action: isRollback ? "rolled_back" : "approved",
        missing_keys_count: 0,
      });
    }

    if (op === "golden-lock/unlock") {
      return jsonResp({
        cache_id: cacheId,
        bundle_id: String(body.bundle_id),
        locked: false,
        lock_revision: 6,
        entry_count: 0,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
    }

    return jsonResp({ kind: "not_found", detail: `unhandled op ${op}` }, 404, "application/problem+json");
  };

  return { fetchImpl, recordedCalls, pdfBytes };
}

describe("Enterprise Answer Store & Golden Lock MCP tools", () => {
  it("should execute all 8 read-only Answer Store & Golden Lock tools plus enriched cache_bundle_versions", async () => {
    const mock = createAnswerStoreMockFetch();
    const conn = await connectClient({
      apiKey: SECRET_API_KEY,
      region: "eu-central-1",
      defaultCacheId: CACHE_ID,
      fetch: mock.fetchImpl,
    });

    try {
      // cache_bundle_versions preserves version_hash and governance metadata
      const vers = await conn.client.callTool({
        name: "cache_bundle_versions",
        arguments: { bundle_id: "msa-acme", consistent: true },
      });
      expect(vers.isError).not.toBe(true);
      expect(vers.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        items: [
          {
            bundle_version: "v2",
            version_hash: "sha256:v2hash",
            frozen_for_review: true,
            entry_count: 12,
            version_label: "Q4 Amendment",
          },
          {
            bundle_version: "v1",
            is_golden: true,
            version_hash: "sha256:v1hash",
          },
        ],
      });
      expect(mock.recordedCalls.at(-1)?.url).toBe(
        `https://eu-central-1.api.semcache.io/v1/caches/${CACHE_ID}/versions`,
      );
      expect(mock.recordedCalls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${SECRET_API_KEY}`);
      expect(mock.recordedCalls.at(-1)?.headers.get("user-agent")).toMatch(/^semcache-mcp\//);

      // 1. answer_store_faq_query
      const faq = await conn.client.callTool({
        name: "answer_store_faq_query",
        arguments: {
          bundle_id: "policy-handbook",
          query: "parental leave",
          verified_or_locked_only: true,
          owner_team: "legal",
          tag: "hr",
          limit: 25,
        },
      });
      expect(faq.isError).not.toBe(true);
      expect(faq.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        groups: [
          {
            bundle_id: "policy-handbook",
            golden_version: "v2",
            entries: [
              {
                entry_id: ENTRY_ID,
                revision: 3,
                question: "What is the parental leave policy?",
                trust_status: "human_verified",
                hits_30d: 42,
              },
            ],
          },
        ],
      });

      // 2. answer_store_faq_export — markdown, csv, json (UTF-8) + pdf (base64)
      const mdExport = await conn.client.callTool({
        name: "answer_store_faq_export",
        arguments: { format: "markdown", bundle_id: "policy-handbook" },
      });
      expect(mdExport.isError).not.toBe(true);
      expect(mdExport.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        format: "markdown",
        encoding: "utf-8",
        filename: "living-faq.md",
      });
      expect((mdExport.structuredContent as { content: string }).content).toContain("€100 / 日本語 OK");

      const csvExport = await conn.client.callTool({
        name: "answer_store_faq_export",
        arguments: { format: "csv" },
      });
      expect(csvExport.isError).not.toBe(true);
      expect(csvExport.structuredContent).toMatchObject({
        format: "csv",
        encoding: "utf-8",
        filename: "living-faq.csv",
        content: "bundle_id,question,answer\npolicy,Q?,A!\n",
      });

      const jsonExport = await conn.client.callTool({
        name: "answer_store_faq_export",
        arguments: { format: "json" },
      });
      expect(jsonExport.isError).not.toBe(true);
      expect(jsonExport.structuredContent).toMatchObject({
        format: "json",
        encoding: "utf-8",
        filename: "living-faq.json",
      });

      const pdfExport = await conn.client.callTool({
        name: "answer_store_faq_export",
        arguments: { format: "pdf", bundle_id: "policy-handbook" },
      });
      expect(pdfExport.isError).not.toBe(true);
      const expectedBase64 = Buffer.from(mock.pdfBytes).toString("base64");
      expect(pdfExport.structuredContent).toEqual({
        cache_id: CACHE_ID,
        format: "pdf",
        content_type: "application/pdf",
        filename: "living-faq-policy.pdf",
        encoding: "base64",
        bytes: mock.pdfBytes.byteLength,
        content: expectedBase64,
      });
      expect((pdfExport.content as Array<{ type: string; text?: string }>)[0]?.text).toContain(
        expectedBase64,
      );

      // 3. golden_lock_status — verifies BOTH pending_versions and rollback_versions
      const status = await conn.client.callTool({
        name: "golden_lock_status",
        arguments: { bundle_id: "msa-acme", consistent: true },
      });
      expect(status.isError).not.toBe(true);
      expect(status.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        locked: true,
        golden_version: "v2",
        version_hash: "sha256:v2hash",
        lock_revision: 3,
        pending_versions: [
          {
            bundle_version: "v3-rc1",
            frozen_for_review: true,
            version_hash: "sha256:v3rc1hash",
          },
        ],
        rollback_versions: [
          {
            bundle_version: "v1",
            version_hash: "sha256:v1hash",
            version_label: "Q3 Baseline",
          },
        ],
      });

      // 4. golden_lock_list
      const list = await conn.client.callTool({
        name: "golden_lock_list",
        arguments: { match: "msa-*", pending_only: true, limit: 50 },
      });
      expect(list.isError).not.toBe(true);
      expect(list.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        next_cursor: "cur_next_1",
        items: [{ bundle_id: "msa-acme", pending_version_count: 1 }],
      });

      // 5. golden_lock_review
      const review = await conn.client.callTool({
        name: "golden_lock_review",
        arguments: {
          bundle_id: "msa-acme",
          candidate_version: "v3-rc1",
          status_filter: ["changed", "added_in_candidate"],
          include_answers: true,
        },
      });
      expect(review.isError).not.toBe(true);
      expect(review.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        encrypted: false,
        bundle_id: "msa-acme",
        summary: {
          golden_version: "v2",
          candidate_version: "v3-rc1",
          candidate_version_hash: "sha256:v3rc1hash",
          changed_count: 1,
          ready_to_approve: true,
        },
        document_diffs: [{ doc_key: "doc-1", status: "modified" }],
        items: [
          {
            question: "What is the notice period?",
            status: "changed",
            text_diff: { changed: true, granularity: "word" },
          },
        ],
      });

      // 6. golden_lock_history
      const history = await conn.client.callTool({
        name: "golden_lock_history",
        arguments: { bundle_id: "msa-acme", limit: 20 },
      });
      expect(history.isError).not.toBe(true);
      expect(history.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        items: [{ id: HIST_ID, action: "approved", from_version: "v1", to_version: "v2" }],
      });

      // 7. answer_store_find_duplicates
      const dupes = await conn.client.callTool({
        name: "answer_store_find_duplicates",
        arguments: { bundle_id: "msa-acme", bundle_version: "v2", limit: 20 },
      });
      expect(dupes.isError).not.toBe(true);
      expect(dupes.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        bundle_version: "v2",
        pairs: [
          {
            primary_question: "What is the refund window?",
            answers_match: true,
          },
        ],
      });

      // 8. answer_store_bundle_aliases
      const aliases = await conn.client.callTool({
        name: "answer_store_bundle_aliases",
        arguments: { target_bundle_id: "msa-acme", consistent: true },
      });
      expect(aliases.isError).not.toBe(true);
      expect(aliases.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        aliases: [
          {
            source_bundle_id: "msa-acme-old",
            target_bundle_id: "msa-acme",
          },
        ],
      });
    } finally {
      await conn.close();
    }
  });

  it("should execute all 9 write & governance tools including forward approval and 1-click rollback", async () => {
    const mock = createAnswerStoreMockFetch();
    const conn = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      fetch: mock.fetchImpl,
    });

    try {
      // 9. answer_store_verify_entry
      const verified = await conn.client.callTool({
        name: "answer_store_verify_entry",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v2",
          question: "What are the payment terms?",
          reason: "Confirmed by finance",
        },
      });
      expect(verified.isError).not.toBe(true);
      expect(verified.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        entry: { trust_status: "human_verified", verification_reason: "Confirmed by finance" },
      });

      // 10. answer_store_edit_entry — happy path + validation guards
      const edited = await conn.client.callTool({
        name: "answer_store_edit_entry",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3-rc1",
          original_question: "What are payment terms?",
          new_question: "What are the invoice payment terms?",
          new_answer: "Net 45 days.",
          if_revision: 2,
          reason: "Updated for Q1",
        },
      });
      expect(edited.isError).not.toBe(true);
      expect(edited.structuredContent).toMatchObject({
        cache_id: CACHE_ID,
        entry: {
          question: "What are the invoice payment terms?",
          answer: "Net 45 days.",
          trust_status: "human_edited",
        },
        equivalence: { equivalent: true, confidence: 0.96, colliding_entries: [] },
      });

      const emptyEdit = await conn.client.callTool({
        name: "answer_store_edit_entry",
        arguments: {
          bundle_id: "msa-acme",
          original_question: "Q?",
        },
      });
      expect(emptyEdit.isError).toBe(true);
      expect(JSON.stringify(emptyEdit.content)).toContain("new_question or new_answer");

      const blankEdit = await conn.client.callTool({
        name: "answer_store_edit_entry",
        arguments: {
          bundle_id: "msa-acme",
          original_question: "Q?",
          new_answer: "   \n\t ",
        },
      });
      expect(blankEdit.isError).toBe(true);

      // 11. answer_store_set_bundle_metadata
      const meta = await conn.client.callTool({
        name: "answer_store_set_bundle_metadata",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3-rc1",
          title: "Acme MSA",
          description: "Master Services Agreement",
          tags: ["legal", "enterprise"],
          owner_team: "legal",
          version_label: "Q1 2027 Candidate",
          change_note: "Extended notice period to 60 days",
          documents: [
            {
              doc_id: "doc-1",
              filename: "msa-v3.pdf",
              hash: "sha256:doc3",
              size_bytes: 21504,
            },
          ],
        },
      });
      expect(meta.isError).not.toBe(true);
      expect(meta.structuredContent).toEqual({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        bundle_version: "v3-rc1",
        updated: true,
      });

      // 12. golden_lock_lock
      const locked = await conn.client.callTool({
        name: "golden_lock_lock",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v1",
          expected_version_hash: "sha256:v1hash",
          reason: "Initial production lock",
        },
      });
      expect(locked.isError).not.toBe(true);
      expect(locked.structuredContent).toMatchObject({
        locked: true,
        golden_version: "v1",
        version_hash: "sha256:v1hash",
        lock_revision: 1,
      });

      // 13. golden_lock_copy_version
      const copied = await conn.client.callTool({
        name: "golden_lock_copy_version",
        arguments: {
          bundle_id: "msa-acme",
          from_version: "v2",
          to_version: "v3-rc1",
          overwrite: false,
        },
      });
      expect(copied.isError).not.toBe(true);
      expect(copied.structuredContent).toEqual({
        cache_id: CACHE_ID,
        bundle_id: "msa-acme",
        from_version: "v2",
        to_version: "v3-rc1",
        copied_count: 14,
        skipped_count: 1,
        to_version_hash: "sha256:v3copiedhash",
      });

      // 14. golden_lock_freeze
      const frozen = await conn.client.callTool({
        name: "golden_lock_freeze",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3-rc1",
          reason: "Freeze before review",
        },
      });
      expect(frozen.isError).not.toBe(true);
      expect(frozen.structuredContent).toMatchObject({
        bundle_version: "v3-rc1",
        frozen_for_review: true,
        version_hash: "sha256:v3rc1hash",
      });

      // 15. golden_lock_unfreeze
      const unfrozen = await conn.client.callTool({
        name: "golden_lock_unfreeze",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3-rc1",
          reason: "Fix typo before re-freezing",
        },
      });
      expect(unfrozen.isError).not.toBe(true);
      expect(unfrozen.structuredContent).toMatchObject({
        bundle_version: "v3-rc1",
        frozen_for_review: false,
      });

      // 16a. golden_lock_approve (forward promotion)
      const promoted = await conn.client.callTool({
        name: "golden_lock_approve",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3-rc1",
          expected_version_hash: "sha256:v3rc1hash",
          expected_golden_version: "v2",
          expected_lock_revision: 3,
          reason: "Legal approved Q1 release",
        },
      });
      expect(promoted.isError).not.toBe(true);
      expect(promoted.structuredContent).toMatchObject({
        golden_version: "v3-rc1",
        previous_golden_version: "v2",
        action: "approved",
        lock_revision: 4,
      });
      expect((promoted.content as Array<{ type: string; text?: string }>)[0]?.text).toContain(
        "Approved bundle 'msa-acme'",
      );

      // 16b. golden_lock_approve (1-click rollback to previously approved v1 baseline)
      const rolledBack = await conn.client.callTool({
        name: "golden_lock_approve",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v1",
          expected_version_hash: "sha256:v1hash",
          expected_golden_version: "v3-rc1",
          expected_lock_revision: 4,
          reason: "Emergency rollback",
        },
      });
      expect(rolledBack.isError).not.toBe(true);
      expect(rolledBack.structuredContent).toMatchObject({
        golden_version: "v1",
        previous_golden_version: "v3-rc1",
        action: "rolled_back",
        lock_revision: 5,
      });
      expect((rolledBack.content as Array<{ type: string; text?: string }>)[0]?.text).toContain(
        "Rolled back bundle 'msa-acme'",
      );

      // 17. golden_lock_unlock
      const unlocked = await conn.client.callTool({
        name: "golden_lock_unlock",
        arguments: {
          bundle_id: "msa-acme",
          expected_golden_version: "v1",
          expected_lock_revision: 5,
          reason: "End of contract period",
        },
      });
      expect(unlocked.isError).not.toBe(true);
      expect(unlocked.structuredContent).toMatchObject({
        bundle_id: "msa-acme",
        locked: false,
        lock_revision: 6,
      });
    } finally {
      await conn.close();
    }
  });

  it("should omit all write/governance tools in read-only mode while allowing all read-only Answer Store tools", async () => {
    const mock = createAnswerStoreMockFetch();
    const conn = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      readOnly: true,
      fetch: mock.fetchImpl,
    });

    try {
      const { tools } = await conn.client.listTools();
      const names = new Set(tools.map((t) => t.name));

      const expectedReadOnly = [
        "answer_store_faq_query",
        "answer_store_faq_export",
        "golden_lock_status",
        "golden_lock_list",
        "golden_lock_review",
        "golden_lock_history",
        "answer_store_find_duplicates",
        "answer_store_bundle_aliases",
      ];
      const omittedGovernance = [
        "answer_store_verify_entry",
        "answer_store_edit_entry",
        "answer_store_set_bundle_metadata",
        "golden_lock_lock",
        "golden_lock_freeze",
        "golden_lock_unfreeze",
        "golden_lock_copy_version",
        "golden_lock_approve",
        "golden_lock_unlock",
      ];

      for (const name of expectedReadOnly) {
        expect(names.has(name), `expected read-only tool ${name}`).toBe(true);
      }
      for (const name of omittedGovernance) {
        expect(names.has(name), `unexpected mutating tool ${name} in read-only mode`).toBe(false);
      }

      // Calling a read-only Golden Lock tool works cleanly in read-only mode.
      const status = await conn.client.callTool({
        name: "golden_lock_status",
        arguments: { bundle_id: "msa-acme" },
      });
      expect(status.isError).not.toBe(true);
    } finally {
      await conn.close();
    }
  });

  it("should surface 409 conflicts with code/details, 421 wrong-region hints, and redact API keys on 401", async () => {
    let approveAttempts = 0;
    let statusAttempts = 0;

    const errorFetch: typeof globalThis.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/golden-lock/approve")) {
        approveAttempts++;
        return jsonResp(
          {
            type: "https://semcache.io/problems/conflict",
            title: "Conflict",
            status: 409,
            kind: "conflict",
            code: "missing_golden_keys",
            detail: "missing_golden_keys: 2 golden questions are missing from candidate v3",
            details: { missing_questions: ["Q1?", "Q2?"] },
            request_id: "req_409_1",
          },
          409,
          "application/problem+json",
        );
      }
      if (url.pathname.endsWith("/golden-lock/lock")) {
        return jsonResp(
          {
            kind: "wrong_region",
            status: 421,
            detail: "cache is pinned to eu-central-1",
            region: "eu-central-1",
            endpoint: "https://eu-central-1.api.semcache.io",
            request_id: "req_421_1",
          },
          421,
          "application/problem+json",
        );
      }
      if (url.pathname.endsWith("/faq/query")) {
        return jsonResp(
          {
            kind: "unauthorized",
            status: 401,
            detail: `invalid bearer token ${SECRET_API_KEY}`,
            fields: [{ field: "authorization", message: `rejected ${SECRET_API_KEY}` }],
            request_id: "req_401_1",
          },
          401,
          "application/problem+json",
        );
      }
      if (url.pathname.endsWith("/golden-lock/status")) {
        statusAttempts++;
        if (statusAttempts === 1) {
          return jsonResp(
            { kind: "unavailable", status: 503, detail: "transient backend blip" },
            503,
            "application/problem+json",
          );
        }
        return jsonResp({
          cache_id: CACHE_ID,
          bundle_id: "retry-bundle",
          locked: false,
          lock_revision: 0,
          entry_count: 0,
        });
      }
      if (url.pathname.endsWith("/golden-lock/unlock")) {
        return jsonResp(
          { kind: "unavailable", status: 503, detail: "transient write failure" },
          503,
          "application/problem+json",
        );
      }
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    };

    const conn = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: errorFetch,
    });

    try {
      // 409 conflict with code + structured details
      const conflictRes = await conn.client.callTool({
        name: "golden_lock_approve",
        arguments: {
          bundle_id: "msa-acme",
          bundle_version: "v3",
          expected_version_hash: "sha256:abc",
        },
      });
      expect(conflictRes.isError).toBe(true);
      const conflictText = JSON.stringify(conflictRes.content);
      expect(conflictText).toContain("conflict");
      expect(conflictText).toContain("HTTP 409");
      expect(conflictText).toContain("missing_golden_keys");
      expect(conflictText).toContain("Q1?");
      expect(conflictText).toContain("req_409_1");
      expect(approveAttempts).toBe(1);

      // 421 wrong_region returns actionable region/endpoint hint
      const regionRes = await conn.client.callTool({
        name: "golden_lock_lock",
        arguments: { bundle_id: "msa-acme", bundle_version: "v1" },
      });
      expect(regionRes.isError).toBe(true);
      const regionText = JSON.stringify(regionRes.content);
      expect(regionText).toContain("wrong_region");
      expect(regionText).toContain("HTTP 421");
      expect(regionText).toContain("eu-central-1");
      expect(regionText).toContain("https://eu-central-1.api.semcache.io");
      expect(regionText).not.toContain(SECRET_API_KEY);

      // 401 unauthorized redacts API key from detail and fields
      const unauthRes = await conn.client.callTool({
        name: "answer_store_faq_query",
        arguments: { query: "test" },
      });
      expect(unauthRes.isError).toBe(true);
      const unauthText = JSON.stringify(unauthRes.content);
      expect(unauthText).toContain("unauthorized");
      expect(unauthText).toContain("HTTP 401");
      expect(unauthText).toContain("[REDACTED]");
      expect(unauthText).not.toContain(SECRET_API_KEY);

      // Read-only call retries on 503 and defaults missing pending/rollback arrays to []
      const retryStatus = await conn.client.callTool({
        name: "golden_lock_status",
        arguments: { bundle_id: "retry-bundle" },
      });
      expect(retryStatus.isError).not.toBe(true);
      expect(statusAttempts).toBe(2);
      expect(retryStatus.structuredContent).toMatchObject({
        locked: false,
        pending_versions: [],
        rollback_versions: [],
      });

      // Mutating call does NOT retry on 503
      let unlockCalls = 0;
      const clientOnly = new AnswerStoreClient(
        {
          apiKey: SECRET_API_KEY,
          endpoint: "https://api.semcache.io",
          retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
          fetch: async () => {
            unlockCalls++;
            return jsonResp({ kind: "unavailable", detail: "busy" }, 503, "application/problem+json");
          },
        },
      );
      await expect(
        clientOnly.goldenUnlock(CACHE_ID, { bundle_id: "msa-acme" }),
      ).rejects.toBeInstanceOf(AnswerStoreError);
      expect(unlockCalls).toBe(1);

      // HTTP redirect rejected without following
      const redirectRes = await conn.client.callTool({
        name: "answer_store_bundle_aliases",
        arguments: {},
      });
      expect(redirectRes.isError).toBe(true);
      expect(JSON.stringify(redirectRes.content)).toContain("unexpected HTTP redirect");
    } finally {
      await conn.close();
    }
  });

  it("should decrypt client-side encrypted answers in golden_lock_review and fail closed on missing/wrong key", async () => {
    const keyring = new Keyring(Keyring.generateKey());
    const encryptedGolden = encodeBase64(
      await encryptAnswer(
        keyring,
        { cacheId: CACHE_ID, bundleId: "secret-doc", bundleVersion: "v1", question: "Fee?" },
        "$100",
      ),
    );
    const encryptedCandidate = encodeBase64(
      await encryptAnswer(
        keyring,
        { cacheId: CACHE_ID, bundleId: "secret-doc", bundleVersion: "v2", question: "Fee?" },
        "$120",
      ),
    );

    const encFetch: typeof globalThis.fetch = async () =>
      jsonResp({
        cache_id: CACHE_ID,
        encrypted: true,
        bundle_id: "secret-doc",
        summary: {
          golden_version: "v1",
          golden_version_hash: "sha256:h1",
          candidate_version: "v2",
          candidate_version_hash: "sha256:h2",
          candidate_frozen_for_review: true,
          golden_entry_count: 1,
          candidate_entry_count: 1,
          unchanged_count: 0,
          changed_count: 1,
          missing_in_candidate_count: 0,
          added_in_candidate_count: 0,
          ready_to_approve: true,
        },
        document_diffs: [],
        items: [
          {
            question: "Fee?",
            status: "changed",
            golden: {
              answer: encryptedGolden,
              answer_digest: "d1",
              answer_bytes: 4,
              etag: "e1",
              revision: 1,
              trust_status: "human_verified",
              updated_at: "2026-12-20T00:00:00Z",
            },
            candidate: {
              answer: encryptedCandidate,
              answer_digest: "d2",
              answer_bytes: 4,
              etag: "e2",
              revision: 1,
              trust_status: "auto_cached",
              updated_at: "2026-12-27T00:00:00Z",
            },
          },
        ],
      });

    // Valid keyring decrypts both sides
    const connOk = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      keyring,
      fetch: encFetch,
    });
    try {
      const res = await connOk.client.callTool({
        name: "golden_lock_review",
        arguments: { bundle_id: "secret-doc", candidate_version: "v2" },
      });
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({
        encrypted: true,
        items: [
          {
            question: "Fee?",
            golden: { answer: "$100" },
            candidate: { answer: "$120" },
          },
        ],
      });
    } finally {
      await connOk.close();
    }

    // Missing keyring fails closed without leaking ciphertext when answers are included
    const connNoKey = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      fetch: encFetch,
    });
    try {
      const res = await connNoKey.client.callTool({
        name: "golden_lock_review",
        arguments: { bundle_id: "secret-doc", candidate_version: "v2" },
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain("SEMCACHE_ENCRYPTION_KEY");
      expect(JSON.stringify(res.content)).not.toContain(encryptedGolden);
    } finally {
      await connNoKey.close();
    }

    // Metadata-only golden_lock_review (include_answers: false, no answer bodies) works without a keyring
    const metaEncFetch: typeof globalThis.fetch = async () =>
      jsonResp({
        cache_id: CACHE_ID,
        encrypted: true,
        bundle_id: "secret-doc",
        summary: {
          golden_version: "v1",
          golden_version_hash: "sha256:h1",
          candidate_version: "v2",
          candidate_version_hash: "sha256:h2",
          candidate_frozen_for_review: true,
          golden_entry_count: 1,
          candidate_entry_count: 1,
          unchanged_count: 0,
          changed_count: 1,
          missing_in_candidate_count: 0,
          added_in_candidate_count: 0,
          ready_to_approve: true,
        },
        document_diffs: [],
        items: [
          {
            question: "Fee?",
            status: "changed",
            golden: {
              answer_digest: "d1",
              answer_bytes: 4,
              etag: "e1",
              revision: 1,
              trust_status: "human_verified",
              updated_at: "2026-12-20T00:00:00Z",
            },
            candidate: {
              answer_digest: "d2",
              answer_bytes: 4,
              etag: "e2",
              revision: 1,
              trust_status: "auto_cached",
              updated_at: "2026-12-27T00:00:00Z",
            },
          },
        ],
      });
    const connMetaNoKey = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      fetch: metaEncFetch,
    });
    try {
      const res = await connMetaNoKey.client.callTool({
        name: "golden_lock_review",
        arguments: { bundle_id: "secret-doc", candidate_version: "v2", include_answers: false },
      });
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({
        encrypted: true,
        items: [{ question: "Fee?", status: "changed" }],
      });
    } finally {
      await connMetaNoKey.close();
    }

      // Wrong keyring fails closed explicitly
    const connWrongKey = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      keyring: new Keyring(Keyring.generateKey()),
      fetch: encFetch,
    });
    try {
      const res = await connWrongKey.client.callTool({
        name: "golden_lock_review",
        arguments: { bundle_id: "secret-doc", candidate_version: "v2" },
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toMatch(/could not be decrypted/i);
    } finally {
      await connWrongKey.close();
    }
  });

  it("should handle 413 export size errors without retrying and map caller aborts to deadline_exceeded", async () => {
    let exportAttempts = 0;
    const client = new AnswerStoreClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async () => {
        exportAttempts++;
        return jsonResp(
          {
            kind: "payload_too_large",
            status: 413,
            detail: "export exceeds maximum entry count",
            request_id: "req_413_1",
          },
          413,
          "application/problem+json",
        );
      },
    });

    await expect(
      client.faqExport(CACHE_ID, { format: "pdf" }),
    ).rejects.toMatchObject({
      kind: "payload_too_large",
      status: 413,
      requestId: "req_413_1",
    });
    expect(exportAttempts).toBe(1);

    const ac = new AbortController();
    ac.abort();
    await expect(
      client.goldenStatus(CACHE_ID, { bundle_id: "msa-acme" }, { signal: ac.signal }),
    ).rejects.toMatchObject({
      kind: "deadline_exceeded",
      status: 504,
    });
  });

  it("should validate faq_query entry_id/revision (BB-062), mark set_bundle_metadata destructive (BB-068), and block plaintext edit_entry when encrypted (BB-069)", async () => {
    const mock = createAnswerStoreMockFetch();
    const ring = new Keyring(Keyring.generateKey());
    const conn = await connectClient({
      apiKey: SECRET_API_KEY,
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      keyring: ring,
      fetch: mock.fetchImpl,
    });
    try {
      // BB-062: server-returned entry_id & revision pass strict MCP output schema validation
      const faq = await conn.client.callTool({
        name: "answer_store_faq_query",
        arguments: { bundle_id: "policy-handbook" },
      });
      expect(faq.isError).not.toBe(true);
      expect(faq.structuredContent).toMatchObject({
        groups: [
          {
            entries: [
              {
                entry_id: ENTRY_ID,
                revision: 3,
                question: "What is the parental leave policy?",
              },
            ],
          },
        ],
      });

      // BB-068: answer_store_set_bundle_metadata advertises full-replacement semantics and destructiveHint: true
      const tools = await conn.client.listTools();
      const metaTool = tools.tools.find((t) => t.name === "answer_store_set_bundle_metadata");
      expect(metaTool).toBeDefined();
      expect(metaTool?.annotations?.destructiveHint).toBe(true);
      expect(metaTool?.description).toMatch(/replaced together/i);

      // BB-069: answer_store_edit_entry refuses plaintext new_answer locally when keyring is configured
      const callsBefore = mock.recordedCalls.length;
      const editRes = await conn.client.callTool({
        name: "answer_store_edit_entry",
        arguments: {
          bundle_id: "policy-handbook",
          original_question: "Q?",
          new_answer: "Top secret answer that must never leave plaintext",
        },
      });
      expect(editRes.isError).toBe(true);
      expect(JSON.stringify(editRes.content)).toMatch(/SEMCACHE_ENCRYPTION_KEY/i);
      expect(mock.recordedCalls.length).toBe(callsBefore);
    } finally {
      await conn.close();
    }
  });
});
