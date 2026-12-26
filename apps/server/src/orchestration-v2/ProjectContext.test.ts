import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { makeProjectContext } from "./ProjectContext.ts";
import { publishVoiceNotice, subscribeVoiceNotices } from "../provider/voiceNotices.ts";

const thread = {
  id: ThreadId.make("test-thread"),
  projectId: ProjectId.make("project-A"),
  providerInstanceId: ProviderInstanceId.make("primary"),
  createdBy: "user",
  lineage: {
    parentThreadId: null,
    rootThreadId: ThreadId.make("test-thread"),
    relationshipToParent: null,
  },
} as const;
const owner = {
  thread,
  providerInstanceId: "primary",
  driver: "codex",
  interactive: true,
  nativeThreadId: "native-owner",
  runId: "run-A",
  ordinal: 7,
  observedAt: "2026-01-01T00:00:00Z",
  outcome: "completed",
  hasPendingAgents: true,
  failureClass: undefined,
} as const;

it.effect("separates shared context, private profile recall and committed run metadata", () =>
  Effect.gen(function* () {
    const writes: unknown[] = [];
    let reads = 0;
    const context = makeProjectContext("/host", {
      readProjectBriefForContext: (_stateDir, projectId) =>
        Effect.succeed("Shared decision for " + projectId),
      readContinuity: () =>
        Effect.sync(() => {
          reads++;
          return "Private handoff";
        }),
      saveContinuity: (input) =>
        Effect.sync(() => {
          writes.push(input);
        }),
    });
    const shared = { key: "project_brief", text: "Shared decision for project-A" };
    assert.deepEqual(yield* context.forThread(owner), [
      shared,
      { key: "project_checkpoint", text: "Private handoff" },
    ]);
    const child = {
      ...thread,
      lineage: {
        ...thread.lineage,
        parentThreadId: thread.id,
        relationshipToParent: "subagent" as const,
      },
    };
    for (const restricted of [
      { ...owner, thread: child },
      { ...owner, providerInstanceId: "other" },
      { ...owner, driver: "claudeAgent" },
      { ...owner, interactive: false },
      { ...owner, thread: { ...thread, createdBy: "agent" as const } },
    ]) {
      assert.deepEqual(yield* context.forThread(restricted), [shared]);
      yield* context.afterRun(restricted);
    }
    const linked = {
      ...owner,
      thread: { ...thread, linkOrigin: { sessionId: "remote", label: "other" } },
    };
    assert.deepEqual(yield* context.forThread(linked), []);
    yield* context.afterRun(linked);
    yield* context.afterRun({ ...owner, nativeThreadId: undefined });
    yield* context.afterRun(owner);
    assert.equal(reads, 1);
    assert.deepEqual(writes, [
      {
        projectId: "project-A",
        providerInstanceId: "primary",
        threadId: "test-thread",
        stateDir: "/host",
        nativeThreadId: "native-owner",
        runId: "run-A",
        outcome: "completed",
        observedAt: owner.observedAt,
        brief: "Turn 7. Delegated work was still running.",
      },
    ]);
  }),
);

it("never delivers notices to a stale call, a later call, or a different thread", () => {
  const first: string[] = [];
  const next: string[] = [];
  publishVoiceNotice(thread.id, "stale");
  const leave = subscribeVoiceNotices(thread.id, (text) => first.push(text));
  const replacement = subscribeVoiceNotices(thread.id, (text) => next.push(text));
  try {
    leave();
    publishVoiceNotice("other-thread", "another project");
    publishVoiceNotice(thread.id, "Needs approval");
  } finally {
    replacement();
  }
  publishVoiceNotice(thread.id, "after disconnect");
  assert.deepEqual(first, []);
  assert.deepEqual(next, ["Needs approval"]);
});

it.effect("loads a speaking style for only the named project and interactive profile", () =>
  Effect.gen(function* () {
    const context = makeProjectContext(undefined);
    const voice = yield* context.forVoice(owner, "Run tests", "Atlas");
    assert.include(voice, "Atlas");
    assert.include(voice, "Speak in short sentences");
    const other = yield* context.forVoice(
      { ...owner, providerInstanceId: "another" },
      "Run tests",
      "Atlas",
    );
    assert.notInclude(other, "Speak in short sentences");
    const linked = yield* context.forVoice(
      { ...owner, thread: { ...thread, linkOrigin: { sessionId: "remote", label: "other" } } },
      "Run tests",
      "Atlas",
    );
    assert.notInclude(linked, "Speak in short sentences");
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_VOICE_STYLES:
              '[{"projectId":"project-A","providerInstanceId":"primary","style":"Speak in short sentences"}]',
          },
        }),
      ),
    ),
  ),
);
