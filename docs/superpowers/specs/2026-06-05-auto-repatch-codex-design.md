# Auto-Repatch Codex Design

## Goal

Patch `/Applications/Codex.app` again after Codex Desktop installs or updates a new app bundle, without requiring the user to remember to rerun the patcher manually.

## Current State

`patch-codex-computer-use.mjs` patches a specific app bundle, updates the Electron ASAR integrity, ad-hoc signs the app, strips quarantine, and installs the bundled Computer Use runtime into `~/.codex`. Codex Desktop uses Sparkle, which replaces the app bundle during updates. A replaced bundle loses the local patch, so the existing script must be run again.

## Architecture

Add a per-user LaunchAgent managed by the existing patcher. The agent runs a new `--auto-patch-service` mode at login and on a timer. That mode checks a marker in the app bundle `Info.plist`; if the marker does not match the current patcher stamp, it runs the normal patch flow for the configured app path. A successful patch writes the marker only after the ASAR has been packed, the app has been signed, and quarantine has been removed.

The LaunchAgent is installed with `--install-auto-patch` and removed with `--uninstall-auto-patch`. The default app path is `/Applications/Codex.app`. The installer writes logs to `~/Library/Logs/codex-eu-patcher-auto.{out,err}.log` and loads the agent with `launchctl bootstrap gui/$UID`.

## Components

- `patch-codex-computer-use.mjs`: add CLI flags, plist generation, marker read/write helpers, auto-service logic, LaunchAgent install and uninstall helpers, and marker write after successful patching.
- `test/patch-codex-computer-use.test.mjs`: add process-level tests for CLI parsing and helper behavior using `node:test`.
- `README.md`: document install, uninstall, logs, and the update behavior.

## Data Flow

1. User runs `./patch-codex-computer-use.mjs --install-auto-patch /Applications/Codex.app`.
2. The script writes a LaunchAgent plist under `~/Library/LaunchAgents`.
3. The agent periodically runs `node /path/to/patch-codex-computer-use.mjs --auto-patch-service /Applications/Codex.app`.
4. The service exits without patching when the app marker matches the current patcher stamp.
5. When Sparkle replaces Codex with a fresh bundle, the marker is absent, so the service runs the existing patch flow and writes a fresh marker.

## Error Handling

If the app bundle is missing, the auto-service logs a message and exits successfully so the LaunchAgent does not enter a failure loop while Codex is not installed. If the bundle exists but patching fails, the script exits nonzero and leaves the marker unchanged. The next LaunchAgent run retries the patch.

## Testing

Use `node:test` without adding third-party dependencies. Tests cover CLI help for the new flags, LaunchAgent plist generation escaping configured paths correctly, marker freshness checks, and service skip behavior when the marker is current.
