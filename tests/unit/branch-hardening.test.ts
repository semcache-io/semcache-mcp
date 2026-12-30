import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { encodeBase64, encryptAnswer, Keyring } from "@semcache/sdk";
import { describe, expect, it } from "vitest";
import { createSemcacheMcpServer } from "../../src/index.js";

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
});
