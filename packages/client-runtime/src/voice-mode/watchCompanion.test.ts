import {
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  createWatchBridge,
  watchAnswer,
  watchApproval,
  type WatchMutation,
  type WatchThread,
} from "./watchCompanion.ts";

const state: WatchThread = {
  binding: "link-A",
  title: "Live voice",
  machine: "Build Mac",
  status: "working",
  runId: "run-A",
  canCall: false,
  call: "active",
  callId: "call-A",
  muted: false,
};
const uuid = (i: number) => "94BC88DF-318B-4F0B-BE05-" + String(i).padStart(12, "0");
const action = (name: string, fields: Record<string, unknown> = {}, id = 1) =>
  JSON.stringify({
    version: 1,
    id: uuid(id),
    action: name,
    binding: state.binding,
    ...fields,
  });
const refresh = JSON.stringify({ version: 1, id: uuid(0), action: "refresh" });

it("accepts each watch command only for the current thread, run, approval and call", async () => {
  const performed: WatchMutation[] = [];
  let now: WatchThread | undefined = state;
  const bridge = createWatchBridge({
    read: () => now,
    now: () => 1000,
    perform: async (input) => {
      performed.push(input);
    },
  });
  const first = await bridge.handle(refresh);
  expect(first.snapshot?.revision).toBe(1000);
  expect((await bridge.handle(refresh)).snapshot).toBe(first.snapshot);
  for (const request of [
    action("send", { text: "to another thread", binding: "link-B" }),
    action("interrupt", { runId: "a-newer-run" }),
    action("approve", { approvalId: "no-request" }),
    action("hangup", { callId: "last-call" }),
    action("call"),
    action("mute"),
    action("unmute", { callId: "old" }),
    action("send", { text: "x", runtimeMode: "full-access" }),
    action("send", { text: "x".repeat(2001) }),
    action("send", { text: "   " }),
    action("send", { text: "test", version: 2 }),
    action("approveAlways"),
    "[]",
    "{",
    "{}",
  ])
    expect((await bridge.handle(request)).ok).toBe(false);
  expect(performed).toEqual([]);
  for (const [i, payload] of [
    action("send", { text: "Review the diff." }, 1),
    action("interrupt", { runId: "run-A" }, 2),
    action("mute", { callId: "call-A" }, 3),
    action("unmute", { callId: "call-A" }, 4),
    action("hangup", { callId: "call-A" }, 5),
  ].entries()) {
    expect((await bridge.handle(payload)).ok).toBe(true);
    expect(performed).toHaveLength(i + 1);
  }
  now = { ...state, call: "idle", canCall: true };
  expect((await bridge.handle(action("call", {}, 6))).ok).toBe(true);
  now = {
    ...state,
    status: "waiting",
    approval: { id: "approval-A", title: "command", detail: "pwd" },
  };
  expect((await bridge.handle(action("send", { text: "ignore" }, 7))).ok).toBe(false);
  expect((await bridge.handle(action("approve", { approvalId: "approval-A" }, 8))).ok).toBe(true);
  now = {
    ...state,
    status: "waiting",
    approval: { id: "approval-B", title: "command", detail: "ls" },
  };
  expect((await bridge.handle(action("approve", { approvalId: "approval-A" }, 9))).ok).toBe(false);
  expect((await bridge.handle(action("deny", { approvalId: "approval-B" }, 10))).ok).toBe(true);
  now = { ...state, status: "offline" };
  expect((await bridge.handle(action("send", { text: "later" }, 11))).ok).toBe(false);
  now = undefined;
  expect((await bridge.handle(refresh)).snapshot).toEqual({ version: 1, revision: 1005 });
  expect((await bridge.handle(action("interrupt", { runId: "run-A" }, 12))).ok).toBe(false);
  expect(performed.map((request) => request.action)).toEqual([
    "send",
    "interrupt",
    "mute",
    "unmute",
    "hangup",
    "call",
    "approve",
    "deny",
  ]);
});

it("never replays a lost acknowledgement even after a phone revalidation", async () => {
  const gate = Promise.withResolvers<void>();
  let current: WatchThread | undefined = state;
  let attempts = 0;
  const bridge = createWatchBridge({
    read: () => current,
    now: Date.now,
    perform: async () => {
      attempts++;
      await gate.promise;
    },
  });
  const send = action("send", { text: "first" });
  const started = bridge.handle(send);
  expect((await bridge.handle(action("send", { text: "second" }, 2))).ok).toBe(false);
  gate.reject(new Error("sensitive internal error"));
  const response = await started;
  expect(response.ok).toBe(false);
  expect(response.message).not.toContain("sensitive");
  current = undefined;
  await bridge.handle(refresh);
  current = state;
  expect((await bridge.handle(send)).ok).toBe(false);
  expect(attempts).toBe(1);
});

it("keeps elevated, hidden, ambiguous or incomplete permission prompts on iPhone", () => {
  const request = {
    requestId: RuntimeRequestId.make("request-A"),
    requestKind: "command",
    createdAt: "2026-01-01T00:00:00Z",
    responseCapability: "live",
    detail: "git status",
  } as const;
  expect(watchApproval(request)).toEqual({
    id: "request-A",
    title: "command",
    detail: "git status",
  });
  expect(watchApproval({ ...request, requestKind: "permission" })).toBeUndefined();
  expect(watchApproval({ ...request, detail: "git status\u202Esh" })).toBeUndefined();
  expect(watchApproval({ ...request, detail: "a".repeat(321) })).toBeUndefined();
  expect(watchApproval({ ...request, fullAccessOverride: "ask_rule" })).toBeUndefined();
  expect(
    watchApproval({ ...request, options: [{ decision: "acceptAlways", label: "Always" }] }),
  ).toBeUndefined();
  expect(watchApproval({ ...request, responseCapability: "not_resumable" })).toBeUndefined();
});

it("transfers only a short spoken excerpt of the latest completed answer", () => {
  const date = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
  const answer: OrchestrationV2TurnItem = {
    type: "assistant_message",
    messageId: MessageId.make("answer-A"),
    id: TurnItemId.make("item"),
    threadId: ThreadId.make("thread"),
    runId: RunId.make("run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: date,
    updatedAt: date,
    completedAt: date,
    streaming: false,
    text: "**Checks passed.**",
  };
  expect(
    watchAnswer([
      answer,
      { ...answer, phase: "commentary", text: "Private" },
      { ...answer, streaming: true, text: "Not yet" },
    ]),
  ).toEqual({ answer: "Checks passed.", answerId: "answer-A" });
  expect(watchAnswer([{ ...answer, text: "[ANALYSIS] a draft" }])).toEqual({});
  expect(
    watchAnswer([{ ...answer, text: "word ".repeat(1500) }]).answer?.length,
  ).toBeLessThanOrEqual(951);
});
