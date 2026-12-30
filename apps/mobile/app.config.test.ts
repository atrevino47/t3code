import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    ...(process.env.T3CODE_APPLE_WATCH === "1" && {
      T3CODE_APPLE_WATCH: "1",
      T3CODE_IOS_PERSONAL_TEAM: process.env.T3CODE_IOS_PERSONAL_TEAM,
      T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID,
      T3CODE_IOS_TEAM_ID: process.env.T3CODE_IOS_TEAM_ID,
    }),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  vi.stubEnv("T3CODE_APPLE_WATCH", undefined);
  const config = await loadConfig(value);
  expect(config.ios?.infoPlist?.T3AppleWatchEnabled).toBeUndefined();
  expect(config.plugins).not.toContain("./plugins/withAppleWatch.cjs");
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

// A phone can build successfully while shipping no watch app, or with its complication embedded
// in the wrong product. Round-trip Expo's template rather than matching serialized PBX text.
it("embeds the watch and its complication under the personal team's iPhone identifier", async () => {
  vi.stubEnv("T3CODE_APPLE_WATCH", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.phone");
  vi.stubEnv("T3CODE_IOS_TEAM_ID", "ABCDE12345");
  const config = await loadConfig("development");
  expect(config.ios?.infoPlist?.T3AppleWatchEnabled).toBe(true);
  expect(config.plugins).toContain("./plugins/withAppleWatch.cjs");
  const require = NodeModule.createRequire(import.meta.url);
  const { IOSConfig } = require("expo/config-plugins");
  const withAppleWatch = require("./plugins/withAppleWatch.cjs");
  using fixture = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-watch-"));
  const ios = NodePath.join(fixture.path, "ios");
  const projectDir = NodePath.join(ios, "HelloWorld.xcodeproj");
  NodeFS.mkdirSync(projectDir, { recursive: true });
  const file = NodePath.join(projectDir, "project.pbxproj");
  NodeFS.writeFileSync(
    file,
    NodeChildProcess.execFileSync("tar", [
      "-xOf",
      require.resolve("expo/template.tgz"),
      "package/ios/HelloWorld.xcodeproj/project.pbxproj",
    ]),
  );
  const enabled = withAppleWatch(config);
  const read = () => IOSConfig.XcodeUtils.getPbxproj(fixture.path);
  for (let pass = 0; pass < 2; pass++) {
    const project = read();
    await enabled.mods.ios.xcodeproj({
      ...enabled,
      modResults: project,
      modRequest: { projectRoot: import.meta.dirname, platformProjectRoot: ios },
    });
    NodeFS.writeFileSync(file, project.writeSync());
  }
  const project = read();
  const objects = project.hash.project.objects;
  const target = (name: string) => project.pbxTargetByName(name);
  const watch = target("T3Watch");
  const complication = target("T3WatchComplication");
  expect(project.getFirstProject().firstProject.targets).toHaveLength(3);
  for (const [parent, child, destination, suffix] of [
    [project.getFirstTarget().firstTarget, watch, 16, ".watchkitapp"],
    [watch, complication, 13, ".watchkitapp.complication"],
  ]) {
    const phases = parent.buildPhases.flatMap(
      ({ value }: { value: string }) => objects.PBXCopyFilesBuildPhase[value] ?? [],
    );
    expect(phases).toHaveLength(1);
    expect(Number(phases[0].dstSubfolderSpec)).toBe(destination);
    expect(objects.PBXBuildFile[phases[0].files[0].value].fileRef).toBe(child.productReference);
    expect(parent.dependencies).toHaveLength(1);
    const sourcePhase = child.buildPhases.find(
      ({ comment }: { comment: string }) => comment === "Sources",
    );
    const sourceFiles = objects.PBXSourcesBuildPhase[sourcePhase.value].files.map(
      ({ value }: { value: string }) =>
        objects.PBXFileReference[objects.PBXBuildFile[value].fileRef].path,
    );
    expect(
      sourceFiles.some((source: string) =>
        source.includes(child === watch ? "T3WatchApp.swift" : "T3Complication.swift"),
      ),
    ).toBe(true);
    expect(
      objects.PBXNativeTarget[objects.PBXTargetDependency[parent.dependencies[0].value].target]
        .name,
    ).toBe(child.name);
    for (const { value } of objects.XCConfigurationList[child.buildConfigurationList]
      .buildConfigurations) {
      expect(objects.XCBuildConfiguration[value].buildSettings).toMatchObject({
        PRODUCT_BUNDLE_IDENTIFIER: JSON.stringify("com.example.phone" + suffix),
        DEVELOPMENT_TEAM: "ABCDE12345",
        SDKROOT: "watchos",
        MARKETING_VERSION: JSON.stringify(config.version),
      });
    }
  }
});
