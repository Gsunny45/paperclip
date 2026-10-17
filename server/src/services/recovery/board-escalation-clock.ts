/**
 * Clock for board-owned recovery escalations.
 *
 * `escalateStrandedAssignedIssue` hands a stranded issue to the board and stops
 * there: one `issueRecoveryActions` row, `ownerType: "board"`, wake policy
 * `board_escalation`, and no monitor. Nothing re-read that row afterwards, so
 * "tell the board once" behaved like "tell the board and then go silent" - a
 * paused assignee produced a `blocked` issue with a live-looking escalation
 * that nobody was ever reminded of again.
 *
 * This module is the missing clock. It keeps the decision pure (no database, no
 * clock of its own) so the sweep can honour it on every pass and a unit test can
 * drive arbitrary time without touching Postgres.
 *
 * The budget is deliberately finite: an escalation that re-notifies forever is
 * its own kind of noise. Reminders stop at `maxNotices`, the row stays
 * `active`/`blocked`, and the board still owns the decision.
 */

export const BOARD_ESCALATION_RESURFACE_POLICY = "board_resurface_v1";

/**
 * How often an unanswered board escalation is repeated.
 *
 * Twelve hours is deliberately slower than the recovery sweep: the reminder is
 * for a human reading the issue thread, not for a machine retry. With six
 * notices this covers ~2.5 days, which is longer than the 46h stall that
 * exposed the defect while still being a hard stop.
 */
export const BOARD_ESCALATION_REMINDER_INTERVAL_MS = 12 * 60 * 60 * 1000;

/** Total notices (the original escalation plus reminders) before going quiet. */
export const BOARD_ESCALATION_MAX_NOTICES = 6;

export type BoardEscalationMonitorPolicy = {
  type: "board_resurface";
  policy: string;
  intervalMs: number;
  maxNotices: number;
  noticesSent: number;
  nextCheckAt: string | null;
};

export type BoardEscalationResurfaceDecision =
  | { due: true; noticeNumber: number; monitor: BoardEscalationMonitorPolicy }
  | {
      due: false;
      reason: "waiting" | "exhausted";
      monitor: BoardEscalationMonitorPolicy;
    };

function positiveInteger(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function readIsoDate(value: unknown) {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function readBoardEscalationMonitorPolicy(
  raw: unknown,
): BoardEscalationMonitorPolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.type !== "board_resurface") return null;
  const nextCheckAt = readIsoDate(record.nextCheckAt);
  return {
    type: "board_resurface",
    policy:
      typeof record.policy === "string" && record.policy.trim().length > 0
        ? record.policy
        : BOARD_ESCALATION_RESURFACE_POLICY,
    intervalMs: positiveInteger(
      record.intervalMs,
      BOARD_ESCALATION_REMINDER_INTERVAL_MS,
    ),
    maxNotices: positiveInteger(record.maxNotices, BOARD_ESCALATION_MAX_NOTICES),
    noticesSent: positiveInteger(record.noticesSent, 1),
    nextCheckAt: nextCheckAt ? nextCheckAt.toISOString() : null,
  };
}

/**
 * Monitor written when the escalation row is created. `noticesSent` starts at 1
 * because the row and its first operator notice are written together.
 */
export function buildBoardEscalationMonitorPolicy(input: {
  now: Date;
  noticesSent?: number;
  intervalMs?: number;
  maxNotices?: number;
}): BoardEscalationMonitorPolicy {
  const intervalMs = positiveInteger(
    input.intervalMs,
    BOARD_ESCALATION_REMINDER_INTERVAL_MS,
  );
  const maxNotices = positiveInteger(
    input.maxNotices,
    BOARD_ESCALATION_MAX_NOTICES,
  );
  const noticesSent = Math.min(
    Math.max(1, positiveInteger(input.noticesSent, 1)),
    maxNotices,
  );
  return {
    type: "board_resurface",
    policy: BOARD_ESCALATION_RESURFACE_POLICY,
    intervalMs,
    maxNotices,
    noticesSent,
    nextCheckAt:
      noticesSent >= maxNotices
        ? null
        : new Date(input.now.getTime() + intervalMs).toISOString(),
  };
}

/**
 * Decide whether this sweep pass should re-notify the board.
 *
 * A row with no monitor is not skipped: those are the rows the defect left
 * behind (and any row written by a path that has not been taught the monitor
 * yet). They are bootstrapped from their last attempt, so a legacy row older
 * than one interval is re-surfaced on the very next pass instead of staying
 * silent forever.
 */
export function decideBoardEscalationResurface(input: {
  monitorPolicy: unknown;
  now: Date;
  lastNotifiedAt?: Date | null;
  intervalMs?: number;
  maxNotices?: number;
}): BoardEscalationResurfaceDecision {
  const intervalMs = positiveInteger(
    input.intervalMs,
    BOARD_ESCALATION_REMINDER_INTERVAL_MS,
  );
  const maxNotices = positiveInteger(
    input.maxNotices,
    BOARD_ESCALATION_MAX_NOTICES,
  );
  const existing = readBoardEscalationMonitorPolicy(input.monitorPolicy);
  const noticesSent = existing
    ? Math.min(Math.max(1, existing.noticesSent), maxNotices)
    : 1;
  const baselineMs = input.lastNotifiedAt?.getTime() ?? Number.NaN;
  const scheduledMs = existing?.nextCheckAt
    ? Date.parse(existing.nextCheckAt)
    : Number.isFinite(baselineMs)
      ? baselineMs + intervalMs
      : input.now.getTime();
  const dueMs = Number.isFinite(scheduledMs) ? scheduledMs : input.now.getTime();

  if (noticesSent >= maxNotices) {
    return {
      due: false,
      reason: "exhausted",
      monitor: {
        type: "board_resurface",
        policy: BOARD_ESCALATION_RESURFACE_POLICY,
        intervalMs,
        maxNotices,
        noticesSent,
        nextCheckAt: null,
      },
    };
  }

  if (input.now.getTime() < dueMs) {
    return {
      due: false,
      reason: "waiting",
      monitor: {
        type: "board_resurface",
        policy: BOARD_ESCALATION_RESURFACE_POLICY,
        intervalMs,
        maxNotices,
        noticesSent,
        nextCheckAt: new Date(dueMs).toISOString(),
      },
    };
  }

  const noticeNumber = noticesSent + 1;
  return {
    due: true,
    noticeNumber,
    monitor: {
      type: "board_resurface",
      policy: BOARD_ESCALATION_RESURFACE_POLICY,
      intervalMs,
      maxNotices,
      noticesSent: noticeNumber,
      nextCheckAt:
        noticeNumber >= maxNotices
          ? null
          : new Date(input.now.getTime() + intervalMs).toISOString(),
    },
  };
}
