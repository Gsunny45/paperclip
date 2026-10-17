/**
 * Structural guard for the launch-directory fix.
 *
 * HER-94 shipped `resolveAgentLaunchCwd` and converted two call sites; HER-99
 * converted the remaining eight. The behavioural proof for a single adapter
 * lives next to that adapter (`execute.workspace-cwd.test.ts`), but nothing in
 * a per-adapter test stops a *new* call site — or a re-introduced copy of the
 * old four-line block — from shipping unguarded. That is exactly how the defect
 * survived HER-94: the rule existed, the import existed, and the site that
 * mattered still computed its own cwd.
 *
 * These tests read the source tree and assert the class-level invariant:
 *   1. the unguarded copy is gone everywhere, not just where we remembered;
 *   2. every file that launches a local agent actually calls the resolver;
 *   3. every one of them also asks whether this process is the dev-watch leaf,
 *      because the resolver only moves a default when the watcher is real.
 *
 * A structural test proves structure, not behaviour. It is here to keep the
 * behaviour tests from being bypassed, and its failure message names the file.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Adapters that spawn a local agent, plus the shared ACPX engine they share. */
const LAUNCH_SITE_FILES = [
  "packages/adapter-utils/src/acpx-engine/execute.ts",
  "packages/adapters/claude-local/src/server/execute.ts",
  "packages/adapters/codex-local/src/server/execute.ts",
  "packages/adapters/cursor-local/src/server/execute.ts",
  "packages/adapters/gemini-local/src/server/execute.ts",
  "packages/adapters/grok-local/src/server/execute.ts",
  "packages/adapters/hermes/src/server/execute.ts",
  "packages/adapters/kimi-local/src/server/execute.ts",
  "packages/adapters/opencode-local/src/server/execute.ts",
  "packages/adapters/pi-local/src/server/execute.ts",
];

/** The copy HER-94 replaced. Any surviving occurrence is an unguarded launch. */
const LEGACY_BLOCK = "useConfiguredInsteadOfAgentHome";

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".git",
  ".paperclip",
  ".turbo",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      sourceFiles(path.join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    // Tests may name the legacy block on purpose (this file does).
    if (/\.test\.ts$/.test(entry.name)) continue;
    out.push(path.join(dir, entry.name));
  }
  return out;
}

function read(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), "utf8");
}

describe("launch-cwd guard call sites", () => {
  it("finds the package sources it is supposed to scan", () => {
    // Without this, a moved root would make every assertion below vacuous.
    expect(statSync(path.join(repoRoot, "pnpm-workspace.yaml")).isFile()).toBe(true);
    expect(sourceFiles(path.join(repoRoot, "packages")).length).toBeGreaterThan(100);
    for (const file of LAUNCH_SITE_FILES) {
      expect(statSync(path.join(repoRoot, file)).isFile()).toBe(true);
    }
  });

  it("has no surviving copy of the unguarded configured-vs-agent-home block", () => {
    const offenders = sourceFiles(path.join(repoRoot, "packages"))
      .filter((file) => readFileSync(file, "utf8").includes(LEGACY_BLOCK))
      .map((file) => path.relative(repoRoot, file))
      .sort();

    expect(offenders).toEqual([]);
  });

  it("resolves every launch directory through resolveAgentLaunchCwd", () => {
    const missing = LAUNCH_SITE_FILES.filter(
      (file) => !read(file).includes("resolveAgentLaunchCwd("),
    );

    expect(missing).toEqual([]);
  });

  it("asks every launch site whether this process serves a dev-watched checkout", () => {
    const missing = LAUNCH_SITE_FILES.filter(
      (file) => !read(file).includes("resolveDevServedCheckoutRoot("),
    );

    expect(missing).toEqual([]);
  });

  it("refuses to launch rather than fall back to the served checkout", () => {
    const missing = LAUNCH_SITE_FILES.filter(
      (file) => !read(file).includes("agentLaunchCwdRefusalMessage"),
    );

    expect(missing).toEqual([]);
  });
});
