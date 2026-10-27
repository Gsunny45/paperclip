import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEV_RELOAD_DRAIN_MARKER_DIR,
  DEV_RELOAD_DRAIN_MARKER_ENV,
  DEV_RELOAD_DRAIN_MARKER_FILENAME,
  DEV_WATCH_FORCE_KILL_BUDGET_MS,
  DEV_WATCH_FORCE_KILL_PATTERN,
  DEV_WATCH_LEAF_ENV,
  DEV_WATCH_LEAF_ROOT_ENV,
  beginDevReloadDrain,
  clearDevReloadDrainMarker,
  devReloadForceKillNotice,
  isDevWatchLeafProcess,
  parseDevReloadDrainMarker,
  reportDevReloadDrainInterrupted,
  resolveDevReloadDrainMarkerPath,
  resolveShutdownInterruptionCause,
  serializeDevReloadDrainMarker,
  shutdownDrainHasHardKillDeadline,
  shutdownInterruptionErrorCode,
  shutdownInterruptionMessage,
  type DevReloadDrainMarker,
} from "../dev-reload.js";

describe("isDevWatchLeafProcess", () => {
  it("is true only for the marker dev-watch.ts puts on the tsx watch child", () => {
    expect(isDevWatchLeafProcess({ [DEV_WATCH_LEAF_ENV]: "1" })).toBe(true);
    expect(isDevWatchLeafProcess({})).toBe(false);
    expect(isDevWatchLeafProcess({ [DEV_WATCH_LEAF_ENV]: "0" })).toBe(false);
  });
});

describe("resolveShutdownInterruptionCause", () => {
  it("labels the bare file-save reload that has no hot-restart intent", () => {
    expect(
      resolveShutdownInterruptionCause({
        signal: "SIGTERM",
        isDevWatchLeaf: true,
        hotRestartMode: "not_requested",
      }),
    ).toBe("dev_reload");
  });

  it("keeps the shutdown label when the process is not a watch leaf", () => {
    expect(
      resolveShutdownInterruptionCause({
        signal: "SIGTERM",
        isDevWatchLeaf: false,
        hotRestartMode: "not_requested",
      }),
    ).toBe("server_shutdown");
  });

  it("keeps the shutdown label for every mode that means a restart was asked for", () => {
    for (const mode of [
      "hot_restart",
      "drain_required",
      "pid_mismatch",
      "acp_drain_required",
      "read_error",
      null,
      undefined,
    ]) {
      expect(
        resolveShutdownInterruptionCause({
          signal: "SIGTERM",
          isDevWatchLeaf: true,
          hotRestartMode: mode,
        }),
      ).toBe("server_shutdown");
    }
  });

  it("keeps the shutdown label on SIGINT so an operator stop still exits", () => {
    expect(
      resolveShutdownInterruptionCause({
        signal: "SIGINT",
        isDevWatchLeaf: true,
        hotRestartMode: "not_requested",
      }),
    ).toBe("server_shutdown");
  });
});

describe("shutdownInterruptionErrorCode", () => {
  it("gives each cause its own run errorCode", () => {
    expect(shutdownInterruptionErrorCode("dev_reload")).toBe("dev_reload_interrupted");
    expect(shutdownInterruptionErrorCode("server_shutdown")).toBe("server_shutdown_interrupted");
  });
});

describe("shutdownInterruptionMessage", () => {
  it("names the file save instead of claiming the server shut down", () => {
    expect(shutdownInterruptionMessage("dev_reload", "SIGTERM")).toBe(
      "Interrupted by dev server reload after a file save (SIGTERM)",
    );
    expect(shutdownInterruptionMessage("server_shutdown", "SIGTERM")).toBe(
      "Interrupted by graceful server shutdown (SIGTERM)",
    );
  });
});

describe("shutdownDrainHasHardKillDeadline", () => {
  // The deadline is what makes the drain change its ordering. If this ever
  // returned true for a real shutdown, the server would defer child kills it
  // has all the time in the world to perform, for no reason.
  it("is true only for the dev_reload drain that races tsx's SIGKILL timer", () => {
    expect(shutdownDrainHasHardKillDeadline("dev_reload")).toBe(true);
    expect(shutdownDrainHasHardKillDeadline("server_shutdown")).toBe(false);
  });
});

describe("resolveDevReloadDrainMarkerPath", () => {
  it("defaults to the checkout's dev-state dir, which no environment can move", () => {
    expect(resolveDevReloadDrainMarkerPath({})).toBe(
      path.join(DEV_RELOAD_DRAIN_MARKER_DIR, DEV_RELOAD_DRAIN_MARKER_FILENAME),
    );
    expect(DEV_RELOAD_DRAIN_MARKER_DIR.startsWith(os.tmpdir())).toBe(false);
  });

  it("honours the override so two dev servers on one checkout do not share a marker", () => {
    expect(
      resolveDevReloadDrainMarkerPath({ [DEV_RELOAD_DRAIN_MARKER_ENV]: "/tmp/other.json" }),
    ).toBe("/tmp/other.json");
  });

  it("falls back to the default when the override is blank", () => {
    expect(
      resolveDevReloadDrainMarkerPath({ [DEV_RELOAD_DRAIN_MARKER_ENV]: "   " }),
    ).toBe(path.join(DEV_RELOAD_DRAIN_MARKER_DIR, DEV_RELOAD_DRAIN_MARKER_FILENAME));
  });
});

describe("parseDevReloadDrainMarker", () => {
  const valid: DevReloadDrainMarker = {
    pid: 4321,
    startedAt: "2026-10-15T05:00:00.000Z",
    signal: "SIGTERM",
    runIds: ["run-a", "run-b"],
  };

  it("round-trips a serialized marker", () => {
    expect(parseDevReloadDrainMarker(serializeDevReloadDrainMarker(valid))).toEqual(valid);
  });

  it("accepts a null runIds as the whole-fleet drain", () => {
    const whole: DevReloadDrainMarker = { ...valid, runIds: null };
    expect(parseDevReloadDrainMarker(serializeDevReloadDrainMarker(whole))).toEqual(whole);
  });

  it("rejects anything it cannot trust as evidence of a real drain", () => {
    const cases: string[] = [
      "",
      "not json at all",
      "null",
      '"a string"',
      "42",
      JSON.stringify({ ...valid, pid: 0 }),
      JSON.stringify({ ...valid, pid: -1 }),
      JSON.stringify({ ...valid, pid: 1.5 }),
      JSON.stringify({ ...valid, pid: "4321" }),
      JSON.stringify({ ...valid, startedAt: 1700000000000 }),
      JSON.stringify({ ...valid, signal: "SIGKILL" }),
      JSON.stringify({ ...valid, runIds: "run-a" }),
      JSON.stringify({ ...valid, runIds: [1, 2] }),
    ];
    for (const text of cases) {
      expect(parseDevReloadDrainMarker(text), text).toBeNull();
    }
  });
});

describe("dev-reload drain marker", () => {
  const makePath = () =>
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dev-reload-marker-")), "in-flight.json");

  it("writes a marker before the drain and clears it when the drain finishes", () => {
    const filePath = makePath();
    const begun = beginDevReloadDrain({
      interruptionCause: "dev_reload",
      signal: "SIGTERM",
      runIds: ["run-a"],
      filePath,
      now: new Date("2026-10-15T05:00:00.000Z"),
      pid: 4321,
    });
    expect(begun?.marker).toEqual({
      pid: 4321,
      startedAt: "2026-10-15T05:00:00.000Z",
      signal: "SIGTERM",
      runIds: ["run-a"],
    });
    expect(parseDevReloadDrainMarker(fs.readFileSync(filePath, "utf8"))).toEqual(begun?.marker);

    begun?.clear();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("copies the run set so a later mutation cannot rewrite what the drain recorded", () => {
    const filePath = makePath();
    const runIds = ["run-a"];
    const begun = beginDevReloadDrain({
      interruptionCause: "dev_reload",
      signal: "SIGTERM",
      runIds,
      filePath,
    });
    runIds.push("run-b");
    expect(begun?.marker.runIds).toEqual(["run-a"]);
    begun?.clear();
  });

  it("stays out of the way of every drain that is not a dev_reload", () => {
    const filePath = makePath();
    expect(
      beginDevReloadDrain({
        interruptionCause: "server_shutdown",
        signal: "SIGINT",
        runIds: null,
        filePath,
      }),
    ).toBeNull();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("degrades to a drain without a marker when the file cannot be written", () => {
    // A directory where the marker file should be: mkdir succeeds, the write
    // does not. Losing the diagnostic must never fail the shutdown itself.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-reload-marker-"));
    const filePath = path.join(dir, "in-flight.json");
    fs.mkdirSync(filePath);
    expect(
      beginDevReloadDrain({
        interruptionCause: "dev_reload",
        signal: "SIGTERM",
        runIds: null,
        filePath,
      }),
    ).toBeNull();
  });
});

describe("reportDevReloadDrainInterrupted", () => {
  const makePath = () =>
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dev-reload-report-")), "in-flight.json");

  const write = (filePath: string, marker: DevReloadDrainMarker) => {
    fs.writeFileSync(filePath, serializeDevReloadDrainMarker(marker), "utf8");
  };

  const marker: DevReloadDrainMarker = {
    pid: 4321,
    startedAt: "2026-10-15T05:00:00.000Z",
    signal: "SIGTERM",
    runIds: ["run-a", "run-b"],
  };

  it("reports a marker whose owner is gone, because that is a drain that was killed", () => {
    const filePath = makePath();
    write(filePath, marker);
    const result = reportDevReloadDrainInterrupted({
      filePath,
      isPidAlive: () => false,
      now: new Date("2026-10-15T05:00:03.000Z"),
    });
    expect(result.reported).toBe(true);
    expect(result.marker).toEqual(marker);
    expect(result.notice).toContain("pid 4321");
    expect(result.notice).toContain("3s into the drain");
    expect(result.notice).toContain("2 run(s): run-a, run-b");
    // Consumed: the next boot must not report the same kill again.
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("leaves a marker alone while its owner is still alive — that drain is running", () => {
    const filePath = makePath();
    write(filePath, marker);
    const result = reportDevReloadDrainInterrupted({ filePath, isPidAlive: () => true });
    expect(result.reported).toBe(false);
    expect(result.marker).toEqual(marker);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it("says nothing when no marker was left behind — the ordinary case", () => {
    expect(reportDevReloadDrainInterrupted({ filePath: makePath() })).toEqual({
      reported: false,
      marker: null,
    });
  });

  it("discards a corrupt marker instead of reporting it as evidence", () => {
    const filePath = makePath();
    fs.writeFileSync(filePath, "{ not json", "utf8");
    expect(reportDevReloadDrainInterrupted({ filePath })).toEqual({
      reported: false,
      marker: null,
    });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("names the whole fleet when the killed drain was not selective", () => {
    const filePath = makePath();
    write(filePath, { ...marker, runIds: null });
    const result = reportDevReloadDrainInterrupted({ filePath, isPidAlive: () => false });
    expect(result.notice).toContain("every run that was in flight");
  });
});

describe("devReloadForceKillNotice", () => {
  it("states the force-kill, the scope, and where the damage would show", () => {
    const notice = devReloadForceKillNotice(
      {
        pid: 4321,
        startedAt: "2026-10-15T05:00:00.000Z",
        signal: "SIGTERM",
        runIds: ["run-a"],
      },
      new Date("2026-10-15T05:00:06.000Z"),
    );
    expect(notice).toContain("pid 4321");
    expect(notice).toContain("6s into the drain");
    expect(notice).toContain(`${DEV_WATCH_FORCE_KILL_BUDGET_MS / 1000}s`);
    expect(notice).toContain("interrupted record");
  });
});

describe("DEV_WATCH_FORCE_KILL_PATTERN", () => {
  it("matches the line tsx logs only on the force-kill branch", () => {
    expect(
      DEV_WATCH_FORCE_KILL_PATTERN.test("Process didn't exit in 5s. Force killing..."),
    ).toBe(true);
    expect(
      DEV_WATCH_FORCE_KILL_PATTERN.test("Process didn't exit in 10s. Force killing..."),
    ).toBe(true);
  });

  it("does not match the routine reload line that fires on every save", () => {
    expect(DEV_WATCH_FORCE_KILL_PATTERN.test("[tsx] Restarting...")).toBe(false);
    expect(DEV_WATCH_FORCE_KILL_PATTERN.test("Process didn't exit in 5s.")).toBe(false);
  });
});

describe("clearDevReloadDrainMarker", () => {
  it("never throws when there is nothing to clear", () => {
    expect(() => clearDevReloadDrainMarker("/nonexistent/dir/in-flight.json")).not.toThrow();
  });
});

describe("scripts/dev-watch.ts", () => {
  const devWatchSource = fs.readFileSync(
    path.join(import.meta.dirname, "..", "..", "scripts", "dev-watch.ts"),
    "utf8",
  );

  // tsx watch builds the environment for the process it respawns from its own,
  // so marking the tsx watch child here marks the leaf on every reload. That is
  // the whole reason the marker is set on this spawn rather than inside the
  // server: the server cannot observe the file event that precedes its death.
  it("marks the tsx watch child with the leaf marker", () => {
    expect(devWatchSource).toContain(`[DEV_WATCH_LEAF_ENV]: "1"`);
  });

  // The marker says a watcher exists; it cannot say which checkout it watches,
  // and every child inherits it. Adapters get the absolute root named on the
  // same spawn, so a run standing in a worktree of this checkout still resolves
  // the served tree instead of the worktree it happens to be in.
  it("names the checkout it serves on the same spawn", () => {
    expect(devWatchSource).toContain("[DEV_WATCH_LEAF_ROOT_ENV]: servedCheckoutRoot");
    expect(devWatchSource).toContain("resolveServedCheckoutRoot(serverRoot)");
    expect(DEV_WATCH_LEAF_ROOT_ENV).toBe("PAPERCLIP_DEV_WATCH_LEAF_ROOT");
  });

  it("keeps inheriting the environment so the marker reaches the leaf", () => {
    expect(devWatchSource).toContain("...process.env");
  });
});
