import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveServerDevWatchIncludePaths } from "../dev-watch-includes.js";

type PackageManifest = { exports?: unknown; main?: string; module?: string };

function writePackage(root: string, dirName: string, manifest: PackageManifest) {
  const packageRoot = path.join(root, dirName);
  fs.mkdirSync(path.join(packageRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify(manifest));
  return packageRoot;
}

/** Mirrors the pnpm layout: the server's node_modules holds a link per package. */
function makeCheckout(serverManifest: Record<string, unknown>) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-dev-watch-includes-"));
  const checkoutRoot = path.join(tempRoot, "repo");
  const serverRoot = path.join(checkoutRoot, "server");
  fs.mkdirSync(serverRoot, { recursive: true });
  fs.writeFileSync(path.join(serverRoot, "package.json"), JSON.stringify(serverManifest));
  return { tempRoot, checkoutRoot, serverRoot };
}

function linkWorkspacePackage(checkoutRoot: string, serverRoot: string, name: string, manifest: PackageManifest) {
  const packageRoot = writePackage(path.join(checkoutRoot, "packages"), name.split("/").pop()!, manifest);
  const linkPath = path.join(serverRoot, "node_modules", name);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(packageRoot, linkPath);
  return packageRoot;
}

describe("resolveServerDevWatchIncludePaths", () => {
  it("names the src/ of every workspace package the server loads from source", () => {
    const { checkoutRoot, serverRoot } = makeCheckout({
      dependencies: { "@paperclipai/shared": "workspace:*", "@paperclipai/db": "workspace:*", express: "^5.0.0" },
    });
    const shared = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/shared", {
      exports: { ".": "./src/index.ts", "./*": "./src/*.ts" },
    });
    const db = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/db", {
      exports: { ".": "./src/index.ts", "./*": "./src/*.ts" },
    });

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual(
      [path.join(db, "src"), path.join(shared, "src")].sort(),
    );
  });

  it("covers the package whose unwatched file shipped a stale refusal copy", () => {
    // The concrete regression: packages/shared/src/issue-write-denial.ts held the
    // HER-7 fix and was absent from the running server's watch set, so restoring
    // it reloaded nothing and the control plane kept serving the old copy.
    const { checkoutRoot, serverRoot } = makeCheckout({
      dependencies: { "@paperclipai/shared": "workspace:*" },
    });
    const shared = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/shared", {
      exports: { ".": "./src/index.ts", "./*": "./src/*.ts" },
    });

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual([path.join(shared, "src")]);
  });

  it("leaves built packages out, because the server runs their dist and not their src", () => {
    const { checkoutRoot, serverRoot } = makeCheckout({
      dependencies: { "@paperclipai/paperclip-runner": "workspace:*", "@paperclipai/shared": "workspace:*" },
    });
    const runner = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/paperclip-runner", {
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    });
    const shared = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/shared", {
      exports: { ".": "./src/index.ts" },
    });

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual([path.join(shared, "src")]);
    expect(resolveServerDevWatchIncludePaths(serverRoot)).not.toContain(path.join(runner, "src"));
  });

  it("treats a main-only source package as source-loaded", () => {
    const { checkoutRoot, serverRoot } = makeCheckout({
      dependencies: { "@paperclipai/legacy": "workspace:*" },
    });
    const legacy = linkWorkspacePackage(checkoutRoot, serverRoot, "@paperclipai/legacy", {
      main: "./src/index.ts",
    });

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual([path.join(legacy, "src")]);
  });

  it("returns nothing instead of throwing when the checkout has no install", () => {
    const { serverRoot } = makeCheckout({ dependencies: { "@paperclipai/shared": "workspace:*" } });

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual([]);
  });

  it("resolves packages inside a linked worktree from that worktree's own checkout", () => {
    // A linked checkout has serverRoot at <repo>/.paperclip/worktrees/<branch>/server,
    // so a hardcoded ../packages would point at the main checkout's packages and
    // watch another branch's sources instead of this one.
    const { tempRoot, serverRoot } = makeCheckout({ dependencies: { "@paperclipai/shared": "workspace:*" } });
    const shared = writePackage(tempRoot, "shared", { exports: { ".": "./src/index.ts" } });
    fs.mkdirSync(path.join(serverRoot, "node_modules", "@paperclipai"), { recursive: true });
    fs.symlinkSync(shared, path.join(serverRoot, "node_modules", "@paperclipai", "shared"));

    expect(resolveServerDevWatchIncludePaths(serverRoot)).toEqual([path.join(shared, "src")]);
  });

  it("covers this checkout's shared package, which is the one that went unwatched", () => {
    // Not a unit assertion: it fails the moment the server stops resolving
    // @paperclipai/shared out of packages/shared, which is the precondition for
    // the whole list.
    const serverRoot = path.resolve(import.meta.dirname, "..", "..");
    const includePaths = resolveServerDevWatchIncludePaths(serverRoot);

    expect(includePaths).toContain(
      path.join(fs.realpathSync(path.join(serverRoot, "node_modules", "@paperclipai", "shared")), "src"),
    );
    expect(includePaths.length).toBeGreaterThan(1);
  });
});