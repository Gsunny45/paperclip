import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The force-kill diagnostic is the one signal that cannot test itself from the
// inside: tsx's SIGKILL is uncatchable, so the only proof a drain was killed is
// the marker file written before the drain began. That makes the wiring — not
// the marker helpers — the fragile part. A copy of this feature went live with
// `beginDevReloadDrain` imported into index.ts and called from nowhere: the
// boot-side reporter still looked for a marker that nothing could ever write,
// so the diagnostic was inert while typecheck and both unit suites stayed
// green (there is no `noUnusedLocals`, and the unit tests call the writer
// directly rather than through the shutdown path).
//
// These tests therefore assert at the call-site level, against index.ts source,
// because the shutdown handler is an inline closure with no importable seam.
// They are deliberately about wiring only; dev-reload.test.ts owns the
// behaviour of each helper.
const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

// Everything index.ts pulls out of ./dev-reload.js, split into value imports
// (which must be used) and `type` imports (which must not be).
function readDevReloadImport(): { values: string[]; types: string[] } {
  const start = indexSource.indexOf('import {');
  const specifier = '} from "./dev-reload.js";';
  let cursor = start;
  let block = "";
  while (cursor !== -1) {
    const end = indexSource.indexOf(specifier, cursor);
    if (end === -1) break;
    const openBrace = indexSource.lastIndexOf("import {", end);
    block = indexSource.slice(openBrace + "import {".length, end);
    break;
  }
  const values: string[] = [];
  const types: string[] = [];
  for (const raw of block.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("type ")) types.push(entry.slice("type ".length).trim());
    else values.push(entry);
  }
  return { values, types };
}

// index.ts minus the single import statement that names these symbols, so a
// bare mention in the import list never counts as a use.
function sourceBelowDevReloadImport(): string {
  const end = indexSource.indexOf('} from "./dev-reload.js";');
  return indexSource.slice(end + '} from "./dev-reload.js";'.length);
}

describe("dev-reload wiring in index.ts", () => {
  it("imports at least the marker writer, the boot reporter and the cause resolver", () => {
    const { values } = readDevReloadImport();
    // Guards the parser itself: an empty or mis-sliced import block would make
    // every assertion below vacuously true.
    expect(values).toEqual(
      expect.arrayContaining([
        "beginDevReloadDrain",
        "isDevWatchLeafProcess",
        "reportDevReloadDrainInterrupted",
        "resolveShutdownInterruptionCause",
      ]),
    );
  });

  it("uses every value it imports from ./dev-reload.js", () => {
    const { values } = readDevReloadImport();
    const body = sourceBelowDevReloadImport();
    const unused = values.filter((name) => !new RegExp(`\\b${name}\\b`).test(body));
    // An imported-but-never-called dev-reload export is exactly how the live
    // tree's diagnostic went inert, and it is invisible to tsc here.
    expect(unused).toEqual([]);
  });

  it("writes the drain marker before draining and clears it in a finally", () => {
    const body = sourceBelowDevReloadImport();
    const call = /const\s+(\w+)\s*=\s*beginDevReloadDrain\(/.exec(body);
    // The writer must be called, not merely imported.
    expect(call).not.toBeNull();
    const marker = call![1];

    // The marker has to be taken before the drain it is evidence for, or a kill
    // during the drain leaves nothing behind.
    const markerAt = body.indexOf(`${marker} = beginDevReloadDrain(`);
    const drainAt = body.indexOf("drainHeartbeatRunsForShutdown(");
    expect(markerAt).toBeGreaterThan(-1);
    expect(drainAt).toBeGreaterThan(markerAt);

    // Cleared on the normal path and on a throw alike: a drain that failed
    // loudly must not leave a marker that the next boot reads as a force-kill.
    const finallyAt = body.indexOf("} finally {", markerAt);
    expect(finallyAt).toBeGreaterThan(markerAt);
    expect(body.slice(finallyAt, body.indexOf("}", body.indexOf("{", finallyAt)))).toContain(
      `${marker}?.clear()`,
    );
  });

  it("reports an interrupted drain on boot, guarded to the dev-watch leaf", () => {
    const body = sourceBelowDevReloadImport();
    const reportAt = body.indexOf("reportDevReloadDrainInterrupted()");
    expect(reportAt).toBeGreaterThan(-1);
    // Only a watch leaf writes that marker, so a non-leaf process must never
    // consume a live leaf's in-flight drain.
    const guardAt = body.lastIndexOf("if (isDevWatchLeafProcess()) {", reportAt);
    expect(guardAt).toBeGreaterThan(-1);
    expect(reportAt - guardAt).toBeLessThan(400);
  });

  it("binds one interruption cause and hands the same value to the marker and the drain", () => {
    const body = sourceBelowDevReloadImport();
    const bound = /const\s+(\w+)\s*=\s*resolveShutdownInterruptionCause\(/.exec(body);
    // The served copy computed the cause inline as a drain argument, which is
    // what left the marker call with nothing to bind to.
    expect(bound).not.toBeNull();
    const cause = bound![1];
    const markerCall = body.slice(
      body.indexOf("beginDevReloadDrain("),
      body.indexOf("});", body.indexOf("beginDevReloadDrain(")),
    );
    expect(markerCall).toContain(cause);
  });
});
