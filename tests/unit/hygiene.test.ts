import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\bembeddings?\b/i,
  /\bpgvector\b/i,
  /\bonnx\b/i,
  /\bcross-encoders?\b/i,
  /\bsemantic\s+judges?\b/i,
  /\bjev\b/i,
  /\bshortlist(?:_k)?\b/i,
  /\buuidv7\b/i,
  /\benvelope\s+v1\b/i,
  /\bcell_id\b/i,
  /\bdata-plane\b/i,
  /\bcontrol-plane\b/i,
  /\blocal-stack\b/i,
  /oonga-studio\/semcache/i,
];

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git" || entry === "pnpm-lock.yaml") {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(full, out);
    } else if (!full.endsWith("hygiene.test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("public repository hygiene", () => {
  it("should contain zero restricted internal architecture terms", () => {
    const files = collectFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const content = readFileSync(file, "utf-8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        expect(content, `${file} matched ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
