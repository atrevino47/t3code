import {
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineCapability,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const makeMachineCapabilities = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Effect.fn("delegationMachine.capabilities")(function* (
    checkIosBuild: boolean,
  ): Effect.fn.Return<ReadonlyArray<OrchestratorMcpMachineCapability>> {
    if (platform === "linux") return ["linux"];
    if (platform === "win32") return ["windows"];
    if (platform !== "darwin") return [];
    if (!checkIosBuild) return ["macos"];
    // The command line tools alone also have an xcodebuild shim. Ask for the actual SDK.
    const available = yield* spawner
      .exitCode(
        ChildProcess.make("/usr/bin/xcodebuild", ["-version", "-sdk", "iphoneos"], {
          cwd: "/",
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.map((code) => code === 0),
        Effect.orElseSucceed(() => false),
      );
    return available ? ["macos", "ios-build"] : ["macos"];
  });
});

export const matchesMachine = (
  requires: ReadonlyArray<OrchestratorMcpMachineCapability>,
  capabilities: ReadonlyArray<string> | undefined,
) => requires.every((required) => capabilities?.includes(required));

export const noMachine = (
  requires: ReadonlyArray<OrchestratorMcpMachineCapability>,
  reason: string,
) =>
  new OrchestratorMcpFailure({
    code: "target_required",
    message: `No eligible machine for ${requires.join(" + ")}. ${reason} No task was launched.`,
  });
