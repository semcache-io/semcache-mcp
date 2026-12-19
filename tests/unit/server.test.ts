import { Client, InMemoryTransport, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Keyring } from "@semcache/sdk";
import { describe, expect, it } from "vitest";
import { createSemcacheMcpServer, type SemcacheMcpConfig } from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req_test_1" },
  });
}

function createMockFetch(opts?: { encrypted?: boolean }) {
  const encrypted = opts?.encrypted ?? false;
  const entries = new Map<
    string,
    { bundle_id: string; bundle_version: string; question: string; answer: string; revision: number }
  >();
  const recordedCalls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    recordedCalls.push({ method, path: url.pathname, body });

    if (method === "GET" && url.pathname === "/v1/regions") {
      return jsonResp({
        global_endpoint: "https://api.semcache.io",
        regions: [
          {
            id: "us-east-1",
            label: "US East (Virginia)",
            short_label: "US East",
            endpoint: "https://us-east-1.api.semcache.io",
            accepts_new_caches: true,
          },
          {
            id: "eu-central-1",
            label: "EU Central (Frankfurt)",
            short_label: "EU Frankfurt",
            endpoint: "https://eu-central-1.api.semcache.io",
            accepts_new_caches: true,
          },
        ],
      });
    }

    const match = /^\/v1\/caches\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
    if (!match || !body) {
      return jsonResp({ kind: "not_found", detail: "unknown path" }, 404);
    }
    const cacheId = match[1]!;
    const op = match[2]!;

    if (body.bundle_id === "trigger-wrong-region") {
      return jsonResp(
        {
          kind: "wrong_region",
          detail: "cache is pinned to eu-central-1",
          region: "eu-central-1",
          endpoint: "https://eu-central-1.api.semcache.io",
        },
        421,
      );
    }

    if (op === "set") {
      const bId = String(body.bundle_id);
      const bVer = typeof body.bundle_version === "string" ? body.bundle_version : "default";
      const q = String(body.question);
      const key = `${cacheId}|${bId}|${bVer}|${q}`;
      const prev = entries.get(key);
      if (body.only_if_new && prev) {
        return jsonResp({ cache_id: cacheId, stored: false });
      }
      const revision = (prev?.revision ?? 0) + 1;
      entries.set(key, {
        bundle_id: bId,
        bundle_version: bVer,
        question: q,
        answer: String(body.answer),
        revision,
      });
      return jsonResp({ cache_id: cacheId, stored: true, etag: `etag-${revision}`, revision });
    }

    if (op === "get") {
      const bId = String(body.bundle_id);
      const bVer = typeof body.bundle_version === "string" ? body.bundle_version : "default";
      const q = String(body.question);
      const hit = entries.get(`${cacheId}|${bId}|${bVer}|${q}`);
      return jsonResp({
        cache_id: cacheId,
        encrypted,
        candidates: hit
          ? [
              {
                question: hit.question,
                answer: hit.answer,
                etag: `etag-${hit.revision}`,
                revision: hit.revision,
                probability: 1.0,
                matched_by: "exact_text",
              },
            ]
          : [],
        reason: hit ? undefined : "no_entries",
      });
    }

    if (op === "diff") {
      const bId = String(body.bundle_id);
      const fromVer = String(body.from_version);
      const toVer = String(body.to_version);
      const q = String(body.question);
      const fromHit = entries.get(`${cacheId}|${bId}|${fromVer}|${q}`);
      const toHit = entries.get(`${cacheId}|${bId}|${toVer}|${q}`);
      return jsonResp({
        cache_id: cacheId,
        encrypted,
        question: q,
        from: {
          bundle_version: fromVer,
          candidate: fromHit
            ? {
                question: fromHit.question,
                answer: fromHit.answer,
                etag: `etag-${fromHit.revision}`,
                revision: fromHit.revision,
                probability: 1.0,
                matched_by: "exact_text",
              }
            : undefined,
          reason: fromHit ? undefined : "no_entries",
        },
        to: {
          bundle_version: toVer,
          candidate: toHit
            ? {
                question: toHit.question,
                answer: toHit.answer,
                etag: `etag-${toHit.revision}`,
                revision: toHit.revision,
                probability: 1.0,
                matched_by: "exact_text",
              }
            : undefined,
          reason: toHit ? undefined : "no_entries",
        },
        answer_changed: fromHit && toHit ? fromHit.answer !== toHit.answer : undefined,
      });
    }

    if (op === "entries") {
      const items = [...entries.values()]
        .filter((e) => (!body.bundle_id || e.bundle_id === body.bundle_id))
        .filter((e) => (!body.bundle_version || e.bundle_version === body.bundle_version))
        .map((e, i) => ({
          id: `entry-${i}`,
          bundle_id: e.bundle_id,
          bundle_version: e.bundle_version,
          question: e.question,
          answer: body.include_answers ? e.answer : undefined,
          answer_bytes: e.answer.length,
          etag: `etag-${e.revision}`,
          revision: e.revision,
          created_at: "2026-12-19T00:00:00Z",
          updated_at: "2026-12-19T00:00:00Z",
        }));
      return jsonResp({ cache_id: cacheId, encrypted, items });
    }

    if (op === "bundles") {
      const grouped = new Map<string, { versions: Set<string>; count: number }>();
      for (const e of entries.values()) {
        const g = grouped.get(e.bundle_id) ?? { versions: new Set<string>(), count: 0 };
        g.versions.add(e.bundle_version);
        g.count++;
        grouped.set(e.bundle_id, g);
      }
      return jsonResp({
        items: [...grouped.entries()].map(([bundle_id, g]) => ({
          bundle_id,
          created_at: "2026-12-19T00:00:00Z",
          version_count: g.versions.size,
          entry_count: g.count,
        })),
      });
    }

    if (op === "versions") {
      const bId = String(body.bundle_id);
      const vers = [...new Set([...entries.values()].filter((e) => e.bundle_id === bId).map((e) => e.bundle_version))];
      return jsonResp({
        items: vers.map((v, idx) => ({
          bundle_version: v,
          previous_version: idx > 0 ? vers[idx - 1] : undefined,
          first_seen_at: "2026-12-19T00:00:00Z",
        })),
      });
    }

    if (op === "delete") {
      const bId = String(body.bundle_id);
      const bVer = typeof body.bundle_version === "string" ? body.bundle_version : "default";
      const q = String(body.question);
      const deleted = entries.delete(`${cacheId}|${bId}|${bVer}|${q}`);
      return jsonResp({ cache_id: cacheId, deleted });
    }

    if (op === "delete-bundle") {
      const bId = String(body.bundle_id);
      let deleted = false;
      for (const [k, v] of entries.entries()) {
        if (v.bundle_id === bId) {
          entries.delete(k);
          deleted = true;
        }
      }
      return jsonResp({ cache_id: cacheId, deleted });
    }

    return jsonResp({ kind: "not_found", detail: "unhandled" }, 404);
  };

  return { fetchImpl, recordedCalls, entries };
}

async function connectClient(
  config: SemcacheMcpConfig,
  mode: VersionNegotiationMode = { pin: "2026-07-28" },
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createSemcacheMcpServer(config), {
    transport: serverTransport,
  });
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { versionNegotiation: { mode } },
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

describe("@semcache/mcp server (MCP 2026-07-28 + 2025-11-25)", () => {
  it("should serve both modern (2026-07-28) and legacy (2025-11-25) protocol eras", async () => {
    const mock = createMockFetch();
    const config: SemcacheMcpConfig = {
      apiKey: "semc_test_key",
      endpoint: "https://api.semcache.io",
      defaultCacheId: CACHE_ID,
      fetch: mock.fetchImpl,
    };

    const pinned = await connectClient(config, { pin: "2026-07-28" });
    try {
      expect(pinned.client.getProtocolEra()).toBe("modern");
      const tools = await pinned.client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "cache_bundle_versions",
        "cache_delete",
        "cache_delete_bundle",
        "cache_diff",
        "cache_get",
        "cache_list_bundles",
        "cache_list_entries",
        "cache_set",
        "compute_bundle_version",
        "list_regions",
      ]);
      // Every tool advertises an outputSchema
      for (const tool of tools.tools) {
        expect(tool.outputSchema, `${tool.name} missing outputSchema`).toBeDefined();
      }
    } finally {
      await pinned.close();
    }

    const auto = await connectClient(config, "auto");
    try {
      expect(auto.client.getProtocolEra()).toBe("modern");
    } finally {
      await auto.close();
    }

    const legacy = await connectClient(config, "legacy");
    try {
      expect(legacy.client.getProtocolEra()).toBe("legacy");
      const tools = await legacy.client.listTools();
      expect(tools.tools).toHaveLength(10);
    } finally {
      await legacy.close();
    }
  });

  it("should omit mutating tools completely in read-only mode", async () => {
    const mock = createMockFetch();
    const conn = await connectClient(
      {
        apiKey: "semc_ro_key",
        endpoint: "https://api.semcache.io",
        defaultCacheId: CACHE_ID,
        readOnly: true,
        fetch: mock.fetchImpl,
      },
      { pin: "2026-07-28" },
    );
    try {
      const tools = await conn.client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "cache_bundle_versions",
        "cache_diff",
        "cache_get",
        "cache_list_bundles",
        "cache_list_entries",
        "compute_bundle_version",
        "list_regions",
      ]);
      for (const t of tools.tools) {
        expect(t.annotations?.readOnlyHint).toBe(true);
      }
    } finally {
      await conn.close();
    }
  });

  it("should exercise all 10 tools, structuredContent, resource, prompt, encryption, and errors", async () => {
    const k1 = Keyring.generateKey();
    const k2 = Keyring.generateKey();
    const keyring = new Keyring(k2, [k1]);
    const mock = createMockFetch({ encrypted: true });
    const conn = await connectClient(
      {
        apiKey: "semc_secret_value_xyz",
        endpoint: "https://api.semcache.io",
        defaultCacheId: CACHE_ID,
        keyring,
        defaultExpireInSeconds: 900,
        fetch: mock.fetchImpl,
      },
      { pin: "2026-07-28" },
    );

    try {
      // Resource: semcache://config
      const resList = await conn.client.listResources();
      expect(resList.resources.some((r) => r.uri === "semcache://config")).toBe(true);
      const resRead = await conn.client.readResource({ uri: "semcache://config" });
      const textContent = resRead.contents[0]!;
      expect("text" in textContent && textContent.text).toBeTruthy();
      const parsedCfg = JSON.parse("text" in textContent ? textContent.text : "{}");
      expect(parsedCfg.client_side_encryption).toBe(true);
      expect(parsedCfg.default_expire_in_seconds).toBe(900);
      expect(JSON.stringify(parsedCfg)).not.toContain("semc_secret_value_xyz");

      // Prompt: compare-bundle-versions
      const prompt = await conn.client.getPrompt({
        name: "compare-bundle-versions",
        arguments: {
          bundle_id: "invoice-1042",
          from_version: "v1",
          to_version: "v2",
          questions: "When is payment due?",
        },
      });
      expect(prompt.messages).toHaveLength(1);
      expect(JSON.stringify(prompt.messages[0])).toContain("cache_diff");

      // 1. list_regions
      const regs = await conn.client.callTool({ name: "list_regions", arguments: {} });
      expect(regs.isError).not.toBe(true);
      expect((regs.structuredContent as { regions: unknown[] }).regions).toHaveLength(2);

      // 2. compute_bundle_version (exact cross-SDK SHA-256 hash)
      const bv = await conn.client.callTool({
        name: "compute_bundle_version",
        arguments: {
          parts: [
            { name: "b.txt", content: "beta" },
            { name: "a.txt", content: "alpha" },
          ],
        },
      });
      expect((bv.structuredContent as { bundle_version: string }).bundle_version).toBe(
        "sha256:f0d668531eb951b73cb938fc3b5499aa19fcf41436b8a0137a956044b2927d5e",
      );

      // 3. cache_set (applies defaultExpireInSeconds=900 and encrypts locally!)
      const setV1 = await conn.client.callTool({
        name: "cache_set",
        arguments: {
          bundle_id: "invoice-1042",
          bundle_version: "v1",
          question: "When is payment due?",
          answer: "May 14",
        },
      });
      expect(setV1.isError).not.toBe(true);
      expect(setV1.structuredContent).toMatchObject({ stored: true, revision: 1 });
      const lastSetCall = mock.recordedCalls.at(-1)!;
      expect(lastSetCall.body?.expire_in_seconds).toBe(900);
      expect(lastSetCall.body?.answer_encrypted).toBe(true);
      expect(lastSetCall.body?.answer).not.toBe("May 14");

      // 4. cache_get (transparently decrypts)
      const gotV1 = await conn.client.callTool({
        name: "cache_get",
        arguments: {
          bundle_id: "invoice-1042",
          bundle_version: "v1",
          question: "When is payment due?",
          consistent: true,
        },
      });
      expect(gotV1.structuredContent).toMatchObject({
        hit: true,
        encrypted: true,
        candidates: [{ answer: "May 14", matched_by: "exact_text" }],
      });
      expect(gotV1.structuredContent).not.toHaveProperty("threshold_applied");
      expect(mock.recordedCalls.at(-1)?.body).not.toHaveProperty("threshold");

      // 5. cache_diff across v1 and v2 (encrypted local answer_changed)
      await conn.client.callTool({
        name: "cache_set",
        arguments: {
          bundle_id: "invoice-1042",
          bundle_version: "v2",
          question: "When is payment due?",
          answer: "May 28",
        },
      });
      const diff = await conn.client.callTool({
        name: "cache_diff",
        arguments: {
          bundle_id: "invoice-1042",
          from_version: "v1",
          to_version: "v2",
          question: "When is payment due?",
        },
      });
      expect(diff.structuredContent).toMatchObject({
        encrypted: true,
        answer_changed: true,
        from: { candidate: { answer: "May 14" } },
        to: { candidate: { answer: "May 28" } },
      });
      expect(diff.structuredContent).not.toHaveProperty("threshold");
      expect(mock.recordedCalls.at(-1)?.body).not.toHaveProperty("threshold");

      // 6. cache_list_entries (with all_versions=true omits bundle_version & decrypts!)
      const entries = await conn.client.callTool({
        name: "cache_list_entries",
        arguments: {
          bundle_id: "invoice-1042",
          bundle_version: "v1",
          all_versions: true,
          include_answers: true,
        },
      });
      expect((entries.structuredContent as { items: unknown[] }).items).toHaveLength(2);
      expect(mock.recordedCalls.at(-1)?.body?.bundle_version).toBeUndefined();

      // 7. cache_list_bundles & 8. cache_bundle_versions
      const bundles = await conn.client.callTool({ name: "cache_list_bundles", arguments: {} });
      expect((bundles.structuredContent as { items: Array<{ bundle_id: string }> }).items[0]?.bundle_id).toBe(
        "invoice-1042",
      );
      const versions = await conn.client.callTool({
        name: "cache_bundle_versions",
        arguments: { bundle_id: "invoice-1042" },
      });
      expect((versions.structuredContent as { items: unknown[] }).items).toHaveLength(2);

      // 9. cache_delete & 10. cache_delete_bundle
      const delEntry = await conn.client.callTool({
        name: "cache_delete",
        arguments: {
          bundle_id: "invoice-1042",
          bundle_version: "v1",
          question: "When is payment due?",
        },
      });
      expect(delEntry.structuredContent).toMatchObject({ deleted: true });

      const delBundle = await conn.client.callTool({
        name: "cache_delete_bundle",
        arguments: { bundle_id: "invoice-1042" },
      });
      expect(delBundle.structuredContent).toMatchObject({ bundle_id: "invoice-1042", deleted: true });

      // Error handling: 421 wrong_region returns actionable isError tool result
      const wrongReg = await conn.client.callTool({
        name: "cache_get",
        arguments: {
          bundle_id: "trigger-wrong-region",
          question: "Q?",
        },
      });
      expect(wrongReg.isError).toBe(true);
      const errText = JSON.stringify(wrongReg.content);
      expect(errText).toContain("wrong_region");
      expect(errText).toContain("eu-central-1");
      expect(errText).not.toContain("semc_secret_value_xyz");
    } finally {
      await conn.close();
    }
  });

  it("should return isError when cache_id is omitted and no default cache is configured", async () => {
    const mock = createMockFetch();
    const conn = await connectClient(
      {
        apiKey: "semc_test",
        endpoint: "https://api.semcache.io",
        fetch: mock.fetchImpl,
      },
      { pin: "2026-07-28" },
    );
    try {
      const res = await conn.client.callTool({
        name: "cache_get",
        arguments: { bundle_id: "b1", question: "Q?" },
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain("SEMCACHE_CACHE_ID");
    } finally {
      await conn.close();
    }
  });

  it("should warn clearly when reading an encrypted cache without SEMCACHE_ENCRYPTION_KEY", async () => {
    const mock = createMockFetch({ encrypted: true });
    mock.entries.set(`${CACHE_ID}|b1|default|Q?`, {
      bundle_id: "b1",
      bundle_version: "default",
      question: "Q?",
      answer: "ciphertext-base64",
      revision: 1,
    });
    const conn = await connectClient(
      {
        apiKey: "semc_test",
        endpoint: "https://api.semcache.io",
        defaultCacheId: CACHE_ID,
        fetch: mock.fetchImpl,
      },
      { pin: "2026-07-28" },
    );
    try {
      const got = await conn.client.callTool({
        name: "cache_get",
        arguments: { bundle_id: "b1", question: "Q?" },
      });
      expect(got.isError).not.toBe(true);
      expect(JSON.stringify(got.content)).toContain("SEMCACHE_ENCRYPTION_KEY");

      const listed = await conn.client.callTool({
        name: "cache_list_entries",
        arguments: { bundle_id: "b1", include_answers: true },
      });
      expect(listed.isError).not.toBe(true);
      expect(JSON.stringify(listed.content)).toContain("SEMCACHE_ENCRYPTION_KEY");
    } finally {
      await conn.close();
    }
  });
});
