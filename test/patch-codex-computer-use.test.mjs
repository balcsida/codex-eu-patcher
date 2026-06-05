import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import test from "node:test";

const patcherPath = resolve("patch-codex-computer-use.mjs");
const plistBuddyTestOptions = {
  skip: process.platform !== "darwin" ? "requires /usr/libexec/PlistBuddy" : false,
};

function runPatcherExpression(expression, extraEnv = {}) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
process.env.CODEX_EU_PATCHER_TEST = "1";
const patcher = await import(${JSON.stringify(patcherPath)});
${expression}
`,
    ],
    {
      cwd: resolve("."),
      env: { ...process.env, ...extraEnv },
      encoding: "utf8",
    },
  );
}

test("help includes auto-patch management flags", () => {
  const result = runPatcherExpression(`
if (!patcher.usage.includes("--install-auto-patch")) throw new Error("missing install flag");
if (!patcher.usage.includes("--uninstall-auto-patch")) throw new Error("missing uninstall flag");
if (!patcher.usage.includes("--auto-patch-service")) throw new Error("missing service flag");
`);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("auto-patch plist escapes configured paths and runs node service", () => {
  const result = runPatcherExpression(`
const plist = patcher.launchAgentPlist({
  nodePath: "/usr/local/bin/node",
  patcherPath: "/tmp/Codex & Patch/patch-codex-computer-use.mjs",
  appPath: "/Applications/Codex.app",
  logOut: "/tmp/out.log",
  logErr: "/tmp/err.log",
});
if (!/com\\.codex-eu-patcher\\.autopatch/.test(plist)) throw new Error("missing label");
if (!plist.includes("/usr/local/bin/node")) throw new Error("missing node path");
if (!plist.includes("/tmp/Codex &amp; Patch/patch-codex-computer-use.mjs")) throw new Error("missing escaped patcher path");
if (!plist.includes("--auto-patch-service")) throw new Error("missing service mode");
if (!plist.includes("/Applications/Codex.app")) throw new Error("missing app path");
if (!plist.includes("<key>EnvironmentVariables</key>")) throw new Error("missing environment variables");
if (!plist.includes("<key>PATH</key>")) throw new Error("missing PATH environment");
if (!plist.includes("/usr/local/bin")) throw new Error("missing node directory in PATH");
`);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("marker freshness checks current stamp and code signature", plistBuddyTestOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-marker-test-"));
  try {
    const result = runPatcherExpression(
      `
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const app = join(${JSON.stringify(root)}, "Codex.app");
const contents = join(app, "Contents");
await mkdir(contents, { recursive: true });
await writeFile(join(contents, "Info.plist"), \`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>
\`);

if (await patcher.isPatchMarkerCurrent(app) !== false) throw new Error("fresh app should be stale");
await patcher.writePatchMarker(app);
if (await patcher.isPatchMarkerCurrent(app, { verifySignature: () => true }) !== true) throw new Error("written marker should be current");
if (await patcher.isPatchMarkerCurrent(app, { verifySignature: () => false }) !== false) throw new Error("unsigned marker should be stale");
if (await patcher.isPatchMarkerCurrent(app, { verifySignature: () => true, verifyQuarantine: () => false }) !== false) throw new Error("quarantined marker should be stale");
const plist = await readFile(join(contents, "Info.plist"), "utf8");
if (!plist.includes("CodexEUPatcherApplied")) throw new Error("marker key was not written");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch service skips bundles with a current marker", plistBuddyTestOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-service-current-test-"));
  try {
    const result = runPatcherExpression(
      `
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const app = join(${JSON.stringify(root)}, "Codex.app");
const contents = join(app, "Contents");
await mkdir(contents, { recursive: true });
await writeFile(join(contents, "Info.plist"), \`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>
\`);
await patcher.writePatchMarker(app);

let called = false;
const code = await patcher.runAutoPatchService(app, {
  isCurrent: async () => true,
  patchApp: async () => {
    called = true;
  },
  log: () => {},
});
if (code !== 0) throw new Error(\`expected exit 0, got \${code}\`);
if (called) throw new Error("current app should not be patched");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch service calls patchApp for stale bundles", plistBuddyTestOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-service-stale-test-"));
  try {
    const result = runPatcherExpression(
      `
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const app = join(${JSON.stringify(root)}, "Codex.app");
const contents = join(app, "Contents");
await mkdir(contents, { recursive: true });
await writeFile(join(contents, "Info.plist"), \`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>
\`);

let calls = 0;
const code = await patcher.runAutoPatchService(app, {
  isCurrent: async () => false,
  patchApp: async () => {
    calls += 1;
    await patcher.writePatchMarker(app);
  },
  log: () => {},
});
if (code !== 0) throw new Error(\`expected exit 0, got \${code}\`);
if (calls !== 1) throw new Error(\`expected one patch call, got \${calls}\`);
if (await patcher.isPatchMarkerCurrent(app, { verifySignature: () => true, verifyQuarantine: () => true }) !== true) throw new Error("marker was not written");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch service leaves marker writes to patchApp", plistBuddyTestOptions, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-service-marker-owner-test-"));
  try {
    const result = runPatcherExpression(
      `
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const app = join(${JSON.stringify(root)}, "Codex.app");
const contents = join(app, "Contents");
const infoPlist = join(contents, "Info.plist");
await mkdir(contents, { recursive: true });
await writeFile(infoPlist, \`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>
\`);

const code = await patcher.runAutoPatchService(app, {
  isCurrent: async () => false,
  patchApp: async () => {
    await patcher.writePatchMarker(app);
    const marker = spawnSync("/usr/libexec/PlistBuddy", [
      "-c",
      "Set :CodexEUPatcherApplied patchApp-owned",
      infoPlist,
    ]);
    if (marker.status !== 0) throw new Error("failed to set patchApp marker");
  },
  log: () => {},
});
if (code !== 0) throw new Error(\`expected exit 0, got \${code}\`);
const plist = await readFile(infoPlist, "utf8");
if (!plist.includes("patchApp-owned")) throw new Error("service overwrote patchApp marker");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch service disables backups for automatic retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-service-options-test-"));
  try {
    const result = runPatcherExpression(
      `
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const app = join(${JSON.stringify(root)}, "Codex.app");
await mkdir(app, { recursive: true });

let receivedOptions = null;
const code = await patcher.runAutoPatchService(app, {
  isCurrent: async () => false,
  patchApp: async (_app, options) => {
    receivedOptions = options;
  },
  log: () => {},
});
if (code !== 0) throw new Error(\`expected exit 0, got \${code}\`);
if (receivedOptions?.backup !== false) throw new Error(\`expected backup false, got \${JSON.stringify(receivedOptions)}\`);
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch agent paths live under the user Library", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-agent-paths-test-"));
  try {
    const result = runPatcherExpression(
      `
const paths = patcher.autoPatchAgentPaths("/Applications/Codex.app");
if (paths.plistPath !== ${JSON.stringify(join(root, "Library", "LaunchAgents", "com.codex-eu-patcher.autopatch.plist"))}) {
  throw new Error(\`unexpected plist path: \${paths.plistPath}\`);
}
if (paths.logOut !== ${JSON.stringify(join(root, "Library", "Logs", "codex-eu-patcher-auto.out.log"))}) {
  throw new Error(\`unexpected stdout path: \${paths.logOut}\`);
}
if (paths.logErr !== ${JSON.stringify(join(root, "Library", "Logs", "codex-eu-patcher-auto.err.log"))}) {
  throw new Error(\`unexpected stderr path: \${paths.logErr}\`);
}
`,
      { HOME: root },
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("install auto-patch agent writes plist and bootstraps job", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-agent-install-test-"));
  try {
    const result = runPatcherExpression(
      `
import { readFile } from "node:fs/promises";

const calls = [];
await patcher.installAutoPatchAgent("/Applications/Codex.app", {
  nodePath: "/usr/local/bin/node",
  patcherPath: "/tmp/patch-codex-computer-use.mjs",
  runCommand: (cmd, args) => calls.push([cmd, args]),
});

const paths = patcher.autoPatchAgentPaths("/Applications/Codex.app");
const plist = await readFile(paths.plistPath, "utf8");
if (!plist.includes("/usr/local/bin/node")) throw new Error("node path not written");
if (!plist.includes("/tmp/patch-codex-computer-use.mjs")) throw new Error("patcher path not written");
if (!plist.includes("--auto-patch-service")) throw new Error("service flag not written");
if (!calls.some(([cmd, args]) => cmd === "launchctl" && args[0] === "bootstrap")) {
  throw new Error(\`bootstrap not called: \${JSON.stringify(calls)}\`);
}
if (!calls.some(([cmd, args]) => cmd === "launchctl" && args[0] === "kickstart")) {
  throw new Error(\`kickstart not called: \${JSON.stringify(calls)}\`);
}
`,
      { HOME: root },
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseArgs recognizes auto-patch CLI modes", () => {
  const result = runPatcherExpression(`
const install = patcher.parseArgs(["--install-auto-patch", "/Applications/Codex.app"]);
if (!install.options.installAutoPatch) throw new Error("install mode not parsed");
if (install.appPath !== "/Applications/Codex.app") throw new Error(\`unexpected install path: \${install.appPath}\`);

const uninstall = patcher.parseArgs(["--uninstall-auto-patch"]);
if (!uninstall.options.uninstallAutoPatch) throw new Error("uninstall mode not parsed");

const service = patcher.parseArgs(["--auto-patch-service", "/Applications/Codex.app"]);
if (!service.options.autoPatchService) throw new Error("service mode not parsed");
if (service.appPath !== "/Applications/Codex.app") throw new Error(\`unexpected service path: \${service.appPath}\`);
`);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});
