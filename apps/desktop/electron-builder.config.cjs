// How the desktop app is packed, signed and published. The name, app id, publisher and GitHub repository all come from
// homebase.config.json at the top of the repository.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const config = JSON.parse(readFileSync(join(__dirname, "..", "..", "homebase.config.json"), "utf8"));
const [owner, repo] = config.repository.split("/");

// Notarising needs an Apple ID, an app-specific password and a team id. Without them a Mac build is still signed if a
// certificate is there, just not notarised, which is fine for trying a build on your own Mac.
const notarize = Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID);

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: config.appId,
  productName: config.productName,
  copyright: `Copyright © ${config.publisher}`,
  directories: { app: "app", output: "release", buildResources: "build" },
  // better-sqlite3 brings its source and a binary for every platform; each build keeps only its own binaries.
  files: ["**/*", "!**/*.map", "!node_modules/better-sqlite3/{src,deps,binding.gyp}"],
  asar: true,
  asarUnpack: ["**/*.node"],
  // Its Node-API binaries work in Electron as they are, so there's nothing to rebuild.
  npmRebuild: false,
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  publish: [{ provider: "github", owner, repo, releaseType: "draft" }],
  artifactName: "${productName}-${version}-${os}-${arch}.${ext}",
  mac: {
    category: "public.app-category.productivity",
    target: [
      { target: "dmg", arch: ["arm64", "x64"] },
      { target: "zip", arch: ["arm64", "x64"] },
    ],
    icon: "build/icon.icns",
    files: ["!node_modules/better-sqlite3/prebuilds/{linux,win32}*"],
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    notarize,
    minimumSystemVersion: "13.0",
    darkModeSupport: true,
    extendInfo: {
      NSLocalNetworkUsageDescription: "Homebase only uses your local network if you turn on Settings → Devices, so your phone and other computers can open your pages.",
    },
  },
  dmg: { writeUpdateInfo: false },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "build/icon.ico",
    files: ["!node_modules/better-sqlite3/prebuilds/{linux,darwin}*"],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
  },
  // The default AppImage format needs libfuse2, which recent Ubuntu doesn't install. This one carries what it needs.
  toolsets: { appimage: "1.0.3" },
  linux: {
    target: [{ target: "AppImage", arch: ["x64"] }],
    icon: "build/icons",
    files: ["!node_modules/better-sqlite3/prebuilds/{darwin,win32}*"],
    category: "Office",
    // So the desktop links the running window to Homebase's menu entry and icon.
    syncDesktopName: true,
    synopsis: "Your notes, pages and databases, on your own computer",
    maintainer: config.publisher,
  },
};
