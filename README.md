# myterm

A persistent web-based terminal — access a real shell from any browser, desktop
or mobile. Node + Express + `node-pty` + xterm.js (WebGL renderer), with
multi-session tabs, persistent scrollback, and a mobile UI tuned for touch.

## Features

- **Real shell** — each session is a live `bash` (or `$SHELL`) pty on the server.
- **Persistent sessions** — reconnect to the same shell; scrollback is replayed
  on reconnect. Sessions survive disconnects (until idle eviction).
- **Multi-session tabs** — open, rename, switch, and close terminals from the
  toolbar.
- **Themes** — Dark / Light, remembered per browser.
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

> Never commit `.myterm-token`. It's in `.gitignore`.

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
- `data` messages are written to the pty; `resize` messages resize it (so the
  shell gets `SIGWINCH` and the terminal stays in sync on fit / keyboard show).
- Each tab in the toolbar is a separate session id (kept in the URL), so you
  can open several terminals in one page and switch between them.

## Security notes

- Auth is a single shared token. Run it behind HTTPS (a reverse proxy) for real
  use — the mobile copy/paste paths work best over a secure context.
- Replayed scrollback is sanitized: terminal *query* sequences (DA, OSC color
  queries, DECRQM, DSR, …) are stripped before replay so the freshly-opened
  terminal doesn't re-emit their responses into the pty (which would otherwise
  show up as garbage at the shell prompt on every tab switch).
- Failed-auth rate limiting: 5 failures per 5 minutes per IP.
- WebSocket payload cap: 16 KiB per message.

## File transfer

Browser ↔ server-shell file transfer over HTTP on the same port, scoped to a
session and token-authed (`X-Myterm-Token` header — never in the URL).

- **Upload** — `⤴` button (or drag files onto the terminal) picks files; the
  raw bytes are streamed to `POST /upload?session=&name=` and written into the
  session's *current* working directory (it follows `cd`). The path is echoed
  into the terminal when done. Duplicate names auto-suffix (`-1`, `-2`…).
- **Download** — `⤓` button prompts for a server path (prefilled with the
  current terminal selection); `GET /download?session=&path=` streams the file
  back. Relative paths resolve against the session cwd.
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
