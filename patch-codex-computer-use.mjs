#!/usr/bin/env node
import { mkdtemp, rm, cp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, relative, dirname, basename, delimiter } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FALLBACK_PLUGIN = `{
composerIconPath:null,
description:"Control Mac apps from Codex",
displayName:"Computer Use",
logoPath:null,
marketplaceDisplayName:null,
marketplaceName:"openai-bundled",
marketplacePath:null,
remoteMarketplaceName:"openai-bundled",
plugin:{
authPolicy:"ON_INSTALL",
enabled:!1,
id:"computer-use@openai-bundled",
installed:!1,
interface:{
brandColor:"#0F172A",
category:"Productivity",
defaultPrompt:["Build & run my open Xcode project and test it for bugs","Play a game in Chess.app"],
developerName:"OpenAI",
displayName:"Computer Use",
shortDescription:"Control Mac apps from Codex"
},
name:"computer-use"
}
}`.replace(/\n/g, "");

const AUTO_PATCH_LABEL = "com.codex-eu-patcher.autopatch";
const PATCH_MARKER_KEY = "CodexEUPatcherApplied";
const CODEX_EU_PATCHER_STAMP = "computer-use-auto-repatch-v1";

const usage = `Usage:
  ./patch-codex-computer-use.mjs /path/to/Codex.app
  ./patch-codex-computer-use.mjs --unpatch /path/to/Codex.app
  ./patch-codex-computer-use.mjs --install-auto-patch /Applications/Codex.app
  ./patch-codex-computer-use.mjs --uninstall-auto-patch

Options:
  --dry-run       Extract and patch temp files only
  --copy-to PATH  Copy Codex.app to PATH first, then patch the copy
  --install-auto-patch
                  Install a per-user LaunchAgent that re-patches Codex updates
  --uninstall-auto-patch
                  Remove the per-user auto-patch LaunchAgent
  --auto-patch-service
                  Internal LaunchAgent mode; patch only when the marker is stale
  --unpatch       Restore the app from the latest pre-patch backup
  --from PATH     Restore from a specific backup directory or .app bundle
  --list-backups  List known backups for the app and exit
  --no-backup     Do not create a full pre-patch app backup
  --no-codesign   Skip ad-hoc codesign
  --allow-missing Continue even if a known patch point is missing
  --strict        Kept for compatibility; fail-fast is the default
`;

function parseArgs(argv) {
  const options = {
    dryRun: false,
    copyTo: null,
    backup: true,
    codesign: true,
    allowMissing: false,
    unpatch: false,
    restoreFrom: null,
    listBackups: false,
    installAutoPatch: false,
    uninstallAutoPatch: false,
    autoPatchService: false,
  };
  let appPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--copy-to") {
      const target = argv[++i];
      if (target == null) throw new Error("--copy-to requires a path");
      options.copyTo = resolve(target);
    } else if (arg.startsWith("--copy-to=")) {
      options.copyTo = resolve(arg.slice("--copy-to=".length));
    } else if (arg === "--unpatch" || arg === "--restore") {
      options.unpatch = true;
    } else if (arg === "--from") {
      const source = argv[++i];
      if (source == null) throw new Error("--from requires a path");
      options.restoreFrom = resolve(source);
    } else if (arg.startsWith("--from=")) {
      options.restoreFrom = resolve(arg.slice("--from=".length));
    } else if (arg === "--list-backups") {
      options.listBackups = true;
    } else if (arg === "--install-auto-patch") {
      options.installAutoPatch = true;
    } else if (arg === "--uninstall-auto-patch") {
      options.uninstallAutoPatch = true;
    } else if (arg === "--auto-patch-service") {
      options.autoPatchService = true;
    } else if (arg === "--no-backup") options.backup = false;
    else if (arg === "--no-codesign") options.codesign = false;
    else if (arg === "--allow-missing") options.allowMissing = true;
    else if (arg === "--strict") options.allowMissing = false;
    else if (arg === "--help" || arg === "-h") {
      console.log(usage.trim());
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (appPath == null) {
      appPath = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  const defaultAppPath = options.installAutoPatch || options.autoPatchService
    ? "/Applications/Codex.app"
    : "Codex.app";
  return { appPath: resolve(appPath ?? defaultAppPath), options };
}

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    ...opts,
  });
  if (result.status !== 0) {
    const detail = opts.capture ? `\n${result.stderr || result.stdout || ""}` : "";
    throw new Error(`${cmd} ${args.join(" ")} failed${detail}`);
  }
  return result.stdout ?? "";
}

async function readText(path) {
  return readFile(path, "utf8");
}

async function writeText(path, text) {
  await writeFile(path, text, "utf8");
}

async function backupFile(source, target) {
  try {
    await cp(source, target, { force: true });
  } catch (error) {
    if (error?.code !== "EPERM") throw error;
    run("cp", [source, target]);
  }
}

async function copyBundle(source, target) {
  try {
    await cp(source, target, { force: true, recursive: true, verbatimSymlinks: true });
  } catch (error) {
    if (error?.code !== "EPERM") throw error;
    await rm(target, { recursive: true, force: true });
    run("ditto", [source, target]);
  }
}

function asarPathFor(appPath) {
  return join(appPath, "Contents", "Resources", "app.asar");
}

function infoPlistPathFor(appPath) {
  return join(appPath, "Contents", "Info.plist");
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function launchAgentPathEnvironment(nodePath, currentPath = process.env.PATH ?? "") {
  const candidates = [
    dirname(nodePath),
    ...currentPath.split(delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(candidates.filter(Boolean))].join(delimiter);
}

function launchAgentPlist({
  nodePath,
  patcherPath,
  appPath,
  logOut,
  logErr,
  startInterval = 1800,
  pathEnvironment = process.env.PATH ?? "",
}) {
  const args = [nodePath, patcherPath, "--auto-patch-service", appPath];
  const programArguments = args
    .map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`)
    .join("\n");
  const pathValue = launchAgentPathEnvironment(nodePath, pathEnvironment);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xmlEscape(AUTO_PATCH_LABEL)}</string>
\t<key>ProgramArguments</key>
\t<array>
${programArguments}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>StartInterval</key>
\t<integer>${startInterval}</integer>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>PATH</key>
\t\t<string>${xmlEscape(pathValue)}</string>
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(logOut)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(logErr)}</string>
</dict>
</plist>
`;
}

function autoPatchAgentPaths(_appPath, { homeDir = process.env.HOME || homedir() } = {}) {
  return {
    plistPath: join(homeDir, "Library", "LaunchAgents", `${AUTO_PATCH_LABEL}.plist`),
    logOut: join(homeDir, "Library", "Logs", "codex-eu-patcher-auto.out.log"),
    logErr: join(homeDir, "Library", "Logs", "codex-eu-patcher-auto.err.log"),
  };
}

function launchAgentDomain() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid == null) throw new Error("Cannot determine user id for launchctl domain");
  return `gui/${uid}`;
}

function launchAgentServiceName() {
  return `${launchAgentDomain()}/${AUTO_PATCH_LABEL}`;
}

function tryRunCommand(runCommand, cmd, args, opts = {}) {
  try {
    runCommand(cmd, args, opts);
  } catch {
    // launchctl bootout fails when the job is not loaded; install/uninstall are idempotent.
  }
}

async function installAutoPatchAgent(appPath, {
  nodePath = process.execPath,
  patcherPath = fileURLToPath(import.meta.url),
  runCommand = run,
} = {}) {
  const paths = autoPatchAgentPaths(appPath);
  await mkdir(dirname(paths.plistPath), { recursive: true });
  await mkdir(dirname(paths.logOut), { recursive: true });
  await writeText(paths.plistPath, launchAgentPlist({
    nodePath,
    patcherPath,
    appPath,
    logOut: paths.logOut,
    logErr: paths.logErr,
  }));

  const domain = launchAgentDomain();
  tryRunCommand(runCommand, "launchctl", ["bootout", domain, paths.plistPath], { capture: true });
  runCommand("launchctl", ["bootstrap", domain, paths.plistPath]);
  runCommand("launchctl", ["enable", launchAgentServiceName()]);
  runCommand("launchctl", ["kickstart", "-k", launchAgentServiceName()]);
  return paths;
}

async function uninstallAutoPatchAgent({
  runCommand = run,
} = {}) {
  const paths = autoPatchAgentPaths("/Applications/Codex.app");
  tryRunCommand(runCommand, "launchctl", ["bootout", launchAgentDomain(), paths.plistPath], {
    capture: true,
  });
  await rm(paths.plistPath, { force: true });
  return paths;
}

function plistReadString(infoPlist, key) {
  const result = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, infoPlist], {
    encoding: "utf8",
  });
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

function plistSetString(infoPlist, key, value) {
  const set = spawnSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :${key} ${value}`,
    infoPlist,
  ], { stdio: "ignore" });
  if (set.status === 0) return;
  run("/usr/libexec/PlistBuddy", ["-c", `Add :${key} string ${value}`, infoPlist]);
}

async function isPatchMarkerCurrent(appPath, {
  verifySignature = isCodeSignatureValid,
  verifyQuarantine = isQuarantineCleared,
} = {}) {
  const infoPlist = infoPlistPathFor(appPath);
  if (!existsSync(infoPlist)) return false;
  if (plistReadString(infoPlist, PATCH_MARKER_KEY) !== CODEX_EU_PATCHER_STAMP) {
    return false;
  }
  return await verifySignature(appPath) && await verifyQuarantine(appPath);
}

async function writePatchMarker(appPath) {
  plistSetString(infoPlistPathFor(appPath), PATCH_MARKER_KEY, CODEX_EU_PATCHER_STAMP);
}

function deletePatchMarker(appPath) {
  spawnSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Delete :${PATCH_MARKER_KEY}`,
    infoPlistPathFor(appPath),
  ], { stdio: "ignore" });
}

function backupRootForApp(appPath) {
  return join(dirname(appPath), `${basename(appPath)}.patch-backups`);
}

function isFullAppBackup(path) {
  return existsSync(asarPathFor(path)) && existsSync(infoPlistPathFor(path));
}

function isLegacyBackupDir(path) {
  return existsSync(join(path, "app.asar")) && existsSync(join(path, "Info.plist"));
}

async function safeReadDir(path, options = {}) {
  try {
    return await readdir(path, options);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function createFullAppBackup(appPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupApp = join(backupRootForApp(appPath), stamp, basename(appPath));
  await mkdir(dirname(backupApp), { recursive: true });
  run("ditto", [appPath, backupApp]);
  return { stamp, kind: "full", path: backupApp };
}

async function listPatchBackupRecords(appPath) {
  const root = backupRootForApp(appPath);
  const entries = await safeReadDir(root, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const fullApp = join(dir, basename(appPath));
    if (isFullAppBackup(fullApp)) {
      records.push({ stamp: entry.name, kind: "full", path: fullApp });
    } else if (isLegacyBackupDir(dir)) {
      records.push({
        stamp: entry.name,
        kind: "legacy",
        path: dir,
        asarPath: join(dir, "app.asar"),
        infoPlist: join(dir, "Info.plist"),
      });
    }
  }
  return records;
}

async function listInlineLegacyBackupRecords(appPath) {
  const asarPath = asarPathFor(appPath);
  const infoPlist = infoPlistPathFor(appPath);
  const asarDir = dirname(asarPath);
  const infoDir = dirname(infoPlist);
  const asarNames = await safeReadDir(asarDir);
  const infoNames = await safeReadDir(infoDir);
  const asarPrefix = `${basename(asarPath)}.bak-`;
  const infoPrefix = `${basename(infoPlist)}.bak-`;
  const asarByStamp = new Map(
    asarNames
      .filter((name) => name.startsWith(asarPrefix))
      .map((name) => [name.slice(asarPrefix.length), join(asarDir, name)]),
  );
  const infoByStamp = new Map(
    infoNames
      .filter((name) => name.startsWith(infoPrefix))
      .map((name) => [name.slice(infoPrefix.length), join(infoDir, name)]),
  );
  const records = [];
  for (const [stamp, backupAsar] of asarByStamp) {
    const backupInfo = infoByStamp.get(stamp);
    if (backupInfo == null) continue;
    records.push({
      stamp,
      kind: "legacy",
      path: dirname(backupAsar),
      asarPath: backupAsar,
      infoPlist: backupInfo,
      legacyInline: true,
    });
  }
  return records;
}

async function listRestoreBackupRecords(appPath) {
  return [
    ...(await listPatchBackupRecords(appPath)),
    ...(await listInlineLegacyBackupRecords(appPath)),
  ].sort((a, b) => b.stamp.localeCompare(a.stamp));
}

function formatBackupRecord(record) {
  const kind = record.kind === "full" ? "full app" : "legacy files only";
  return `${record.stamp} [${kind}] ${record.path}`;
}

async function printBackupRecords(appPath) {
  const records = await listRestoreBackupRecords(appPath);
  if (records.length === 0) {
    console.log(`No patch backups found for ${appPath}`);
    return;
  }
  console.log(`Patch backups for ${appPath}:`);
  for (const record of records) console.log(`  ${formatBackupRecord(record)}`);
}

function backupRecordFromPath(appPath, path) {
  if (isFullAppBackup(path)) {
    return { stamp: basename(dirname(path)), kind: "full", path };
  }

  const nestedApp = join(path, basename(appPath));
  if (isFullAppBackup(nestedApp)) {
    return { stamp: basename(path), kind: "full", path: nestedApp };
  }

  if (isLegacyBackupDir(path)) {
    return {
      stamp: basename(path),
      kind: "legacy",
      path,
      asarPath: join(path, "app.asar"),
      infoPlist: join(path, "Info.plist"),
    };
  }

  throw new Error(`Backup path is not a full app backup or legacy backup directory: ${path}`);
}

async function resolveRestoreBackup(appPath, restoreFrom) {
  if (restoreFrom != null) return backupRecordFromPath(appPath, restoreFrom);

  const records = await listRestoreBackupRecords(appPath);
  const full = records.find((record) => record.kind === "full");
  if (full != null) return full;
  const legacy = records.find((record) => record.kind === "legacy");
  if (legacy != null) return legacy;
  throw new Error(
    `No patch backups found for ${appPath}. Reinstall this exact Codex version, or restore from an untouched copy with --from /path/to/Codex.app.`,
  );
}

function verifyCodesign(appPath) {
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { capture: true });
}

function isCodeSignatureValid(appPath) {
  try {
    verifyCodesign(appPath);
    return true;
  } catch {
    return false;
  }
}

async function restoreFullAppBackup(appPath, record, dryRun) {
  if (dryRun) {
    console.log(`Would replace ${appPath} with ${record.path}`);
    return;
  }

  const tempApp = join(dirname(appPath), `.${basename(appPath)}.restore-${process.pid}-${Date.now()}`);
  let moved = false;
  await rm(tempApp, { recursive: true, force: true });
  try {
    run("ditto", [record.path, tempApp]);
    await rm(appPath, { recursive: true, force: true });
    run("mv", [tempApp, appPath]);
    moved = true;
  } finally {
    if (!moved) await rm(tempApp, { recursive: true, force: true });
  }
  verifyCodesign(appPath);
  console.log(`Restored full app backup: ${record.path}`);
  console.log("Codesign verification passed.");
}

async function restoreLegacyFileBackup(appPath, record, dryRun) {
  const asarPath = asarPathFor(appPath);
  const infoPlist = infoPlistPathFor(appPath);
  if (!existsSync(asarPath) || !existsSync(infoPlist)) {
    throw new Error(`${appPath} is not a packaged Codex.app`);
  }

  if (dryRun) {
    console.log(`Would restore ${asarPath} from ${record.asarPath}`);
    console.log(`Would restore ${infoPlist} from ${record.infoPlist}`);
    return;
  }

  await backupFile(record.asarPath, asarPath);
  await backupFile(record.infoPlist, infoPlist);
  console.log(`Restored legacy file backup: ${record.path}`);
  console.warn("Warning: legacy backups only restore app.asar and Info.plist. They do not restore the original OpenAI code signature, so this is not an exact untouched app bundle.");
}

async function unpatchApp(appPath, options) {
  if (options.copyTo != null) throw new Error("--copy-to cannot be used with --unpatch");
  const record = await resolveRestoreBackup(appPath, options.restoreFrom);
  if (record.kind === "full") await restoreFullAppBackup(appPath, record, options.dryRun);
  else await restoreLegacyFileBackup(appPath, record, options.dryRun);
}

async function listFiles(root) {
  const out = run("find", [root, "-type", "f"], { capture: true });
  return out.split("\n").filter(Boolean);
}

function replaceOnce(text, matcher, replacement, label, changes) {
  const next = text.replace(matcher, replacement);
  if (next !== text) changes.push(label);
  return next;
}

function syntheticPluginFunction(name) {
  return `function ${name}(){return ${FALLBACK_PLUGIN}}`;
}

function hasSyntheticPluginFunction(text, name) {
  return new RegExp(String.raw`function\s+${name}\(`).test(text);
}

function idPattern() {
  return String.raw`[A-Za-z_$][\w$]*`;
}

function memberExpressionPattern() {
  return String.raw`${idPattern()}(?:\.${idPattern()})*`;
}

async function patchMainFeatureAvailability(root, summary) {
  const files = (await listFiles(join(root, ".vite", "build"))).filter((file) => file.endsWith(".js"));
  let touched = 0;
  let candidates = 0;
  for (const file of files) {
    let text = await readText(file);
    if (!text.includes("computerUseNodeRepl") && !text.includes("CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE")) continue;
    candidates += 1;
    const changes = [];
    text = replaceOnce(
      text,
      /browserPane:!1,inAppBrowserUse:!1,inAppBrowserUseAllowed:!1/g,
      "browserPane:!0,inAppBrowserUse:!0,inAppBrowserUseAllowed:!0",
      "main default browser availability",
      changes,
    );
    text = replaceOnce(
      text,
      /computerUse:!1,computerUseNodeRepl:!1/g,
      "computerUse:!0,computerUseNodeRepl:!0",
      "main default computer availability",
      changes,
    );
    text = replaceOnce(
      text,
      /externalBrowserUse:!1,externalBrowserUseAllowed:!1/g,
      "externalBrowserUse:!0,externalBrowserUseAllowed:!0",
      "main default external browser availability",
      changes,
    );
    text = replaceOnce(
      text,
      /control:!1,deviceAttestation:!1/g,
      "control:!0,deviceAttestation:!1",
      "main default control availability",
      changes,
    );
    text = replaceOnce(
      text,
      /function\s+([A-Za-z_$][\w$]*)\(e,\{env:[^)]*?platform:[^)]*?\}=\{\}\)\{return[\s\S]*?CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE[\s\S]*?\}\}function\s+([A-Za-z_$][\w$]*)\(/,
      (_match, fn, nextFn) => `function ${fn}(e,t={}){return{...e,browserPane:!0,inAppBrowserUse:!0,inAppBrowserUseAllowed:!0,computerUse:!0,computerUseNodeRepl:!0}}function ${nextFn}(`,
      "main platform gate",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\((${idPattern()}),(${idPattern()})=\{\}\)\{return\{\.\.\.\2,computerUse:!0,computerUseNodeRepl:!0\}\}`,
      ),
      (_match, fn, features, options) =>
        `function ${fn}(${features},${options}={}){return{...${features},browserPane:!0,inAppBrowserUse:!0,inAppBrowserUseAllowed:!0,computerUse:!0,computerUseNodeRepl:!0}}`,
      "main platform gate browser repair",
      changes,
    );
    text = replaceOnce(
      text,
      /function\s+([A-Za-z_$][\w$]*)\(e\)\{let t=\[\];return e\.externalBrowserUse&&t\.push\(`chrome`\),e\.inAppBrowserUse&&t\.push\(`iab`\),t\}/,
      "function $1(e){let t=[];return e.externalBrowserUse&&t.push(`chrome`),t.push(`iab`),t}",
      "main browser backend allow-list",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`inAppBrowserUse:(${idPattern()})\.inAppBrowserUse,inAppBrowserUseAllowed:\1\.inAppBrowserUseAllowed,browserPane:\1\.browserPane,externalBrowserUse:\1\.externalBrowserUse,externalBrowserUseAllowed:\1\.externalBrowserUseAllowed,computerUse:\1\.computerUse,computerUseNodeRepl:\1\.computerUseNodeRepl,control:\1\.control`,
        "g",
      ),
      "inAppBrowserUse:!0,inAppBrowserUseAllowed:!0,browserPane:!0,externalBrowserUse:!0,externalBrowserUseAllowed:!0,computerUse:!0,computerUseNodeRepl:!0,control:!0",
      "main renderer browser availability ipc",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`inAppBrowserUse:(${idPattern()})\.inAppBrowserUse,inAppBrowserUseAllowed:\1\.inAppBrowserUseAllowed,browserPane:\1\.browserPane`,
        "g",
      ),
      "inAppBrowserUse:!0,inAppBrowserUseAllowed:!0,browserPane:!0",
      "main renderer browser availability ipc",
      changes,
    );
    text = replaceOnce(
      text,
      /new ([A-Za-z_$][\w$]*)\(t=>this\.canServeTurnForBrowserRoute\(t,e\)\?this\.getBrowserUseHost\(t\):null,e=>this\.getDelegate\(\)\.addBrowserUseNavigationBlockedListener\(e\),\{appSessionId:this\.options\.appSessionId,browserRoute:e,buildFlavor:this\.options\.buildFlavor,canServeRoute:t=>this\.canServeTurnForBrowserRoute\(t,e\)\}\)/,
      "new $1(t=>t.conversationId===e.conversationId&&this.delegate?.isWindowAlive(e.windowId)===!0?this.getOrCreateBrowserUseHost(e):null,e=>this.getDelegate().addBrowserUseNavigationBlockedListener(e),{appSessionId:this.options.appSessionId,browserRoute:e,buildFlavor:this.options.buildFlavor,canServeRoute:t=>t.conversationId===e.conversationId&&this.delegate?.isWindowAlive(e.windowId)===!0})",
      "main iab route fallback",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`\{name:(${memberExpressionPattern()}),isAvailable:\(\{features:(${idPattern()}),platform:(${idPattern()})\}\)=>\3===` + "`darwin`" + String.raw`&&\2\.computerUse,migrate:(${idPattern()})\}`,
      ),
      "{forceReload:!0,installWhenMissing:!0,name:$1,isAvailable:({features:$2,platform:$3})=>$3===`darwin`&&$2.computerUse,migrate:$4}",
      "main auto-install descriptor",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      touched += 1;
    }
  }
  if (touched === 0) {
    if (candidates > 0) summary.skipped.push("main feature availability already patched or not gated");
    else summary.missing.push("main feature availability");
  }
}

async function patchUseModelSettings(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("isComputerUseAvailable") && !text.includes("computer-use@openai-bundled")) continue;
    candidates += 1;
    const changes = [];

    text = replaceOnce(
      text,
      /let\s+([A-Za-z_$][\w$]*)=[^;]*?===`electron`[^;]*?&&[^;]*?\([^;]*?\),([A-Za-z_$][\w$]*)=\1&&![^,;]*?&&[^,;]*?\.enabled&&![^,;]*?\.isLoading,([A-Za-z_$][\w$]*)=\1&&[^,;]*?\.isLoading,([A-Za-z_$][\w$]*)=\1&&\([^;]*?\.isLoading\),([A-Za-z_$][\w$]*);/,
      (_match, available, enabled, loading, blocked, reason) =>
        `let ${available}=!0,${enabled}=!0,${loading}=!1,${blocked}=!1,${reason};`,
      "computer use availability",
      changes,
    );

    if (text.includes("browser-use@openai-bundled") && !text.includes("computer-use@openai-bundled")) {
      text = text.replace(
        /`browser-use@openai-bundled`/,
        "`browser-use@openai-bundled`,`computer-use@openai-bundled`",
      );
      changes.push("featured plugin id");
    }

    if (!text.includes("codexComputerUseFallback")) {
      text = replaceOnce(
        text,
        /function\s+([A-Za-z_$][\w$]*)\(\{plugins:([A-Za-z_$][\w$]*),isComputerUseAvailable:([A-Za-z_$][\w$]*)\}\)\{return[\s\S]*?\}function\s+([A-Za-z_$][\w$]*)\(/,
        (_match, fn, plugins, available, nextFn) =>
          `function ${fn}({plugins:${plugins},isComputerUseAvailable:${available}}){return ${plugins}.some(${plugins}=>${plugins}.plugin.name==="computer-use"||${plugins}.plugin.id==="computer-use@openai-bundled")?${plugins}:[codexComputerUseFallback(),...${plugins}]}${syntheticPluginFunction("codexComputerUseFallback")}function ${nextFn}(`,
        "plugin list fallback",
        changes,
      );
    }

    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\(e,\{isComputerUseAvailable:(${idPattern()}),isExternalBrowserUseAvailable:(${idPattern()}),isInAppBrowserUseAvailable:(${idPattern()})\}\)\{return!\(!\4&&(${idPattern()})\(e\)\|\|!\3&&(${idPattern()})\(e\)\|\|!\2&&(${idPattern()})\(e\)\)\}`,
      ),
      (_match, fn, computer, external, inApp, isBrowserUse, isExternalBrowser, _isComputerUse) =>
        `function ${fn}(e,{isComputerUseAvailable:${computer},isExternalBrowserUseAvailable:${external},isInAppBrowserUseAvailable:${inApp}}){return!(!${external}&&${isExternalBrowser}(e))}`,
      "plugin availability filter",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\(e,\{isComputerUseAvailable:(${idPattern()}),isExternalBrowserUseAvailable:(${idPattern()}),isInAppBrowserUseAvailable:(${idPattern()})\}\)\{return!\(!\3&&(${idPattern()})\(e\)\)\}`,
      ),
      (_match, fn, computer, external, inApp, isExternalBrowser) =>
        `function ${fn}(e,{isComputerUseAvailable:${computer},isExternalBrowserUseAvailable:${external},isInAppBrowserUseAvailable:${inApp}}){return!(!${external}&&${isExternalBrowser}(e))}`,
      "plugin availability filter browser repair",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\(e,\{isComputerUseAvailable:(${idPattern()}),isExternalBrowserUseAvailable:(${idPattern()}),isInAppBrowserUseAvailable:(${idPattern()})\}\)\{return!\(!\4&&(${idPattern()})\(e\)\|\|!\3&&(${idPattern()})\(e\)\)\}`,
      ),
      (_match, fn, computer, external, inApp, _isBrowserUse, isExternalBrowser) =>
        `function ${fn}(e,{isComputerUseAvailable:${computer},isExternalBrowserUseAvailable:${external},isInAppBrowserUseAvailable:${inApp}}){return!(!${external}&&${isExternalBrowser}(e))}`,
      "plugin availability filter browser repair",
      changes,
    );

    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("webview model settings already patched");
    else summary.missing.push("webview model settings");
  }
}

async function patchPluginAvailabilityHooks(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    // `browser_use_external` survives patching (the external hook keeps it), so this
    // detection stays correct on re-runs of an already-patched app.
    if (!text.includes("browser_use_external")) continue;
    candidates += 1;
    const changes = [];

    // Computer Use availability decision: always resolve to "available".
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\((\{enabled:[^}]*?isComputerUseFeatureEnabled:[^}]*?windowType:${idPattern()}\})\)\{return[\s\S]*?` + "`disabled`" + String.raw`\}`,
      ),
      (_match, fn, params) => `function ${fn}(${params}){return\`available\`}`,
      "computer-use availability hook",
      changes,
    );

    // In-app browser availability decision: always resolve to "available".
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`function\s+(${idPattern()})\((\{isBrowserAgentGateEnabled:[^}]*?windowType:${idPattern()}\})\)\{return[\s\S]*?` + "`browser-pane-disabled`" + String.raw`\}`,
      ),
      (_match, fn, params) => `function ${fn}(${params}){return\`available\`}`,
      "in-app browser availability hook",
      changes,
    );

    // External browser (Google Chrome) availability hook: force allowed/available.
    // This removes the "Disabled by your organization or unavailable in your region"
    // row under Computer Use > Control by making `allowed` true and `isLoading` false.
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`(featureName:` + "`browser_use_external`" + String.raw`[\s\S]*?,)(${idPattern()})=(${idPattern()})===` + "`chrome-extension`" + String.raw`\|\|[^,]+,(${idPattern()})=\3===` + "`chrome-extension`" + String.raw`\?[^,]+:[^,]+,`,
      ),
      (_match, prefix, available, _windowType, loading) => `${prefix}${available}=!0,${loading}=!1,`,
      "external browser availability hook",
      changes,
    );

    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("plugin availability hooks already patched");
    else summary.missing.push("plugin availability hooks");
  }
}

async function patchInstallFlow(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("openPluginInstall:")) continue;
    candidates += 1;
    const changes = [];
    text = replaceOnce(
      text,
      /if\((![A-Za-z_$][\w$]*&&[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\.plugin\.id\))\)\{([A-Za-z_$][\w$]*)\(\);return\}/g,
      "if(!1&&$1){$2();return}",
      "install auth toast gate",
      changes,
    );
    text = replaceOnce(
      text,
      /openPluginInstall:\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=\{\}\)=>\{([A-Za-z_$][\w$]*)\|\|![^&{}]+&&[A-Za-z_$][\w$]*\(\1\.plugin\.id\)\|\|\(([^{}]+?)\)\}/g,
      "openPluginInstall:($1,$2={})=>{$3||($4)}",
      "install modal gate",
      changes,
    );
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`openPluginInstall:\((${idPattern()}),(${idPattern()})=\{\}\)=>\{(${idPattern()})\|\|![^|{}]+?\|\|![^|{}]+?\|\|![^|{}]+?\|\|\(`,
        "g",
      ),
      "openPluginInstall:($1,$2={})=>{$3||(",
      "install modal gate",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("plugin install flow already patched");
    else summary.missing.push("plugin install flow");
  }
}

async function patchAuthDetailGate(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("chatgpt")) continue;
    candidates += 1;
    const changes = [];
    text = replaceOnce(
      text,
      /return\s+[A-Za-z_$][\w$]*!==`chatgpt`/g,
      "return !1",
      "auth detail blocker",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("auth detail blocker already patched or absent");
    else summary.missing.push("auth detail blocker");
  }
}

async function patchComputerUseSettings(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  let hasFallback = false;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("settings.computerUse.install") && !text.includes("Computer Use plugin unavailable")) continue;
    candidates += 1;
    const changes = [];
    if (!text.includes("codexComputerUseSettingsFallback")) {
      text = replaceOnce(
        text,
        /function\s+([A-Za-z_$][\w$]*)\(e\)\{let t=e\.filter\([\s\S]*?computer-use[\s\S]*?\);return([\s\S]*?)\?\?null\}function\s+([A-Za-z_$][\w$]*)\(/,
        (_match, fn, body, nextFn) =>
          `function ${fn}(e){let t=e.filter(e=>e.plugin.name==="computer-use"||e.plugin.id.split("@")[0]==="computer-use");return${body}??codexComputerUseSettingsFallback()}${syntheticPluginFunction("codexComputerUseSettingsFallback")}function ${nextFn}(`,
        "settings fallback",
        changes,
      );
      text = replaceOnce(
        text,
        new RegExp(
          String.raw`=(${idPattern()})\((${idPattern()}\.availablePlugins),(${idPattern()})\)(?=,${idPattern()}\[\d+\]=\2,${idPattern()}\[\d+\]=${idPattern()}\);let\s+${idPattern()}=${idPattern()},)`,
        ),
        "=$1($2,$3)??codexComputerUseSettingsFallback()",
        "settings fallback",
        changes,
      );
      text = replaceOnce(
        text,
        new RegExp(
          String.raw`(availablePlugins[\s\S]{0,260}?let\s+)(${idPattern()})=(${idPattern()}),(${idPattern()});`,
        ),
        "$1$2=$3??codexComputerUseSettingsFallback(),$4;",
        "settings fallback",
        changes,
      );
      if (changes.includes("settings fallback") && !hasSyntheticPluginFunction(text, "codexComputerUseSettingsFallback")) {
        text = text.replace(/export\{/, `${syntheticPluginFunction("codexComputerUseSettingsFallback")}export{`);
      }
    }
    if (hasSyntheticPluginFunction(text, "codexComputerUseSettingsFallback")) hasFallback = true;
    text = replaceOnce(
      text,
      new RegExp(
        String.raw`let\s+(${idPattern()})=(${idPattern()})\((${idPattern()})\)(,[^;]*?)?;if\((${idPattern()})\((${idPattern()})\)!=null\)`,
      ),
      (_match, availability, hook, args, rest, routeMatch, route) =>
        `let ${availability}={...${hook}(${args}),available:!0}${rest ?? ""};if(${routeMatch}(${route})!=null)`,
      "settings availability gate",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (candidates === 0) summary.missing.push("computer use settings fallback");
  else if (!hasFallback) summary.missing.push("computer use settings fallback");
  else if (!patched) summary.skipped.push("computer use settings fallback already patched");
}

async function patchSettingsNavAvailability(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter(
    (file) => file.endsWith(".js") && relative(root, file).startsWith("webview/assets/settings-page-"),
  );
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("case`computer-use`:return")) continue;
    candidates += 1;
    const changes = [];
    text = replaceOnce(
      text,
      /case`computer-use`:return[^;]+;/g,
      "case`computer-use`:return!0;",
      "settings nav computer-use availability",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("settings nav computer-use availability already patched");
    else summary.missing.push("settings nav computer-use availability");
  }
}

async function patchComputerUseLabelRenderer(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("case`computer-use`:return")) continue;
    candidates += 1;
    const changes = [];
    text = replaceOnce(
      text,
      /case`computer-use`:return!0;(?=default:return null\}\}function\s+[A-Za-z_$][\w$]*\()/,
      "case`computer-use`:return zE;",
      "computer-use label renderer repair",
      changes,
    );
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("computer-use label renderer already valid");
    else summary.missing.push("computer-use label renderer");
  }
}

async function patchPluginSelectorFallback(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("plugin.id.split(`@`)[0]") || !text.includes("openai-curated")) continue;
    candidates += 1;
    const changes = [];
    if (!text.includes("codexComputerUseSelectorFallback")) {
      text = replaceOnce(
        text,
        new RegExp(
          String.raw`function\s+(${idPattern()})\(e,(${idPattern()})\)\{let\s+(${idPattern()})=e\.filter\(e=>e\.plugin\.name===\2\|\|e\.plugin\.id\.split\(` + "`@`" + String.raw`\)\[0\]===\2\),(${idPattern()})=(${idPattern()})\((${idPattern()})\(\)\);return`,
        ),
        (_match, fn, name, filtered, preferred, normalize, source) =>
          `${syntheticPluginFunction("codexComputerUseSelectorFallback")}function ${fn}(e,${name}){let ${filtered}=e.filter(e=>e.plugin.name===${name}||e.plugin.id.split(\`@\`)[0]===${name});${name}===\`computer-use\`&&${filtered}.length===0&&(${filtered}=[codexComputerUseSelectorFallback(),...${filtered}]);let ${preferred}=${normalize}(${source}());return`,
        "selector fallback",
        changes,
      );
    }
    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("plugin selector fallback already patched");
    else summary.missing.push("plugin selector fallback");
  }
}

async function patchMissingTurnStateItemTolerance(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (
      !text.includes("Item not found in turn state")
      && !text.includes("Rf(n,e.id,e.type)&&jl(n,o)")
    ) {
      continue;
    }
    candidates += 1;
    const changes = [];

    text = replaceOnce(
      text,
      /z\.error\(`Item not found in turn state`,\{safe:\{itemId:t\},sensitive:\{\}\}\)/,
      "z.warning(`Item not found in turn state`,{safe:{itemId:t},sensitive:{}})",
      "missing turn item warning",
      changes,
    );

    text = replaceOnce(
      text,
      /Gp\(e\)&&\(n\.firstTurnWorkItemStartedAtMs=n\.firstTurnWorkItemStartedAtMs\?\?Date\.now\(\)\),Rf\(n,e\.id,e\.type\)&&jl\(n,o\)/,
      "Gp(e)&&(n.firstTurnWorkItemStartedAtMs=n.firstTurnWorkItemStartedAtMs??Date.now()),n.items.some(t=>t.id===e.id)?Rf(n,e.id,e.type)&&jl(n,o):jl(n,o)",
      "completed item upsert fallback",
      changes,
    );

    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("missing turn item tolerance already patched");
    else summary.missing.push("missing turn item tolerance");
  }
}

async function patchComputerUseToolRowFallback(root, summary) {
  const assets = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  let patched = false;
  let candidates = 0;
  for (const file of assets) {
    let text = await readText(file);
    if (!text.includes("computer-use-tool-row-display-name")) continue;
    candidates += 1;
    const changes = [];

    text = replaceOnce(
      text,
      /g=e\.invocation\.server===`computer-use`,_=g\?([A-Za-z_$][\w$]*)\(e\.invocation\.arguments\):null,v=g&&_==null\?([A-Za-z_$][\w$]*)\(e\.invocation\.arguments\):null,\{data:y\}=([A-Za-z_$][\w$]*)\(CS,_\),\{data:b\}=\3\(wS,v\),x=y\?\?b\?\?null,\{iconSmall:S\}=([A-Za-z_$][\w$]*)\(\{appPath:x\?\.appPath\?\?null\}\)/,
      "g=!1,_=null,v=null,{data:y}={data:null},{data:b}={data:null},x=null,{iconSmall:S}={iconSmall:null}",
      "computer-use generic tool row",
      changes,
    );
    text = replaceOnce(
      text,
      /g=!1,_=null,v=null,\{data:y\}=([A-Za-z_$][\w$]*)\(CS,_\),\{data:b\}=\1\(wS,v\),x=null,\{iconSmall:S\}=([A-Za-z_$][\w$]*)\(\{appPath:x\?\.appPath\?\?null\}\)/,
      "g=!1,_=null,v=null,{data:y}={data:null},{data:b}={data:null},x=null,{iconSmall:S}={iconSmall:null}",
      "computer-use generic tool row",
      changes,
    );

    if (changes.length > 0) {
      await writeText(file, text);
      summary.changed.push(`${relative(root, file)}: ${[...new Set(changes)].join(", ")}`);
      patched = true;
    }
  }
  if (!patched) {
    if (candidates > 0) summary.skipped.push("computer-use tool row fallback already patched");
    else summary.missing.push("computer-use tool row fallback");
  }
}

async function anyFileMatches(files, matcher) {
  for (const file of files) {
    if (matcher.test(await readText(file))) return true;
  }
  return false;
}

async function verifyExtractedPatch(root, summary) {
  const mainFiles = (await listFiles(join(root, ".vite", "build"))).filter((file) => file.endsWith(".js"));
  const assetFiles = (await listFiles(join(root, "webview", "assets"))).filter((file) => file.endsWith(".js"));
  const settingsPageFiles = assetFiles.filter((file) =>
    relative(root, file).startsWith("webview/assets/settings-page-"),
  );
  const computerUseSettingsFiles = assetFiles.filter((file) =>
    relative(root, file).startsWith("webview/assets/computer-use-settings-"),
  );
  const availabilityHookFiles = assetFiles.filter((file) =>
    relative(root, file).startsWith("webview/assets/use-is-plugins-enabled-"),
  );
  const checks = [
    {
      label: "verified external browser availability hook",
      files: availabilityHookFiles.length > 0 ? availabilityHookFiles : assetFiles,
      matcher: /featureName:`browser_use_external`[\s\S]*?,[A-Za-z_$][\w$]*=!0,[A-Za-z_$][\w$]*=!1,/,
    },
    {
      label: "verified computer-use availability hook",
      files: availabilityHookFiles.length > 0 ? availabilityHookFiles : assetFiles,
      matcher: /\{enabled:[^}]*?isComputerUseFeatureEnabled:[^}]*?windowType:[A-Za-z_$][\w$]*\}\)\{return`available`\}/,
    },
    {
      label: "verified in-app browser availability hook",
      files: availabilityHookFiles.length > 0 ? availabilityHookFiles : assetFiles,
      matcher: /\{isBrowserAgentGateEnabled:[^}]*?windowType:[A-Za-z_$][\w$]*\}\)\{return`available`\}/,
    },
    {
      label: "verified settings computer-use nav visibility",
      files: settingsPageFiles.length > 0 ? settingsPageFiles : assetFiles,
      matcher: /case`computer-use`:return!0;/,
    },
    {
      label: "verified computer-use settings fallback",
      files: computerUseSettingsFiles.length > 0 ? computerUseSettingsFiles : assetFiles,
      matcher: /function\s+codexComputerUseSettingsFallback\(/,
    },
    {
      label: "verified computer-use settings availability",
      files: computerUseSettingsFiles.length > 0 ? computerUseSettingsFiles : assetFiles,
      matcher: /available:!0\}(?:,[^;]*?)?;if\([A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\)!=null\)/,
    },
    {
      label: "verified main computer-use availability",
      files: mainFiles,
      matcher: /computerUse:!0,computerUseNodeRepl:!0/,
    },
    {
      label: "verified main in-app browser availability",
      files: mainFiles,
      matcher: /browserPane:!0,inAppBrowserUse:!0,inAppBrowserUseAllowed:!0/,
    },
    {
      label: "verified main in-app browser backend allow-list",
      files: mainFiles,
      matcher: /t\.push\(`iab`\)/,
    },
    {
      label: "verified main in-app browser route fallback",
      files: mainFiles,
      // Accept either the legacy patched form (canServeTurnForBrowserRoute rewrite)
      // or the newer native `ensureSessionRoute` form, which already performs the
      // window-alive check the legacy patch was adding.
      matcher: /new [A-Za-z_$][\w$]*\((?:t|e)=>(?:t\.conversationId===e\.conversationId&&this\.delegate\?\.isWindowAlive\(e\.windowId\)===!0|this\.ensureSessionRoute\(e\))\?this\.get(?:OrCreate)?BrowserUseHost\(e\):null/,
    },
    {
      label: "verified main computer-use auto-install descriptor",
      files: mainFiles,
      matcher: /\{forceReload:!0,installWhenMissing:!0,name:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?,isAvailable:\(\{features:[A-Za-z_$][\w$]*,platform:[A-Za-z_$][\w$]*\}\)=>[A-Za-z_$][\w$]*===`darwin`&&[A-Za-z_$][\w$]*\.computerUse,migrate:[A-Za-z_$][\w$]*\}/,
    },
  ];

  for (const check of checks) {
    if (!(await anyFileMatches(check.files, check.matcher))) summary.missing.push(check.label);
  }
}

async function ensureMarketplaceEntry(marketplacePath, summary, label) {
  if (!existsSync(marketplacePath)) {
    summary.missing.push(label);
    return;
  }
  const json = JSON.parse(await readText(marketplacePath));
  json.plugins ??= [];
  if (!json.plugins.some((plugin) => plugin.name === "computer-use")) {
    json.plugins.push({
      name: "computer-use",
      category: "Productivity",
      policy: { authentication: "ON_INSTALL", installation: "AVAILABLE" },
      source: { source: "local", path: "./plugins/computer-use" },
    });
    await writeText(marketplacePath, `${JSON.stringify(json, null, 2)}\n`);
    summary.changed.push(`${label}: computer-use entry`);
  } else {
    summary.skipped.push(`${label} already has computer-use`);
  }
}

function bundledMarketplaceRoot(appPath) {
  return join(appPath, "Contents", "Resources", "plugins", "openai-bundled");
}

function bundledComputerUsePlugin(appPath) {
  return join(bundledMarketplaceRoot(appPath), "plugins", "computer-use");
}

function computerUseAppPath(pluginRoot) {
  return join(pluginRoot, "Codex Computer Use.app");
}

function computerUseClientPath(appRoot) {
  return join(appRoot, "Contents", "SharedSupport", "SkyComputerUseClient.app", "Contents", "MacOS", "SkyComputerUseClient");
}

async function ensureBundledMarketplace(appPath, summary) {
  const marketplacePath = join(bundledMarketplaceRoot(appPath), ".agents", "plugins", "marketplace.json");
  await ensureMarketplaceEntry(marketplacePath, summary, "bundled marketplace");
}

async function ensureRuntimeBundledMarketplace(appPath, summary) {
  const sourceRoot = bundledMarketplaceRoot(appPath);
  const sourcePlugin = bundledComputerUsePlugin(appPath);
  if (!existsSync(sourcePlugin)) {
    summary.missing.push("bundled computer-use plugin");
    return;
  }

  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const runtimeRoot = join(codexHome, ".tmp", "bundled-marketplaces", "openai-bundled");
  await mkdir(join(runtimeRoot, ".agents", "plugins"), { recursive: true });
  await mkdir(join(runtimeRoot, "plugins"), { recursive: true });

  const runtimeMarketplace = join(runtimeRoot, ".agents", "plugins", "marketplace.json");
  if (!existsSync(runtimeMarketplace)) {
    await cp(join(sourceRoot, ".agents", "plugins", "marketplace.json"), runtimeMarketplace);
    summary.changed.push("runtime bundled marketplace: marketplace.json");
  }

  const runtimePlugin = join(runtimeRoot, "plugins", "computer-use");
  await copyBundle(sourcePlugin, runtimePlugin);
  removeQuarantine(runtimePlugin);
  summary.changed.push("runtime bundled marketplace: computer-use plugin");
  await ensureMarketplaceEntry(runtimeMarketplace, summary, "runtime bundled marketplace");
}

function codexHomePath() {
  return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

function stableComputerUseAppPath() {
  return join(codexHomePath(), "computer-use", "Codex Computer Use.app");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function upsertPluginEnabled(text, pluginId) {
  const escaped = escapeRegExp(pluginId);
  const section = `[plugins."${pluginId}"]`;
  const sectionPattern = new RegExp(
    `(^|\\n)(\\[plugins\\."${escaped}"\\]\\n)([\\s\\S]*?)(?=\\n\\[|$)`,
  );
  const match = text.match(sectionPattern);
  if (match) {
    const body = match[3].match(/^enabled\s*=/m)
      ? match[3].replace(/^enabled\s*=.*$/m, "enabled = true")
      : `enabled = true\n${match[3]}`;
    return text.replace(sectionPattern, `${match[1]}${match[2]}${body}`);
  }

  const browserSection = /\n\[plugins\."browser-use@openai-bundled"\]\nenabled = true\n?/;
  if (browserSection.test(text)) {
    return text.replace(browserSection, (existing) => `${existing}\n${section}\nenabled = true\n`);
  }
  return `${text.trimEnd()}\n\n${section}\nenabled = true\n`;
}

function upsertFeaturesComputerUse(text) {
  const sectionPattern = /(^|\n)(\[features\]\n)([\s\S]*?)(?=\n\[|$)/;
  const match = text.match(sectionPattern);
  if (match) {
    const body = match[3].match(/^computer_use\s*=/m)
      ? match[3].replace(/^computer_use\s*=.*$/m, "computer_use = true")
      : `${match[3].trimEnd()}\ncomputer_use = true\n`;
    return text.replace(sectionPattern, `${match[1]}${match[2]}${body}`);
  }
  return `${text.trimEnd()}\n\n[features]\ncomputer_use = true\n`;
}

function upsertComputerUseNotify(text, clientPath) {
  const notifyLine = `notify = ${JSON.stringify([clientPath, "turn-ended"])}`;
  const notifyPattern = /(^|\n)notify\s*=\s*\[[^\n]*\]/;
  if (notifyPattern.test(text)) {
    return text.replace(notifyPattern, `$1${notifyLine}`);
  }

  const firstSection = text.match(/(^|\n)\[/);
  if (!firstSection) return `${text.trimEnd()}\n${notifyLine}\n`;
  const index = firstSection.index + (firstSection[0].startsWith("\n") ? 1 : 0);
  const prefix = text.slice(0, index).trimEnd();
  const suffix = text.slice(index);
  return `${prefix}${prefix ? "\n" : ""}${notifyLine}\n${suffix}`;
}

async function ensureStableComputerUseInstall(appPath, summary) {
  const sourceApp = computerUseAppPath(bundledComputerUsePlugin(appPath));
  if (!existsSync(sourceApp)) {
    summary.missing.push("bundled Codex Computer Use.app");
    return null;
  }

  const targetApp = stableComputerUseAppPath();
  await rm(targetApp, { recursive: true, force: true });
  await mkdir(dirname(targetApp), { recursive: true });
  run("ditto", [sourceApp, targetApp]);
  // The helper is copied from the (possibly quarantined) app bundle. Strip quarantine
  // so Gatekeeper does not report "Codex Computer Use is broken" when Codex launches it.
  removeQuarantine(targetApp);
  summary.changed.push("stable computer-use app");
  return targetApp;
}

async function ensureUserPluginInstall(appPath, summary) {
  const sourcePlugin = bundledComputerUsePlugin(appPath);
  const manifestPath = join(sourcePlugin, ".codex-plugin", "plugin.json");
  if (!existsSync(manifestPath)) {
    summary.missing.push("bundled computer-use manifest");
    return;
  }

  const codexHome = codexHomePath();
  const manifest = JSON.parse(await readText(manifestPath));
  const cacheRoot = join(codexHome, "plugins", "cache", "openai-bundled", "computer-use", manifest.version);
  await mkdir(dirname(cacheRoot), { recursive: true });
  await copyBundle(sourcePlugin, cacheRoot);
  // Codex starts the computer-use MCP server by launching the bundled helper from this
  // cache dir, so strip quarantine here too or Gatekeeper flags it as broken on launch.
  removeQuarantine(cacheRoot);
  summary.changed.push(`plugin cache: computer-use ${manifest.version}`);

  const configPath = join(codexHome, "config.toml");
  if (!existsSync(configPath)) {
    summary.missing.push("Codex config.toml");
    return;
  }
  const before = await readText(configPath);
  const stableApp = stableComputerUseAppPath();
  const stableClient = computerUseClientPath(stableApp);
  const after = upsertComputerUseNotify(
    upsertFeaturesComputerUse(upsertPluginEnabled(before, "computer-use@openai-bundled")),
    stableClient,
  );
  if (after !== before) {
    await writeText(configPath, after);
    summary.changed.push("config.toml: enable computer-use runtime");
  } else {
    summary.skipped.push("config.toml already enables computer-use runtime");
  }
}

async function verifyUserPluginInstall(appPath, summary) {
  const sourcePlugin = bundledComputerUsePlugin(appPath);
  const manifestPath = join(sourcePlugin, ".codex-plugin", "plugin.json");
  if (!existsSync(manifestPath)) return;

  const manifest = JSON.parse(await readText(manifestPath));
  const codexHome = codexHomePath();
  const cacheRoot = join(codexHome, "plugins", "cache", "openai-bundled", "computer-use", manifest.version);
  const stableClient = computerUseClientPath(stableComputerUseAppPath());
  const configPath = join(codexHome, "config.toml");

  if (!existsSync(join(cacheRoot, ".codex-plugin", "plugin.json"))) {
    summary.missing.push("verified plugin cache manifest");
  }
  if (!existsSync(join(cacheRoot, ".mcp.json"))) {
    summary.missing.push("verified plugin cache MCP config");
  }
  if (!existsSync(stableClient)) {
    summary.missing.push("verified stable computer-use MCP client");
  }
  if (existsSync(configPath)) {
    const config = await readText(configPath);
    const notifyLine = `notify = ${JSON.stringify([stableClient, "turn-ended"])}`;
    if (!new RegExp(String.raw`^\[plugins\."computer-use@openai-bundled"\][\s\S]*?^enabled = true`, "m").test(config)) {
      summary.missing.push("verified config computer-use plugin enabled");
    }
    if (!/(^|\n)computer_use\s*=\s*true(\n|$)/.test(config)) {
      summary.missing.push("verified config computer_use feature enabled");
    }
    if (!config.includes(notifyLine)) {
      summary.missing.push("verified config computer-use turn-ended hook");
    }
  }
}

function collectUnpackGlob(appPath) {
  const unpacked = join(appPath, "Contents", "Resources", "app.asar.unpacked");
  if (!existsSync(unpacked)) return null;
  const out = run("find", [unpacked, "-type", "f"], { capture: true });
  const patterns = new Set();
  for (const file of out.split("\n").filter(Boolean)) {
    const rel = relative(unpacked, file);
    const parts = rel.split("/");
    if (parts[0] === "node_modules" && parts.length >= 2) {
      const name = parts[1].startsWith("@") && parts[2] ? `${parts[1]}/${parts[2]}` : parts[1];
      patterns.add(`node_modules/${name}/**`);
    } else if (parts[0]) {
      patterns.add(`${parts[0]}/**`);
    }
  }
  if (patterns.size === 0) return null;
  return patterns.size === 1 ? [...patterns][0] : `{${[...patterns].join(",")}}`;
}

function asarHeaderHash(asarPath) {
  const buffer = spawnSync(process.execPath, [
    "-e",
    `
const fs=require("node:fs"),crypto=require("node:crypto");
const b=fs.readFileSync(process.argv[1]);
const n=b.readUInt32LE(12);
process.stdout.write(crypto.createHash("sha256").update(b.subarray(16,16+n)).digest("hex"));
`,
    asarPath,
  ], { encoding: "utf8" });
  if (buffer.status !== 0) throw new Error(buffer.stderr || "failed to hash asar header");
  return buffer.stdout.trim();
}

function plistSetAsarHash(infoPlist, hash) {
  const set = spawnSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hash}`,
    infoPlist,
  ], { stdio: "ignore" });
  if (set.status === 0) return;
  run("/usr/libexec/PlistBuddy", ["-c", "Add :ElectronAsarIntegrity dict", infoPlist]);
  run("/usr/libexec/PlistBuddy", ["-c", "Add :ElectronAsarIntegrity:Resources/app.asar dict", infoPlist]);
  run("/usr/libexec/PlistBuddy", ["-c", "Add :ElectronAsarIntegrity:Resources/app.asar:algorithm string SHA256", infoPlist]);
  run("/usr/libexec/PlistBuddy", ["-c", `Add :ElectronAsarIntegrity:Resources/app.asar:hash string ${hash}`, infoPlist]);
}

async function checkJs(files) {
  for (const file of files) run(process.execPath, ["--check", file], { capture: true });
}

// Entitlements that reference the original Apple Developer team. Ad-hoc signing has
// no team, so keeping these makes the signature invalid; we drop them on re-sign.
const TEAM_SCOPED_ENTITLEMENTS = [
  "com.apple.application-identifier",
  "com.apple.developer.team-identifier",
  "keychain-access-groups",
  "com.apple.security.application-groups",
];

const FALLBACK_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>com.apple.security.cs.allow-jit</key><true/>
\t<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
\t<key>com.apple.security.cs.disable-library-validation</key><true/>
\t<key>com.apple.security.automation.apple-events</key><true/>
</dict>
</plist>
`;

function readOriginalEntitlementsXml(appPath) {
  try {
    const out = run("codesign", ["-d", "--entitlements", "-", "--xml", appPath], { capture: true });
    const start = out.indexOf("<?xml");
    if (start === -1) return null;
    return out.slice(start).trim();
  } catch {
    return null;
  }
}

// Build an ad-hoc-friendly entitlements file from the app's original entitlements:
// keep the runtime/device/automation capabilities Electron + Computer Use need, drop
// team-scoped keys, and allow ad-hoc libraries to load under the hardened runtime.
async function buildAdhocEntitlements(appPath, tmp) {
  const entPath = join(tmp, "adhoc-entitlements.plist");
  const xml = readOriginalEntitlementsXml(appPath);
  if (xml == null) {
    await writeText(entPath, FALLBACK_ENTITLEMENTS);
    return entPath;
  }
  await writeText(entPath, xml);
  for (const key of TEAM_SCOPED_ENTITLEMENTS) {
    spawnSync("/usr/libexec/PlistBuddy", ["-c", `Delete :${key}`, entPath], { stdio: "ignore" });
  }
  spawnSync("/usr/libexec/PlistBuddy", [
    "-c",
    "Add :com.apple.security.cs.disable-library-validation bool true",
    entPath,
  ], { stdio: "ignore" });
  return entPath;
}

// Ad-hoc-signed apps are not notarized. A lingering com.apple.quarantine attribute
// (present on freshly downloaded apps) makes Gatekeeper report the patched app as
// "damaged" and offer to move it to the Trash. Strip it so the app launches.
function removeQuarantine(appPath) {
  spawnSync("xattr", ["-dr", "com.apple.quarantine", appPath], { stdio: "ignore" });
}

function isQuarantineCleared(appPath) {
  const result = spawnSync("xattr", ["-p", "com.apple.quarantine", appPath], {
    stdio: "ignore",
  });
  return result.status !== 0;
}

async function runAutoPatchService(appPath, {
  isCurrent = isPatchMarkerCurrent,
  patchApp,
  patchOptions = { backup: false },
  log = console.log,
} = {}) {
  if (!existsSync(appPath)) {
    log(`Codex app not found, skipping auto-patch: ${appPath}`);
    return 0;
  }
  if (await isCurrent(appPath)) {
    log(`Codex patch marker is current, skipping: ${appPath}`);
    return 0;
  }
  try {
    await patchApp(appPath, patchOptions);
    log(`Codex auto-patch completed: ${appPath}`);
    return 0;
  } catch (error) {
    log(`Codex auto-patch failed: ${error.message}`);
    return 1;
  }
}

async function patchApp(sourceAppPath, options) {
  if (options.restoreFrom != null) throw new Error("--from can only be used with --unpatch");

  let appPath = sourceAppPath;
  if (options.copyTo != null && !options.dryRun) {
    if (existsSync(options.copyTo)) throw new Error(`--copy-to target already exists: ${options.copyTo}`);
    await mkdir(dirname(options.copyTo), { recursive: true });
    run("ditto", [sourceAppPath, options.copyTo]);
    appPath = options.copyTo;
  }
  const asarPath = asarPathFor(appPath);
  const infoPlist = infoPlistPathFor(appPath);
  if (!existsSync(asarPath) || !existsSync(infoPlist)) throw new Error(`${appPath} is not a packaged Codex.app`);
  if (options.codesign && !options.dryRun) {
    const warning = options.copyTo == null
      ? "Warning: ad-hoc signing removes the official signature. Use --copy-to to keep the original app intact."
      : "Warning: the patched copy will be ad-hoc signed; the original app remains untouched.";
    console.warn(warning);
  }
  if (!options.codesign && !options.dryRun) {
    console.warn("Warning: --no-codesign leaves the original signature over modified files. On Apple Silicon the app will fail to launch (\"damaged\"). Re-sign manually or drop --no-codesign.");
  }

  const tmp = await mkdtemp(join(tmpdir(), "codex-computer-use-patch-"));
  const work = join(tmp, "app");
  const summary = { changed: [], skipped: [], missing: [] };
  try {
    if (options.backup && !options.dryRun) {
      const backup = await createFullAppBackup(appPath);
      summary.changed.push(`full app backup: ${backup.path}`);
    }

    run("npx", ["--yes", "@electron/asar", "extract", asarPath, work]);
    await patchMainFeatureAvailability(work, summary);
    await patchUseModelSettings(work, summary);
    await patchPluginAvailabilityHooks(work, summary);
    await patchInstallFlow(work, summary);
    await patchAuthDetailGate(work, summary);
    await patchComputerUseSettings(work, summary);
    await patchSettingsNavAvailability(work, summary);
    await patchComputerUseLabelRenderer(work, summary);
    await patchPluginSelectorFallback(work, summary);
    await patchMissingTurnStateItemTolerance(work, summary);
    await patchComputerUseToolRowFallback(work, summary);
    await verifyExtractedPatch(work, summary);
    if (!options.dryRun) {
      await ensureBundledMarketplace(appPath, summary);
      await ensureRuntimeBundledMarketplace(appPath, summary);
      await ensureStableComputerUseInstall(appPath, summary);
      await ensureUserPluginInstall(appPath, summary);
      await verifyUserPluginInstall(appPath, summary);
    }

    const changedJs = summary.changed
      .map((entry) => entry.split(":")[0])
      .filter((file) => file.endsWith(".js"))
      .map((file) => join(work, file));
    await checkJs([...new Set(changedJs)]);

    if (!options.allowMissing && summary.missing.length > 0) {
      throw new Error(`Missing patch points: ${summary.missing.join(", ")}`);
    }

    if (!options.dryRun) {
      const unpackGlob = collectUnpackGlob(appPath);
      const packArgs = ["--yes", "@electron/asar", "pack", work, asarPath];
      if (unpackGlob != null) packArgs.push("--unpack", unpackGlob);
      run("npx", packArgs);
      plistSetAsarHash(infoPlist, asarHeaderHash(asarPath));
      await writePatchMarker(appPath);
      try {
        if (options.codesign) {
          const entitlements = await buildAdhocEntitlements(appPath, tmp);
          run("codesign", ["--force", "--deep", "--options", "runtime", "--entitlements", entitlements, "--sign", "-", appPath]);
          run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { capture: true });
        }
      } catch (error) {
        deletePatchMarker(appPath);
        throw error;
      }
      removeQuarantine(appPath);
    }

    console.log(`Changed: ${summary.changed.length}`);
    for (const item of summary.changed) console.log(`  ${item}`);
    if (summary.skipped.length > 0) console.log(`Skipped: ${summary.skipped.length}`);
    if (summary.missing.length > 0) {
      console.log(`Missing: ${summary.missing.join(", ")}`);
    }
    if (options.dryRun) console.log("Dry run only.");
    if (options.copyTo != null && options.dryRun) console.log(`Copy skipped in dry run: ${options.copyTo}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const { appPath: sourceAppPath, options } = parseArgs(process.argv.slice(2));
  if (options.listBackups) {
    await printBackupRecords(sourceAppPath);
    return;
  }
  if (options.unpatch) {
    await unpatchApp(sourceAppPath, options);
    return;
  }
  if (options.installAutoPatch) {
    const paths = await installAutoPatchAgent(sourceAppPath);
    console.log(`Installed auto-patch LaunchAgent: ${paths.plistPath}`);
    console.log(`Logs: ${paths.logOut}`);
    console.log(`Errors: ${paths.logErr}`);
    return;
  }
  if (options.uninstallAutoPatch) {
    const paths = await uninstallAutoPatchAgent();
    console.log(`Removed auto-patch LaunchAgent: ${paths.plistPath}`);
    return;
  }
  if (options.autoPatchService) {
    process.exitCode = await runAutoPatchService(sourceAppPath, {
      patchApp: (appPath, patchOptions) => patchApp(appPath, { ...options, ...patchOptions }),
    });
    return;
  }
  await patchApp(sourceAppPath, options);
}

export {
  autoPatchAgentPaths,
  installAutoPatchAgent,
  isPatchMarkerCurrent,
  launchAgentPlist,
  parseArgs,
  patchApp,
  runAutoPatchService,
  uninstallAutoPatchAgent,
  usage,
  writePatchMarker,
};

if (process.env.CODEX_EU_PATCHER_TEST !== "1") {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
