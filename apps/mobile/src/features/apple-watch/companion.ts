import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  createWatchBridge,
  watchAnswer,
  watchApproval,
  type WatchThread,
  type WatchMutation,
} from "@t3tools/client-runtime/voice-mode";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { requireOptionalNativeModule } from "expo";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { isAppActive, subscribeAppActive } from "../../lib/appState";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry as registry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  environmentThreadDetails as details,
  environmentThreadShells as shells,
  threadEnvironment,
} from "../../state/threads";
import { offerVoiceCall } from "../voice-mode/useVoiceMode";
import { voiceMode, voiceModeSupported } from "../voice-mode/voiceMode";

interface WatchModule {
  isSupported(): boolean;
  status(): string;
  activate(): Promise<void>;
  publish(snapshot: string): Promise<void>;
  respond(id: string, reply: string): Promise<void>;
  addListener(
    name: "onWatchRequest",
    listener: (event: { id: string; request: string; expiresAt: number }) => void,
  ): { remove: () => void };
  addListener(name: "onWatchInvalidated", listener: () => void): { remove: () => void };
}

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<WatchModule>("T3WatchCompanion") : null;
export const appleWatchEnabled = native?.isSupported() === true;
interface Link {
  readonly ref: ScopedThreadRef;
  readonly binding: string;
  readonly sessionId: string;
}
export const watchLinkAtom = Atom.make<Link | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("watch-link"),
);

// Bind the paired watch to one server session, not to whichever screen happens to be visible.
function identity(ref: ScopedThreadRef) {
  const result = registry.get(environmentSession.sessionStateAtom(ref.environmentId));
  if (!sessionHasScope(result, AuthOrchestrationOperateScope)) return;
  return AsyncResult.getOrElse(result, () => null)?.sessionId;
}

function currentLink() {
  const link = registry.get(watchLinkAtom);
  if (link && identity(link.ref) === link.sessionId) return link;
}

let callToken: string | undefined;

function readWatchThread(): WatchThread | undefined {
  const link = currentLink();
  if (!link) return;
  const { ref, binding } = link;
  const { environmentId } = ref;
  const presentation = registry.get(environmentPresentations.presentationAtom(environmentId));
  const thread = registry.get(shells.threadShellAtom(ref));
  if (
    !presentation ||
    !thread ||
    thread.archivedAt ||
    thread.deletedAt ||
    isProviderNativeSubagentThread(thread.source)
  )
    return;
  const target = {
    binding,
    title: thread.title.slice(0, 146),
    machine: presentation.entry.target.label.slice(0, 90),
  };
  const projection = registry.get(details.threadAtom(ref))?.projection;
  const requests = registry.get(details.pendingRequestsAtom(ref));
  const voice = voiceMode.getState();
  const onCall = voiceMode.isActiveFor(ref);
  const call = onCall ? voice.phase : "idle";
  const muted = onCall && voice.muted;
  if (onCall) callToken ??= uuidv4();
  if (
    presentation.connection.phase !== "connected" ||
    registry.get(details.statusAtom(ref)) !== "live" ||
    !projection ||
    projection.thread.id !== ref.threadId ||
    !requests
  ) {
    return { ...target, status: "offline", call, muted, canCall: false };
  }
  if (projection.thread.guestShare || projection.thread.handoff || projection.thread.linkOrigin)
    return;
  const waiting =
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    requests.approvals.length > 0 ||
    requests.userInputs.length > 0;
  const runId = threadRuntimeIsActive(thread.runtime) ? thread.runtime?.activeRunId : null;
  const approval =
    requests.approvals.length === 1 && !requests.userInputs.length && requests.approvals[0]
      ? watchApproval(requests.approvals[0])
      : undefined;
  const canCall =
    voice.phase === "idle" &&
    voiceModeSupported &&
    !!thread.activeProviderThreadId &&
    !!thread.latestUserMessageAt &&
    registry
      .get(serverEnvironment.providersValueAtom(environmentId))
      ?.some((p) => p.instanceId === thread.providerInstanceId && p.supportsVoice === true) ===
      true;
  return {
    ...target,
    ...(onCall && callToken ? { callId: callToken } : {}),
    status: waiting ? "waiting" : runId || thread.remoteWorking ? "working" : "idle",
    ...watchAnswer(projection.turnItems),
    ...(runId ? { runId } : {}),
    ...(approval ? { approval } : {}),
    call,
    muted,
    canCall,
  };
}

async function performWatchCommand(request: WatchMutation) {
  const link = currentLink();
  if (!link || request.binding !== link.binding) throw new Error("Unlinked");
  const { ref } = link;
  const { environmentId, threadId } = ref;
  const thread = registry.get(shells.threadShellAtom(ref));
  if (!thread) throw new Error("Missing thread");
  const commandId = CommandId.make("watch:" + request.id);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  const options = { reportFailure: false, signal: controller.signal };
  try {
    switch (request.action) {
      case "call": {
        const m = await getMessages();
        if (!isAppActive() || currentLink() !== link || !readWatchThread()?.canCall)
          throw new Error("Open the iPhone app");
        // OS microphone permission may already be granted. Always ask on the phone before capture.
        offerVoiceCall(ref, m, () => currentLink() === link && readWatchThread()?.canCall === true);
        return;
      }
      case "mute":
      case "unmute":
      case "hangup":
        if (!voiceMode.isActiveFor(ref)) throw new Error("Call ended");
        if (request.action === "hangup") voiceMode.stop();
        else voiceMode.setMuted(request.action === "mute");
        return;
      case "send": {
        const result = await runAtomCommand(
          registry,
          threadEnvironment.startTurn,
          {
            environmentId,
            input: {
              threadId,
              commandId,
              creationSource: "mobile",
              message: {
                messageId: MessageId.make("watch:" + request.id),
                role: "user",
                text: request.text.trim(),
                attachments: [],
              },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "queue",
              resendAfterSocketLoss: false,
            },
          },
          options,
        );
        if (result._tag === "Failure") throw new Error("Send failed");
        return;
      }
      case "interrupt": {
        const result = await runAtomCommand(
          registry,
          threadEnvironment.interruptTurn,
          {
            environmentId,
            input: {
              threadId,
              commandId,
              runId: RunId.make(request.runId),
            },
          },
          options,
        );
        if (result._tag === "Failure") throw new Error("Stop failed");
        return;
      }
      case "approve":
      case "deny": {
        const result = await runAtomCommand(
          registry,
          threadEnvironment.respondToApproval,
          {
            environmentId,
            input: {
              threadId,
              commandId,
              requestId: RuntimeRequestId.make(request.approvalId),
              decision: request.action === "approve" ? "accept" : "decline",
            },
          },
          options,
        );
        if (result._tag === "Failure") throw new Error("Decision failed");
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

export function installAppleWatch() {
  if (!appleWatchEnabled || !native) return () => {};
  const module = native;
  const bridge = createWatchBridge({
    read: readWatchThread,
    perform: performWatchCommand,
    now: Date.now,
  });
  let lastRevision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function publish() {
    if (stopped) return;
    const state = bridge.snapshot();
    if (state.revision === lastRevision) return;
    lastRevision = state.revision;
    void module.publish(JSON.stringify(state)).catch(() => {
      if (lastRevision === state.revision) lastRevision = 0;
    });
  }
  function schedule() {
    if (timer !== undefined || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      publish();
    }, 300);
  }
  const requests = module.addListener("onWatchRequest", ({ id, request, expiresAt }) => {
    // iOS can suspend JS between the native event and this callback. Never
    // execute a delayed write after the watch has lost its reply channel.
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      void module.respond(id, '{"ok":false,"message":"Refresh the watch."}').catch(() => undefined);
      return;
    }
    void bridge
      .handle(request)
      .then(
        (reply) => module.respond(id, JSON.stringify(reply)),
        () => module.respond(id, '{"ok":false,"message":"Check T3 on iPhone."}'),
      )
      .catch(() => undefined);
  });
  const invalidate = () => {
    registry.set(watchLinkAtom, null);
    lastRevision = 0;
    publish();
  };
  const invalidated = module.addListener("onWatchInvalidated", invalidate);
  const removeVoice = voiceMode.subscribe((state) => {
    if (state.phase === "idle") callToken = undefined;
    if (registry.get(watchLinkAtom)) schedule();
  });
  const removeForeground = subscribeAppActive(publish);
  let disposers: Array<() => void> = [];
  const removeLink = registry.subscribe(watchLinkAtom, (link) => {
    for (const dispose of disposers) dispose();
    disposers = [];
    if (link) {
      const { ref } = link;
      disposers = [
        registry.subscribe(environmentSession.sessionStateAtom(ref.environmentId), () => {
          if (identity(ref) !== link.sessionId) invalidate();
        }),
        registry.subscribe(environmentPresentations.presentationAtom(ref.environmentId), schedule),
        registry.subscribe(serverEnvironment.providersValueAtom(ref.environmentId), schedule),
        registry.subscribe(shells.threadShellAtom(ref), schedule),
        registry.subscribe(details.statusAtom(ref), schedule),
        registry.subscribe(details.threadAtom(ref), schedule),
        registry.subscribe(details.pendingRequestsAtom(ref), schedule),
      ];
    }
    publish();
  });
  void module.activate().then(publish).catch(invalidate);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    removeLink();
    for (const dispose of disposers) dispose();
    removeVoice();
    removeForeground();
    requests.remove();
    invalidated.remove();
    invalidate();
    void module.publish(JSON.stringify(bridge.snapshot())).catch(() => undefined);
  };
}

export async function manageAppleWatch(ref: ScopedThreadRef) {
  const m = await getMessages();
  const link = registry.get(watchLinkAtom);
  const same = link?.ref.environmentId === ref.environmentId && link.ref.threadId === ref.threadId;
  const sessionId = identity(ref);
  const thread = registry.get(shells.threadShellAtom(ref));
  const owner = registry.get(details.threadAtom(ref))?.projection.thread;
  const unavailable =
    !sessionId ||
    !owner ||
    owner.handoff ||
    owner.linkOrigin ||
    owner.guestShare ||
    !thread ||
    isProviderNativeSubagentThread(thread.source) ||
    thread.archivedAt ||
    thread.deletedAt ||
    registry.get(details.statusAtom(ref)) !== "live";
  const title = m(msg`Apple Watch`);
  const status = native?.status();
  const unlink = {
    text: m(msg`Disconnect watch`),
    style: "destructive" as const,
    onPress: () => registry.set(watchLinkAtom, null),
  };
  if (same) {
    Dialog.alert(
      title,
      m(msg`This thread is linked until you disconnect it or the iPhone app restarts.`),
      [unlink, { text: m(msg`Cancel`), style: "cancel" }],
    );
    return;
  }
  if (
    unavailable ||
    status === "unpaired" ||
    status === "missing" ||
    status === "disabled" ||
    status === "activating"
  ) {
    Dialog.alert(
      title,
      m(
        msg`Install T3 Code on your paired watch and open a connected private thread with permission to send messages.`,
      ),
      [...(link ? [unlink] : []), { text: m(msg`OK`) }],
    );
    return;
  }
  Dialog.alert(
    title,
    m(
      msg`Share this thread’s latest reply and simple approvals with your watch? It can send messages, stop work and approve once. This replaces any previous link.`,
    ),
    [
      { text: m(msg`Cancel`), style: "cancel" },
      {
        text: m(msg`Link this thread`),
        onPress: () => {
          if (registry.get(watchLinkAtom) !== link || identity(ref) !== sessionId || !sessionId)
            return;
          registry.set(watchLinkAtom, {
            ref: scopeThreadRef(ref.environmentId, ref.threadId),
            binding: uuidv4(),
            sessionId,
          });
        },
      },
    ],
  );
}
