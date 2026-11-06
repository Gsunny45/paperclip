import type { IssueCommentMetadata, IssueCommentPresentation } from "@paperclipai/shared";
import {
  agentLinkRow,
  keyValueRow,
  runLinkRow,
  systemNoticePresentation,
  type NoticeMetadataRow,
  type NoticeMetadataSection,
} from "./notice-format.js";

/** The saved version is unchanged by a failed restore; the run names the failed step. */
export const REMOTE_WORKSPACE_RESTORE_NEXT_ACTION =
  "Open the failed run to see which restore step failed. The saved workspace version was kept. "
  + "If the sandbox folder is already occupied, inspect and move it aside, then retry the task.";

// Short human-readable body plus the presentation header for one recovery
// family. The escalation path merges in the metadata rows only it knows
// (recovery action, owner, source run) via buildStrandedRecoveryEscalationNotice.
export type StrandedRecoveryNoticeSeed = {
  body: string;
  title: string;
  tone: IssueCommentPresentation["tone"];
  nextAction?: string;
};

export type StrandedRecoveryEscalationNotice = {
  body: string;
  presentation: IssueCommentPresentation;
  metadata: IssueCommentMetadata;
};

export const DEFAULT_STRANDED_RECOVERY_NOTICE_BODY =
  "Paperclip could not restore a live execution path for this issue automatically. " +
  "Moving it to `blocked` so it is visible for intervention.";

const DEFAULT_STRANDED_RECOVERY_NOTICE_TITLE = "Automatic recovery blocked";

const STRANDED_RECOVERY_NOTICE_TITLES_BY_CAUSE: Record<string, string> = {
  workspace_validation_failed: "Workspace validation failed",
  configuration_incomplete: "Configuration incomplete",
  execution_review_participant_recovery: "Review recovery stalled",
};

// Titles keyed by the source run's classified error code. The raw failure text
// never reaches the issue thread (summarizeRunFailureForIssueComment withholds
// it), so the classified code is the only safe, specific cause the collapsed
// notice row can lead with. A mapped code outranks the seed titles because the
// seeds describe the recovery family ("No live execution path"), not the cause.
const STRANDED_RECOVERY_NOTICE_TITLES_BY_RUN_ERROR_CODE: Record<string, string> = {
  provider_quota: "Error: usage limit reached",
  claude_auth_required: "Error: not logged in to Claude",
  acpx_auth_required: "Error: agent login required",
};

const WORKSPACE_SCAN_NOTICES: Record<string, { title: string; nextAction: string }> = {
  workspace_git_scan_timeout: { title: "Workspace scan timed out", nextAction: "Check repository access and server load, then retry the task." },
  remote_workspace_prepare_timeout: { title: "Workspace setup timed out", nextAction: "Inspect the failed run and check repository access and sandbox load before retrying the task." },
  remote_workspace_restore_failed: { title: "Saved workspace could not be restored", nextAction: REMOTE_WORKSPACE_RESTORE_NEXT_ACTION },
  plugin_worker_unavailable: { title: "Environment plugin was not running", nextAction: "Check the environment plugin's worker status, then retry the task once it is running." },
  reusable_sandbox_resume_failed: { title: "Saved sandbox could not be resumed", nextAction: "Inspect the failed run and the sandbox provider; the saved sandbox was kept. Retry the task once the provider can start it." },
  workspace_git_scan_saturated: { title: "Workspace scan queue is full", nextAction: "Check server load and the workspace scan queue, then retry the task." },
  workspace_git_scan_output_limit: { title: "Workspace scan exceeded its limit", nextAction: "Check the repository size and workspace scan output limit before retrying the task." },
  workspace_git_scan_failed: { title: "Workspace scan failed", nextAction: "Inspect the failed run and check repository access and integrity before retrying the task." },
  workspace_git_scan_cancelled: { title: "Workspace scan was cancelled", nextAction: "Inspect why workspace preparation was cancelled before retrying the task." },
};

const SETUP_FAILURE_NOTICES: Record<string, StrandedRecoveryNoticeSeed> = {
  runner_revision_mismatch: {
    title: "Remote Runner is out of date",
    body: "The remote Runner does not match this Paperclip version, which is expected for a few minutes while a release updates the Runner. "
      + "Paperclip retried before the agent started, but the Runner was still not updated.",
    nextAction: "Check that the remote Runner received the update for this release, then retry the task.",
    tone: "danger",
  },
};

export function buildImmediateExecutionPathRecoveryNoticeSeed(input: {
  status: "todo" | "in_progress";
}): StrandedRecoveryNoticeSeed {
  const retryDescription = input.status === "todo"
    ? "Paperclip automatically retried dispatch for this assigned `todo` issue during terminal run recovery"
    : "Paperclip automatically retried continuation for this assigned `in_progress` issue during terminal run recovery";
  return {
    body:
      `${retryDescription}, but it still has no live execution path. ` +
      "Moving it to `blocked` so it is visible for intervention.",
    title: "No live execution path",
    tone: "danger",
  };
}

export function buildWorkspaceValidationRecoveryNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "Paperclip stopped before launching the local adapter because the issue workspace failed validation. " +
      "Moving it to `blocked` so the workspace link, cwd, or git checkout can be repaired before resuming.",
    title: "Workspace validation failed",
    tone: "danger",
  };
}

export const SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON = "sandbox_provider_plugin_not_ready";

function readNonEmptyStringField(payload: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * What the operator must do to bring a sandbox provider plugin back to
 * `ready`, by the status the run observed. Enabling an `upgrade_pending`
 * plugin also approves the capabilities the upgrade added, so that case asks
 * for a review first.
 */
export function sandboxProviderPluginRemedy(pluginStatus: string): string {
  switch (pluginStatus) {
    case "upgrade_pending":
      return "review and approve the upgraded plugin's capabilities, then enable it (Plugins → Enable)";
    case "disabled":
      return "enable the plugin again (Plugins → Enable); an operator disabled it";
    default:
      return "enable the plugin (Plugins → Enable); a server restart also re-activates a bundled plugin";
  }
}

// A host spawn failure names the executable that could not be resolved, and that
// name is the whole repair instruction: the operator either installs the binary
// or repairs the adapter command/PATH on the agent host. The message is produced
// verbatim by `ensureAdapterExecutionTargetCommandResolvable`
// (packages/adapter-utils/src/server-utils.ts), so the shape is ours to match.
//
// Only the quoted executable token is extracted, never the surrounding failure
// text (the recovery notice deliberately withholds that from the issue thread),
// and the capture is restricted to a conservative command shape so a run that
// echoes arbitrary text through this message cannot push prose into a
// board-facing notice.
const MISSING_SPAWN_COMMAND_RE =
  /Command not found in PATH:\s*"([A-Za-z0-9._+/-]{1,64})"/i;

export function readMissingSpawnCommand(
  run: { error?: string | null; errorCode?: string | null } | null | undefined,
): string | null {
  const error = [run?.errorCode ?? "", run?.error ?? ""].join("\n");
  const match = error.match(MISSING_SPAWN_COMMAND_RE)?.[1] ?? null;
  return match;
}

/**
 * The board-facing next action for a `configuration_incomplete` escalation.
 * The failure itself names the repair, so the copy is chosen from the same two
 * signals the seed reads: an executable the host could not spawn is repaired by
 * installing that command (or fixing the adapter command/PATH), an unavailable
 * AI connection by reconnecting it, and anything else by binding the secret the
 * failure names. Kept here, in the leaf notice module, so the escalation notice
 * row and the recovery action's recorded `nextAction` cannot drift apart.
 */
export function configurationIncompleteNextAction(input: {
  configurationIncomplete?: Record<string, unknown> | null;
  missingSpawnCommand?: string | null;
}): string {
  if (input.missingSpawnCommand) {
    return (
      `Board operator: the agent host could not spawn the adapter command \`${input.missingSpawnCommand}\`; ` +
      "install it or repair the adapter command/PATH on that host, then explicitly retry the original owner or reassign."
    );
  }
  const reason = readNonEmptyStringField(input.configurationIncomplete, "reason");
  if (reason === "workspace_base_ref_unresolved") {
    return "Check the starting branch and repository access, then repair the task’s branch and retry the original assignee.";
  }
  if (reason === "workspace_source_restricted") {
    return "Retry the task.";
  }
  if (reason === "ai_connection_unavailable") {
    return "Reconnect the selected AI account or choose an available connection, then continue the task.";
  }
  if (reason === SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON) {
    const pluginStatus = readNonEmptyStringField(input.configurationIncomplete, "pluginStatus") ?? "error";
    return (
      "Board operator: the sandbox provider plugin named in the run failure is not ready; " +
      `${sandboxProviderPluginRemedy(pluginStatus)}, then explicitly retry the original owner or reassign.`
    );
  }
  return "Board operator: bind the missing secret(s) named in the run failure, then explicitly retry the original owner or reassign.";
}

/**
 * Seed for a `configuration_incomplete` escalation. `configurationIncomplete`
 * is the structured payload the failed run recorded in `resultJson`; the body
 * names the specific gap for the reasons this notice knows, and falls back to
 * the secret/env-binding wording (the original and most common reason).
 *
 * `missingSpawnCommand` is the second, payload-less shape of the same family:
 * the host could not resolve the adapter executable, so the run recorded no
 * structured gap at all. It is checked first because that failure has no
 * `configurationIncomplete` payload to describe it and would otherwise fall
 * through to the secret-binding copy, which names the wrong repair.
 */
export function buildConfigurationIncompleteRecoveryNoticeSeed(
  configurationIncomplete?: Record<string, unknown> | null,
  missingSpawnCommand?: string | null,
): StrandedRecoveryNoticeSeed {
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "workspace_base_ref_unresolved") {
    return {
      title: "Workspace base ref unavailable",
      body: "Paperclip stopped before the agent started because the configured workspace base ref could not be resolved to a Git commit. The task is blocked until its workspace configuration or repository access is repaired.",
      nextAction: "Check that the configured base ref exists and the repository is accessible. Correct the task or project workspace settings, then retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "shared_realization_unsupported") {
    if (configurationIncomplete?.holderStale === true) {
      return {
        title: "Shared workspace still held",
        body: "Paperclip stopped before the agent started because another run still holds this task's shared workspace but has produced no output for more than an hour, and this execution environment cannot place concurrent agents in one physical shared folder.",
        nextAction: "Check whether the other run is still working and stop it if it is stuck, or select an isolated task workspace, then retry the task.",
        tone: "danger",
      };
    }
    return {
      title: "Shared workspace unavailable",
      body: "Paperclip stopped before the agent started because this task allows concurrent agents in a shared workspace that another live run is using, and this execution environment cannot place concurrent agents in one physical shared folder.",
      nextAction: "Select an isolated task workspace, use a local or SSH environment, or change shared workspace concurrency from `allow` so the task waits for the other run.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "workspace_source_restricted") {
    return {
      title: "Task couldn’t start",
      body: "The task couldn’t start.",
      nextAction: "Retry the task.",
      tone: "danger",
    };
  }
  if (missingSpawnCommand) {
    return {
      body:
        `Paperclip could not start the adapter because the agent host could not resolve the command \`${missingSpawnCommand}\`. ` +
        "Runs will keep failing the same way until it is installed or the adapter command/PATH is repaired. " +
        "Moving it to `blocked` so an operator can install the command before resuming.",
      title: "Configuration incomplete",
      tone: "danger",
      nextAction: configurationIncompleteNextAction({ missingSpawnCommand }),
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_required") {
    if (readNonEmptyStringField(configurationIncomplete, "homeMode") === "preconfigured") {
      return {
        title: "Isolated Runner home required",
        body: "Paperclip stopped before the agent started because this agent runs in a plugin-provided environment, which requires a managed AI connection. A preconfigured Runner home does not use the agent's AI connection. The task is blocked until the agent uses an isolated Runner home.",
        nextAction: "Switch this agent to an isolated Runner home in Configuration, then retry the task.",
        tone: "danger",
      };
    }
    return {
      title: "AI connection required",
      body: "Paperclip stopped before the agent started because this agent runs in a plugin-provided environment, which requires a managed AI connection. The task is blocked until the agent has one.",
      nextAction: "Choose an AI connection for this agent in Configuration, then retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_unavailable") {
    return {
      title: "AI connection needs attention",
      body: "This task paused because its selected AI account is unavailable. Reconnect the account or choose an available connection to continue.",
      nextAction: configurationIncompleteNextAction({ configurationIncomplete }),
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_incompatible") {
    return {
      title: "AI connection conflicts with project settings",
      body: "Paperclip stopped before the agent started because this agent's managed AI connection conflicts with authentication settings "
        + "in the project or the agent's arguments, such as an API key, token or apiKeyHelper. The task is blocked until the conflict is removed.",
      nextAction: "Remove the API key, token or apiKeyHelper from the project's Claude or Codex settings or the agent's arguments, "
        + "or choose a different AI connection for this agent, then retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON) {
    const pluginKey = readNonEmptyStringField(configurationIncomplete, "pluginKey") ?? "the sandbox provider plugin";
    const pluginStatus = readNonEmptyStringField(configurationIncomplete, "pluginStatus") ?? "not ready";
    return {
      body:
        `Paperclip stopped before dispatching the adapter because the sandbox provider plugin \`${pluginKey}\` ` +
        `is in status \`${pluginStatus}\` and cannot lease a sandbox. Runs will keep failing the same way until the ` +
        `plugin is \`ready\` again. Moving it to \`blocked\` so an operator can ${sandboxProviderPluginRemedy(pluginStatus)} ` +
        "before resuming.",
      title: "Configuration incomplete",
      tone: "danger",
      nextAction:
        `Board operator: the sandbox provider plugin named in the run failure is not ready; ` +
        `${sandboxProviderPluginRemedy(pluginStatus)}, then explicitly retry the original owner or reassign.`,
    };
  }
  return {
    body:
      "Paperclip stopped before dispatching the adapter because required secret/env bindings are missing. " +
      "Moving it to `blocked` so an operator can bind the missing secret(s) before resuming.",
    title: "Configuration incomplete",
    tone: "danger",
    nextAction:
      "Board operator: bind the missing secret(s) named in the run failure, then explicitly retry the original owner or reassign.",
  };
}

export function buildExecutionReviewParticipantRecoveryNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "Paperclip retried the pending execution-review participant once, but the review stage still has no " +
      "completed decision or live reviewer run. Moving it to `blocked` so the board can inspect the evidence, repair the " +
      "reviewer runtime, restore the review stage, or record an intentional manual resolution.",
    title: "Review recovery stalled",
    tone: "danger",
  };
}

export function buildExecutionReviewParticipantUnavailableNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "Paperclip cannot continue the pending execution-review participant because the participant is not " +
      "invokable and the review stage has no completed decision or live reviewer run. Moving it to `blocked` " +
      "so the board can inspect the evidence, repair the reviewer runtime, restore the review stage, or record an " +
      "intentional manual resolution.",
    title: "Review recovery stalled",
    tone: "danger",
  };
}

// Escalation dedupe matches the `Recovery action` key_value row via
// noticeMetadataReferencesRecoveryAction, so this builder must always emit
// that row with the raw action id.
export function buildStrandedRecoveryEscalationNotice(input: {
  seed?: StrandedRecoveryNoticeSeed | null;
  fallbackBody?: string | null;
  recoveryCause?: string | null;
  recoveryActionId: string;
  recoveryOwner: { id: string; name: string | null } | null | undefined;
  sourceRun: {
    id: string;
    agentId?: string | null;
    status: string;
    errorCode?: string | null;
    errorSummary?: string | null;
  } | null | undefined;
}): StrandedRecoveryEscalationNotice {
  const workspaceScan = WORKSPACE_SCAN_NOTICES[input.sourceRun?.errorCode ?? ""];
  const seed = workspaceScan ? {
    ...workspaceScan,
    body: `Paperclip could not prepare the workspace before the agent started. Automatic recovery could not continue. ${workspaceScan.nextAction}`,
    tone: "danger" as const,
  } : SETUP_FAILURE_NOTICES[input.sourceRun?.errorCode ?? ""] ?? input.seed;
  const fallbackBody = input.fallbackBody?.trim();
  const body = seed?.body ?? (fallbackBody || DEFAULT_STRANDED_RECOVERY_NOTICE_BODY);
  const title =
    STRANDED_RECOVERY_NOTICE_TITLES_BY_RUN_ERROR_CODE[input.sourceRun?.errorCode?.trim() ?? ""] ??
    seed?.title ??
    STRANDED_RECOVERY_NOTICE_TITLES_BY_CAUSE[input.recoveryCause ?? ""] ??
    DEFAULT_STRANDED_RECOVERY_NOTICE_TITLE;

  const recoveryRows: NoticeMetadataRow[] = [
    keyValueRow("Recovery action", input.recoveryActionId),
    input.recoveryOwner
      ? agentLinkRow("Recovery owner", input.recoveryOwner)
      : keyValueRow(
          "Recovery owner",
          "Board decision required",
        ),
    keyValueRow(
      "Next action",
      seed?.nextAction ?? (input.recoveryOwner
        ? "The recovery owner should either restore a live execution path or record the manual resolution on the source issue"
        : "Inspect the evidence, then retry the original owner, explicitly reassign, repair the execution path, or record an intentional resolution"),
    ),
  ];

  const runRows: NoticeMetadataRow[] = [];
  if (input.sourceRun) {
    runRows.push(runLinkRow("Source run", input.sourceRun));
    const failureCode = input.sourceRun.errorCode?.trim();
    if (failureCode) runRows.push(keyValueRow("Failure code", failureCode));
    const failureSummary = input.sourceRun.errorSummary?.trim();
    if (failureSummary) runRows.push(keyValueRow("Failure summary", failureSummary));
  }

  const sections: NoticeMetadataSection[] = [
    { title: "Recovery", rows: recoveryRows },
    ...(runRows.length > 0 ? [{ title: "Run evidence", rows: runRows }] : []),
  ];

  return {
    body,
    presentation: systemNoticePresentation({ tone: seed?.tone ?? "danger", title }),
    metadata: {
      version: 1,
      recoveryResponsibility: input.recoveryCause === "configuration_incomplete" ||
        ["provider_quota", "claude_auth_required", "acpx_auth_required"].includes(input.sourceRun?.errorCode ?? "")
        ? "user" : "system",
      sourceRunId: input.sourceRun?.id ?? null,
      sections,
    },
  };
}
