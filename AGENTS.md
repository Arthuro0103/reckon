# AGENTS.md

reckon is a local dashboard that tells you what to do about disk and memory.
It deletes nothing of a person's that they did not click. Without a click it removes only its own
files (the archiver's lock and its `.tmp`, the login agent's plist on `--uninstall` or a failed
`--install`, old log content). You may not delete anything.

## Hard rules

- Never run a command that reckon suggests (`rm`, `docker`, `sudo`, `networksetup`, `kill`,
  edits to `/etc/hosts`). Show it to the human. The human runs it.
- Never act through the panel. Since 2026-10-07 reckon can quit an app, stop a process, clear a
  cache or move a folder to the Trash from a fixed table in `lib/act.js`, only after a person clicks "Do", reads
  the preview and confirms. Never call `/api/act/*`, never click "Do" or "Confirm", never
  script the page. Point to the row. The human clicks.
- One action runs without a click, and only when the human starts it: `reckon archive --run`
  or `reckon archive --every <min>` ends (SIGTERM) Claude Code sessions idle for 15 minutes or
  more, whose conversation stays on disk (owner's decision, 2026-11-24). `reckon archive --install`
  writes a LaunchAgent (in `~/Library/LaunchAgents/`) that starts `reckon archive --every` at login
  (owner's decision, 2026-11-27), and `--uninstall` removes it. Never run `--install`,
  `--uninstall`, `--run` or `--every` on your own. `reckon archive` alone only reports, and you may
  run it.
- Every recommendation carries its `proof` and what the user would `lose` if it were wrong.
  "Cannot judge" is an answer, not an invitation to guess.
- reckon writes only inside `~/.cache/reckon/`, plus `./reckon-report.txt` from `reckon report`
  and, from a typed `reckon archive --install`, `~/Library/LaunchAgents/com.reckon.archive.plist`
  (`--uninstall` removes it). Do not write anywhere else on the user's machine.
- `reckon watch` in continuous mode fires macOS notifications, `--corner` opens a browser window,
  and `--pet` compiles a Swift file, shows a window above every window and turns on the session
  archiver (unless `--no-archive`). Ask first for each. Prefer `--once`.
- Never start the speed test (`POST /api/network/speed`) or touch the blocklist routes.
- Zero dependencies. Everything in English. Do not edit `web/pet.js` or `native/pet.swift`: the two draw the same lantern and `bin/check.js` holds them together.
- No push and no `npm publish` unless the owner says so.

## Commands

| What | Command |
|---|---|
| Test | `node bin/check.js` (exit 0 means pass) |
| Panel | `node bin/reckon`, then open http://127.0.0.1:4127 |
| Deep scan | `node bin/reckon scan` (result in `~/.cache/reckon/scan.json`) |
| One reading | `node bin/reckon watch --once` |
| Diagnostic report | `node bin/reckon report` |
| Idle Claude sessions (report only) | `node bin/reckon archive` |

## Procedures

Step-by-step guides are plain Markdown in `.claude/skills/*/SKILL.md`: `reckon-check`,
`reckon-scan`, `reckon-panel`, `reckon-watch`, `reckon-slow`, `reckon-report`. Any agent can
read them, not only Claude Code. Before a pull request, read `CONTRIBUTING.md`.
