import * as NodeAssert from "node:assert/strict";

import type { ProviderVoiceSessionEvent } from "@t3tools/contracts/provider";
import { describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";

import {
  CodexVoiceSessionError,
  makeCodexVoice,
  readRealtimeDelegationInput,
  readSpeakableAnswer,
} from "./CodexVoice.ts";

const isCodexVoiceSessionError = Schema.is(CodexVoiceSessionError);

const PROVIDER_THREAD = "provider-thread-1";

function delegation(input: string) {
  return `<realtime_delegation>\n  <input>${input}</input>\n</realtime_delegation>`;
}

const makeFakeClient = Effect.gen(function* () {
  const handlers = new Map<string, Array<(payload: unknown) => Effect.Effect<void, Error>>>();
  const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
  let scheduledSpeechCount = 0;
  let closeOnStop = true;
  let account: unknown = { type: "chatgpt", planType: "plus", email: null };
  let config: unknown = { chatgpt_base_url: "https://chatgpt.com/backend-api" };
  let modelProvider = "openai";
  let history: ReadonlyArray<unknown> = [];
  let onHistory: Effect.Effect<void> = Effect.void;
  const historyRequests: Array<unknown> = [];
  let usage: unknown = { ordinaryUsageAllowed: true, rateLimits: {} };
  let onStart: Effect.Effect<void, CodexErrors.CodexAppServerError> = Effect.void;
  let onStop: Effect.Effect<void, CodexErrors.CodexAppServerError> = Effect.void;
  let onSpeech: Effect.Effect<void, CodexErrors.CodexAppServerError> = Effect.void;
  let onSpeechResponse: typeof onSpeech = Effect.void;
  const startRequested = yield* Deferred.make<void>();
  const secondStartRequested = yield* Deferred.make<void>();
  const thirdStartRequested = yield* Deferred.make<void>();
  const speechRequested = yield* Deferred.make<void>();
  const stopRequested = yield* Deferred.make<void>();
  const client = {
    request: (method: string, params: { threadId?: string; cwd?: string }) => {
      if (method === "thread/read")
        return Effect.succeed({
          thread: { id: params.threadId, cwd: "/voice-project", modelProvider },
        });
      if (method === "account/rateLimits/read") return Effect.succeed(usage);
      if (method === "account/read") return Effect.succeed({ account, requiresOpenaiAuth: true });
      if (method === "config/read") {
        NodeAssert.equal(params.cwd, "/voice-project");
        return Effect.succeed({ config, origins: {} });
      }
      return Effect.die(new Error("Unexpected request " + method));
    },
    handleServerNotification: (
      method: string,
      handler: (payload: unknown) => Effect.Effect<void, Error>,
    ) =>
      Effect.sync(() => {
        handlers.set(method, [...(handlers.get(method) ?? []), handler]);
      }),
    raw: {
      request: (method: string, params: unknown) => {
        if (method === "thread/turns/list") {
          historyRequests.push(params);
          return onHistory.pipe(Effect.as({ data: history }));
        }
        if (method === "thread/realtime/appendSpeech") scheduledSpeechCount += 1;
        return Effect.gen(function* () {
          if (method === "thread/realtime/appendSpeech") yield* onSpeech;
          requests.push({ method, params });
          if (method === "thread/realtime/start") {
            yield* Deferred.succeed(startRequested, undefined);
            if (requests.filter((request) => request.method === method).length === 2)
              yield* Deferred.succeed(secondStartRequested, undefined);
            if (requests.filter((request) => request.method === method).length === 3)
              yield* Deferred.succeed(thirdStartRequested, undefined);
            yield* onStart;
          }
          if (method === "thread/realtime/appendSpeech") {
            yield* Deferred.succeed(speechRequested, undefined);
            yield* onSpeechResponse;
          }
          if (method === "thread/realtime/stop") {
            yield* Deferred.succeed(stopRequested, undefined);
            yield* onStop;
            if (closeOnStop)
              yield* emit("thread/realtime/closed", {
                threadId: (params as { threadId: string }).threadId,
                reason: "old-session-closed",
              });
          }
          return {};
        });
      },
    },
  } as unknown as CodexClient.CodexAppServerClient["Service"];
  const emit = (method: string, payload: unknown) =>
    Effect.forEach(handlers.get(method) ?? [], (handler) => Effect.ignore(handler(payload)), {
      discard: true,
    });
  return {
    client,
    requests,
    historyRequests,
    setHistory: (turns: ReadonlyArray<unknown>, beforeRead: Effect.Effect<void> = Effect.void) => {
      history = turns;
      onHistory = beforeRead;
    },
    emit,
    startRequested,
    secondStartRequested,
    thirdStartRequested,
    speechRequested,
    get scheduledSpeechCount() {
      return scheduledSpeechCount;
    },
    setStart: (effect: typeof onStart) => {
      onStart = effect;
    },
    setStop: (effect: typeof onStop) => {
      onStop = effect;
    },
    setSpeech: (effect: typeof onSpeech) => {
      onSpeech = effect;
    },
    setSpeechResponse: (effect: typeof onSpeechResponse) => {
      onSpeechResponse = effect;
    },
    stopRequested,
    setAutoClose: (enabled: boolean) => {
      closeOnStop = enabled;
    },
    setModelProvider: (value: string) => {
      modelProvider = value;
    },
    setUsage: (value: unknown) => {
      usage = value;
    },
    setAccount: (value: unknown) => {
      account = value;
    },
    setConfig: (value: unknown) => {
      config = value;
    },
  };
});

const startVoice = Effect.gen(function* () {
  const fake = yield* makeFakeClient;
  const scope = yield* Scope.make();
  const voice = yield* makeCodexVoice(fake.client, scope);
  const fiber = yield* voice
    .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "v=offer\r\n" })
    .pipe(Stream.runCollect, Effect.forkChild);
  yield* Deferred.await(fake.startRequested);
  return { ...fake, fiber };
});

describe("readRealtimeDelegationInput", () => {
  it("unwraps and unescapes the spoken request", () => {
    NodeAssert.equal(
      readRealtimeDelegationInput(delegation("run the tests &amp; fix &lt;Foo&gt;")),
      "run the tests & fix <Foo>",
    );
  });

  it("ignores ordinary user messages", () => {
    NodeAssert.equal(readRealtimeDelegationInput("please fix the build"), undefined);
  });
});

describe("readSpeakableAnswer", () => {
  it("speaks final answers without the channel marker", () => {
    NodeAssert.equal(
      readSpeakableAnswer({ type: "agentMessage", text: "[FINAL] All green.", phase: null }),
      "All green.",
    );
    NodeAssert.equal(
      readSpeakableAnswer({ type: "agentMessage", text: "All green.", phase: "future_phase" }),
      undefined,
    );
  });

  it("keeps commentary and partial answers private", () => {
    NodeAssert.equal(
      readSpeakableAnswer({
        type: "agentMessage",
        text: "Still working.",
        phase: "partial_answer",
      }),
      undefined,
    );
    NodeAssert.equal(
      readSpeakableAnswer({ type: "agentMessage", text: "Looking…", phase: "commentary" }),
      undefined,
    );
    NodeAssert.equal(
      readSpeakableAnswer({ type: "agentMessage", text: "[COMMENTARY] Looking…", phase: null }),
      undefined,
    );
  });

  it("speaks a bounded result from long answers without reading code or hidden text", () => {
    const answer = readSpeakableAnswer({
      type: "agentMessage",
      phase: "final_answer",
      text:
        "**All 42 tests passed.**\n\n```sh\nprivate shell output\n```\n\n" +
        "More detail. ".repeat(500),
    });
    NodeAssert.ok(answer && answer.startsWith("All 42 tests passed."));
    NodeAssert.ok(answer.length < 1_000);
    NodeAssert.doesNotMatch(answer, /private shell output/);
    NodeAssert.match(answer, /thread/);
    for (const item of [
      { phase: "final_answer", text: "[ANALYSIS] Hidden." },
      { phase: "final_answer", text: "Hidden.", moderation: { display: { mode: "hide" } } },
      { phase: "final_answer", text: "Hidden.", delivery: "async" },
    ]) {
      NodeAssert.equal(readSpeakableAnswer({ type: "agentMessage", ...item }), undefined);
    }
  });
});

describe("makeCodexVoice", () => {
  it.effect("rejects non-subscription and custom routes before sending any SDP", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const denied = () =>
          voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "private" })
            .pipe(Stream.runCollect, Effect.flip);
        for (const account of [
          null,
          { type: "apiKey" },
          { type: "gcp" },
          { type: "amazonBedrock" },
          { type: "chatgpt", planType: "free" },
          { type: "chatgpt", planType: "unknown" },
          { type: "chatgpt", planType: "enterprise_cbp_usage_based" },
        ]) {
          fake.setAccount(account);
          NodeAssert.ok(isCodexVoiceSessionError(yield* denied()));
        }
        fake.setAccount({ type: "chatgpt", planType: "pro" });
        for (const config of [
          { model_provider: "proxy" },
          { chatgpt_base_url: "https://chatgpt.com/backend-api.example.org" },
          { openai_base_url: "https://api.openai.com/v1" },
          { experimental_realtime_webrtc_call_base_url: "https://example.org" },
          { experimental_realtime_ws_base_url: "wss://example.org" },
          { forced_login_method: "api" },
        ]) {
          fake.setConfig(config);
          NodeAssert.ok(isCodexVoiceSessionError(yield* denied()));
        }
        fake.setConfig({});
        fake.setModelProvider("custom");
        NodeAssert.ok(isCodexVoiceSessionError(yield* denied()));
        fake.setModelProvider("openai");
        for (const usage of [
          { ordinaryUsageAllowed: false, rateLimits: { credits: { hasCredits: true } } },
          { ordinaryUsageAllowed: null, rateLimits: {} },
          { ordinaryUsageAllowed: true, rateLimits: { secondary: { usedPercent: 100 } } },
          { ordinaryUsageAllowed: true, rateLimits: { planType: "free" } },
        ]) {
          fake.setUsage(usage);
          const error = yield* denied();
          NodeAssert.ok(isCodexVoiceSessionError(error));
          NodeAssert.match(error.detail, /Included ChatGPT usage/);
        }
        NodeAssert.deepEqual(fake.requests, []);
        NodeAssert.deepEqual(fake.historyRequests, []);
      }),
    ),
  );

  it.effect(
    "seeds only bounded visible history from the verified thread and quotes the project brief",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const user = (text: string) => ({ type: "userMessage", content: [{ type: "text", text }] });
        fake.setHistory([
          {
            status: "completed",
            items: [
              user(
                delegation("Check the fix").replace(
                  "</realtime_delegation>",
                  "<transcript_delta>PRIVATE</transcript_delta></realtime_delegation>",
                ),
              ),
              { type: "reasoning", text: "PRIVATE" },
              { type: "commandExecution", aggregatedOutput: "PRIVATE" },
              { type: "agentMessage", phase: "commentary", text: "PRIVATE" },
              { type: "agentMessage", phase: "final_answer", text: "All green." },
            ],
          },
          {
            status: "completed",
            items: [
              user("<external_note>PRIVATE</external_note>"),
              user("# AGENTS.md instructions for /workspace\n<INSTRUCTIONS>PRIVATE</INSTRUCTIONS>"),
              user(
                delegation("PRIVATE").replace(
                  "<input>",
                  "<source>transcript_tail_flush</source><input>",
                ),
              ),
              user("Find the bug"),
              { type: "agentMessage", text: "Found it.", phase: "final_answer" },
              { type: "agentMessage", text: "PRIVATE", moderation: { display: { mode: "hide" } } },
            ],
          },
        ]);
        const fiber = yield* voice
          .start({
            providerThreadId: PROVIDER_THREAD,
            offerSdp: "offer",
            startupBrief: "Project Acme " + "a".repeat(30_000) + "PRIVATE",
          })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* Deferred.await(fake.startRequested);
        NodeAssert.deepEqual(fake.historyRequests, [
          {
            threadId: PROVIDER_THREAD,
            limit: 6,
            itemsView: "summary",
            deferImages: true,
            sortDirection: "desc",
          },
        ]);
        const { initialItems } = fake.requests[0]!.params as {
          initialItems: Array<{ role: string; text: string }>;
        };
        NodeAssert.doesNotMatch(JSON.stringify(initialItems), /PRIVATE|transcript_delta/);
        NodeAssert.ok(
          initialItems.some((item) => item.role === "user" && item.text.includes("Project Acme")),
        );
        NodeAssert.ok(
          !initialItems.some(
            (item) => item.role === "developer" && item.text.includes("Project Acme"),
          ),
        );
        NodeAssert.ok(JSON.stringify(initialItems).length < 10_000);
        NodeAssert.deepEqual(initialItems.filter((item) => item.role !== "developer").slice(-4), [
          { role: "user", text: "Find the bug" },
          { role: "assistant", text: "Found it." },
          { role: "user", text: "Check the fix" },
          { role: "assistant", text: "All green." },
        ]);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.scoped),
  );

  it.effect("starts a WebRTC realtime session and relays signaling until Codex closes it", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      const { initialItems, ...params } = voice.requests[0]!.params as {
        initialItems: Array<{ role: string }>;
      };
      NodeAssert.equal(initialItems[0]?.role, "developer");
      NodeAssert.deepEqual(
        { method: voice.requests[0]!.method, params },
        {
          method: "thread/realtime/start",
          params: {
            threadId: PROVIDER_THREAD,
            outputModality: "audio",
            transport: { type: "webrtc", sdp: "v=offer\r\n" },
            version: "v3",
            clientManagedHandoffs: true,
            includeStartupContext: false,
            model: "gpt-live-1.1-codex",
          },
        },
      );

      yield* voice.emit("thread/realtime/started", { threadId: PROVIDER_THREAD, version: "v3" });
      yield* voice.emit("thread/realtime/sdp", { threadId: PROVIDER_THREAD, sdp: "v=answer\r\n" });
      yield* voice.emit("thread/realtime/transcript/delta", {
        threadId: "another-thread",
        role: "user",
        delta: "ignored",
      });
      yield* voice.emit("thread/realtime/transcript/delta", {
        threadId: PROVIDER_THREAD,
        role: "user",
        delta: "hello",
      });
      yield* voice.emit("thread/realtime/transcript/done", {
        threadId: PROVIDER_THREAD,
        role: "assistant",
        text: "Hi there",
      });
      yield* voice.emit("thread/realtime/closed", {
        threadId: PROVIDER_THREAD,
        reason: "transport_closed",
      });

      const events = yield* Fiber.join(voice.fiber);
      NodeAssert.deepEqual(events, [
        { type: "started" },
        { type: "answer", sdp: "v=answer\r\n" },
        { type: "transcript.delta", role: "user", delta: "hello" },
        { type: "transcript.done", role: "assistant", text: "Hi there" },
        { type: "closed", reason: "transport_closed" },
      ] satisfies ReadonlyArray<ProviderVoiceSessionEvent>);
      // Codex already closed the session, so there is nothing to stop.
      NodeAssert.ok(!voice.requests.some((request) => request.method === "thread/realtime/stop"));
    }),
  );

  it.effect(
    "keeps the replacement stream alive when stopping the previous session emits closed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeClient;
          const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
          const start = () =>
            voice
              .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "v=offer\r\n" })
              .pipe(Stream.runCollect, Effect.forkChild);
          const first = yield* start();
          yield* Deferred.await(fake.startRequested);
          fake.setAutoClose(false);
          const replacement = yield* start();
          yield* Deferred.await(fake.stopRequested);
          yield* TestClock.adjust("1 second");
          NodeAssert.equal(yield* Deferred.isDone(fake.secondStartRequested), false);
          yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
          yield* Deferred.await(fake.secondStartRequested);
          yield* fake.emit("thread/realtime/sdp", {
            threadId: PROVIDER_THREAD,
            sdp: "replacement-answer",
          });
          yield* fake.emit("thread/realtime/closed", {
            threadId: PROVIDER_THREAD,
            reason: "replacement-done",
          });
          NodeAssert.deepEqual(yield* Fiber.join(first), [{ type: "closed", reason: "replaced" }]);
          NodeAssert.deepEqual(yield* Fiber.join(replacement), [
            { type: "answer", sdp: "replacement-answer" },
            { type: "closed", reason: "replacement-done" },
          ]);
          // The predecessor is stopped once, before the successor starts, and
          // its finalizer must not stop the successor's session.
          NodeAssert.deepEqual(
            fake.requests
              .map((request) => request.method)
              .filter((method) => method.startsWith("thread/realtime/")),
            ["thread/realtime/start", "thread/realtime/stop", "thread/realtime/start"],
          );
        }),
      ),
  );

  it.effect("serializes concurrent replacements before routing the successor's SDP", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const owners: Array<string> = [];
        const start = (owner: string) =>
          voice
            .start(
              { providerThreadId: PROVIDER_THREAD, offerSdp: "offer" },
              Effect.sync(() => {
                owners.push(owner);
              }),
            )
            .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const first = yield* start("first");
        yield* Deferred.await(fake.startRequested);
        const releaseStop = yield* Deferred.make<void>();
        fake.setStop(Deferred.await(releaseStop));
        const second = yield* start("second");
        yield* Deferred.await(fake.stopRequested);
        const third = yield* start("third");
        const cancelled = yield* start("cancelled");
        const cancellation = yield* Fiber.interrupt(cancelled).pipe(Effect.forkChild);
        const whileStopping = fake.requests.map(({ method }) => method);
        yield* Deferred.succeed(releaseStop, undefined);
        NodeAssert.deepEqual(whileStopping, ["thread/realtime/start", "thread/realtime/stop"]);
        yield* Deferred.await(fake.thirdStartRequested);
        yield* Fiber.join(cancellation);
        NodeAssert.deepEqual(owners, ["first", "second", "third"]);
        yield* fake.emit("thread/realtime/sdp", { threadId: PROVIDER_THREAD, sdp: "third-answer" });
        yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
        NodeAssert.deepEqual(yield* Fiber.join(first), [{ type: "closed", reason: "replaced" }]);
        NodeAssert.deepEqual(yield* Fiber.join(second), [{ type: "closed", reason: "replaced" }]);
        NodeAssert.deepEqual(yield* Fiber.join(third), [
          { type: "answer", sdp: "third-answer" },
          { type: "closed" },
        ]);
        NodeAssert.deepEqual(
          fake.requests.map(({ method }) => method),
          [
            "thread/realtime/start",
            "thread/realtime/stop",
            "thread/realtime/start",
            "thread/realtime/stop",
            "thread/realtime/start",
          ],
        );
      }),
    ),
  );

  it.effect("waits for unsubscribe cleanup before starting another native thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const first = yield* voice
          .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
          .pipe(Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(fake.startRequested);
        const releaseStop = yield* Deferred.make<void>();
        fake.setStop(Deferred.await(releaseStop));
        const cleanup = yield* Fiber.interrupt(first).pipe(Effect.forkChild);
        yield* Deferred.await(fake.stopRequested);
        const replacement = yield* voice
          .start({ providerThreadId: "another-thread", offerSdp: "offer" })
          .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const whileStopping = fake.requests.map(({ method }) => method);
        yield* Deferred.succeed(releaseStop, undefined);
        NodeAssert.deepEqual(whileStopping, ["thread/realtime/start", "thread/realtime/stop"]);
        yield* Fiber.join(cleanup);
        yield* Deferred.await(fake.secondStartRequested);
        yield* fake.emit("thread/realtime/sdp", { threadId: PROVIDER_THREAD, sdp: "ignored" });
        yield* fake.emit("thread/realtime/sdp", { threadId: "another-thread", sdp: "answer" });
        yield* fake.emit("thread/realtime/closed", { threadId: "another-thread" });
        NodeAssert.deepEqual(yield* Fiber.join(replacement), [
          { type: "answer", sdp: "answer" },
          { type: "closed" },
        ]);
      }),
    ),
  );

  it.effect.each(["retried stop and close", "closed notification"] as const)(
    "retains failed cleanup until a %s confirms termination",
    (confirmation) => {
      const messages: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        messages.push(message);
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeClient;
          const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
          const start = () =>
            voice
              .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
              .pipe(Stream.runCollect, Effect.forkChild);
          const first = yield* start();
          yield* Deferred.await(fake.startRequested);
          const stopFailure = new CodexErrors.CodexAppServerRequestError({
            code: -32603,
            errorMessage: "stop failed",
            method: "thread/realtime/stop",
          });
          fake.setStop(Effect.fail(stopFailure));
          fake.setStart(
            Effect.fail(
              new CodexErrors.CodexAppServerRequestError({
                code: -32603,
                errorMessage: "unexpected start",
              }),
            ),
          );
          yield* Fiber.interrupt(first);
          const replacementExit = yield* voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
            .pipe(Stream.runCollect, Effect.exit);
          NodeAssert.ok(Exit.isFailure(replacementExit));
          NodeAssert.deepEqual(
            fake.requests.map(({ method }) => method),
            ["thread/realtime/start", "thread/realtime/stop", "thread/realtime/stop"],
          );
          NodeAssert.ok(
            messages.flat().includes("Codex voice could not stop the realtime session"),
          );
          fake.setStop(Effect.void);
          fake.setStart(Effect.void);
          if (confirmation === "closed notification")
            yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
          const recovered = yield* start();
          yield* Deferred.await(fake.secondStartRequested);
          yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
          yield* Fiber.join(recovered);
          NodeAssert.deepEqual(
            fake.requests.map(({ method }) => method),
            [
              "thread/realtime/start",
              "thread/realtime/stop",
              "thread/realtime/stop",
              ...(confirmation === "retried stop and close" ? ["thread/realtime/stop"] : []),
              "thread/realtime/start",
            ],
          );
        }),
      ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    },
  );

  it.effect("retries predecessor cleanup after an interrupted replacement", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const start = () =>
          voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
            .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const first = yield* start();
        yield* Deferred.await(fake.startRequested);
        const stopInterrupted = yield* Deferred.make<void>();
        const releaseStop = yield* Deferred.make<void>();
        fake.setStop(
          Deferred.await(releaseStop).pipe(
            Effect.onInterrupt(() => Deferred.succeed(stopInterrupted, undefined)),
          ),
        );
        const replacement = yield* start();
        yield* Deferred.await(fake.stopRequested);
        const interrupted = yield* Fiber.interrupt(replacement).pipe(Effect.forkChild);
        yield* Deferred.await(stopInterrupted);
        fake.setStop(Effect.void);
        yield* Deferred.succeed(releaseStop, undefined);
        yield* Fiber.join(interrupted);
        yield* Fiber.join(first);
        NodeAssert.deepEqual(
          fake.requests.map(({ method }) => method),
          ["thread/realtime/start", "thread/realtime/stop", "thread/realtime/stop"],
        );
        const recovered = yield* start();
        yield* Deferred.await(fake.secondStartRequested);
        yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
        yield* Fiber.join(recovered);
      }),
    ),
  );

  it.effect("stops on unsubscribe when only the closed notification confirms cleanup", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      const releaseStop = yield* Deferred.make<void>();
      const stopInterrupted = yield* Deferred.make<void>();
      voice.setStop(
        Deferred.await(releaseStop).pipe(
          Effect.onInterrupt(() => Deferred.succeed(stopInterrupted, undefined)),
        ),
      );
      yield* Effect.gen(function* () {
        const cleanup = yield* Fiber.interrupt(voice.fiber).pipe(Effect.forkChild);
        yield* Deferred.await(voice.stopRequested);
        yield* voice.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
        yield* TestClock.adjust("9 seconds");
        NodeAssert.equal(yield* Deferred.isDone(stopInterrupted), true);
        NodeAssert.ok(cleanup.pollUnsafe());
        yield* Fiber.join(cleanup);
        NodeAssert.deepEqual(voice.requests.at(-1), {
          method: "thread/realtime/stop",
          params: { threadId: PROVIDER_THREAD },
        });
      }).pipe(Effect.ensuring(Deferred.succeed(releaseStop, undefined)));
    }),
  );

  it.effect("bounds unanswered speech and stop without replacing an unconfirmed session", () =>
    Effect.gen(function* () {
      const releaseSpeech = yield* Deferred.make<void>();
      const releaseStop = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeClient;
          const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
          const speechInterrupted = yield* Deferred.make<void>();
          fake.setSpeechResponse(
            Deferred.await(releaseSpeech).pipe(
              Effect.onInterrupt(() => Deferred.succeed(speechInterrupted, undefined)),
            ),
          );
          fake.setStop(Deferred.await(releaseStop));
          const first = yield* voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
            .pipe(Stream.runCollect, Effect.forkChild);
          yield* Deferred.await(fake.startRequested);
          yield* voice.expectSpokenTurn(PROVIDER_THREAD, "voice-message");
          yield* voice.registerTurn(PROVIDER_THREAD, "voice-message", "delegated");
          yield* fake.emit("item/completed", {
            threadId: PROVIDER_THREAD,
            turnId: "delegated",
            item: { type: "agentMessage", text: "Old answer.", phase: "final_answer" },
          });
          yield* fake.emit("turn/completed", {
            threadId: PROVIDER_THREAD,
            turn: { id: "delegated", status: "completed" },
          });
          yield* Deferred.await(fake.speechRequested);
          yield* TestClock.adjust("10 seconds");
          NodeAssert.equal(yield* Deferred.isDone(speechInterrupted), true);
          NodeAssert.deepEqual(
            fake.requests.map(({ method }) => method),
            ["thread/realtime/start", "thread/realtime/appendSpeech", "thread/realtime/stop"],
          );
          yield* TestClock.adjust("10 seconds");
          NodeAssert.ok(first.pollUnsafe());
          NodeAssert.ok(Exit.isFailure(yield* Fiber.await(first)));
          fake.setStop(
            Effect.fail(
              new CodexErrors.CodexAppServerRequestError({
                code: -32603,
                errorMessage: "stop still unconfirmed",
              }),
            ),
          );
          const replacement = yield* voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "replacement" })
            .pipe(Stream.runCollect, Effect.exit);
          NodeAssert.ok(Exit.isFailure(replacement));
          NodeAssert.equal(
            fake.requests.filter(({ method }) => method.endsWith("/start")).length,
            1,
          );
          yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
          const recovered = yield* voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "recovered" })
            .pipe(Stream.runCollect, Effect.forkChild);
          yield* Deferred.await(fake.secondStartRequested);
          yield* Deferred.succeed(releaseSpeech, undefined);
          NodeAssert.equal(
            fake.requests.filter(({ method }) => method.endsWith("/appendSpeech")).length,
            1,
          );
          yield* fake.emit("thread/realtime/closed", { threadId: PROVIDER_THREAD });
          yield* Fiber.join(recovered);
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseSpeech, undefined)),
          Effect.ensuring(Deferred.succeed(releaseStop, undefined)),
        ),
      );
    }),
  );

  it.effect("ends voice at an included usage limit even when credits are available", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      yield* voice.emit("account/rateLimits/updated", {
        rateLimits: { primary: { usedPercent: 100 }, credits: { hasCredits: true } },
      });
      const exit = yield* Fiber.await(voice.fiber);
      NodeAssert.ok(Exit.isFailure(exit));
      const error = exit.cause.reasons[0];
      NodeAssert.ok(error?._tag === "Fail" && isCodexVoiceSessionError(error.error));
      NodeAssert.match(error.error.detail, /Included ChatGPT usage/);
      NodeAssert.equal(voice.requests.at(-1)?.method, "thread/realtime/stop");
    }),
  );

  it.effect("does not send an offer if access changes while fetching the thread context", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeClient;
      const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
      fake.setHistory([], fake.emit("account/updated", { authMode: "apikey", planType: null }));
      const error = yield* voice
        .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" })
        .pipe(Stream.runDrain, Effect.flip);
      NodeAssert.ok(isCodexVoiceSessionError(error));
      NodeAssert.match(error.detail, /sign-in changed/);
      NodeAssert.deepEqual(fake.requests, []);
    }).pipe(Effect.scoped),
  );

  it.effect("stops when the subscription is replaced with an API key", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      yield* voice.emit("account/updated", { authMode: "chatgpt", planType: "plus" });
      yield* voice.emit("account/updated", { authMode: "apikey", planType: null });
      const exit = yield* Fiber.await(voice.fiber);
      NodeAssert.ok(Exit.isFailure(exit));
      const error = exit.cause.reasons[0];
      NodeAssert.ok(error?._tag === "Fail" && isCodexVoiceSessionError(error.error));
      NodeAssert.match(error.error.detail, /sign-in changed/);
      NodeAssert.deepEqual(
        voice.requests.map(({ method }) => method),
        ["thread/realtime/start", "thread/realtime/stop"],
      );
    }),
  );

  it.effect("fails the stream with Codex's realtime error", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      yield* voice.emit("thread/realtime/error", {
        threadId: PROVIDER_THREAD,
        message: "realtime unavailable",
      });
      const exit = yield* Fiber.await(voice.fiber);
      NodeAssert.ok(Exit.isFailure(exit));
      const error = exit.cause.reasons[0];
      NodeAssert.ok(error?._tag === "Fail" && isCodexVoiceSessionError(error.error));
      NodeAssert.equal(error.error.detail, "realtime unavailable");
    }),
  );

  it.effect("keeps in-flight speech with its owner before replacing a realtime session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakeClient;
        const voice = yield* makeCodexVoice(fake.client, yield* Effect.scope);
        const receivers = new Set<(text: string) => void>();
        const start = () =>
          voice
            .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "offer" }, Effect.void, {
              currentTask: Effect.undefined,
              subscribeNotices: (receive) => {
                receivers.add(receive);
                return () => receivers.delete(receive);
              },
            })
            .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const first = yield* start();
        yield* Deferred.await(fake.startRequested);
        const speechEntered = yield* Deferred.make<void>();
        const releaseSpeech = yield* Deferred.make<void>();
        fake.setSpeech(
          Deferred.succeed(speechEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSpeech)),
          ),
        );
        yield* voice.expectSpokenTurn(PROVIDER_THREAD, "voice-message");
        yield* voice.registerTurn(PROVIDER_THREAD, "voice-message", "delegated");
        yield* fake.emit("item/completed", {
          threadId: PROVIDER_THREAD,
          turnId: "delegated",
          item: { type: "agentMessage", text: "Old answer.", phase: "final_answer" },
        });
        yield* fake.emit("turn/completed", {
          threadId: PROVIDER_THREAD,
          turn: { id: "delegated", status: "completed" },
        });
        yield* Deferred.await(speechEntered);
        const replacement = yield* start();
        for (const receive of receivers) receive("Stale notice.");
        const whileSpeaking = fake.requests.map(({ method }) => method);
        yield* Deferred.succeed(releaseSpeech, undefined);
        NodeAssert.deepEqual(whileSpeaking, ["thread/realtime/start"]);
        yield* Deferred.await(fake.secondStartRequested);
        NodeAssert.deepEqual(
          fake.requests.map(({ method }) => method),
          [
            "thread/realtime/start",
            "thread/realtime/appendSpeech",
            "thread/realtime/stop",
            "thread/realtime/start",
          ],
        );
        yield* Fiber.join(first);
        NodeAssert.equal(receivers.size, 1);
        yield* Fiber.interrupt(replacement);
        NodeAssert.equal(receivers.size, 0);
        NodeAssert.equal(fake.scheduledSpeechCount, 1);
      }),
    ),
  );

  it.effect("speaks the answer of a handoff the host resubmitted as its own turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeClient;
      const scope = yield* Scope.make();
      const voice = yield* makeCodexVoice(fake.client, scope);
      const fiber = yield* voice
        .start({ providerThreadId: PROVIDER_THREAD, offerSdp: "v=offer\r\n" })
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(fake.startRequested);

      yield* voice.expectSpokenTurn(PROVIDER_THREAD, "voice-message");
      yield* voice.registerTurn(PROVIDER_THREAD, "typed-message", "typed");
      yield* fake.emit("item/started", {
        threadId: PROVIDER_THREAD,
        turnId: "typed",
        item: {
          type: "userMessage",
          id: "user-typed",
          content: [{ type: "text", text: "run the tests please" }],
        },
      });
      yield* fake.emit("item/completed", {
        threadId: PROVIDER_THREAD,
        turnId: "typed",
        item: {
          type: "agentMessage",
          id: "typed-answer",
          text: "Typed answer.",
          phase: "final_answer",
        },
      });
      yield* fake.emit("turn/completed", {
        threadId: PROVIDER_THREAD,
        turn: { id: "typed", status: "completed" },
      });
      yield* voice.registerTurn(PROVIDER_THREAD, "voice-message", "capacity-failed");
      yield* fake.emit("turn/completed", {
        threadId: PROVIDER_THREAD,
        turn: { id: "capacity-failed", status: "failed" },
      });
      yield* voice.registerTurn(PROVIDER_THREAD, "voice-message", "resubmitted");
      yield* fake.emit("item/started", {
        threadId: PROVIDER_THREAD,
        turnId: "resubmitted",
        item: {
          type: "userMessage",
          id: "user-resubmitted",
          content: [{ type: "text", text: "<context/>\nrun the tests" }],
        },
      });
      yield* fake.emit("item/completed", {
        threadId: PROVIDER_THREAD,
        turnId: "resubmitted",
        item: { type: "agentMessage", id: "answer", text: "All green.", phase: "final_answer" },
      });
      yield* fake.emit("turn/completed", {
        threadId: PROVIDER_THREAD,
        turn: { id: "resubmitted", status: "completed" },
      });

      yield* Deferred.await(fake.speechRequested);
      NodeAssert.equal(fake.scheduledSpeechCount, 1);
      yield* voice.registerTurn(PROVIDER_THREAD, "voice-message", "after-success");
      yield* fake.emit("item/completed", {
        threadId: PROVIDER_THREAD,
        turnId: "after-success",
        item: {
          type: "agentMessage",
          id: "duplicate",
          text: "Do not speak.",
          phase: "final_answer",
        },
      });
      yield* fake.emit("turn/completed", {
        threadId: PROVIDER_THREAD,
        turn: { id: "after-success", status: "completed" },
      });
      NodeAssert.equal(fake.scheduledSpeechCount, 1);
      NodeAssert.deepEqual(
        fake.requests.filter(({ method }) => method === "thread/realtime/appendSpeech"),
        [
          {
            method: "thread/realtime/appendSpeech",
            params: { threadId: PROVIDER_THREAD, text: "All green." },
          },
        ],
      );
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("gives delayed progress from activity labels without disclosing any payloads", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      const threadId = PROVIDER_THREAD;
      const turnId = "voice-progress";
      yield* voice.emit("item/started", {
        threadId,
        turnId,
        item: { type: "userMessage", content: [{ type: "text", text: delegation("test") }] },
      });
      for (const item of [
        { type: "commandExecution", command: "PRIVATE", aggregatedOutput: "PRIVATE" },
        { type: "reasoning", summary: ["PRIVATE"] },
        { type: "agentMessage", phase: "commentary", text: "PRIVATE" },
      ])
        yield* voice.emit("item/started", { threadId, turnId, item });
      const speech = () => voice.requests.filter(({ method }) => method.endsWith("/appendSpeech"));
      NodeAssert.equal(speech().length, 0);
      yield* TestClock.adjust("25 seconds");
      NodeAssert.equal(speech().length, 1);
      NodeAssert.doesNotMatch(JSON.stringify(speech()), /PRIVATE/);
      yield* voice.emit("item/started", { threadId, turnId, item: { type: "fileChange" } });
      yield* voice.emit("turn/completed", {
        threadId,
        turn: { id: turnId, status: "interrupted" },
      });
      yield* TestClock.adjust("2 minutes");
      NodeAssert.equal(speech().length, 1);
      yield* Fiber.interrupt(voice.fiber);
    }),
  );

  it.effect("speaks the final answer of a voice-delegated turn, not typed turns", () =>
    Effect.gen(function* () {
      const voice = yield* startVoice;
      const userMessage = (turnId: string, text: string) =>
        voice.emit("item/started", {
          threadId: PROVIDER_THREAD,
          turnId,
          item: { type: "userMessage", id: `user-${turnId}`, content: [{ type: "text", text }] },
        });
      const agentMessage = (turnId: string, text: string, phase: string) =>
        voice.emit("item/completed", {
          threadId: PROVIDER_THREAD,
          turnId,
          item: { type: "agentMessage", id: `agent-${turnId}-${phase}`, text, phase },
        });
      const complete = (turnId: string) =>
        voice.emit("turn/completed", {
          threadId: PROVIDER_THREAD,
          turn: { id: turnId, status: "completed" },
        });

      yield* userMessage("typed", "fix the build");
      yield* agentMessage("typed", "Fixed it.", "final_answer");
      yield* complete("typed");

      yield* userMessage("voice", delegation("run the tests"));
      yield* agentMessage("voice", "Running them now.", "commentary");
      yield* agentMessage("voice", "All 42 tests pass.", "final_answer");
      yield* complete("voice");

      yield* Deferred.await(voice.speechRequested);
      NodeAssert.deepEqual(
        voice.requests.filter((request) => request.method === "thread/realtime/appendSpeech"),
        [
          {
            method: "thread/realtime/appendSpeech",
            params: { threadId: PROVIDER_THREAD, text: "All 42 tests pass." },
          },
        ],
      );
      yield* Fiber.interrupt(voice.fiber);
    }),
  );
});
