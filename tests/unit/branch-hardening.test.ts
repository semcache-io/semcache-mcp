import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { decodeBase64, decryptAnswer, encodeBase64, encryptAnswer, Keyring } from "@semcache/sdk";
import { describe, expect, it } from "vitest";
import { createSemcacheMcpServer, loadConfigFromEnv, parseCliArgs } from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";

describe("semcache-mcp branch-completeness regressions", () => {
  it("should enforce encryption contract and decrypt ClientSide answers on answer_store_verify_entry", async () => {
    const keyBytes = new Uint8Array(32).fill(7);
    const keyring = new Keyring(keyBytes);
    const ciphertext = encodeBase64(
      await encryptAnswer(
        keyring,
        {
          cacheId: CACHE_ID,
          bundleId: "faq",
          bundleVersion: "v1",
          question: "How long are refunds?",
        },
        "14 days after delivery.",
      ),
    );

    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          cache_id: CACHE_ID,
          encrypted: true,
          entry: {
            id: "01960000-0000-7000-8000-000000000099",
            bundle_id: "faq",
            bundle_version: "v1",
            question: "How long are refunds?",
            answer: ciphertext,
            answer_bytes: ciphertext.length,
            etag: "etag-1",
            revision: 1,
            trust_status: "human_verified",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // 1. Without keyring on encrypted cache -> fail closed.
    const noKeyServer = createSemcacheMcpServer({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      defaultCacheId: CACHE_ID,
      fetch: mockFetch,
    });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: "test", version: "0.0.1" });
    await Promise.all([noKeyServer.connect(st1), client1.connect(ct1)]);
    const errRes = await client1.callTool({
      name: "answer_store_verify_entry",
      arguments: { bundle_id: "faq", bundle_version: "v1", question: "How long are refunds?" },
    });
    expect(errRes.isError).toBe(true);
    // BB-297: error explicitly reports that server verification succeeded.
    expect((errRes.content as Array<{ text?: string }>)[0]?.text).toContain("was verified on the server");
    await Promise.all([client1.close(), noKeyServer.close()]);

    // 2. With matching keyring -> decrypts answer cleanly.
    const keyServer = createSemcacheMcpServer({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      defaultCacheId: CACHE_ID,
      keyring,
      fetch: mockFetch,
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "test", version: "0.0.1" });
    await Promise.all([keyServer.connect(st2), client2.connect(ct2)]);
    const okRes = await client2.callTool({
      name: "answer_store_verify_entry",
      arguments: { bundle_id: "faq", bundle_version: "v1", question: "How long are refunds?" },
    });
    expect(okRes.isError).toBeFalsy();
    const structured = okRes.structuredContent as { entry: { answer?: string } };
    expect(structured.entry.answer).toBe("14 days after delivery.");
    await Promise.all([client2.close(), keyServer.close()]);
  });

  it("should validate endpoint/region eagerly and ignore empty --region=/--endpoint= overrides (BB-298, BB-299)", () => {
    expect(() =>
      loadConfigFromEnv({
        SEMCACHE_API_KEY: "semc_test",
        SEMCACHE_ENDPOINT: "not-a-valid-url",
      }),
    ).toThrow(/Invalid endpoint URL/);

    expect(() =>
      loadConfigFromEnv({
        SEMCACHE_API_KEY: "semc_test",
        SEMCACHE_REGION: "bad region!",
      }),
    ).toThrow();

    // BB-299: empty --region= must fall back to SEMCACHE_REGION env var.
    const cli = parseCliArgs(["--region=", "--endpoint="]);
    const cfg = loadConfigFromEnv(
      { SEMCACHE_API_KEY: "semc_test", SEMCACHE_REGION: "eu-central-1" },
      cli,
    );
    expect(cfg.region).toBe("eu-central-1");
    expect(cfg.endpoint).toBeUndefined();
  });

  it("should return bundle_version and sanitize encrypted AAD on cache_set, and preserve governance fields on cache_list_entries (BB-292, BB-294, BB-295)", async () => {
    const keyring = new Keyring(new Uint8Array(32).fill(9));
    let capturedSetBody: Record<string, unknown> | undefined;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/set")) {
        capturedSetBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            cache_id: CACHE_ID,
            stored: true,
            etag: "etag-2",
            revision: 2,
            bundle_version: "v2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/entries")) {
        const sealed = encodeBase64(
          await encryptAnswer(
            keyring,
            { cacheId: CACHE_ID, bundleId: "faq", bundleVersion: "v1", question: "Refund?" },
            "30 days",
          ),
        );
        return new Response(
          JSON.stringify({
            cache_id: CACHE_ID,
            encrypted: true,
            items: [
              {
                id: "01960000-0000-7000-8000-000000000100",
                bundle_id: "faq",
                bundle_version: "v1",
                question: "Refund?",
                answer: sealed,
                answer_bytes: sealed.length,
                etag: "e1",
                revision: 3,
                trust_status: "human_verified",
                verified_by: { kind: "user", label: "Alice" },
                verified_at: "2026-12-30T00:00:00Z",
                verification_reason: "Policy sign-off",
                hits_30d: 42,
                pending_v2_update: true,
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-30T00:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const server = createSemcacheMcpServer({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      defaultCacheId: CACHE_ID,
      keyring,
      fetch: mockFetch,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.1" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    // BB-292 & BB-294: cache_set sanitizes control chars in question before AAD sealing and returns bundle_version.
    const setRes = await client.callTool({
      name: "cache_set",
      arguments: {
        bundle_id: "faq",
        question: "Refund\u0000 policy?",
        answer: "14 days",
      },
    });
    expect(setRes.isError).toBeFalsy();
    expect(capturedSetBody?.question).toBe("Refund policy?");
    const decrypted = await decryptAnswer(
      keyring,
      {
        cacheId: CACHE_ID,
        bundleId: "faq",
        bundleVersion: "default",
        question: "Refund policy?",
      },
      decodeBase64(String(capturedSetBody?.answer ?? "")),
    );
    expect(decrypted).toBe("14 days");
    expect((setRes.structuredContent as { bundle_version?: string }).bundle_version).toBe("v2");

    // BB-295: cache_list_entries preserves all 7 Answer Store governance fields + decrypts answer.
    const listRes = await client.callTool({
      name: "cache_list_entries",
      arguments: { bundle_id: "faq", include_answers: true },
    });
    expect(listRes.isError).toBeFalsy();
    const items = (listRes.structuredContent as { items: Array<Record<string, unknown>> }).items;
    expect(items[0]).toMatchObject({
      answer: "30 days",
      trust_status: "human_verified",
      verified_by: { kind: "user", label: "Alice" },
      verified_at: "2026-12-30T00:00:00Z",
      verification_reason: "Policy sign-off",
      hits_30d: 42,
      pending_v2_update: true,
    });

    await Promise.all([client.close(), server.close()]);
  });
});
