import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  RunId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestMessage } from "@t3tools/contracts/guestShare";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeRun,
  makeThread,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { subscribeVoiceNotices } from "../provider/voiceNotices.ts";
import * as MilestoneHub from "./MilestoneHub.ts";
import * as OrchestrationMilestones from "./OrchestrationMilestones.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for milestones"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = OrchestrationMilestones.layer.pipe(
  Layer.provideMerge(MilestoneHub.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "milestones" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
);

it.effect("tells each thread transition once, with its lineage", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const feeder = yield* OrchestrationMilestones.OrchestrationMilestones;
    const hub = yield* MilestoneHub.MilestoneHub;
    const parentThreadId = ThreadId.make("thread:milestone-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-milestone-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:milestones"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-milestone-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:milestone-parent"),
      text: "Delegate the research",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-milestone-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childThreadId = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!
      .childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    // A workflow run's agent step, which a filter on its run picks out.
    const stepThreadId = ThreadId.make("thread:milestone-workflow-step");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-milestone-step"),
      threadId: stepThreadId,
      projectId: ProjectId.make("project:milestones"),
      title: "Triage",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "system",
      creationSource: "server",
      workflowRun: {
        environmentId: EnvironmentId.make("environment:milestones"),
        runId: "workflow-run:milestones",
        workflow: "review",
        step: "triage",
      },
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-milestone-step"),
      threadId: stepThreadId,
      messageId: MessageId.make("message:milestone-step"),
      text: "Triage the issue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "system",
      creationSource: "server",
    });
    const stepRun = (yield* projections.getThreadRecords(stepThreadId, ["runs"])).runs[0]!;
    const parent = yield* projections.getThread(parentThreadId);
    const now = yield* DateTime.now;
    const base = (id: string, threadId: ThreadId) => ({
      id: EventId.make(id),
      threadId,
      occurredAt: now,
    });
    const ended = (id: string, run: OrchestrationV2Run, status: OrchestrationV2Run["status"]) =>
      ({
        ...base(id, run.threadId),
        type: "run.updated",
        runId: run.id,
        payload: { ...run, status, startedAt: now, completedAt: now },
      }) satisfies OrchestrationV2DomainEvent;
    const request = (id: string, status: "pending" | "resolved") =>
      ({
        ...base(id, parentThreadId),
        type: "runtime-request.updated",
        payload: {
          id: RuntimeRequestId.make("request:milestone"),
          nodeId: parentRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const shareId = GuestShareId.make("share:milestone");
    const guestMessage = (id: string, status: ThreadGuestMessage["status"]) => ({
      id: GuestMessageId.make(id),
      text: "Can you also check the docs?",
      status,
      submittedAt: DateTime.formatIso(now),
    });
    const shared = (
      id: string,
      messages: ReadonlyArray<ThreadGuestMessage> | null,
      type:
        | "thread.guest-share-updated"
        | "thread.archived"
        | "thread.deleted" = "thread.guest-share-updated",
    ): OrchestrationV2DomainEvent => {
      const payload: OrchestrationV2AppThread = {
        ...parent,
        guestShare:
          messages === null
            ? null
            : {
                id: shareId,
                host: "tunnel.example",
                createdAt: DateTime.formatIso(now),
                expiresAt: DateTime.formatIso(now),
                guestName: "Sam",
                messages,
              },
      };
      return { ...base(id, parentThreadId), type, payload };
    };
    const wake = {
      ...base("event:wake", parentThreadId),
      type: "message.updated",
      payload: {
        id: MessageId.make("message:pr-wake"),
        threadId: parentThreadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Checks finished on #7.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        createdBy: "system",
        creationSource: "server",
        notification: {
          source: {
            kind: "monitor",
            pullRequest: {
              host: "github.com",
              repository: "me/app",
              number: 7,
              watchStartedAt: DateTime.formatIso(now),
              headSha: "abc",
              watchEnded: true,
            },
          },
          outcome: "completed",
          summary: "#7: checks passed",
        },
      },
    } satisfies OrchestrationV2DomainEvent;

    for (const event of [
      ended("event:parent-done", parentRun, "completed"),
      // A later update of a settled run is not a second settlement.
      ended("event:parent-done-again", parentRun, "completed"),
      ended("event:child-failed", childRun, "failed"),
      request("event:asked", "pending"),
      request("event:answered", "resolved"),
      shared("event:guest-asked", [guestMessage("guest:one", "pending")]),
      shared("event:guest-sent", [guestMessage("guest:one", "sent")]),
      shared("event:guest-asked-again", [
        guestMessage("guest:one", "sent"),
        guestMessage("guest:two", "pending"),
      ]),
      shared("event:guest-closed", null),
      // Archiving clears the share; deleting keeps it on the final snapshot. Both end the link.
      shared("event:guest-asked-before-archive", [guestMessage("guest:three", "pending")]),
      shared("event:guest-archived", null, "thread.archived"),
      shared("event:guest-asked-before-delete", [guestMessage("guest:four", "pending")]),
      shared("event:guest-deleted", [guestMessage("guest:four", "pending")], "thread.deleted"),
      wake,
      wake,
      ended("event:step-done", stepRun, "completed"),
    ]) {
      yield* feeder.handle(event);
    }

    const { events } = yield* hub.recent({ filter: { includeSubagentChildren: true } });
    assert.deepStrictEqual(
      events.map((event) => [
        event.id,
        event.threadId,
        event.parentThreadId,
        event.isSubagentChild,
      ]),
      [
        [`thread.run_settled:${parentRun.id}`, parentThreadId, null, false],
        [`thread.run_settled:${childRun.id}`, childThreadId, parentThreadId, true],
        ["thread.needs_input:request:milestone", parentThreadId, null, false],
        ["thread.input_resolved:request:milestone", parentThreadId, null, false],
        ["thread.guest_request:guest:one", parentThreadId, null, false],
        ["thread.guest_request_resolved:guest:one", parentThreadId, null, false],
        ["thread.guest_request:guest:two", parentThreadId, null, false],
        ["thread.guest_request_resolved:guest:two", parentThreadId, null, false],
        ["thread.guest_request:guest:three", parentThreadId, null, false],
        ["thread.guest_request_resolved:guest:three", parentThreadId, null, false],
        ["thread.guest_request:guest:four", parentThreadId, null, false],
        ["thread.guest_request_resolved:guest:four", parentThreadId, null, false],
        ["pr.watch_wake:message:pr-wake", parentThreadId, null, false],
        [`thread.run_settled:${stepRun.id}`, stepThreadId, null, false],
      ],
    );
    assert.deepStrictEqual(
      (yield* hub.recent({ filter: { workflowRunIds: ["workflow-run:milestones"] } })).events.map(
        (event) => event.threadId,
      ),
      [stepThreadId],
    );
    const [, child, asked, answered, , sent, , closed, , archived, , deleted, woke] = events;
    assert.deepInclude(child, { outcome: "failed", projectId: parent.projectId });
    assert.deepInclude(asked, { kind: "approval" });
    assert.deepInclude(answered, { resolution: "resolved", actor: { type: "user" } });
    assert.deepInclude(sent, { resolution: "sent" });
    assert.deepInclude(closed, { resolution: "closed" });
    assert.deepInclude(archived, { resolution: "closed" });
    assert.deepInclude(deleted, { resolution: "closed" });
    assert.deepInclude(woke, {
      pullRequests: [{ host: "github.com", repository: "me/app", number: 7 }],
      watchEnded: true,
      summary: "#7: checks passed",
    });
    // A subscriber that did not ask for children never hears of the child's run.
    assert.notInclude(
      (yield* hub.recent()).events.map((event) => event.threadId),
      childThreadId,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "speaks only new actionable activity in the owning call, without reading private content",
  () =>
    Effect.gen(function* () {
      const feeder = yield* OrchestrationMilestones.OrchestrationMilestones;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const owner = ThreadId.make("thread:owner");
      const other = ThreadId.make("thread:other");
      const child = ThreadId.make("thread:child");
      const alerts: Array<[ThreadId, string]> = [];
      for (const id of [owner, other, child]) {
        const thread = makeThread(
          id,
          now,
          id === child
            ? {
                lineage: {
                  parentThreadId: owner,
                  relationshipToParent: "subagent",
                  rootThreadId: owner,
                },
              }
            : {},
        );
        yield* projections.apply(threadCreatedEvent(`create:${id}`, thread));
        const unsubscribe = subscribeVoiceNotices(id, (text) => alerts.push([id, text]));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      }
      const childRun = makeRun(child, RunId.make("run:child"), now, { status: "running" });
      yield* projections.apply(runEvent("child:start", "run.created", childRun));
      const approval = {
        id: EventId.make("child:approval"),
        threadId: child,
        occurredAt: now,
        type: "runtime-request.updated",
        payload: {
          id: RuntimeRequestId.make("request:child"),
          nodeId: NodeId.make("node:child"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:child"),
          },
          createdAt: now,
          resolvedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* projections.apply(approval);
      yield* feeder.handle(approval);
      yield* feeder.handle(approval);
      const item = (payload: OrchestrationV2TurnItem) =>
        feeder.handle(turnItemUpdatedEvent(`event:${payload.id}`, payload));
      yield* projections.apply({
        ...approval,
        payload: { ...approval.payload, status: "resolved", resolvedAt: now },
      });
      const card = makeTurnItem(child, TurnItemId.make("card"), now, {
        type: "secret_request",
        nodeId: approval.payload.nodeId,
        runId: childRun.id,
        status: "waiting",
        completedAt: null,
        secretStatus: "pending",
        label: "Private label",
        reason: "Private reason",
      });
      yield* projections.apply(turnItemUpdatedEvent("event:card", card));
      yield* item(card);
      yield* item(card);
      const notification = makeTurnItem(owner, TurnItemId.make("question"), now, {
        type: "notification",
        source: { kind: "delegated_task", taskIds: [NodeId.make("task")], childThreadId: child },
        outcome: "updated",
        summary: "Private question",
        detail: "Private task output",
      });
      yield* item(notification);
      yield* item(notification);
      yield* item({ ...notification, id: TurnItemId.make("failed"), outcome: "failed" });
      yield* item({ ...notification, id: TurnItemId.make("cancelled"), outcome: "cancelled" });
      yield* item({ ...notification, id: TurnItemId.make("done"), outcome: "completed" });
      yield* item({
        ...notification,
        id: TurnItemId.make("old"),
        completedAt: DateTime.subtract(now, { days: 1 }),
      });
      yield* item({
        ...notification,
        id: TurnItemId.make("native-progress"),
        source: { kind: "subagent" },
      });
      yield* item({ ...notification, id: TurnItemId.make("pending"), status: "pending" });
      yield* item({ ...notification, id: TurnItemId.make("child"), threadId: child });
      const build = makeTurnItem(owner, TurnItemId.make("build"), now, {
        type: "command_execution",
        input: "/bin/bash -lc 'pnpm run build --filter private-package'",
        output: "private build log",
        runId: RunId.make("run:build"),
        exitCode: 1,
      });
      const end = (id: RunId) =>
        feeder.handle(runEvent(`end:${id}`, "run.updated", makeRun(owner, id, now)));
      const voiceRun = makeRun(owner, RunId.make("spoken"), now, {
        userMessageId: MessageId.make("voice-completed:thread:turn"),
      });
      yield* item({ ...build, id: TurnItemId.make("voice-build"), runId: voiceRun.id });
      yield* feeder.handle(runEvent("voice:done", "run.updated", voiceRun));
      yield* item(build);
      yield* item({ ...build, id: TurnItemId.make("retry"), exitCode: 0 });
      yield* end(build.runId!);
      const failedRun = RunId.make("run:failed");
      yield* item({ ...build, id: TurnItemId.make("failed-build"), runId: failedRun });
      yield* item({
        ...build,
        id: TurnItemId.make("probe"),
        runId: failedRun,
        input: 'grep "pnpm run build" log',
      });
      yield* end(failedRun);
      yield* end(failedRun);
      yield* item({
        ...notification,
        id: TurnItemId.make("also-reported"),
        source: { kind: "command" },
        sourceRunId: failedRun,
        outcome: "failed",
        summary: 'Command "pnpm run build" failed',
      });
      yield* item({
        ...notification,
        id: TurnItemId.make("background"),
        source: { kind: "command" },
        outcome: "failed",
        summary: 'Command "cargo build --release" failed',
      });
      yield* item({
        ...notification,
        id: TurnItemId.make("unrelated"),
        source: { kind: "command" },
        outcome: "failed",
        summary: 'Command "grep build" failed',
      });
      const snoozed = makeThread(owner, now, {
        snoozedAt: now,
        snoozedUntil: DateTime.add(now, { hours: 1 }),
      });
      yield* projections.apply({
        id: EventId.make("event:snooze"),
        type: "thread.snoozed",
        threadId: owner,
        occurredAt: now,
        payload: snoozed,
      });
      yield* item({ ...notification, id: TurnItemId.make("snoozed") });
      assert.deepStrictEqual(alerts, [
        [owner, "A delegated task needs your approval."],
        [owner, "A delegated task needs your input."],
        [owner, "A delegated task has a question."],
        [owner, "A delegated task failed."],
        [owner, "The build failed."],
        [owner, "The build failed."],
      ]);
    }).pipe(Effect.provide(layerTest)),
);
