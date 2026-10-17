import { describe, expect, it } from "vitest";
import {
  BOARD_ESCALATION_MAX_NOTICES,
  BOARD_ESCALATION_REMINDER_INTERVAL_MS,
  buildBoardEscalationMonitorPolicy,
  decideBoardEscalationResurface,
  readBoardEscalationMonitorPolicy,
} from "./board-escalation-clock.js";

const HOUR = 60 * 60 * 1000;
const interval = BOARD_ESCALATION_REMINDER_INTERVAL_MS;

describe("board escalation clock", () => {
  it("stamps a created escalation with its first reminder time", () => {
    const now = new Date("2026-05-09T19:30:00.000Z");
    const monitor = buildBoardEscalationMonitorPolicy({ now });
    expect(monitor).toMatchObject({
      type: "board_resurface",
      noticesSent: 1,
      maxNotices: BOARD_ESCALATION_MAX_NOTICES,
      intervalMs: interval,
    });
    expect(monitor.nextCheckAt).toBe(new Date(now.getTime() + interval).toISOString());
    expect(readBoardEscalationMonitorPolicy(monitor)).toEqual(monitor);
  });

  it("waits, then becomes due exactly at the scheduled tick", () => {
    const now = new Date("2026-05-09T19:30:00.000Z");
    const monitor = buildBoardEscalationMonitorPolicy({ now });

    const early = decideBoardEscalationResurface({
      monitorPolicy: monitor,
      now: new Date(now.getTime() + interval - 1),
    });
    expect(early).toMatchObject({ due: false, reason: "waiting" });

    const due = decideBoardEscalationResurface({
      monitorPolicy: monitor,
      now: new Date(now.getTime() + interval),
    });
    expect(due).toMatchObject({ due: true, noticeNumber: 2 });
    if (due.due) {
      expect(due.monitor.noticesSent).toBe(2);
      expect(due.monitor.nextCheckAt).toBe(
        new Date(now.getTime() + 2 * interval).toISOString(),
      );
    }
  });

  it("bootstraps a board row that has no monitor instead of skipping it", () => {
    const now = new Date("2026-05-12T19:30:00.000Z");
    const decision = decideBoardEscalationResurface({
      monitorPolicy: null,
      now,
      lastNotifiedAt: new Date("2026-05-09T19:30:00.000Z"),
    });
    expect(decision.due).toBe(true);
    if (decision.due) {
      expect(decision.noticeNumber).toBe(2);
    }
  });

  it("does not treat a freshly escalated legacy row as due", () => {
    const now = new Date("2026-05-09T19:45:00.000Z");
    const decision = decideBoardEscalationResurface({
      monitorPolicy: null,
      now,
      lastNotifiedAt: new Date("2026-05-09T19:30:00.000Z"),
    });
    expect(decision).toMatchObject({ due: false, reason: "waiting" });
    if (!decision.due) {
      expect(decision.monitor.nextCheckAt).toBe(
        new Date("2026-05-10T07:30:00.000Z").toISOString(),
      );
    }
  });

  it("stops at the reminder budget and stays stopped", () => {
    const start = new Date("2026-05-09T19:30:00.000Z");
    const monitor = {
      ...buildBoardEscalationMonitorPolicy({ now: start }),
      noticesSent: BOARD_ESCALATION_MAX_NOTICES,
      nextCheckAt: null,
    };
    const decision = decideBoardEscalationResurface({
      monitorPolicy: monitor,
      now: new Date(start.getTime() + 30 * 24 * HOUR),
    });
    expect(decision).toMatchObject({ due: false, reason: "exhausted" });
  });

  it("never exceeds the budget when time jumps far past several intervals", () => {
    const start = new Date("2026-05-09T19:30:00.000Z");
    const decision = decideBoardEscalationResurface({
      monitorPolicy: buildBoardEscalationMonitorPolicy({ now: start }),
      now: new Date(start.getTime() + 10 * 24 * HOUR),
    });
    expect(decision.due).toBe(true);
    if (decision.due) {
      // One reminder per sweep, not one per missed interval.
      expect(decision.noticeNumber).toBe(2);
      expect(decision.monitor.maxNotices).toBe(BOARD_ESCALATION_MAX_NOTICES);
    }
  });
});
