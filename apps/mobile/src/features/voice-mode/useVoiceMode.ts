import { useAtomSet } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type {
  VoiceModePhase,
  VoiceModeState,
  VoiceSessionTarget,
} from "@t3tools/client-runtime/voice-mode";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react-native";
import { useCallback, useSyncExternalStore } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { supportsBackgroundVoice } from "./voiceAudio";
import { startMobileVoice, voiceMode } from "./voiceMode";

export function useVoiceModeState(): VoiceModeState {
  return useSyncExternalStore(voiceMode.subscribe, voiceMode.getState);
}

export function useActiveVoiceTarget() {
  return useSyncExternalStore(voiceMode.subscribe, () => {
    const state = voiceMode.getState();
    return state.phase === "idle" ? null : state.target;
  });
}

/** This thread's conversation phase. A primitive, so captions do not re-render the caller. */
export function useVoiceModePhase(target: VoiceSessionTarget): VoiceModePhase {
  const { environmentId, threadId } = target;
  const getSnapshot = useCallback(
    () =>
      voiceMode.isActiveFor({ environmentId, threadId }) ? voiceMode.getState().phase : "idle",
    [environmentId, threadId],
  );
  return useSyncExternalStore(voiceMode.subscribe, getSnapshot);
}

export const focusedVoiceStripAtom = Atom.make<VoiceSessionTarget | null>(null);

export function useFocusedVoiceStrip(target: VoiceSessionTarget | null) {
  const setFocused = useAtomSet(focusedVoiceStripAtom);
  useFocusEffect(
    useCallback(() => {
      if (!target) return;
      setFocused(target);
      return () => setFocused((current) => (current === target ? null : current));
    }, [target, setFocused]),
  );
}

export function offerVoiceCall(
  target: VoiceSessionTarget,
  m: MessageResolver,
  stillAllowed?: () => boolean,
) {
  const previous = voiceMode.getState();
  if (previous.phase !== "idle") return;
  const start = (background: boolean) => {
    if (voiceMode.getState() !== previous || stillAllowed?.() === false) return;
    const { session } = appAtomRegistry.get(voiceInputAtom);
    if (voiceInputBlocksSubmission(session.getSnapshot().state)) return;
    startMobileVoice(target, background);
  };
  Dialog.alert(
    m(msg`Start or pick up voice here?`),
    supportsBackgroundVoice
      ? m(
          msg`This ends any call for this session on another device. Background audio keeps your microphone on when you leave the app or lock the screen.`,
        )
      : m(msg`This ends any call for this session on another device.`),
    [
      { text: m(msg`Cancel`), style: "cancel" },
      ...(supportsBackgroundVoice
        ? [{ text: m(msg`Allow background audio`), onPress: () => start(true) }]
        : []),
      { text: m(msg`In app only`), onPress: () => start(false) },
    ],
    { cancelable: true },
  );
}
