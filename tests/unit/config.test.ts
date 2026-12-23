import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keyring } from "@semcache/sdk";
import { describe, expect, it } from "vitest";
import {
  SERVER_NAME,
  SERVER_VERSION,
  buildPublicConfigSummary,
  formatHelpText,
  loadConfigFromEnv,
  parseCliArgs,
  resolveEffectiveEndpoint,
  validateUuid,
} from "../../src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE_CID = "01960000-0000-7000-8000-000000000001";

describe("semcache-mcp configuration and CLI parsing", () => {
  it("should parse valid CLI flags and reject malformed or conflicting options", () => {
    expect(parseCliArgs(["--help"])).toEqual({ help: true, version: false });
    expect(parseCliArgs(["-v"])).toEqual({ help: false, version: true });
    expect(
      parseCliArgs([
        "--read-only",
        "--cache-id",
        SAMPLE_CID,
        "--region=eu-central-1",
        "--default-ttl",
        "3600",
      ]),
    ).toEqual({
      help: false,
      version: false,
      readOnly: true,
      cacheId: SAMPLE_CID,
      region: "eu-central-1",
      defaultTtl: 3600,
    });

    expect(() => parseCliArgs(["--endpoint", "https://api.semcache.io", "--region", "us-east-1"])).toThrow(
      /not both/i,
    );
    expect(() => parseCliArgs(["--cache-id", "not-a-uuid"])).toThrow(/valid UUID/);
    expect(() => parseCliArgs(["--default-ttl", "0"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Unknown CLI argument/);
    expect(() => parseCliArgs(["--region"])).toThrow(/Missing value/);
    expect(formatHelpText()).toContain(SERVER_NAME);
    expect(formatHelpText()).toContain(SERVER_VERSION);
  });

  it("should load env vars, enforce CLI precedence, and never expose secrets in public summary", async () => {
    const k1 = Keyring.generateKeyBase64();
    const k2 = Keyring.generateKeyBase64();

    expect(() => loadConfigFromEnv({})).toThrow(/SEMCACHE_API_KEY/);
    expect(() =>
      loadConfigFromEnv({
        SEMCACHE_API_KEY: "semc_secret",
        SEMCACHE_ENDPOINT: "https://api.semcache.io",
        SEMCACHE_REGION: "eu-central-1",
      }),
    ).toThrow(/not both/i);
    expect(() =>
      loadConfigFromEnv({
        SEMCACHE_API_KEY: "semc_secret",
        SEMCACHE_PREVIOUS_ENCRYPTION_KEYS: k1,
      }),
    ).toThrow(/SEMCACHE_ENCRYPTION_KEY/);

    const cfg = loadConfigFromEnv(
      {
        SEMCACHE_API_KEY: "semc_top_secret_token_123",
        SEMCACHE_CACHE_ID: SAMPLE_CID,
        SEMCACHE_REGION: "eu-central-1",
        SEMCACHE_ENCRYPTION_KEY: k2,
        SEMCACHE_PREVIOUS_ENCRYPTION_KEYS: `${k1}, `,
        SEMCACHE_DEFAULT_EXPIRE_IN_SECONDS: "1800",
        SEMCACHE_READ_ONLY: "true",
        SEMCACHE_CALL_TIMEOUT_MS: "5000",
      },
      { help: false, version: false },
    );

    expect(cfg.apiKey).toBe("semc_top_secret_token_123");
    expect(cfg.defaultCacheId).toBe(SAMPLE_CID);
    expect(cfg.region).toBe("eu-central-1");
    expect(cfg.readOnly).toBe(true);
    expect(cfg.defaultExpireInSeconds).toBe(1800);
    expect(cfg.callTimeoutMs).toBe(5000);
    expect(cfg.keyring).toBeDefined();
    expect(resolveEffectiveEndpoint(cfg)).toBe("https://eu-central-1.api.semcache.io");

    const summary = await buildPublicConfigSummary(cfg);
    const serialized = JSON.stringify(summary);
    expect(summary.endpoint).toBe("https://eu-central-1.api.semcache.io");
    expect(summary.region).toBe("eu-central-1");
    expect(summary.read_only).toBe(true);
    expect(summary.client_side_encryption).toBe(true);
    expect(summary.encryption_key_id).toMatch(/^[0-9a-f]{16}$/);
    expect(summary.default_expire_in_seconds).toBe(1800);
    expect(serialized).not.toContain("semc_top_secret_token_123");
    expect(serialized).not.toContain(k1);
    expect(serialized).not.toContain(k2);
    expect(validateUuid("cache_id", `  ${SAMPLE_CID}  `)).toBe(SAMPLE_CID);
  });

  it("should keep package.json, SERVER_VERSION, and MCP Registry server.json aligned", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8")) as {
      name: string;
      version: string;
      mcpName?: string;
    };
    const server = JSON.parse(readFileSync(resolve(REPO_ROOT, "server.json"), "utf-8")) as {
      name: string;
      description: string;
      version: string;
      packages: Array<{ registryType: string; identifier: string; version: string }>;
    };

    expect(pkg.version).toBe(SERVER_VERSION);
    expect(server.version).toBe(pkg.version);
    expect(pkg.mcpName).toBe(server.name);
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      version: pkg.version,
    });
  });
});
