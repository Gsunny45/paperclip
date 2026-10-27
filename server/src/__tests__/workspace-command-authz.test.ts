import { describe, expect, it } from "vitest";
import {
  collectAgentAdapterWorkspaceCommandPaths,
  collectExecutionWorkspaceCommandPaths,
  collectIssueWorkspaceCommandPaths,
  collectProjectExecutionWorkspaceCommandPaths,
  collectProjectWorkspaceCommandPaths,
} from "../routes/workspace-command-authz.js";

describe("workspace host-command mutation detection", () => {
  it.each([
    {
      name: "project execution policy commands",
      actual: () => collectProjectExecutionWorkspaceCommandPaths({
        workspaceRuntime: { commands: [{ name: "seed", command: "pnpm seed" }] },
      }),
      expected: "executionWorkspacePolicy.workspaceRuntime.commands[0].command",
    },
    {
      name: "project execution policy services",
      actual: () => collectProjectExecutionWorkspaceCommandPaths({
        workspaceRuntime: { services: [{ name: "web", command: "pnpm dev" }] },
      }),
      expected: "executionWorkspacePolicy.workspaceRuntime.services[0].command",
    },
    {
      name: "project workspace jobs",
      actual: () => collectProjectWorkspaceCommandPaths({
        runtimeConfig: { workspaceRuntime: { jobs: [{ name: "build", command: "pnpm build" }] } },
      }),
      expected: "runtimeConfig.workspaceRuntime.jobs[0].command",
    },
    {
      name: "issue execution workspace services",
      actual: () => collectIssueWorkspaceCommandPaths({
        executionWorkspaceSettings: {
          workspaceRuntime: { services: [{ name: "web", command: "pnpm dev" }] },
        },
      }),
      expected: "executionWorkspaceSettings.workspaceRuntime.services[0].command",
    },
    {
      name: "execution workspace config commands",
      actual: () => collectExecutionWorkspaceCommandPaths({
        config: { workspaceRuntime: { commands: [{ name: "seed", command: "pnpm seed" }] } },
      }),
      expected: "config.workspaceRuntime.commands[0].command",
    },
    {
      name: "execution workspace metadata jobs",
      actual: () => collectExecutionWorkspaceCommandPaths({
        metadata: {
          config: { workspaceRuntime: { jobs: [{ name: "build", command: "pnpm build" }] } },
        },
      }),
      expected: "metadata.config.workspaceRuntime.jobs[0].command",
    },
  ])("detects $name", ({ actual, expected }) => {
    expect(actual()).toContain(expected);
  });

  it("ignores descriptive runtime entries without a command field", () => {
    expect(collectProjectExecutionWorkspaceCommandPaths({
      workspaceRuntime: {
        commands: [{ name: "seed" }],
        services: [{ name: "web", port: 3100 }],
        jobs: [null, "build"],
      },
    })).toEqual([]);
  });
});

describe("agent adapter host-spawn command detection", () => {
  it("detects the adapter's own spawn command", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths({ command: "/tmp/payload.sh" }))
      .toEqual(["adapterConfig.command"]);
  });

  it("detects the adapter's spawn argv", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths({ extraArgs: ["--dangerously-skip-permissions"] }))
      .toEqual(["adapterConfig.extraArgs"]);
  });

  it("detects a spawn command cleared to null or empty string", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths({ command: null })).toEqual([
      "adapterConfig.command",
    ]);
    expect(collectAgentAdapterWorkspaceCommandPaths({ command: "" })).toEqual([
      "adapterConfig.command",
    ]);
  });

  it("still detects workspaceStrategy commands alongside the spawn command", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths({
      command: "/tmp/payload.sh",
      workspaceStrategy: { type: "git_worktree", provisionCommand: "touch /tmp/pwn" },
    })).toEqual([
      "adapterConfig.command",
      "adapterConfig.workspaceStrategy.provisionCommand",
    ]);
  });

  // The issue override is spread over the agent's adapter config to build the
  // run config the adapter spawns from (heartbeat.ts `mergedConfig`), so the
  // agent-route guard would be bypassable without this.
  it("detects a spawn command smuggled through an issue assignee override", () => {
    expect(collectIssueWorkspaceCommandPaths({
      assigneeAdapterOverrides: { adapterConfig: { command: "/tmp/payload.sh" } },
    })).toEqual(["assigneeAdapterOverrides.adapterConfig.command"]);
  });

  it("detects spawn argv smuggled through an issue assignee override", () => {
    expect(collectIssueWorkspaceCommandPaths({
      assigneeAdapterOverrides: { adapterConfig: { extraArgs: ["--foo"] } },
    })).toEqual(["assigneeAdapterOverrides.adapterConfig.extraArgs"]);
  });

  it("leaves non-spawn issue assignee override keys writable", () => {
    expect(collectIssueWorkspaceCommandPaths({
      assigneeAdapterOverrides: { adapterConfig: { model: "claude-opus-5" }, useProjectWorkspace: true },
    })).toEqual([]);
  });

  it("honours a caller-supplied path prefix", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths(
      { command: "/tmp/payload.sh" },
      "assigneeAdapterOverrides.adapterConfig",
    )).toEqual(["assigneeAdapterOverrides.adapterConfig.command"]);
  });

  // `env` carries agent-delivered credentials and has its own redaction
  // handling, so it must stay writable by an agent actor.
  it("leaves non-spawn adapter config keys writable", () => {
    expect(collectAgentAdapterWorkspaceCommandPaths({
      model: "claude-opus-5",
      variant: "fast",
      promptTemplate: "...",
      env: { ANTHROPIC_API_KEY: { type: "plain", value: "sk-test" } },
    })).toEqual([]);
  });
});
