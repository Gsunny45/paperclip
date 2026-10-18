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