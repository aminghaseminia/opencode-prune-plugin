# opencode-prune-plugin

An [OpenCode](https://opencode.ai) plugin to review and delete old chats from both the **terminal UI** and the **Desktop app**.

Pick how old a chat must be, see every chat that matches, then confirm the deletion. A chat counts as old when its latest update (`time.updated`) is strictly before the cutoff you chose. Previewing never deletes anything.

```
/prune  →  choose cutoff  →  review matching chats  →  confirm  →  delete
```

## Features

- **Terminal UI**: `/prune` slash command (aliases `/prune-sessions`, `/old-sessions`) and the `Prune old sessions` command palette entry.
- **Desktop UI**: `/prune` in the composer, the `Prune old sessions` command palette entry, and **Settings → Session pruner**.
- **Presets and custom cutoffs**: 1 hour, 1 day, 7 days, 30 days, 90 days, 1 year, or a custom duration/date/time.
- **Review before delete**: shows a scrollable list with each chat's title, age, last-updated time, project directory, and archived state.
- **Safe deletion**:
  - Only root chats are matched; child/subagent sessions are not listed.
  - Deleting a root chat also deletes its subagent sessions (server-side cascade).
  - Every chat is re-checked at delete time: only root chats whose latest update is still before the cutoff are removed. Anything updated after the preview is skipped and reported.
  - Partial outcomes list every skipped or failed chat with a reason.
- **Idempotent**: re-running with the same selection is safe; already-deleted chats are skipped.

## Requirements and compatibility

| Part | Tested versions |
| --- | --- |
| Terminal UI + server/RPC | OpenCode CLI 2.2.0, 2.5.1, 2.6.4 |
| Desktop UI (Psychoscript GUI) | OpenCode Desktop 2.6.4 |

The Desktop GUI uses OpenCode 2.6's Psychoscript plugin format (`plugin.toml`, contract 1.15+). OpenCode 2.6 replaced the earlier Electron `.cjs` GUI bundle format, so the in-app review dialog requires Desktop 2.6 or newer. The terminal and server parts keep working on older CLI versions.

## Installation

Clone the repository and point OpenCode's `opencode.json` at the checkout:

```bash
git clone https://github.com/aminghaseminia/opencode-prune-plugin.git
```

Edit `~/.config/opencode/opencode.json` (or a project's `opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-prune-plugin"]
}
```

- **Terminal**: restart `opencode`; the `/prune` command and `Prune old sessions` palette entry are available.
- **Desktop**: restart OpenCode Desktop. It reads the plugin from the local server and loads `plugin.toml` + `gui/init.js`. Installed/package plugins are trust-gated: approve the plugin the first time Desktop asks.

The package exports all parts from one folder:

| Export | Entry | Purpose |
| --- | --- | --- |
| `.` | `src/index.ts` | Server plugin: registers the `prune` RPC |
| `./tui` | `src/tui.tsx` | Terminal UI plugin |
| `./gui-experimental` | `plugin.toml` | Desktop Psychoscript GUI plugin |
| `./rpc` | `src/rpc.ts` | Portable RPC contract |

## Usage

### Terminal

1. Type `/prune` (or pick **Prune old sessions** from the command palette).
2. Choose a preset or **Custom cutoff…** and enter a duration/date.
3. Review the matching chats:
   - `←`/`→` or `Tab` switches between **Cancel** and **Delete N chats**.
   - `↑`/`↓`, `PageUp`/`PageDown`, `Home`/`End` scroll the list.
   - `Enter` activates the focused choice; `Esc` cancels without deleting.
4. Confirm and wait for the result toast (or a details dialog when anything was skipped/failed).

### Desktop

1. Type `/prune` in the composer and press Enter, or run **Prune old sessions** from the command palette, or open **Settings → Session pruner → Prune old sessions…**.
2. Pick a preset or **Custom cutoff…**.
3. Review the matching chats and click **Delete N chats**; **Cancel** or `Esc` closes the dialog without deleting.
4. A toast reports the result. If some chats were skipped or failed, the dialog lists them and stays open until you click **Done**.

## How "old" is defined

A chat matches when its root session's latest update is before the cutoff:

```text
time.updated < cutoff
```

- The cutoff is computed once when you choose the cutoff and is reused unchanged for the deletion call, so nothing is deleted "later" than what you reviewed.
- Only the strict `<` comparison matches; a chat updated exactly at the cutoff is not included.
- Archived chats are included and marked `archived` in the list.
- Chats from every project directory known to the server are included.
- A chat updated between preview and confirmation is skipped (`updated since preview`), never deleted.
- If a root chat is deleted, its subagent sessions are removed with it. Old child sessions of fresh parents are never matched on their own.

## Cutoff formats

Presets cover 1 hour, 1 day, 7 days, 30 days, 90 days and 1 year. Custom input accepts:

| Input | Meaning |
| --- | --- |
| `30m`, `12h`, `7d`, `2w`, `6mo`, `1y` | Relative duration before now |
| `1.5 days`, `3 hours` | Decimal amounts and long unit names |
| `2026-01-01` | Local midnight of that date |
| `2026-01-01 15:30` | Local date and time (seconds optional) |
| `2026-01-01T15:30:00Z` | UTC date and time |
| `2026-01-01T15:30:00+02:00` | Date and time with an explicit offset |

`m` always means minutes; use `mo` for months. Dates must be valid calendar dates and the cutoff must be in the past.

## Development

Requires Node.js 20+ (Desktop e2e uses the built-in `WebSocket`, Node 22+), npm, Python 3 (TUI e2e), `sqlite3` on `PATH`, and an installed `opencode` CLI. The Desktop e2e is macOS-only and needs OpenCode Desktop installed.

```bash
npm install

npm test                  # unit tests (Bun via npx)
npm run typecheck         # tsc --noEmit
npm run test:e2e          # isolated OpenCode server: plugin metadata, pagination, strict cutoff, cascade, idempotency
npm run test:e2e:tui      # drives the real terminal UI in a PTY through /prune flows
npm run test:e2e:desktop  # drives the installed Desktop app headlessly through /prune + Settings flows
npm run check             # typecheck + unit + server e2e
npm run check:all         # everything, including TUI and Desktop e2e
```

All e2e tests create a temporary directory with isolated `HOME`, `XDG_*`, config and database, and clean up afterwards. The Desktop test additionally isolates the app's data with `RUNE_DIRS_ROOT` and drives it through OpenCode Drive's headless simulation endpoint (`OPENCODE_DRIVE`).

Useful environment variables:

| Variable | Used by | Effect |
| --- | --- | --- |
| `OPENCODE_BIN` | server/TUI/desktop e2e | `opencode` binary to test |
| `OPENCODE_DESKTOP_APP` | desktop e2e | Desktop executable (default `/Applications/OpenCode.app/Contents/MacOS/OpenCode`) |
| `E2E_PLUGIN_PATH` | all e2e | Plugin path passed to OpenCode (default: this checkout) |
| `E2E_KEEP=1` | all e2e | Keep the temporary artifacts for debugging |

The Desktop e2e skips with a message when the Desktop app is not installed.

### Project layout

```text
plugin.toml          Desktop Psychoscript plugin manifest (contract 1.15, capability: server-rpc)
gui/init.js          Desktop window half: command, settings page, cutoff picker and review dialog
gui/format.js        Pure cutoff parsing/formatting helpers for the Desktop half (CommonJS)
gui/format.d.ts      Type declarations for the GUI helpers (used by tests/editors)
src/index.ts         Server plugin entry: registers the prune RPC
src/server.ts        Session listing, preview, and guarded deletion
src/rpc.ts           Portable RPC schema shared by server, TUI and Desktop
src/shared.ts        Cutoff parsing and formatting shared by server and TUI
src/tui.tsx          Terminal UI plugin (/prune and command palette entry)
src/types.ts         Shared data shapes
test/unit/           Unit tests (server handlers, shared helpers, GUI helper parity, TUI flow)
test/e2e/run.mjs     Real OpenCode server e2e
test/e2e/tui.py      Real terminal UI e2e (PTY)
test/e2e/desktop.mjs Real Desktop UI e2e (Drive headless mode)
```

## License

MIT — see [LICENSE](LICENSE).
