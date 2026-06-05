import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import test from "node:test";

const patcherPath = resolve("patch-codex-computer-use.mjs");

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
`);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("marker freshness checks current stamp", async () => {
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
if (await patcher.isPatchMarkerCurrent(app) !== true) throw new Error("written marker should be current");
const plist = await readFile(join(contents, "Info.plist"), "utf8");
if (!plist.includes("CodexEUPatcherApplied")) throw new Error("marker key was not written");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-patch service skips bundles with a current marker", async () => {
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

test("auto-patch service patches stale bundles and writes marker", async () => {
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
  patchApp: async () => {
    calls += 1;
  },
  log: () => {},
});
if (code !== 0) throw new Error(\`expected exit 0, got \${code}\`);
if (calls !== 1) throw new Error(\`expected one patch call, got \${calls}\`);
if (await patcher.isPatchMarkerCurrent(app) !== true) throw new Error("marker was not written");
`,
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
