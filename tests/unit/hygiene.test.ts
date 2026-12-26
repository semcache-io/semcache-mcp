import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("public package hygiene", () => {
  it("should declare required package metadata, binary entry, and registry manifest", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8")) as {
      name: string;
      license: string;
      bin?: Record<string, string>;
      dependencies?: Record<string, string>;
      files?: string[];
    };
    expect(pkg.name).toBe("@semcache/mcp");
    expect(pkg.license).toBe("MIT");
    expect(pkg.bin?.["semcache-mcp"]).toBe("./dist/cli.js");
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    expect(pkg.dependencies?.["@semcache/sdk"]).toMatch(/^\^0\.[4-9]\./);
    expect(existsSync(resolve(REPO_ROOT, "server.json"))).toBe(true);
    expect(existsSync(resolve(REPO_ROOT, "README.md"))).toBe(true);
  });
});
