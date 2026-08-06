const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.MYTERM_TOKEN || 'myterm-dev-token';
const MAX_SESSIONS = 20;
const SCROLLBACK_MAX = 300 * 1024;

const app = express();
const server = http.createServer(app);
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, p) => {
    if (p.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  },
}));
app.disable('x-powered-by');

// ---- Rate limiting for auth failures (Fix #6) ----
const RATE_WINDOW_MS = 5 * 60 * 1000;   // 5 分钟滑动窗口
const RATE_MAX_FAILURES = 5;             // 窗口内最多失败次数
const authFailures = new Map();          // ip -> [timestamp, ...]

function isRateLimited(ip) {
  const now = Date.now();
  const failures = authFailures.get(ip) || [];
  // Remove entries older than the window
  while (failures.length > 0 && failures[0] < now - RATE_WINDOW_MS) {
    failures.shift();
  }
  if (failures.length >= RATE_MAX_FAILURES) return true;
  authFailures.set(ip, failures);
  return false;
}

function recordAuthFailure(ip) {
  const failures = authFailures.get(ip) || [];
  failures.push(Date.now());
  authFailures.set(ip, failures);
}

// Clean up stale rate-limit entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, failures] of authFailures) {
    while (failures.length > 0 && failures[0] < now - RATE_WINDOW_MS) failures.shift();
    if (failures.length === 0) authFailures.delete(ip);
  }
}, 10 * 60 * 1000).unref();

// ---- WebSocket (Fix #1: no verifyClient; auth via first message) ----
const wss = new WebSocket.Server({
  server,
  maxPayload: 16 * 1024, // Fix #3: 16KB max per message
});

const sessions = new Map();
const wsToSession = new Map();
const pendingClients = new Map(); // ws -> { ip }  (Fix #1: pending auth)

function createSession(id) {
  const scrollback = { chunks: [], totalLen: 0 };
  const clients = new Set();
  const ptyProcess = pty.spawn(process.env.SHELL || '/bin/bash', ['--login'], {
    name: 'xterm-256color', cols: 200, rows: 50,
    cwd: process.env.HOME || '/tmp',
    env: { ...process.env, TERM: 'xterm-256color' },
  });

  ptyProcess.on('data', (data) => {
    scrollback.chunks.push(data);
    scrollback.totalLen += data.length;
    while (scrollback.totalLen > SCROLLBACK_MAX && scrollback.chunks.length > 1) {
      scrollback.totalLen -= scrollback.chunks.shift().length;
    }
    for (const ws of clients) { try { ws.send(data); } catch (e) {} }
  });

  ptyProcess.on('exit', (code) => {
    console.log(`[${id}] Shell exited (${code})`);
  });

  return { id, name: null, ptyProcess, scrollback, clients, createdAt: Date.now() };
}

function getSession(id) {
  if (!sessions.has(id)) {
    if (sessions.size >= MAX_SESSIONS) {
      let oldest = null;
      for (const s of sessions.values()) {
        if (!oldest || (s.clients.size === 0 && s.createdAt < oldest.createdAt)) oldest = s;
      }
      if (oldest && oldest.clients.size === 0) {
        sessions.delete(oldest.id);
        oldest.ptyProcess.kill('SIGHUP');
      }
    }
    const s = createSession(id);
    sessions.set(id, s);
    console.log(`[${id}] Created session (${sessions.size} active)`);
  }
  return sessions.get(id);
}

function deleteSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  s.ptyProcess.kill('SIGHUP');
  sessions.delete(id);
  broadcastSessions();
  console.log(`[${id}] Deleted`);
}

function broadcastSessions() {
  const list = Array.from(sessions.values()).map(s => ({
    id: s.id, name: s.name, active: s.clients.size,
  }));
  const msg = JSON.stringify({ type: 'sessions', list });
  for (const ws of wsToSession.keys()) {
    try { ws.send(msg); } catch (e) {}
  }
}

// Fix #1: Accept all connections, auth via first message
// Fix #4: Track session ownership per ws
wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress || req.headers['x-forwarded-for'] || 'unknown';

  // Fix #6: Rate limit check
  if (isRateLimited(ip)) {
    ws.close(1008, 'Too many failed attempts. Try again later.');
    return;
  }

  // Put ws in pending state - wait for auth message
  pendingClients.set(ws, { ip });

  ws.on('message', (data) => {
    const pending = pendingClients.get(ws);
    if (!pending) {
      // Already authenticated - normal message handling
      const session = wsToSession.get(ws);
      if (!session) return;
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'data') {
          session.ptyProcess.write(msg.data);
        } else if (msg.type === 'resize') {
          session.ptyProcess.resize(msg.cols, msg.rows);
        } else if (msg.type === 'rename') {
          const target = msg.sessionId ? sessions.get(msg.sessionId) : session;
          if (target) { target.name = msg.name; broadcastSessions(); }
        } else if (msg.type === 'delete') {
          // Allow deleting any existing session (auth already gated by token).
          // The original "only own session" check made deletion impossible:
          // frontend blocks deleting the current session while backend only
          // allowed deleting the current session — so nothing could be deleted.
          if (msg.sessionId && sessions.has(msg.sessionId)) {
            deleteSession(msg.sessionId);
          }
        }
      } catch (e) {
        session.ptyProcess.write(data.toString());
      }
      return;
    }

    // First message must be auth
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type !== 'auth') {
        ws.close(1008, 'Authentication required');
        pendingClients.delete(ws);
        return;
      }

      if (msg.token !== TOKEN) {
        recordAuthFailure(pending.ip);
        ws.close(1008, 'Authentication failed');
        pendingClients.delete(ws);
        return;
      }

      // Auth success
      pendingClients.delete(ws);

      const sessionId = msg.session || crypto.randomBytes(4).toString('hex');
      const session = getSession(sessionId);

      // Track ownership (Fix #4)
      ws._ownedSession = sessionId;

      session.clients.add(ws);
      wsToSession.set(ws, session);

      // Send 'session' BEFORE 'history': the client only initializes the
      // terminal once it receives the 'session' message, and drops any earlier
      // messages. Sending history first meant it arrived before the terminal
      // existed and was discarded — so switching back to a session showed no
      // scrollback.
      ws.send(JSON.stringify({ type: 'session', id: sessionId }));
      const history = session.scrollback.chunks.join('');
      if (history.length > 0) {
        ws.send(JSON.stringify({ type: 'history', data: history }));
      }
      broadcastSessions();
    } catch (e) {
      ws.close(1002, 'Protocol error');
      pendingClients.delete(ws);
    }
  });

  ws.on('close', () => {
    pendingClients.delete(ws);
    const session = wsToSession.get(ws);
    if (session) {
      session.clients.delete(ws);
      wsToSession.delete(ws);
      if (session.clients.size === 0 && !session.ptyProcess.pid) {
        sessions.delete(session.id);
      }
    }
    broadcastSessions();
  });

  ws.on('error', () => {
    pendingClients.delete(ws);
    const session = wsToSession.get(ws);
    if (session) {
      session.clients.delete(ws);
      wsToSession.delete(ws);
    }
    broadcastSessions();
  });
});

process.on('SIGTERM', () => { for (const s of sessions.values()) s.ptyProcess.kill('SIGHUP'); server.close(); });
process.on('SIGINT', () => { for (const s of sessions.values()) s.ptyProcess.kill('SIGHUP'); server.close(); });

// ==================== File transfer (upload / download) ====================
// Same token auth as the WebSocket, scoped to a session. The request body of
// POST /upload is the raw file bytes (streamed straight to disk — no multipart
// parser / extra dependency). Files land in the session's *current* working
// directory (we read /proc/<pid>/cwd so it follows `cd`), and a notice is
// echoed into the terminal so the user can immediately use the file.
const MAX_UPLOAD_BYTES = (parseInt(process.env.MAX_UPLOAD_MB, 10) || 512) * 1024 * 1024;

function safeEqualStr(a, b) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// Resolve the pty's current working directory (Linux). Falls back to $HOME
// if the process exited or /proc isn't readable.
function sessionCwd(s) {
  try { return fs.realpathSync(`/proc/${s.ptyProcess.pid}/cwd`); }
  catch (_) { return process.env.HOME || os.tmpdir(); }
}

function safeFileName(name) {
  // basename only, then strip anything that isn't word/./-/_ — stops paths
  // and shell metacharacters from sneaking in via the upload name.
  return path.basename(name || 'upload').replace(/[^\w.\-]+/g, '_') || 'upload';
}

function notifySession(s, text) {
  const msg = JSON.stringify({ type: 'notice', text });
  for (const ws of s.clients) { try { ws.send(msg); } catch (_) {} }
}

function fileAuth(req) {
  const u = new URL(req.url, 'http://x');
  const token = req.headers['x-myterm-token'] || u.searchParams.get('token');
  if (!safeEqualStr(token || '', TOKEN)) return null;
  return sessions.get(u.searchParams.get('session')) || null;
}

app.post('/upload', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const dir = sessionCwd(s);
  const ext = path.extname(safeFileName(u.searchParams.get('name')));
  const stem = path.basename(safeFileName(u.searchParams.get('name')), ext);
  let target = path.join(dir, stem + ext), n = 1;
  while (fs.existsSync(target)) { target = path.join(dir, `${stem}-${n}${ext}`); n++; }

  const out = fs.createWriteStream(target);
  let received = 0, aborted = false;
  req.on('data', (c) => {
    received += c.length;
    if (!aborted && received > MAX_UPLOAD_BYTES) {
      aborted = true;
      try { out.destroy(); } catch (_) {}
      res.status(413).end('file too large');
      req.destroy();
    }
  });
  req.pipe(out);
  out.on('finish', () => {
    if (aborted) return;
    res.json({ path: target, size: received });
    notifySession(s, `\r\n\x1b[32m[uploaded ${path.basename(target)} → ${target} (${received} bytes)]\x1b[0m\r\n`);
  });
  out.on('error', () => { if (!aborted) { aborted = true; res.status(500).end('write failed'); } });
});

app.get('/download', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const p = u.searchParams.get('path') || '';
  // Relative paths resolve against the session's current cwd; absolute paths
  // are honored as-is. The user already has a full shell, so reading any
  // file they have permission to read is not a new capability.
  const full = path.isAbsolute(p) ? p : path.join(sessionCwd(s), p);
  fs.stat(full, (err, st) => {
    if (err) return res.status(404).end('not found');
    if (!st.isFile()) return res.status(400).end('not a file');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(path.basename(full))}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(full).pipe(res);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`myterm running at http://${HOST === '0.0.0.0' ? '0.0.0.0' : HOST}:${PORT}`);
  console.log(`Token is in .myterm-token file. Do not share it.`);
});
