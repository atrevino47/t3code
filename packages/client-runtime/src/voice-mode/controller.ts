// oxlint-disable effecttsgo/global-timers -- WebRTC lifecycle runs on platform callbacks, outside an Effect runtime.
import { mSource, msg, type M } from "gt-i18n";
import type {
  ProviderVoiceSessionEvent,
  ProviderVoiceTranscriptRole,
} from "@t3tools/contracts/provider";

import { deadlineAfter, deadlineStore } from "../clock.ts";

/** Clients own WebRTC audio; environments relay only signaling and captions.
 * Structural interfaces support both browser and React Native WebRTC. */

export interface VoiceMediaTrack {
  enabled: boolean;
  addEventListener?(type: "ended", listener: () => void): void;
  stop(): void;
}

export interface VoiceMediaStream {
  getTracks(): ReadonlyArray<VoiceMediaTrack>;
  getAudioTracks(): ReadonlyArray<VoiceMediaTrack>;
  /** react-native-webrtc frees the native stream here; browsers have no equivalent. */
  release?(): void;
}

interface VoiceSessionDescription {
  readonly sdp?: string | null | undefined;
}

interface VoiceStatsReport {
  forEach(callback: (stat: { readonly type?: string; readonly kind?: string }) => void): void;
}

interface VoiceEventsChannel {
  close(): void;
}

export interface VoicePeerConnection {
  readonly connectionState: string;
  readonly iceGatheringState: string;
  readonly localDescription: VoiceSessionDescription | null;
  addTrack(track: never, stream: never): unknown;
  createDataChannel(label: string, options?: { readonly ordered?: boolean }): VoiceEventsChannel;
  createOffer(): Promise<VoiceSessionDescription>;
  setLocalDescription(description: never): Promise<void>;
  setRemoteDescription(description: never): Promise<void>;
  getStats(): Promise<VoiceStatsReport>;
  addEventListener(
    type: "track" | "connectionstatechange" | "icegatheringstatechange",
    listener: (event: never) => void,
  ): void;
  removeEventListener?(type: "icegatheringstatechange", listener: () => void): void;
  close(): void;
}

export interface VoiceSessionTarget {
  readonly environmentId: string;
  readonly threadId: string;
}

export interface VoiceSessionHandlers {
  readonly onEvent: (event: ProviderVoiceSessionEvent) => void;
  readonly onError: (message: string) => void;
  readonly onEnd: () => void;
}

interface VoiceAudioSession {
  readonly onConnected?: () => void;
  /** A native deadline can keep running while the platform suspends JS timers. */
  readonly onReconnecting?: (timeoutMs: number, expired: () => void) => void;
}

export interface VoiceModePlatform {
  readonly resolveMessage?: M;
  readonly validateTarget?: (target: VoiceSessionTarget) => Promise<void>;
  readonly requestMicrophonePermission?: () => Promise<{ readonly granted: boolean }>;
  /** Prepare native audio after permission. Aborted on every exit, including during startup. */
  readonly prepareAudio?: (signal: AbortSignal) => Promise<VoiceAudioSession | void>;
  readonly createPeerConnection: () => VoicePeerConnection;
  /** Resolves an echo-cancelled microphone stream, prompting for permission if needed. */
  readonly getMicrophone: () => Promise<VoiceMediaStream>;
  /** Plays the assistant's audio. Returns a disposer. */
  readonly playRemoteAudio: (stream: VoiceMediaStream) => () => void;
  /** Opens `provider.voice.session`. Returns a cancel function that ends the conversation. */
  readonly openSession: (
    input: VoiceSessionTarget & { readonly offerSdp: string },
    handlers: VoiceSessionHandlers,
  ) => () => void;
}

export type VoiceModePhase = "idle" | "connecting" | "active" | "reconnecting";

export interface VoiceCaption {
  readonly role: ProviderVoiceTranscriptRole;
  readonly text: string;
  readonly final: boolean;
}

export interface VoiceModeState {
  readonly phase: VoiceModePhase;
  /** The conversation's thread; kept after it ends so its error or end notice can show there. */
  readonly target: VoiceSessionTarget | null;
  readonly muted: boolean;
  /** Recent captions, oldest first. Ephemeral: they vanish when the conversation ends. */
  readonly captions: ReadonlyArray<VoiceCaption>;
  readonly error: string | null;
  /** Why the last conversation ended when the user did not end it. */
  readonly endedReason: string | null;
}

/** Mic and speaker loudness in 0..1, sampled while a conversation is active. */
export interface VoiceLevels {
  readonly microphone: number;
  readonly speaker: number;
}

const VOICE_CONNECT_TIMEOUT_MS = 20_000;
const VOICE_RECOVERY_TIMEOUT_MS = 12_000;
const LEVEL_SAMPLE_INTERVAL_MS = 100;
const MAX_CAPTIONS = 4;
const MAX_CAPTION_CHARS = 1024;

export const INITIAL_VOICE_MODE_STATE: VoiceModeState = {
  phase: "idle",
  target: null,
  muted: false,
  captions: [],
  error: null,
  endedReason: null,
};

/** Appends a streaming caption delta, continuing the speaker's open caption. */
export function appendVoiceCaption(
  captions: ReadonlyArray<VoiceCaption>,
  role: ProviderVoiceTranscriptRole,
  delta: string,
): ReadonlyArray<VoiceCaption> {
  const openIndex = captions.findLastIndex((caption) => caption.role === role && !caption.final);
  if (openIndex === -1) {
    return [
      ...captions,
      { role, text: delta.trimStart().slice(-MAX_CAPTION_CHARS), final: false },
    ].slice(-MAX_CAPTIONS);
  }
  const open = captions[openIndex]!;
  const text = (open.text + delta).slice(-MAX_CAPTION_CHARS);
  return captions.map((caption, index) => (index === openIndex ? { ...caption, text } : caption));
}

/** Settles the speaker's open caption with the final transcript text. */
export function finishVoiceCaption(
  captions: ReadonlyArray<VoiceCaption>,
  role: ProviderVoiceTranscriptRole,
  text: string,
): ReadonlyArray<VoiceCaption> {
  const finalText = text.trim().slice(-MAX_CAPTION_CHARS);
  const openIndex = captions.findLastIndex((caption) => caption.role === role && !caption.final);
  if (openIndex === -1) {
    return finalText
      ? [...captions, { role, text: finalText, final: true }].slice(-MAX_CAPTIONS)
      : captions;
  }
  if (!finalText) return captions.filter((_, index) => index !== openIndex);
  return captions.map((caption, index) =>
    index === openIndex ? { role, text: finalText, final: true } : caption,
  );
}

/** User-facing text for why a conversation ended without the user stopping it. */
export function describeVoiceEnd(reason: string, resolve: M = mSource): string {
  switch (reason) {
    case "replaced":
      return resolve(msg`Voice conversation moved to another window or device.`);
    case "ended":
      return resolve(msg`Voice conversation ended.`);
    default:
      return resolve(msg`Voice conversation ended: ${reason.replaceAll("_", " ")}.`);
  }
}

function describeError(cause: unknown, resolve: M = mSource): string {
  if (cause && typeof cause === "object" && "name" in cause) {
    const name = String((cause as { name: unknown }).name);
    if (name === "NotAllowedError" || name === "SecurityError") {
      return resolve(msg`Microphone access was denied.`);
    }
    if (name === "NotFoundError") return resolve(msg`No microphone was found.`);
  }
  if (cause instanceof Error && cause.message) return cause.message;
  return resolve(msg`Voice conversation failed.`);
}

interface ActiveSession {
  readonly audio: AbortController;
  route?: VoiceAudioSession;
  recoverUntil: number | null;
  readonly target: VoiceSessionTarget;
  microphone: VoiceMediaStream | null;
  peer: VoicePeerConnection | null;
  events: VoiceEventsChannel | null;
  cancelSession: (() => void) | null;
  cancelIceGathering: (() => void) | null;
  stopRemoteAudio: (() => void) | null;
  backendStarted: boolean;
  peerConnected: boolean;
  connectTimer: ReturnType<typeof setTimeout> | null;
  levelTimer: ReturnType<typeof setInterval> | null;
  sampling: boolean;
}

/**
 * Owns at most one voice conversation. Starting on another thread ends the
 * current one first, since the microphone is exclusive.
 */
export class VoiceModeController {
  private state: VoiceModeState = INITIAL_VOICE_MODE_STATE;
  private session: ActiveSession | null = null;
  private readonly listeners = new Set<(state: VoiceModeState) => void>();
  private readonly levelListeners = new Set<(levels: VoiceLevels) => void>();

  private readonly platform: VoiceModePlatform;

  constructor(platform: VoiceModePlatform) {
    this.platform = platform;
  }

  getState = (): VoiceModeState => this.state;

  subscribe = (listener: (state: VoiceModeState) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeLevels = (listener: (levels: VoiceLevels) => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  isActiveFor(target: VoiceSessionTarget): boolean {
    const current = this.state.target;
    return (
      this.state.phase !== "idle" &&
      current !== null &&
      current.environmentId === target.environmentId &&
      current.threadId === target.threadId
    );
  }

  toggle(target: VoiceSessionTarget): void {
    if (this.isActiveFor(target)) {
      this.stop();
    } else {
      void this.start(target);
    }
  }

  async start(target: VoiceSessionTarget): Promise<void> {
    this.stop();
    const session: ActiveSession = {
      audio: new AbortController(),
      recoverUntil: null,
      target,
      microphone: null,
      peer: null,
      events: null,
      cancelSession: null,
      cancelIceGathering: null,
      stopRemoteAudio: null,
      backendStarted: false,
      peerConnected: false,
      connectTimer: null,
      levelTimer: null,
      sampling: false,
    };
    this.session = session;
    this.setState({
      ...INITIAL_VOICE_MODE_STATE,
      phase: "connecting",
      target,
      muted: this.state.muted,
    });

    try {
      await this.platform.validateTarget?.(target);
      if (this.session !== session) return;
      const resolveMessage = this.platform.resolveMessage ?? mSource;
      if (this.platform.requestMicrophonePermission) {
        const permission = await this.platform.requestMicrophonePermission();
        if (this.session !== session) return;
        if (!permission.granted) {
          this.fail(session, resolveMessage(msg`Microphone access was denied.`));
          return;
        }
      }
      if (this.platform.prepareAudio) {
        const route = await this.platform.prepareAudio(session.audio.signal);
        if (this.session !== session) return;
        if (route) session.route = route;
      }
      const microphone = await this.platform.getMicrophone();
      if (this.session !== session) {
        for (const track of microphone.getTracks()) track.stop();
        microphone.release?.();
        return;
      }
      session.microphone = microphone;
      // Timed from here so a first-run permission prompt doesn't count against it.
      session.connectTimer = setTimeout(
        () => this.fail(session, "Voice connection timed out."),
        VOICE_CONNECT_TIMEOUT_MS,
      );
      const audioTracks = microphone.getAudioTracks();
      const microphoneLost = () =>
        this.fail(session, resolveMessage(msg`No microphone was found.`));
      if (audioTracks.length === 0) {
        microphoneLost();
        return;
      }

      const peer = this.platform.createPeerConnection();
      session.peer = peer;
      peer.addEventListener(
        "track",
        (event: { readonly streams?: ReadonlyArray<VoiceMediaStream> }) => {
          const [remote] = event.streams ?? [];
          if (!remote || this.session !== session) return;
          session.stopRemoteAudio?.();
          session.stopRemoteAudio = this.platform.playRemoteAudio(remote);
        },
      );
      peer.addEventListener("connectionstatechange", () => {
        if (this.session !== session) return;
        const lost = () => this.fail(session, resolveMessage(msg`Voice connection was lost.`));
        // Mobile timers may be suspended during a lock. Never accept a late recovery.
        if (deadlineStore(session.recoverUntil).getSnapshot()) {
          lost();
          return;
        }
        session.peerConnected = peer.connectionState === "connected";
        if (session.peerConnected) {
          this.maybeActivate(session);
        } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
          lost();
        } else if (this.state.phase === "active") {
          // ICE retries on the existing peer. Replaying openSession would evict a newer device.
          session.recoverUntil = deadlineAfter(VOICE_RECOVERY_TIMEOUT_MS);
          const expired = () => {
            if (session.connectTimer === timer) lost();
          };
          const timer = setTimeout(expired, VOICE_RECOVERY_TIMEOUT_MS);
          session.connectTimer = timer;
          this.setState({ ...this.state, phase: "reconnecting" });
          if (this.session === session && session.connectTimer === timer) {
            session.route?.onReconnecting?.(VOICE_RECOVERY_TIMEOUT_MS, expired);
          }
        }
      });
      for (const track of audioTracks) {
        track.enabled = !this.state.muted;
        track.addEventListener?.("ended", microphoneLost);
        peer.addTrack(track as never, microphone as never);
      }
      // Codex's realtime transport requires the ordered events channel in the offer.
      session.events = peer.createDataChannel("oai-events", { ordered: true });
      const offer = await peer.createOffer();
      if (this.session !== session) return;
      await peer.setLocalDescription(offer as never);
      if (this.session !== session) return;
      if (peer.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          const finish = () => {
            peer.removeEventListener?.("icegatheringstatechange", onChange);
            session.cancelIceGathering = null;
            resolve();
          };
          const onChange = () => {
            if (peer.iceGatheringState === "complete") finish();
          };
          session.cancelIceGathering = finish;
          peer.addEventListener("icegatheringstatechange", onChange);
          onChange();
        });
      }
      if (this.session !== session) return;
      const offerSdp = peer.localDescription?.sdp;
      if (!offerSdp) throw new Error("Could not create a voice connection offer.");

      const cancelSession = this.platform.openSession(
        { ...target, offerSdp },
        {
          onEvent: (event) => this.handleEvent(session, event),
          onError: (message) => this.fail(session, message),
          onEnd: () => this.end(session, null),
        },
      );
      if (this.session === session) session.cancelSession = cancelSession;
      else cancelSession();
    } catch (cause) {
      this.fail(session, describeError(cause, this.platform.resolveMessage));
    }
  }

  stop(): void {
    const session = this.session;
    if (!session) return;
    this.teardown(session);
    this.setState({ ...INITIAL_VOICE_MODE_STATE, muted: this.state.muted });
  }

  setMuted(muted: boolean): void {
    for (const track of this.session?.microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    this.setState({ ...this.state, muted });
  }

  toggleMuted(): void {
    this.setMuted(!this.state.muted);
  }

  /** Clears a finished conversation's error or end notice. */
  dismiss(): void {
    if (this.state.phase !== "idle") return;
    this.setState({ ...this.state, error: null, endedReason: null });
  }

  private handleEvent(session: ActiveSession, event: ProviderVoiceSessionEvent): void {
    if (this.session !== session) return;
    switch (event.type) {
      case "answer":
        session.peer
          ?.setRemoteDescription({ type: "answer", sdp: event.sdp } as never)
          .catch((cause: unknown) =>
            this.fail(session, describeError(cause, this.platform.resolveMessage)),
          );
        return;
      case "started":
        session.backendStarted = true;
        this.maybeActivate(session);
        return;
      case "transcript.delta":
        this.setState({
          ...this.state,
          captions: appendVoiceCaption(this.state.captions, event.role, event.delta),
        });
        return;
      case "transcript.done":
        this.setState({
          ...this.state,
          captions: finishVoiceCaption(this.state.captions, event.role, event.text),
        });
        return;
      case "closed":
        this.end(session, event.reason ?? null);
        return;
    }
  }

  private maybeActivate(session: ActiveSession): void {
    if (!session.backendStarted || !session.peerConnected || this.state.phase === "active") return;
    if (session.connectTimer) clearTimeout(session.connectTimer);
    session.connectTimer = null;
    session.recoverUntil = null;
    session.levelTimer ??= setInterval(() => this.sampleLevels(session), LEVEL_SAMPLE_INTERVAL_MS);
    this.setState({ ...this.state, phase: "active" });
    if (this.session === session && session.peerConnected) session.route?.onConnected?.();
  }

  private sampleLevels(session: ActiveSession): void {
    // Native getStats serializes the whole report, so never stack calls.
    if (
      !session.peerConnected ||
      this.levelListeners.size === 0 ||
      !session.peer ||
      session.sampling
    )
      return;
    session.sampling = true;
    session.peer
      .getStats()
      .finally(() => {
        session.sampling = false;
      })
      .then((report) => {
        if (this.session !== session) return;
        let microphone = 0;
        let speaker = 0;
        report.forEach((stat) => {
          const level = (stat as { readonly audioLevel?: unknown }).audioLevel;
          if (typeof level !== "number" || stat.kind !== "audio") return;
          if (stat.type === "media-source") microphone = Math.max(microphone, level);
          else if (stat.type === "inbound-rtp") speaker = Math.max(speaker, level);
        });
        const levels = { microphone: this.state.muted ? 0 : microphone, speaker };
        for (const listener of this.levelListeners) listener(levels);
      })
      .catch(() => undefined);
  }

  private end(session: ActiveSession, reason: string | null): void {
    if (this.session !== session) return;
    this.teardown(session);
    this.setState({
      ...INITIAL_VOICE_MODE_STATE,
      target: session.target,
      muted: this.state.muted,
      endedReason: reason ?? "ended",
    });
  }

  private fail(session: ActiveSession, message: string): void {
    if (this.session !== session) return;
    this.teardown(session);
    this.setState({
      ...INITIAL_VOICE_MODE_STATE,
      target: session.target,
      muted: this.state.muted,
      error: message,
    });
  }

  private teardown(session: ActiveSession): void {
    if (this.session === session) this.session = null;
    if (session.connectTimer) clearTimeout(session.connectTimer);
    if (session.levelTimer) clearInterval(session.levelTimer);
    session.cancelIceGathering?.();
    for (const track of session.microphone?.getTracks() ?? []) track.stop();
    session.cancelSession?.();
    session.stopRemoteAudio?.();
    session.events?.close();
    session.peer?.close();
    session.microphone?.release?.();
    session.audio.abort();
    for (const listener of this.levelListeners) listener({ microphone: 0, speaker: 0 });
  }

  private setState(next: VoiceModeState): void {
    this.state = next;
    // Read the latest state per listener: an earlier listener may have changed it.
    // oxlint-disable-next-line unicorn/no-useless-spread -- A notification can mutate subscriptions re-entrantly; iterate a snapshot.
    for (const listener of [...this.listeners]) listener(this.state);
  }
}
