# Auto-Repatch Codex Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-user LaunchAgent that reruns the Codex patcher whenever a Codex Desktop update replaces the patched app bundle.

**Architecture:** The existing patcher gains auto-patch management flags, a service mode, and an `Info.plist` marker written after a successful patch. The service mode skips current bundles and patches only fresh or stale bundles.

**Tech Stack:** Node.js ESM, `node:test`, macOS LaunchAgent plists, `PlistBuddy`, `launchctl`.

---

## File Structure

- Modify `patch-codex-computer-use.mjs`: add CLI flags, helper exports behind a test environment gate, LaunchAgent plist generation, marker helpers, service mode, and marker write after successful patching.
- Create `test/patch-codex-computer-use.test.mjs`: process-level and imported-helper tests using Node's built-in test runner.
- Modify `README.md`: document install, uninstall, service logs, and how updates are detected.

### Task 1: Test Auto-Patch Helper Contracts

**Files:**
- Create: `test/patch-codex-computer-use.test.mjs`
- Modify: `patch-codex-computer-use.mjs`

- [ ] **Step 1: Write the failing tests**

```js
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

process.env.CODEX_EU_PATCHER_TEST = "1";
const patcher = await import("../patch-codex-computer-use.mjs");

test("help includes auto-patch management flags", async () => {
  const output = patcher.usage;
  assert.match(output, /--install-auto-patch/);
  assert.match(output, /--uninstall-auto-patch/);
  assert.match(output, /--auto-patch-service/);
});

test("auto-patch plist escapes configured paths and runs node service", () => {
  const plist = patcher.launchAgentPlist({
    nodePath: "/usr/local/bin/node",
    patcherPath: "/tmp/Codex & Patch/patch-codex-computer-use.mjs",
    appPath: "/Applications/Codex.app",
    logOut: "/tmp/out.log",
    logErr: "/tmp/err.log",
  });

  assert.match(plist, /com\.codex-eu-patcher\.autopatch/);
  assert.match(plist, /\/usr\/local\/bin\/node/);
  assert.match(plist, /\/tmp\/Codex &amp; Patch\/patch-codex-computer-use\.mjs/);
  assert.match(plist, /--auto-patch-service/);
  assert.match(plist, /\/Applications\/Codex\.app/);
});

test("marker freshness checks current stamp", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-marker-test-"));
  try {
    const app = join(root, "Codex.app");
    const contents = join(app, "Contents");
    await mkdir(contents, { recursive: true });
    await writeFile(join(contents, "Info.plist"), "<plist><dict></dict></plist>");

    assert.equal(await patcher.isPatchMarkerCurrent(app), false);
    await patcher.writePatchMarker(app);
    assert.equal(await patcher.isPatchMarkerCurrent(app), true);
    const plist = await readFile(join(contents, "Info.plist"), "utf8");
    assert.match(plist, /CodexEUPatcherApplied/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: FAIL because `usage`, `launchAgentPlist`, `isPatchMarkerCurrent`, and `writePatchMarker` are not exported and the new flags do not exist.

- [ ] **Step 3: Add minimal helper exports and flag text**

Add `CODEX_EU_PATCHER_STAMP`, XML escaping, `launchAgentPlist`, marker helpers, a guarded export block, and the new help entries. The guarded export block must prevent `main()` from running when `CODEX_EU_PATCHER_TEST=1`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add patch-codex-computer-use.mjs test/patch-codex-computer-use.test.mjs
git commit -m "test: cover auto-patch helper contracts"
```

### Task 2: Implement Auto-Patch Service Mode

**Files:**
- Modify: `test/patch-codex-computer-use.test.mjs`
- Modify: `patch-codex-computer-use.mjs`

- [ ] **Step 1: Write the failing service skip test**

Add a test that creates a minimal fake app with a current marker, calls `runAutoPatchService(appPath, { patchApp: async () => called = true, log: () => {} })`, and asserts `called === false` with exit code `0`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: FAIL because `runAutoPatchService` is not implemented.

- [ ] **Step 3: Implement minimal service logic**

Add `runAutoPatchService(appPath, deps)` that exits `0` for missing apps and current markers, calls injected `patchApp` when stale, writes the marker after success, and returns `1` on patch errors.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add patch-codex-computer-use.mjs test/patch-codex-computer-use.test.mjs
git commit -m "feat: add auto-patch service mode"
```

### Task 3: Install and Uninstall LaunchAgent

**Files:**
- Modify: `test/patch-codex-computer-use.test.mjs`
- Modify: `patch-codex-computer-use.mjs`

- [ ] **Step 1: Write failing install test**

Add a test for `autoPatchAgentPaths("/Applications/Codex.app")` that asserts the plist path is `~/Library/LaunchAgents/com.codex-eu-patcher.autopatch.plist` and logs are under `~/Library/Logs`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: FAIL because `autoPatchAgentPaths` is not exported.

- [ ] **Step 3: Implement install and uninstall helpers**

Add `installAutoPatchAgent(appPath, options)` and `uninstallAutoPatchAgent(options)`. Install writes the plist, unloads an old job if present, bootstraps the new plist, enables it, and kicks it once. Uninstall bootouts the job if present and removes the plist.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add patch-codex-computer-use.mjs test/patch-codex-computer-use.test.mjs
git commit -m "feat: install auto-patch LaunchAgent"
```

### Task 4: Wire CLI and Patch Marker

**Files:**
- Modify: `patch-codex-computer-use.mjs`

- [ ] **Step 1: Write failing CLI tests**

Add tests that `parseArgs(["--install-auto-patch", "/Applications/Codex.app"])`, `parseArgs(["--uninstall-auto-patch"])`, and `parseArgs(["--auto-patch-service", "/Applications/Codex.app"])` set the expected option booleans.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: FAIL because `parseArgs` does not expose the new options.

- [ ] **Step 3: Wire CLI modes and successful patch marker**

Update `parseArgs`, dispatch install/uninstall/service modes before the normal patch flow, refactor the existing normal patch flow into `patchApp(appPath, options)`, and call `writePatchMarker(appPath)` only after successful pack/sign/quarantine removal.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/patch-codex-computer-use.test.mjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add patch-codex-computer-use.mjs test/patch-codex-computer-use.test.mjs
git commit -m "feat: wire auto-repatch CLI"
```

### Task 5: Document and Verify

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Update README**

Document:

```sh
./patch-codex-computer-use.mjs --install-auto-patch /Applications/Codex.app
./patch-codex-computer-use.mjs --uninstall-auto-patch
tail -f ~/Library/Logs/codex-eu-patcher-auto.out.log
tail -f ~/Library/Logs/codex-eu-patcher-auto.err.log
```

- [ ] **Step 2: Run verification**

Run:

```bash
node --test test/patch-codex-computer-use.test.mjs
node --check patch-codex-computer-use.mjs
node --check unpatch-codex-computer-use.mjs
./patch-codex-computer-use.mjs --help
./patch-codex-computer-use.mjs --dry-run /Applications/Codex.app
git diff --check
```

Expected: all commands exit `0`.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: explain auto-repatch setup"
```
