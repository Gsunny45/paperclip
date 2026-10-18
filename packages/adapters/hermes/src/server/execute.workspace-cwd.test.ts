/**
 * The Hermes adapter used to launch the agent in `"."`, which resolves against
 * the *server's* working directory. In a dev checkout that is the served tree,
 * so the agent's first file save tripped the `tsx` watch reload and SIGTERMed
 * every in-flight run on the box. These tests pin the adapter to the workspace
 * Paperclip resolved for the run, and pin the refusal when only the served
 * checkout is left.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: 4242,
      startedAt: new Date().toISOString(),
    })),
  };
});

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const runChildProcessMock = vi.mocked(serverUtils.runChildProcess);

let root: string;
let servedCheckout: string;
let workspaceCwd: string;
let agentHome: string;
let logs: string[];

function makeCtx(input: {
  config?: Record<string, unknown>;
  workspace?: Record<string, unknown> | null;
}) {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes Ops",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, ...(input.config ?? {}) },
    context: {
      issueId: "issue-1",
      wakeReason: "issue_assigned",
      paperclipWake: null,
      ...(input.workspace === null ? {} : { paperclipWorkspace: input.workspace }),
    },
    onLog: vi.fn(async (_stream: string, chunk: string) => {
      logs.push(chunk);
    }),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as unknown as Parameters<typeof execute>[0];
}

function lastSpawnCwd(): string | undefined {
  const call = runChildProcessMock.mock.calls.at(-1);
  return (call?.[3] as { cwd?: string } | undefined)?.cwd;
}

describe("hermes-local launch directory", () => {
  beforeEach(async () => {
    logs = [];
    runChildProcessMock.mockClear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-cwd-"));
    servedCheckout = path.join(root, "served");
    workspaceCwd = path.join(root, "workspace");
    agentHome = path.join(root, "agent-home");
    await fs.mkdir(path.join(servedCheckout, "server"), { recursive: true });
    await fs.writeFile(path.join(servedCheckout, "pnpm-workspace.yaml"), "packages: []\n", "utf8");
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(agentHome, { recursive: true });
    // Stand in for the dev-watch leaf: the server process sets this marker on
    // itself and runs with its cwd inside the checkout it reloads on.
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "1");
    vi.spyOn(process, "cwd").mockReturnValue(path.join(servedCheckout, "server"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("launches in the workspace Paperclip resolved, not the server's own directory", async () => {
    await execute(
      makeCtx({ workspace: { cwd: workspaceCwd, source: "agent_home", agentHome } }),
    );

    expect(lastSpawnCwd()).toBe(workspaceCwd);
    expect(lastSpawnCwd()).not.toContain(servedCheckout);
  });

  it("ignores a configured cwd that points at the dev checkout this server reloads on", async () => {
    await execute(
      makeCtx({
        config: { cwd: servedCheckout },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(lastSpawnCwd()).toBe(workspaceCwd);
    expect(logs.join("")).toContain("dev checkout this server reloads on");
  });

  it("still honours a configured cwd outside the served checkout", async () => {
    const configured = path.join(root, "configured");
    await fs.mkdir(configured, { recursive: true });

    await execute(
      makeCtx({
        config: { cwd: configured },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(lastSpawnCwd()).toBe(configured);
  });

  it("falls back to the agent home instead of a relative path", async () => {
    await execute(makeCtx({ workspace: { source: "agent_home", agentHome } }));

    expect(lastSpawnCwd()).toBe(agentHome);
  });

  it("refuses to start when the served checkout is the only candidate left", async () => {
    await expect(
      execute(makeCtx({ config: { cwd: servedCheckout }, workspace: null })),
    ).rejects.toThrow(/Refusing to start the agent/);

    expect(runChildProcessMock).not.toHaveBeenCalled();
    expect(logs.join("")).toContain(path.join(servedCheckout, ".paperclip", "worktrees"));
  });

  it("uses the server's own directory when no file watcher is serving it", async () => {
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "");

    await execute(makeCtx({ config: { cwd: servedCheckout }, workspace: null }));

    expect(lastSpawnCwd()).toBe(servedCheckout);
  });
});
