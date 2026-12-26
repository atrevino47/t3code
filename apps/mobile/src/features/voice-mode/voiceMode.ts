import {
  VoiceModeController,
  makeVoiceSessionOpener,
  makeVoiceSessionValidator,
  type VoiceSessionTarget,
  type VoicePeerConnection,
  type VoiceSessionRuntime,
} from "@t3tools/client-runtime/voice-mode";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { getMessages, msg } from "gt-react-native";
import { requestNotificationPermissionsAsync } from "expo-audio";
import { NativeModules, Platform } from "react-native";
import type * as WebRTC from "react-native-webrtc";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { createVoiceRecordingPermission } from "../voice-input/voiceRecordingPermission";
import { isAppActive } from "../../lib/appState";
import { prepareVoiceAudio, supportsBackgroundVoice } from "./voiceAudio";

/**
 * False on binaries built before react-native-webrtc was added. Importing the
 * package there throws, so it only loads once a conversation starts.
 */
export const voiceModeSupported: boolean = NativeModules.WebRTCModule != null;

let webrtc: typeof WebRTC | null = null;
function loadWebRTC(): typeof WebRTC {
  webrtc ??= require("react-native-webrtc") as typeof WebRTC;
  return webrtc;
}

/** Runs the voice stream on the connection runtime, holding it for the conversation's lifetime. */
function runOnConnectionRuntime(effect: Effect.Effect<void, never, VoiceSessionRuntime>) {
  return Effect.runFork(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(appAtomRegistry, connectionAtomRuntime);
      const context = yield* AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime);
      yield* Effect.provideContext(effect, context);
    }).pipe(Effect.scoped, Effect.orDie),
  );
}

/**
 * react-native-webrtc's published declarations drop its EventTarget base
 * (`lib/typescript` omits the vendored event-target-shim types), so the class
 * types without `addEventListener`. The runtime class extends the shim and
 * supports it, which is all the controller uses.
 */
function createPeerConnection(): VoicePeerConnection {
  return new (loadWebRTC().RTCPeerConnection)() as unknown as VoicePeerConnection;
}

let background = false;
const permission = createVoiceRecordingPermission(() => {
  const { phase } = voiceMode.getState();
  if (!background || phase === "connecting") voiceMode.stop();
});

export const voiceMode: VoiceModeController = new VoiceModeController({
  validateTarget: makeVoiceSessionValidator(runOnConnectionRuntime),
  requestMicrophonePermission: permission.requestPermission,
  prepareAudio: async (signal) => {
    if (!isAppActive()) return voiceMode.stop();
    if (background && Platform.OS === "android" && Platform.Version >= 33) {
      const notifications = await permission.requestPermission(requestNotificationPermissionsAsync);
      if (signal.aborted) return;
      if (!notifications.granted) {
        const m = await getMessages();
        throw new Error(m(msg`Allow notifications for background voice or choose in-app audio.`));
      }
    }
    const route = await prepareVoiceAudio(signal, background, () => voiceMode.stop());
    if (signal.aborted) return;
    if (!isAppActive()) return voiceMode.stop();
    return route;
  },
  createPeerConnection,
  getMicrophone: () => loadWebRTC().mediaDevices.getUserMedia({ audio: true }),
  // Native WebRTC plays remote audio tracks through its own audio device; there is nothing to attach.
  playRemoteAudio: () => () => undefined,
  openSession: makeVoiceSessionOpener(runOnConnectionRuntime),
});

export function startMobileVoice(target: VoiceSessionTarget, allowBackground: boolean) {
  if (!voiceModeSupported || !isAppActive() || voiceMode.getState().phase !== "idle") return;
  background = allowBackground && supportsBackgroundVoice;
  void voiceMode.start(target);
}

const KEEP_AWAKE_TAG = "voice-mode";
let keepAwake: Promise<void> | null = null;

voiceMode.subscribe(({ phase }) => {
  if (phase !== "idle" && !background && !keepAwake) {
    keepAwake = activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
  }
  if (phase === "idle") {
    background = false;
    const activation = keepAwake;
    keepAwake = null;
    // Every conversation shares the tag, so a newer one must keep its lock.
    activation
      ?.then(() => (keepAwake === null ? deactivateKeepAwake(KEEP_AWAKE_TAG) : undefined))
      .catch(() => undefined);
  }
});
