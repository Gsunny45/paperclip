import { describe, expect, it } from "vitest";
import {
  isNoisyIssueCommentActor,
  shouldWakeAssigneeForIssueComment,
} from "./issue-comment-wakeup.js";

const nonNoise = { mentionsAssignee: false, actorIsNoise: false };

describe("isNoisyIssueCommentActor", () => {
  it("treats system notices as noise", () => {
    expect(
      isNoisyIssueCommentActor({
        actorType: "agent",
        authorType: "system",
        presentationKind: null,
        commentCreatedByRunId: "run-1",
      }),
    ).toBe(true);
    expect(
      isNoisyIssueCommentActor({
        actorType: "agent",
        authorType: "agent",
        presentationKind: "system_notice",
        commentCreatedByRunId: "run-1",
      }),
    ).toBe(true);
  });

  it("treats board-user comments stamped with a source run as automation noise", () => {
    expect(
      isNoisyIssueCommentActor({
        actorType: "user",
        authorType: "user",
        presentationKind: null,
        commentCreatedByRunId: "run-1",
      }),
    ).toBe(true);
    expect(
      isNoisyIssueCommentActor({
        actorType: "user",
        authorType: "user",
        presentationKind: null,
        commentCreatedByRunId: null,
      }),
    ).toBe(false);
  });

  it("keeps worker agent comments wake-worthy", () => {
    expect(
      isNoisyIssueCommentActor({
        actorType: "agent",
        authorType: "agent",
        presentationKind: null,
        commentCreatedByRunId: "run-1",
      }),
    ).toBe(false);
  });
});

describe("shouldWakeAssigneeForIssueComment", () => {
  it("suppresses explicit resume from the run that currently owns the issue", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-current",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
        ...nonNoise,
      }),
    ).toBe(false);
  });

  it("preserves explicit resume from a completed prior run", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
        ...nonNoise,
      }),
    ).toBe(true);
  });

  it("keeps ordinary self-comments inert", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: false,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
        ...nonNoise,
      }),
    ).toBe(false);
  });

  it("does not wake a closed issue unless the comment reopened it", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      issueAtCommentStart: {},
      currentStatus: "done",
    };
    expect(
      shouldWakeAssigneeForIssueComment({
        ...base,
        ...nonNoise,
        reopened: false,
      }),
    ).toBe(false);
    expect(
      shouldWakeAssigneeForIssueComment({
        ...base,
        ...nonNoise,
        reopened: true,
      }),
    ).toBe(true);
  });

  it("wakes on an @-mention even from a noisy actor", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: false,
        resumeRequested: false,
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
        mentionsAssignee: true,
        actorIsNoise: true,
      }),
    ).toBe(true);
  });

  it("suppresses a noisy verifier/board note that asks nothing", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: false,
        resumeRequested: false,
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
        mentionsAssignee: false,
        actorIsNoise: true,
      }),
    ).toBe(false);
  });

  it("wakes on an ordinary human or worker comment", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: false,
        resumeRequested: false,
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
        mentionsAssignee: false,
        actorIsNoise: false,
      }),
    ).toBe(true);
  });
});
