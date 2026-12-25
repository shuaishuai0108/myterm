# myterm

A persistent web-based terminal — access a real shell from any browser, desktop
or mobile. Node + Express + `node-pty` + xterm.js (WebGL renderer), with
multi-session tabs, persistent scrollback, and a mobile UI tuned for touch.

## Features

- **Real shell** — each session is a live `bash` (or `$SHELL`) pty on the server.
- **Persistent sessions** — reconnect to the same shell; scrollback is replayed
  on reconnect. Sessions survive disconnects (until idle eviction).
- **Multi-session tabs** — open, rename, drag to reorder, and close terminals
  from the toolbar (closing asks for confirmation). Each tab keeps its own
  WebSocket + xterm instance, so switching is instant and preserves scroll
  position and full-screen app state.
- **Themes** — Dark / Light, remembered per browser.
- **Claude Code integration**
  - Status drawer (toolbar `◧`), split into five tabs — 状态 / 历史 / 系统 /
    配置 / 文件. 状态 shows model, context-window usage bar with cache hit rate, cost
    and session id, plus the list of open tabs grouped by project (git root /
    cwd; click to switch). Usage is
    pushed by a statusline hook or parsed from the transcript on disk. On
    desktop it docks on the right (the terminal narrows instead of being
    covered). The 上下文构成 section mirrors `/context` exactly (System prompt /
    System tools / Skills / Messages / Free space / Autocompact buffer) by
    parsing the `/context` output from the transcript; a one-click `/context`
    action refreshes it, with an estimate as fallback. Also shows subscription
    rate limits (5h / 7d / spend) and prompt-cache health (requests, misses,
    TTL). All sections are collapsible — click a title to expand it.
  - Session history for the active tab's cwd, with resume via
    `claude --resume <id>` (current tab or a new tab).
  - 快捷指令 entry (collapsible, in the 状态 tab) collects 记录 (Ctrl+O),
    上翻/下翻, `/context`, `/compact`, `/clear`, `/model`, notifications,
    copy-resume-command and share link. Background-tab activity/unread dots and
    PgUp/PgDn page scrolling still work independently.
  - Desktop notifications when a turn finishes while the app is not in the
    foreground (hidden tab or unfocused window; sound + title blink; toggle in
    the drawer's 快捷指令). Clicking the notification focuses the app and
    switches to the finished session. And a context-usage warning
    at 80% with one-click `/compact`, `/clear` and `/model`.
  - Read-only share links (24h token): viewers can watch the session but the
    server refuses input, resize and delete frames.
  - 系统 tab: CPU % plus a per-core grid, load average (1/5/15m), memory and
    swap, disk usage, network and disk I/O throughput, host/platform/Node
    version, uptime, the myterm process PID/RSS/heap, live session/connection
    counts, Top-N processes by CPU and by RSS, and the active tab's git status
    (branch, ahead/behind, staged/modified/untracked counts).
  - 配置 tab: skills (with per-skill token counts from `/context`), MCP
    servers from `~/.claude.json` / `.mcp.json`, custom commands, subagents,
    hooks, permission counts, the raw `settings.json` chain (user → project →
    managed; secrets redacted) and loaded memory files (CLAUDE.md / memory).
  - 状态 also shows the session's TodoWrite / task list (pending / in-progress
    / completed) and tool-call counts.
  - The floating 记录/上翻/下翻 quick bar reserves space under the terminal
    (per-pane `bottom` offset) so it never covers output.
  - Claude Code is forced to its classic main-screen renderer by default so
    output lands in the terminal scrollback (`MYTERM_CLAUDE_CLASSIC=0` to keep
    the fullscreen renderer).
- **Session persistence** — tab list, cwd and a tail of each scrollback are
  snapshotted to `.myterm-state.json` (override with `MYTERM_STATE_FILE`), so
  a server restart restores the tabs and replays their recent output. Opening
  the site reattaches to an existing tab (last used → saved order → most
  recently active) instead of spawning a new shell; the `+` button (or
  `Alt+T`) is the only way to create a new tab.
- **Terminal search** — toolbar `⌕` or `Alt+F`; scans the whole scrollback.
- **Clickable URLs** in output, plus a desktop right-click menu
  (copy / paste / select all / clear / search).
- **Image upload** — paste (Ctrl+V / long-press) or drag & drop an image, or
  use the mobile `图` key; it is staged in `~/.myterm/uploads` (override with
  `MYTERM_UPLOAD_DIR`, pruned after `MYTERM_UPLOAD_TTL_HOURS`, default 7
  days) and the absolute path is typed into the terminal for Claude Code. The
  file manager's 暂存 button opens that folder; its own 上传 button still
  uploads into the browsed directory.
- **PWA** — installable from the browser (manifest + service worker).

- **Shortcuts** — `Alt+1..9` switch tabs, `Alt+T` new tab, `Alt+W` close tab,
  `Alt+F` search, `Alt+C` Claude drawer.
- **Mobile-first input** — a hidden textarea bridges the soft keyboard (with
  IME/CJK composition handling), and an accessory key bar offers ⌫ / arrows /
  Tab / Esc / Ctrl+C / paste, with long-press delete.
- **Touch gestures (mobile)**
  - Swipe → native momentum scrolling (feels like a normal page).
  - Long-press a word → copy it (falls back to the whole line); over HTTPS uses
    the Clipboard API, with an `execCommand` fallback for plain HTTP.
  - Long-press the `≡` menu button → drag the whole menu group (trigger +
    shortcut circles) anywhere; position is remembered.
  - Shortcut keys show as standalone circles in two columns, no frame.
  - Quick tap on the terminal → pop the soft keyboard.

## Requirements

- Linux (uses `node-pty`, which compiles native bindings).
- Node.js 16+ and `npm`.
- A POSIX shell (`/bin/bash` by default).

## Quick start

```bash
git clone https://github.com/shuaishuai0108/myterm.git
cd myterm
./setup.sh
```

`setup.sh` will:

1. Generate an access token into `.myterm-token` (if `MYTERM_TOKEN` isn't set)
   and `chmod 600` it.
2. `npm install`.
3. Install a **systemd user service** at
   `~/.config/systemd/user/myterm.service` (rewriting the install path and
   injecting the token), then enable + start it.

After it runs, the access URL is printed, e.g. `http://<host>:3000/`. Open it,
paste the token (see `cat .myterm-token`) to log in.

### Manual run (without systemd)

```bash
npm install
MYTERM_TOKEN="$(openssl rand -hex 12)" PORT=3000 node server.js
```

Then open `http://localhost:3000/` and enter the token.

## Configuration

All via environment variables:

| Variable        | Default            | Description                                              |
| --------------- | ------------------ | -------------------------------------------------------- |
| `PORT`          | `3000`             | Listen port.                                             |
| `HOST`          | `0.0.0.0`          | Bind address.                                            |
| `MYTERM_TOKEN`  | `myterm-dev-token` | Access token (auth is the first WebSocket message).     |
| `SHELL`         | `/bin/bash`        | Shell spawned for each session (`--login`).             |
| `MAX_SESSIONS`  | `20`               | Max live sessions; oldest idle one is evicted past this. |
| `MYTERM_CLAUDE_CLASSIC` | `1`        | Force Claude Code's classic main-screen renderer so output lands in the terminal scrollback. Set `0` to allow `/tui fullscreen`. |

> Never commit `.myterm-token`. It's in `.gitignore`.

### Claude Code status hook (optional but recommended)

myterm injects `MYTERM_SESSION_ID`, `MYTERM_CC_INGEST_URL` and
`MYTERM_CC_INGEST_TOKEN` into every pty. If your Claude Code `statusLine`
command is a Node script, forward its stdin JSON back to myterm for exact
context usage (otherwise myterm falls back to reading the newest transcript
under `~/.claude/projects/<slug>/`):

```js
const url = process.env.MYTERM_CC_INGEST_URL;
const token = process.env.MYTERM_CC_INGEST_TOKEN;
if (url && token) {
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-myterm-cc': token },
    body: input,                    // the JSON Claude Code passed on stdin
  }).catch(() => {});
}
```

The hook is inert outside myterm (those variables are absent). myterm also
strips inherited `CLAUDE_CODE_CHILD_SESSION` & co. from the pty environment,
so Claude Code started inside a tab saves transcripts and behaves like a
normal session.

### systemd commands

```bash
systemctl --user status myterm
systemctl --user restart myterm
systemctl --user stop myterm
journalctl --user -u myterm -f        # logs
```

## How it works

- The browser connects over WebSocket to `/ws?session=<id>`. The first message
  must be `{ type: "auth", token, session }`. After auth, the server attaches the
  WebSocket to the session's pty (creating the pty on first connect) and replays
  scrollback.
- Each tab owns its own WebSocket and xterm instance. Switching tabs only
  toggles which pane is visible — no reconnect and no history replay, so the
  scroll position and full-screen apps keep their state. History replay only
  happens on first connect, page reload or after a dropped connection.
- `data` messages are written to the pty; `resize` messages resize it (so the
  shell gets `SIGWINCH` and the terminal stays in sync on fit / keyboard show).
- Each tab in the toolbar is a separate session id (kept in the URL), so you
  can open several terminals in one page and switch between them.

## Security notes

- Auth is a single shared token. Run it behind HTTPS (a reverse proxy) for real
  use — the mobile copy/paste paths work best over a secure context.
- Completion notifications also require a **secure context**: they work on
  `http://localhost` but not over plain HTTP on a LAN IP (the browser treats
  that as an insecure origin and refuses permission). Use HTTPS, or open the
  site on the server itself via localhost.
- Replayed scrollback is sanitized: terminal *query* sequences (DA, OSC color
  queries, DECRQM, DSR, …) are stripped before replay so the freshly-opened
  terminal doesn't re-emit their responses into the pty (which would otherwise
  show up as garbage at the shell prompt on every tab switch).
- Failed-auth rate limiting: 5 failures per 5 minutes per IP.
- WebSocket payload cap: 16 KiB per message.

## File transfer

Browser ↔ server-shell file transfer over HTTP on the same port, scoped to a
session and token-authed (`X-Myterm-Token` header — never in the URL).

The **file manager** is the 文件 tab of the sidebar (toolbar `▤`), not a
floating dialog: on desktop it docks on the right and the terminal narrows;
on mobile it opens as the usual overlay drawer.

- **Browse** — lists the session's current working directory (it follows
  `cd`, so each tab shows its own cwd). Directories open on click; `↑` goes to
  the parent. Files can be renamed or deleted from each row; directories can
  also be downloaded as a zip.
- **Upload** — the 上传 button (or drag files onto the pane) streams raw bytes
  to `POST /upload?session=&name=&dir=` and writes them into the browsed
  folder. Duplicate names auto-suffix (`-1`, `-2`…).
- **Download** — select a file row, then 下载 (or the row's button for a
  folder, which packs it as a zip); `GET /download?session=&path=` streams it
  back.
- Upload size cap: `MAX_UPLOAD_MB` env var (default 512 MiB), 413 on overflow.

Since the user already has a full shell, downloading any readable file is not a
new capability; the only boundary is the token.

## Project layout

```
server.js            Express + ws + node-pty; sessions, auth, scrollback
myterm.service       systemd unit template (path/token rewritten by setup.sh)
setup.sh             one-shot install (token, deps, systemd service)
public/
  index.html         UI, toolbar, themes, mobile CSS
  main.js            client logic: WS, xterm, gestures, menu drag, copy
  xterm/             vendored xterm.js + fit/webgl addons + css
```

## Tech stack

- [Express](https://expressjs.com/) + [ws](https://github.com/websockets/ws)
- [node-pty](https://github.com/microsoft/node-pty)
- [xterm.js](https://xtermjs.org/) (WebGL renderer, fit addon)

## License

Personal/internal project. No license granted for redistribution.
