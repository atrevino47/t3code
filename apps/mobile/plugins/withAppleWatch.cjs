"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { withXcodeProject } = require("expo/config-plugins");

const WATCH = "T3Watch";
const COMPLICATION = "T3WatchComplication";

// Keep references stable across prebuilds. The phone, watch and complication are separate
// products. The legacy xcode.addTarget("watch2_app") generates a WatchKit 2 stub instead.
function put(objects, isa, key, comment, fields) {
  const value = createHash("sha256")
    .update("t3watch/" + isa + "/" + key)
    .digest("hex")
    .slice(0, 24)
    .toUpperCase();
  const section = (objects[isa] ??= {});
  section[value] = { isa, ...fields };
  section[value + "_comment"] = comment;
  return { value, comment };
}

function append(refs, ref) {
  if (!refs.some((entry) => entry.value === ref.value)) refs.push(ref);
}

function addTarget(config, name, bundleId, directory) {
  const project = config.modResults;
  const { firstProject } = project.getFirstProject();
  const objects = project.hash.project.objects;
  const watch = name === WATCH;
  const source = path.join(config.modRequest.projectRoot, "apple-watch", directory);
  const sourcePath = path.relative(config.modRequest.platformProjectRoot, source);
  // The same Icon Composer bundle includes circular watchOS and square iOS layouts.
  const icon = path.relative(
    config.modRequest.platformProjectRoot,
    path.resolve(config.modRequest.projectRoot, config.ios.icon),
  );
  const swift = fs
    .readdirSync(source)
    .filter((file) => file.endsWith(".swift"))
    .sort();
  if (!swift.length) throw new Error("Missing Apple Watch sources in " + source);

  const children = [];
  function file(filename, type) {
    const ref = put(objects, "PBXFileReference", name + "/" + filename, path.basename(filename), {
      lastKnownFileType: type,
      path: JSON.stringify(filename),
      sourceTree: "SOURCE_ROOT",
    });
    children.push(ref);
    return ref;
  }
  function phase(isa, label, files) {
    return put(objects, isa, name, label, {
      buildActionMask: 2147483647,
      files: files.map((ref) =>
        put(objects, "PBXBuildFile", ref.value, ref.comment + " in " + label, {
          fileRef: ref.value,
          fileRef_comment: ref.comment,
        }),
      ),
      runOnlyForDeploymentPostprocessing: 0,
    });
  }

  const plist = path.join(sourcePath, "Info.plist");
  file(plist, "text.plist.xml");
  const buildPhases = [
    phase(
      "PBXSourcesBuildPhase",
      "Sources",
      swift.map((f) => file(path.join(sourcePath, f), "sourcecode.swift")),
    ),
    phase("PBXFrameworksBuildPhase", "Frameworks", []),
    phase(
      "PBXResourcesBuildPhase",
      "Resources",
      watch ? [file(icon, "folder.iconcomposer.icon")] : [],
    ),
  ];
  append(
    objects.PBXGroup[firstProject.mainGroup].children,
    put(objects, "PBXGroup", name, name, { name, children, sourceTree: '"<group>"' }),
  );

  const productName = name + (watch ? ".app" : ".appex");
  const product = put(objects, "PBXFileReference", name, productName, {
    explicitFileType: watch ? "wrapper.application" : '"wrapper.app-extension"',
    includeInIndex: 0,
    path: productName,
    sourceTree: "BUILT_PRODUCTS_DIR",
  });
  append(objects.PBXGroup[firstProject.productRefGroup].children, product);

  const buildConfigurations = ["Debug", "Release"].map((mode) =>
    put(objects, "XCBuildConfiguration", name + "/" + mode, mode, {
      name: mode,
      buildSettings: {
        PRODUCT_NAME: '"$(TARGET_NAME)"',
        PRODUCT_BUNDLE_IDENTIFIER: JSON.stringify(bundleId),
        MARKETING_VERSION: JSON.stringify(config.version || "1.0"),
        CURRENT_PROJECT_VERSION: JSON.stringify(config.ios.buildNumber || "1"),
        CODE_SIGN_STYLE: "Automatic",
        ...(config.ios.appleTeamId && { DEVELOPMENT_TEAM: config.ios.appleTeamId }),
        SDKROOT: "watchos",
        SUPPORTED_PLATFORMS: '"watchos watchsimulator"',
        WATCHOS_DEPLOYMENT_TARGET: "10.0",
        TARGETED_DEVICE_FAMILY: 4,
        SKIP_INSTALL: "YES",
        SWIFT_VERSION: "5.0",
        SWIFT_OPTIMIZATION_LEVEL: mode === "Debug" ? '"-Onone"' : '"-O"',
        INFOPLIST_FILE: JSON.stringify(plist),
        T3_WATCH_NAME: JSON.stringify(config.name),
        ...(watch
          ? {
              ASSETCATALOG_COMPILER_APPICON_NAME: JSON.stringify(path.basename(icon, ".icon")),
              T3_PHONE_BUNDLE_ID: JSON.stringify(config.ios.bundleIdentifier),
            }
          : { APPLICATION_EXTENSION_API_ONLY: "YES" }),
      },
    }),
  );
  const configs = put(
    objects,
    "XCConfigurationList",
    name,
    'Build configuration list for PBXNativeTarget "' + name + '"',
    {
      buildConfigurations,
      defaultConfigurationIsVisible: 0,
      defaultConfigurationName: "Release",
    },
  );
  const ref = put(objects, "PBXNativeTarget", name, name, {
    name,
    productName: name,
    productType: watch
      ? '"com.apple.product-type.application"'
      : '"com.apple.product-type.app-extension"',
    productReference: product.value,
    productReference_comment: productName,
    buildConfigurationList: configs.value,
    buildConfigurationList_comment: configs.comment,
    buildPhases,
    buildRules: [],
    dependencies: [],
  });
  append(firstProject.targets, ref);
  return { ref, product };
}

function embed(project, parentId, child) {
  const { uuid: projectId } = project.getFirstProject();
  const objects = project.hash.project.objects;
  const parent = objects.PBXNativeTarget[parentId];
  const { ref, product } = child;
  const watch = ref.comment === WATCH;
  const name = watch ? "Embed Watch Content" : "Embed App Extensions";
  const buildFile = put(objects, "PBXBuildFile", ref.value, product.comment + " in " + name, {
    fileRef: product.value,
    fileRef_comment: product.comment,
    settings: { ATTRIBUTES: ["RemoveHeadersOnCopy"] },
  });
  const copyPhase = put(objects, "PBXCopyFilesBuildPhase", ref.value, name, {
    name: JSON.stringify(name),
    buildActionMask: 2147483647,
    dstPath: watch ? '"$(CONTENTS_FOLDER_PATH)/Watch"' : '""',
    dstSubfolderSpec: watch ? 16 : 13,
    files: [buildFile],
    runOnlyForDeploymentPostprocessing: 0,
  });
  append(parent.buildPhases, copyPhase);

  const proxy = put(objects, "PBXContainerItemProxy", ref.value, "PBXContainerItemProxy", {
    containerPortal: projectId,
    proxyType: 1,
    remoteGlobalIDString: ref.value,
    remoteInfo: ref.comment,
  });
  append(
    parent.dependencies,
    put(objects, "PBXTargetDependency", ref.value, "PBXTargetDependency", {
      target: ref.value,
      target_comment: ref.comment,
      targetProxy: proxy.value,
      targetProxy_comment: proxy.comment,
    }),
  );
}

module.exports = function withAppleWatch(config) {
  const watchId = config.ios.bundleIdentifier + ".watchkitapp";
  const complicationId = watchId + ".complication";
  const extra = (config.extra ??= {});
  const eas = (extra.eas ??= {});
  const build = (eas.build ??= {});
  const experimental = (build.experimental ??= {});
  const ios = (experimental.ios ??= {});
  ios.appExtensions = [
    ...(ios.appExtensions ?? []).filter(
      ({ targetName }) => targetName !== WATCH && targetName !== COMPLICATION,
    ),
    { targetName: WATCH, bundleIdentifier: watchId },
    { targetName: COMPLICATION, bundleIdentifier: complicationId },
  ];
  return withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    const phone = project.getFirstTarget().uuid;
    const watch = addTarget(cfg, WATCH, watchId, "App");
    const complication = addTarget(cfg, COMPLICATION, complicationId, "Complication");
    embed(project, phone, watch);
    embed(project, watch.ref.value, complication);
    return cfg;
  });
};
