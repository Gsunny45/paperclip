export function isNoisyIssueCommentActor(input: {
  actorType: "user" | "agent";
  authorType?: string | null;
  presentationKind?: string | null;
  commentCreatedByRunId?: string | null;
}) {
  if (input.authorType === "system" || input.presentationKind === "system_notice") {
    return true;
  }
  // Local board relays and verifier automation post as a board user while
  // stamping a source run. Direct human UI/session comments have no run id.
  return input.actorType === "user" && Boolean(input.commentCreatedByRunId);
}

export function shouldWakeAssigneeForIssueComment(input: {
  selfComment: boolean;
  resumeRequested: boolean;
  commentCreatedByRunId?: string | null;
  issueAtCommentStart: {
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  };
  reopened: boolean;
  currentStatus: string | null | undefined;
  mentionsAssignee: boolean;
  actorIsNoise: boolean;
}) {
  const sourceRunId = input.commentCreatedByRunId;
  const commentIsFromCurrentIssueRun = Boolean(
    sourceRunId &&
    (sourceRunId === input.issueAtCommentStart.checkoutRunId ||
      sourceRunId === input.issueAtCommentStart.executionRunId),
  );
  if (
    input.selfComment &&
    (!input.resumeRequested || commentIsFromCurrentIssueRun)
  ) {
    return false;
  }
  const issueIsOpen =
    input.currentStatus !== "done" && input.currentStatus !== "cancelled";
  if (!input.reopened && !issueIsOpen) {
    return false;
  }
  return (
    input.reopened ||
    input.resumeRequested ||
    input.mentionsAssignee ||
    !input.actorIsNoise
  );
}
