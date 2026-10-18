/**
 * Distinguishes a `tsx watch` file-save reload from a real server shutdown.
 *
 * The dev server is started by `scripts/dev-watch.ts`, which spawns `tsx watch`
 * over `src/index.ts`. `tsx watch` owns the file event internally: on a save it
 * sends SIGTERM to its own child and respawns it in place, leaving the whole
 * wrapper tree untouched. That kill is indistinguishable from any other SIGTERM
 * once it reaches the server, and the graceful drain then interrupts every
 * in-flight run — which is what the run record called
 * `server_shutdown_interrupted`.
 *
 * That single label caused two rounds of misdiagnosis: the record says the
 * server shut down when in fact a file was saved and a supervised leaf was
 * replaced. `dev-watch.ts` marks the leaf through `DEV_WATCH_LEAF_ENV`, and the
 * server turns that marker plus the hot-restart preparation mode into a cause
 * the run record can state honestly.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Set by `scripts/dev-watch.ts` on the `tsx watch` child. `tsx watch` passes its
 * own environment down to the process it respawns, so the marker survives every
 * reload and reaches `src/index.ts` without depending on tsx internals.
 */
export const DEV_WATCH_LEAF_ENV = "PAPERCLIP_DEV_WATCH_LEAF";

/**
 * Absolute path of the checkout the same `tsx watch` serves, written next to the
 * marker above. It must stay the same string as
 * `DEV_WATCH_LEAF_ROOT_ENV` in `@paperclipai/adapter-utils/agent-launch-cwd`,
 * which is the reader: the adapters need the path, not just "a watcher exists",
 * because the marker alone cannot say *which* checkout is being watched.
 */
export const DEV_WATCH_LEAF_ROOT_ENV = "PAPERCLIP_DEV_WATCH_LEAF_ROOT";

/**
 * `tsx watch`'s hard kill budget.
 *
 * tsx's `killProcess` sends SIGTERM and arms a `setTimeout` for `timeout`
 * (default 5000). When the timer fires and the child has not exited, tsx logs
 * `Process didn't exit in Ns. Force killing...` and sends SIGKILL. That default
 * is hard-coded in `tsx/dist/cli.mjs`; no flag, environment variable, or config
 * changes it.
 *
 * The consequence for this server: a reload drain has at most this much time to
 * finish, and a SIGKILL cannot be caught, blocked, or extended. Anything the
 * drain has not yet made durable at that moment is simply lost.
 */
export const DEV_WATCH_FORCE_KILL_BUDGET_MS = 5_000;

/**
 * tsx's own force-kill warning, matched against the watch parent's stdout.
 *
 * Unlike `[tsx] Restarting...`, which fires on every reload and would key a
 * detector to a routine human-facing line, this is emitted only on the failure
 * branch — exactly when a child was SIGKILLed mid-drain. It reports a kill
 * after the fact; it is a signal, not a fix.
 */
export const DEV_WATCH_FORCE_KILL_PATTERN =
  /Process didn't exit in \d+s\. Force killing\.\.\./;

export type ShutdownInterruptionCause = "dev_reload" | "server_shutdown";

export type ShutdownInterruptionErrorCode =
  | "dev_reload_interrupted"
  | "server_shutdown_interrupted";

/** True when this process is the leaf `dev-watch.ts` hands to `tsx watch`. */
export function isDevWatchLeafProcess(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[DEV_WATCH_LEAF_ENV] === "1";
}

/**
 * Classifies a SIGTERM-driven run drain.
 *
 * `dev_reload` requires all of the following, and each condition rules out a
 * path that genuinely is a shutdown:
 *
 * - `isDevWatchLeaf`: only `tsx watch` replaces the leaf in place. A supervised
 *   restart (`dev-runner.ts` `stopChildForRestart`) tears down the whole `pnpm
 *   dev:watch` wrapper tree and spawns new pids, so its signal never reaches a
 *   process still marked as a watch leaf.
 * - `hotRestartMode === "not_requested"`: no intent on disk means nothing asked
 *   for this restart, which is the defining property of a bare file save. Every
 *   other mode (`hot_restart`, `drain_required`, `pid_mismatch`,
 *   `acp_drain_required`, `read_error`) means a restart was requested and the
 *   drain is serving that restart, not a reload.
 * - `signal === "SIGTERM"`: `tsx watch` always reloads with SIGTERM. A SIGINT on
 *   this process is the operator stopping the dev server, and that must exit now.
 *
 * A supervised auto-restart (`dev-runner.ts` `maybeAutoRestartChild`) is the one
 * path that also tears down a marked leaf without writing an intent, so it looks
 * like a reload here. It cannot mislabel a run: that path is gated on
 * `activeRunCount === 0` counting `["queued","running"]` (`routes/health.ts`), and
 * the drain only interrupts rows in `running`, so the label is unreachable with
 * anything to interrupt. A supervised *manual* restart writes the intent first and
 * lands on `hot_restart`, which is a real shutdown of the old process.
 */
export function resolveShutdownInterruptionCause(input: {
  signal: "SIGINT" | "SIGTERM";
  isDevWatchLeaf: boolean;
  hotRestartMode: string | null | undefined;
}): ShutdownInterruptionCause {
  if (!input.isDevWatchLeaf) return "server_shutdown";
  if (input.hotRestartMode !== "not_requested") return "server_shutdown";
  if (input.signal !== "SIGTERM") return "server_shutdown";
  return "dev_reload";
}

export function shutdownInterruptionErrorCode(
  cause: ShutdownInterruptionCause,
): ShutdownInterruptionErrorCode {
  return cause === "dev_reload"
    ? "dev_reload_interrupted"
    : "server_shutdown_interrupted";
}

/**
 * True when the drain runs against an external deadline it cannot extend.
 *
 * A real shutdown owns its own clock: it can wait for every child to exit for as
 * long as that takes. A `dev_reload` drain does not. tsx has already armed its
 * `DEV_WATCH_FORCE_KILL_BUDGET_MS` SIGKILL timer, so the drain has to put every
 * diagnosable record on disk before that timer can fire rather than after.
 *
 * Only `dev_reload` qualifies, and it is reachable only on a `tsx watch` leaf,
 * which is what makes it safe to change the drain's ordering for this cause
 * alone: a supervised restart or an operator stop keeps the original
 * kill-then-record order.
 */
export function shutdownDrainHasHardKillDeadline(
  cause: ShutdownInterruptionCause,
): boolean {
  return cause === "dev_reload";
}

/**
 * The operator-facing message. The dev-reload wording names what actually
 * happened, so the record alone tells a reload apart from a shutdown.
 */
export function shutdownInterruptionMessage(
  cause: ShutdownInterruptionCause,
  signal: "SIGINT" | "SIGTERM",
): string {
  return cause === "dev_reload"
    ? `Interrupted by dev server reload after a file save (${signal})`
    : `Interrupted by graceful server shutdown (${signal})`;
}

/**
 * A `dev_reload` drain that cannot finish is invisible from inside the process:
 * tsx SIGKILLs the leaf, and SIGKILL cannot be caught, blocked, or logged. The
 * only place the evidence can survive is outside the process. The drain
 * therefore drops a marker before it starts and removes it when it finishes, so
 * a marker left behind is proof that the previous leaf was killed mid-drain —
 * which is exactly the event HER-76 says the operator currently cannot see.
 */
export const DEV_RELOAD_DRAIN_MARKER_ENV = "PAPERCLIP_DEV_RELOAD_DRAIN_MARKER";

export const DEV_RELOAD_DRAIN_MARKER_FILENAME =
  "paperclip-dev-reload-drain-inflight.json";

export type DevReloadDrainMarker = {
  pid: number;
  startedAt: string;
  signal: "SIGINT" | "SIGTERM";
  /** The selective drain set, or null when the drain sweeps every running run. */
  runIds: string[] | null;
};

/**
 * The checkout this module is running from, derived from its own location
 * rather than from `process.cwd()` or the environment, so every process that
 * loads this file computes the same answer.
 */
const DEV_RELOAD_CHECKOUT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/** The dev runner's own state directory, shared with `dev-server-status.json`. */
export const DEV_RELOAD_DRAIN_MARKER_DIR = path.join(
  DEV_RELOAD_CHECKOUT_ROOT,
  ".paperclip",
);

/**
 * Where the in-flight marker lives.
 *
 * Deliberately not the temp directory. The writer and the reader are two
 * different processes — the leaf tsx kills, and the leaf tsx starts in its
 * place — and `os.tmpdir()` follows `TMPDIR`, so the two can resolve different
 * files and never meet. A Paperclip run sets `TMPDIR` to a run-owned scratch
 * directory that is deleted when the run ends, so a dev server started from
 * inside one writes its only evidence into a directory that will not exist at
 * the next boot. Nothing reports that: the reporter finds no file and returns
 * `reported: false`, which is indistinguishable from a clean drain (HER-91).
 *
 * `<checkout>/.paperclip` answers the two reasons the temp directory looked
 * attractive. `.gitignore` ignores `.paperclip/`, so the marker never reaches
 * `git status`; and `shouldTrackDevServerPath` (`scripts/dev-runner-paths.mjs`)
 * drops every path with a `.paperclip` segment, so the change scan that drives
 * the reload cannot see it — nor can `tsx watch`, which follows the loaded
 * module graph plus the package `src` roots from `dev-watch-includes.ts`. It is
 * also per checkout, so two dev servers on one host already have their own.
 *
 * Set `PAPERCLIP_DEV_RELOAD_DRAIN_MARKER` when two dev servers share one
 * checkout, or whenever the next boot may not read back this path.
 */
export function resolveDevReloadDrainMarkerPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[DEV_RELOAD_DRAIN_MARKER_ENV]?.trim();
  if (override) return override;
  return path.join(DEV_RELOAD_DRAIN_MARKER_DIR, DEV_RELOAD_DRAIN_MARKER_FILENAME);
}

export function serializeDevReloadDrainMarker(
  marker: DevReloadDrainMarker,
): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

export function parseDevReloadDrainMarker(
  text: string,
): DevReloadDrainMarker | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Record<string, unknown>;
    if (
      typeof candidate.pid !== "number" ||
      !Number.isInteger(candidate.pid) ||
      candidate.pid <= 0
    ) {
      return null;
    }
    if (typeof candidate.startedAt !== "string") return null;
    if (candidate.signal !== "SIGINT" && candidate.signal !== "SIGTERM") {
      return null;
    }
    const runIds = candidate.runIds;
    if (
      runIds !== null &&
      !(
        Array.isArray(runIds) && runIds.every((id) => typeof id === "string")
      )
    ) {
      return null;
    }
    return {
      pid: candidate.pid,
      startedAt: candidate.startedAt,
      signal: candidate.signal,
      runIds: (runIds as string[] | null) ?? null,
    };
  } catch {
    return null;
  }
}

/** The operator-facing notice for a drain that never came back. */
export function devReloadForceKillNotice(
  marker: DevReloadDrainMarker,
  now = new Date(),
): string {
  const startedAt = Date.parse(marker.startedAt);
  const elapsedSec = Number.isFinite(startedAt)
    ? Math.max(0, Math.round((now.getTime() - startedAt) / 1000))
    : null;
  const scope =
    marker.runIds === null || marker.runIds.length === 0
      ? "every run that was in flight"
      : `${marker.runIds.length} run(s): ${marker.runIds.join(", ")}`;
  const elapsed =
    elapsedSec === null ? "an unknown time" : `${elapsedSec}s`;
  return (
    `the previous dev leaf (pid ${marker.pid}) was killed before its ` +
    `dev-reload drain on ${marker.signal} finished (${elapsed} into the drain). ` +
    `${DEV_WATCH_FORCE_KILL_BUDGET_MS / 1000}s is tsx's hard kill budget, so ` +
    `this is the SIGKILL path: ${scope} may be left \`running\` with no ` +
    `interrupted record. Check for \`running\` rows older than this boot`
  );
}

/**
 * Called once per boot on a watch leaf: reports and clears a marker a killed
 * drain left behind.
 *
 * A live pid means another leaf owns the drain, so the marker is left alone.
 * Anything unreadable is discarded rather than reported, because a corrupt
 * marker is not evidence of anything.
 */
export function reportDevReloadDrainInterrupted(input?: {
  filePath?: string;
  now?: Date;
  isPidAlive?: (pid: number) => boolean;
}): { reported: boolean; marker: DevReloadDrainMarker | null; notice?: string } {
  const filePath = input?.filePath ?? resolveDevReloadDrainMarkerPath();
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return { reported: false, marker: null };
  }
  const marker = parseDevReloadDrainMarker(text);
  if (!marker) {
    clearDevReloadDrainMarker(filePath);
    return { reported: false, marker: null };
  }
  const isPidAlive =
    input?.isPidAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  if (isPidAlive(marker.pid)) return { reported: false, marker };
  clearDevReloadDrainMarker(filePath);
  return {
    reported: true,
    marker,
    notice: devReloadForceKillNotice(marker, input?.now ?? new Date()),
  };
}

/** True for a `dev_reload` drain — the only drain that owns this marker. */
export function beginDevReloadDrain(input: {
  interruptionCause: ShutdownInterruptionCause;
  signal: "SIGINT" | "SIGTERM";
  runIds: readonly string[] | null;
  filePath?: string;
  now?: Date;
  pid?: number;
}): { marker: DevReloadDrainMarker; clear: () => void } | null {
  if (!shutdownDrainHasHardKillDeadline(input.interruptionCause)) return null;
  const filePath = input.filePath ?? resolveDevReloadDrainMarkerPath();
  const marker: DevReloadDrainMarker = {
    pid: input.pid ?? process.pid,
    startedAt: (input.now ?? new Date()).toISOString(),
    signal: input.signal,
    runIds: input.runIds ? [...input.runIds] : null,
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, serializeDevReloadDrainMarker(marker), "utf8");
  } catch {
    // The marker is a diagnostic. A dev leaf that cannot write it still has to
    // drain, so a failed write degrades to the behaviour without the marker.
    return null;
  }
  return { marker, clear: () => clearDevReloadDrainMarker(filePath) };
}

export function clearDevReloadDrainMarker(filePath?: string): void {
  try {
    fs.rmSync(filePath ?? resolveDevReloadDrainMarkerPath(), { force: true });
  } catch {
    // Removing a diagnostic must never fail a shutdown.
  }
}
