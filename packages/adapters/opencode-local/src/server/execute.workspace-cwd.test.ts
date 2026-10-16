/**
 * The OpenCode adapter read the workspace Paperclip resolved for the run but
 * threw it away whenever the resolver fell back to the agent home and the agent
 * had a configured cwd. When that configured cwd was the dev checkout the
 * server runs from, every fallback run launched in the served tree, and the
 * first file save there restarted the server under every in-flight run.
 *
 * These tests pin the new precedence: the configured cwd still outranks the
 * agent-home fallback, but never when it points at the checkout this process
 * reloads on.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, runAdapterExecutionTargetProcess: vi.fn() };
});

import { execute } from "./execute.js";
import { runAdapterExecutionTargetProcess } from "@paperclipai/adapter-utils/execution-target";

const runProcessMock = vi.mocked(runAdapterExecutionTargetProcess);

let root: string;
let servedCheckout: string;
let workspaceCwd: string;
let agentHome: string;
let commandPath: string;
let logs: string[];

function spawnResult() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({ type: "text", sessionID: "session-1", part: { text: "done" } }),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
  } as never;
}

function makeCtx(input: {
  config?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
}) {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "OpenCode Free",
      adapterType: "opencode_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: commandPath,
      model: "openai/gpt-5",
      env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
      ...(input.config ?? {}),
    },
    context: input.workspace ? { paperclipWorkspace: input.workspace } : {},
    onLog: async (_stream: string, chunk: string) => {
      logs.push(chunk);
    },
  } as never;
}

function spawnCwds(): string[] {
  return runProcessMock.mock.calls.map((call) => String((call[4] as { cwd?: string })?.cwd ?? ""));
}

describe("opencode-local launch directory", () => {
  beforeEach(async () => {
    logs = [];
    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(spawnResult());
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-cwd-"));
    servedCheckout = path.join(root, "served");
    workspaceCwd = path.join(root, "workspace");
    agentHome = path.join(root, "agent-home");
    commandPath = path.join(root, "opencode");
    await fs.mkdir(path.join(servedCheckout, "server"), { recursive: true });
    await fs.writeFile(path.join(servedCheckout, "pnpm-workspace.yaml"), "packages: []\n", "utf8");
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(agentHome, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(root, "config-home"));
    // Stand in for the dev-watch leaf process serving `servedCheckout`.
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "1");
    vi.spyOn(process, "cwd").mockReturnValue(path.join(servedCheckout, "server"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("ignores a configured cwd inside the served checkout on an agent-home fallback", async () => {
    const result = await execute(
      makeCtx({
        config: { cwd: servedCheckout },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(spawnCwds().length).toBeGreaterThan(0);
    expect(new Set(spawnCwds())).toEqual(new Set([workspaceCwd]));
    expect(logs.join("")).toContain("dev checkout this server reloads on");
  });

  it("keeps the configured cwd ahead of the agent-home fallback when it is safe", async () => {
    const configured = path.join(root, "configured");
    await fs.mkdir(configured, { recursive: true });

    await execute(
      makeCtx({
        config: { cwd: configured },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(new Set(spawnCwds())).toEqual(new Set([configured]));
  });

  it("keeps a project workspace ahead of a configured cwd", async () => {
    const configured = path.join(root, "configured");
    await fs.mkdir(configured, { recursive: true });

    await execute(
      makeCtx({
        config: { cwd: configured },
        workspace: { cwd: workspaceCwd, source: "project_primary" },
      }),
    );

    expect(new Set(spawnCwds())).toEqual(new Set([workspaceCwd]));
  });

  it("refuses to start when the served checkout is the only candidate left", async () => {
    await expect(execute(makeCtx({ config: { cwd: servedCheckout } }))).rejects.toThrow(
      /Refusing to start the agent/,
    );

    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("leaves the checkout usable when no file watcher is serving it", async () => {
    vi.stubEnv("PAPERCLIP_DEV_WATCH_LEAF", "");

    await execute(
      makeCtx({
        config: { cwd: servedCheckout },
        workspace: { cwd: workspaceCwd, source: "agent_home", agentHome },
      }),
    );

    expect(new Set(spawnCwds())).toEqual(new Set([servedCheckout]));
  });
});
