import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { commandNotificationLabel } from "@t3tools/shared/toolActivity";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { publishVoiceNotice } from "../provider/voiceNotices.ts";

const notices = {
  build: "The build failed.",
  pullRequest: "A watched pull request needs attention.",
  delegatedFailure: "A delegated task failed.",
  delegatedQuestion: "A delegated task has a question.",
  delegatedApproval: "A delegated task needs your approval.",
  delegatedInput: "A delegated task needs your input.",
  scheduledFailure: "A scheduled task failed.",
  scheduledHold: "A scheduled task is held in the queue.",
} as const;

type Alert = keyof typeof notices;

export function publishActivityAlert(
  thread: OrchestrationV2ThreadShell | null,
  alert: Alert,
  now: number,
) {
  if (
    thread === null ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.delegatedFrom != null ||
    !isListedThreadLineage(thread.lineage) ||
    ProjectionStore.isSnoozed(thread, now)
  )
    return;
  publishVoiceNotice(thread.id, notices[alert]);
}

// Only recognize a build at the command position, including Codex's shell wrapper.
// A mention in a log, a search, or a compound command isn't proof that the build failed.
const BUILD =
  /^(?:(?:npm|pnpm|yarn|bun|vp|turbo)\s+(?:run\s+)?build(?::[\w-]+)?|(?:cargo|go|dotnet|gradle|\.\/gradlew|docker)\s+build|cmake\s+--build|make(?:$|\s+(?:all|build))|xcodebuild)(?:\s|$)/u;
function isBuild(input: string) {
  const script = input.trim().replace(/^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(['"])(.*)\1$/u, "$2");
  return !/[;&|\n]/u.test(script) && BUILD.test(script);
}

function remember(ids: Set<string>, key: string) {
  ids.add(key);
  if (ids.size > 1_000) ids.delete(ids.values().next().value!);
}

/** Keep only identities. Command output, answers and task prompts never enter a voice notice. */
export function makeActivityAlerts(since: DateTime.Utc) {
  const seen = new Set<string>();
  const failedBuilds = new Set<string>();
  const once = (threadId: ThreadId, alert: Alert, id: string) => {
    const key = JSON.stringify([threadId, alert, id]);
    if (seen.has(key)) return;
    remember(seen, key);
    return alert;
  };

  return (event: OrchestrationV2DomainEvent, milestone?: MilestoneEvent) => {
    if (event.cleanup) return;
    const threadId = event.threadId;
    if (event.type === "runtime-request.updated") {
      if (
        milestone?.type === "thread.needs_input" &&
        milestone.kind === "approval" &&
        milestone.isSubagentChild &&
        event.payload.responseCapability.type === "live"
      )
        return once(threadId, "delegatedApproval", event.payload.id);
      return;
    }
    if (event.type === "run.updated") {
      const run = event.payload;
      if (run.threadId !== threadId || run.completedAt === null) return;
      if (!failedBuilds.delete(JSON.stringify([threadId, run.id]))) return;
      // The voice adapter has already spoken a completed voice handoff's final answer.
      if (
        run.status === "completed" &&
        (run.userMessageId.startsWith("voice-completed:") || run.userMessageId.startsWith("voice:"))
      )
        return;
      if (run.status === "completed" || run.status === "failed")
        return once(threadId, "build", run.id);
      return;
    }
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    if (item.threadId !== threadId) return;
    if (
      (item.type === "secret_request" && item.secretStatus === "pending") ||
      (item.type === "link_request" && item.linkStatus === "pending")
    ) {
      if (DateTime.isGreaterThanOrEqualTo(item.startedAt ?? item.updatedAt, since))
        return once(threadId, "delegatedInput", item.id);
      return;
    }
    if (
      (item.type !== "command_execution" && item.type !== "notification") ||
      item.completedAt === null ||
      DateTime.isLessThan(item.completedAt, since)
    )
      return;
    if (item.type === "command_execution") {
      if (
        item.runId === null ||
        item.monitor ||
        item.completionWake === "always" ||
        (item.status !== "completed" && item.status !== "failed") ||
        !isBuild(item.input)
      )
        return;
      // Let the agent retry during its turn. A successful retry clears the failure.
      const key = JSON.stringify([threadId, item.runId]);
      if (item.status === "failed" || commandIndicatesFailure(item)) remember(failedBuilds, key);
      else failedBuilds.delete(key);
      return;
    }
    // The parent's delivered notification already groups a cohort and excludes withdrawn questions.
    if (item.status !== "completed") return;
    switch (item.source.kind) {
      case "delegated_task":
        if (item.outcome === "updated") return once(threadId, "delegatedQuestion", item.id);
        if (item.outcome === "failed")
          return once(threadId, "delegatedFailure", JSON.stringify(item.source.taskIds.toSorted()));
        return;
      case "subagent":
        if (item.outcome === "failed") return once(threadId, "delegatedFailure", item.id);
        return;
      case "command":
        if (item.outcome === "failed" && isBuild(commandNotificationLabel(item)?.command ?? ""))
          return once(threadId, "build", item.sourceRunId ?? item.id);
        return;
      case "monitor":
        if (item.outcome === "failed" && item.source.pullRequest !== undefined)
          return once(threadId, "pullRequest", item.id);
    }
  };
}
