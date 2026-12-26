import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { VoiceSessionTarget } from "@t3tools/client-runtime/voice-mode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { isAppActive, subscribeAppActive } from "../../lib/appState";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useProject, useQuietThreadShellSelector } from "../../state/entities";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";
import { VoiceCallControls } from "./ComposerVoiceMode";
import {
  focusedVoiceStripAtom,
  offerVoiceCall,
  useActiveVoiceTarget,
  useVoiceModePhase,
} from "./useVoiceMode";
import { voiceMode } from "./voiceMode";
import {
  resolveVoiceModeNotice,
  resolveVoiceStripStatus,
  VOICE_STRIP_STATUS_LABEL,
} from "./voiceModePresentation";

export function GlobalVoiceCall() {
  const target = useActiveVoiceTarget();
  const focused = useAtomValue(focusedVoiceStripAtom);
  const gt = useGT();
  const m = useMessages();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Present remote endings once, including calls that ended while locked.
  useEffect(() => {
    const report = () => {
      if (!isAppActive()) return;
      const state = voiceMode.getState();
      const notice = resolveVoiceModeNotice(state, m);
      if (!notice || !state.target) return;
      const ended = state.target;
      voiceMode.dismiss();
      const dismissed = voiceMode.getState();
      const moved = state.endedReason === "replaced";
      const canRetry = moved || state.error !== null || state.endedReason === "transport_closed";
      const retry = {
        text: moved ? gt`Pick up here` : gt`Retry`,
        onPress: () => {
          if (voiceMode.getState() === dismissed) offerVoiceCall(ended, m);
        },
      };
      Dialog.alert(notice.title, notice.message, [
        { text: gt`OK`, style: "cancel" },
        ...(canRetry ? [retry] : []),
      ]);
    };
    report();
    const unsubscribe = voiceMode.subscribe(report);
    const unsubscribeActive = subscribeAppActive(report);
    return () => {
      unsubscribe();
      unsubscribeActive();
    };
  }, [gt, m]);

  if (!target || target === focused) return null;
  const bar = <VoiceCallBar target={target} />;
  return Platform.OS === "ios" ? <FullWindowOverlay>{bar}</FullWindowOverlay> : bar;
}

function VoiceCallBar({ target }: { readonly target: VoiceSessionTarget }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const phase = useVoiceModePhase(target);
  const muted = useSyncExternalStore(voiceMode.subscribe, () => voiceMode.getState().muted);
  const ref = scopeThreadRef(
    EnvironmentId.make(target.environmentId),
    ThreadId.make(target.threadId),
  );
  const title = useQuietThreadShellSelector(ref, (thread) => thread?.title);
  const projectId = useQuietThreadShellSelector(ref, (thread) => thread?.projectId);
  const project = useProject(projectId ? scopeProjectRef(ref.environmentId, projectId) : null);
  const { presentation } = useEnvironmentPresentation(ref.environmentId);
  const status = resolveVoiceStripStatus({ phase, muted, speaking: false });
  const address = [
    m(VOICE_STRIP_STATUS_LABEL[status]),
    project?.title,
    presentation?.entry.target.label,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View
      pointerEvents="box-none"
      className="absolute items-center"
      style={{ top: insets.top + 60, left: insets.left + 12, right: insets.right + 12 }}
    >
      <View className="w-full max-w-[360px] flex-row items-center gap-1 rounded-full border border-border bg-card py-1 pl-4 pr-2 shadow-md shadow-black/10">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Return to voice conversation`}
          accessibilityValue={{ text: [title, address].filter(Boolean).join(" · ") }}
          className="min-h-[44px] min-w-0 flex-1 flex-row items-center gap-2 active:opacity-70"
          onPress={() => {
            if (!voiceMode.isActiveFor(target) || !rootNavigationRef.isReady()) return;
            rootNavigationRef.dispatch(selectWorkspaceDetail({ name: "Thread", params: target }));
          }}
        >
          <SymbolView name="waveform" size={20} tintColorClassName="accent-primary" />
          <View className="flex-1">
            <Text numberOfLines={1} className="text-sm font-t3-medium text-foreground">
              {title || gt`Return to voice conversation`}
            </Text>
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {address}
            </Text>
          </View>
          <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon-muted" />
        </Pressable>
        <VoiceCallControls muted={muted} target={target} />
      </View>
    </View>
  );
}
