import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { readAloudText } from "@t3tools/shared/read-aloud";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { approvalTextParts, type ThreadPendingApproval } from "../state/threadRequests.ts";
import type { VoiceModePhase } from "./controller.ts";

const required = Schema.NonEmptyString.check(Schema.isMaxLength(512));
const envelope = {
  version: Schema.Literal(1),
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)),
};
const bound = { ...envelope, binding: required };
const command = Schema.Union([
  Schema.Struct({ ...envelope, action: Schema.Literal("refresh") }),
  Schema.Struct({
    ...bound,
    action: Schema.Literal("send"),
    text: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
  }),
  Schema.Struct({ ...bound, action: Schema.Literal("interrupt"), runId: required }),
  Schema.Struct({ ...bound, action: Schema.Literals(["approve", "deny"]), approvalId: required }),
  Schema.Struct({ ...bound, action: Schema.Literal("call") }),
  Schema.Struct({
    ...bound,
    action: Schema.Literals(["mute", "unmute", "hangup"]),
    callId: required,
  }),
]);

export type WatchCommand = typeof command.Type;
export type WatchMutation = Exclude<WatchCommand, { action: "refresh" }>;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(command), {
  onExcessProperty: "error",
});

export interface WatchThread {
  readonly binding: string;
  readonly title: string;
  readonly machine: string;
  readonly status: "idle" | "working" | "waiting" | "offline";
  readonly answer?: string;
  readonly answerId?: string;
  readonly runId?: string;
  readonly approval?: { readonly id: string; readonly title: string; readonly detail: string };
  readonly call: VoiceModePhase;
  readonly callId?: string;
  readonly canCall: boolean;
  readonly muted: boolean;
}

export type WatchSnapshot = {
  readonly version: 1;
  readonly revision: number;
} & Partial<WatchThread>;
export interface WatchReply {
  readonly ok: boolean;
  readonly message?: string;
  readonly snapshot?: WatchSnapshot;
}

/** Never abbreviate an action the user is asked to approve. Complex requests stay on iPhone. */
export function watchApproval(request: ThreadPendingApproval): WatchThread["approval"] {
  if (
    request.responseCapability !== "live" ||
    request.pushHooks ||
    request.fullAccessOverride ||
    request.appName ||
    !["command", "file-read", "file-change"].includes(request.requestKind) ||
    !request.detail?.trim() ||
    request.options?.some((option) => option.warning || option.scope) ||
    (request.options &&
      !["accept", "decline"].every((key) => request.options?.some((o) => o.decision === key)))
  )
    return;
  const detail = [request.detail, request.reason].filter(Boolean).join("\n\n");
  if (detail.length > 320 || approvalTextParts(detail).parts.some((part) => part.named)) return;
  return { id: request.requestId, title: request.requestKind, detail };
}

/** Keep tool payloads, reasoning, streaming tokens and unfinished replies off the watch. */
export function watchAnswer(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Pick<WatchThread, "answer" | "answerId"> {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (
      item?.type !== "assistant_message" ||
      item.delivery === "async" ||
      item.streaming ||
      item.status !== "completed" ||
      (item.phase !== undefined && item.phase !== "final_answer") ||
      /^\s*\[(ANALYSIS|COMMENTARY)\]/.test(item.text)
    )
      continue;
    const source = item.text.replace(/^\s*\[FINAL\]\s*/, "");
    const text = readAloudText(source.slice(0, 4096), true).trim();
    if (!text) return {};
    const answer =
      text.length > 950 || source.length > 4096 || item.textOmitted
        ? text
            .slice(0, 950)
            .replace(/[\ud800-\udbff]$/, "")
            .trimEnd() + "…"
        : text;
    return { answer, answerId: item.messageId };
  }
  return {};
}

export function createWatchBridge(input: {
  readonly read: () => WatchThread | undefined;
  readonly perform: (request: WatchMutation) => Promise<void>;
  readonly now: () => number;
}) {
  let revision = 0;
  let busy = false;
  let link: string | undefined;
  // A command identity stays spent after a lost acknowledgement. Do not queue or
  // replay a microphone request, interrupt or decision on a later connection.
  const spent = new Set<string>();
  let previous: string | undefined;
  let current: WatchSnapshot = { version: 1, revision: 0 };
  const snapshot = (): WatchSnapshot => {
    const state = input.read();
    if (state && link !== state.binding) {
      link = state?.binding;
      spent.clear();
    }
    const encoded = JSON.stringify(state ?? null);
    if (encoded !== previous) {
      previous = encoded;
      revision = Math.max(revision + 1, input.now());
      current = { version: 1, revision, ...state };
    }
    return current;
  };
  const handle = async (raw: string): Promise<WatchReply> => {
    const decoded = raw.length <= 16_384 ? decode(raw) : Option.none();
    const fail = (message: string) => ({ ok: false, message, snapshot: snapshot() });
    if (Option.isNone(decoded)) return fail("Unsupported watch request. Update both apps.");
    const request = decoded.value;
    const state = snapshot();
    if (request.action === "refresh") return { ok: true, snapshot: state };
    if (!state.binding || request.binding !== state.binding)
      return fail("The linked thread changed. Refresh the watch.");
    if (state.status === "offline") return fail("Reconnect T3 on iPhone.");
    const key = request.binding + "|" + request.id.toLowerCase();
    if (spent.has(key)) return fail("Already received. Check the thread before trying again.");
    if (busy) return fail("An action is still in progress.");
    if (request.action === "send" && (!request.text.trim() || state.status === "waiting"))
      return fail("Check the pending request on iPhone first.");
    if (request.action === "interrupt" && request.runId !== state.runId)
      return fail("The task changed. Refresh before stopping it.");
    if (
      (request.action === "approve" || request.action === "deny") &&
      request.approvalId !== state.approval?.id
    )
      return fail("That approval is no longer available.");
    if (request.action === "call" && (!state.canCall || state.call !== "idle"))
      return fail("Start voice from an eligible thread on iPhone.");
    if (
      (request.action === "mute" || request.action === "unmute" || request.action === "hangup") &&
      (state.call === "idle" || request.callId !== state.callId)
    )
      return fail("There is no call on this thread.");
    if (spent.size >= 1024) return fail("Relink this thread from your iPhone.");
    spent.add(key);
    busy = true;
    try {
      await input.perform(request);
      return {
        ok: true,
        snapshot: snapshot(),
      };
    } catch {
      return fail("Couldn’t confirm the action. Check T3 on iPhone before retrying.");
    } finally {
      busy = false;
    }
  };
  return { snapshot, handle };
}
