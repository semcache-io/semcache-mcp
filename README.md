# @semcache/mcp

[![CI](https://github.com/semcache-io/semcache-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/semcache-io/semcache-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40semcache%2Fmcp.svg)](https://www.npmjs.com/package/@semcache/mcp)
[![MCP 2026-07-28](https://img.shields.io/badge/MCP-2026--07--28-black.svg)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Official [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for [Semcache](https://semcache.io) — built on the MCP **`2026-07-28`** specification (`@modelcontextprotocol/server` v2, automatically backward-compatible with `2025-11-25` clients) and [`@semcache/sdk`](https://github.com/semcache-io/semcache-typescript).

Let coding agents, support assistants, and multi-step AI workflows look up cached answers, compare answers across document revisions (`cache_diff`), inspect bundles and entries, store verified answers with TTLs, query and export curated Living FAQs, govern production answers with **Enterprise Answer Store** and **Golden Lock** change review / 1-click rollback, and use local client-side AES-256-GCM encryption without decryption keys ever leaving your machine.

> **When to use MCP vs. an SDK:** Use `@semcache/mcp` for coding/debugging agents, governance assistants, and expensive multi-step research workflows. For low-latency hot-path LLM caching inside production apps, wrap model calls directly in code with [`@semcache/sdk`](https://github.com/semcache-io/semcache-typescript), [`semcache-sdk` (Python)](https://github.com/semcache-io/semcache-python), [`semcache-sdk` (Rust)](https://github.com/semcache-io/semcache-rust), or [`semcache-go`](https://github.com/semcache-io/semcache-go).

## Quickstart

### Claude Code

```bash
claude mcp add --transport stdio \
  -e SEMCACHE_API_KEY=semc_... \
  -e SEMCACHE_CACHE_ID=01960000-0000-7000-8000-000000000001 \
  semcache -- npx -y @semcache/mcp
```

### Codex CLI

```bash
codex mcp add semcache \
  --env SEMCACHE_API_KEY=semc_... \
  --env SEMCACHE_CACHE_ID=01960000-0000-7000-8000-000000000001 \
  -- npx -y @semcache/mcp
```

### Cursor / Claude Desktop / Windsurf / Generic MCP JSON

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

## Copyable Prompt for Your AI Agent

Paste this into your agent chat, `AGENTS.md`, or `CLAUDE.md` so your coding or research agent uses the Semcache MCP tools reliably:

```text
You have access to the Semcache MCP server (`semcache`). Follow these rules when working with cached answers:

1. Check `semcache://config` first if you need to confirm the active region, default `cache_id`, encryption status, or whether the server is in read-only mode.
2. Before running expensive multi-step research or re-analyzing a known document bundle, call `cache_get` with the relevant `bundle_id`, `bundle_version`, and question.
3. Never overwrite answers for an older document revision in place. When source files change, compute a deterministic fingerprint with `compute_bundle_version` from `(name, content)` pairs and store/query under the new `bundle_version`.
4. To compare how an answer changed between two document revisions, call `cache_diff` with `from_version` and `to_version` (or invoke the `compare-bundle-versions` prompt).
5. To inspect cache state without flooding context, start with `cache_list_bundles`, `cache_bundle_versions`, or `cache_list_entries` with metadata only, and pass `include_answers: true` or a wildcard `match` pattern only when needed.
6. Only store verified, reusable answers with `cache_set`, and pass an explicit `expire_in_seconds` TTL unless a server default TTL is configured. Never store credentials, unverified guesses, or user-private data in a shared bundle.
7. For Enterprise Answer Store & Golden Lock workflows: query curated answers with `answer_store_faq_query` (or export packets with `answer_store_faq_export`), inspect active locks plus `pending_versions` and `rollback_versions` with `golden_lock_status`, review candidate diffs with `golden_lock_review`, freeze candidates with `golden_lock_freeze`, and promote or roll back with `golden_lock_approve` passing `expected_version_hash`.
8. If a tool returns a `wrong_region` error, stop and report the region/endpoint hint from the error instead of retrying blindly.
```

### Copyable Setup Prompt (Ask Your Agent to Configure `@semcache/mcp`)

```text
Configure the official Semcache MCP server (`@semcache/mcp`) for this workspace using stdio transport (`npx -y @semcache/mcp`).
Read `SEMCACHE_API_KEY` and `SEMCACHE_CACHE_ID` from environment variables (never hardcode secrets in committed config files).
If this workspace should only inspect caches and never write, delete, or run governance mutations, pass `--read-only`.
Verify the server starts cleanly (`npx -y @semcache/mcp --version`) and test reading the `semcache://config` resource.
```

## Configuration Recipes

### Safe read-only mode

Pass `--read-only` (or set `SEMCACHE_READ_ONLY=true`) to omit all write, delete, and governance mutation tools (`cache_set`, `cache_delete`, `cache_delete_bundle`, `answer_store_verify_entry`, `answer_store_edit_entry`, `answer_store_set_bundle_metadata`, `golden_lock_lock`, `golden_lock_freeze`, `golden_lock_unfreeze`, `golden_lock_copy_version`, `golden_lock_approve`, `golden_lock_unlock`) completely while keeping all read-only lookup, Living FAQ query/export, and Golden Lock inspection tools available:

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

### Local client-side answer encryption

For encrypted caches, set `SEMCACHE_ENCRYPTION_KEY` (base64-encoded 32-byte AES-256 key) and optionally `SEMCACHE_PREVIOUS_ENCRYPTION_KEYS` (comma-separated rotated previous keys). Encryption and decryption happen locally inside this MCP process; keys are never transmitted to Semcache. Semcache still sees question text, bundle IDs, versions, encrypted answer size, and a per-cache equality digest (used to check whether two answers in the same cache match without reading them).

### Multi-region

Set `SEMCACHE_REGION=eu-central-1` (or pass `--region eu-central-1`) to target a single-region cache directly. Leave unset to use the global endpoint (`https://api.semcache.io`).

## Tools

Every tool defines both a typed JSON `inputSchema` and `outputSchema` and returns both human-readable text and validated `structuredContent`.

### Semantic Cache Tools

| Tool | Mode | Description |
|---|---|---|
| `cache_get` | Read-only | Look up a cached answer for an exact or rephrased question |
| `cache_diff` | Read-only | Compare cached answers for one question between `from_version` and `to_version` |
| `cache_list_entries` | Read-only | List stored questions and metadata (optional wildcard `match`, `include_answers`, `all_versions`) |
| `cache_list_bundles` | Read-only | List active bundles with version and entry counts |
| `cache_bundle_versions` | Read-only | List recorded versions of a bundle, including `version_hash` and Golden Lock metadata when present |
| `list_regions` | Read-only | Discover available Semcache deployment regions and endpoints |
| `compute_bundle_version` | Read-only (local) | Compute a deterministic `sha256:` `bundle_version` fingerprint matching all Semcache SDKs |
| `cache_set` | Write | Store a question and answer with optional TTL (`expire_in_seconds` / `expire_at`) or conditional guards (`only_if_new`, `if_match`, `if_revision`) |
| `cache_delete` | Destructive | Delete a single cached question entry with an optional optimistic-concurrency revision guard (`if_revision`) |
| `cache_delete_bundle` | Destructive | Delete an entire bundle and all of its versions |

### Enterprise Answer Store & Golden Lock Tools

| Tool | Mode | Description |
|---|---|---|
| `answer_store_faq_query` | Read-only | Query bundle-grouped Living FAQ entries with natural-language search, team/tag filters, and verification gating |
| `answer_store_faq_export` | Read-only | Export a Living FAQ packet in `markdown`, `csv`, `json` (UTF-8 text), or `pdf` (base64) |
| `golden_lock_status` | Read-only | Inspect Golden Lock state for a bundle, including `pending_versions` and `rollback_versions` |
| `golden_lock_list` | Read-only | List Golden Locked bundles in a cache (optional wildcard `match` and `pending_only`) |
| `golden_lock_review` | Read-only | Compare a candidate version against the active Golden version with counts, document diffs, and word/line answer diffs |
| `golden_lock_history` | Read-only | List immutable Golden Lock audit timeline events for a bundle |
| `answer_store_find_duplicates` | Read-only | Detect near-duplicate stored questions inside a bundle version |
| `answer_store_bundle_aliases` | Read-only | List active bundle redirect aliases (`source_bundle_id` -> `target_bundle_id`) |
| `answer_store_verify_entry` | Write / Governance | Mark a stored entry `human_verified` with optional audit rationale |
| `answer_store_edit_entry` | Write / Governance | Edit canonical question wording and/or answer text with meaning-equivalence and sibling-collision checks |
| `answer_store_set_bundle_metadata` | Destructive / Governance | Replace all four bundle catalog fields (`title`, `description`, `tags`, `owner_team` — omitted fields clear existing values) and optional version labels, change notes, and source document manifests |
| `golden_lock_lock` | Write / Governance | Pin a bundle to a baseline `bundle_version` as its active Golden version |
| `golden_lock_freeze` | Write / Governance | Freeze a staged candidate version for review and return its immutable `version_hash` |
| `golden_lock_unfreeze` | Write / Governance | Unfreeze a candidate version so additional edits or entries can be staged |
| `golden_lock_copy_version` | Write / Governance | Carry unchanged entries forward from `from_version` into a candidate `to_version` |
| `golden_lock_approve` | Write / Governance | Atomically promote a reviewed candidate or perform a 1-click rollback to a baseline using `expected_version_hash` |
| `golden_lock_unlock` | Write / Governance | Unlock a Golden Locked bundle so lookups serve caller-requested versions directly |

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

## Official Semcache Packages

| Package | Registry | Repo |
|---|---|---|
| TypeScript SDK (`@semcache/sdk`) | [npm](https://www.npmjs.com/package/@semcache/sdk) | [semcache-io/semcache-typescript](https://github.com/semcache-io/semcache-typescript) |
| Python SDK (`semcache-sdk`) | [PyPI](https://pypi.org/project/semcache-sdk/) | [semcache-io/semcache-python](https://github.com/semcache-io/semcache-python) |
| Rust SDK (`semcache-sdk`) | [crates.io](https://crates.io/crates/semcache-sdk) | [semcache-io/semcache-rust](https://github.com/semcache-io/semcache-rust) |
| Go SDK (`semcache-go`) | [pkg.go.dev](https://pkg.go.dev/github.com/semcache-io/semcache-go) | [semcache-io/semcache-go](https://github.com/semcache-io/semcache-go) |
| MCP Server (`@semcache/mcp`) | [npm](https://www.npmjs.com/package/@semcache/mcp) | [semcache-io/semcache-mcp](https://github.com/semcache-io/semcache-mcp) |

Documentation: [semcache.io/docs](https://semcache.io/docs)

## License

MIT © 2026 Oonga Studio LTD. See [LICENSE](LICENSE).
