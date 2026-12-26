import { describe, expect, it, vi } from "vite-plus/test";

import {
  appendVoiceCaption,
  finishVoiceCaption,
  VoiceModeController,
  type VoiceMediaStream,
  type VoiceModePlatform,
  type VoicePeerConnection,
  type VoiceSessionHandlers,
} from "./controller.ts";

const target = { environmentId: "env-1", threadId: "thread-1" };

function makeFakePlatform(options: { readonly denyMicrophone?: boolean } = {}) {
  let onEnded: (() => void) | undefined;
  const track = {
    enabled: true,
    stopped: false,
    stop: () => void (track.stopped = true),
    addEventListener: (_type: "ended", listener: () => void) => {
      onEnded = listener;
    },
    unplug: () => onEnded?.(),
  };
  const microphone: VoiceMediaStream & { released: boolean } = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    released: false,
    release: () => void (microphone.released = true),
  };
  const listeners = new Map<string, (event: never) => void>();
  const peer = {
    connectionState: "new",
    iceGatheringState: "complete",
    localDescription: { sdp: "v=offer\r\n" },
    closed: false,
    remoteSdp: null as string | null,
    dataChannels: [] as { label: string; ordered?: boolean; closed: boolean }[],
    addTrack: () => undefined,
    createDataChannel: (label: string, options: { ordered?: boolean }) => {
      const channel = { label, ...options, closed: false };
      peer.dataChannels.push(channel);
      return { close: () => void (channel.closed = true) };
    },
    createOffer: async () => {
      // The events channel must be present when WebRTC builds the offer.
      if (!peer.dataChannels.some((channel) => channel.label === "oai-events" && channel.ordered))
        throw new Error("Missing ordered events channel.");
      return { sdp: "v=offer\r\n" };
    },
    setLocalDescription: async () => undefined,
    setRemoteDescription: async (description: { sdp: string }) => {
      peer.remoteSdp = description.sdp;
    },
    getStats: async () => ({ forEach: () => undefined }),
    addEventListener: (type: string, listener: (event: never) => void) =>
      void listeners.set(type, listener),
    close: () => void (peer.closed = true),
    connect: (state = "connected") => {
      peer.connectionState = state;
      listeners.get("connectionstatechange")?.({} as never);
    },
  };
  const sessions: Array<{
    readonly offerSdp: string;
    readonly handlers: VoiceSessionHandlers;
    cancelled: boolean;
  }> = [];
  const platform: VoiceModePlatform = {
    createPeerConnection: () => peer as unknown as VoicePeerConnection,
    getMicrophone: async () => {
      if (options.denyMicrophone) {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      }
      return microphone;
    },
    playRemoteAudio: () => () => undefined,
    openSession: (input, handlers) => {
      const session = { offerSdp: input.offerSdp, handlers, cancelled: false };
      sessions.push(session);
      return () => void (session.cancelled = true);
    },
  };
  return { platform, peer, track, microphone, sessions };
}

async function startConversation() {
  const fake = makeFakePlatform();
  const controller = new VoiceModeController(fake.platform);
  await controller.start(target);
  const session = fake.sessions[0]!;
  return { ...fake, controller, session };
}

describe("VoiceModeController", () => {
  it("sends the locally gathered ICE candidates with the offer", async () => {
    const fake = makeFakePlatform();
    const ready = Promise.withResolvers<void>();
    fake.peer.iceGatheringState = "gathering";
    fake.peer.setLocalDescription = async () => {
      ready.resolve();
    };
    const controller = new VoiceModeController(fake.platform);
    const starting = controller.start(target);
    await ready.promise;
    expect(fake.sessions).toHaveLength(0);
    fake.peer.localDescription = { sdp: "v=offer\r\na=candidate:gathered\r\n" };
    fake.peer.iceGatheringState = "complete";
    await starting;
    expect(fake.sessions[0]?.offerSdp).toContain("a=candidate:gathered");
    controller.stop();
  });

  it("checks the provider session before requesting microphone access", async () => {
    const fake = makeFakePlatform();
    let microphoneRequested = false;
    const controller = new VoiceModeController({
      ...fake.platform,
      validateTarget: () => Promise.reject(new Error("Send a message first.")),
      getMicrophone: async () => {
        microphoneRequested = true;
        return fake.platform.getMicrophone();
      },
    });
    await controller.start(target);
    expect(microphoneRequested).toBe(false);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState().error).toContain("Send a message first.");
  });

  it("never opens a microphone after stopping during the native permission prompt", async () => {
    const fake = makeFakePlatform();
    const prompted = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<{ granted: boolean }>();
    let captured = false;
    const controller = new VoiceModeController({
      ...fake.platform,
      requestMicrophonePermission: () => {
        prompted.resolve();
        return permission.promise;
      },
      getMicrophone: async () => {
        captured = true;
        return fake.microphone;
      },
    });
    const starting = controller.start(target);
    await prompted.promise;
    controller.stop();
    permission.resolve({ granted: true });
    await starting;
    expect(captured).toBe(false);
    expect(fake.sessions).toHaveLength(0);
  });

  it("cancels native audio preparation before a late service start can open the mic", async () => {
    const fake = makeFakePlatform();
    const preparing = Promise.withResolvers<AbortSignal>();
    const ready = Promise.withResolvers<void>();
    const capture = vi.fn(fake.platform.getMicrophone);
    const controller = new VoiceModeController({
      ...fake.platform,
      prepareAudio: (signal) => {
        preparing.resolve(signal);
        return ready.promise;
      },
      getMicrophone: capture,
    });
    const starting = controller.start(target);
    const signal = await preparing.promise;
    controller.stop();
    ready.resolve();
    await starting;
    expect(capture).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(true);
  });

  it("releases microphone capture that resolves after the user stops", async () => {
    const fake = makeFakePlatform();
    const requested = Promise.withResolvers<void>();
    const capture = Promise.withResolvers<VoiceMediaStream>();
    const controller = new VoiceModeController({
      ...fake.platform,
      getMicrophone: () => {
        requested.resolve();
        return capture.promise;
      },
    });
    const starting = controller.start(target);
    await requested.promise;
    controller.stop();
    capture.resolve(fake.microphone);
    await starting;
    expect(fake.track.stopped).toBe(true);
    expect(fake.microphone.released).toBe(true);
    expect(fake.sessions).toHaveLength(0);
  });

  it("cancels a session that fails before its disposer returns", async () => {
    const fake = makeFakePlatform();
    const controller = new VoiceModeController({
      ...fake.platform,
      openSession: (input, handlers) => {
        const cancel = fake.platform.openSession(input, handlers);
        handlers.onError("Session closed.");
        return cancel;
      },
    });
    await controller.start(target);
    expect(fake.sessions[0]?.cancelled).toBe(true);
    expect(fake.track.stopped).toBe(true);
    expect(fake.microphone.released).toBe(true);
    expect(fake.peer.closed).toBe(true);
    expect(controller.getState()).toMatchObject({ phase: "idle", error: "Session closed." });
  });

  it("negotiates WebRTC through the voice session and activates once both sides are up", async () => {
    const { controller, peer, session } = await startConversation();
    expect(peer.dataChannels).toEqual([{ label: "oai-events", ordered: true, closed: false }]);
    expect(session.offerSdp).toBe("v=offer\r\n");
    expect(controller.getState().phase).toBe("connecting");

    session.handlers.onEvent({ type: "answer", sdp: "v=answer\r\n" });
    await Promise.resolve();
    expect(peer.remoteSdp).toBe("v=answer\r\n");

    session.handlers.onEvent({ type: "started" });
    expect(controller.getState().phase).toBe("connecting");
    peer.connect();
    expect(controller.getState().phase).toBe("active");
    controller.stop();
  });

  it("recovers a brief network drop on the same muted call, then bounds a sustained outage", async () => {
    vi.useFakeTimers();
    try {
      const { controller, peer, session, track, sessions } = await startConversation();
      session.handlers.onEvent({ type: "started" });
      peer.connect();
      controller.toggleMuted();
      peer.connect("disconnected");
      expect(controller.getState()).toMatchObject({ phase: "reconnecting", target, muted: true });
      vi.advanceTimersByTime(3_000);
      peer.connect();
      vi.advanceTimersByTime(60_000);
      expect(controller.getState()).toMatchObject({ phase: "active", target, muted: true });
      expect(track.enabled).toBe(false);
      expect(track.stopped).toBe(false);
      peer.connect("disconnected");
      vi.advanceTimersByTime(60_000);
      expect(controller.getState()).toMatchObject({
        phase: "idle",
        error: "Voice connection was lost.",
      });
      expect(track.stopped).toBe(true);
      expect(session.cancelled).toBe(true);
      expect(sessions).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a native deadline while locked and ignores a late deadline from a recovered drop", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakePlatform();
      const deadlines: Array<() => void> = [];
      const controller = new VoiceModeController({
        ...fake.platform,
        prepareAudio: async () => ({
          onReconnecting: (_delay, expire) => deadlines.push(expire),
        }),
      });
      await controller.start(target);
      fake.sessions[0]!.handlers.onEvent({ type: "started" });
      fake.peer.connect();
      fake.peer.connect("disconnected");
      fake.peer.connect();
      fake.peer.connect("disconnected");
      deadlines[0]!();
      expect(controller.getState().phase).toBe("reconnecting");
      deadlines[1]!();
      expect(controller.getState()).toMatchObject({
        phase: "idle",
        error: "Voice connection was lost.",
      });
      expect(fake.track.stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never takes back a replaced call, even if the old peer reconnects", async () => {
    vi.useFakeTimers();
    try {
      const { controller, peer, session, track, sessions } = await startConversation();
      session.handlers.onEvent({ type: "started" });
      peer.connect();
      peer.connect("disconnected");
      session.handlers.onEvent({ type: "closed", reason: "replaced" });
      peer.connect();
      vi.advanceTimersByTime(60_000);
      expect(track.stopped).toBe(true);
      expect(sessions).toHaveLength(1);
      expect(controller.getState()).toMatchObject({
        phase: "idle",
        endedReason: "replaced",
        target,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases native capture and ends the call if the microphone disappears", async () => {
    const { controller, peer, session, track, microphone } = await startConversation();
    session.handlers.onEvent({ type: "started" });
    session.handlers.onEvent({ type: "answer", sdp: "v=answer\r\n" });
    peer.connect();
    expect(controller.getState().phase).toBe("active");
    track.unplug();
    expect(session.cancelled).toBe(true);
    expect(peer.dataChannels[0]?.closed).toBe(true);
    expect(peer.closed).toBe(true);
    expect(microphone.released).toBe(true);
    expect(controller.getState()).toMatchObject({
      phase: "idle",
      error: "No microphone was found.",
    });
  });

  it("keeps ephemeral captions and reports why Codex ended the conversation", async () => {
    const { controller, peer, session, track } = await startConversation();
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: "run the" });
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: " tests" });
    expect(controller.getState().captions).toEqual([
      { role: "user", text: "run the tests", final: false },
    ]);

    session.handlers.onEvent({ type: "closed", reason: "transport_closed" });
    const state = controller.getState();
    expect(state.phase).toBe("idle");
    expect(state.captions).toEqual([]);
    expect(state.endedReason).toBe("transport_closed");
    expect(state.target).toEqual(target);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
  });

  it("ends the server session and releases the microphone when the user stops", async () => {
    const { controller, peer, session, track } = await startConversation();
    controller.toggle(target);
    expect(session.cancelled).toBe(true);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
    expect(controller.getState()).toMatchObject({ phase: "idle", endedReason: null, error: null });
  });

  it("mutes by disabling the microphone track", async () => {
    const { controller, track } = await startConversation();
    controller.toggleMuted();
    expect(track.enabled).toBe(false);
    expect(controller.getState().muted).toBe(true);
    controller.toggleMuted();
    expect(track.enabled).toBe(true);
    controller.stop();
  });

  it("explains a denied microphone without opening a session", async () => {
    const fake = makeFakePlatform({ denyMicrophone: true });
    const controller = new VoiceModeController(fake.platform);
    await controller.start(target);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState()).toMatchObject({
      phase: "idle",
      error: "Microphone access was denied.",
    });
  });
});

describe("voice captions", () => {
  it("bounds the first streaming caption as well as later deltas", () => {
    const text = "a".repeat(1500) + "end";
    expect(appendVoiceCaption([], "user", text)).toEqual([
      { role: "user", text: text.slice(-1024), final: false },
    ]);
  });
  it("interleaves speakers and settles each with its final text", () => {
    let captions = appendVoiceCaption([], "user", "hello");
    captions = appendVoiceCaption(captions, "assistant", "Hi");
    captions = appendVoiceCaption(captions, "user", " there");
    captions = finishVoiceCaption(captions, "user", "Hello there.");
    expect(captions).toEqual([
      { role: "user", text: "Hello there.", final: true },
      { role: "assistant", text: "Hi", final: false },
    ]);
  });

  it("keeps only the most recent captions", () => {
    let captions = finishVoiceCaption([], "user", "one");
    for (const text of ["two", "three", "four", "five"]) {
      captions = finishVoiceCaption(captions, "assistant", text);
    }
    expect(captions.map((caption) => caption.text)).toEqual(["two", "three", "four", "five"]);
  });
});
