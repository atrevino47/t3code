import { Link } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { VoiceSessionTarget } from "@t3tools/client-runtime/voice-mode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { AudioLinesIcon, MicIcon, MicOffIcon, SquareIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { useProject, useQuietThreadShellSelector } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { useThreadTitle } from "~/state/threadTitles";
import { buildThreadRouteParams } from "~/threadRoutes";
import { voiceMode } from "~/voice/voiceMode";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";

function currentCall() {
  const state = voiceMode.getState();
  return state.phase === "idle" ? null : state.target;
}

/** The live microphone stays bound to its original thread as the user navigates. */
export function GlobalVoiceConversation({ shown }: { shown: ScopedThreadRef | null }) {
  // Captions and level updates never need to render the global controls.
  const target = useSyncExternalStore(voiceMode.subscribe, currentCall, currentCall);
  if (
    !target ||
    (shown?.threadId === target.threadId && shown.environmentId === target.environmentId)
  )
    return null;
  return <OngoingCall target={target} />;
}

const currentPhase = () => voiceMode.getState().phase;
const currentMute = () => voiceMode.getState().muted;

function OngoingCall({ target }: { target: VoiceSessionTarget }) {
  const gt = useGT();
  const phase = useSyncExternalStore(voiceMode.subscribe, currentPhase, currentPhase);
  const muted = useSyncExternalStore(voiceMode.subscribe, currentMute, currentMute);
  const ref = scopeThreadRef(
    EnvironmentId.make(target.environmentId),
    ThreadId.make(target.threadId),
  );
  const machine = useEnvironmentLabel(ref.environmentId);
  const projectId = useQuietThreadShellSelector(ref, (shell) => shell?.projectId);
  const project = useProject(projectId ? scopeProjectRef(ref.environmentId, projectId) : null);
  const title = useThreadTitle(ref, ref.environmentId) || gt`Untitled thread`;
  const status =
    phase === "reconnecting"
      ? gt`Reconnecting…`
      : phase !== "active"
        ? gt`Connecting voice…`
        : muted
          ? gt`Muted`
          : gt`Voice connected`;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div
        className={cn(
          VOICE_LEVEL_PILL_SURFACE,
          "pointer-events-auto flex max-w-full items-center gap-1 rounded-full p-1 [-webkit-app-region:no-drag]",
        )}
      >
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          title={gt`Open thread`}
          className="flex min-w-0 items-center gap-2 rounded-full px-3 py-0.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {phase === "active" ? (
            <AudioLinesIcon className="size-4 shrink-0" aria-hidden />
          ) : (
            <Spinner size="sm" />
          )}
          <span className="min-w-0 max-w-72">
            <span className="block truncate text-xs font-medium" dir="auto">
              {title}
            </span>
            <span className="block truncate text-2xs text-muted-foreground">
              {[status, project?.title, machine].filter(Boolean).join(" · ")}
            </span>
          </span>
        </Link>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm-pill"
          aria-label={muted ? gt`Unmute voice` : gt`Mute voice`}
          onClick={() => voiceMode.toggleMuted()}
        >
          {muted ? <MicOffIcon aria-hidden /> : <MicIcon aria-hidden />}
        </Button>
        <Button
          type="button"
          variant="ghost-destructive"
          size="icon-sm-pill"
          aria-label={gt`Stop the voice conversation`}
          onClick={() => voiceMode.stop()}
        >
          <SquareIcon className="fill-current" aria-hidden />
        </Button>
      </div>
    </div>
  );
}
