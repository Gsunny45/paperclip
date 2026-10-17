/**
 * Working directory an adapter launches its agent in.
 *
 * Paperclip resolves a workspace for every run and records it on the run row
 * (`contextSnapshot.paperclipWorkspace`). Adapters that ignore that answer and
 * fall back to a relative path or to `process.cwd()` land the agent in whatever
 * directory the *server* happens to be running from. In a dev checkout that is
 * the served tree itself, so the agent's first file save trips the `tsx` watch
 * reload and SIGTERMs every in-flight run on the box.
 *
 * This module owns both halves of the fix:
 *   - `resolveAgentLaunchCwd` picks the launch directory, never returning a
 *     relative path and never returning a directory the dev watcher reloads on.
 *   - `resolveDevServedCheckoutRoot` detects "this process is the dev-watch
 *     leaf, serving <root>", which is the only situation where a cwd inside a
 *     Paperclip checkout is dangerous.
 *
 * The guard only moves a *default*. An agent can still write into the served
 * checkout by absolute path; stopping that is the watcher's problem, not the
 * adapter's.
 */

import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Env marker the dev-watch leaf sets on itself (`server/src/dev-reload.ts`).
 * In-process adapters share that process, so reading it here answers "is a file
 * watcher going to restart this server when the agent writes?".
 */
export const DEV_WATCH_LEAF_ENV = "PAPERCLIP_DEV_WATCH_LEAF";

/**
 * Absolute path of the checkout the dev-watch leaf serves. The leaf sets this
 * next to {@link DEV_WATCH_LEAF_ENV}; every process it spawns inherits both.
 *
 * The marker alone is not enough to locate the served tree. The marker is
 * inherited by every child — an agent's shell, a Vitest run, a git worktree —
 * so a child that infers the served root from its *own* working directory gets
 * the wrong answer: a run inside `<checkout>/.paperclip/worktrees/x` walks up
 * and finds `x`'s own `pnpm-workspace.yaml`, declares the worktree itself to be
 * "the tree the watcher reloads on", and then refuses to launch anywhere inside
 * the one directory this module recommends. Naming the root eliminates the
 * guess; the walk below stays as the fallback for an older watcher.
 */
export const DEV_WATCH_LEAF_ROOT_ENV = "PAPERCLIP_DEV_WATCH_LEAF_ROOT";

/** Workspace file that marks the root of a Paperclip checkout. */
const CHECKOUT_ROOT_MARKER = "pnpm-workspace.yaml";

/**
 * `<checkout>/.paperclip` is invisible to the dev watcher: the dirty scan in
 * `scripts/dev-runner-paths.mjs` drops any path with a `.paperclip` segment,
 * and `server/src/dev-watch-ignore.ts` excludes the worktrees directory from
 * the watch list. Git worktrees live there, so a cwd under it is safe.
 */
const CHECKOUT_IGNORED_SEGMENT = ".paperclip";

export type AgentLaunchCwdSource = "workspace" | "configured" | "agent_home" | "process_cwd";

export type AgentLaunchCwdRejectionReason = "not_absolute" | "dev_served_checkout";

export interface AgentLaunchCwdRejection {
  source: AgentLaunchCwdSource;
  cwd: string;
  reason: AgentLaunchCwdRejectionReason;
}

export interface AgentLaunchCwdInput {
  /** `context.paperclipWorkspace.cwd` — what Paperclip resolved and recorded. */
  workspaceCwd?: string | null;
  /** `context.paperclipWorkspace.source` — e.g. `project_primary`, `agent_home`. */
  workspaceSource?: string | null;
  /** `context.paperclipWorkspace.agentHome` — always an absolute per-agent dir. */
  agentHome?: string | null;
  /** `adapterConfig.cwd` (plus any adapter-specific legacy alias). */
  configuredCwd?: string | null;
  /** Historical last resort; the server's own working directory. */
  processCwd?: string | null;
  /** Checkout root served by this process under `tsx watch`, when there is one. */
  devServedCheckoutRoot?: string | null;
}

export interface AgentLaunchCwdResolution {
  /** Absolute launch directory, or `null` when every candidate was unusable. */
  cwd: string | null;
  source: AgentLaunchCwdSource | null;
  /** Candidates that were skipped, in the order they were considered. */
  rejections: AgentLaunchCwdRejection[];
}

function trimmed(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isDevWatchLeafProcessEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = trimmed(env[DEV_WATCH_LEAF_ENV]).toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Walk up from `startDir` to the nearest Paperclip checkout root. Returns null
 * when the directory is not inside a checkout (a published install, a sandbox).
 */
export function findCheckoutRoot(
  startDir: string,
  exists: (candidate: string) => boolean = existsSync,
): string | null {
  const start = trimmed(startDir);
  if (!start || !path.isAbsolute(start)) return null;
  let current = path.resolve(start);
  for (;;) {
    if (exists(path.join(current, CHECKOUT_ROOT_MARKER))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The checkout this process serves *and* reloads on. Null unless the process is
 * the dev-watch leaf — a production server reloads on nothing, so launching an
 * agent inside its install directory harms no one.
 */
export function resolveDevServedCheckoutRoot(
  options: {
    env?: NodeJS.ProcessEnv;
    processCwd?: string;
    exists?: (candidate: string) => boolean;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  if (!isDevWatchLeafProcessEnv(env)) return null;
  const processCwd = options.processCwd ?? process.cwd();
  const declared = trimmed(env[DEV_WATCH_LEAF_ROOT_ENV]);
  if (declared && path.isAbsolute(declared)) return path.resolve(declared);
  return findCheckoutRoot(processCwd, options.exists);
}

/**
 * True when `candidate` sits in the part of the served checkout the dev watcher
 * reloads on. The checkout's own `.paperclip` subtree (git worktrees, run
 * scratch) is explicitly not that part.
 */
export function isInsideDevServedCheckout(
  candidate: string | null | undefined,
  devServedCheckoutRoot: string | null | undefined,
): boolean {
  const root = trimmed(devServedCheckoutRoot);
  const target = trimmed(candidate);
  if (!root || !target || !path.isAbsolute(target)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === "") return true;
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return !relative.split(path.sep).includes(CHECKOUT_IGNORED_SEGMENT);
}

/**
 * Pick the directory to launch the agent in.
 *
 * Order: the workspace Paperclip resolved wins, except that an explicitly
 * configured cwd still overrides the per-agent home fallback — that override is
 * how an operator pins an agent to a repo when no project workspace exists.
 * Every candidate must be absolute and outside the dev-served checkout, so the
 * override can no longer aim a run at the tree that reloads under it.
 */
export function resolveAgentLaunchCwd(input: AgentLaunchCwdInput): AgentLaunchCwdResolution {
  const workspaceCwd = trimmed(input.workspaceCwd);
  const configuredCwd = trimmed(input.configuredCwd);
  const agentHome = trimmed(input.agentHome);
  const processCwd = trimmed(input.processCwd);
  const workspaceIsAgentHomeFallback = trimmed(input.workspaceSource) === "agent_home";
  const devServedCheckoutRoot = trimmed(input.devServedCheckoutRoot) || null;

  const ordered: Array<[AgentLaunchCwdSource, string]> =
    workspaceIsAgentHomeFallback && configuredCwd
      ? [
          ["configured", configuredCwd],
          ["workspace", workspaceCwd],
          ["agent_home", agentHome],
          ["process_cwd", processCwd],
        ]
      : [
          ["workspace", workspaceCwd],
          ["configured", configuredCwd],
          ["agent_home", agentHome],
          ["process_cwd", processCwd],
        ];

  const rejections: AgentLaunchCwdRejection[] = [];
  for (const [source, candidate] of ordered) {
    if (!candidate) continue;
    if (!path.isAbsolute(candidate)) {
      rejections.push({ source, cwd: candidate, reason: "not_absolute" });
      continue;
    }
    if (isInsideDevServedCheckout(candidate, devServedCheckoutRoot)) {
      rejections.push({ source, cwd: candidate, reason: "dev_served_checkout" });
      continue;
    }
    return { cwd: path.resolve(candidate), source, rejections };
  }

  return { cwd: null, source: null, rejections };
}

const REJECTION_DETAIL: Record<AgentLaunchCwdRejectionReason, string> = {
  not_absolute: "it is not an absolute path",
  dev_served_checkout:
    "it is inside the dev checkout this server reloads on; a file save there restarts the server and interrupts every in-flight run",
};

const CANDIDATE_LABEL: Record<AgentLaunchCwdSource, string> = {
  workspace: "the workspace Paperclip resolved for this run",
  configured: "the configured adapterConfig.cwd",
  agent_home: "the agent home directory",
  process_cwd: "the server's own working directory",
};

/** One operator-facing log line explaining why a candidate was skipped. */
export function formatAgentLaunchCwdRejection(rejection: AgentLaunchCwdRejection): string {
  return `Ignoring ${CANDIDATE_LABEL[rejection.source]} ("${rejection.cwd}") because ${REJECTION_DETAIL[rejection.reason]}.`;
}

/** Error text for a run that has no safe directory left to start in. */
export function agentLaunchCwdRefusalMessage(
  resolution: AgentLaunchCwdResolution,
  options: { devServedCheckoutRoot?: string | null } = {},
): string {
  const servedRoot = trimmed(options.devServedCheckoutRoot);
  const lines = [
    "Refusing to start the agent: no safe working directory is available.",
    ...resolution.rejections.map((rejection) => `  - ${formatAgentLaunchCwdRejection(rejection)}`),
  ];
  if (servedRoot) {
    lines.push(
      `Set adapterConfig.cwd to a directory outside "${servedRoot}" — a git worktree under "${path.join(servedRoot, CHECKOUT_IGNORED_SEGMENT, "worktrees")}" is excluded from the dev watcher and is safe.`,
    );
  } else {
    lines.push("Set adapterConfig.cwd to an existing absolute directory.");
  }
  return lines.join("\n");
}
