import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderFailureClass,
} from "@t3tools/contracts/orchestrationV2";
import * as Config from "effect/Config";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerConfig } from "../config.ts";
import { readProjectBriefForContext } from "../project/ProjectBrief.ts";
import { readContinuity, saveContinuity } from "./ProjectContinuity.ts";

type Owner = Pick<
  OrchestrationV2AppThread,
  | "projectId"
  | "id"
  | "providerInstanceId"
  | "createdBy"
  | "lineage"
  | "guestShare"
  | "linkOrigin"
  | "workflowRun"
  | "launchedFrom"
  | "delegatedFrom"
>;

interface Destination {
  readonly thread: Owner;
  readonly providerInstanceId: string;
  readonly driver: string;
  readonly interactive: boolean;
}

function canUseContinuity({
  thread,
  providerInstanceId,
  driver,
  interactive,
}: Destination): boolean {
  // A shared brief is deliberately available to local project agents. Personal
  // continuity is restricted to a user-started, unshared root in its own profile.
  return (
    interactive &&
    driver === "codex" &&
    thread.providerInstanceId === providerInstanceId &&
    thread.createdBy === "user" &&
    thread.lineage.parentThreadId === null &&
    thread.lineage.sideChat !== true &&
    thread.lineage.workflowStep !== true &&
    thread.guestShare == null &&
    thread.linkOrigin == null &&
    thread.delegatedFrom == null &&
    thread.launchedFrom == null &&
    thread.workflowRun == null
  );
}

const decodeStyles = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        providerInstanceId: Schema.NonEmptyString,
        projectId: Schema.NonEmptyString,
        style: Schema.NonEmptyString.check(Schema.isMaxLength(400)),
      }),
    ),
  ),
);

/** Only the host chooses a role. A caller's text and a shared brief cannot configure one. */
const voiceStyle = Effect.fn("ProjectContext.voiceStyle")(function* (target: Destination) {
  if (!canUseContinuity(target)) return;
  const raw = yield* Config.String("T3CODE_VOICE_STYLES").pipe(Effect.orElseSucceed(() => ""));
  if (!raw || raw.length > 65536) return;
  const entries = decodeStyles(raw);
  if (Option.isNone(entries)) return;
  const matches = entries.value.filter(
    (entry) =>
      entry.projectId === target.thread.projectId &&
      entry.providerInstanceId === target.providerInstanceId,
  );
  if (matches.length === 1) return matches[0]?.style;
});

const optionalEvidence = (read: Effect.Effect<string | undefined>) =>
  read.pipe(
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.getOrUndefined),
    Effect.catchDefect(() => Effect.undefined),
  );

export function makeProjectContext(
  stateDir: string | undefined,
  sources = { readProjectBriefForContext, readContinuity, saveContinuity },
) {
  const forThread = Effect.fn("ProjectContext.forThread")(function* (target: Destination) {
    const { thread, providerInstanceId, driver } = target;
    // Only these adapters have an untrusted app-context channel. A linked
    // machine gets no implicit copy of the destination's project data.
    if (
      !stateDir ||
      thread.linkOrigin != null ||
      thread.guestShare != null ||
      thread.delegatedFrom != null ||
      (driver !== "codex" && driver !== "claudeAgent")
    )
      return [];
    const [shared, checkpoint] = yield* Effect.all(
      [
        optionalEvidence(sources.readProjectBriefForContext(stateDir, thread.projectId)),
        canUseContinuity(target)
          ? optionalEvidence(
              sources.readContinuity({
                stateDir,
                projectId: thread.projectId,
                providerInstanceId,
                threadId: thread.id,
              }),
            )
          : Effect.undefined,
      ],
      { concurrency: 2 },
    );
    const notes: Array<{ key: string; text: string }> = [];
    if (shared?.trim()) notes.push({ key: "project_brief", text: shared.slice(0, 4096) });
    if (checkpoint?.trim())
      notes.push({ key: "project_checkpoint", text: checkpoint.slice(0, 2000) });
    return notes;
  });

  const afterRun = Effect.fn("ProjectContext.afterRun")(function* (
    target: Destination & {
      readonly nativeThreadId: string | undefined;
      readonly runId: string;
      readonly ordinal: number;
      readonly hasPendingAgents: boolean;
      readonly failureClass: OrchestrationV2ProviderFailureClass | undefined;
      readonly observedAt: string;
      readonly outcome: "completed" | "failed" | "interrupted" | "cancelled";
    },
  ) {
    if (!stateDir || !target.nativeThreadId || !canUseContinuity(target)) return;
    // Run metadata only. Do not copy the prompt, project notes, tool output,
    // assistant answer or microphone transcripts into a private notebook.
    yield* sources
      .saveContinuity({
        stateDir,
        projectId: target.thread.projectId,
        threadId: target.thread.id,
        providerInstanceId: target.providerInstanceId,
        nativeThreadId: target.nativeThreadId,
        runId: target.runId,
        observedAt: target.observedAt,
        brief: [
          `Turn ${target.ordinal}.`,
          target.failureClass ? `Failure category ${target.failureClass}.` : "",
          target.hasPendingAgents ? "Delegated work was still running." : "",
        ]
          .filter(Boolean)
          .join(" "),
        outcome: target.outcome === "cancelled" ? "interrupted" : target.outcome,
      })
      .pipe(Effect.ignoreCause({ log: false }));
  });
  const forVoice = Effect.fn("ProjectContext.forVoice")(function* (
    target: Destination,
    title: string,
    project: string | undefined,
  ) {
    const notes = yield* forThread(target);
    const style = yield* voiceStyle(target);
    return [
      project ? "Project name: " + project.slice(0, 120) : undefined,
      "Conversation title: " + title.slice(0, 160),
      style ? "Preferred speaking style: " + style : undefined,
      ...notes.map((note) => note.text),
    ]
      .filter(Boolean)
      .join("\n");
  });
  return { forThread, forVoice, afterRun };
}

export const projectContext = Effect.map(Effect.serviceOption(ServerConfig), (config) =>
  makeProjectContext(Option.getOrUndefined(config)?.stateDir),
);
