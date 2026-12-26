import { getMessages, msg } from "gt-react-native";
import {
  VoiceModeController,
  makeVoiceSessionOpener,
  makeVoiceSessionValidator,
  type VoiceModePhase,
  type VoicePeerConnection,
  type VoiceSessionRuntime,
} from "@t3tools/client-runtime/voice-mode";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { Alert, NativeModules } from "react-native";
import type * as WebRTC from "react-native-webrtc";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { createVoiceRecordingPermission } from "../voice-input/voiceRecordingPermission";
import { setVoiceAudioActive } from "./voiceAudio";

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

// Android backgrounds the app while prompting for permission. End real
// background calls, but allow that prompt to return before opening WebRTC.
const permission = createVoiceRecordingPermission(() => voiceMode.stop());

export const voiceMode: VoiceModeController = new VoiceModeController({
  validateTarget: makeVoiceSessionValidator(runOnConnectionRuntime),
  requestMicrophonePermission: permission.requestPermission,
  createPeerConnection,
  getMicrophone: () => loadWebRTC().mediaDevices.getUserMedia({ audio: true }),
  // Native WebRTC plays remote audio tracks through its own audio device; there is nothing to attach.
  playRemoteAudio: () => () => undefined,
  openSession: makeVoiceSessionOpener(runOnConnectionRuntime),
});

const KEEP_AWAKE_TAG = "voice-mode";
let previousPhase: VoiceModePhase = "idle";
let routedAudio = false;
let keepAwake: Promise<void> | null = null;

voiceMode.subscribe(({ phase }) => {
  if (phase === previousPhase) return;
  previousPhase = phase;
  if (phase === "active" && !routedAudio) {
    routedAudio = true;
    // WebRTC resets iOS routing when its audio unit starts, so route after activation.
    setVoiceAudioActive(true, (error) => {
      voiceMode.stop();
      if (error !== undefined)
        void getMessages().then((m) =>
          Alert.alert(
            m(msg`Voice audio failed`),
            error instanceof Error ? error.message : m(msg`Could not activate audio.`),
          ),
        );
    }).catch(() => undefined);
  }
  if (phase !== "idle" && !keepAwake) {
    // A hands-free conversation must not auto-lock: backgrounding ends it.
    keepAwake = activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
  }
  if (phase === "idle") {
    if (routedAudio) {
      routedAudio = false;
      setVoiceAudioActive(false).catch(() => undefined);
    }
    const activation = keepAwake;
    keepAwake = null;
    // Every conversation shares the tag, so a newer one must keep its lock.
    activation
      ?.then(() => (keepAwake === null ? deactivateKeepAwake(KEEP_AWAKE_TAG) : undefined))
      .catch(() => undefined);
  }
});
