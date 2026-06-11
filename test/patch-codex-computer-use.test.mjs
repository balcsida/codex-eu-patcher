import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

async function loadPatchHelpers(t) {
  const sourceUrl = new URL("../patch-codex-computer-use.mjs", import.meta.url);
  const source = await readFile(sourceUrl, "utf8");
  const testableSource = source.replace(
    /\nmain\(\)\.catch\(\(error\) => \{[\s\S]*?\n\}\);\n?$/,
    "\nexport { patchPluginAvailabilityHooks };\n",
  );
  const moduleRoot = await mkdtemp(join(tmpdir(), "codex-patcher-test-module-"));
  t.after(() => rm(moduleRoot, { recursive: true, force: true }));
  const modulePath = join(moduleRoot, "patcher.mjs");
  await writeFile(modulePath, testableSource, "utf8");
  return import(pathToFileURL(modulePath));
}

test("patches current computer-use availability hook shape", async (t) => {
  const { patchPluginAvailabilityHooks } = await loadPatchHelpers(t);
  const root = await mkdtemp(join(tmpdir(), "codex-patcher-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const file = join(root, "webview", "assets", "use-is-plugins-enabled-CXiEiMhr.js");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      "function p({areRequiredFeaturesEnabled:e,enabled:t,isAnyFeatureLoading:n,isComputerUseGateEnabled:r,isHostCompatiblePlatform:i,isPlatformLoading:a,windowType:o}){return t?o===`electron`?r?a?`loading`:i?n?`loading`:e?`available`:`config-requirement-disabled`:`unsupported-platform`:`statsig-disabled`:`window-type-disabled`:`disabled`}",
      "function m(e){let t=(0,l.c)(5),{hostId:n,windowType:r}=e,i=r===void 0?`electron`:r,o=a(`410065390`),s;t[0]===n?s=t[1]:(s={featureName:`browser_use_external`,hostId:n},t[0]=n,t[1]=s);let c=u(s),d=i===`chrome-extension`||o&&c.enabled&&!c.isLoading,f=i===`chrome-extension`?!1:c.isLoading,p;return t[2]!==d||t[3]!==f?(p={allowed:d,available:d,isLoading:f},t[2]=d,t[3]=f,t[4]=p):p=t[4],p}",
      "function g({isBrowserAgentGateEnabled:e,isBrowserSidebarEnabled:t,isBrowserUseEnabled:n,isLoading:r,runCodexInWsl:i,windowType:a}){return a===`chrome-extension`?`window-type-disabled`:r?`loading`:t?e?n?i?`wsl-disabled`:`available`:`config-requirement-disabled`:`statsig-disabled`:`browser-pane-disabled`}",
    ].join(""),
    "utf8",
  );

  const summary = { changed: [], skipped: [], missing: [] };
  await patchPluginAvailabilityHooks(root, summary);

  assert.deepEqual(summary.missing, []);
  assert.match(summary.changed.join("\n"), /computer-use availability hook/);

  const patched = await readFile(file, "utf8");
  assert.match(
    patched,
    /function p\(\{areRequiredFeaturesEnabled:e,enabled:t,isAnyFeatureLoading:n,isComputerUseGateEnabled:r,isHostCompatiblePlatform:i,isPlatformLoading:a,windowType:o\}\)\{return`available`\}/,
  );
});
