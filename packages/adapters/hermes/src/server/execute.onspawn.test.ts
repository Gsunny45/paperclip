/**
 * Regression test for onSpawn forwarding in the hermes-local adapter.
 *
 * Ensures ctx.onSpawn is forwarded to runChildProcess() so the orphan
 * reaper can track live child processes by PID, preventing false-positive
 * reaps on runs whose updatedAt becomes stale.
 *
 * @see https://github.com/paperclipai/paperclip/issues/8723
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";

// Mock the adapter-utils server-utils module that execute.ts imports from.
// We intercept runChildProcess so we can inspect its opts without spawning
// a real child process.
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
    })),
  };
});

// Mock fs and path resolution to avoid real file reads in execute()
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute, detectIterationBudgetExhaustion, ITERATION_BUDGET_EXHAUSTED_ERROR_CODE } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

function makeCtx(overrides: Record<string, unknown> = {}) {
  const onSpawn = vi.fn(async () => undefined);
  return {
    ctx: {
      runId: "test-run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Hermes",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "/usr/bin/hermes",
        timeoutSec: 60,
        graceSec: 5,
        ...overrides,
      },
      context: {
        issueId: "issue-1",
        wakeReason: "manual",
        paperclipWake: null,
        // A real run always carries the workspace Paperclip resolved for it. Without
        // one the launch-cwd guard has to fall back to process.cwd(), and a test
        // process spawned by the dev-watch leaf rightly refuses a cwd inside the
        // checkout that watcher reloads on. Naming a workspace keeps this suite
        // deterministic no matter which process starts vitest.
        paperclipWorkspace: {
          cwd: path.join(os.tmpdir(), "paperclip-hermes-onspawn-workspace"),
          source: "project_primary",
        },
      },
      onLog: vi.fn(async () => undefined),
      onMeta: vi.fn(async () => undefined),
      onSpawn,
    } satisfies Record<string, unknown>,
    onSpawn,
  };
}

describe("hermes-local adapter onSpawn forwarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards ctx.onSpawn to runChildProcess", async () => {
    const { ctx, onSpawn } = makeCtx();

    // execute() will call runChildProcess internally.
    // We expect it to propagate ctx.onSpawn.
    // Because we mocked runChildProcess, the actual child doesn't spawn,
    // but we can verify it was called with onSpawn.
    try {
      await execute(ctx as any);
    } catch {
      // execute may fail due to missing hermes binary / env — that's OK,
      // we only care that runChildProcess was called with onSpawn.
    }

    const mocked = vi.mocked(serverUtils.runChildProcess);
    expect(mocked.mock.calls.length).toBeGreaterThan(0);
    const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
    const opts = lastCall[3] as Record<string, unknown>;
    expect(opts.onSpawn).toBe(onSpawn);
  });

  it("keeps wake data in the prompt and drops configured JSON env copies", async () => {
    const { ctx } = makeCtx({ env: { PAPERCLIP_WAKE_PAYLOAD_JSON: "stale configured wake" } });
    const wake = { reason: "issue_assigned", issue: { id: "issue-1", description: "Current task brief" } };
    await execute({ ...ctx, context: { ...ctx.context, paperclipWake: wake } } as any);
    const call = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)!;
    expect(call[3].env).not.toHaveProperty("PAPERCLIP_WAKE_PAYLOAD_JSON");
    expect(call[2]).toContainEqual(expect.stringContaining("Current task brief"));
  });

  it("launches in the assigned task workspace when no cwd was configured", async () => {
    const { ctx } = makeCtx();
    await execute({ ...ctx, context: { ...ctx.context, paperclipWorkspace: { cwd: "/private/qa/agent-workspace" } } } as any);
    expect(vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![3].cwd).toBe("/private/qa/agent-workspace");
  });

  it("preserves an explicitly configured cwd", async () => {
    const { ctx } = makeCtx({ cwd: "/private/qa/configured-workspace" });
    await execute({ ...ctx, context: { ...ctx.context, paperclipWorkspace: { cwd: "/private/qa/agent-workspace" } } } as any);
    expect(vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![3].cwd).toBe("/private/qa/configured-workspace");
  });

  it("runChildProcess opts type includes onSpawn", () => {
    // Type-level assertion: if onSpawn were removed from the type,
    // this file would fail to compile. The runtime test above catches
    // the behavioral case; this documents the contract.
    const opts: Parameters<typeof serverUtils.runChildProcess>[3] = {
      cwd: "/tmp",
      env: {},
      timeoutSec: 60,
      graceSec: 5,
      onLog: async () => undefined,
      onSpawn: async () => undefined,
    };
    expect(opts.onSpawn).toBeDefined();
  });

  it("preserves a specific stderr diagnostic for a nonzero exit", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "Error: provider unavailable\n",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBe("Error: provider unavailable");
  });

  it("reports the exit code when a nonzero exit has no diagnostic", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 130,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBe("Hermes exited with code 130");
  });

  it("leaves timeout diagnostics to the heartbeat timeout path", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 143,
      signal: "SIGTERM",
      timedOut: true,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBeUndefined();
  });

  it("does not label signal cancellation as a silent nonzero exit", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: null,
      signal: "SIGTERM",
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBeUndefined();
  });

  it("does not inherit PAPERCLIP_API_KEY without a harness token", async () => {
    const previousApiKey = process.env.PAPERCLIP_API_KEY;
    process.env.PAPERCLIP_API_KEY = "parent-process-key";

    try {
      const { ctx } = makeCtx();
      await execute(ctx as any);

      const mocked = vi.mocked(serverUtils.runChildProcess);
      const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
      const opts = lastCall[3] as { env: Record<string, string> };
      expect(opts.env.PAPERCLIP_API_KEY).toBeUndefined();
    } finally {
      if (previousApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = previousApiKey;
    }
  });

  // HER-105: a run that stops on the iteration cap used to reach Paperclip as
  // only "Hermes exited with code 1" and was flattened to `adapter_failed`.
  // These are the exact banners Hermes printed in the measured runs.
  describe("iteration-budget exhaustion", () => {
    const BUDGET_STDOUT = [
      "Some partial work from the run",
      "",
      "\u26a0\ufe0f  Reached maximum iterations (50). Requesting summary...",
      "    a summary of the work so far",
      "",
      "\u26a0 Iteration budget reached (50/50) \u2014 response may be incomplete",
      "",
      "[hermes] Exit code: 1, timed out: false",
      "",
    ].join("\r\n");

    it("names the turn cap instead of adapter_failed for a nonzero exit", async () => {
      vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: BUDGET_STDOUT,
        stderr: "",
        pid: null,
        startedAt: null,
      });

      const { ctx } = makeCtx();
      const result = await execute(ctx as any);

      expect(result.errorCode).toBe(ITERATION_BUDGET_EXHAUSTED_ERROR_CODE);
      expect(result.errorCode).not.toBe("adapter_failed");
      expect(result.errorMessage).toContain("iteration budget");
      expect(result.errorMessage).toContain("50/50");
      // The run record's stop reason has to name the same reason the server
      // aggregates, otherwise lane stats still read `adapter_failed`.
      expect(result.resultJson).toMatchObject({
        stopReason: ITERATION_BUDGET_EXHAUSTED_ERROR_CODE,
        iterationBudget: { used: 50, limit: 50 },
      });
      // The partial response is still worth keeping.
      expect(result.resultJson?.result).toContain("Some partial work");
    });

    it("beats a stderr diagnostic when the stop was the budget", async () => {
      vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: BUDGET_STDOUT,
        stderr: "Error: tool call failed\n",
        pid: null,
        startedAt: null,
      });

      const { ctx } = makeCtx();
      const result = await execute(ctx as any);

      expect(result.errorCode).toBe(ITERATION_BUDGET_EXHAUSTED_ERROR_CODE);
      expect(result.errorMessage).toContain("iteration budget");
    });

    it("leaves an unrelated nonzero exit to the adapter-failure path", async () => {
      vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "starting up\r\n",
        stderr: "",
        pid: null,
        startedAt: null,
      });

      const { ctx } = makeCtx();
      const result = await execute(ctx as any);

      expect(result.errorCode).toBeUndefined();
      expect(result.errorMessage).toBe("Hermes exited with code 1");
      expect(result.resultJson).not.toHaveProperty("stopReason");
    });

    it("does not relabel a timeout as budget exhaustion", async () => {
      vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
        exitCode: 143,
        signal: "SIGTERM",
        timedOut: true,
        stdout: BUDGET_STDOUT,
        stderr: "",
        pid: null,
        startedAt: null,
      });

      const { ctx } = makeCtx();
      const result = await execute(ctx as any);

      expect(result.errorCode).toBeUndefined();
      expect(result.errorMessage).toBeUndefined();
    });

    it("recognizes each banner Hermes prints, with or without a ratio", () => {
      expect(
        detectIterationBudgetExhaustion("\u26a0 Iteration budget reached (50/50) \u2014 response may be incomplete", ""),
      ).toEqual({ used: 50, limit: 50 });
      expect(
        detectIterationBudgetExhaustion("", "\u26a0\ufe0f Iteration budget exhausted (40/40) \u2014 asking model to summarise"),
      ).toEqual({ used: 40, limit: 40 });
      expect(
        detectIterationBudgetExhaustion("\u26a0\ufe0f  Reached maximum iterations (50). Requesting summary...", ""),
      ).toEqual({ used: null, limit: null });
      expect(detectIterationBudgetExhaustion("all good", "no errors")).toBeNull();
      // A tool result that merely mentions the words must not relabel the run.
      expect(
        detectIterationBudgetExhaustion("we discussed the iteration budget reached last week", ""),
      ).toBeNull();
    });
  });
});
