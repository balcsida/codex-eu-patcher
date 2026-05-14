# Codex Computer Use Patch

Reusable patcher for packaged `Codex.app` builds. It forces the Computer Use plugin to stay visible in plugin UI and settings, keeps Browser/IAB enabled in the patched app, tolerates stale tool-call events, renders Computer Use calls through the generic MCP row to avoid the chat error screen, keeps the bundled marketplace entry present, installs the native Computer Use runtime into `~/.codex`, updates Electron ASAR integrity, and ad-hoc signs the app.

> **Warning:** This project is for educational and research purposes only. Patching `Codex.app` is unsupported, may violate OpenAI/Codex terms or platform policies, can break app functionality, and could result in loss of access, account suspension, or a ban. Use at your own risk.

Ad-hoc signing removes the official OpenAI signature. The patcher keeps local Browser/IAB gates open, but patching a copy keeps `/Applications/Codex.app` untouched:

```sh
./patch-codex-computer-use.mjs --copy-to ~/Applications/Codex-Computer-Use.app /Applications/Codex.app
```

```sh
./patch-codex-computer-use.mjs /Applications/Codex.app
```

Safer test pass:

```sh
./patch-codex-computer-use.mjs --dry-run /Applications/Codex.app
```

Restore the latest full pre-patch backup before updating:

```sh
./unpatch-codex-computer-use.mjs /Applications/Codex.app
```

Check what restore points are available:

```sh
./patch-codex-computer-use.mjs --list-backups /Applications/Codex.app
```

Useful flags:

```sh
--copy-to PATH  copy Codex.app to PATH first, then patch the copy
--unpatch       restore the app from the latest pre-patch backup
--from PATH     restore from a specific backup directory or .app bundle
--list-backups  list known backups for the app and exit
--no-backup     skip the full pre-patch app backup
--no-codesign   skip ad-hoc codesign
--allow-missing keep going if any known patch point is missing
```

The patcher uses semantic markers instead of hashed bundle filenames, so it should survive renamed Vite chunks and small minifier changes in newer app versions. It fails by default if any known patch point disappears, which is safer than silently making a partial patch. Re-run it after installing or copying a newer `Codex.app`.

By default, patching now stores a full pre-patch app snapshot at `Codex.app.patch-backups/<timestamp>/Codex.app`. `--unpatch` restores that full app bundle with `ditto` and verifies the code signature afterward. Older file-only backups can still be restored, but they only replace `app.asar` and `Info.plist`; they cannot recreate the original OpenAI code signature, so use a full backup or reinstall the exact Codex version when an updater requires a truly untouched app.

The patcher also updates `~/.codex/config.toml` so `computer-use@openai-bundled`, `[features].computer_use`, and the Computer Use `turn-ended` notify hook point at a stable signed runtime under `~/.codex/computer-use`.

Quit and reopen Codex after patching. Already-open renderer processes keep the old JavaScript in memory.
