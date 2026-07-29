const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const pty = require('node-pty');
const path = require('path');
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

server.listen(PORT, HOST, () => {
  console.log(`myterm running at http://${HOST === '0.0.0.0' ? '0.0.0.0' : HOST}:${PORT}`);
  console.log(`Token is in .myterm-token file. Do not share it.`);
});
