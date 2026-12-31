import {
  DEFAULT_ENDPOINT,
  Keyring,
  regionalEndpoint,
  type RetryPolicy,
} from "@semcache/sdk";

export const SERVER_NAME = "semcache-mcp";
export const SERVER_VERSION = "0.2.1";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SemcacheMcpConfig {
  /** Semcache API key (Bearer token). */
  apiKey: string;
  /** Custom API base URL. Mutually exclusive with `region`. */
  endpoint?: string;
  /** Target region slug (e.g. `eu-central-1`). Mutually exclusive with `endpoint`. */
  region?: string;
  /** Optional default cache UUID applied when a tool call omits `cache_id`. */
  defaultCacheId?: string;
  /** Optional local client-side AES-256-GCM keyring (keys stay local to this process). */
  keyring?: Keyring;
  /** Optional default TTL in seconds applied to `cache_set` when no expiry is supplied. */
  defaultExpireInSeconds?: number;
  /** When true, write and delete tools are not registered at all. */
  readOnly?: boolean;
  /** Overall API request timeout in milliseconds (default 10_000). */
  callTimeoutMs?: number;
  /** Optional retry policy override passed to `@semcache/sdk`. */
  retry?: RetryPolicy;
  /** Optional `fetch` override for testing or custom transports. */
  fetch?: typeof globalThis.fetch;
}

export interface ParsedCliArgs {
  help: boolean;
  version: boolean;
  readOnly?: boolean;
  cacheId?: string;
  region?: string;
  endpoint?: string;
  defaultTtl?: number;
}

export interface PublicConfigSummary {
  server: string;
  version: string;
  endpoint: string;
  region: string | null;
  default_cache_id: string | null;
  read_only: boolean;
  client_side_encryption: boolean;
  encryption_key_id: string | null;
  default_expire_in_seconds: number | null;
}

export function validateUuid(field: string, value: string): string {
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new Error(`${field} must be a valid UUID (got '${value}')`);
  }
  return trimmed;
}

function parseBooleanEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "") return undefined;
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  throw new Error(`Invalid boolean value '${raw}' (expected true/false/1/0)`);
}

function parsePositiveInt(name: string, raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer (got '${raw}')`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer (got '${raw}')`);
  }
  return n;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = { help: false, version: false };

  const takeValue = (flag: string, index: number): string => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "-v" || arg === "--version") {
      parsed.version = true;
    } else if (arg === "--read-only") {
      parsed.readOnly = true;
    } else if (arg === "--cache-id") {
      parsed.cacheId = validateUuid("--cache-id", takeValue(arg, i));
      i++;
    } else if (arg.startsWith("--cache-id=")) {
      parsed.cacheId = validateUuid("--cache-id", arg.slice("--cache-id=".length));
    } else if (arg === "--region") {
      parsed.region = takeValue(arg, i).trim();
      i++;
    } else if (arg.startsWith("--region=")) {
      parsed.region = arg.slice("--region=".length).trim();
    } else if (arg === "--endpoint") {
      parsed.endpoint = takeValue(arg, i).trim();
      i++;
    } else if (arg.startsWith("--endpoint=")) {
      parsed.endpoint = arg.slice("--endpoint=".length).trim();
    } else if (arg === "--default-ttl") {
      parsed.defaultTtl = parsePositiveInt("--default-ttl", takeValue(arg, i));
      i++;
    } else if (arg.startsWith("--default-ttl=")) {
      parsed.defaultTtl = parsePositiveInt("--default-ttl", arg.slice("--default-ttl=".length));
    } else {
      throw new Error(`Unknown CLI argument '${arg}'. Run with --help to see supported flags.`);
    }
  }

  if (parsed.endpoint && parsed.region) {
    throw new Error("Specify either --endpoint or --region, not both.");
  }

  return parsed;
}

export function loadConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  cli: ParsedCliArgs = { help: false, version: false },
): SemcacheMcpConfig {
  const apiKey = env.SEMCACHE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "SEMCACHE_API_KEY is required. Create a scoped API key in the Semcache Console and set SEMCACHE_API_KEY.",
    );
  }

  const endpoint = (cli.endpoint?.trim() || undefined) ?? (env.SEMCACHE_ENDPOINT?.trim() || undefined);
  const region = (cli.region?.trim() || undefined) ?? (env.SEMCACHE_REGION?.trim() || undefined);
  if (endpoint && region) {
    throw new Error("Specify either SEMCACHE_ENDPOINT/--endpoint or SEMCACHE_REGION/--region, not both.");
  }
  // Eagerly validate endpoint URL syntax / region slug at startup instead of failing lazily on first MCP call (BB-298).
  resolveEffectiveEndpoint({ endpoint, region });

  const rawCacheId = cli.cacheId ?? (env.SEMCACHE_CACHE_ID?.trim() || undefined);
  const defaultCacheId = rawCacheId ? validateUuid("SEMCACHE_CACHE_ID", rawCacheId) : undefined;

  const envReadOnly = parseBooleanEnv(env.SEMCACHE_READ_ONLY);
  const readOnly = cli.readOnly ?? envReadOnly ?? false;

  const rawTtl = env.SEMCACHE_DEFAULT_EXPIRE_IN_SECONDS?.trim();
  const defaultExpireInSeconds =
    cli.defaultTtl ?? (rawTtl ? parsePositiveInt("SEMCACHE_DEFAULT_EXPIRE_IN_SECONDS", rawTtl) : undefined);

  const rawTimeout = env.SEMCACHE_CALL_TIMEOUT_MS?.trim();
  const callTimeoutMs = rawTimeout ? parsePositiveInt("SEMCACHE_CALL_TIMEOUT_MS", rawTimeout) : undefined;

  const currentKey = env.SEMCACHE_ENCRYPTION_KEY?.trim();
  const rawPrev = env.SEMCACHE_PREVIOUS_ENCRYPTION_KEYS?.trim();
  let keyring: Keyring | undefined;
  if (currentKey) {
    const previous = rawPrev
      ? rawPrev
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
    keyring = new Keyring(currentKey, previous);
  } else if (rawPrev) {
    throw new Error(
      "SEMCACHE_PREVIOUS_ENCRYPTION_KEYS requires SEMCACHE_ENCRYPTION_KEY to also be set.",
    );
  }

  return {
    apiKey,
    endpoint,
    region,
    defaultCacheId,
    keyring,
    defaultExpireInSeconds,
    readOnly,
    callTimeoutMs,
  };
}

export function resolveEffectiveEndpoint(config: Pick<SemcacheMcpConfig, "endpoint" | "region">): string {
  const endpoint = config.endpoint?.trim() || undefined;
  const region = config.region?.trim() || undefined;
  if (endpoint && region) {
    throw new Error("Specify either 'endpoint' or 'region', not both.");
  }
  if (endpoint) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error(`Invalid endpoint URL '${endpoint}'.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Endpoint URL must use http or https (got '${parsed.protocol}').`);
    }
    if (!parsed.hostname) {
      throw new Error(`Endpoint URL '${endpoint}' must include a host.`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error("Endpoint URL must not include a query string or fragment.");
    }
    return endpoint.replace(/\/+$/, "");
  }
  if (region) return regionalEndpoint(region);
  return DEFAULT_ENDPOINT;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export async function buildPublicConfigSummary(
  config: SemcacheMcpConfig,
): Promise<PublicConfigSummary> {
  const endpoint = resolveEffectiveEndpoint(config);
  let keyId: string | null = null;
  if (config.keyring) {
    keyId = bytesToHex(await config.keyring.currentKeyId());
  }
  return {
    server: SERVER_NAME,
    version: SERVER_VERSION,
    endpoint,
    region: config.region ?? null,
    default_cache_id: config.defaultCacheId ?? null,
    read_only: Boolean(config.readOnly),
    client_side_encryption: Boolean(config.keyring),
    encryption_key_id: keyId,
    default_expire_in_seconds: config.defaultExpireInSeconds ?? null,
  };
}

export function formatHelpText(): string {
  return [
    `${SERVER_NAME} v${SERVER_VERSION} — Official MCP server for Semcache`,
    "",
    "Usage:",
    "  semcache-mcp [options]",
    "",
    "Options:",
    "  --read-only               Register read-only tools only (omits write, delete, and governance tools)",
    "  --cache-id <uuid>         Default cache UUID when tool calls omit cache_id",
    "  --region <slug>           Single-region API slug (e.g. eu-central-1)",
    "  --endpoint <url>          Custom API base URL (default: https://api.semcache.io)",
    "  --default-ttl <seconds>   Default TTL applied to cache_set when no expiry is passed",
    "  -v, --version             Print version and exit",
    "  -h, --help                Show this help and exit",
    "",
    "Environment variables:",
    "  SEMCACHE_API_KEY                    Required Bearer API key",
    "  SEMCACHE_CACHE_ID                   Optional default cache UUID",
    "  SEMCACHE_REGION                     Optional single-region slug (mutually exclusive with endpoint)",
    "  SEMCACHE_ENDPOINT                   Optional custom API base URL",
    "  SEMCACHE_ENCRYPTION_KEY             Optional base64 32-byte key for local AES-256-GCM encryption",
    "  SEMCACHE_PREVIOUS_ENCRYPTION_KEYS   Optional comma-separated base64 rotated previous keys",
    "  SEMCACHE_DEFAULT_EXPIRE_IN_SECONDS  Optional default TTL in seconds for cache_set",
    "  SEMCACHE_READ_ONLY                  Set to 'true' or '1' to omit write, delete, and governance tools",
    "  SEMCACHE_CALL_TIMEOUT_MS            Optional API request timeout in milliseconds",
  ].join("\n");
}
