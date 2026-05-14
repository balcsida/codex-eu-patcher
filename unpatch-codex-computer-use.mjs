#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const patcher = join(scriptDir, "patch-codex-computer-use.mjs");
const result = spawnSync(process.execPath, [patcher, "--unpatch", ...process.argv.slice(2)], {
  stdio: "inherit",
});

process.exit(result.status ?? 1);
