import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shouldTrackDevServerPath } from "../../../scripts/dev-runner-paths.mjs";
import {
  DEV_RELOAD_DRAIN_MARKER_FILENAME,
  beginDevReloadDrain,
  clearDevReloadDrainMarker,
  reportDevReloadDrainInterrupted,
  resolveDevReloadDrainMarkerPath,
} from "../dev-reload.js";

/**
 * The marker is the only evidence a SIGKILLed drain can leave, and the writer
 * and the reader are two different processes: the leaf tsx kills, and the leaf
 * tsx starts in its place. They agree on where the marker lives only if the
 * path does not depend on the environment. `os.tmpdir()` does — it follows
 * `TMPDIR` — and a Paperclip run sets `TMPDIR` to a run-owned scratch
 * directory that is removed when the run ends, so a dev server started from
 * one writes its evidence into a directory that will not exist at the next
 * boot. The failure is silent: the reporter finds no file and says nothing.
 *
 * These tests drive the real writer and the real reader under two different
 * `TMPDIR`s, which is the shape of the miss (HER-91).
 */

const CHECKOUT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

/** A pid that cannot be alive, so the reporter never defers to a live owner. */
const DEAD_PID = 0x7fffffff;

function withTmpdir<T>(directory: string | null, run: () => T): T {
  const saved = {
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };
  for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
    if (directory === null) delete process.env[key];
    else process.env[key] = directory;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeTmpdir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dev-reload-${label}-`));
}

describe("dev-reload drain marker path", () => {
  // These tests exercise the default path, which is a real file in this
  // checkout. Preserve anything already there: a marker present at the start
  // is a real pending diagnostic from a dev server on this checkout, and
  // consuming it would destroy the evidence this feature exists to keep.
  let preexisting: string | null = null;

  beforeAll(() => {
    try {
      preexisting = fs.readFileSync(resolveDevReloadDrainMarkerPath(), "utf8");
    } catch {
      preexisting = null;
    }
  });

  afterAll(() => {
    const markerPath = resolveDevReloadDrainMarkerPath();
    if (preexisting === null) {
      clearDevReloadDrainMarker(markerPath);
      return;
    }
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, preexisting, "utf8");
  });

  it("resolves to one path no matter what TMPDIR says", () => {
    const leafTmpdir = makeTmpdir("leaf");
    const bootTmpdir = makeTmpdir("boot");

    const fromLeaf = withTmpdir(leafTmpdir, () =>
      resolveDevReloadDrainMarkerPath({}),
    );
    const fromBoot = withTmpdir(bootTmpdir, () =>
      resolveDevReloadDrainMarkerPath({}),
    );

    expect(fromLeaf).toBe(fromBoot);
    expect(fromLeaf).toBe(
      path.join(CHECKOUT_ROOT, ".paperclip", DEV_RELOAD_DRAIN_MARKER_FILENAME),
    );
    expect(fromLeaf.startsWith(leafTmpdir)).toBe(false);
  });

  it("reports a killed drain when the next boot's TMPDIR is not the dead leaf's", () => {
    const leafTmpdir = makeTmpdir("killed-leaf");
    const bootTmpdir = makeTmpdir("next-boot");

    const begun = withTmpdir(leafTmpdir, () =>
      beginDevReloadDrain({
        interruptionCause: "dev_reload",
        signal: "SIGTERM",
        runIds: ["run-a", "run-b"],
        pid: DEAD_PID,
      }),
    );
    expect(begun).not.toBeNull();

    const reported = withTmpdir(bootTmpdir, () =>
      reportDevReloadDrainInterrupted({ isPidAlive: () => false }),
    );

    expect(reported.reported).toBe(true);
    expect(reported.marker?.runIds).toEqual(["run-a", "run-b"]);
    expect(reported.notice).toContain(String(DEAD_PID));
  });

  it("keeps the evidence when the leaf's TMPDIR was a run scratch dir that has since been removed", () => {
    const runScratchDir = makeTmpdir("run-scratch");

    const begun = withTmpdir(runScratchDir, () =>
      beginDevReloadDrain({
        interruptionCause: "dev_reload",
        signal: "SIGTERM",
        runIds: null,
        pid: DEAD_PID,
      }),
    );
    expect(begun).not.toBeNull();

    // What Paperclip does to PAPERCLIP_RUN_SCRATCH_DIR when the run ends.
    fs.rmSync(runScratchDir, { recursive: true, force: true });

    const reported = withTmpdir(null, () =>
      reportDevReloadDrainInterrupted({ isPidAlive: () => false }),
    );

    expect(reported.reported).toBe(true);
    expect(reported.marker?.pid).toBe(DEAD_PID);
  });

  it("clears the marker through the same path the writer used", () => {
    const leafTmpdir = makeTmpdir("cleared-leaf");

    const begun = withTmpdir(leafTmpdir, () =>
      beginDevReloadDrain({
        interruptionCause: "dev_reload",
        signal: "SIGINT",
        runIds: ["run-c"],
        pid: DEAD_PID,
      }),
    );
    begun?.clear();

    const reported = withTmpdir(null, () =>
      reportDevReloadDrainInterrupted({ isPidAlive: () => false }),
    );

    expect(reported.reported).toBe(false);
    expect(reported.marker).toBeNull();
  });
});

/**
 * The temp directory was chosen so the marker would stay out of `git status`
 * and out of the watcher that causes the reload. Those two reasons are what
 * make a path inside the checkout look unsafe, so assert them directly: if
 * either guarantee is dropped, this fails here rather than by reloading the
 * control plane on every drain.
 */
describe("the marker's home inside the checkout", () => {
  const relativePath = path
    .relative(CHECKOUT_ROOT, resolveDevReloadDrainMarkerPath({}))
    .split(path.sep)
    .join("/");

  it("sits under .paperclip, which the dev runner's change scan drops", () => {
    expect(relativePath).toBe(
      `.paperclip/${DEV_RELOAD_DRAIN_MARKER_FILENAME}`,
    );
    expect(shouldTrackDevServerPath(relativePath)).toBe(false);
  });

  it("is ignored by git, so a drain never dirties the working tree", () => {
    const ignoreRules = fs
      .readFileSync(path.join(CHECKOUT_ROOT, ".gitignore"), "utf8")
      .split("\n")
      .map((line) => line.trim());

    expect(ignoreRules).toContain(".paperclip/");
  });
});
