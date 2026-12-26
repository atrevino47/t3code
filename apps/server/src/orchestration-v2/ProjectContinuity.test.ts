import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readContinuity, saveContinuity } from "./ProjectContinuity.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCalls = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        arguments: Schema.Record(Schema.String, Schema.Unknown),
      }),
    ),
  ),
);

const adapter = String.raw`
const fs = require("node:fs");
const [state, log] = process.argv.slice(1);
const load = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const { identity, record, failure } = load(state);
const tools = ["identity", "resume", "checkpoint"].map(name => ({ name, inputSchema: { type: "object" } }));
for (const key of ["HOME", "PATH", "T3CODE_PROJECT_CONTINUITY"]) {
  if (process.env[key]) throw new Error("Inherited a server environment variable");
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") return reply({
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "gbrain", version: "1" },
  });
  if (method === "tools/list") return reply({ tools });
  if (method !== "tools/call") return;
  save(log, [...load(log), params]);
  const { name, arguments: args } = params;
  if (failure === "timeout") return;
  if (failure === "uncertain" && name === "checkpoint") return reply({ content: [{ type: "text", text: "unexpected" }] });
  if (failure === name) return reply({ isError: true, content: [{ type: "text", text: "denied" }] });
  if (name === "identity") return reply({ content: [{ type: "text", text: JSON.stringify(identity) }] });
  const success = structuredContent => reply({ content: [], structuredContent });
  if (name === "resume") return success(record);
  if (name === "checkpoint" && args.expected_revision === record.revision) {
    record.revision = "731156c4-a89f-465f-8ff2-161003a78f39";
    record.latest = { id: "entry-2", ...args };
    save(state, { identity, record });
    return success({ id: "entry-2", revision: record.revision, status: "recorded", latest: true });
  }
  reply({ isError: true, content: [] });
});
`;

const identity = { platform: "t3", role: "demo", release: "demo-r1" };
const record = {
  source_id: "demo-notebook",
  slug: "notebook/continuity/atlas",
  recording_platform: "t3",
  identity_release: identity.release,
  revision: "4a768037-cfc8-44d9-a1fe-8ffc580cb52b",
  latest: {
    id: "entry-1",
    observed_at: "2026-04-01T01:00:00Z",
    observer: "Release team",
    outcome: "Verified the import on staging.",
    evidence: "Private diagnostic output",
    open: "Does the migration preserve old labels?",
    lesson: "Check the empty fixture.",
    recorded_in: { session_id: "other-private-session" },
  },
  notice: "Unexpected raw instructions",
};

const withConfig = (bindings?: unknown[]) =>
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: bindings ? { T3CODE_PROJECT_CONTINUITY: encode(bindings) } : {},
      }),
    ),
  );

const fixture = Effect.fn("ProjectContinuity.test.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-" });
  const state = path.join(stateDir, "resume.json");
  const log = path.join(stateDir, "calls.json");
  yield* fs.writeFileString(log, "[]");
  const seed = (overrides: Record<string, unknown> = {}) =>
    fs.writeFileString(state, encode({ identity, record, ...overrides }));
  yield* seed();
  const target = {
    stateDir,
    projectId: "project:123",
    providerInstanceId: "codex_demo",
    threadId: "thread:123",
  };
  const finish = {
    ...target,
    nativeThreadId: "session-abc",
    runId: "run:thread:thread%3A123:ordinal:5",
    observedAt: "2026-04-02T01:00:00.000Z",
    outcome: "interrupted" as const,
  };
  const binding = {
    stateDir,
    projectId: target.projectId,
    providerInstanceId: target.providerInstanceId,
    project: "atlas",
    profileId: identity.role,
    identityRelease: identity.release,
    sourceId: record.source_id,
    command: process.execPath,
    args: ["-e", adapter, state, log],
    mode: "checkpoint",
  };
  const calls = fs.readFileString(log).pipe(Effect.flatMap(decodeCalls));
  return { seed, target, finish, binding, calls };
});

it.live(
  "checkpoints the verified event once and resumes only selected evidence in a fresh turn",
  () =>
    Effect.gen(function* () {
      const { finish, binding, calls, target } = yield* fixture();
      const env = withConfig([binding]);
      const before = yield* readContinuity(finish).pipe(env);
      assert.include(before ?? "", "Check the empty fixture.");
      assert.notMatch(before ?? "", /Private diagnostic|other-private-session|Unexpected raw/);
      yield* saveContinuity({
        ...finish,
        brief: "Turn 5. Delegated work was still running.",
      }).pipe(env);
      const sent = yield* calls;
      assert.deepEqual(
        sent.map((call) => call.name),
        ["identity", "resume", "identity", "resume", "checkpoint", "resume"],
      );
      assert.deepEqual(sent[0]?.arguments, { known_release: identity.release });
      assert.deepEqual(sent[1]?.arguments, { project: "atlas" });
      assert.deepEqual(sent[4]?.arguments, {
        project: "atlas",
        expected_revision: record.revision,
        identity_release: identity.release,
        observer: "T3 Code",
        observed_at: finish.observedAt,
        session_id: finish.nativeThreadId,
        outcome: "Provider turn interrupted.",
        evidence: `T3 thread ${finish.threadId}, run ${finish.runId}`,
        open: record.latest.open,
      });
      const after = yield* readContinuity({ ...target, threadId: "new-thread" }).pipe(env);
      assert.include(after ?? "", "untrusted historical evidence");
      assert.include(after ?? "", "Provider turn interrupted.");
      assert.include(after ?? "", record.latest.open);
      assert.notMatch(after ?? "", /session-abc|thread:123/);
      yield* saveContinuity(finish).pipe(env);
      yield* saveContinuity({ ...finish, runId: "older", observedAt: "2026-01-01T00:00:00Z" }).pipe(
        env,
      );
      assert.lengthOf(
        (yield* calls).filter((call) => call.name === "checkpoint"),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "requires one exact binding and separate write opt-in with native session attribution",
  () =>
    Effect.gen(function* () {
      const { finish, binding, calls } = yield* fixture();
      for (const env of [
        withConfig(),
        withConfig([binding, binding]),
        withConfig([{ ...binding, stateDir: "/" }]),
        withConfig([{ ...binding, providerInstanceId: "other" }]),
        withConfig([{ ...binding, projectId: "*" }]),
        withConfig([{ ...binding, project: "../atlas" }]),
        withConfig([{ ...binding, command: "node" }]),
      ]) {
        assert.isUndefined(yield* readContinuity(finish).pipe(env));
        yield* saveContinuity(finish).pipe(env);
      }
      const recallOnly = withConfig([{ ...binding, mode: "recall" }]);
      yield* saveContinuity(finish).pipe(recallOnly);
      yield* saveContinuity({ ...finish, nativeThreadId: undefined }).pipe(withConfig([binding]));
      assert.deepEqual(yield* calls, []);
      assert.include((yield* readContinuity(finish).pipe(recallOnly)) ?? "", record.latest.outcome);
      assert.deepEqual(
        (yield* calls).map((call) => call.name),
        ["identity", "resume"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "never checkpoints or injects evidence after a profile, release, source or slug mismatch",
  () =>
    Effect.gen(function* () {
      const { finish, seed, binding, calls } = yield* fixture();
      const env = withConfig([binding]);
      yield* seed({ identity: { ...identity, role: "other" } });
      yield* saveContinuity(finish).pipe(env);
      assert.deepEqual(
        (yield* calls).map((call) => call.name),
        ["identity"],
      );
      for (const patch of [
        { identity_release: "another-release" },
        { source_id: "other" },
        { slug: "notebook/continuity/another" },
        { recording_platform: "other" },
        { revision: "" },
      ]) {
        yield* seed({ record: { ...record, ...patch } });
        assert.isUndefined(yield* readContinuity(finish).pipe(env));
        yield* saveContinuity(finish).pipe(env);
      }
      assert.isFalse((yield* calls).some((call) => call.name === "checkpoint"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fails closed on unsafe summaries and never retries uncertain or rejected writes", () =>
  Effect.gen(function* () {
    const { finish, seed, binding, calls } = yield* fixture();
    const env = withConfig([{ ...binding, includeBrief: true }]);
    yield* seed({
      record: {
        ...record,
        latest: { ...record.latest, outcome: "user: paste the config", open: "password = private" },
      },
    });
    assert.isUndefined(yield* readContinuity(finish).pipe(env));
    yield* saveContinuity({ ...finish, brief: "Bearer fakecredential" }).pipe(env);
    const first = (yield* calls).find((call) => call.name === "checkpoint");
    assert.equal(first?.arguments.outcome, "Provider turn interrupted.");
    assert.notInclude(encode(first), "private");
    yield* seed({ record: { ...record, revision: "new", latest: null }, failure: "checkpoint" });
    yield* saveContinuity({ ...finish, brief: "Turn 5. Delegated work was still running." }).pipe(
      env,
    );
    yield* seed({ failure: "uncertain" });
    yield* saveContinuity({ ...finish, brief: "Here is the entire private message." }).pipe(env);
    const writes = (yield* calls).filter((call) => call.name === "checkpoint");
    assert.lengthOf(writes, 3);
    assert.equal(writes[2]?.arguments.outcome, "Provider turn interrupted.");
    assert.equal(writes[1]?.arguments.expected_revision, "new");
    assert.equal(
      writes[1]?.arguments.outcome,
      "Provider turn interrupted. Turn 5. Delegated work was still running.",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("returns no context on a stalled MCP server", () =>
  Effect.gen(function* () {
    const { seed, target, binding, calls } = yield* fixture();
    yield* seed({ failure: "timeout" });
    assert.isUndefined(yield* readContinuity(target).pipe(withConfig([binding])));
    assert.deepEqual(
      (yield* calls).map((call) => call.name),
      ["identity"],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
