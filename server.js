const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');
const { spawnSync } = require('child_process');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
// Fix #7: 未传 MYTERM_TOKEN 时自动读取 .myterm-token 文件，
// 避免裸启动后 token 回退为默认值导致认证失败 + 触发锁定
function loadToken() {
  if (process.env.MYTERM_TOKEN) return process.env.MYTERM_TOKEN;
  try {
    const t = fs.readFileSync(path.join(__dirname, '.myterm-token'), 'utf8').trim();
    if (t) return t;
  } catch (e) {}
  return 'myterm-dev-token';
}
const TOKEN = loadToken();
const MAX_SESSIONS = 20;
// Keep a deeper per-session replay buffer so switching tabs / reconnecting
// doesn't truncate long output (Claude Code transcripts, builds, logs…).
const SCROLLBACK_MAX = 2 * 1024 * 1024;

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
const ccTokens = new Map();       // per-session statusline ingest token -> session id
const shares = new Map();         // read-only share token -> { sessionId, createdAt, expiresAt }
const SHARE_TTL_MS = 24 * 60 * 60 * 1000;

// CPU utilisation, sampled on a timer so concurrent /system requests and
// clients all read the same window (os.cpus() times are cumulative). The
// per-core deltas power the little core grid in the 系统 tab.
let cpuSample = { pct: null, cores: [], at: 0 };
let cpuTimes = null; // per-core {idle,total} from the previous sample
function sampleCpu() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  const cores = [];
  for (const c of cpus) {
    let t = 0;
    for (const v of Object.values(c.times)) t += v;
    const coreIdle = c.times.idle;
    idle += coreIdle;
    total += t;
    cores.push({ idle: coreIdle, total: t });
  }
  if (cpuTimes) {
    let dIdle = 0, dTotal = 0;
    const corePct = cores.map((c, i) => {
      const prev = cpuTimes[i] || c;
      const di = c.idle - prev.idle, dt = c.total - prev.total;
      dIdle += di; dTotal += dt;
      return dt > 0 ? Math.round((1 - di / dt) * 1000) / 10 : 0;
    });
    if (dTotal > 0) {
      cpuSample = { pct: Math.round((1 - dIdle / dTotal) * 1000) / 10, cores: corePct, at: Date.now() };
    }
  }
  cpuTimes = cores;
}
sampleCpu();

// Network throughput (all interfaces except loopback) and disk I/O, derived
// from byte counters on the same 2s timer as the CPU sample.
let netSample = { rxRate: 0, txRate: 0, at: 0 };
let netPrev = null;
function sampleNet() {
  try {
    let rx = 0, tx = 0;
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const iface = line.slice(0, i).trim();
      if (!iface || iface === 'lo') continue;
      const f = line.slice(i + 1).trim().split(/\s+/);
      rx += Number(f[0]) || 0;   // rx bytes
      tx += Number(f[8]) || 0;   // tx bytes
    }
    const now = Date.now();
    if (netPrev && now > netPrev.at) {
      const dt = (now - netPrev.at) / 1000;
      netSample = {
        rxRate: Math.max(0, (rx - netPrev.rx) / dt),
        txRate: Math.max(0, (tx - netPrev.tx) / dt),
        at: now,
      };
    }
    netPrev = { rx, tx, at: now };
  } catch (_) {}
}

let diskSample = { readRate: 0, writeRate: 0, at: 0 };
let diskPrev = null;
function sampleDiskIo() {
  try {
    let sectorsRead = 0, sectorsWritten = 0;
    for (const line of fs.readFileSync('/proc/diskstats', 'utf8').split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      const name = f[2];
      // Whole disks only — partitions would double-count.
      if (!/^(sd[a-z]+|vd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name)) continue;
      sectorsRead += Number(f[5]) || 0;
      sectorsWritten += Number(f[9]) || 0;
    }
    const now = Date.now();
    if (diskPrev && now > diskPrev.at) {
      const dt = (now - diskPrev.at) / 1000;
      diskSample = {
        readRate: Math.max(0, (sectorsRead - diskPrev.sectorsRead) * 512 / dt),
        writeRate: Math.max(0, (sectorsWritten - diskPrev.sectorsWritten) * 512 / dt),
        at: now,
      };
    }
    diskPrev = { sectorsRead, sectorsWritten, at: now };
  } catch (_) {}
}

setInterval(() => { sampleCpu(); sampleNet(); sampleDiskIo(); }, 2000).unref();

// Top processes by CPU (deltas between samples) and resident memory. Scanned
// at most once every 3s so a few open drawers don't multiply the /proc walk.
let procTopCache = { at: 0, data: null, ticks: new Map() };
function procTop(n = 5) {
  const now = Date.now();
  if (procTopCache.data && now - procTopCache.at < 3000) return procTopCache.data;
  const dt = (now - procTopCache.at) / 1000;
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)); } catch (_) {}
  const ticks = new Map();
  const rows = [];
  const HZ = 100; // USER_HZ on Linux
  for (const p of pids) {
    try {
      const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
      const lp = stat.indexOf('('), rp = stat.lastIndexOf(')');
      if (lp < 0 || rp < 0) continue;
      const comm = stat.slice(lp + 1, rp);
      const rest = stat.slice(rp + 2).trim().split(' ');
      const t = (Number(rest[11]) || 0) + (Number(rest[12]) || 0); // utime+stime
      ticks.set(p, t);
      const prev = procTopCache.ticks.get(p);
      const cpu = prev != null && dt > 0 ? Math.max(0, (t - prev) / HZ / dt * 100) : 0;
      const rss = (Number(rest[21]) || 0) * 4096;
      let cmd = comm;
      try {
        const c = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
        if (c) cmd = c;
      } catch (_) {}
      rows.push({
        pid: Number(p), comm: comm.slice(0, 32), cmd: cmd.slice(0, 100),
        cpu: Math.round(cpu * 10) / 10, rss,
      });
    } catch (_) {}
  }
  const data = {
    byCpu: rows.slice().sort((a, b) => b.cpu - a.cpu).slice(0, n),
    byMem: rows.slice().sort((a, b) => b.rss - a.rss).slice(0, n),
  };
  procTopCache = { at: now, data, ticks };
  return data;
}

// Git status of a session's cwd: branch, ahead/behind, and how many paths
// are staged / modified / untracked. Cached briefly — `git status` is a
// subprocess and the drawer polls every 5s.
const ccGitCache = new Map();
function gitStatusFor(cwd) {
  if (!cwd) return null;
  const hit = ccGitCache.get(cwd);
  if (hit && Date.now() - hit.at < 5000) return hit.status;
  let status = null;
  try {
    const r = spawnSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-b', '--untracked-files=normal'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, maxBuffer: 4 * 1024 * 1024 });
    if (r.status === 0) {
      let branch = null, ahead = 0, behind = 0, staged = 0, unstaged = 0, untracked = 0;
      for (const line of (r.stdout || '').split('\n')) {
        if (!line) continue;
        if (line.startsWith('## ')) {
          const s = line.slice(3);
          branch = s.split('...')[0].split(' ')[0] || null;
          const am = /\bahead (\d+)/.exec(s); if (am) ahead = Number(am[1]);
          const bm = /\bbehind (\d+)/.exec(s); if (bm) behind = Number(bm[1]);
          continue;
        }
        const x = line[0], y = line[1];
        if (x === '?' && y === '?') { untracked++; continue; }
        if (x && x !== ' ') staged++;
        if (y && y !== ' ') unstaged++;
      }
      status = { branch, ahead, behind, staged, unstaged, untracked,
                 dirty: staged + unstaged + untracked };
    }
  } catch (_) {}
  if (ccGitCache.size > 100) ccGitCache.clear();
  ccGitCache.set(cwd, { at: Date.now(), status });
  return status;
}

// /proc/meminfo gives us swap and a more honest "available" figure than
// os.freemem() (which ignores reclaimable page cache).
function readMeminfo() {
  const info = {};
  try {
    for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const m = /^(\w+):\s+(\d+)/.exec(line);
      if (m) info[m[1]] = Number(m[2]) * 1024;
    }
  } catch (_) {}
  return info;
}

// Usage for every real block-device filesystem, not just '/': servers often
// have a separate data disk mounted elsewhere (e.g. /data) that a root-only
// statfs would hide. Virtual filesystems and duplicate mounts of the same
// device are skipped; '/' sorts first, then largest first.
function decodeMountPath(p) {
  return String(p).replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
}

function diskUsageList() {
  const out = [];
  const seenDev = new Set();
  const skipFs = /^(proc|sysfs|devtmpfs|devpts|tmpfs|overlay|squashfs|ramfs|cgroup2?|mqueue|pstore|securityfs|debugfs|tracefs|configfs|fusectl|autofs|binfmt_misc|bpf|rpc_pipefs|nsfs|hugetlbfs|efivarfs|fuse\..*)$/;
  try {
    const mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n');
    for (const line of mounts) {
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const dev = parts[0], fstype = parts[2];
      if (skipFs.test(fstype)) continue;
      if (!dev.startsWith('/dev/')) continue;
      if (seenDev.has(dev)) continue;
      const mount = decodeMountPath(parts[1]);
      let st;
      try { st = fs.statfsSync(mount); } catch (_) { continue; }
      const total = st.blocks * st.bsize;
      if (!total) continue;
      const free = st.bavail * st.bsize;
      seenDev.add(dev);
      out.push({ mount, device: dev, fstype, total, used: total - free, free });
    }
  } catch (_) {}
  out.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : 0) || b.total - a.total);
  return out;
}

function systemStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const mi = readMeminfo();
  const availMem = mi.MemAvailable != null ? mi.MemAvailable : freeMem;
  const swapTotal = mi.SwapTotal || 0;
  const swapFree = mi.SwapFree != null ? mi.SwapFree : 0;
  let disk = null;
  try {
    const st = fs.statfsSync('/');
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    disk = { total, used: total - free, free };
  } catch (_) {}
  const disks = diskUsageList();
  const la = os.loadavg().map(v => Math.round(v * 100) / 100);
  const mem = process.memoryUsage();
  let clients = 0;
  for (const s of sessions.values()) clients += s.clients.size;
  return {
    cpu: {
      pct: cpuSample.pct,
      cores: os.cpus().length,
      coresPct: cpuSample.cores || [],
      load: la[0], load5: la[1], load15: la[2],
    },
    mem: {
      total: totalMem, used: totalMem - availMem, free: freeMem, available: availMem,
      swapTotal, swapUsed: swapTotal - swapFree,
    },
    disk,
    disks,
    diskIo: { readRate: diskSample.readRate, writeRate: diskSample.writeRate },
    net: { rxRate: netSample.rxRate, txRate: netSample.txRate },
    top: procTop(),
    uptime: Math.round(os.uptime()),
    procUptime: Math.round(process.uptime()),
    hostname: os.hostname(),
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    proc: { pid: process.pid, rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
    sessions: { live: sessions.size, total: sessions.size + restoredSessions.size, clients },
  };
}

// ---- Session persistence ----
// Keep the tab list, each tab's cwd and the tail of its scrollback on disk so
// a restart (deploy, crash, systemd restart) brings the tabs back instead of
// losing them. Live pty processes can't be revived — a restored tab is
// re-spawned with its saved cwd the first time a client attaches to it.
const STATE_FILE = process.env.MYTERM_STATE_FILE || path.join(__dirname, '.myterm-state.json');
const SCROLLBACK_SAVE_MAX = 256 * 1024;
const restoredSessions = new Map(); // id -> { id, name, cwd, scrollback, createdAt }
let stateSaveTimer = null;
let stateSaving = false;

function loadState() {
  let data;
  try { data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return; }
  if (!data || !Array.isArray(data.sessions)) return;
  for (const s of data.sessions.slice(0, MAX_SESSIONS)) {
    if (!s || typeof s.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s.id)) continue;
    const createdAt = Number(s.createdAt) || Date.now();
    restoredSessions.set(s.id, {
      id: s.id,
      name: typeof s.name === 'string' ? s.name.slice(0, 200) : null,
      cwd: typeof s.cwd === 'string' && s.cwd.startsWith('/') ? s.cwd : null,
      scrollback: typeof s.scrollback === 'string' ? s.scrollback : '',
      createdAt,
      lastActiveAt: Number(s.lastActiveAt) || createdAt,
    });
  }
  if (restoredSessions.size) console.log(`[state] restored ${restoredSessions.size} tab(s) from disk`);
  if (Array.isArray(data.shares)) {
    const now = Date.now();
    for (const sh of data.shares) {
      if (!sh || typeof sh.token !== 'string' || !sh.sessionId) continue;
      if (!(Number(sh.expiresAt) > now)) continue;
      shares.set(sh.token, {
        sessionId: sh.sessionId,
        createdAt: Number(sh.createdAt) || now,
        expiresAt: Number(sh.expiresAt),
      });
    }
  }
}

function scheduleStateSave(delay = 10000) {
  if (stateSaveTimer) return;
  stateSaveTimer = setTimeout(() => { stateSaveTimer = null; saveState(); }, delay);
}

function saveState() {
  if (stateSaving) return;
  stateSaving = true;
  try {
    const out = [];
    for (const s of sessions.values()) {
      // A pty that already exited has no /proc entry; keep the last cwd we
      // saw instead of falling back to $HOME.
      let cwd = null;
      if (s.ptyProcess.pid) { try { cwd = sessionCwd(s); } catch (_) {} }
      if (!cwd) cwd = s.lastCwd || null;
      if (cwd) s.lastCwd = cwd;
      const text = s.scrollback.chunks.join('');
      out.push({
        id: s.id,
        name: s.name || null,
        cwd,
        scrollback: text.length > SCROLLBACK_SAVE_MAX ? text.slice(-SCROLLBACK_SAVE_MAX) : text,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt || s.createdAt,
      });
    }
    for (const s of restoredSessions.values()) out.push(s);
    const tmp = STATE_FILE + '.tmp';
    const sharesOut = Array.from(shares, ([token, sh]) => ({ token, ...sh }));
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), sessions: out, shares: sharesOut }), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (_) {
    // Persistence is best-effort — never break the terminal over it.
  } finally {
    stateSaving = false;
  }
}

loadState();

// Environment inherited from a Claude Code launcher (e.g. the service was
// started from inside `claude`) marks every shell it spawns as a child
// session, which turns transcript saving off. Strip those before spawning
// so Claude Code started inside a myterm tab behaves like a normal session.
const CLAUDE_LAUNCHER_ENV = [
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_PID', 'AI_AGENT', 'CLAUDE_EFFORT',
];

function buildPtyEnv(id, ccToken) {
  const env = { ...process.env };
  for (const k of CLAUDE_LAUNCHER_ENV) delete env[k];
  env.TERM = 'xterm-256color';
  // Claude Code's fullscreen (alternate-screen) renderer owns its own
  // virtual scrollback and enables mouse reporting — a poor fit for a web
  // terminal. Force the classic main-screen renderer by default so output
  // lands in the terminal scrollback and touch/wheel scrolling works.
  // Set MYTERM_CLAUDE_CLASSIC=0 to keep fullscreen.
  if (process.env.MYTERM_CLAUDE_CLASSIC !== '0') {
    env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = '1';
  }
  // Used by ~/.claude/statusline.mjs to POST context usage back to myterm.
  env.MYTERM_SESSION_ID = id;
  env.MYTERM_CC_INGEST_URL = `http://127.0.0.1:${PORT}/cc/ingest`;
  env.MYTERM_CC_INGEST_TOKEN = ccToken;
  return env;
}

function createSession(id, opts = {}) {
  const scrollback = { chunks: [], totalLen: 0 };
  const clients = new Set();
  const ccToken = crypto.randomBytes(16).toString('hex');
  let cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : (process.env.HOME || '/tmp');
  const ptyProcess = pty.spawn(process.env.SHELL || '/bin/bash', ['--login'], {
    name: 'xterm-256color', cols: 200, rows: 50,
    cwd,
    env: buildPtyEnv(id, ccToken),
  });
  ccTokens.set(ccToken, id);

  const session = {
    id, name: opts.name || null, ptyProcess, scrollback, clients,
    createdAt: opts.createdAt || Date.now(), lastActiveAt: Date.now(),
    lastCwd: cwd,
    ccToken, ccStatus: null, ccStatusAt: 0, lastDataAt: 0,
  };
  // Replay the saved tail so a restored tab shows its recent output instantly.
  if (opts.scrollback) {
    scrollback.chunks.push(opts.scrollback);
    scrollback.totalLen = opts.scrollback.length;
  }

  ptyProcess.on('data', (data) => {
    scrollback.chunks.push(data);
    scrollback.totalLen += data.length;
    while (scrollback.totalLen > SCROLLBACK_MAX && scrollback.chunks.length > 1) {
      scrollback.totalLen -= scrollback.chunks.shift().length;
    }
    session.lastDataAt = Date.now();
    session.lastActiveAt = session.lastDataAt;
    for (const ws of clients) { try { ws.send(data); } catch (e) {} }
    scheduleStateSave();
  });

  ptyProcess.on('exit', (code) => {
    console.log(`[${id}] Shell exited (${code})`);
  });

  return session;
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
        if (oldest.ccToken) ccTokens.delete(oldest.ccToken);
        oldest.ptyProcess.kill('SIGHUP');
      }
    }
    // A tab saved by loadState() comes back with its cwd and scrollback tail.
    const restored = restoredSessions.get(id);
    restoredSessions.delete(id);
    const s = createSession(id, restored ? {
      cwd: restored.cwd, name: restored.name, scrollback: restored.scrollback,
      createdAt: restored.createdAt,
    } : {});
    sessions.set(id, s);
    scheduleStateSave(1000);
    console.log(`[${id}] Created session (${sessions.size} active)`);
  }
  return sessions.get(id);
}

function deleteSession(id) {
  restoredSessions.delete(id);
  const s = sessions.get(id);
  if (!s) {
    broadcastSessions();
    scheduleStateSave(0);
    return;
  }
  s.ptyProcess.kill('SIGHUP');
  sessions.delete(id);
  if (s.ccToken) ccTokens.delete(s.ccToken);
  broadcastSessions();
  scheduleStateSave(0);
  console.log(`[${id}] Deleted`);
}

function broadcastSessions() {
  const list = [];
  for (const s of sessions.values()) {
    let cwd = s.lastCwd || null;
    if (s.ptyProcess.pid) { try { cwd = sessionCwd(s); } catch (_) {} }
    const p = projectInfoFor(cwd);
    list.push({
      id: s.id, name: s.name, active: s.clients.size,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt || s.createdAt,
      cwd, project: p.project, projectLabel: p.label,
    });
  }
  // Tabs restored from disk but not attached yet still show up in the strip.
  for (const s of restoredSessions.values()) {
    const p = projectInfoFor(s.cwd);
    list.push({
      id: s.id, name: s.name, active: 0,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt || s.createdAt,
      cwd: s.cwd, project: p.project, projectLabel: p.label,
    });
  }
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
        // Read-only viewers (share links) can observe but never drive the pty.
        if (ws._readonly) {
          if (msg.type === 'data' || msg.type === 'resize' ||
              msg.type === 'delete' || msg.type === 'rename') return;
        }
        if (msg.type === 'data') {
          session.ptyProcess.write(msg.data);
        } else if (msg.type === 'resize') {
          session.ptyProcess.resize(msg.cols, msg.rows);
        } else if (msg.type === 'rename') {
          const target = msg.sessionId ? sessions.get(msg.sessionId) : session;
          if (target) {
            target.name = msg.name;
            broadcastSessions();
            scheduleStateSave();
          } else if (msg.sessionId && restoredSessions.has(msg.sessionId)) {
            const r = restoredSessions.get(msg.sessionId);
            r.name = msg.name;
            broadcastSessions();
            scheduleStateSave();
          }
        } else if (msg.type === 'delete') {
          // Allow deleting any existing session (auth already gated by token).
          // The original "only own session" check made deletion impossible:
          // frontend blocks deleting the current session while backend only
          // allowed deleting the current session — so nothing could be deleted.
          if (msg.sessionId && sessions.has(msg.sessionId)) {
            deleteSession(msg.sessionId);
          } else if (msg.sessionId && restoredSessions.has(msg.sessionId)) {
            // A tab restored from disk that was never attached can still be
            // closed; drop it from the persisted list too.
            restoredSessions.delete(msg.sessionId);
            broadcastSessions();
            scheduleStateSave(0);
            console.log(`[${msg.sessionId}] Deleted (restored)`);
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

      if (msg.token !== TOKEN && !msg.share) {
        recordAuthFailure(pending.ip);
        ws.close(1008, 'Authentication failed');
        pendingClients.delete(ws);
        return;
      }

      let readonly = false;
      let sessionId;
      if (msg.share) {
        const sh = shares.get(String(msg.share));
        if (!sh || sh.expiresAt < Date.now()) {
          ws.close(1008, 'Share link expired');
          pendingClients.delete(ws);
          return;
        }
        // A share token is scoped to one session and grants read-only access.
        readonly = true;
        sessionId = sh.sessionId;
      } else {
        sessionId = msg.session || crypto.randomBytes(4).toString('hex');
      }

      // Auth success
      pendingClients.delete(ws);

      const session = getSession(sessionId);
      ws._readonly = readonly;

      // Track ownership (Fix #4)
      ws._ownedSession = sessionId;

      session.clients.add(ws);
      wsToSession.set(ws, session);

      // Send 'session' BEFORE 'history': the client only initializes the
      // terminal once it receives the 'session' message, and drops any earlier
      // messages. Sending history first meant it arrived before the terminal
      // existed and was discarded — so switching back to a session showed no
      // scrollback.
      ws.send(JSON.stringify({ type: 'session', id: sessionId, readonly }));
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

let shutdownStarted = false;
function shutdown() {
  // Snapshot tab state before the ptys go away so a restart restores them.
  shutdownStarted = true;
  saveState();
  for (const s of sessions.values()) s.ptyProcess.kill('SIGHUP');
  server.close();
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGHUP', shutdown);
// Last-ditch snapshot for exits that bypass shutdown() (uncaught errors,
// process.exit from elsewhere). Skipped once shutdown() has already taken its
// snapshot — by then the ptys are dead and sessionCwd() would fall back to
// $HOME, clobbering the good cwd.
process.on('exit', () => { if (!shutdownStarted) { try { saveState(); } catch (_) {} } });

// ==================== File transfer (upload / download) ====================
// Same token auth as the WebSocket, scoped to a session. The request body of
// POST /upload is the raw file bytes (streamed straight to disk — no multipart
// parser / extra dependency). Files land in the session's *current* working
// directory (we read /proc/<pid>/cwd so it follows `cd`), and a notice is
// echoed into the terminal so the user can immediately use the file.
const MAX_UPLOAD_BYTES = (parseInt(process.env.MAX_UPLOAD_MB, 10) || 512) * 1024 * 1024;

// Pasted / dropped images (screenshots, phone gallery) are staged in one
// dedicated folder instead of polluting whatever directory the shell happens
// to sit in. The file manager still uploads into the browsed folder because
// it passes an explicit ?dir=. Override with MYTERM_UPLOAD_DIR; files older
// than MYTERM_UPLOAD_TTL_HOURS (default 7 days) are pruned periodically.
const STAGING_DIR = process.env.MYTERM_UPLOAD_DIR || path.join(os.homedir(), '.myterm', 'uploads');
const STAGING_TTL_MS = (parseFloat(process.env.MYTERM_UPLOAD_TTL_HOURS) || 168) * 60 * 60 * 1000;

function ensureStagingDir() {
  try { fs.mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 }); } catch (_) {}
  return STAGING_DIR;
}
function cleanStaging() {
  let names = [];
  try { names = fs.readdirSync(STAGING_DIR); } catch (_) { return; }
  const now = Date.now();
  for (const n of names) {
    const full = path.join(STAGING_DIR, n);
    let st; try { st = fs.statSync(full); } catch (_) { continue; }
    if (st.isFile() && now - st.mtimeMs > STAGING_TTL_MS) {
      try { fs.unlinkSync(full); } catch (_) {}
    }
  }
}
ensureStagingDir();
cleanStaging();
setInterval(cleanStaging, 6 * 60 * 60 * 1000).unref();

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

// Resolve a (possibly relative) path against the session's cwd. Absolute
// paths are honored as-is — the user already has a full shell, so accessing
// any path they have permission to is not a new capability.
function resolvePath(s, p) {
  return path.isAbsolute(p) ? p : path.join(sessionCwd(s), p);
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
  // Optional target dir (file manager uploads into the browsed folder); pasted
  // images default to the shared staging area rather than the session's cwd.
  const dirRaw = u.searchParams.get('dir');
  const dir = dirRaw ? resolvePath(s, dirRaw) : ensureStagingDir();
  const ext = path.extname(safeFileName(u.searchParams.get('name')));
  const stem = path.basename(safeFileName(u.searchParams.get('name')), ext);
  let target = path.join(dir, stem + ext), n = 1;
  while (fs.existsSync(target)) { target = path.join(dir, `${stem}-${n}${ext}`); n++; }

  const out = fs.createWriteStream(target, { mode: 0o600 });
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

// ---- Staging area (pasted / dropped images) ----
// Token-only (no session scope): the folder is shared by every tab.
app.get('/staging', (req, res) => {
  const u = new URL(req.url, 'http://x');
  const token = req.headers['x-myterm-token'] || u.searchParams.get('token');
  if (!safeEqualStr(token || '', TOKEN)) return res.status(401).end('unauthorized');
  const dir = ensureStagingDir();
  const files = [];
  try {
    for (const n of fs.readdirSync(dir)) {
      const full = path.join(dir, n);
      let st; try { st = fs.statSync(full); } catch (_) { continue; }
      if (st.isFile()) files.push({ name: n, size: st.size, mtime: st.mtimeMs });
    }
  } catch (_) {}
  files.sort((a, b) => b.mtime - a.mtime);
  res.json({ dir, files, ttlHours: Math.round(STAGING_TTL_MS / 3600000) });
});

app.get('/download', (req, res) => {  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  // Relative paths resolve against the session's current cwd; absolute paths
  // are honored as-is. The user already has a full shell, so reading any
  // file they have permission to read is not a new capability.
  const full = resolvePath(s, u.searchParams.get('path') || '');
  fs.stat(full, (err, st) => {
    if (err) return res.status(404).end('not found');
    if (st.isDirectory()) {
      // Stream the whole folder as a zip. Store-only (no compression): the
      // extra CPU/time of deflate rarely pays off for a remote download, and
      // store lets us stream files one at a time with constant memory. The
      // CRC and sizes are written after each file via a data descriptor, so
      // we never need to buffer or seek — a plain pipe straight to the
      // response works for folders of any size.
      const base = encodeURIComponent(path.basename(full) || 'download');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.zip"`);
      res.setHeader('Content-Type', 'application/zip');
      const zip = createZipStream(full);
      zip.on('error', () => { try { res.destroy(); } catch (_) {} });
      zip.pipe(res);
      notifySession(s, `\r\n\x1b[36m[downloading folder ${path.basename(full)} as zip]\x1b[0m\r\n`);
      return;
    }
    if (!st.isFile()) return res.status(400).end('not a file');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(path.basename(full))}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(full).pipe(res);
  });
});

// ==================== Folder → zip stream ====================
// A minimal, dependency-free ZIP writer (store mode = no compression). It
// walks the tree once, emitting local file headers + raw file bytes + a data
// descriptor per file, then the central directory and EOCD at the end. CRC32
// comes from Node's built-in zlib.crc32; sizes are filled in via the data-
// descriptor bit (local header carries zeros) so the stream is fully
// sequential — no seeking, no buffering, constant memory regardless of
// folder size. Symlinks are skipped (avoids cycles and broken targets).

function dosDateTime(ms) {
  const d = new Date(ms && ms > 0 ? ms : Date.now());
  const year = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xffff;
  const dosDate = (((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  return { dosTime, dosDate };
}

function zipLocalHeader(nameLen, flag, t, d, crc, csize, usize) {
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0); // local file header signature
  b.writeUInt16LE(20, 4);          // version needed to extract (2.0)
  b.writeUInt16LE(flag, 6);        // bit3: data descriptor, bit11: UTF-8 name
  b.writeUInt16LE(0, 8);           // method 0 = store
  b.writeUInt16LE(t, 10);          // mod time (DOS)
  b.writeUInt16LE(d, 12);          // mod date (DOS)
  b.writeUInt32LE(crc >>> 0, 14);
  b.writeUInt32LE(csize, 18);
  b.writeUInt32LE(usize, 22);
  b.writeUInt16LE(nameLen, 26);
  b.writeUInt16LE(0, 28);          // extra field length
  return b;
}

function zipCentralEntry(nameBuf, flag, t, d, crc, csize, usize, offset, extAttr) {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);  // central file header signature
  b.writeUInt16LE((3 << 8) | 20, 4); // version made by: unix host, 2.0
  b.writeUInt16LE(20, 6);          // version needed to extract
  b.writeUInt16LE(flag, 8);
  b.writeUInt16LE(0, 10);         // method 0 = store
  b.writeUInt16LE(t, 12);
  b.writeUInt16LE(d, 14);
  b.writeUInt32LE(crc >>> 0, 16);
  b.writeUInt32LE(csize, 20);
  b.writeUInt32LE(usize, 24);
  b.writeUInt16LE(nameBuf.length, 28);
  b.writeUInt16LE(0, 30);         // extra
  b.writeUInt16LE(0, 32);         // comment
  b.writeUInt16LE(0, 34);         // disk number start
  b.writeUInt16LE(0, 36);         // internal attrs
  b.writeUInt32LE(extAttr >>> 0, 38);
  b.writeUInt32LE(offset, 42);    // offset of local header
  return Buffer.concat([b, nameBuf]);
}

function createZipStream(rootAbs) {
  const gen = async function* () {
    const files = [];
    (function walk(dir, rel) {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (_) { return; }
      ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of ents) {
        const childRel = rel ? rel + '/' + e.name : e.name;
        const childAbs = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;          // skip: avoids cycles
        if (e.isDirectory()) {
          files.push({ type: 'dir', abs: childAbs, rel: childRel });
          walk(childAbs, childRel);
        } else if (e.isFile()) {
          files.push({ type: 'file', abs: childAbs, rel: childRel });
        }
      }
    })(rootAbs, '');

    const central = [];
    let offset = 0;
    const FLAG = 0x0808; // bit3 (data descriptor) | bit11 (UTF-8 filename)

    for (const f of files) {
      const nameBuf = Buffer.from(f.rel + (f.type === 'dir' ? '/' : ''), 'utf8');
      let st;
      try { st = fs.statSync(f.abs); } catch (_) { continue; }
      const { dosTime, dosDate } = dosDateTime(st.mtimeMs);
      const localOffset = offset;

      if (f.type === 'dir') {
        const lh = zipLocalHeader(nameBuf.length, FLAG, dosTime, dosDate, 0, 0, 0);
        const buf = Buffer.concat([lh, nameBuf]);
        offset += buf.length;
        yield buf;
        const extAttr = (0o040755 << 16) | 0x10; // unix dir mode | dos dir flag
        central.push(zipCentralEntry(nameBuf, FLAG, dosTime, dosDate, 0, 0, 0, localOffset, extAttr));
      } else {
        const lh = zipLocalHeader(nameBuf.length, FLAG, dosTime, dosDate, 0, 0, 0);
        const hb = Buffer.concat([lh, nameBuf]);
        offset += hb.length;
        yield hb;

        let crc = 0, size = 0;
        try {
          for await (const chunk of fs.createReadStream(f.abs)) {
            crc = zlib.crc32(chunk, crc);
            size += chunk.length;
            offset += chunk.length;
            yield chunk;
          }
        } catch (_) {
          // File vanished or unreadable mid-read: emit a data descriptor
          // with whatever we have so far so the zip stays structurally
          // valid; the entry's true content is simply truncated.
        }
        const dd = Buffer.alloc(16);
        dd.writeUInt32LE(0x08074b50, 0);          // data descriptor signature
        dd.writeUInt32LE(crc >>> 0, 4);
        dd.writeUInt32LE(size, 8);                 // compressed size
        dd.writeUInt32LE(size, 12);                // uncompressed size
        offset += dd.length;
        yield dd;
        const extAttr = 0o100644 << 16;            // unix regular file, 0644
        central.push(zipCentralEntry(nameBuf, FLAG, dosTime, dosDate, crc >>> 0, size, size, localOffset, extAttr));
      }
    }

    const cdStart = offset;
    let cdSize = 0;
    for (const ce of central) { cdSize += ce.length; yield ce; }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);        // comment length
    yield eocd;
  };
  return Readable.from(gen());
}

// ==================== File manager API ====================
// Directory listing + mkdir / rename / delete. Same token+session auth as
// upload/download (fileAuth). No sandbox/chroot: same principle as /download
// — the user already has a full shell, so the file manager only adds
// convenience, not new capability. Paths resolve via resolvePath().

app.get('/fs/list', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const full = resolvePath(s, u.searchParams.get('path') || '');
  let dirents;
  try { dirents = fs.readdirSync(full, { withFileTypes: true }); }
  catch (e) { return res.status(400).end('not a directory'); }
  const entries = dirents.map(d => {
    let st;
    try { st = fs.statSync(path.join(full, d.name)); }
    catch (_) { st = { size: 0, mtimeMs: 0 }; }
    return {
      name: d.name,
      dir: d.isDirectory(),
      link: d.isSymbolicLink(),
      size: st.size || 0,
      mtime: st.mtimeMs || 0,
    };
  }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  res.json({ path: full, entries });
});

app.delete('/fs', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const full = resolvePath(s, u.searchParams.get('path') || '');
  try { fs.rmSync(full, { recursive: true, force: false }); }
  catch (e) { return res.status(500).end('delete failed'); }
  res.json({ ok: true });
});

app.post('/fs/mkdir', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const full = resolvePath(s, u.searchParams.get('path') || '');
  try { fs.mkdirSync(full, { recursive: true }); }
  catch (e) { return res.status(500).end('mkdir failed'); }
  res.json({ ok: true, path: full });
});

app.post('/fs/rename', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const from = resolvePath(s, u.searchParams.get('from') || '');
  const to = resolvePath(s, u.searchParams.get('to') || '');
  try { fs.renameSync(from, to); }
  catch (e) { return res.status(500).end('rename failed'); }
  res.json({ ok: true });
});

// ==================== Claude Code status / history ====================
// The statusline hook POSTs the JSON Claude Code feeds it (model, context
// window, cost, transcript_path) to /cc/ingest with a per-session token
// injected into the pty environment. When that isn't available we fall back
// to discovering the claude process under the pty and parsing the newest
// transcript in ~/.claude/projects/<slug>/.
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const CLAUDE_SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
const CC_INGEST_MAX = 64 * 1024;

function safeStr(v) { return typeof v === 'string' ? v.slice(0, 4096) : null; }
function safeNum(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

function sanitizeRateWindow(w) {
  if (!w || typeof w !== 'object') return null;
  const used = safeNum(w.used_percentage);
  if (used == null) return null;
  return { usedPercentage: used, resetsAt: safeNum(w.resets_at) };
}

function sanitizePromptCache(pc) {
  if (!pc || typeof pc !== 'object') return null;
  const cause = pc.last_miss_cause && typeof pc.last_miss_cause === 'object' ? pc.last_miss_cause : null;
  return {
    warm: !!pc.warm,
    cachingObserved: !!pc.caching_observed,
    ttl: safeStr(pc.ttl),
    expiresAt: safeNum(pc.expires_at),
    requests: safeNum(pc.requests),
    misses: safeNum(pc.misses),
    expectedRebuilds: safeNum(pc.expected_rebuilds),
    hitRatio: safeNum(pc.hit_ratio),
    cacheWriteTokens: safeNum(pc.cache_write_tokens),
    missRecacheTokens: safeNum(pc.miss_recache_tokens),
    lastMissCause: cause ? {
      causes: Array.isArray(cause.causes) ? cause.causes.filter(x => typeof x === 'string').slice(0, 8) : [],
      toolsAdded: safeNum(cause.tools_added),
      toolsRemoved: safeNum(cause.tools_removed),
      systemCharDelta: safeNum(cause.system_char_delta),
    } : null,
    missCauses: pc.miss_causes && typeof pc.miss_causes === 'object'
      ? Object.fromEntries(Object.entries(pc.miss_causes).filter(([, v]) => Number.isFinite(v)).slice(0, 12))
      : null,
    recacheTokensIfCold: safeNum(pc.recache_tokens_if_cold),
  };
}

function sanitizeCcStatus(d) {
  const cw = d && d.context_window && typeof d.context_window === 'object' ? d.context_window : {};
  const cu = cw.current_usage && typeof cw.current_usage === 'object' ? cw.current_usage : {};
  const cur = (safeNum(cu.input_tokens) || 0) + (safeNum(cu.cache_read_input_tokens) || 0) +
              (safeNum(cu.cache_creation_input_tokens) || 0);
  // current_usage describes the latest request (the actual context window
  // occupancy); total_input_tokens may be cumulative across the session.
  const hasCurrent = cu.input_tokens != null || cu.cache_read_input_tokens != null ||
                     cu.cache_creation_input_tokens != null;
  const used = hasCurrent ? cur : safeNum(cw.total_input_tokens);
  const model = d && d.model && typeof d.model === 'object'
    ? { id: safeStr(d.model.id), name: safeStr(d.model.display_name) } : null;
  const cost = d && d.cost && typeof d.cost === 'object'
    ? {
        usd: safeNum(d.cost.total_cost_usd),
        durationMs: safeNum(d.cost.total_duration_ms),
        apiDurationMs: safeNum(d.cost.total_api_duration_ms),
        linesAdded: safeNum(d.cost.total_lines_added),
        linesRemoved: safeNum(d.cost.total_lines_removed),
      } : null;
  return {
    receivedAt: Date.now(),
    sessionId: safeStr(d && d.session_id),
    transcriptPath: safeStr(d && d.transcript_path),
    cwd: safeStr(d && d.cwd) || (d && d.workspace && safeStr(d.workspace.current_dir)) || null,
    model,
    version: safeStr(d && d.version),
    context: {
      used,
      outputTokens: safeNum(cw.total_output_tokens) ?? safeNum(cu.output_tokens),
      limit: safeNum(cw.context_window_size),
      percent: safeNum(cw.used_percentage),
      remainingPercent: safeNum(cw.remaining_percentage),
      // Per-channel token counts from the latest request (the "Token 构成"
      // breakdown). Null when the hook predates current_usage.
      inputTokens: safeNum(cu.input_tokens),
      cacheReadTokens: safeNum(cu.cache_read_input_tokens),
      cacheWriteTokens: safeNum(cu.cache_creation_input_tokens),
      totalInputTokens: safeNum(cw.total_input_tokens),
      totalOutputTokens: safeNum(cw.total_output_tokens),
    },
    cost,
    sessionName: safeStr(d && d.session_name),
    outputStyle: d && d.output_style && typeof d.output_style === 'object' ? safeStr(d.output_style.name) : null,
    effort: d && d.effort && typeof d.effort === 'object' ? safeStr(d.effort.level) : null,
    thinking: d && d.thinking && typeof d.thinking === 'object' ? !!d.thinking.enabled : null,
    rateLimits: d && d.rate_limits && typeof d.rate_limits === 'object' ? {
      fiveHour: sanitizeRateWindow(d.rate_limits.five_hour),
      sevenDay: sanitizeRateWindow(d.rate_limits.seven_day),
      spendLimit: sanitizeRateWindow(d.rate_limits.spend_limit),
    } : null,
    promptCache: sanitizePromptCache(d && d.prompt_cache),
    workspace: d && d.workspace && typeof d.workspace === 'object' ? {
      currentDir: safeStr(d.workspace.current_dir),
      projectDir: safeStr(d.workspace.project_dir),
      addedDirs: Array.isArray(d.workspace.added_dirs)
        ? d.workspace.added_dirs.filter(x => typeof x === 'string').slice(0, 16) : [],
      gitWorktree: safeStr(d.workspace.git_worktree),
      repo: d.workspace.repo && typeof d.workspace.repo === 'object' ? {
        host: safeStr(d.workspace.repo.host),
        owner: safeStr(d.workspace.repo.owner),
        name: safeStr(d.workspace.repo.name),
      } : null,
    } : null,
    pr: d && d.pr && typeof d.pr === 'object' ? {
      number: safeNum(d.pr.number),
      url: safeStr(d.pr.url),
      reviewState: safeStr(d.pr.review_state),
      kind: safeStr(d.pr.kind),
    } : null,
  };
}

// ---- /proc helpers: locate the claude process under a session's pty ----
function procChildren(pid) {
  const out = [];
  try {
    for (const t of fs.readdirSync(`/proc/${pid}/task`)) {
      const s = fs.readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').trim();
      if (s) for (const x of s.split(/\s+/)) out.push(Number(x));
    }
  } catch (_) {}
  return out;
}

function procInfo(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const lp = stat.indexOf('('), rp = stat.lastIndexOf(')');
    const comm = stat.slice(lp + 1, rp);
    let cwd = null;
    try { cwd = fs.realpathSync(`/proc/${pid}/cwd`); } catch (_) {}
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim(); } catch (_) {}
    return { pid, comm, cwd, cmd };
  } catch (_) { return null; }
}

function findClaudeProc(rootPid) {
  let frontier = procChildren(rootPid);
  const seen = new Set();
  for (let depth = 0; depth < 6 && frontier.length; depth++) {
    const next = [];
    for (const pid of frontier) {
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      const info = procInfo(pid);
      if (info && (/claude/i.test(info.comm) || /claude(\.exe)?(\s|$)/.test(info.cmd))) return info;
      next.push(...procChildren(pid));
    }
    frontier = next;
  }
  return null;
}

function cachedClaudeProc(s) {
  const now = Date.now();
  if (s._ccProc && now - s._ccProc.at < 3000) return s._ccProc.info;
  const info = findClaudeProc(s.ptyProcess.pid);
  s._ccProc = { at: now, info };
  return info;
}

// ---- transcript helpers (JSONL written under ~/.claude/projects) ----
function readFileWindow(file, bytes, fromEnd) {
  const st = fs.statSync(file);
  const size = Math.min(bytes, st.size);
  const buf = Buffer.alloc(size);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, size, fromEnd ? Math.max(0, st.size - size) : 0); }
  finally { fs.closeSync(fd); }
  let text = buf.toString('utf8');
  if (fromEnd && st.size > size) {
    const nl = text.indexOf('\n');
    if (nl >= 0) text = text.slice(nl + 1);
  }
  return text;
}

const ccUsageCache = new Map();

function transcriptLastUsage(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (ccUsageCache.has(key)) return ccUsageCache.get(key);
  let result = null;
  try {
    const lines = readFileWindow(file, 512 * 1024, true).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch (_) { continue; }
      const u = o.message && o.message.usage;
      if (u && (u.input_tokens != null || u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null)) {
        result = {
          used: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
          outputTokens: u.output_tokens || 0,
          model: (o.message && o.message.model) || null,
          role: o.type || null,
          stop: (o.message && o.message.stop_reason) || null,
          timestamp: o.timestamp || null,
        };
        break;
      }
    }
  } catch (_) {}
  if (ccUsageCache.size > 300) ccUsageCache.clear();
  ccUsageCache.set(key, result);
  return result;
}

const ccFirstUsageCache = new Map();

// First assistant request's usage ≈ fixed context overhead (system prompt +
// built-in tools + skills + memory). The /context-style breakdown splits the
// current occupancy into this fixed part and the conversation messages.
function transcriptFirstUsage(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.size}`;
  if (ccFirstUsageCache.has(key)) return ccFirstUsageCache.get(key);
  let result = null;
  try {
    const lines = readFileWindow(file, 512 * 1024, false).split('\n');
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let o; try { o = JSON.parse(t); } catch (_) { continue; }
      const u = o.message && o.message.usage;
      if (o.type === 'assistant' && u &&
          (u.input_tokens != null || u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null)) {
        result = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) +
                 (u.cache_creation_input_tokens || 0);
        break;
      }
    }
  } catch (_) {}
  if (ccFirstUsageCache.size > 100) ccFirstUsageCache.clear();
  ccFirstUsageCache.set(key, result);
  return result;
}

function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); }
function parseTokenCount(s) {
  const m = /^([\d.]+)\s*([kKmM]?)$/.exec(String(s || '').trim());
  if (!m) return 0;
  let v = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'k') v *= 1e3;
  else if (unit === 'm') v *= 1e6;
  return Math.round(v);
}

// The Skills tree in /context output:
//
//      Skills · /skills
//      User
//      ├ diagram-design: ~260 tokens
//      └ frontend-design: ~80 tokens
//      Built-in
//      ├ dataviz: ~480 tokens
//
// Returns [{ source, name, tokens }] in display order.
function parseContextSkills(content) {
  const lines = content.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*Skills\b/.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return [];
  const skills = [];
  let source = 'User';
  for (let i = start + 1; i < lines.length && skills.length < 200; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (/^[├└]/.test(t)) {
      const m = /^[├└]─?\s*(.+?):\s*~?([\d.]+[kKmM]?)\s*tokens/.exec(t);
      if (m) skills.push({ source, name: m[1].trim().slice(0, 80), tokens: parseTokenCount(m[2]) });
      continue;
    }
    if (/^(Project|User|Built-in|Managed|Plugin|MCP)$/.test(t)) { source = t; continue; }
    if (/^Skills\b/.test(t)) continue;
    if (skills.length) break;
  }
  return skills;
}

// One disk read per transcript version, shared by the tool-usage / todo /
// context parsers — all three run on every status poll, and re-reading a
// multi-megabyte transcript three times per poll is wasteful.
const ccTranscriptCache = new Map();
function transcriptLines(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (ccTranscriptCache.has(key)) return ccTranscriptCache.get(key);
  let lines = null;
  const MAX = 8 * 1024 * 1024;
  try {
    const text = st.size > MAX ? readFileWindow(file, MAX, true) : fs.readFileSync(file, 'utf8');
    lines = text.split('\n');
  } catch (_) {}
  const entry = { lines, size: st.size, truncated: st.size > MAX };
  if (ccTranscriptCache.size > 100) ccTranscriptCache.clear();
  ccTranscriptCache.set(key, entry);
  return entry;
}

// Claude Code echoes the /context command output into the transcript as a
// system/local-command-stdout entry. Parsing the latest one gives the exact
// category split (system prompt / tools / skills / messages / free /
// autocompact buffer) that the statusline JSON does not expose.
const ccCtxBreakdownCache = new Map();
function transcriptContextBreakdown(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (ccCtxBreakdownCache.has(key)) return ccCtxBreakdownCache.get(key);
  let result = null;
  try {
    const entry = transcriptLines(file);
    const lines = (entry && entry.lines) || [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (!t || t.indexOf('Context Usage') < 0) continue;
      let o; try { o = JSON.parse(t); } catch (_) { continue; }
      const content = stripAnsi(o.content || '');
      if (content.indexOf('Estimated usage by category') < 0) continue;
      let total = null, limit = null, percent = null;
      const head = /([\d.]+[kKmM]?)\s*\/\s*([\d.]+[kKmM]?)\s+tokens\s+\(([\d.]+)%\)/.exec(content);
      if (head) {
        total = parseTokenCount(head[1]);
        limit = parseTokenCount(head[2]);
        percent = Number(head[3]);
      }
      const categories = [];
      const re = /([A-Za-z][A-Za-z ]*?):\s*([\d.]+[kKmM]?)\s*(?:tokens)?\s*\(([\d.]+)%\)/g;
      let m;
      while ((m = re.exec(content))) {
        const name = m[1].trim();
        if (!/^(System prompt|System tools|Skills|Messages|Free space|Autocompact buffer|Compact buffer)$/.test(name)) continue;
        if (categories.some(c => c.name === name)) continue;
        categories.push({ name, tokens: parseTokenCount(m[2]), percent: Number(m[3]) });
      }
      if (categories.length) {
        result = {
          total, limit, percent, categories,
          skills: parseContextSkills(content),
          at: o.timestamp || null,
        };
        break;
      }
    }
  } catch (_) {}
  if (ccCtxBreakdownCache.size > 100) ccCtxBreakdownCache.clear();
  ccCtxBreakdownCache.set(key, result);
  return result;
}

// Count tool_use blocks in the transcript, by tool name. Scans at most the
// last 8 MB so a very long session doesn't stall the status poll.
const ccToolUsageCache = new Map();
function transcriptToolUsage(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (ccToolUsageCache.has(key)) return ccToolUsageCache.get(key);
  let result = null;
  const MAX = 8 * 1024 * 1024;
  try {
    const entry = transcriptLines(file);
    const counts = new Map();
    let total = 0;
    for (const line of (entry && entry.lines) || []) {
      if (!line || line.indexOf('"tool_use"') < 0) continue;
      let o; try { o = JSON.parse(line); } catch (_) { continue; }
      const msg = o && o.message;
      if (!msg || !Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (b && b.type === 'tool_use' && typeof b.name === 'string') {
          counts.set(b.name, (counts.get(b.name) || 0) + 1);
          total++;
        }
      }
    }
    const tools = [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name: name.slice(0, 40), count }))
      .slice(0, 24);
    result = { total, tools, truncated: st.size > MAX };
  } catch (_) {}
  if (ccToolUsageCache.size > 100) ccToolUsageCache.clear();
  ccToolUsageCache.set(key, result);
  return result;
}

// Latest todo/task list in the transcript. Supports both the classic
// TodoWrite tool (the last call is the full list) and this harness's
// TaskCreate / TaskUpdate pair (replayed in order to reconstruct state).
const ccTodoCache = new Map();
function transcriptTodos(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (ccTodoCache.has(key)) return ccTodoCache.get(key);
  let todos = null;
  const tasks = new Map();
  let nextId = 1;
  try {
    const entry = transcriptLines(file);
    for (const line of (entry && entry.lines) || []) {
      if (!line) continue;
      if (line.indexOf('TodoWrite') < 0 && line.indexOf('TaskCreate') < 0 && line.indexOf('TaskUpdate') < 0) continue;
      let o; try { o = JSON.parse(line); } catch (_) { continue; }
      const msg = o && o.message;
      if (!msg || !Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (!b || b.type !== 'tool_use' || !b.input || typeof b.input !== 'object') continue;
        if (b.name === 'TodoWrite' && Array.isArray(b.input.todos)) {
          todos = b.input.todos
            .filter(t => t && typeof t.content === 'string')
            .slice(0, 60)
            .map(t => ({
              content: t.content.slice(0, 240),
              status: typeof t.status === 'string' ? t.status : 'pending',
              activeForm: typeof t.activeForm === 'string' ? t.activeForm.slice(0, 240) : null,
            }));
        } else if (b.name === 'TaskCreate') {
          const id = String(nextId++);
          tasks.set(id, {
            content: String(b.input.subject || b.input.content || '').slice(0, 240),
            status: 'pending',
            activeForm: typeof b.input.activeForm === 'string' ? b.input.activeForm.slice(0, 240) : null,
          });
        } else if (b.name === 'TaskUpdate') {
          const id = b.input.taskId != null ? String(b.input.taskId) : null;
          if (id == null) continue;
          if (b.input.status === 'deleted') { tasks.delete(id); continue; }
          const t = tasks.get(id) || { content: '', status: 'pending', activeForm: null };
          if (typeof b.input.status === 'string') t.status = b.input.status;
          if (typeof b.input.subject === 'string') t.content = b.input.subject.slice(0, 240);
          if (typeof b.input.activeForm === 'string') t.activeForm = b.input.activeForm.slice(0, 240);
          tasks.set(id, t);
        }
      }
    }
    // TaskCreate/TaskUpdate only (no TodoWrite in this session).
    if (todos == null && tasks.size) {
      todos = [...tasks.values()].filter(t => t.content).slice(0, 60);
    }
  } catch (_) {}
  if (ccTodoCache.size > 100) ccTodoCache.clear();
  ccTodoCache.set(key, todos);
  return todos;
}

// ---- Claude Code config discovery (skills / MCP / commands / agents / hooks) ----
function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

// Settings are shown in the browser — never leak credentials. Keys that look
// like secrets are replaced, and very long strings are truncated.
const SENSITIVE_KEY_RE = /(api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|credential|authorization|bearer|private[_-]?key)/i;
function redactSecrets(value, depth = 0) {
  if (depth > 8) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 200).map(v => redactSecrets(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redactSecrets(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return value.slice(0, 2000) + '…';
  return value;
}

// The settings.json chain Claude Code merges (user → project → managed).
function collectSettingsFiles(cwd) {
  const home = os.homedir();
  const files = [
    ['user', path.join(home, '.claude', 'settings.json')],
    ['user.local', path.join(home, '.claude', 'settings.local.json')],
    ['project', path.join(cwd || '', '.claude', 'settings.json')],
    ['project.local', path.join(cwd || '', '.claude', 'settings.local.json')],
    ['managed', '/etc/claude-code/managed-settings.json'],
  ];
  const out = [];
  const seen = new Set();
  for (const [scope, file] of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    const j = readJsonFile(file);
    if (!j || typeof j !== 'object') continue;
    let settings = redactSecrets(j);
    // Hard cap the serialised size so one huge file can't wedge the panel.
    let text;
    try { text = JSON.stringify(settings); } catch (_) { continue; }
    if (text.length > 32768) {
      settings = { _truncated: `设置过大（${text.length} 字节），仅显示部分`, preview: text.slice(0, 32000) };
    }
    out.push({ scope, path: file, settings });
  }
  return out;
}

// Recursively list .md files under dir, returning slash-names relative to dir.
function listMarkdown(dir, base = '', out = [], depth = 0) {
  if (depth > 3 || out.length >= 200) return out;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const n of names) {
    if (n.startsWith('.')) continue;
    const full = path.join(dir, n);
    let st; try { st = fs.statSync(full); } catch (_) { continue; }
    if (st.isDirectory()) listMarkdown(full, base ? base + '/' + n : n, out, depth + 1);
    else if (/\.md$/i.test(n)) {
      out.push({ name: (base ? base + '/' : '') + n.replace(/\.md$/i, ''), file: full });
    }
  }
  return out;
}

function parseFrontmatter(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').slice(0, 8192);
    const m = /^---\s*\n([\s\S]*?)\n---/.exec(text);
    const meta = {};
    if (m) {
      for (const line of m[1].split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      }
    }
    let first = '';
    for (const line of (m ? text.slice(m[0].length) : text).split('\n')) {
      const t = line.trim();
      if (t) { first = t.replace(/^#+\s*/, ''); break; }
    }
    return {
      name: meta.name || null,
      description: (meta.description || first || '').slice(0, 200),
    };
  } catch (_) { return { name: null, description: '' }; }
}

function collectMcpServers(cwd) {
  const out = [];
  const seen = new Set();
  const add = (servers, source) => {
    if (!servers || typeof servers !== 'object') return;
    for (const [name, cfg] of Object.entries(servers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      let type = null, command = null, url = null;
      if (cfg && typeof cfg === 'object') {
        type = typeof cfg.type === 'string' ? cfg.type
          : (cfg.url ? (/^https?:/.test(cfg.url) ? 'http' : 'sse') : (cfg.command ? 'stdio' : null));
        command = Array.isArray(cfg.args) ? [cfg.command, ...cfg.args].join(' ') : cfg.command;
        url = cfg.url || null;
      }
      out.push({
        name: String(name).slice(0, 80),
        type,
        command: command ? String(command).slice(0, 200) : null,
        url: url ? String(url).slice(0, 200) : null,
        source,
      });
    }
  };
  const home = os.homedir();
  const userCfg = readJsonFile(path.join(home, '.claude.json'));
  if (userCfg) {
    add(userCfg.mcpServers, '~/.claude.json');
    if (cwd && userCfg.projects && userCfg.projects[cwd]) {
      add(userCfg.projects[cwd].mcpServers, '~/.claude.json (project)');
    }
  }
  if (cwd) {
    const proj = readJsonFile(path.join(cwd, '.mcp.json'));
    if (proj) add(proj.mcpServers, '.mcp.json');
  }
  return out;
}

function collectSettingsHooks(cwd) {
  const home = os.homedir();
  const files = [
    ['user', path.join(home, '.claude', 'settings.json')],
    ['user.local', path.join(home, '.claude', 'settings.local.json')],
    ['project', path.join(cwd || '', '.claude', 'settings.json')],
    ['project.local', path.join(cwd || '', '.claude', 'settings.local.json')],
  ];
  const hooks = [];
  const permissions = { allow: 0, deny: 0, ask: 0, defaultMode: null };
  for (const [scope, file] of files) {
    const j = readJsonFile(file);
    if (!j) continue;
    if (j.permissions && typeof j.permissions === 'object') {
      for (const k of ['allow', 'deny', 'ask']) {
        if (Array.isArray(j.permissions[k])) permissions[k] += j.permissions[k].length;
      }
      if (typeof j.permissions.defaultMode === 'string') permissions.defaultMode = j.permissions.defaultMode;
    }
    if (j.hooks && typeof j.hooks === 'object') {
      for (const [event, arr] of Object.entries(j.hooks)) {
        if (!Array.isArray(arr)) continue;
        for (const h of arr) {
          const cmds = Array.isArray(h && h.hooks)
            ? h.hooks.filter(x => x && typeof x.command === 'string').map(x => x.command.slice(0, 160))
            : [];
          hooks.push({
            event: String(event).slice(0, 60),
            matcher: h && typeof h.matcher === 'string' ? h.matcher.slice(0, 120) : '',
            commands: cmds, scope,
          });
        }
      }
    }
  }
  return { hooks, permissions };
}

function collectMemoryFiles(cwd) {
  const home = os.homedir();
  const candidates = [
    ['全局', path.join(home, '.claude', 'CLAUDE.md')],
    ['项目', path.join(cwd || '', 'CLAUDE.md')],
    ['项目 .claude', path.join(cwd || '', '.claude', 'CLAUDE.md')],
  ];
  if (cwd) {
    try {
      const dir = path.join(home, '.claude', 'projects', projectSlug(cwd), 'memory');
      for (const n of fs.readdirSync(dir)) {
        if (/\.md$/i.test(n)) candidates.push(['记忆', path.join(dir, n)]);
      }
    } catch (_) {}
  }
  const out = [];
  for (const [scope, file] of candidates) {
    try {
      const st = fs.statSync(file);
      if (st.isFile()) out.push({ scope, path: file, size: st.size });
    } catch (_) {}
  }
  return out;
}

function collectSkills(cwd, contextBreakdown) {
  // Prefer the /context tree (has token counts and plugin skills); fall back
  // to scanning skill directories when /context hasn't been run.
  if (contextBreakdown && Array.isArray(contextBreakdown.skills) && contextBreakdown.skills.length) {
    return contextBreakdown.skills;
  }
  const home = os.homedir();
  const out = [];
  for (const [scope, dir] of [
    ['User', path.join(home, '.claude', 'skills')],
    ['Project', path.join(cwd || '', '.claude', 'skills')],
  ]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const full = path.join(dir, n);
      try { if (!fs.statSync(full).isDirectory()) continue; } catch (_) { continue; }
      const skillMd = path.join(full, 'SKILL.md');
      const fm = fs.existsSync(skillMd) ? parseFrontmatter(skillMd) : { name: null, description: '' };
      out.push({ source: scope, name: fm.name || n, tokens: null, description: fm.description });
    }
  }
  return out;
}

// Group tabs by project: the git repository root when the cwd is inside a
// repo, else the cwd itself. Cached briefly — broadcastSessions runs on every
// connect/disconnect and this spawns `git rev-parse`.
const ccProjectCache = new Map();
function projectInfoFor(cwd) {
  if (!cwd) return { project: '', label: '其他' };
  const hit = ccProjectCache.get(cwd);
  if (hit && Date.now() - hit.at < 60000) return hit.info;
  let root = null;
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
    if (r.status === 0) root = (r.stdout || '').trim() || null;
  } catch (_) {}
  const project = root || cwd;
  const home = os.homedir();
  let label = project;
  if (label === home) label = '~';
  else if (label.startsWith(home + '/')) label = '~' + label.slice(home.length);
  const info = { project, label };
  if (ccProjectCache.size > 100) ccProjectCache.clear();
  ccProjectCache.set(cwd, { at: Date.now(), info });
  return info;
}

const ccBranchCache = new Map();
function gitBranchFor(cwd) {  if (!cwd) return null;
  const hit = ccBranchCache.get(cwd);
  if (hit && Date.now() - hit.at < 60000) return hit.branch;
  let branch = null;
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
    if (r.status === 0) branch = (r.stdout || '').trim() || null;
  } catch (_) {}
  if (ccBranchCache.size > 100) ccBranchCache.clear();
  ccBranchCache.set(cwd, { at: Date.now(), branch });
  return branch;
}

function transcriptTitle(file) {
  try {
    const lines = readFileWindow(file, 128 * 1024, false).split('\n');
    let summary = '';
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let o; try { o = JSON.parse(t); } catch (_) { continue; }
      if (!summary && o.type === 'summary' && typeof o.summary === 'string') summary = o.summary.trim();
      if (o.type !== 'user' || !o.message) continue;
      let text = '';
      const c = o.message.content;
      if (typeof c === 'string') text = c;
      else if (Array.isArray(c)) text = c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ');
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (/^<(command-name|command-message|local-command|bash-input)/i.test(text)) continue;
      if (/^Caveat:/i.test(text)) continue;
      return { title: text.slice(0, 140), summary };
    }
    return { title: summary ? summary.slice(0, 140) : '', summary };
  } catch (_) { return { title: '', summary: '' }; }
}

function transcriptMessageCount(file, size) {
  if (size > 2 * 1024 * 1024) return null;
  try {
    let n = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (t.indexOf('"type":"user"') < 0 && t.indexOf('"type":"assistant"') < 0) continue;
      try { const o = JSON.parse(t); if (o.type === 'user' || o.type === 'assistant') n++; } catch (_) {}
    }
    return n;
  } catch (_) { return null; }
}

function projectSlug(cwd) {
  return String(cwd || '').replace(/\/+$/, '').replace(/\//g, '-') || '-';
}
function projectDirForCwd(cwd) {
  return path.join(CLAUDE_PROJECTS_DIR, projectSlug(cwd));
}
function newestTranscript(dir) {
  let best = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      let st; try { st = fs.statSync(full); } catch (_) { continue; }
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: full, mtimeMs: st.mtimeMs, size: st.size };
    }
  } catch (_) {}
  return best;
}

let ccLimitCache = { at: 0, limit: 200000 };
function contextLimit() {
  const now = Date.now();
  if (now - ccLimitCache.at > 60000) {
    ccLimitCache.at = now;
    try {
      const j = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, 'utf8'));
      const v = j && j.env && Number(j.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
      if (Number.isFinite(v) && v > 0) ccLimitCache.limit = v;
    } catch (_) {}
  }
  return ccLimitCache.limit;
}

function ccStatusFor(s) {
  const proc = cachedClaudeProc(s);
  const ingested = s.ccStatus;
  let model = null, used = null, limit = null, percent = null, outputTokens = null;
  let cwd = proc && proc.cwd ? proc.cwd : null;
  let transcriptPath = null, sessionId = null, costUsd = null, updatedAt = null, source = null;
  let inputTokens = null, cacheReadTokens = null, cacheWriteTokens = null;
  let version = null, costDetail = null;

  if (ingested) {
    source = 'statusline';
    updatedAt = ingested.receivedAt;
    if (ingested.model) model = ingested.model.name || ingested.model.id;
    if (ingested.context) {
      used = ingested.context.used;
      limit = ingested.context.limit;
      percent = ingested.context.percent;
      outputTokens = ingested.context.outputTokens;
      inputTokens = ingested.context.inputTokens;
      cacheReadTokens = ingested.context.cacheReadTokens;
      cacheWriteTokens = ingested.context.cacheWriteTokens;
    }
    cwd = ingested.cwd || cwd;
    transcriptPath = ingested.transcriptPath;
    sessionId = ingested.sessionId;
    costUsd = ingested.cost ? ingested.cost.usd : null;
    costDetail = ingested.cost || null;
    version = ingested.version || null;
  }

  if ((used == null || !transcriptPath) && cwd) {
    const found = newestTranscript(projectDirForCwd(cwd));
    if (found) {
      const last = transcriptLastUsage(found.file);
      if (last) {
        if (used == null) { used = last.used; outputTokens = last.outputTokens; }
        if (!model) model = last.model;
      }
      if (!transcriptPath) transcriptPath = found.file;
    }
    if (source == null && used != null) source = 'transcript';
  }

  if (limit == null && used != null) limit = contextLimit();
  if (percent == null && used != null && limit) percent = used / limit * 100;

  // /context-style split: "fixed" is the first request's prompt size (system
  // prompt + tools + skills + memory), the rest is conversation history.
  let breakdown = null;
  if (used != null && limit) {
    const fixed = transcriptPath ? transcriptFirstUsage(transcriptPath) : null;
    breakdown = {
      fixed,
      messages: fixed == null ? null : Math.max(0, used - fixed),
      free: Math.max(0, limit - used),
    };
  }

  // Exact split when the user has run /context in this tab (its output is
  // echoed into the transcript), plus tool-call counts and git status.
  const contextBreakdown = transcriptPath ? transcriptContextBreakdown(transcriptPath) : null;
  const toolUsage = transcriptPath ? transcriptToolUsage(transcriptPath) : null;
  const todos = transcriptPath ? transcriptTodos(transcriptPath) : null;
  const git = cwd ? gitStatusFor(cwd) : null;

  const now = Date.now();
  const state = now - (s.lastDataAt || 0) < 1500 ? 'working'
    : ((proc || ingested) ? 'idle' : 'unknown');
  return {
    detected: !!(proc || ingested),
    source,
    model,
    version,
    context: used == null ? null : {
      used,
      outputTokens,
      limit,
      percent: percent == null ? null : Math.round(percent * 10) / 10,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    },
    breakdown,
    contextBreakdown,
    toolUsage,
    todos,
    rateLimits: (ingested && ingested.rateLimits) || null,
    promptCache: (ingested && ingested.promptCache) || null,
    sessionName: (ingested && ingested.sessionName) || null,
    outputStyle: (ingested && ingested.outputStyle) || null,
    effort: (ingested && ingested.effort) || null,
    thinking: ingested ? ingested.thinking : null,
    workspace: (ingested && ingested.workspace) || null,
    pr: (ingested && ingested.pr) || null,
    costUsd,
    cost: costDetail,
    gitBranch: git ? git.branch : (cwd ? gitBranchFor(cwd) : null),
    git,
    cwd,
    sessionId,
    transcriptPath,
    state,
    lastDataAt: s.lastDataAt || 0,
    updatedAt,
  };
}

// statusline.mjs POSTs here (localhost only, per-session token).
app.post('/cc/ingest', (req, res) => {
  const token = req.headers['x-myterm-cc'];
  const sid = typeof token === 'string' ? ccTokens.get(token) : null;
  const s = sid ? sessions.get(sid) : null;
  if (!s) return res.status(401).end('unauthorized');
  let body = '', aborted = false;
  req.setEncoding('utf8');
  req.on('data', (c) => {
    if (aborted) return;
    body += c;
    if (body.length > CC_INGEST_MAX) { aborted = true; res.status(413).end('too large'); req.destroy(); }
  });
  req.on('end', () => {
    if (aborted) return;
    let d; try { d = JSON.parse(body); } catch (_) { return res.status(400).end('bad json'); }
    s.ccStatus = sanitizeCcStatus(d);
    s.ccStatusAt = Date.now();
    res.json({ ok: true });
  });
});

app.get('/cc/status', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  res.json(ccStatusFor(s));
});

// Claude Code configuration inventory for the 配置 tab: skills (from /context
// output when available, else the skills directories), MCP servers from the
// config files, custom commands / agents / hooks, permission counts, memory
// files and the session TodoWrite list.
app.get('/cc/config', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const proc = cachedClaudeProc(s);
  const cwd = (s.ccStatus && s.ccStatus.cwd) || (proc && proc.cwd) || sessionCwd(s);
  let transcriptPath = (s.ccStatus && s.ccStatus.transcriptPath) || null;
  if (!transcriptPath) {
    const found = newestTranscript(projectDirForCwd(cwd));
    if (found) transcriptPath = found.file;
  }
  const ctx = transcriptPath ? transcriptContextBreakdown(transcriptPath) : null;
  const home = os.homedir();

  const commands = [];
  const agents = [];
  for (const [scope, dir] of [
    ['user', path.join(home, '.claude', 'commands')],
    ['project', path.join(cwd || '', '.claude', 'commands')],
  ]) {
    for (const x of listMarkdown(dir)) {
      const fm = parseFrontmatter(x.file);
      commands.push({ name: x.name, scope, description: fm.description });
    }
  }
  for (const [scope, dir] of [
    ['user', path.join(home, '.claude', 'agents')],
    ['project', path.join(cwd || '', '.claude', 'agents')],
  ]) {
    for (const x of listMarkdown(dir)) {
      const fm = parseFrontmatter(x.file);
      agents.push({ name: fm.name || x.name, scope, description: fm.description });
    }
  }
  const { hooks, permissions } = collectSettingsHooks(cwd);
  res.json({
    cwd,
    skills: collectSkills(cwd, ctx).slice(0, 100),
    mcpServers: collectMcpServers(cwd),
    commands: commands.slice(0, 100),
    agents: agents.slice(0, 100),
    hooks,
    permissions,
    settings: collectSettingsFiles(cwd),
    memoryFiles: collectMemoryFiles(cwd),
    todos: transcriptPath ? transcriptTodos(transcriptPath) : null,
  });
});

app.get('/cc/history', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const st = ccStatusFor(s);
  const cwd = st.cwd || sessionCwd(s);
  const dir = projectDirForCwd(cwd);
  const u = new URL(req.url, 'http://x');
  const limit = Math.min(50, Math.max(1, parseInt(u.searchParams.get('limit'), 10) || 20));

  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')); } catch (_) {}
  const items = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let fst; try { fst = fs.statSync(full); } catch (_) { continue; }
    if (!fst.isFile()) continue;
    items.push({ full, name, mtimeMs: fst.mtimeMs, size: fst.size });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const entries = items.slice(0, limit).map((it) => {
    const id = it.name.replace(/\.jsonl$/, '');
    // Resume ids are passed to a shell command on the client — only accept
    // the UUID-ish names Claude Code writes.
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const meta = transcriptTitle(it.full);
    const last = transcriptLastUsage(it.full);
    return {
      id,
      title: meta.title || meta.summary || '（无标题）',
      summary: meta.summary || null,
      mtime: it.mtimeMs,
      size: it.size,
      messages: transcriptMessageCount(it.full, it.size),
      contextUsed: last ? last.used : null,
      model: last ? last.model : null,
      stopReason: last ? last.stop : null,
      current: st.transcriptPath === it.full,
    };
  }).filter(Boolean);
  res.json({ cwd, projectDir: dir, entries });
});

// Delete one transcript file from the history list. Ids are the UUID-ish
// names Claude Code writes (enforced), and the file must live directly in
// the project dir, so traversal is impossible.
app.delete('/cc/history', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const u = new URL(req.url, 'http://x');
  const id = u.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return res.status(400).end('bad id');
  const cwd = ccStatusFor(s).cwd || sessionCwd(s);
  const dir = projectDirForCwd(cwd);
  const full = path.join(dir, id + '.jsonl');
  if (path.dirname(full) !== dir) return res.status(400).end('bad path');
  try { fs.unlinkSync(full); }
  catch (e) { return res.status(e.code === 'ENOENT' ? 404 : 500).end('delete failed'); }
  res.json({ ok: true });
});

// Conversation turns for the current tab: each real user prompt in the live
// transcript plus a preview of the assistant's reply. The client uses these
// to scroll the terminal to the matching output (the transcript has no
// terminal line numbers, so it searches the xterm scrollback for the text).
const ccTurnsCache = new Map();
function transcriptTurns(file, limit) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return []; }
  const key = `${file}|${st.mtimeMs}|${st.size}|${limit}`;
  if (ccTurnsCache.has(key)) return ccTurnsCache.get(key);
  const entry = transcriptLines(file);
  const lines = (entry && entry.lines) || [];
  const turns = [];
  let cur = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    let o;
    try { o = JSON.parse(t); } catch (_) { continue; }
    const msg = o.message;
    if (!msg || typeof msg !== 'object') continue;
    const content = msg.content;
    if (o.type === 'user' && msg.role === 'user') {
      if (o.isMeta) continue;
      let text = null;
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        // A user entry carrying tool_result blocks is the tool output being
        // fed back to the model, not something the user typed.
        let hasTool = false;
        const parts = [];
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'tool_result') { hasTool = true; break; }
          if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
        }
        if (!hasTool && parts.length) text = parts.join('\n');
      }
      if (text == null) continue;
      text = text.trim();
      if (!text) continue;
      // Skip Claude Code's locally injected notices (slash command wrappers,
      // interrupt markers), which are not prompts the user wrote.
      if (o.isMeta) continue;
      if (/^<(local-command|command-name|command-message|bash-input|bash-stdout)/.test(text)) continue;
      if (/^\[Request interrupted by user/.test(text)) continue;
      cur = { question: text, answer: '', ts: o.timestamp || null };
      turns.push(cur);
    } else if (o.type === 'assistant' && cur && msg.role === 'assistant') {
      let txt = '';
      if (typeof content === 'string') txt = content;
      else if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === 'text' && typeof b.text === 'string') txt += b.text;
        }
      }
      txt = txt.trim();
      if (txt) cur.answer += (cur.answer ? '\n' : '') + txt;
      if (!cur.ts && o.timestamp) cur.ts = o.timestamp;
    }
  }
  const out = turns.slice(-limit).map((t) => ({
    question: t.question.slice(0, 400),
    answer: t.answer.slice(0, 300),
    timestamp: t.ts ? (Date.parse(t.ts) || null) : null,
  }));
  if (ccTurnsCache.size > 60) ccTurnsCache.clear();
  ccTurnsCache.set(key, out);
  return out;
}

app.get('/cc/messages', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  // Locate the live transcript the same way /cc/status does.
  const proc = cachedClaudeProc(s);
  const cwd = (s.ccStatus && s.ccStatus.cwd) || (proc && proc.cwd) || sessionCwd(s);
  let transcriptPath = (s.ccStatus && s.ccStatus.transcriptPath) || null;
  if (!transcriptPath) {
    const found = newestTranscript(projectDirForCwd(cwd));
    if (found) transcriptPath = found.file;
  }
  const u = new URL(req.url, 'http://x');
  const limit = Math.min(100, Math.max(1, parseInt(u.searchParams.get('limit'), 10) || 50));
  res.json({
    cwd,
    transcriptPath,
    turns: transcriptPath ? transcriptTurns(transcriptPath, limit) : [],
  });
});

// ---- Read-only share links ----
// A short-lived token scoped to one session. The viewer page authenticates
// the WebSocket with it and the server refuses input/resize/delete frames.
app.post('/share', (req, res) => {
  const s = fileAuth(req);
  if (!s) return res.status(401).end('unauthorized');
  const now = Date.now();
  for (const [t, sh] of shares) if (sh.expiresAt < now) shares.delete(t);
  const token = crypto.randomBytes(18).toString('hex');
  shares.set(token, { sessionId: s.id, createdAt: now, expiresAt: now + SHARE_TTL_MS });
  scheduleStateSave(0);
  res.json({ token, expiresAt: now + SHARE_TTL_MS });
});

// ---- System stats (CPU / memory / disk) ----
app.get('/system', (req, res) => {
  const u = new URL(req.url, 'http://x');
  const token = req.headers['x-myterm-token'] || u.searchParams.get('token');
  if (!safeEqualStr(token || '', TOKEN)) return res.status(401).end('unauthorized');
  res.json(systemStats());
});

// ---- Session list ----
// Lets a freshly opened page reattach to an existing tab instead of spawning a
// new shell. Includes tabs restored from disk (not yet attached). Sorted by
// most recent activity so the first entry is the natural default.
app.get('/sessions', (req, res) => {
  const u = new URL(req.url, 'http://x');
  const token = req.headers['x-myterm-token'] || u.searchParams.get('token');
  if (!safeEqualStr(token || '', TOKEN)) return res.status(401).end('unauthorized');
  const list = [];
  for (const s of sessions.values()) {
    let cwd = s.lastCwd || null;
    if (s.ptyProcess.pid) { try { cwd = sessionCwd(s); } catch (_) {} }
    const p = projectInfoFor(cwd);
    list.push({
      id: s.id, name: s.name, cwd,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt || s.createdAt,
      attached: s.clients.size,
      project: p.project, projectLabel: p.label,
    });
  }
  for (const s of restoredSessions.values()) {
    const p = projectInfoFor(s.cwd);
    list.push({
      id: s.id, name: s.name, cwd: s.cwd,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt || s.createdAt,
      attached: 0,
      project: p.project, projectLabel: p.label,
    });
  }
  list.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
  res.json({ sessions: list, now: Date.now() });
});

server.listen(PORT, HOST, () => {
  console.log(`myterm running at http://${HOST === '0.0.0.0' ? '0.0.0.0' : HOST}:${PORT}`);
  console.log(`Token is in .myterm-token file. Do not share it.`);
});
