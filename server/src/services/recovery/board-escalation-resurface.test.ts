import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import {
  BOARD_ESCALATION_MAX_NOTICES,
  BOARD_ESCALATION_REMINDER_INTERVAL_MS,
} from "./board-escalation-clock.js";
import { recoveryService } from "./service.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres board escalation resurface tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const REMINDER_BODY_MARKER = "Paperclip is still waiting on a board decision";

describeEmbeddedPostgres("board-owned escalation resurfacing", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(
      "paperclip-board-escalation-resurface-",
    );
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedStrandedIssue() {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `BR${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Board Escalation Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Paused Coder",
        role: "engineer",
        status: "paused",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Implement backend recovery",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    const [sourceIssue] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, sourceIssueId));
    return { companyId, coderId, sourceIssueId, sourceIssue: sourceIssue! };
  }

  /**
   * Models the three real rows this defect stranded: a board escalation written
   * before the clock existed, so `monitorPolicy` is null and nothing will ever
   * read it again.
   */
  async function seedMonitorlessBoardEscalation(input: {
    companyId: string;
    sourceIssueId: string;
    coderId: string;
    lastAttemptAt: Date;
    wakePolicy?: Record<string, unknown> | null;
  }) {
    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId: input.companyId,
        sourceIssueId: input.sourceIssueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        previousOwnerAgentId: input.coderId,
        returnOwnerAgentId: input.coderId,
        cause: "stranded_assigned_issue",
        fingerprint: `recovery:${randomUUID()}`,
        evidence: { routingPolicy: "board_escalation_no_takeover_v1" },
        nextAction:
          "Board operator: inspect the evidence, repair the runtime if appropriate, then explicitly retry the original owner, reassign, or intentionally resolve the task.",
        wakePolicy:
          input.wakePolicy === undefined
            ? {
                type: "board_escalation",
                reason: "stranded_assigned_issue",
                preservesSourceAssignee: true,
              }
            : input.wakePolicy,
        monitorPolicy: null,
        attemptCount: 1,
        maxAttempts: null,
        timeoutAt: null,
        lastAttemptAt: input.lastAttemptAt,
      })
      .returning();
    return action!;
  }

  async function reminderComments(issueId: string) {
    const rows = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    return rows.filter(
      (row) =>
        row.authorType === "system" &&
        (row.body ?? "").includes(REMINDER_BODY_MARKER),
    );
  }

  async function readAction(actionId: string) {
    return db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId))
      .then((rows) => rows[0]!);
  }

  it("re-surfaces a board-owned escalation that has no monitor", async () => {
    const { companyId, coderId, sourceIssue, sourceIssueId } =
      await seedStrandedIssue();
    const strandedAt = new Date("2026-05-09T19:30:00.000Z");
    const action = await seedMonitorlessBoardEscalation({
      companyId,
      sourceIssueId,
      coderId,
      lastAttemptAt: strandedAt,
    });
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });

    // Three days later - the span the real rows sat untouched for.
    const now = new Date(strandedAt.getTime() + 72 * 60 * 60 * 1000);
    vi.setSystemTime(now);
    const result = await recovery.reconcileActiveRecoveryActions();

    const reminders = await reminderComments(sourceIssueId);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.body).toContain("Reminder: 2 of");
    expect(reminders[0]!.body).toContain(action.id);
    expect(result.escalated).toBe(1);
    expect(result.issueIds).toContain(sourceIssueId);

    const updated = await readAction(action.id);
    expect(updated.monitorPolicy).toMatchObject({
      type: "board_resurface",
      noticesSent: 2,
      maxNotices: BOARD_ESCALATION_MAX_NOTICES,
    });
    expect(updated.monitorPolicy?.nextCheckAt).toBe(
      new Date(now.getTime() + BOARD_ESCALATION_REMINDER_INTERVAL_MS).toISOString(),
    );
    expect(updated.lastAttemptAt?.toISOString()).toBe(now.toISOString());

    // The board keeps the decision: nothing about the issue changed.
    const [issueAfter] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, sourceIssue.id));
    expect(issueAfter).toMatchObject({
      status: "blocked",
      assigneeAgentId: coderId,
    });

    const audit = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, action.id));
    expect(
      audit.some((row) => row.action === "issue.recovery_board_escalation_reminded"),
    ).toBe(true);
  });

  it("does not remind again before the next tick", async () => {
    const { companyId, coderId, sourceIssueId } = await seedStrandedIssue();
    const strandedAt = new Date("2026-05-09T19:30:00.000Z");
    await seedMonitorlessBoardEscalation({
      companyId,
      sourceIssueId,
      coderId,
      lastAttemptAt: strandedAt,
    });
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });

    vi.setSystemTime(new Date(strandedAt.getTime() + 72 * 60 * 60 * 1000));
    await recovery.reconcileActiveRecoveryActions();
    const second = await recovery.reconcileActiveRecoveryActions();

    expect(await reminderComments(sourceIssueId)).toHaveLength(1);
    expect(second.escalated).toBe(0);
    // Between ticks the row is monitored, so it lands on its own counter and
    // `skipped` stays 0 - see the fold in `reconcileStrandedAssignedIssues`.
    expect(second.boardEscalationWaiting).toBe(1);
    expect(second.skipped).toBe(0);
  });

  it("bounds the number of reminders and then stays quiet", async () => {
    const { companyId, coderId, sourceIssueId } = await seedStrandedIssue();
    const strandedAt = new Date("2026-05-09T19:30:00.000Z");
    const action = await seedMonitorlessBoardEscalation({
      companyId,
      sourceIssueId,
      coderId,
      lastAttemptAt: strandedAt,
    });
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });

    // Sweep far more often than one per interval, over far more than the
    // reminder window, and count what actually got posted.
    const sweepStart = strandedAt.getTime() + 72 * 60 * 60 * 1000;
    for (let step = 0; step < BOARD_ESCALATION_MAX_NOTICES * 2; step += 1) {
      vi.setSystemTime(
        new Date(sweepStart + step * BOARD_ESCALATION_REMINDER_INTERVAL_MS),
      );
      await recovery.reconcileActiveRecoveryActions();
    }

    const reminders = await reminderComments(sourceIssueId);
    // noticesSent starts at 1 for the escalation that created the row, so the
    // reminder budget is the remaining notices.
    expect(reminders).toHaveLength(BOARD_ESCALATION_MAX_NOTICES - 1);

    const updated = await readAction(action.id);
    expect(updated.monitorPolicy).toMatchObject({
      type: "board_resurface",
      noticesSent: BOARD_ESCALATION_MAX_NOTICES,
      nextCheckAt: null,
    });
    expect(updated.status).toBe("active");
  });

  it("leaves a board row with no wake promise silent", async () => {
    const { companyId, coderId, sourceIssueId } = await seedStrandedIssue();
    await seedMonitorlessBoardEscalation({
      companyId,
      sourceIssueId,
      coderId,
      lastAttemptAt: new Date("2026-05-09T19:30:00.000Z"),
      // Recovery budget exhausted: the row is deliberately kept inspectable
      // with every automatic wake removed.
      wakePolicy: null,
    });
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });

    vi.setSystemTime(new Date("2026-05-12T19:30:00.000Z"));
    await recovery.reconcileActiveRecoveryActions();

    expect(await reminderComments(sourceIssueId)).toHaveLength(0);
  });

  it("stamps a newly written board escalation with its reminder clock", async () => {
    const { coderId, sourceIssue } = await seedStrandedIssue();
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });
    const now = new Date("2026-05-09T19:30:00.000Z");
    vi.setSystemTime(now);

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
      } as never,
      comment: "Automatic continuation recovery failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action?.monitorPolicy).toMatchObject({
      type: "board_resurface",
      noticesSent: 1,
    });
    expect(action?.monitorPolicy?.nextCheckAt).toBe(
      new Date(now.getTime() + BOARD_ESCALATION_REMINDER_INTERVAL_MS).toISOString(),
    );

    // The clock actually fires on the later sweep pass.
    vi.setSystemTime(
      new Date(now.getTime() + BOARD_ESCALATION_REMINDER_INTERVAL_MS + 1),
    );
    await recovery.reconcileActiveRecoveryActions();
    const reminders = await reminderComments(sourceIssue.id);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.body).toContain("Reminder: 2 of");
  });
});
