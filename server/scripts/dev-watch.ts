import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_WATCH_LEAF_ENV, DEV_WATCH_LEAF_ROOT_ENV } from "../src/dev-reload.ts";
import { resolveServerDevWatchIgnorePaths } from "../src/dev-watch-ignore.ts";
import { resolveServerDevWatchIncludePaths } from "../src/dev-watch-includes.ts";

const require = createRequire(import.meta.url);
const tsxCliPath = require.resolve("tsx/cli");
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The checkout this watch serves: the nearest ancestor of `server/` that holds
 * `pnpm-workspace.yaml`. Adapters need the absolute path, not a marker they can
 * only read, because the marker alone leaves them guessing *which* checkout:
 * every child inherits it, so a run whose own cwd is a worktree of this
 * checkout walks up and finds that worktree's `pnpm-workspace.yaml` instead.
 */
function resolveServedCheckoutRoot(start: string): string | null {
  let current = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

const servedCheckoutRoot = resolveServedCheckoutRoot(serverRoot);
const ignoreArgs = resolveServerDevWatchIgnorePaths(serverRoot).flatMap((ignorePath) => ["--exclude", ignorePath]);
// tsx watches its script root plus whatever the running process reports loading,
// which covers most workspace sources but silently misses some. Name them so a
// shared-package edit reloads the control plane instead of waiting for a restart.
const includeArgs = resolveServerDevWatchIncludePaths(serverRoot).flatMap((includePath) => ["--include", includePath]);

// `tsx watch` kills and respawns its own child on a file save, so the leaf
// receives a SIGTERM that is really a reload. It hands its environment down to
// every child it spawns, so marking it here marks the leaf too, and the server
// can record `dev_reload_interrupted` instead of blaming a server shutdown.
// The root rides along with the marker: the marker answers "is a watcher going
// to restart me?", the root answers "which tree is it watching?".
const child = spawn(
  process.execPath,
  [tsxCliPath, "watch", ...ignoreArgs, ...includeArgs, "src/index.ts"],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      [DEV_WATCH_LEAF_ENV]: "1",
      ...(servedCheckoutRoot ? { [DEV_WATCH_LEAF_ROOT_ENV]: servedCheckoutRoot } : {}),
    },
    stdio: "inherit",
  },
);

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
