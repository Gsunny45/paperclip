/**
 * HER-99: every local adapter launches through `resolveAgentLaunchCwd`.
 *
 * The resolver itself is unit-tested in `@paperclipai/adapter-utils`, so what is
 * left to prove per adapter is the *wiring*: the resolved directory is the one
 * handed to the spawn, a rejection is logged instead of silently ignored, and
 * nothing spawns at all when the only candidate is the checkout this server's
 * `tsx watch` reloads on (a save there SIGTERMs every in-flight run).
 *
 * The four-case matrix the resolver owns — workspace wins, configured wins when
 * safe, served checkout rejected, refusal when nothing is safe — is asserted
 * here against the real spawn options, not against the resolver's return value.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const mocks = vi.hoisted(() => ({
  runProcessMock: vi.fn(),
  ensureCommandMock: vi.fn(async () => {}),
  ensureRuntimeInstalledMock: vi.fn(async () => {}),
  resolveCommandForLogsMock: vi.fn(async () => "pi"),
  prepareRuntimeMock: vi.fn(
    async (input: { assets?: Array<{ key: string }> }) => ({
      workspaceRemoteDir: "/remote/workspace",
      assetDirs: Object.fromEntries((input.assets ?? []).map((asset) => [asset.key, `/remote/${asset.key}`])),
      restoreWorkspace: async () => {},
    }),
  ),
}));

// `pi` refuses to start without a discovered model, and discovery shells out to
// `pi --list-models`. Pin the catalogue so the launch-directory cases do not
// depend on a Pi install on the machine running the tests.
vi.mock("./models.js", () => ({
  ensurePiModelConfiguredAndAvailable: async () => [{ id: "openai/gpt-5.4-mini" }],
  discoverPiModelsCached: async () => [{ id: "openai/gpt-5.4-mini" }],
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>();
  return {
    ...actual,
    adapterExecutionTargetIsRemote: () => false,
    adapterExecutionTargetRemoteCwd: (_target: unknown, cwd: string) => cwd,
    overrideAdapterExecutionTargetRemoteCwd: (target: unknown, _cwd: string) => target,
    adapterExecutionTargetSessionIdentity: () => ({ kind: "local" }),
    adapterExecutionTargetSessionMatches: () => true,
    describeAdapterExecutionTarget: () => "local",
    ensureAdapterExecutionTargetCommandResolvable: (...args: unknown[]) =>
      (mocks.ensureCommandMock as (...args: unknown[]) => unknown)(...args),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: (...args: unknown[]) =>
      (mocks.ensureRuntimeInstalledMock as (...args: unknown[]) => unknown)(...args),
    prepareAdapterExecutionTargetRuntime: (...args: unknown[]) =>
      (mocks.prepareRuntimeMock as (...args: unknown[]) => unknown)(...args),
    readAdapterExecutionTarget: () => ({ kind: "local" }),
    resolveAdapterExecutionTargetCommandForLogs: (...args: unknown[]) =>
      (mocks.resolveCommandForLogsMock as (...args: unknown[]) => unknown)(...args),
    resolveAdapterExecutionTargetTimeoutSec: (_target: unknown, timeoutSec: number) => timeoutSec,
    runAdapterExecutionTargetProcess: (...args: unknown[]) =>
      (mocks.runProcessMock as (...args: unknown[]) => unknown)(...args),
  };
});

import { execute } from "./execute.js";

const roots: string[] = [];
let servedCheckout: string;
let workspaceCwd: string;
let agentHome: string;
let logs: string[];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-cwd-"));
  roots.push(root);
  return root;
}

function makeCtx(input: {
  config?: Record<string, unknown>;
  workspace?: Record<string, unknown> | null;
}): AdapterExecutionContext {
  return {
    runId: "run-cwd",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi Agent",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "pi", model: "openai/gpt-5.4-mini", timeoutSec: 60, graceSec: 5, ...(input.config ?? {}) },
    context: input.workspace === null ? {} : { paperclipWorkspace: input.workspace ?? null },
    authToken: "run-token",
    onLog: async (_stream: string, chunk: string) => {
      logs.push(chunk);
    },
  } as unknown as AdapterExecutionContext;
}

function spawnCwd(): string | undefined {
  const call = mocks.runProcessMock.mock.calls.at(-1);
  return (call?.[4] as { cwd?: string } | undefined)?.cwd;
}

describe("pi-local launch directory", () => {
  beforeEach(async () => {
    logs = [];
    mocks.runProcessMock.mockReset();
    mocks.runProcessMock.mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "sess-cwd" }),
      stderr: "",
    });
    const root = await makeRoot();
    servedCheckout = path.join(root, "served");
    workspaceCwd = path.join(root, "workspace");
    agentHome = path.join(root, "agent-home");
    await fs.mkdir(path.join(servedCheckout, "server"), { recursive: true });
    await fs.writeFile(path.join(servedCheckout, "pnpm-workspace.yaml"), "packages: []\n", "utf8");
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(agentHome, { recursive: true });
    // Stand in for the dev-watch leaf: marker set, cwd inside the watched tree.
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "1");
    vi.spyOn(process, "cwd").mockReturnValue(path.join(servedCheckout, "server"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("launches in the workspace Paperclip resolved, not the server's own directory", async () => {
    await execute(makeCtx({ workspace: { cwd: workspaceCwd, source: "agent_home", agentHome } }));

    expect(spawnCwd()).toBe(workspaceCwd);
    expect(spawnCwd()).not.toContain(servedCheckout);
  });

  it("still honours a configured cwd that is outside the served checkout", async () => {
    const configured = path.join(path.dirname(servedCheckout), "configured");
    await fs.mkdir(configured, { recursive: true });

    await execute(
      makeCtx({
        config: { cwd: configured },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(spawnCwd()).toBe(configured);
  });

  it("refuses a configured cwd inside the served checkout and logs why", async () => {
    await execute(
      makeCtx({
        config: { cwd: servedCheckout },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(spawnCwd()).toBe(workspaceCwd);
    expect(logs.join("")).toContain("dev checkout this server reloads on");
  });

  it("refuses to start when the served checkout is the only candidate left", async () => {
    await expect(execute(makeCtx({ config: { cwd: servedCheckout }, workspace: null }))).rejects.toThrow(
      /Refusing to start the agent/,
    );

    expect(mocks.runProcessMock).not.toHaveBeenCalled();
    expect(logs.join("")).toContain(path.join(servedCheckout, ".paperclip", "worktrees"));
  });

  it("uses the configured directory when no file watcher is serving it", async () => {
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "");

    await execute(makeCtx({ config: { cwd: servedCheckout }, workspace: null }));

    expect(spawnCwd()).toBe(servedCheckout);
  });
});
