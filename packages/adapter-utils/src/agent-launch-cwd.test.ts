import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEV_WATCH_LEAF_ROOT_ENV,
  agentLaunchCwdRefusalMessage,
  findCheckoutRoot,
  isDevWatchLeafProcessEnv,
  isInsideDevServedCheckout,
  resolveAgentLaunchCwd,
  resolveDevServedCheckoutRoot,
} from "./agent-launch-cwd.js";

const CHECKOUT = "/home/dev/paperclip";
const WORKSPACE = "/home/dev/.paperclip/instances/default/workspaces/agent-1";
const AGENT_HOME = "/home/dev/.paperclip/instances/default/agents/agent-1";

function existsOnly(...files: string[]): (candidate: string) => boolean {
  const known = new Set(files);
  return (candidate) => known.has(candidate);
}

describe("resolveAgentLaunchCwd", () => {
  it("launches in the workspace Paperclip resolved", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: WORKSPACE,
      workspaceSource: "project_primary",
      configuredCwd: "/home/dev/elsewhere",
      processCwd: `${CHECKOUT}/server`,
    });
    expect(resolution).toMatchObject({ cwd: WORKSPACE, source: "workspace", rejections: [] });
  });

  it("keeps the configured cwd ahead of the agent-home fallback", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: WORKSPACE,
      workspaceSource: "agent_home",
      configuredCwd: "/home/dev/elsewhere",
      processCwd: `${CHECKOUT}/server`,
    });
    expect(resolution).toMatchObject({ cwd: "/home/dev/elsewhere", source: "configured" });
  });

  it("never returns a relative path", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: WORKSPACE,
      workspaceSource: "agent_home",
      configuredCwd: ".",
      processCwd: `${CHECKOUT}/server`,
    });
    expect(resolution).toMatchObject({ cwd: WORKSPACE, source: "workspace" });
    expect(resolution.rejections).toEqual([
      { source: "configured", cwd: ".", reason: "not_absolute" },
    ]);
  });

  it("falls back to the agent home when nothing else is configured", () => {
    const resolution = resolveAgentLaunchCwd({
      agentHome: AGENT_HOME,
      processCwd: `${CHECKOUT}/server`,
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution).toMatchObject({ cwd: AGENT_HOME, source: "agent_home" });
    expect(resolution.rejections).toEqual([]);
  });

  it("skips a configured cwd that points at the dev checkout this server reloads on", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: WORKSPACE,
      workspaceSource: "agent_home",
      configuredCwd: CHECKOUT,
      agentHome: AGENT_HOME,
      processCwd: `${CHECKOUT}/server`,
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution).toMatchObject({ cwd: WORKSPACE, source: "workspace" });
    expect(resolution.rejections).toEqual([
      { source: "configured", cwd: CHECKOUT, reason: "dev_served_checkout" },
    ]);
  });

  it("skips a resolved workspace that points inside the served checkout", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: `${CHECKOUT}/server`,
      workspaceSource: "project_primary",
      agentHome: AGENT_HOME,
      processCwd: `${CHECKOUT}/server`,
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution).toMatchObject({ cwd: AGENT_HOME, source: "agent_home" });
  });

  it("allows a git worktree under the checkout's .paperclip directory", () => {
    const worktree = `${CHECKOUT}/.paperclip/worktrees/her-94`;
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: WORKSPACE,
      workspaceSource: "agent_home",
      configuredCwd: worktree,
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution).toMatchObject({ cwd: worktree, source: "configured", rejections: [] });
  });

  it("leaves a second checkout alone even when its path shares the served prefix", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: `${CHECKOUT}-fork`,
      workspaceSource: "project_primary",
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution).toMatchObject({ cwd: `${CHECKOUT}-fork`, source: "workspace" });
  });

  it("keeps the checkout usable when no dev watcher is serving it", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceSource: "agent_home",
      configuredCwd: CHECKOUT,
      agentHome: AGENT_HOME,
      devServedCheckoutRoot: null,
    });
    expect(resolution).toMatchObject({ cwd: CHECKOUT, source: "configured" });
  });

  it("refuses to launch when every candidate is the served checkout", () => {
    const resolution = resolveAgentLaunchCwd({
      workspaceCwd: `${CHECKOUT}/server`,
      workspaceSource: "project_primary",
      configuredCwd: CHECKOUT,
      processCwd: `${CHECKOUT}/server`,
      devServedCheckoutRoot: CHECKOUT,
    });
    expect(resolution.cwd).toBeNull();
    expect(resolution.source).toBeNull();
    expect(resolution.rejections.map((rejection) => rejection.source)).toEqual([
      "workspace",
      "configured",
      "process_cwd",
    ]);

    const message = agentLaunchCwdRefusalMessage(resolution, { devServedCheckoutRoot: CHECKOUT });
    expect(message).toContain("Refusing to start the agent");
    expect(message).toContain(`${CHECKOUT}/.paperclip/worktrees`);
    expect(message).toContain("interrupts every in-flight run");
  });
});

describe("resolveDevServedCheckoutRoot", () => {
  const exists = existsOnly(path.join(CHECKOUT, "pnpm-workspace.yaml"));

  it("returns the checkout root for a dev-watch leaf process", () => {
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF: "1" },
        processCwd: `${CHECKOUT}/server`,
        exists,
      }),
    ).toBe(CHECKOUT);
  });

  it("returns null when no file watcher is running", () => {
    expect(
      resolveDevServedCheckoutRoot({ env: {}, processCwd: `${CHECKOUT}/server`, exists }),
    ).toBeNull();
  });

  it("returns null when the process is not inside a checkout", () => {
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF: "1" },
        processCwd: "/opt/paperclip-install",
        exists,
      }),
    ).toBeNull();
  });

  // The dev-watch leaf writes this key on the same spawn as the marker
  // (`server/scripts/dev-watch.ts`); server/src/dev-reload.ts pins the same
  // literal. Renaming one without the other would make the guard silently inert.
  it("pins the env key the leaf writes the served root into", () => {
    expect(DEV_WATCH_LEAF_ROOT_ENV).toBe("PAPERCLIP_DEV_WATCH_LEAF_ROOT");
  });

  it("reads the leaf marker case-insensitively", () => {
    expect(isDevWatchLeafProcessEnv({ PAPERCLIP_DEV_WATCH_LEAF: "TRUE" })).toBe(true);
    expect(isDevWatchLeafProcessEnv({ PAPERCLIP_DEV_WATCH_LEAF: "0" })).toBe(false);
    expect(isDevWatchLeafProcessEnv({})).toBe(false);
  });

  it("walks up to the nearest workspace marker", () => {
    expect(findCheckoutRoot(`${CHECKOUT}/packages/adapters/hermes`, exists)).toBe(CHECKOUT);
    expect(findCheckoutRoot("relative/path", exists)).toBeNull();
  });

  it("believes the root the leaf declares instead of re-deriving it from a worktree cwd", () => {
    const worktree = `${CHECKOUT}/.paperclip/worktrees/her-99`;
    const existsInWorktree = existsOnly(
      path.join(CHECKOUT, "pnpm-workspace.yaml"),
      path.join(worktree, "pnpm-workspace.yaml"),
    );

    // The marker is inherited by every child a run spawns, so a process whose own
    // cwd is a worktree of the served checkout walks up and finds that worktree's
    // pnpm-workspace.yaml first. Left to the walk alone it names the worktree as
    // the tree the watcher reloads on - and then refuses to launch anywhere
    // inside the one directory this module recommends (a worktree).
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF: "1" },
        processCwd: `${worktree}/server`,
        exists: existsInWorktree,
      }),
    ).toBe(worktree);

    // The leaf names the checkout it serves, so the answer stops depending on
    // where the reader happens to be standing.
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF: "1", PAPERCLIP_DEV_WATCH_LEAF_ROOT: CHECKOUT },
        processCwd: `${worktree}/server`,
        exists: existsInWorktree,
      }),
    ).toBe(CHECKOUT);
  });

  it("falls back to the walk when the declared root is not absolute", () => {
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF: "1", PAPERCLIP_DEV_WATCH_LEAF_ROOT: "paperclip" },
        processCwd: `${CHECKOUT}/server`,
        exists,
      }),
    ).toBe(CHECKOUT);
  });

  it("ignores a declared root when no file watcher is running", () => {
    expect(
      resolveDevServedCheckoutRoot({
        env: { PAPERCLIP_DEV_WATCH_LEAF_ROOT: CHECKOUT },
        processCwd: `${CHECKOUT}/server`,
        exists,
      }),
    ).toBeNull();
  });
});

describe("isInsideDevServedCheckout", () => {
  it("covers the checkout root and its watched source", () => {
    expect(isInsideDevServedCheckout(CHECKOUT, CHECKOUT)).toBe(true);
    expect(isInsideDevServedCheckout(`${CHECKOUT}/server/src`, CHECKOUT)).toBe(true);
    expect(isInsideDevServedCheckout(`${CHECKOUT}/.paperclip/worktrees/x`, CHECKOUT)).toBe(false);
    expect(isInsideDevServedCheckout("/home/dev/other", CHECKOUT)).toBe(false);
    expect(isInsideDevServedCheckout(CHECKOUT, null)).toBe(false);
    expect(isInsideDevServedCheckout(".", CHECKOUT)).toBe(false);
  });
});
