import { describe, expect, it } from "vitest";
import {
  ISSUE_WRITE_RUN_CONTEXT_REASONS,
  describeIssueWriteDenial,
} from "@paperclipai/shared";
import {
  CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
  CROSS_ISSUE_INFLUENCE_LIMIT,
  crossIssueInfluenceLimitError,
  crossIssueInfluenceRunContextError,
  evaluateCrossIssueInfluenceLimit,
  observeCrossIssueInfluence,
} from "../services/cross-issue-influence-limit.ts";

function counterDb(
  initialCount = 0,
  runOverrides: Record<string, unknown> | null = {},
) {
  let observedCount = initialCount;
  const inserted: Array<Record<string, unknown>> = [];
  const tx = {
    select: (selection: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          if (Object.keys(selection).includes("count")) {
            return {
              then: (resolve: (rows: unknown[]) => unknown) => resolve([{ count: observedCount }]),
            };
          }
          return {
            for: () => ({
              then: (resolve: (rows: unknown[]) => unknown) => resolve(runOverrides === null ? [] : [{
                id: "11111111-1111-4111-8111-111111111111",
                companyId: "22222222-2222-4222-8222-222222222222",
                agentId: "33333333-3333-4333-8333-333333333333",
                responsibleUserId: "user-1",
                contextSnapshot: { issueId: "44444444-4444-4444-8444-444444444444" },
                ...runOverrides,
              }]),
            }),
          };
        },
      }),
    }),
    insert: () => ({
      values: async (value: Record<string, unknown>) => {
        inserted.push(value);
        if (value.action === "issue.cross_issue_influence_observed") observedCount += 1;
      },
    }),
  };
  return {
    db: {
      transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx),
    },
    inserted,
    get observedCount() {
      return observedCount;
    },
  };
}

describe("cross-issue influence limit rollout", () => {
  it("logs observations without enforcement during the one-week rollout", () => {
    const decision = evaluateCrossIssueInfluenceLimit({
      priorCount: CROSS_ISSUE_INFLUENCE_LIMIT,
      now: new Date(CROSS_ISSUE_INFLUENCE_ENFORCE_AT.getTime() - 1),
    });

    expect(decision).toMatchObject({
      allowed: true,
      mode: "log_only",
      count: CROSS_ISSUE_INFLUENCE_LIMIT + 1,
      cap: CROSS_ISSUE_INFLUENCE_LIMIT,
    });
  });

  it("allows the twentieth influence and fails closed on the twenty-first after the flip", () => {
    const now = CROSS_ISSUE_INFLUENCE_ENFORCE_AT;
    expect(evaluateCrossIssueInfluenceLimit({ priorCount: 19, now })).toMatchObject({
      allowed: true,
      mode: "enforce",
      count: 20,
      cap: 20,
    });

    const rejected = evaluateCrossIssueInfluenceLimit({ priorCount: 20, now });
    expect(rejected).toMatchObject({
      allowed: false,
      mode: "enforce",
      count: 21,
      cap: 20,
    });
    const capError = crossIssueInfluenceLimitError(rejected, {
      actorLabel: "Fable",
      issueIdentifier: "TASK-482",
    });
    expect(capError.details).toMatchObject({
      code: "cross_issue_influence_cap_exceeded",
      cap: 20,
      count: 21,
      mode: "enforce",
      enforceAt: CROSS_ISSUE_INFLUENCE_ENFORCE_AT.toISOString(),
    });
    // Plan §6: the 429 names the boundary, who can act, and the way forward.
    expect(capError.error).toContain("20");
    expect(capError.error).toContain("Who can act:");
    expect(capError.error).toContain("Try this:");
    expect(capError.error).toContain("next heartbeat");
    expect(capError.details.boundary).toContain("20");
    expect(capError.details.whoCanAct).toContain("Fable");
  });

  it("uses one durable counter for cross-issue comments, PATCH updates, and interaction resolutions", async () => {
    const fake = counterDb();
    const base = {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      now: new Date(CROSS_ISSUE_INFLUENCE_ENFORCE_AT.getTime() - 1),
    } as const;

    await expect(observeCrossIssueInfluence(fake.db as never, { ...base, kind: "comment" }))
      .resolves.toMatchObject({ count: 1, allowed: true });
    await expect(observeCrossIssueInfluence(fake.db as never, { ...base, kind: "update" }))
      .resolves.toMatchObject({ count: 2, allowed: true });
    await expect(observeCrossIssueInfluence(fake.db as never, { ...base, kind: "interaction_resolution" }))
      .resolves.toMatchObject({ count: 3, allowed: true });

    expect(fake.observedCount).toBe(3);
    expect(fake.inserted.map((row) => (row.details as { kind: string }).kind))
      .toEqual(["comment", "update", "interaction_resolution"]);
  });

  it("counts an interaction resolution against a budget already spent on comments", async () => {
    const fake = counterDb(CROSS_ISSUE_INFLUENCE_LIMIT);

    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "interaction_resolution",
      now: CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
    })).resolves.toMatchObject({
      allowed: false,
      mode: "enforce",
      count: CROSS_ISSUE_INFLUENCE_LIMIT + 1,
    });
    expect(fake.inserted).toEqual([
      expect.objectContaining({ action: "issue.cross_issue_influence_cap_rejected" }),
    ]);
  });

  it("does not count same-issue writes", async () => {
    const fake = counterDb(0, {
      contextSnapshot: { issueId: "55555555-5555-4555-8555-555555555555" },
    });
    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "comment",
    })).resolves.toBeNull();
    expect(fake.inserted).toEqual([]);
  });

  it.each([
    ["missing", null],
    ["wrong-agent", { agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
    ["wrong-company", { companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
  ] as const)("fails closed for a %s locked run", async (_label, runOverrides) => {
    const fake = counterDb(0, runOverrides);

    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "comment",
    })).rejects.toMatchObject({
      status: 403,
      details: {
        code: "cross_issue_influence_run_context_required",
        runContextReason: "run_not_found_for_agent",
      },
    });
    expect(fake.inserted).toEqual([]);
  });

  it("fails closed before querying for a malformed run id", async () => {
    const fake = counterDb();

    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "attacker-controlled-run-id",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "comment",
    })).rejects.toMatchObject({
      status: 403,
      details: {
        code: "cross_issue_influence_run_context_required",
        runContextReason: "run_id_missing_or_malformed",
      },
    });
    expect(fake.inserted).toEqual([]);
  });

  it("counts writes from an unscoped run instead of rejecting them", async () => {
    // A timer heartbeat with no checked-out issue has no source issue: every
    // write it makes is cross-issue by definition. The persisted run row is
    // still the attribution anchor, so the write spends the cap rather than
    // failing as run-less.
    const fake = counterDb(0, { contextSnapshot: {} });

    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "update",
    })).resolves.toMatchObject({ count: 1, allowed: true });
    expect(fake.inserted).toEqual([
      expect.objectContaining({
        action: "issue.cross_issue_influence_observed",
        details: expect.objectContaining({ sourceIssueId: null }),
      }),
    ]);
  });

  it("still caps an unscoped run once its budget is spent", async () => {
    const fake = counterDb(CROSS_ISSUE_INFLUENCE_LIMIT, { contextSnapshot: {} });

    await expect(observeCrossIssueInfluence(fake.db as never, {
      companyId: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "33333333-3333-4333-8333-333333333333",
      targetIssueId: "55555555-5555-4555-8555-555555555555",
      kind: "comment",
      now: CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
    })).resolves.toMatchObject({
      allowed: false,
      count: CROSS_ISSUE_INFLUENCE_LIMIT + 1,
    });
    expect(fake.inserted).toEqual([
      expect.objectContaining({ action: "issue.cross_issue_influence_cap_rejected" }),
    ]);
  });

  // Upstream (2026-10) stopped refusing unscoped runs here: they are observed and capped instead
  // ("still caps an unscoped run once its budget is spent"), so there is no refusal left to carry a remedy.
  it.skip("hands each run-context refusal the remedy that reason can actually use", async () => {
    // A wrong-agent run and a run with no source issue both arrive with a
    // well-formed header already read. Telling either of them to send the header
    // is the retry loop HER-7 documented, so the published remedy must differ.
    const refusalFor = async (fake: ReturnType<typeof counterDb>) => {
      const error = await observeCrossIssueInfluence(fake.db as never, {
        companyId: "22222222-2222-4222-8222-222222222222",
        runId: "11111111-1111-4111-8111-111111111111",
        agentId: "33333333-3333-4333-8333-333333333333",
        targetIssueId: "55555555-5555-4555-8555-555555555555",
        kind: "comment",
      }).catch((err: unknown) => err);
      // Upstream (#12621) made this path count instead of reject, so the result
      // is typed as a decision; this skipped test still reads it as the old refusal.
      return error as unknown as { status: number; details: Record<string, unknown> };
    };

    const foreign = await refusalFor(counterDb(0, { agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
    expect(foreign.details.runContextReason).toBe("run_not_found_for_agent");
    expect(foreign.details.sanctionedPath as string).not.toMatch(
      /^Send the `X-Paperclip-Run-Id` header/,
    );

    const unbound = await refusalFor(counterDb(0, { contextSnapshot: {} }));
    expect(unbound.details.runContextReason).toBe("run_has_no_source_issue");
    expect(unbound.details.sanctionedPath as string).toContain("issue-bound run");
  });

  // The tests above drive the service with a fake db, which proves the guard
  // *reaches* the reason. This one pins the bytes the route hands the error
  // handler, because "the function is green" and "the server serves it" are
  // different claims: HER-10 recorded a committed fix that was green in CI and
  // still absent from the running control plane, and the only way to tell those
  // apart is an assertion on the body itself.
  describe("served run-context refusal body", () => {
    const servedBodyFor = (reason: (typeof ISSUE_WRITE_RUN_CONTEXT_REASONS)[number]) => {
      const error = crossIssueInfluenceRunContextError(reason);
      return { status: error.status, details: error.details as Record<string, unknown> };
    };

    it("is a 403 that names the cause and hands out three different remedies", () => {
      const served = ISSUE_WRITE_RUN_CONTEXT_REASONS.map((reason) => ({
        reason,
        ...servedBodyFor(reason),
      }));

      expect(served.map((entry) => entry.status)).toEqual([403, 403, 403]);
      for (const entry of served) {
        expect(entry.details.code).toBe("cross_issue_influence_run_context_required");
        expect(entry.details.runContextReason).toBe(entry.reason);
      }

      const paths = served.map((entry) => entry.details.sanctionedPath as string);
      expect(new Set(paths).size).toBe(ISSUE_WRITE_RUN_CONTEXT_REASONS.length);
    });

    it("tells the one cause the header can fix to send it, and tells the other two not to", () => {
      // Only `run_id_missing_or_malformed` arrives before the server read a
      // usable run id. The other two are reached *with* a well-formed header
      // already in hand, so "send the header and retry" is the retry loop this
      // copy exists to end.
      const missing = servedBodyFor("run_id_missing_or_malformed");
      expect(missing.details.sanctionedPath as string).toMatch(
        /^Send the `X-Paperclip-Run-Id` header/,
      );
      expect(missing.details.sanctionedPath as string).not.toContain("If you already did");

      for (const reason of ["run_not_found_for_agent", "run_has_no_source_issue"] as const) {
        const path = servedBodyFor(reason).details.sanctionedPath as string;
        expect(path).not.toMatch(/^Send the `X-Paperclip-Run-Id` header/);
        expect(path).toMatch(/do not resend it/i);
      }

      // The exact sentence an unbound run reads instead of being told to retry.
      expect(servedBodyFor("run_has_no_source_issue").details.sanctionedPath as string).toContain(
        "The header was accepted, so do not resend it",
      );
    });

    it("stays the copy the shared denial contract publishes for that reason", () => {
      // If this ever fails, the route is hand-rolling copy instead of delegating
      // to the shared contract every other denial in the product uses.
      for (const reason of ISSUE_WRITE_RUN_CONTEXT_REASONS) {
        expect(servedBodyFor(reason).details.sanctionedPath).toBe(
          describeIssueWriteDenial("cross_issue_influence_run_context_required", {
            runContextReason: reason,
          }).sanctionedPath,
        );
      }
    });
  });
});
