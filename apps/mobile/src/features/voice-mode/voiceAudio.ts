import { requireOptionalNativeModule } from "expo";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import { isAppActive } from "../../lib/appState";
import { uuidv4 } from "../../lib/uuid";

interface AndroidVoiceAudio {
  startVoiceCall(id: string, background: boolean, title: string, end: string): Promise<void>;
  stopVoiceCall(id: string): Promise<void>;
  setVoiceCallTimeout(id: string, timeoutMs: number): Promise<boolean>;
  addListener(
    event: "onVoiceCallEnd",
    listener: (event: { id: string }) => void,
  ): { remove(): void };
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidVoiceAudio>("T3VoiceTranscription")
    : null;
// Older Android builds have WebRTC but no microphone foreground service.
const androidAudio = native?.startVoiceCall ? native : null;
export const supportsBackgroundVoice = Platform.OS === "ios" || androidAudio !== null;

export async function prepareVoiceAudio(
  signal: AbortSignal,
  background: boolean,
  stop: () => void,
) {
  const id = uuidv4();
  const cancel = () => {
    if (!signal.aborted) stop();
  };
  const owner = acquireAudioSession(androidAudio ? "nativeCall" : "recording", cancel);
  const subscription = androidAudio?.addListener("onVoiceCallEnd", (event) => {
    if (event.id === id) cancel();
  });
  signal.addEventListener("abort", () => {
    subscription?.remove();
    void androidAudio?.stopVoiceCall(id).catch(() => undefined);
    void releaseAudioSession(owner).catch(() => undefined);
  });

  const activate = () =>
    activateAudioSession(owner, {
      allowBluetoothRecording: true,
      backgroundPlayback: background,
      backgroundRecording: background,
    });
  if (!(await activate()) || signal.aborted) {
    cancel();
    return;
  }
  if (androidAudio) {
    const m = await getMessages();
    if (signal.aborted || !isAppActive()) {
      cancel();
      return;
    }
    await androidAudio.startVoiceCall(
      id,
      background,
      m(msg`Voice conversation`),
      m(msg`End voice conversation`),
    );
    if (!background) return;
    return {
      onConnected: () => void androidAudio.setVoiceCallTimeout(id, 0).catch(cancel),
      onReconnecting: (timeoutMs: number, expired: () => void) => {
        void androidAudio
          .setVoiceCallTimeout(id, timeoutMs)
          .then((timedOut) => {
            if (timedOut && !signal.aborted) expired();
          })
          .catch(cancel);
      },
    };
  }
  if (Platform.OS === "ios") {
    // WebRTC resets AVAudioSession on first playout. Reapply the HFP and lock-screen options then.
    return { onConnected: () => void activate().catch(cancel) };
  }
}
