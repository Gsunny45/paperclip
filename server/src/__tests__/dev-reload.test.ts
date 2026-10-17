import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEV_WATCH_LEAF_ENV,
  DEV_WATCH_LEAF_ROOT_ENV,
  isDevWatchLeafProcess,
  resolveShutdownInterruptionCause,
  shutdownInterruptionErrorCode,
  shutdownInterruptionMessage,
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