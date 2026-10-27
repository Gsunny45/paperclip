import fs from "node:fs";
import path from "node:path";

/**
 * Watch roots for the workspace packages the server runs as TypeScript source,
 * for `tsx watch --include`.
 *
 * These packages declare `exports` pointing at `src/*.ts`, so tsx runs them
 * without a build step and live server code sits outside the server package.
 * `tsx watch` reports the dependency graph of the running process over IPC and
 * does watch most of that code — on the dev server measured 2026-10-05, 6553
 * inotify watches, 227 of them under `packages/shared/src`.
 *
 * That set is a property of one process rather than of the configuration, and
 * the running server's set was missing
 * `packages/shared/src/issue-write-denial.ts` while covering its siblings. The
 * HER-7 fix lived in exactly that file, so restoring it emitted no event, no
 * reload happened, and the control plane went on serving the pre-fix refusal
 * copy: green in CI, absent from the product. Two isolated reproducers of the
 * same import shape did include the file, so the omission could not be pinned
 * to the watch configuration; it could only be stopped from mattering. Naming
 * the directories makes coverage true by construction instead of by luck.
 *
 * The cost is watching whole `src` trees rather than only the loaded subset: a
 * handful of watches, and dev-only churn when editing a package file the server
 * does not import. That is the trade this makes deliberately.
 */
function collectEntryTargets(value: unknown, targets: string[]): void {
  if (typeof value === "string") {
    targets.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectEntryTargets(entry, targets);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectEntryTargets(entry, targets);
  }
}

/** True when any of the package's entry points resolves into its own `src/`. */
function packageIsLoadedFromSource(packageJson: Record<string, unknown>): boolean {
  const targets: string[] = [];
  collectEntryTargets(packageJson.exports, targets);
  collectEntryTargets(packageJson.main, targets);
  collectEntryTargets(packageJson.module, targets);
  // Wildcard exports ("./*": "./src/*.ts") carry a "*" where the file name
  // goes; the directory prefix still answers the question.
  return targets.some((target) => target.startsWith("./src/"));
}

function readJson(filePath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    // A workspace checkout without dependencies installed, or a manifest that
    // is mid-write. Either way there is nothing to watch through this path.
    return null;
  }
}

/**
 * Absolute `src` directories of the workspace packages the server resolves
 * from source, for use as `tsx watch --include` arguments.
 *
 * Built packages are excluded on purpose: the running server loads their
 * `dist/`, so watching their `src/` would reload the control plane for edits
 * that cannot change what it serves.
 */
export function resolveServerDevWatchIncludePaths(serverRoot: string): string[] {
  const serverManifest = readJson(path.join(serverRoot, "package.json"));
  if (!serverManifest) return [];

  const declared = {
    ...(serverManifest.dependencies as Record<string, string> | undefined),
    ...(serverManifest.devDependencies as Record<string, string> | undefined),
  };

  const includePaths = new Set<string>();
  for (const [name, specifier] of Object.entries(declared)) {
    if (typeof specifier !== "string" || !specifier.startsWith("workspace:")) continue;

    // pnpm links workspace packages into the server's own node_modules, so the
    // link target is the package root without depending on build state.
    let packageRoot: string;
    try {
      packageRoot = fs.realpathSync(path.join(serverRoot, "node_modules", name));
    } catch {
      // Workspace packages that are not linked here (a linked worktree with no
      // install yet). tsx's own dependency reporting still covers what this
      // process loads, so this is a narrower watch, not a broken one.
      continue;
    }
    const packageJson = readJson(path.join(packageRoot, "package.json"));
    if (!packageJson || !packageIsLoadedFromSource(packageJson)) continue;

    includePaths.add(path.join(packageRoot, "src"));
  }

  return [...includePaths].sort();
}