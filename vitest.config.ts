import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/shared",
      "packages/skills-catalog",
      "packages/db",
      "packages/adapter-utils",
      "packages/adapters/claude-local",
      "packages/adapters/codex-local",
      "packages/adapters/cursor-cloud",
      "packages/adapters/cursor-local",
      "packages/adapters/gemini-local",
      "packages/adapters/grok-local",
      // hermes only ran under the root suite from HER-99 onward: before that it was
      // missing here, so its launch-cwd tests passed only when vitest was invoked
      // from inside the package and a root run skipped them while still exiting 0.
      "packages/adapters/hermes",
      // hermes-gateway stays out on purpose: it ships no *.test.* files, so adding
      // it would only make a root run report an empty project. A green root run
      // does not cover that package.
      "packages/adapters/kimi-local",
      "packages/adapters/openclaw-gateway",
      "packages/adapters/opencode-local",
      "packages/adapters/pi-local",
      "packages/plugins/sdk",
      "packages/plugins/create-paperclip-plugin",
      "packages/plugins/sandbox-providers/daytona",
      "server",
      "ui",
      "cli",
    ],
  },
});
