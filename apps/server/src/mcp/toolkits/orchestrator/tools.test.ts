import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("keeps machine requirements in both forms of delegate_task's target", () => {
  const tool = OrchestratorToolkit.tools.delegate_task;
  const target = { requires: ["macos", "ios-build"], environmentId: "build-host" };
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(tool.parametersSchema));
  expect(advertisedJsonSchema(tool)).toMatchObject({
    properties: { target: { properties: { requires: { type: "array" } } } },
  });
  for (const input of [target, JSON.stringify(target)]) {
    expect(decode({ task: "Build", target: input }).target).toEqual(target);
  }
  for (const requires of [[], ["unknown"]]) {
    expect(() => decode({ task: "Build", target: { requires } })).toThrow();
  }
});

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});
