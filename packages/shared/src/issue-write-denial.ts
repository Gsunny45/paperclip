/**
 * Copy contract for denied issue writes (open cross-task writes: failure UX).
 *
 * Cross-issue issue writes are default-open for standard-trust agents on issues
 * they can already read (see `doc/agent-permission-defaults.md`, "Shared
 * default-open issue writes"). The remaining walls are
 * rare — but a real incident burned a full detour discovering a workaround
 * behind an opaque 403, so every one of them must say three things:
 *
 *   1. which boundary fired,
 *   2. who *can* act,
 *   3. the sanctioned path forward.
 *
 * This module is the single source of truth for that copy, so the API error
 * body an agent reads and the notice a human sees in the UI are the same words.
 * It is the issue-write sibling of `responsible-user-denial.ts`: the two
 * responsible-user ceiling codes delegate to that module's copy so terminology
 * ("on behalf of {user}", never "impersonate") stays consistent.
 */

import {
  describeResponsibleUserDenial,
  responsibleUserLabel,
  type ResponsibleUserDenialCode,
} from "./responsible-user-denial.js";

export const ISSUE_WRITE_DENIAL_CODES = [
  "issue_write_not_visible",
  "issue_write_actor_class_excluded",
  "issue_write_responsible_user_ceiling",
  "issue_write_responsible_user_unavailable",
  "issue_write_assignee_run_lock",
  "issue_status_change_live_run",
  "cross_issue_influence_cap_exceeded",
  "cross_issue_influence_run_context_required",
  "issue_write_attribution_spoof_rejected",
] as const;

export type IssueWriteDenialCode = (typeof ISSUE_WRITE_DENIAL_CODES)[number];

/**
 * Why the write stopped, which drives icon + colour. `boundary` is an
 * authorization wall, `lock` is run-lifecycle machinery that will clear on its
 * own, `cap` is a rate backstop, and `attribution` is a rejected spoof.
 */
export type IssueWriteDenialTone = "boundary" | "lock" | "cap" | "attribution";

/**
 * Which cause fired for `cross_issue_influence_run_context_required`.
 *
 * One contract code covers three refusals, so the code alone cannot tell an
 * agent whether the sanctioned path it was just handed is one it has already
 * obeyed. The reason rides along in `details` so the response body on its own
 * separates "you sent no usable run id" from "your run has no source issue".
 */
export const ISSUE_WRITE_RUN_CONTEXT_REASONS = [
  "run_id_missing_or_malformed",
  "run_not_found_for_agent",
  "run_has_no_source_issue",
] as const;

export type IssueWriteRunContextReason = (typeof ISSUE_WRITE_RUN_CONTEXT_REASONS)[number];

export interface IssueWriteDenialCopy {
  code: IssueWriteDenialCode;
  /** HTTP status the server pairs with this code. */
  status: 403 | 409 | 422 | 429;
  tone: IssueWriteDenialTone;
  /** The boundary that fired, as a short noun phrase for a banner title. */
  boundary: string;
  /** Short heading. */
  title: string;
  /** What happened and why, in one or two sentences. */
  description: string;
  /** Who is able to perform this write instead. */
  whoCanAct: string;
  /** The supported way to get the work moving. */
  sanctionedPath: string;
}

export interface IssueWriteDenialContext {
  /** Display name of the agent or user that attempted the write. */
  actorLabel?: string | null;
  /** Display name of the responsible ("on behalf of") user for the attempt. */
  responsibleUserName?: string | null;
  /** Display name of the target issue's current assignee. */
  assigneeLabel?: string | null;
  /** Target issue identifier, e.g. `TASK-482`. */
  issueIdentifier?: string | null;
  /** Board path of the target issue, e.g. `/TASK/issues/TASK-482`. */
  issuePath?: string | null;
  /** Per-run cross-issue influence cap. */
  cap?: number | null;
  /** Attempt count that tripped the cap. */
  count?: number | null;
  /** ISO timestamp at which log-only rollout becomes enforcement. */
  enforceAt?: string | null;
  /**
   * Which of the three refusals behind
   * `cross_issue_influence_run_context_required` actually fired.
   *
   * The shared copy covers both real causes on purpose (it must stay truthful
   * whichever one fired), so this is the field that lets an agent — or the
   * board UI — separate "you sent no usable run id" from "the run you named has
   * no source issue" without parsing prose.
   */
  runContextReason?: IssueWriteRunContextReason | null;
}

export function isIssueWriteDenialCode(
  code: string | null | undefined,
): code is IssueWriteDenialCode {
  return ISSUE_WRITE_DENIAL_CODES.includes(code as IssueWriteDenialCode);
}

/**
 * Bridge the two responsible-user ceiling codes emitted by the authorization
 * layer into this module's code space, so a single UI notice covers every way
 * an issue write can be refused.
 */
export function issueWriteDenialCodeForResponsibleUserDenial(
  code: ResponsibleUserDenialCode,
): IssueWriteDenialCode {
  return code === "RESPONSIBLE_USER_UNAVAILABLE"
    ? "issue_write_responsible_user_unavailable"
    : "issue_write_responsible_user_ceiling";
}

/** "this task" when the identifier is unknown, so copy never shows a raw id. */
function issueLabel(identifier: string | null | undefined): string {
  const trimmed = identifier?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "this task";
}

/** "the assignee" when the name is unknown. */
function assigneeLabel(name: string | null | undefined): string {
  const trimmed = name?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "the current assignee";
}

/** "this agent" when the name is unknown. */
function actorLabel(name: string | null | undefined): string {
  const trimmed = name?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "this agent";
}

export function describeIssueWriteDenial(
  code: IssueWriteDenialCode,
  context: IssueWriteDenialContext = {},
): IssueWriteDenialCopy {
  const issue = issueLabel(context.issueIdentifier);
  const actor = actorLabel(context.actorLabel);
  const assignee = assigneeLabel(context.assigneeLabel);
  const responsible = responsibleUserLabel(context.responsibleUserName);

  switch (code) {
    case "issue_write_not_visible":
      return {
        code,
        status: 403,
        tone: "boundary",
        boundary: "Issue visibility",
        title: "Task is outside this actor's visibility",
        description:
          `Issue writes are open by default, but only for tasks the actor can already ` +
          `read. ${issue} is not visible to ${actor}, so its comment, update, child, and ` +
          `assignment channels are all closed — the wall is visibility, not the write itself.`,
        whoCanAct:
          `${assignee}, and any agent or board member the task is visible to.`,
        sanctionedPath:
          `Ask the board to widen visibility for ${actor}.`,
      };

    case "issue_write_actor_class_excluded":
      return {
        code,
        status: 403,
        tone: "boundary",
        boundary: "Actor-class boundary",
        title: "This actor class cannot write to tasks",
        description:
          `Default-open issue writes are a standard-trust privilege. Low-trust, ` +
          `skill-test, and task-bridge scopes keep their existing tight walls, so ` +
          `${actor} cannot write to ${issue} no matter who it acts for.`,
        whoCanAct:
          `A standard-trust agent in this company, or a board member.`,
        sanctionedPath:
          `Report the request upward and let a standard-trust agent make the write — ` +
          `actor-class scope cannot be widened per task.`,
      };

    case "issue_write_responsible_user_ceiling": {
      const ceiling = describeResponsibleUserDenial("RESPONSIBLE_USER_UNAUTHORIZED", {
        userName: context.responsibleUserName,
      });
      return {
        code,
        status: 403,
        tone: "boundary",
        boundary: "Responsible-user ceiling",
        title: ceiling.title,
        description: `${ceiling.description} The write to ${issue} was refused for that reason.`,
        whoCanAct:
          `${responsible} once authorized, or anyone already permitted to write to ${issue}.`,
        sanctionedPath: ceiling.recommendedAction,
      };
    }

    case "issue_write_responsible_user_unavailable": {
      const unavailable = describeResponsibleUserDenial("RESPONSIBLE_USER_UNAVAILABLE", {
        userName: context.responsibleUserName,
      });
      return {
        code,
        status: 403,
        tone: "boundary",
        // Distinct from the title, which already says "unavailable" — the
        // boundary names the *mechanism*, so the two do not read as a stutter.
        boundary: "Responsible-user availability",
        title: unavailable.title,
        description: `${unavailable.description} The write to ${issue} was refused for that reason.`,
        whoCanAct: `A board member, or ${actor} once it has an active responsible user.`,
        sanctionedPath: unavailable.recommendedAction,
      };
    }

    case "issue_write_assignee_run_lock":
      return {
        code,
        status: 409,
        tone: "lock",
        boundary: "Run checkout lock",
        title: "Another agent's run owns this task",
        description:
          `${assignee} has ${issue} checked out and a run is live. Checkout and run ` +
          `ownership stay assignee-scoped even though writes are open, so field edits ` +
          `belong to the run that holds the lock until it finishes.`,
        whoCanAct:
          `${assignee}'s live run, or an agent holding the manage-active-checkouts permission.`,
        sanctionedPath:
          `Comment instead of patching — comments stay open and wake ${assignee} — or ` +
          `wait for the run to release the lock and retry.`,
      };

    case "issue_status_change_live_run": {
      const identifier = context.issueIdentifier?.trim();
      const path = context.issuePath?.trim();
      const taskLink = identifier && path ? `[${identifier}](${path})` : issue;
      return {
        code,
        status: 409,
        tone: "boundary",
        boundary: "Live run execution lock",
        title: "Another run is executing this task",
        description:
          `A run is live on ${issue} and holds its execution lock. Changing the status ` +
          `would release that lock without stopping the run, so the run would keep ` +
          `going with no task bound to it. Agents cannot stop or interrupt another ` +
          `agent's run, so this status change is refused.`,
        whoCanAct:
          `A board user, or the run of ${assignee} that holds the lock.`,
        sanctionedPath:
          `This refusal is final: do not retry with another status, assignee or route. ` +
          `Reply now and send the person to ${taskLink}. To stop the live run they use its ` +
          `Stop or Interrupt control there; to hold this task and the tasks under it, they ` +
          `open the parent task and choose More task actions, then Pause subtree. To pass ` +
          `a request to the running agent, comment on the task instead.`,
      };
    }

    case "cross_issue_influence_cap_exceeded": {
      const cap = context.cap ?? 20;
      const attempt = context.count ?? null;
      return {
        code,
        status: 429,
        tone: "cap",
        // No parentheses: surfaces render the boundary inside their own parens.
        boundary: `Per-run cross-issue cap of ${cap} writes`,
        title: "This run has spent its cross-issue write budget",
        description:
          `A single heartbeat run may make at most ${cap} cross-issue comments or task ` +
          `updates combined${attempt !== null ? `; this was attempt ${attempt}` : ""}. The cap ` +
          `bounds runaway comment sprays and loops — it is a rate backstop, not a ` +
          `permission decision, so ${actor} is still allowed to write to ${issue}.`,
        whoCanAct:
          `${actor} on its next heartbeat run, or ${assignee} on ${issue} directly.`,
        sanctionedPath:
          `Consolidate what is left into one comment on your own task, or end the run and ` +
          `continue on the next heartbeat — the budget resets per run.`,
      };
    }

    case "cross_issue_influence_run_context_required": {
      // One code covers three refusals, so when the caller knows which one fired
      // the remedy has to name *that* one's fix first: two of the three arrive
      // after the server already read a well-formed run id, and telling those
      // callers to resend the header is a retry loop that can never exit.
      // Each reason therefore gets its own sentence. A caller that omits the reason
      // keeps the combined wording, which stays true whichever cause fired.
      const runReason = context.runContextReason;
      const descriptionByReason: Record<IssueWriteRunContextReason, string> = {
        run_id_missing_or_malformed:
          `This request's \`X-Paperclip-Run-Id\` value is not a usable run reference, so ` +
          `the write could not be attributed or contained.`,
        run_not_found_for_agent:
          `This request named a run that is not live for this ${actor} — stale, copied, or ` +
          `already finished — so the write could not be attributed or contained.`,
        run_has_no_source_issue:
          `This request named a valid run whose context has no issue in it, so the write ` +
          `could not be attributed or contained.`,
      };
      const sanctionedPathByReason: Record<IssueWriteRunContextReason, string> = {
        run_id_missing_or_malformed:
          `Send the \`X-Paperclip-Run-Id\` header with your current run ` +
          `(\`$PAPERCLIP_RUN_ID\`) and retry.`,
        run_not_found_for_agent:
          `Do not resend it: the server already read that value and found no live run for ` +
          `${actor} under it. Check that \`$PAPERCLIP_RUN_ID\` is the run currently ` +
          `executing this request and retry once with exactly that; if it has already ` +
          `finished, continue on the next heartbeat run instead. Otherwise ` +
          `${CHILD_ISSUE_PATH}.`,
        run_has_no_source_issue:
          `The header was accepted, so do not resend it: this run has no issue in its ` +
          `context, and no retry of the same request can succeed. Continue from an ` +
          `issue-bound run (assignment/dispatch) instead, or ${CHILD_ISSUE_PATH}.`,
      };
      const whoCanActByReason: Record<IssueWriteRunContextReason, string> = {
        run_id_missing_or_malformed:
          `${actor}, once the request carries its own run id on a run whose context names ` +
          `the task it writes to.`,
        run_not_found_for_agent:
          `${actor}, from the run currently executing it — no header fixes a run id that ` +
          `names a different or finished run.`,
        run_has_no_source_issue:
          `${actor}, from a run whose context names the task it writes to — this run ` +
          `cannot be repaired by any header.`,
      };
      // Reason omitted: one string that stays truthful across all three causes.
      const COMBINED_SANCTIONED_PATH =
        `Send the \`X-Paperclip-Run-Id\` header with your current run (\`$PAPERCLIP_RUN_ID\`) ` +
        `and retry. If you already did, the run itself has no source issue — continue from ` +
        `an issue-bound run (assignment/dispatch) instead of retrying.`;

      return {
        code,
        status: 403,
        tone: "boundary",
        boundary: "Heartbeat run context",
        title: "Cross-issue writes need a run to attribute them to",
        description:
          `Every agent comment and task update is attributed to a heartbeat run so the ` +
          `cross-issue cap can be counted and the audit trail can name who acted for whom. ` +
          (runReason
            ? descriptionByReason[runReason]
            : `Either this request carried no run id, or the run it named has no issue in ` +
              `its context, so the write could not be attributed or contained.`),
        whoCanAct: runReason
          ? whoCanActByReason[runReason]
          : `${actor}, once the request carries its own run id on a run whose context names ` +
            `the task it writes to.`,
        sanctionedPath: runReason ? sanctionedPathByReason[runReason] : COMBINED_SANCTIONED_PATH,
      };
    }

    case "issue_write_attribution_spoof_rejected":
      return {
        code,
        status: 422,
        tone: "attribution",
        boundary: "Server-derived attribution",
        title: "Responsible user cannot be chosen by the caller",
        description:
          `\`onBehalfOfUserId\` is derived from the authenticated actor, never from the ` +
          `request body — an agent cannot pick the human whose authority it rides. The ` +
          `attempt was recorded in the audit log.`,
        whoCanAct:
          `${actor} itself: the write is allowed, only the chosen attribution is not.`,
        sanctionedPath:
          `Remove \`onBehalfOfUserId\` from the request and retry; the server fills in ` +
          `${responsible} from your run.`,
      };
  }
}

/**
 * Flatten a denial into the single `error` string an API client sees.
 *
 * Agents typically surface only `error`, so all three §6 obligations — boundary,
 * who can act, sanctioned path — have to survive the flattening.
 */
export function issueWriteDenialApiMessage(copy: IssueWriteDenialCopy): string {
  return [
    `${copy.title} (${copy.boundary}).`,
    copy.description,
    `Who can act: ${copy.whoCanAct}`,
    `Try this: ${copy.sanctionedPath}`,
  ].join(" ");
}

/**
 * Build the full `{ error, details }` body for a denied issue write. Keeping the
 * machine-readable `code` next to the prose lets the board UI render the same
 * copy without parsing sentences.
 */
export function issueWriteDenialResponse(
  code: IssueWriteDenialCode,
  context: IssueWriteDenialContext = {},
): {
  status: IssueWriteDenialCopy["status"];
  body: {
    error: string;
    details: {
      code: IssueWriteDenialCode;
      boundary: string;
      whoCanAct: string;
      sanctionedPath: string;
    } & Record<string, unknown>;
  };
} {
  const copy = describeIssueWriteDenial(code, context);
  return {
    status: copy.status,
    body: {
      error: issueWriteDenialApiMessage(copy),
      details: {
        code: copy.code,
        boundary: copy.boundary,
        whoCanAct: copy.whoCanAct,
        sanctionedPath: copy.sanctionedPath,
        // Only `cross_issue_influence_run_context_required` has more than one
        // cause, and it is the one code whose shared prose deliberately refuses
        // to pick between them. Publish the cause here so the body alone lets a
        // client tell "no usable run id was sent" from "the run has no source
        // issue" without re-parsing sentences.
        ...(context.runContextReason
          ? { runContextReason: context.runContextReason }
          : {}),
      },
    },
  };
}
