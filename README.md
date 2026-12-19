# @semcache/mcp

Official [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for [Semcache](https://semcache.io) — built on the MCP **`2026-07-28`** specification (`@modelcontextprotocol/server` v2, automatically backward-compatible with `2025-11-25` clients) and [`@semcache/sdk`](https://github.com/semcache-io/semcache-typescript).

Let coding agents and multi-step AI agent workflows look up cached answers, compare answers across document revisions (`cache_diff`), inspect bundles and entries, store verified answers with TTLs, and use local client-side AES-256-GCM encryption without decryption keys ever leaving your machine.

> **Tip:** Use MCP for coding/debugging agents and expensive multi-step research workflows. For low-latency hot-path LLM caching inside production apps, wrap model calls directly in code with [`@semcache/sdk`](https://github.com/semcache-io/semcache-typescript), [`semcache-sdk`](https://github.com/semcache-io/semcache-python), [`semcache-rust`](https://github.com/semcache-io/semcache-rust), or [`semcache-go`](https://github.com/semcache-io/semcache-go).

## Quickstart (MCP client config)

```json
{
  "mcpServers": {
    "semcache": {
      "command": "npx",
      "args": ["-y", "@semcache/mcp"],
      "env": {
        "SEMCACHE_API_KEY": "semc_...",
        "SEMCACHE_CACHE_ID": "01960000-0000-7000-8000-000000000001"
      }
    }
  }
}
```

### Safe read-only mode

Pass `--read-only` (or set `SEMCACHE_READ_ONLY=true`) to omit all write and delete tools (`cache_set`, `cache_delete`, `cache_delete_bundle`) completely:

```json
{
  "mcpServers": {
    "semcache": {
      "command": "npx",
      "args": ["-y", "@semcache/mcp", "--read-only"],
      "env": {
        "SEMCACHE_API_KEY": "semc_...",
        "SEMCACHE_CACHE_ID": "01960000-0000-7000-8000-000000000001"
      }
    }
  }
}
```

### Local client-side encryption (zero-knowledge)

For encrypted caches, set `SEMCACHE_ENCRYPTION_KEY` (base64-encoded 32-byte AES-256 key) and optionally `SEMCACHE_PREVIOUS_ENCRYPTION_KEYS` (comma-separated rotated previous keys). Encryption and decryption happen locally inside this MCP process; keys are never transmitted to Semcache.

### Multi-region

Set `SEMCACHE_REGION=eu-central-1` (or pass `--region eu-central-1`) to target a single-region cache directly. Leave unset to use the global endpoint (`https://api.semcache.io`).

## Tools

Every tool defines both a typed JSON `inputSchema` and `outputSchema` and returns both human-readable text and validated `structuredContent`.

| Tool | Mode | Description |
|---|---|---|
| `cache_get` | Read-only | Look up a cached answer for an exact or rephrased question |
| `cache_diff` | Read-only | Compare cached answers for one question between `from_version` and `to_version` |
| `cache_list_entries` | Read-only | List stored questions and metadata (optional wildcard `match`, `include_answers`, `all_versions`) |
| `cache_list_bundles` | Read-only | List active bundles with version and entry counts |
| `cache_bundle_versions` | Read-only | List recorded versions of a bundle |
| `list_regions` | Read-only | Discover available Semcache deployment regions and endpoints |
| `compute_bundle_version` | Read-only (local) | Compute a deterministic `sha256:` `bundle_version` fingerprint matching all Semcache SDKs |
| `cache_set` | Write | Store a question and answer with optional TTL (`expire_in_seconds` / `expire_at`) or conditional guards (`only_if_new`, `if_match`, `if_revision`) |
| `cache_delete` | Destructive | Delete a single cached question entry |
| `cache_delete_bundle` | Destructive | Delete an entire bundle and all of its versions |

## Resources & Prompts

- **Resource `semcache://config`** — Redacted runtime configuration summary (endpoint, region, default cache ID, read-only flag, encryption status and key ID — never exposes API keys or raw encryption keys).
- **Prompt `compare-bundle-versions`** — Guides an assistant to run `cache_diff` across a set of questions and summarize material changes between two document versions.

## Environment Variables & CLI Flags

| Flag | Environment Variable | Description |
|---|---|---|
| — | `SEMCACHE_API_KEY` | **Required.** Scoped Semcache API key |
| `--cache-id <uuid>` | `SEMCACHE_CACHE_ID` | Optional default cache UUID when tool calls omit `cache_id` |
| `--region <slug>` | `SEMCACHE_REGION` | Optional regional API slug (e.g. `eu-central-1`) |
| `--endpoint <url>` | `SEMCACHE_ENDPOINT` | Optional custom API base URL (mutually exclusive with `--region`) |
| `--default-ttl <sec>` | `SEMCACHE_DEFAULT_EXPIRE_IN_SECONDS` | Optional default TTL in seconds applied by `cache_set` |
| `--read-only` | `SEMCACHE_READ_ONLY` | Register read-only tools only |
| — | `SEMCACHE_ENCRYPTION_KEY` | Optional base64 32-byte key for local AES-256-GCM encryption |
| — | `SEMCACHE_PREVIOUS_ENCRYPTION_KEYS` | Optional comma-separated rotated base64 decryption keys |
| — | `SEMCACHE_CALL_TIMEOUT_MS` | Optional HTTP call timeout in milliseconds (default `10000`) |

## Programmatic Usage

`createSemcacheMcpServer` returns a standard `@modelcontextprotocol/server` `McpServer` factory compatible with both `serveStdio` (local stdio) and `createMcpHandler` (Streamable HTTP):

```ts
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createSemcacheMcpServer } from "@semcache/mcp";

serveStdio(() =>
  createSemcacheMcpServer({
    apiKey: process.env.SEMCACHE_API_KEY!,
    defaultCacheId: process.env.SEMCACHE_CACHE_ID,
  }),
);
```

## License

MIT © 2026 Oonga Studio LTD. See [LICENSE](LICENSE).
