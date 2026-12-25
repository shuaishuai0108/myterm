    // debug
    dbg.textContent = 'Script starting...';
    try {
    // ==================== Themes ====================
    const THEMES = {
      Dark: {
        background:'#000000',foreground:'#ffffff',cursor:'#ffffff',cursorAccent:'#000000',selectionBackground:'#404040',
        black:'#4a4a4a',red:'#f7768e',green:'#9ece6a',yellow:'#e0af68',blue:'#7aa2f7',magenta:'#bb9af7',cyan:'#7dcfff',white:'#e0e0e0',
        brightBlack:'#707070',brightRed:'#f7768e',brightGreen:'#9ece6a',brightYellow:'#e0af68',brightBlue:'#7aa2f7',brightMagenta:'#bb9af7',brightCyan:'#7dcfff',brightWhite:'#ffffff',
      },
      Light: {
        background:'#f5f5f0',foreground:'#3d3f4a',cursor:'#5a6370',cursorAccent:'#f5f5f0',selectionBackground:'#c5c8d0',
        black:'#3d3f4a',red:'#c9435d',green:'#4a9e5e',yellow:'#c28c1e',blue:'#4a7ecb',magenta:'#9b59b6',cyan:'#3a908a',white:'#808590',
        brightBlack:'#6b7080',brightRed:'#c9435d',brightGreen:'#4a9e5e',brightYellow:'#c28c1e',brightBlue:'#4a7ecb',brightMagenta:'#9b59b6',brightCyan:'#3a908a',brightWhite:'#2d2f38',
      },
    };

    // ==================== DOM ====================
    const $ = id => document.getElementById(id);
    const loginEl = $('login'), appEl = $('app');
    const tokenInput = $('token-input'), connectBtn = $('connect-btn'), errorMsg = $('error-msg');
    const themeSel = $('theme-sel'), statusDot = $('status-dot'), fitBtn = $('fit-btn');
    const filesBtn = $('files-btn');
    const fm = $('fm'), fmPath = $('fm-path'), fmList = $('fm-list'),
          fmUp = $('fm-up'), fmRefresh = $('fm-refresh'), fmMkdir = $('fm-mkdir'),
          fmUploadBtn = $('fm-upload'), fmDownloadBtn = $('fm-download'),
          fmStagingBtn = $('fm-staging'),
          fmFileInput = $('fm-file-input');
    const tabList = $('tab-list');
    const newBtn = $('new-btn');
    const jumpBottom = $('jump-bottom');
    const terminalWrap = $('terminal-wrap');
    const ccBtn = $('cc-btn'), ccDrawer = $('cc-drawer'), ccOverlay = $('cc-overlay'),
          ccCloseBtn = $('cc-close'), ccRefreshBtn = $('cc-refresh'),
          ccTabbar = $('cc-tabbar'), ccBody = $('cc-body'), ccTitle = $('cc-title'),
          ccStatusEl = $('cc-status'), ccTabsEl = $('cc-tabs'), ccHistoryEl = $('cc-history'),
          ccChatEl = $('cc-chat'),
          ccSystemEl = $('cc-system'), ccConfigEl = $('cc-config'),
          ccHistSearch = $('cc-hist-search');
    const searchBtn = $('search-btn'), searchBar = $('term-search'),
          searchInput = $('search-input'), searchCountEl = $('search-count'),
          searchPrevBtn = $('search-prev'), searchNextBtn = $('search-next'),
          searchCloseBtn = $('search-close');

    // ---- Close-tab confirmation dialog ----
    // A destructive action (killing the tab's pty) gets an explicit
    // 取消/关闭 prompt instead of closing immediately.
    const confirmMask = $('confirm-mask'), confirmMsg = $('confirm-msg'),
          confirmOk = $('confirm-ok'), confirmCancel = $('confirm-cancel');
    let confirmAction = null;
    function askConfirm(msg, onOk) {
      confirmMsg.textContent = msg;
      confirmAction = onOk || null;
      confirmMask.classList.add('open');
    }
    function closeConfirm() {
      confirmMask.classList.remove('open');
      confirmAction = null;
      focusTerminal();
    }
    confirmOk.addEventListener('click', () => {
      const fn = confirmAction;
      closeConfirm();
      if (fn) fn();
    });
    confirmCancel.addEventListener('click', closeConfirm);
    confirmMask.addEventListener('click', (e) => { if (e.target === confirmMask) closeConfirm(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && confirmMask.classList.contains('open')) {
        e.stopPropagation();
        closeConfirm();
      }
    });

    // Strip terminal query sequences from scrollback before replaying it.
    // xterm re-executes queries on write and would re-emit their responses
    // into the pty (echoed as garbage at the shell prompt on each switch).
    // These render nothing visible, so dropping them loses nothing.
    function sanitizeForReplay(s) {
      if (!s) return s;
      return s
        // DSR (cursor pos 6n, status 5n, window size, …) → xterm replies
        .replace(/\x1b\[[0-9;?]*n/g, '')
        // Device attributes: DA1 [c/[0c, DA2 [>c, DA3 [=c
        .replace(/\x1b\[[>=]?[0-9;]*c/g, '')
        // DECRQM: [Pm$p  or  [?Pm$p  (private modes) → ]..$y reply
        .replace(/\x1b\[\??[0-9;]*\$p/g, '')
        // OSC queries (fg/bg/cursor/palette/status): ]Ps;?  terminated by
        // ST (ESC \) or BEL — leaves set-title/set-color OSCs intact
        .replace(/\x1b\][0-9;]*\?(?:\x1b\\|\x07)/g, '')
        // DCS queries (DECRQSS / XTGETTCAP): P$q…ST  /  P+q…ST
        .replace(/\x1bP\$q[\s\S]*?\x1b\\/g, '')
        .replace(/\x1bP\+q[\s\S]*?\x1b\\/g, '');
    }

    // Per-session terminals: id -> { id, el, term, fitAddon, wg, ws, closed,
    // stale, oscTitle, isClaude, claudeHinted }. Background sessions keep
    // their xterm instance and WebSocket alive, so switching tabs only
    // toggles which pane is visible. `term`/`fitAddon` always point at the
    // ACTIVE session's instances so the rest of the UI can use them as-is.
    let term = null, fitAddon = null;
    let currentToken = null, currentSession = null;
    let sessions = new Map();
    const terminals = new Map();

    function activeEntry() { return currentSession ? terminals.get(currentSession) || null : null; }
    function activeWs() {
      const e = activeEntry();
      return e && e.ws && e.ws.readyState === WebSocket.OPEN ? e.ws : null;
    }
    function genSessionId() {
      const arr = new Uint8Array(4);
      crypto.getRandomValues(arr);
      return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    // User-controlled tab order (session ids), persisted so a reload keeps
    // the arrangement. The server's 'sessions' broadcasts are in creation
    // order, so the order lives client-side and is reconciled on every
    // update (new ids appended, vanished ids dropped).
    let sessionOrder = [];
    try {
      const savedOrder = JSON.parse(localStorage.getItem('myterm-tab-order') || '[]');
      if (Array.isArray(savedOrder)) sessionOrder = savedOrder.filter(x => typeof x === 'string');
    } catch (_) { sessionOrder = []; }

    function reconcileOrder() {
      const ids = new Set(sessions.keys());
      sessionOrder = sessionOrder.filter(id => ids.has(id));
      for (const id of ids) if (!sessionOrder.includes(id)) sessionOrder.push(id);
    }
    function saveOrder() {
      try { localStorage.setItem('myterm-tab-order', JSON.stringify(sessionOrder)); } catch (_) {}
    }
    function orderedSessions() {
      reconcileOrder();
      const out = [];
      for (const id of sessionOrder) {
        const s = sessions.get(id);
        if (s) out.push(s);
      }
      return out;
    }
    let imeOpen = false;
    // True while the IME owns the textarea (pinyin / candidate window shown).
    // Declared before the helpers below because they all consult it.
    let composing = false;
    const mobileInput = $('mobile-input');
    const mobilePasteBtn = $('mobile-paste-btn');
    const pasteBox = $('paste-box'), pasteArea = $('paste-area'),
          pbSend = $('pb-send'), pbCancel = $('pb-cancel');

    // ---- Mobile input bridge ----
    // On mobile, xterm.js key events are unreliable. We use a hidden <textarea>
    // as the real input target — the virtual keyboard types into it, and we
    // forward the characters to the terminal.
    //
    // compositionend does NOT fire reliably when focus leaves mid-composition
    // (keyboard dismissed, app backgrounded, tab switched). A stale `composing`
    // flag then silently drops every input event and blocks refocusing, which
    // looks exactly like "IME stuck in English / Chinese won't switch". Every
    // focus-loss signal therefore resets it.
    function endComposition() {
      if (!composing) return;
      composing = false;
      stopRepeat();
    }

    function openMobileInput() {
      // A live composition keeps focus; a stale flag (focus already gone) must
      // not block re-opening the keyboard.
      if (composing) {
        if (document.activeElement === mobileInput) return;
        endComposition();
      }
      // Clear the buffer only when reopening from cold; when the keyboard is
      // already notionally open (imeOpen true) but focus was lost (e.g. the
      // user swiped the keyboard away), just re-focus so it pops again.
      if (!imeOpen) {
        imeOpen = true;
        mobileInput.value = '';
      }
      mobileInput.focus();
    }

    // The keyboard can be dismissed without us knowing (swipe-down, "Done"
    // button). On blur, drop the imeOpen flag so the next tap re-focuses and
    // pops the keyboard again — otherwise taps stayed dead.
    mobileInput.addEventListener('blur', () => { imeOpen = false; endComposition(); });
    mobileInput.addEventListener('focusout', endComposition);
    document.addEventListener('visibilitychange', () => { if (document.hidden) endComposition(); });
    window.addEventListener('blur', endComposition);
    window.addEventListener('pagehide', endComposition);

    // Hand keyboard focus back to the terminal after a drawer/dialog closes.
    // Without this, keystrokes (and IME candidate selection) go to the button
    // that still has focus, which looks like "typing is dead / can't switch
    // to Chinese".
    function focusTerminal() {
      if (!currentSession || shareMode) return;
      if (isMobile()) openMobileInput();
      else if (term) term.focus();
    }

    // iOS soft keyboards don't fire repeated keydown events when a key is
    // held (Android does). So holding Backspace only deleted one char on
    // iPhone. Drive repeats ourselves with a timer, seeded on the initial
    // keydown and stopped on keyup/blur/composition.
    let repeatTimer = null;
    function stopRepeat() {
      if (repeatTimer) { clearTimeout(repeatTimer); repeatTimer = null; }
    }
    function startRepeat(data) {
      stopRepeat();
      const kick = () => {
        const w = activeWs();
        if (!w || composing) { stopRepeat(); return; }
        w.send(JSON.stringify({ type: 'data', data }));
        repeatTimer = setTimeout(kick, 70);
      };
      // Slight pause before repeating, to match OS feel.
      repeatTimer = setTimeout(kick, 380);
    }

    // Flush whatever committed text is sitting in the buffer textarea, then
    // clear it. Called on input (non-composing) and on compositionend.
    // Text committed while a tab's socket is still opening is queued per
    // session (a fast tap can beat the WebSocket) and sent on open.
    const pendingInput = new Map(); // session id -> queued text
    function flushInput() {
      const val = mobileInput.value;
      if (!val) return;
      mobileInput.value = '';
      // A newline can only get into the textarea via paste (Enter is
      // intercepted above), so route multi-line input through bracketed
      // paste instead of executing every line.
      if (/[\r\n]/.test(val)) { pasteText(val); return; }
      const w = activeWs();
      if (!w) {
        if (currentSession) pendingInput.set(currentSession, (pendingInput.get(currentSession) || '') + val);
        return;
      }
      w.send(JSON.stringify({ type: 'data', data: val }));
    }
    function flushPendingInput(entry) {
      if (!entry || entry.id !== currentSession) return;
      const text = pendingInput.get(entry.id);
      if (!text) return;
      const w = entry.ws;
      if (!w || w.readyState !== WebSocket.OPEN) return;
      pendingInput.delete(entry.id);
      w.send(JSON.stringify({ type: 'data', data: text }));
    }

    // Track IME composition so we only forward committed characters, not the
    // intermediate pinyin/kanji candidates. Without this, raw pinyin letters
    // get typed straight into the shell on CJK input methods.
    mobileInput.addEventListener('compositionstart', () => { composing = true; stopRepeat(); });
    mobileInput.addEventListener('compositionend', (e) => {
      composing = false;
      // A few Android IMEs clear the textarea before this event; fall back to
      // the committed data so the chosen characters aren't lost.
      if (!mobileInput.value && e && e.data) mobileInput.value = e.data;
      flushInput();
      // Layout was frozen during composition — catch up now.
      scheduleFit();
    });
    mobileInput.addEventListener('keyup', (e) => { if (e.key === 'Backspace') stopRepeat(); });

    // ---- Desktop / hardware-keyboard IME guard ----
    // xterm owns its own hidden textarea and CompositionHelper. On
    // macOS/iPadOS, switching the input source (Caps Lock / Ctrl+Space) while
    // a composition is open can drop the compositionend event; xterm's
    // internal _isComposing flag then stays true. Every later keydown is
    // treated as composition text: Latin letters fall straight through to the
    // shell and CJK candidates never appear — it looks like the IME is stuck
    // in English and cannot switch back to Chinese.
    //
    // We can't patch the vendored bundle, but the helper is a plain property
    // on the core terminal instance. A capture-phase keydown runs before
    // xterm's own handler: if the DOM says this key is not part of a
    // composition (isComposing / keyCode 229 / key "Process") while xterm
    // still thinks it is, the flag is stale — clear it so the key and the IME
    // hotkey behave normally again.
    //
    // Clearing the flag alone isn't always enough: WebKit's IME input context
    // can stay "busy" too, which is why the OS-level Caps Lock (中英切换)
    // keeps failing afterwards. Bouncing focus on the textarea makes WebKit
    // rebuild that context, so the next Chinese composition starts cleanly.
    function guardTerminalIme(t) {
      const ta = t && t.textarea;
      if (!ta || ta.__mytermImeGuard) return;
      ta.__mytermImeGuard = true;
      const helper = () => {
        const core = t._core || t;
        return core && core._compositionHelper;
      };
      function resetStale(ch) {
        ch._isComposing = false;
        try {
          if (ch._compositionView) {
            ch._compositionView.textContent = '';
            ch._compositionView.classList.remove('active');
          }
        } catch (_) {}
      }
      function rebuildContext() {
        setTimeout(() => {
          if (document.activeElement !== ta) return;
          try { ta.blur(); ta.focus(); } catch (_) {}
        }, 0);
      }
      ta.addEventListener('keydown', (e) => {
        // Caps Lock is the Apple 中英 switch. Check after the IME has acted:
        // if xterm still believes a composition is open, repair both states.
        if (e.key === 'CapsLock') {
          setTimeout(() => {
            const ch = helper();
            if (ch && ch._isComposing) { resetStale(ch); rebuildContext(); }
          }, 0);
          return;
        }
        const ch = helper();
        if (!ch || !ch._isComposing) return;
        if (e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
        resetStale(ch);
        rebuildContext();
      }, true);
    }

    // ---- Accessory key bar (mobile) ----
    // The soft keyboard's Backspace doesn't fire reliable keydown repeats on
    // iOS, so long-press delete only dropped one char. These buttons are
    // driven by pointer events we fully control, so ⌫ can repeat on hold.
    // Using <div> (not <button>) keeps focus on the hidden input so the
    // keyboard stays up.
    const KEYMAP = {
      BS: '\x7f', UP: '\x1b[A', DOWN: '\x1b[B', LEFT: '\x1b[D',
      RIGHT: '\x1b[C', TAB: '\t', ESC: '\x1b', CTRLC: '\x03', CTRLO: '\x0f',
    };
    function sendKey(seq) {
      if (shareMode) return;
      const w = activeWs();
      if (w) w.send(JSON.stringify({ type: 'data', data: seq }));
    }

    // Paste through xterm so bracketed-paste mode is honoured: a shell with
    // readline then shows multi-line pastes for editing instead of executing
    // every line. xterm normalises CRLF and adds the 200~/201~ markers when
    // the app enabled the mode.
    function pasteText(text) {
      if (shareMode || !text) return;
      const normalized = String(text).replace(/\r\n/g, '\n');
      const w = activeWs();
      if (!w) {
        // Socket still opening — queue the bytes and send on open.
        const data = normalized.replace(/\n/g, '\r');
        if (currentSession) pendingInput.set(currentSession, (pendingInput.get(currentSession) || '') + data);
        return;
      }
      if (term && typeof term.paste === 'function') {
        term.paste(normalized);
      } else {
        w.send(JSON.stringify({ type: 'data', data: normalized.replace(/\n/g, '\r') }));
      }
    }

    // Fire `notches` synthetic wheel events at the active terminal. When the
    // app has mouse reporting on, xterm encodes them as SGR mouse reports
    // (Claude Code fullscreen, tmux, …); otherwise it scrolls its viewport
    // or translates them to arrow keys in the alternate buffer.
    function wheelToApp(dir, notches = 1) {
      if (!term) return false;
      const screen = (term.element && term.element.querySelector('.xterm-screen'))
        || $('terminal').querySelector('.term-pane.active .xterm-screen');
      if (!screen) return false;
      const rect = screen.getBoundingClientRect();
      const cellH = term.rows ? rect.height / term.rows : 16;
      let wheelEv = null;
      try {
        wheelEv = new WheelEvent('wheel', {
          deltaY: dir * cellH * 3,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          bubbles: true, cancelable: true,
        });
      } catch (_) { /* environment without WheelEvent constructor */ }
      if (!wheelEv) return false;
      for (let i = 0; i < notches; i++) screen.dispatchEvent(wheelEv);
      return true;
    }

    // Scroll the terminal one page in `dir` (-1 = up, 1 = down). The main
    // screen always lives in xterm's scrollback, so page that directly — even
    // when the app enabled mouse reporting (classic Claude Code does), which
    // otherwise swallowed the wheel events and made 下翻/上翻 appear dead.
    // Only the alternate screen (vim, less, fullscreen TUIs) owns its own
    // scrollback: send wheel notches when mouse reporting is on, PageUp/Down
    // otherwise.
    function scrollTermPage(dir) {
      if (!term) return;
      const buf = term.buffer && term.buffer.active;
      if (!buf || buf.type === 'normal') { term.scrollPages(dir); return; }
      const mode = (term.modes && term.modes.mouseTrackingMode) || 'none';
      if (mode !== 'none' && wheelToApp(dir, 6)) return;
      sendKey(dir < 0 ? '\x1b[5~' : '\x1b[6~');
    }

    // Floating "jump to bottom" pill, shown while the active terminal is
    // scrolled up. Reading the buffer position (not the DOM) keeps it correct
    // under native momentum scrolling too.
    function updateJumpBottom(entry) {
      if (!jumpBottom) return;
      let show = false;
      if (entry && entry.term && entry.id === currentSession) {
        const buf = entry.term.buffer && entry.term.buffer.active;
        show = !!(buf && buf.type === 'normal' && buf.viewportY < buf.baseY);
      }
      jumpBottom.classList.toggle('visible', show);
    }
    if (jumpBottom) {
      // preventDefault on pointerdown keeps focus on the hidden input (the
      // soft keyboard must not close just because you scrolled back down).
      jumpBottom.addEventListener('pointerdown', (e) => e.preventDefault());
      jumpBottom.addEventListener('click', (e) => {
        e.preventDefault();
        if (term) { try { term.scrollToBottom(); } catch (_) {} }
        updateJumpBottom(activeEntry());
      });
    }

    // ---- Claude status / history drawer (right side) ----
    // Context usage comes from the statusline hook (server /cc/ingest) or
    // from parsing the transcript on disk. History lists transcript files
    // for the session's cwd and can resume one via `claude --resume <id>`.
    let ccOpen = false, ccPollTimer = null, ccPolling = false;
    // Which sidebar tab is showing (status / history / system / config /
    // files), and which collapsible sections inside 状态 are expanded.
    let ccPane = 'status';
    const CC_PANES = ['status', 'history', 'chat', 'system', 'config', 'files'];
    try {
      const v = localStorage.getItem('myterm-cc-pane');
      if (v && CC_PANES.includes(v)) ccPane = v;
    } catch (_) {}
    const ccSectionOpen = new Set();
    const ccSectionClosed = new Set();
    try {
      const saved = JSON.parse(localStorage.getItem('myterm-cc-sections') || '[]');
      if (Array.isArray(saved)) for (const k of saved) ccSectionOpen.add(String(k));
      const closed = JSON.parse(localStorage.getItem('myterm-cc-sections-closed') || '[]');
      if (Array.isArray(closed)) for (const k of closed) ccSectionClosed.add(String(k));
    } catch (_) {}
    const ccCache = new Map();               // session id -> /cc/status result
    let ccHistory = null, ccHistoryFor = null, ccHistoryAt = 0;
    let ccMsgs = null, ccMsgsFor = null, ccMsgsAt = 0, ccMsgsLoading = false, ccChatActive = -1;
    let ccSys = null;                        // latest /system snapshot
    let ccConfig = null, ccConfigFor = null, ccConfigAt = 0; // /cc/config snapshot
    let shareMode = false;                   // read-only share viewer
    let notifyEnabled = false;
    try { notifyEnabled = localStorage.getItem('myterm-notify') === '1'; } catch (_) {}
    let audioCtx = null;
    let titleBlinkTimer = null;

    function beep() {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.12, audioCtx.currentTime + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.18);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(); o.stop(audioCtx.currentTime + 0.2);
      } catch (_) {}
    }
    function blinkTitle(text) {
      if (titleBlinkTimer) return;
      let on = false;
      titleBlinkTimer = setInterval(() => {
        on = !on;
        document.title = on ? '● ' + text : 'myterm';
      }, 900);
    }
    function stopBlinkTitle() {
      if (!titleBlinkTimer) return;
      clearInterval(titleBlinkTimer); titleBlinkTimer = null;
      document.title = 'myterm';
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) stopBlinkTitle(); });
    // A visible-but-unfocused window never fires visibilitychange on return.
    window.addEventListener('focus', stopBlinkTitle);

    // Completion notification. Fires when the app is not in the foreground —
    // hidden tab *or* a visible-but-unfocused window (switching to another
    // app doesn't set document.hidden). A focused terminal already shows the
    // result, so it stays quiet there. Enabled from the 状态 → 快捷指令
    // "通知" toggle, which also asks for Notification permission.
    function notifyDone(name, sessionId) {
      if (!notifyEnabled || (!document.hidden && document.hasFocus())) return;
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const opts = {
          body: name + ' 的任务已结束',
          tag: 'myterm-done', renotify: true,
          data: { session: sessionId || null },
        };
        try {
          if (navigator.serviceWorker && navigator.serviceWorker.ready) {
            // Android Chrome (and iOS PWAs) require notifications from the SW
            // registration; clicking one focuses the page via sw.js below.
            navigator.serviceWorker.ready
              .then((reg) => reg.showNotification('Claude Code 已完成', opts))
              .catch(() => { try { new Notification('Claude Code 已完成', opts); } catch (_) {} });
          } else {
            const n = new Notification('Claude Code 已完成', opts);
            n.onclick = () => {
              window.focus();
              if (sessionId && sessions.has(sessionId)) switchSession(sessionId);
              n.close();
            };
          }
        } catch (_) {}
      }
      beep();
      blinkTitle(name + ' 完成');
    }

    async function toggleNotify() {
      // Notifications need a secure context. myterm is served over plain HTTP,
      // so localhost is fine but a LAN IP / http:// hostname is not: the
      // browser reports Notification.permission as "denied" no matter what
      // the user clicks. Say so instead of a generic denial.
      if (!window.isSecureContext) {
        showToast('通知需要 HTTPS 或 localhost 访问；当前是 HTTP 非本地地址，浏览器已禁用');
        return;
      }
      if (!('Notification' in window)) { showToast('浏览器不支持桌面通知'); return; }
      const isiOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      if (isiOS && !(navigator.standalone ||
        (window.matchMedia && matchMedia('(display-mode: standalone)').matches))) {
        showToast('iOS/iPadOS 需先「添加到主屏幕」，从主屏幕打开后才能通知');
        return;
      }
      if (notifyEnabled) {
        notifyEnabled = false;
        try { localStorage.setItem('myterm-notify', '0'); } catch (_) {}
        showToast('已关闭完成通知');
      } else {
        // A previously blocked site is remembered: requestPermission() no
        // longer prompts, so point the user at the site settings instead.
        if (Notification.permission === 'denied') {
          showToast('通知已被浏览器阻止：请在地址栏左侧的站点设置中允许通知后刷新');
          return;
        }
        const perm = Notification.permission === 'granted'
          ? 'granted' : await Notification.requestPermission();
        if (perm !== 'granted') {
          showToast(perm === 'denied'
            ? '通知被拒绝：请在站点设置中允许后刷新重试'
            : '通知权限未授予');
          return;
        }
        notifyEnabled = true;
        try { localStorage.setItem('myterm-notify', '1'); } catch (_) {}
        beep();
        showToast('已开启完成通知');
      }
      scheduleCcPoll(50);
      if (ccOpen) renderCcStatus(ccCache.get(currentSession));
    }

    async function shareCurrentSession() {
      if (!currentSession || shareMode) return;
      try {
        const r = await fetch(`/share?session=${encodeURIComponent(currentSession)}`, {
          method: 'POST', headers: { 'X-Myterm-Token': currentToken },
        });
        if (!r.ok) { showToast('生成分享链接失败'); return; }
        const j = await r.json();
        copyText(`${location.origin}${location.pathname}?share=${j.token}`);
        showToast('只读链接已复制（24 小时内有效）');
      } catch (_) { showToast('生成分享链接失败'); }
    }

    function ccEl(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    function ccBtnFor(label, fn) {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', fn);
      return b;
    }
    function fmtTok(n) {
      if (n == null || !Number.isFinite(n)) return '—';
      if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
      return String(Math.round(n));
    }
    function fmtDur(ms) {
      if (ms == null || !Number.isFinite(ms)) return null;
      let s = Math.max(0, Math.round(ms / 1000));
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60); s %= 60;
      if (m < 60) return m + 'm' + (s ? ' ' + s + 's' : '');
      const h = Math.floor(m / 60);
      return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
    }
    function fmtBytes(n) {
      if (n == null || !Number.isFinite(n)) return '—';
      const u = ['B', 'K', 'M', 'G', 'T'];
      let i = 0, v = n;
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
      return (i === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)) + u[i];
    }
    // Reset timestamps from the statusline are Unix epoch *seconds*.
    function fmtReset(epochSec) {
      if (epochSec == null || !Number.isFinite(epochSec)) return '';
      const ms = epochSec * 1000 - Date.now();
      if (ms <= 0) return '已重置';
      const s = Math.round(ms / 1000);
      if (s >= 86400) {
        const d = Math.floor(s / 86400);
        const h = Math.floor((s % 86400) / 3600);
        return `${d}天${h ? h + '小时' : ''} 后重置`;
      }
      return fmtDur(ms) + ' 后重置';
    }
    // /context category name → stacked-bar colour class.
    function ccCatClass(name) {
      switch (name) {
        case 'System prompt': return 'sys';
        case 'System tools': return 'tools';
        case 'Skills': return 'skills';
        case 'Messages': return 'msg';
        case 'Free space': return 'free';
        default: return 'buf';
      }
    }
    function ccSysBar(label, pct, text) {
      const row = ccEl('div', 'cc-sys-row');
      row.appendChild(ccEl('span', 'lbl', label));
      const bar = ccEl('div', 'cc-sys-bar');
      const fill = ccEl('div', 'cc-sys-fill');
      const p = Math.max(0, Math.min(100, pct || 0));
      fill.style.width = p + '%';
      if (p > 85) fill.classList.add('high');
      else if (p > 65) fill.classList.add('warn');
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(ccEl('span', 'cc-sys-val', text));
      return row;
    }
    function ccRowEl(k, v) {
      const r = ccEl('div', 'cc-row');
      r.appendChild(ccEl('span', 'cc-k', k));
      r.appendChild(ccEl('span', 'cc-v', v == null ? '—' : v));
      return r;
    }
    function ccCopyRow(k, v) {
      const r = ccRowEl(k, v);
      const val = r.querySelector('.cc-v');
      val.classList.add('cc-path');
      val.title = '点击复制';
      val.addEventListener('click', () => copyText(v));
      return r;
    }
    // Stacked composition bar; segments with no value are skipped.
    function ccStackEl(segs, total) {
      const bar = ccEl('div', 'cc-stack');
      for (const [cls, label, val] of segs) {
        if (!val || val <= 0) continue;
        const s = ccEl('div', 'cc-seg ' + cls);
        s.style.width = (val / total * 100) + '%';
        s.title = `${label}: ${fmtTok(val)}`;
        bar.appendChild(s);
      }
      return bar;
    }
    function ccLegendEl(segs, total) {
      const legend = ccEl('div', 'cc-legend');
      for (const [cls, label, val] of segs) {
        if (val == null || val <= 0) continue;
        const item = ccEl('span');
        item.appendChild(ccEl('i', cls));
        const pct = total ? (val / total * 100) : 0;
        item.appendChild(document.createTextNode(`${label} ${fmtTok(val)} (${pct.toFixed(1)}%)`));
        legend.appendChild(item);
      }
      return legend;
    }
    // A titled, click-to-expand section. Expanded state is keyed and persisted
    // so the 5s status re-render doesn't collapse what the user opened.
    // defaultOpen sections stay open until explicitly collapsed.
    function ccSection(parent, key, title, defaultOpen = false) {
      const wrap = ccEl('div', 'cc-collapse');
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'cc-collapse-head';
      const open = defaultOpen ? !ccSectionClosed.has(key) : ccSectionOpen.has(key);
      const caret = ccEl('span', 'cc-caret', open ? '▾' : '▸');
      head.appendChild(caret);
      head.appendChild(document.createTextNode(title));
      const body = ccEl('div', 'cc-collapse-body');
      body.style.display = open ? '' : 'none';
      head.addEventListener('click', () => {
        const next = !(defaultOpen ? !ccSectionClosed.has(key) : ccSectionOpen.has(key));
        if (defaultOpen) {
          if (next) ccSectionClosed.delete(key); else ccSectionClosed.add(key);
          try { localStorage.setItem('myterm-cc-sections-closed', JSON.stringify([...ccSectionClosed])); } catch (_) {}
        } else {
          if (next) ccSectionOpen.add(key); else ccSectionOpen.delete(key);
          try { localStorage.setItem('myterm-cc-sections', JSON.stringify([...ccSectionOpen])); } catch (_) {}
        }
        body.style.display = next ? '' : 'none';
        caret.textContent = next ? '▾' : '▸';
      });
      wrap.appendChild(head);
      wrap.appendChild(body);
      parent.appendChild(wrap);
      return body;
    }

    async function ccFetch(path) {
      if (!currentToken) return null;
      try {
        const r = await fetch(path, { headers: { 'X-Myterm-Token': currentToken } });
        if (!r.ok) return null;
        return await r.json();
      } catch (_) { return null; }
    }

    function scheduleCcPoll(delay = 5000) {
      if (!ccOpen && !notifyEnabled) return;
      if (ccPollTimer) clearTimeout(ccPollTimer);
      ccPollTimer = setTimeout(pollCc, delay);
    }

    async function loadCcHistory(force) {
      if (!currentSession) return;
      if (!force && ccHistoryFor === currentSession && Date.now() - ccHistoryAt < 15000) return;
      const h = await ccFetch(`/cc/history?session=${encodeURIComponent(currentSession)}&limit=20`);
      if (!ccOpen) return;
      if (h) { ccHistory = h; ccHistoryFor = currentSession; ccHistoryAt = Date.now(); }
    }

    async function pollCc() {
      if (ccPollTimer) { clearTimeout(ccPollTimer); ccPollTimer = null; }
      if (shareMode || (!ccOpen && !notifyEnabled) || !currentSession || ccPolling) return;
      ccPolling = true;
      try {
        if (ccOpen) await loadCcHistory(false);
        const ids = Array.from(terminals.keys());
        const results = await Promise.all(ids.map(async (id) => {
          const st = await ccFetch(`/cc/status?session=${encodeURIComponent(id)}`);
          return [id, st];
        }));
        for (const [id, st] of results) {
          if (!st) continue;
          ccCache.set(id, st);
          const entry = terminals.get(id);
          if (entry) {
            entry.ccDetected = !!st.detected;
            if (st.detected && !entry.isClaude) {
              entry.isClaude = true;
            }
            const prev = entry.ccState;
            if (st.state) entry.ccState = st.state;
            // Status polling is a backup signal for "turn finished while in a
            // background tab"; live-output activity normally catches it first.
            if (prev === 'working' && st.state !== 'working' && entry.isClaude) {
              if (id !== currentSession) {
                entry.unread = true;
                updateTabsThrottled();
              }
              const meta = sessions.get(id) || { id };
              notifyDone(displayName(meta), id);
            }
          }
        }
        if (ccOpen) {
          const sys = await ccFetch('/system');
          if (sys) ccSys = sys;
          // Only the visible tab needs re-rendering; hidden ones refresh when
          // switched to (setCcPane).
          if (ccPane === 'status') { renderCcStatus(ccCache.get(currentSession)); renderCcTabs(); }
          else if (ccPane === 'history') renderCcHistory();
          else if (ccPane === 'chat') {
            loadCcMessages(false).then((loaded) => { if (loaded && ccPane === 'chat') renderCcChat(); });
          }
          else if (ccPane === 'system') renderCcSystem();
          else if (ccPane === 'config' && ccConfigFor !== currentSession) {
            // Session switched while 配置 was open — reload for the new tab.
            renderCcConfig();
            loadCcConfig(false).then(() => { if (ccPane === 'config') renderCcConfig(); });
          }
        }
      } finally {
        ccPolling = false;
        scheduleCcPoll(5000);
      }
    }

    function renderCcStatus(st) {
      ccStatusEl.innerHTML = '';
      const card = ccEl('div', 'cc-card');
      if (!st || !st.detected) {
        card.appendChild(ccEl('div', 'cc-empty', '当前标签没有检测到 Claude Code。'));
        ccStatusEl.appendChild(card);
        return;
      }
      if (st.model) card.appendChild(ccRowEl('模型', st.model));

      const c = st.context;
      if (c && c.used != null) {
        const pct = c.percent == null ? 0 : Math.max(0, Math.min(100, c.percent));
        const bar = ccEl('div', 'cc-bar');
        const fill = ccEl('div', 'cc-fill');
        fill.style.width = pct + '%';
        if (pct > 75) fill.classList.add('high');
        else if (pct > 50) fill.classList.add('warn');
        bar.appendChild(fill);
        card.appendChild(bar);
        card.appendChild(ccEl('div', 'cc-pct',
          `${fmtTok(c.used)} / ${fmtTok(c.limit)} · ${pct.toFixed(1)}%`));
        // Cache hit rate belongs to the context occupancy picture: prefer the
        // statusline's own figure, else derive it from the latest request.
        let hit = null;
        if (st.promptCache && st.promptCache.hitRatio != null) {
          hit = st.promptCache.hitRatio * 100;
        } else {
          const prompt = (c.inputTokens || 0) + (c.cacheReadTokens || 0) + (c.cacheWriteTokens || 0);
          if (prompt > 0) hit = c.cacheReadTokens / prompt * 100;
        }
        if (hit != null) card.appendChild(ccRowEl('缓存命中率', hit.toFixed(1) + '%'));
        if (pct >= 80) {
          card.appendChild(ccEl('div', 'cc-warn-row', '上下文接近上限，建议执行 /compact 压缩'));
        }
      }

      // /context-style split. Prefer the exact categories parsed from a
      // /context run in this tab; fall back to the first-request estimate.
      const exact = st.contextBreakdown;
      if (exact && Array.isArray(exact.categories) && exact.categories.length) {
        const total = exact.limit || exact.categories.reduce((a, cat) => a + cat.tokens, 0);
        const segs = exact.categories.map(cat => [ccCatClass(cat.name), cat.name, cat.tokens]);
        const box = ccSection(card, 'breakdown', '上下文构成');
        box.appendChild(ccStackEl(segs, total));
        box.appendChild(ccLegendEl(segs, total));
        box.appendChild(ccEl('div', 'cc-mono', '来源：/context 输出'));
      } else if (c && c.used != null && c.limit && st.breakdown) {
        const b = st.breakdown;
        const segs = [];
        if (b.fixed != null) segs.push(['sys', '系统提示与工具', b.fixed]);
        if (b.messages != null) segs.push(['msg', '对话消息', b.messages]);
        segs.push(['free', '剩余空间', b.free]);
        const box = ccSection(card, 'breakdown', '上下文构成（估算）');
        box.appendChild(ccStackEl(segs, c.limit));
        box.appendChild(ccLegendEl(segs, c.limit));
        box.appendChild(ccEl('div', 'cc-mono', '点击下方「/context」获取精确构成'));
      }

      // Subscription rate limits (5h / weekly / spend), pushed by the status
      // line after the first API response.
      const rl = st.rateLimits;
      if (rl && (rl.fiveHour || rl.sevenDay || rl.spendLimit)) {
        const box = ccSection(card, 'ratelimit', '速率限制');
        const add = (label, w) => {
          if (!w || w.usedPercentage == null) return;
          const reset = fmtReset(w.resetsAt);
          box.appendChild(ccSysBar(label, w.usedPercentage,
            `${w.usedPercentage.toFixed(1)}%${reset ? ' · ' + reset : ''}`));
        };
        add('5 小时', rl.fiveHour);
        add('7 天', rl.sevenDay);
        add('花费', rl.spendLimit);
      }

      // Prompt-cache health from the status line (requests / misses / TTL).
      const pc = st.promptCache;
      if (pc && (pc.cachingObserved || pc.requests != null)) {
        const box = ccSection(card, 'cache', '提示缓存');
        if (pc.requests != null) box.appendChild(ccRowEl('请求', String(pc.requests)));
        if (pc.misses != null) box.appendChild(ccRowEl('未命中', String(pc.misses)));
        if (pc.expectedRebuilds != null) box.appendChild(ccRowEl('预期重建', String(pc.expectedRebuilds)));
        if (pc.cacheWriteTokens != null) box.appendChild(ccRowEl('缓存写入', fmtTok(pc.cacheWriteTokens)));
        box.appendChild(ccRowEl('状态', pc.warm ? '热' : '冷'));
        if (pc.ttl) box.appendChild(ccRowEl('TTL', pc.ttl));
        if (pc.expiresAt) box.appendChild(ccRowEl('过期', fmtReset(pc.expiresAt)));
        if (pc.lastMissCause && pc.lastMissCause.causes && pc.lastMissCause.causes.length) {
          box.appendChild(ccRowEl('最近未命中', pc.lastMissCause.causes.join(', ')));
        }
      }

      // TodoWrite task list (latest snapshot in the transcript).
      const todos = st.todos;
      if (Array.isArray(todos) && todos.length) {
        const done = todos.filter(t => t.status === 'completed').length;
        const box = ccSection(card, 'todos', `待办（${done}/${todos.length}）`);
        const list = ccEl('div', 'cc-todos');
        for (const t of todos) {
          const row = ccEl('div', 'cc-todo ' + (t.status || 'pending'));
          row.appendChild(ccEl('span', 'cc-todo-icon',
            t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'));
          row.appendChild(ccEl('span', 'cc-todo-text', t.content));
          list.appendChild(row);
        }
        box.appendChild(list);
      }

      // Tool-call counts for this session (parsed from the transcript).
      const tu = st.toolUsage;
      if (tu && Array.isArray(tu.tools) && tu.tools.length) {
        const box = ccSection(card, 'tools',
          `工具调用（${tu.total} 次${tu.truncated ? '，仅近段' : ''}）`);
        const grid = ccEl('div', 'cc-toolgrid');
        for (const t of tu.tools) {
          const row = ccEl('div', 'cc-toolrow');
          row.appendChild(ccEl('span', 'cc-toolname', t.name));
          row.appendChild(ccEl('span', 'cc-toolcount', String(t.count)));
          grid.appendChild(row);
        }
        box.appendChild(grid);
      }

      const stat = ccEl('div', 'cc-row');
      stat.appendChild(ccEl('span', 'cc-dot' + (st.state === 'working' ? ' busy' : ' on')));
      stat.appendChild(ccEl('span', 'cc-v', st.state === 'working' ? '工作中' : '空闲'));
      if (st.costUsd != null) stat.appendChild(ccEl('span', 'cc-pct', `$${st.costUsd.toFixed(4)}`));
      card.appendChild(stat);

      const info = [];
      if (st.sessionName) info.push(['会话名', st.sessionName]);
      if (st.version) info.push(['版本', st.version]);
      if (st.gitBranch) info.push(['分支', st.gitBranch]);
      if (st.cost && st.cost.durationMs != null) info.push(['时长', fmtDur(st.cost.durationMs)]);
      if (st.cost && st.cost.apiDurationMs != null) info.push(['API 时长', fmtDur(st.cost.apiDurationMs)]);
      if (st.cost && (st.cost.linesAdded != null || st.cost.linesRemoved != null)) {
        info.push(['代码增删', `+${st.cost.linesAdded || 0} / -${st.cost.linesRemoved || 0}`]);
      }
      if (st.workspace && st.workspace.repo && (st.workspace.repo.owner || st.workspace.repo.name)) {
        info.push(['仓库', [st.workspace.repo.owner, st.workspace.repo.name].filter(Boolean).join('/')]);
      }
      if (st.pr && st.pr.number) {
        info.push(['PR', `#${st.pr.number}${st.pr.reviewState ? ' · ' + st.pr.reviewState : ''}`]);
      }
      if (st.effort) info.push(['effort', st.effort]);
      if (st.thinking != null) info.push(['思考', st.thinking ? '开' : '关']);
      if (st.outputStyle && st.outputStyle !== 'default') info.push(['输出风格', st.outputStyle]);
      if (info.length || st.cwd || st.sessionId || st.transcriptPath) {
        const box = ccSection(card, 'info', '会话信息');
        for (const [k, v] of info) box.appendChild(ccRowEl(k, v));
        if (st.cwd) box.appendChild(ccCopyRow('目录', st.cwd));
        if (st.transcriptPath) box.appendChild(ccCopyRow('transcript', st.transcriptPath));
        if (st.sessionId) box.appendChild(ccCopyRow('会话 ID', st.sessionId));
      }

      // All quick commands live behind one 快捷指令 entry (collapsed by
      // default) instead of a wall of buttons.
      if (!shareMode) {
        const box = ccSection(card, 'actions', '快捷指令');
        const acts = ccEl('div', 'cc-actions');
        acts.appendChild(ccBtnFor('记录', () => sendKey('\x0f')));
        acts.appendChild(ccBtnFor('上翻', () => scrollTermPage(-1)));
        acts.appendChild(ccBtnFor('下翻', () => scrollTermPage(1)));
        acts.appendChild(ccBtnFor('/context', () => sendKey('/context\r')));
        acts.appendChild(ccBtnFor('/compact', () =>
          askConfirm('压缩当前 Claude 上下文？', () => sendKey('/compact\r'))));
        acts.appendChild(ccBtnFor('/clear', () =>
          askConfirm('清空当前 Claude 会话？对话历史将丢失。', () => sendKey('/clear\r'))));
        acts.appendChild(ccBtnFor('/model', () => sendKey('/model\r')));
        acts.appendChild(ccBtnFor(notifyEnabled ? '通知：开' : '通知：关', toggleNotify));
        if (st.sessionId) {
          acts.appendChild(ccBtnFor('复制恢复命令', () => copyText(`claude --resume ${st.sessionId}`)));
          acts.appendChild(ccBtnFor('分享只读链接', shareCurrentSession));
        }
        box.appendChild(acts);
      }
      ccStatusEl.appendChild(card);
    }

    // System / ops tab: host resource usage plus a few myterm-specific
    // figures (process RSS, live sessions, connected clients).
    function renderCcSystem() {
      ccSystemEl.innerHTML = '';
      if (!ccSys) {
        ccSystemEl.appendChild(ccEl('div', 'cc-empty', '加载中…'));
        return;
      }
      const card = ccEl('div', 'cc-card');
      const sys = ccEl('div', 'cc-sys');
      const cpu = ccSys.cpu || {};
      const cores = Math.max(1, cpu.cores || 1);
      if (cpu.pct != null) {
        sys.appendChild(ccSysBar('CPU', cpu.pct, `${cpu.pct.toFixed(1)}% · ${cores}核`));
      } else if (cpu.load != null) {
        sys.appendChild(ccSysBar('CPU', Math.min(100, cpu.load / cores * 100), `负载 ${cpu.load}`));
      }
      if (cpu.load1 != null) {
        sys.appendChild(ccRowEl('负载', `${cpu.load1} / ${cpu.load5} / ${cpu.load15}`));
      }
      const mem = ccSys.mem || {};
      if (mem.total) {
        sys.appendChild(ccSysBar('内存', mem.used / mem.total * 100,
          `${fmtBytes(mem.used)}/${fmtBytes(mem.total)}`));
        sys.appendChild(ccRowEl('可用', fmtBytes(mem.available != null ? mem.available : mem.free)));
      }
      if (mem.swapTotal) {
        sys.appendChild(ccSysBar('交换', mem.swapUsed / mem.swapTotal * 100,
          `${fmtBytes(mem.swapUsed)}/${fmtBytes(mem.swapTotal)}`));
      }
      const disks = Array.isArray(ccSys.disks) && ccSys.disks.length
        ? ccSys.disks
        : (ccSys.disk && ccSys.disk.total ? [Object.assign({ mount: '/' }, ccSys.disk)] : []);
      for (const d of disks) {
        const pct = d.used / d.total * 100;
        const row = ccSysBar(d.mount || '磁盘', pct,
          `${fmtBytes(d.used)}/${fmtBytes(d.total)}`);
        if (d.mount) {
          row.title = (d.device ? d.device + ' · ' + d.mount : d.mount) +
            ` · ${pct.toFixed(0)}%`;
        }
        sys.appendChild(row);
      }
      card.appendChild(sys);

      const box = ccSection(card, 'sysinfo', '主机与服务');
      if (ccSys.hostname) box.appendChild(ccRowEl('主机', ccSys.hostname));
      if (ccSys.platform) box.appendChild(ccRowEl('系统', ccSys.platform));
      if (ccSys.node) box.appendChild(ccRowEl('Node', ccSys.node));
      if (ccSys.uptime != null) box.appendChild(ccRowEl('开机', fmtDur(ccSys.uptime * 1000)));
      if (ccSys.procUptime != null) box.appendChild(ccRowEl('服务', fmtDur(ccSys.procUptime * 1000)));
      if (ccSys.sessions) {
        box.appendChild(ccRowEl('终端', `${ccSys.sessions.live} 活动 / ${ccSys.sessions.total} 总计`));
        box.appendChild(ccRowEl('连接', `${ccSys.sessions.clients} 个客户端`));
      }
      if (ccSys.proc) {
        box.appendChild(ccRowEl('进程', `PID ${ccSys.proc.pid} · RSS ${fmtBytes(ccSys.proc.rss)}`));
        if (ccSys.proc.heapTotal) {
          box.appendChild(ccRowEl('堆内存', `${fmtBytes(ccSys.proc.heapUsed)}/${fmtBytes(ccSys.proc.heapTotal)}`));
        }
      }

      // Per-core utilisation grid.
      const coresPct = cpu.coresPct || [];
      if (coresPct.length) {
        const grid = ccEl('div', 'cc-coregrid');
        coresPct.forEach((p, i) => {
          const cell = ccEl('div', 'cc-core');
          cell.appendChild(ccEl('span', 'cc-core-lbl', String(i)));
          const bar = ccEl('div', 'cc-core-bar');
          const fill = ccEl('div', 'cc-core-fill');
          const v = Math.max(0, Math.min(100, p || 0));
          fill.style.width = v + '%';
          if (v > 85) fill.classList.add('high');
          else if (v > 65) fill.classList.add('warn');
          bar.appendChild(fill);
          cell.appendChild(bar);
          cell.title = `核心 ${i}: ${v.toFixed(1)}%`;
          grid.appendChild(cell);
        });
        ccSection(card, 'cores', '每核 CPU（%）').appendChild(grid);
      }

      // Network / disk throughput.
      if (ccSys.net || ccSys.diskIo) {
        const io = ccSection(card, 'netio', '网络与磁盘 I/O');
        if (ccSys.net) {
          io.appendChild(ccRowEl('网络 ↓', fmtBytes(ccSys.net.rxRate) + '/s'));
          io.appendChild(ccRowEl('网络 ↑', fmtBytes(ccSys.net.txRate) + '/s'));
        }
        if (ccSys.diskIo) {
          io.appendChild(ccRowEl('磁盘读', fmtBytes(ccSys.diskIo.readRate) + '/s'));
          io.appendChild(ccRowEl('磁盘写', fmtBytes(ccSys.diskIo.writeRate) + '/s'));
        }
      }

      // Git status of the active terminal's cwd.
      const st = ccCache.get(currentSession);
      const git = st && st.git;
      if (git) {
        const g = ccSection(card, 'git', 'Git（当前目录）');
        g.appendChild(ccRowEl('分支', git.branch || '—'));
        if (git.ahead || git.behind) {
          g.appendChild(ccRowEl('同步', `↑${git.ahead || 0} ↓${git.behind || 0}`));
        }
        g.appendChild(ccRowEl('未提交', git.dirty ? `${git.dirty} 个文件` : '干净'));
        if (git.dirty) {
          g.appendChild(ccRowEl('暂存/修改/未跟踪',
            `${git.staged} / ${git.unstaged} / ${git.untracked}`));
        }
      }

      // Top processes by CPU and by resident memory.
      const top = ccSys.top;
      if (top) {
        const procRow = (p, val) => {
          const row = ccEl('div', 'cc-procrow');
          row.appendChild(ccEl('span', 'cc-procname', p.comm));
          row.appendChild(ccEl('span', 'cc-procval', val));
          row.title = p.cmd || p.comm;
          return row;
        };
        if (Array.isArray(top.byCpu) && top.byCpu.length) {
          const t = ccSection(card, 'topcpu', 'CPU 占用 Top');
          for (const p of top.byCpu) t.appendChild(procRow(p, p.cpu.toFixed(1) + '%'));
        }
        if (Array.isArray(top.byMem) && top.byMem.length) {
          const t = ccSection(card, 'topmem', '内存占用 Top');
          for (const p of top.byMem) t.appendChild(procRow(p, fmtBytes(p.rss)));
        }
      }
      ccSystemEl.appendChild(card);
    }

    async function loadCcConfig(force) {
      if (!currentSession) return;
      if (!force && ccConfigFor === currentSession && Date.now() - ccConfigAt < 30000) return;
      const j = await ccFetch(`/cc/config?session=${encodeURIComponent(currentSession)}`);
      if (j) { ccConfig = j; ccConfigFor = currentSession; ccConfigAt = Date.now(); }
    }

    function cfgRow(name, desc, tag) {
      const row = ccEl('div', 'cc-cfgrow');
      const n = ccEl('div', 'cc-cfgname', name);
      if (tag) n.appendChild(ccEl('span', 'cc-tag', tag));
      row.appendChild(n);
      if (desc) row.appendChild(ccEl('div', 'cc-cfgdesc', desc));
      return row;
    }

    // 配置 tab: skills, MCP servers, custom commands, subagents, hooks,
    // permission counts and memory files for the active tab's cwd.
    function renderCcConfig() {
      ccConfigEl.innerHTML = '';
      if (!ccConfig || ccConfigFor !== currentSession) {
        ccConfigEl.appendChild(ccEl('div', 'cc-empty', '加载中…'));
        return;
      }
      const cfg = ccConfig;
      const card = ccEl('div', 'cc-card');

      const skills = cfg.skills || [];
      const skillsBox = ccSection(card, 'cfg-skills', `技能（${skills.length}）`, true);
      if (!skills.length) {
        skillsBox.appendChild(ccEl('div', 'cc-empty', '未发现技能（运行 /context 可从输出读取完整列表）'));
      }
      for (const s of skills) {
        skillsBox.appendChild(cfgRow(s.name,
          s.tokens != null ? `~${fmtTok(s.tokens)} tokens` : (s.description || ''), s.source));
      }

      const mcp = cfg.mcpServers || [];
      const mcpBox = ccSection(card, 'cfg-mcp', `MCP 服务器（${mcp.length}）`, true);
      if (!mcp.length) mcpBox.appendChild(ccEl('div', 'cc-empty', '未配置 MCP 服务器'));
      for (const m of mcp) {
        mcpBox.appendChild(cfgRow(m.name, m.command || m.url || '', m.type || m.source));
      }

      const cmds = cfg.commands || [];
      const cmdBox = ccSection(card, 'cfg-commands', `自定义命令（${cmds.length}）`, true);
      if (!cmds.length) {
        cmdBox.appendChild(ccEl('div', 'cc-empty', '未发现自定义命令（~/.claude/commands 或 .claude/commands）'));
      }
      for (const c of cmds) cmdBox.appendChild(cfgRow('/' + c.name, c.description, c.scope));

      const agents = cfg.agents || [];
      const agentBox = ccSection(card, 'cfg-agents', `子代理（${agents.length}）`, true);
      if (!agents.length) agentBox.appendChild(ccEl('div', 'cc-empty', '未发现子代理'));
      for (const a of agents) agentBox.appendChild(cfgRow(a.name, a.description, a.scope));

      const hooks = cfg.hooks || [];
      const hookBox = ccSection(card, 'cfg-hooks', `钩子（${hooks.length}）`, true);
      if (!hooks.length) hookBox.appendChild(ccEl('div', 'cc-empty', '未配置钩子'));
      for (const h of hooks) {
        hookBox.appendChild(cfgRow(
          h.event + (h.matcher ? ' · ' + h.matcher : ''),
          (h.commands || []).join('  |  '), h.scope));
      }

      const perms = cfg.permissions || {};
      const permBox = ccSection(card, 'cfg-perms', '权限', true);
      permBox.appendChild(ccRowEl('允许', String(perms.allow || 0)));
      permBox.appendChild(ccRowEl('拒绝', String(perms.deny || 0)));
      permBox.appendChild(ccRowEl('询问', String(perms.ask || 0)));
      if (perms.defaultMode) permBox.appendChild(ccRowEl('默认模式', perms.defaultMode));

      // Raw settings.json chain (user → project → managed), secrets redacted.
      const settings = cfg.settings || [];
      const setBox = ccSection(card, 'cfg-settings', `Claude 设置（${settings.length}）`, true);
      if (!settings.length) setBox.appendChild(ccEl('div', 'cc-empty', '未发现 settings.json'));
      for (const f of settings) {
        const wrap = ccEl('div', 'cc-setfile');
        const head = ccEl('div', 'cc-setfile-head');
        head.appendChild(ccEl('span', 'cc-tag', f.scope));
        head.appendChild(ccEl('span', 'cc-setfile-path', f.path));
        const copy = ccEl('button', 'cc-setfile-copy', '复制');
        copy.addEventListener('click', () => copyText(JSON.stringify(f.settings, null, 2)));
        head.appendChild(copy);
        wrap.appendChild(head);
        const pre = ccEl('pre', 'cc-json');
        pre.textContent = JSON.stringify(f.settings, null, 2);
        wrap.appendChild(pre);
        setBox.appendChild(wrap);
      }
      if (settings.length) {
        setBox.appendChild(ccEl('div', 'cc-mono', '敏感字段（key/token/secret 等）已自动打码'));
      }

      const mem = cfg.memoryFiles || [];
      const memBox = ccSection(card, 'cfg-mem', `记忆文件（${mem.length}）`, true);
      if (!mem.length) memBox.appendChild(ccEl('div', 'cc-empty', '未发现 CLAUDE.md / 记忆文件'));
      for (const f of mem) memBox.appendChild(cfgRow(f.scope, `${f.path} · ${fmtBytes(f.size)}`));

      ccConfigEl.appendChild(card);
    }

    function setCcPane(name) {
      if (!CC_PANES.includes(name)) name = 'status';
      ccPane = name;
      try { localStorage.setItem('myterm-cc-pane', name); } catch (_) {}
      for (const b of ccTabbar.querySelectorAll('.cc-tab')) {
        b.classList.toggle('active', b.dataset.pane === name);
      }
      for (const p of ccDrawer.querySelectorAll('.cc-pane')) {
        p.classList.toggle('active', p.dataset.pane === name);
      }
      // The files pane fills the whole drawer body, so drop the body's
      // padding/scroll shell there and retitle the drawer header.
      if (ccBody) ccBody.classList.toggle('fm-mode', name === 'files');
      if (ccTitle) ccTitle.textContent = name === 'files' ? '文件管理' : 'Claude Code';
      updateFilesBtn();
      if (ccOpen) {
        if (name === 'status') { renderCcStatus(ccCache.get(currentSession)); renderCcTabs(); }
        else if (name === 'history') { renderCcHistory(); loadCcHistory(true); }
        else if (name === 'chat') {
          if (ccMsgsFor !== currentSession) ccMsgs = null;
          renderCcChat();
          loadCcMessages(true).then(() => { if (ccPane === 'chat') renderCcChat(); });
        }
        else if (name === 'system') renderCcSystem();
        else if (name === 'files') loadFm(fmPathNow || '');
        else if (name === 'config') {
          renderCcConfig();
          loadCcConfig(false).then(() => { if (ccPane === 'config') renderCcConfig(); });
        }
        scheduleCcPoll(100);
      }
    }


    function renderCcTabs() {
      ccTabsEl.innerHTML = '';
      const list = orderedSessions();
      const titleEl = $('cc-tabs-title');
      if (titleEl) titleEl.textContent = `标签页（${list.length}）`;
      if (!list.length) {
        ccTabsEl.appendChild(ccEl('div', 'cc-empty', '无标签页'));
        return;
      }
      // Group by project (git root / cwd), preserving the user's tab order
      // within each group and the order in which projects first appear.
      const groups = [];
      const byKey = new Map();
      for (const s of list) {
        const key = s.project || s.cwd || '';
        let g = byKey.get(key);
        if (!g) {
          g = { key, label: s.projectLabel || key || '其他', items: [] };
          byKey.set(key, g);
          groups.push(g);
        }
        g.items.push(s);
      }
      const showHeaders = groups.length > 1;
      for (const g of groups) {
        if (showHeaders) {
          const head = ccEl('div', 'cc-group');
          head.appendChild(ccEl('span', 'cc-group-name', g.label));
          head.appendChild(ccEl('span', 'cc-group-count', String(g.items.length)));
          head.title = g.key || g.label;
          ccTabsEl.appendChild(head);
        }
        for (const s of g.items) {
          const st = ccCache.get(s.id);
          const entry = terminals.get(s.id);
          const row = ccEl('div', 'cc-tabrow' + (s.id === currentSession ? ' active' : ''));
          row.appendChild(ccEl('span', 'cc-dot' +
            (entry && entry.working ? ' busy' : (st && st.detected ? ' on' : ''))));
          row.appendChild(ccEl('span', 'grow', displayName(s)));
          const pct = st && st.context && st.context.percent != null
            ? st.context.percent.toFixed(1) + '%' : '';
          row.appendChild(ccEl('span', 'cc-ctx', pct));
          row.addEventListener('click', () => {
            if (s.id !== currentSession) switchSession(s.id);
            if (isMobile()) closeCcDrawer();
            else scheduleCcPoll(100);
          });
          ccTabsEl.appendChild(row);
        }
      }
    }

    function renderCcHistory() {
      ccHistoryEl.innerHTML = '';
      if (!ccHistory) {
        ccHistoryEl.appendChild(ccEl('div', 'cc-empty', '加载中…'));
        return;
      }
      const q = ((ccHistSearch && ccHistSearch.value) || '').trim().toLowerCase();
      const all = ccHistory.entries || [];
      if (!all.length) {
        ccHistoryEl.appendChild(ccEl('div', 'cc-empty',
          '没有会话记录。需要 transcript 保存开启（重启 myterm 后应自动生效）。'));
        return;
      }
      const entries = q
        ? all.filter(h =>
            (h.title || '').toLowerCase().includes(q) || h.id.toLowerCase().includes(q))
        : all;
      if (!entries.length) {
        ccHistoryEl.appendChild(ccEl('div', 'cc-empty', '没有匹配的会话记录。'));
        return;
      }
      for (const h of entries) {
        const box = ccEl('div', 'cc-hist' + (h.current ? ' current' : ''));
        box.appendChild(ccEl('div', 'cc-hist-title', h.title || '（无标题）'));
        const meta = ccEl('div', 'cc-hist-meta');
        meta.appendChild(ccEl('span', null, fmtTime(h.mtime)));
        if (h.messages != null) meta.appendChild(ccEl('span', null, `${h.messages} 条消息`));
        if (h.contextUsed != null) meta.appendChild(ccEl('span', null, `ctx ${fmtTok(h.contextUsed)}`));
        box.appendChild(meta);
        const acts = ccEl('div', 'cc-hist-actions');
        acts.appendChild(ccBtnFor('当前标签恢复', () => resumeHistory(h, false)));
        acts.appendChild(ccBtnFor('新标签恢复', () => resumeHistory(h, true)));
        acts.appendChild(ccBtnFor('复制命令', () => copyText(`claude --resume ${h.id}`)));
        const del = ccBtnFor('删除', () => askConfirm(
          `删除会话记录「${h.title || h.id}」？此操作不可恢复。`,
          () => deleteCcHistory(h.id)));
        del.classList.add('cc-hist-del');
        acts.appendChild(del);
        box.appendChild(acts);
        ccHistoryEl.appendChild(box);
      }
    }

    async function deleteCcHistory(id) {
      if (!currentSession) return;
      try {
        const r = await fetch(
          `/cc/history?id=${encodeURIComponent(id)}&session=${encodeURIComponent(currentSession)}`,
          { method: 'DELETE', headers: { 'X-Myterm-Token': currentToken } });
        if (!r.ok) { showToast('删除失败'); return; }
        ccHistoryFor = null;
        await loadCcHistory(true);
        renderCcHistory();
        showToast('已删除会话记录');
      } catch (_) { showToast('删除失败'); }
    }

    if (ccHistSearch) ccHistSearch.addEventListener('input', renderCcHistory);

    // ---- 对话 tab: conversation turns of the active Claude session ----
    // /cc/messages parses the live transcript into prompt/answer pairs. The
    // transcript has no terminal coordinates, so clicking a turn searches the
    // xterm scrollback for the prompt text and the reply's first line, scrolls
    // there and highlights the located row.
    let ccMsgsError = null;
    async function loadCcMessages(force) {
      if (!currentSession) return false;
      if (!force && ccMsgsFor === currentSession && Date.now() - ccMsgsAt < 15000) return false;
      if (ccMsgsLoading) return false;
      ccMsgsLoading = true;
      let loaded = false;
      try {
        const r = await fetch(`/cc/messages?session=${encodeURIComponent(currentSession)}`,
          { headers: { 'X-Myterm-Token': currentToken } });
        if (r.ok) {
          const j = await r.json();
          if (j && Array.isArray(j.turns)) {
            ccMsgs = j;
            ccMsgsFor = currentSession;
            ccMsgsAt = Date.now();
            ccMsgsError = null;
            loaded = true;
          }
        } else {
          ccMsgsError = r.status === 404
            ? '服务端尚未加载对话接口，请重启 myterm 服务后刷新'
            : '加载失败 ' + r.status;
        }
      } catch (_) { ccMsgsError = '加载失败（网络错误）'; }
      finally { ccMsgsLoading = false; }
      return loaded;
    }

    function renderCcChat() {
      if (!ccChatEl) return;
      ccChatEl.innerHTML = '';
      if (!ccMsgs) {
        ccChatEl.appendChild(ccEl('div', 'cc-empty', ccMsgsError || '加载中…'));
        return;
      }
      const turns = ccMsgs.turns || [];
      if (!turns.length) {
        ccChatEl.appendChild(ccEl('div', 'cc-empty',
          '当前标签还没有 Claude 对话记录。开始和 Claude 对话后会出现在这里。'));
        return;
      }
      // Newest first.
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        const box = ccEl('div', 'cc-turn' + (ccChatActive === i ? ' active' : ''));
        box.appendChild(ccEl('div', 'cc-turn-q', t.question));
        if (t.answer) box.appendChild(ccEl('div', 'cc-turn-a', t.answer));
        const meta = ccEl('div', 'cc-turn-meta',
          `#${i + 1}` + (t.timestamp ? ' · ' + fmtTime(t.timestamp) : ''));
        box.appendChild(meta);
        box.addEventListener('click', () => jumpToTurn(i));
        ccChatEl.appendChild(box);
      }
    }

    // Compare terminal text ignoring whitespace: the buffer wraps long lines
    // at the current terminal width, and wrap points can fall mid-prompt, so
    // per-row matching breaks on narrow screens. Concatenating every row
    // (whitespace stripped) and remembering each row's offset lets one search
    // span line wraps; the offset maps a match back to its row.
    function compactBuffer(buf) {
      const starts = [];
      let joined = '';
      const n = buf.length;
      for (let y = 0; y < n; y++) {
        const line = buf.getLine(y);
        const text = line ? line.translateToString(true).replace(/\s+/g, '') : '';
        starts.push(joined.length);
        joined += text;
      }
      starts.push(joined.length);
      return { joined, starts };
    }

    function rowForOffset(starts, idx) {
      let lo = 0, hi = starts.length - 2;
      if (hi < 0) return 0;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
      }
      return lo;
    }

    function findRowCompact(compact, needle, fromRow, down) {
      const { joined, starts } = compact;
      if (!joined || !needle) return -1;
      const nRows = starts.length - 1;
      const minRow = Math.max(0, Math.min(fromRow || 0, nRows - 1));
      if (down) {
        const idx = joined.indexOf(needle, starts[minRow] || 0);
        if (idx < 0) return -1;
        const row = rowForOffset(starts, idx);
        return row >= minRow ? row : -1;
      }
      let idx = joined.lastIndexOf(needle);
      while (idx >= 0) {
        const row = rowForOffset(starts, idx);
        if (row >= minRow) return row;
        if (idx === 0) break;
        idx = joined.lastIndexOf(needle, idx - 1);
      }
      return -1;
    }

    function compactNeedle(text, maxLen) {
      return String(text || '').replace(/\s+/g, '').slice(0, maxLen);
    }

    function jumpToTurn(index) {
      const turn = ccMsgs && ccMsgs.turns && ccMsgs.turns[index];
      if (!turn) return;
      const entry = activeEntry();
      const t = entry && entry.term;
      if (!t || !t.buffer) { showToast('终端未就绪'); return; }
      const buf = t.buffer.active;
      if (!buf) { showToast('终端未就绪'); return; }

      const qLine = String(turn.question || '').split('\n').find(l => l.trim()) || '';
      const aLine = String(turn.answer || '').split('\n')
        .map(l => l.replace(/^[#>*`\-\s]+/, '').trim())
        .find(l => l.length >= 4) || '';
      const qNeedle = compactNeedle(qLine, 24);
      const aNeedle = compactNeedle(aLine, 20);
      const compact = compactBuffer(buf);

      // Newest occurrence wins (the user may have asked the same thing twice).
      let qRow = -1;
      if (qNeedle.length >= 4) qRow = findRowCompact(compact, qNeedle, 0, false);
      if (qRow < 0 && aNeedle.length >= 4) qRow = findRowCompact(compact, aNeedle, 0, false);
      if (qRow < 0) {
        showToast('终端中找不到该条消息（可能已清屏或滚出缓存）');
        return;
      }
      // Prefer the reply's first line just below the prompt; fall back to the
      // prompt row when the reply can't be matched.
      let target = qRow;
      if (aNeedle.length >= 4) {
        const aRow = findRowCompact(compact, aNeedle, qRow + 1, true);
        if (aRow >= 0) target = aRow;
      }

      ccChatActive = index;
      if (isMobile()) closeCcDrawer({ focus: false });
      if (ccPane === 'chat') renderCcChat();

      const view = Math.max(1, t.rows || 24);
      try { t.scrollToLine(Math.max(0, target - Math.floor(view / 3))); } catch (_) {}
      try {
        const line = buf.getLine(target);
        const len = line ? line.translateToString(true).trim().length : 1;
        if (!isMobile()) {
          // Focus first: xterm paints an unfocused selection with a faint
          // inactive colour, so the highlight would be easy to miss.
          t.focus();
          t.select(0, target, Math.max(1, len));
        }
      } catch (_) {}
    }

    function shellQuote(s) {
      return "'" + String(s).replace(/'/g, "'\\''") + "'";
    }

    function resumeHistory(h, intoNewTab) {
      if (!h || !/^[A-Za-z0-9_-]+$/.test(h.id || '')) { showToast('无效的会话记录'); return; }
      const cmd = `claude --resume ${h.id}`;
      if (!intoNewTab) {
        const activeE = activeEntry();
        if (activeE && activeE.isClaude) {
          showToast('当前标签正在运行 Claude Code，请先退出或使用「新标签恢复」');
          return;
        }
        const w = activeWs();
        if (!w) { showToast('未连接'); return; }
        w.send(JSON.stringify({ type: 'data', data: cmd + '\r' }));
        showToast('已发送恢复命令');
        closeCcDrawer();
        return;
      }
      const cwd = ccHistory && ccHistory.cwd;
      const id = genSessionId();
      if (!sessionOrder.includes(id)) { sessionOrder.push(id); saveOrder(); }
      sessions.set(id, { id, name: null, active: 1 });
      setActive(id, { pushUrl: true });
      const entry = terminals.get(id);
      if (entry) entry.pendingCmd = cwd ? `cd ${shellQuote(cwd)} && ${cmd}` : cmd;
      closeCcDrawer();
    }

    // On desktop the drawer is docked on the right (CSS gives #terminal-wrap
    // a matching margin-right), so the terminal re-fits instead of being
    // covered. Mobile keeps the overlay drawer.
    function applyCcDock(open) {
      terminalWrap.classList.toggle('cc-docked', !!(open && !isMobile()));
    }

    function openCcDrawer() {
      if (drawerOpen) closeDrawer();
      ccOpen = true;
      try { localStorage.setItem('myterm-cc-open', '1'); } catch (_) {}
      ccDrawer.classList.add('open');
      ccOverlay.classList.add('open');
      ccBtn.classList.add('active');
      applyCcDock(true);
      ccStatusEl.innerHTML = '<div class="cc-empty">加载中…</div>';
      ccTabsEl.innerHTML = '';
      ccHistoryEl.innerHTML = '';
      ccSystemEl.innerHTML = '';
      ccConfigEl.innerHTML = '';
      ccCache.clear();
      ccHistory = null; ccHistoryFor = null;
      setCcPane(ccPane);
      updateFilesBtn();
      pollCc();
    }
    function closeCcDrawer(opts) {
      ccOpen = false;
      try { localStorage.setItem('myterm-cc-open', '0'); } catch (_) {}
      ccDrawer.classList.remove('open');
      ccOverlay.classList.remove('open');
      ccBtn.classList.remove('active');
      applyCcDock(false);
      updateFilesBtn();
      if (ccPollTimer) { clearTimeout(ccPollTimer); ccPollTimer = null; }
      // Keep watching in the background when completion notifications are on.
      if (notifyEnabled) scheduleCcPoll(5000);
      // Jumping to a turn on mobile closes the overlay without popping the
      // keyboard back up — the user wants to read the terminal, not type.
      if (!opts || opts.focus !== false) focusTerminal();
    }
    function toggleCcDrawer() { ccOpen ? closeCcDrawer() : openCcDrawer(); }

    if (ccBtn && ccDrawer) {
      ccBtn.addEventListener('click', toggleCcDrawer);
      ccCloseBtn.addEventListener('click', closeCcDrawer);
      ccOverlay.addEventListener('click', closeCcDrawer);
      ccTabbar.addEventListener('click', (e) => {
        const b = e.target.closest('.cc-tab');
        if (b && b.dataset.pane) setCcPane(b.dataset.pane);
      });
      // Crossing the mobile/desktop breakpoint while open re-docks.
      window.addEventListener('resize', () => {
        if (ccOpen) applyCcDock(true);
      });
      ccRefreshBtn.addEventListener('click', () => {
        if (ccPane === 'files') { loadFm(fmPathNow || ''); return; }
        if (ccPane === 'chat') { loadCcMessages(true).then(() => renderCcChat()); return; }
        ccCache.clear(); ccHistory = null; ccHistoryFor = null;
        ccConfig = null; ccConfigFor = null;
        pollCc();
        if (ccPane === 'config') loadCcConfig(true).then(renderCcConfig);
      });
      window.addEventListener('keydown', (e) => {
        // Esc closes the drawer (the confirm dialog owns its own Esc).
        if (e.key === 'Escape' && ccOpen && !confirmMask.classList.contains('open')) closeCcDrawer();
      });
    }

    // ---- Background-tab activity ----
    // Live pty output marks a tab busy; when a Claude tab goes quiet while
    // you're elsewhere, flag it unread so you know a turn finished.
    let tabsDirtyTimer = null;
    function updateTabsThrottled() {
      if (tabsDirtyTimer) return;
      tabsDirtyTimer = setTimeout(() => { tabsDirtyTimer = null; updateTabs(); }, 250);
    }
    function noteOutput(entry) {
      entry.lastOutputAt = Date.now();
      if (entry.id === currentSession) {
        // New output while scrolled up: surface the jump-to-bottom pill.
        updateJumpBottom(entry);
        return;
      }
      if (!entry.working) { entry.working = true; updateTabsThrottled(); }
      if (entry.activityTimer) clearTimeout(entry.activityTimer);
      entry.activityTimer = setTimeout(() => {
        entry.activityTimer = null;
        const wasWorking = entry.working;
        entry.working = false;
        if (wasWorking && entry.isClaude && entry.id !== currentSession) {
          entry.unread = true;
          showToast(`「${displayName(sessions.get(entry.id) || { id: entry.id })}」已完成`);
        }
        updateTabsThrottled();
        if (ccOpen) renderCcTabs();
      }, 3000);
    }

    // ---- Terminal search (buffer scan, no addon needed) ----
    let searchOpen = false, searchMatches = [], searchIndex = -1;
    let searchQuery = '', searchTimer = null;

    function openSearch() {
      if (!term) return;
      searchOpen = true;
      searchBar.classList.add('open');
      searchInput.focus();
      searchInput.select();
    }
    function closeSearch() {
      searchOpen = false;
      searchBar.classList.remove('open');
      if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
      if (term) term.clearSelection();
      if (isMobile()) openMobileInput();
      else if (term) term.focus();
    }
    function toggleSearch() { searchOpen ? closeSearch() : openSearch(); }

    function collectMatches(q) {
      const out = [];
      if (!term) return out;
      const buf = term.buffer.active;
      const needle = q.toLowerCase();
      for (let row = 0; row < buf.length && out.length < 5000; row++) {
        const line = buf.getLine(row);
        if (!line) continue;
        const text = line.translateToString(true);
        if (!text) continue;
        const lower = text.toLowerCase();
        let idx = 0;
        for (;;) {
          const at = lower.indexOf(needle, idx);
          if (at < 0) break;
          out.push({ row, col: at });
          idx = at + needle.length;
          if (out.length >= 5000) break;
        }
      }
      return out;
    }

    function updateSearchCount() {
      if (!searchCountEl) return;
      searchCountEl.textContent = searchMatches.length
        ? `${searchIndex + 1}/${searchMatches.length}` : '0/0';
    }

    function applySearch(dir) {
      const q = searchInput.value.trim();
      if (!q || !term) { searchMatches = []; searchIndex = -1; updateSearchCount(); return; }
      if (q !== searchQuery) {
        searchQuery = q;
        searchMatches = collectMatches(q);
        searchIndex = -1;
      }
      if (!searchMatches.length) { updateSearchCount(); return; }
      searchIndex = searchIndex < 0 ? 0
        : (searchIndex + dir + searchMatches.length) % searchMatches.length;
      const m = searchMatches[searchIndex];
      term.scrollToLine(Math.max(0, m.row - Math.floor(term.rows / 2)));
      term.select(m.col, m.row, q.length);
      updateSearchCount();
    }

    if (searchBar) {
      searchBtn.addEventListener('click', toggleSearch);
      searchInput.addEventListener('input', () => {
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { searchTimer = null; applySearch(1); }, 180);
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); applySearch(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); }
      });
      searchPrevBtn.addEventListener('click', () => applySearch(-1));
      searchNextBtn.addEventListener('click', () => applySearch(1));
      searchCloseBtn.addEventListener('click', closeSearch);
    }

    // ---- Alt shortcuts (browser-reserved Ctrl+Tab/Ctrl+W combinations
    //      are avoided on purpose) ----
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (confirmMask.classList.contains('open')) return;
      const code = e.code;
      if (code === 'KeyT') { e.preventDefault(); newSession(); }
      else if (code === 'KeyW') { e.preventDefault(); if (currentSession) requestCloseTab(currentSession); }
      else if (code === 'KeyF') { e.preventDefault(); toggleSearch(); }
      else if (code === 'KeyC') { e.preventDefault(); toggleCcDrawer(); }
      else if (/^Digit[1-9]$/.test(code)) {
        const target = orderedSessions()[Number(code.slice(5)) - 1];
        if (target) { e.preventDefault(); switchSession(target.id); }
      }
    });
    const keyPop = $('key-pop');
    function closeKeyPop() { if (keyPop) keyPop.classList.remove('visible'); }
    function toggleKeyPop() { if (keyPop) keyPop.classList.toggle('visible'); }

    if (keyPop) {
      keyPop.querySelectorAll('.kp-item').forEach(item => {
        const k = item.dataset.key;
        const flash = () => {
          item.classList.add('active');
          setTimeout(() => item.classList.remove('active'), 120);
        };
        if (k === 'PASTE') {
          item.addEventListener('pointerdown', async (e) => {
            e.preventDefault();
            const ok = await pasteFromClipboard();
            if (!ok) openPasteBox();
            flash();
          });
        } else if (k === 'BS') {
          let rt = null;
          const kick = () => { sendKey('\x7f'); rt = setTimeout(kick, 70); };
          const stop = () => {
            if (rt) { clearTimeout(rt); rt = null; }
            item.classList.remove('active');
          };
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            item.classList.add('active');
            sendKey('\x7f');
            rt = setTimeout(kick, 380);   // pause, then repeat
          });
          item.addEventListener('pointerup', stop);
          item.addEventListener('pointerleave', stop);
          item.addEventListener('pointercancel', stop);
        } else if (k === 'PGUP' || k === 'PGDN') {
          const dir = k === 'PGUP' ? -1 : 1;
          let rt = null;
          const stop = () => {
            if (rt) { clearTimeout(rt); rt = null; }
            item.classList.remove('active');
          };
          const step = () => { scrollTermPage(dir); rt = setTimeout(step, 90); };
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            item.classList.add('active');
            scrollTermPage(dir);
            rt = setTimeout(step, 350);
          });
          item.addEventListener('pointerup', stop);
          item.addEventListener('pointerleave', stop);
          item.addEventListener('pointercancel', stop);
        } else if (k === 'IMAGE') {
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            flash();
            const inp = document.createElement('input');
            inp.type = 'file';
            inp.accept = 'image/*';
            inp.addEventListener('change', () => {
              const f = inp.files && inp.files[0];
              if (f) uploadImage(f, f.name || ('image-' + Date.now() + '.png'));
            });
            inp.click();
          });
        } else if (k === 'THEME') {
          // Cycle through available themes; mirror the toolbar <select>.
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            flash();
            const names = Object.keys(THEMES);
            const idx = names.indexOf(themeSel.value);
            const next = names[(idx + 1) % names.length] || names[0];
            themeSel.value = next;
            applyTheme(next);
          });
        } else {
          const seq = KEYMAP[k];
          if (!seq) return;
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            item.classList.add('active');
            sendKey(seq);
          });
          item.addEventListener('pointerup', () => item.classList.remove('active'));
          item.addEventListener('pointerleave', () => item.classList.remove('active'));
          item.addEventListener('pointercancel', () => item.classList.remove('active'));
        }
      });
    }

    mobileInput.addEventListener('input', (e) => {
      if (composing || e.isComposing) return;   // wait for IME commit
      flushInput();
    });

    // ---- Image upload (mobile menu button / desktop paste) ----
    // Uploads land in the session's cwd; the returned path is typed into the
    // terminal so Claude Code can read it.
    async function uploadImage(file, name) {
      if (shareMode || !currentSession) return;
      const safe = String(name || 'image.png').replace(/[^\w.\-]+/g, '_');
      const fname = /\.[a-z0-9]+$/i.test(safe) ? safe : safe + '.png';
      try {
        const r = await fetch(
          `/upload?session=${encodeURIComponent(currentSession)}&name=${encodeURIComponent(fname)}`,
          { method: 'POST', headers: { 'X-Myterm-Token': currentToken }, body: file });
        if (!r.ok) { showToast('图片上传失败'); return; }
        const j = await r.json();
        sendKey(j.path + ' ');
        showToast('图片已存到暂存区，路径已插入');
        focusTerminal();
      } catch (_) { showToast('图片上传失败'); }
    }

    // Read the clipboard preferring images (uploaded, path typed) and falling
    // back to text via bracketed paste. Shared by the ≡ 粘贴 key and the
    // desktop context menu. Returns false when the clipboard is unavailable.
    async function pasteFromClipboard() {
      try {
        if (navigator.clipboard && navigator.clipboard.read) {
          const items = await navigator.clipboard.read();
          for (const it of items) {
            const type = (it.types || []).find(t => t.startsWith('image/'));
            if (!type) continue;
            const blob = await it.getType(type);
            const ext = (type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            await uploadImage(blob, `paste-${Date.now()}.${ext}`);
            return true;
          }
        }
      } catch (_) { /* fall through to text */ }
      try {
        const text = await navigator.clipboard.readText();
        if (text) { pasteText(text); return true; }
      } catch (_) { return false; }
      return false;
    }
    // Some Windows sources (Office, chat apps, "copy image" on a web page)
    // put the picture into the clipboard as a data: URL inside text/html
    // instead of a file item. Decode that into a Blob.
    function dataUrlToBlob(url) {
      try {
        const comma = url.indexOf(',');
        if (comma < 0) return null;
        const head = url.slice(0, comma);
        if (!/;base64/i.test(head)) return null;
        const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/png';
        const bin = atob(url.slice(comma + 1));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: mime });
      } catch (_) { return null; }
    }

    // Fallback for when the Clipboard API is unavailable or denied (plain
    // HTTP on a LAN IP is not a secure context, so navigator.clipboard does
    // not exist). The old fallback focused the invisible #mobile-input:
    // the keyboard popped up but there was nothing to long-press, so nothing
    // could be pasted. A visible textarea gives the OS paste menu a real
    // target; 发送到终端 forwards its text through bracketed paste.
    function openPasteBox() {
      if (!pasteBox) return;
      closeKeyPop();
      pasteArea.value = '';
      pasteBox.classList.add('open');
      requestAnimationFrame(() => { try { pasteArea.focus(); } catch (_) {} });
    }
    function closePasteBox() {
      if (!pasteBox) return;
      pasteBox.classList.remove('open');
      pasteArea.value = '';
      focusTerminal();
    }
    if (pasteBox) {
      pbCancel.addEventListener('click', closePasteBox);
      pbSend.addEventListener('click', () => {
        const val = pasteArea.value;
        if (!val) { showToast('没有内容'); return; }
        closePasteBox();
        pasteText(val);
      });
    }

    // Images (and any other files) pasted from the clipboard are uploaded.
    // Capture phase so xterm's textarea paste listener can't swallow the file
    // first. With the file pane showing they land in the browsed folder and
    // the list refreshes; otherwise they go to the server's staging area and
    // their paths are typed into the terminal, ready for Claude Code to read.
    document.addEventListener('paste', (e) => {
      if (shareMode || !e.clipboardData) return;
      // Only intercept pastes aimed at the terminal (xterm's helper textarea
      // or our hidden input), not at the search/login inputs.
      const t = e.target;
      if (t && (t.tagName === 'INPUT' ||
          (t.tagName === 'TEXTAREA' && t.id !== 'mobile-input' && !t.classList.contains('xterm-helper-textarea')))) return;
      // Windows clipboards are inconsistent: files can show up as a
      // DataTransferItem, only in `files`, or solely as an <img src="data:…">
      // in text/html. Non-image files (zip, pdf, …) are copied from Explorer
      // as file items with no image MIME, so accept every file here.
      const files = [];
      for (const it of e.clipboardData.items) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length) {
        for (const f of e.clipboardData.files || []) if (f) files.push(f);
      }
      if (!files.length) {
        const html = e.clipboardData.getData('text/html');
        const m = html && html.match(/<img[^>]+src=["'](data:image\/[^"']+)["']/i);
        const blob = m && dataUrlToBlob(m[1]);
        if (blob) {
          const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
          files.push(new File([blob], `paste-${Date.now()}.${ext}`, { type: blob.type || 'image/png' }));
        }
      }
      if (!files.length) return; // plain text → xterm's own paste handling
      e.preventDefault();
      e.stopPropagation();

      // Pasting while the file pane is open means "put it in this folder".
      // On desktop the pane is docked beside the terminal, so both are
      // visible: only route to the pane when the paste actually targets it
      // (focus is inside #fm). Otherwise — e.g. Ctrl+V in the Claude Code
      // prompt — it must still upload and type the path into the terminal.
      // On mobile the pane covers the terminal, so any paste goes there.
      const paneOpen = ccOpen && ccPane === 'files';
      const targetInFm = !!(t && t.closest && t.closest('#fm'));
      if (paneOpen && (targetInFm || isMobile())) {
        const dir = fmPathNow || '';
        uploadFiles(files, dir, () => loadFm(dir));
        return;
      }
      // Terminal paste: stage the files and type their paths in.
      uploadFiles(files, null, (paths) => {
        if (paths.length) {
          sendKey(paths.join(' ') + ' ');
          focusTerminal();
          showToast('路径已插入，按回车发送');
        }
      });
    }, true);

    // Drag & drop images onto the terminal.
    const dropTarget = $('terminal');
    if (dropTarget) {
      dropTarget.addEventListener('dragover', (e) => {
        if (!shareMode && e.dataTransfer && Array.from(e.dataTransfer.items).some(i => i.kind === 'file')) {
          e.preventDefault();
        }
      });
      dropTarget.addEventListener('drop', (e) => {
        if (shareMode || !e.dataTransfer) return;
        const files = Array.from(e.dataTransfer.files).filter(f => /^image\//.test(f.type));
        if (!files.length) return;
        e.preventDefault();
        for (const f of files) uploadImage(f, f.name || `drop-${Date.now()}.png`);
        focusTerminal();
      });
    }

    // ---- Desktop context menu ----
    const ctxMenu = $('ctx-menu');
    function hideCtxMenu() { if (ctxMenu) ctxMenu.classList.remove('open'); }
    if (ctxMenu) {
      $('terminal').addEventListener('contextmenu', (e) => {
        if (isMobile()) return;
        e.preventDefault();
        ctxMenu.style.left = Math.max(4, Math.min(e.clientX, window.innerWidth - 160)) + 'px';
        ctxMenu.style.top = Math.max(4, Math.min(e.clientY, window.innerHeight - 200)) + 'px';
        ctxMenu.classList.add('open');
      });
      document.addEventListener('pointerdown', (e) => {
        if (!ctxMenu.contains(e.target)) hideCtxMenu();
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu(); });
      ctxMenu.addEventListener('click', async (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const cmd = btn.dataset.cmd;
        hideCtxMenu();
        if (cmd === 'copy') {
          const sel = term && term.getSelection();
          if (sel) copyText(sel);
          else showToast('没有选中的文本');
        } else if (cmd === 'paste') {
          const ok = await pasteFromClipboard();
          if (!ok) showToast('无法读取剪贴板，请用 Ctrl+Shift+V');
        } else if (cmd === 'selectall') {
          if (term && term.selectAll) term.selectAll();
        } else if (cmd === 'clear') {
          sendKey('\x0c');
        } else if (cmd === 'search') {
          if (typeof openSearch === 'function') openSearch();
        }
        // The menu is display:none now, which would leave focus on <body>.
        focusTerminal();
      });
    }

    // ---- PWA ----
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch(() => {});
      });
      // Clicking a completion notification focuses the app; switch to the
      // session it was about (sw.js forwards it from notificationclick).
      navigator.serviceWorker.addEventListener('message', (e) => {
        const d = e.data;
        if (d && d.type === 'myterm-notify-click' && d.session && sessions.has(d.session)) {
          switchSession(d.session);
        }
      });
    }

    // Also capture keydown as a fallback (desktop-like keyboards)
    mobileInput.addEventListener('keydown', (e) => {
      // While the IME is composing, hand all keys (Enter to confirm a
      // candidate, arrows to navigate, Backspace inside the composition)
      // back to the IME — don't send them to the terminal. keyCode 229 is
      // the "IME is processing this key" marker some Android IMEs use
      // instead of isComposing.
      if (composing || e.isComposing || e.keyCode === 229) return;
      const w = activeWs();
      if (!w) return;
      if (e.key === 'Enter') {
        w.send(JSON.stringify({ type: 'data', data: '\r' }));
        e.preventDefault();
      } else if (e.key === 'Backspace') {
        // OS-supplied repeats (Android) are handled by the timer below; skip
        // them here to avoid double-deletes. iOS doesn't repeat at all, so
        // the timer is what makes long-press delete work on iPhone.
        if (e.repeat) { e.preventDefault(); return; }
        w.send(JSON.stringify({ type: 'data', data: '\x7f' }));
        e.preventDefault();
        startRepeat('\x7f');
      } else if (e.key === 'Tab') {
        w.send(JSON.stringify({ type: 'data', data: '\t' }));
        e.preventDefault();
      } else if (e.key === 'Escape') {
        w.send(JSON.stringify({ type: 'data', data: '\x1b' }));
        e.preventDefault();
      } else if (e.key === 'ArrowUp') {
        w.send(JSON.stringify({ type: 'data', data: '\x1b[A' }));
        e.preventDefault();
      } else if (e.key === 'ArrowDown') {
        w.send(JSON.stringify({ type: 'data', data: '\x1b[B' }));
        e.preventDefault();
      } else if (e.key === 'ArrowLeft') {
        w.send(JSON.stringify({ type: 'data', data: '\x1b[D' }));
        e.preventDefault();
      } else if (e.key === 'ArrowRight') {
        w.send(JSON.stringify({ type: 'data', data: '\x1b[C' }));
        e.preventDefault();
      } else if (e.key === 'PageUp') {
        scrollTermPage(-1);
        e.preventDefault();
      } else if (e.key === 'PageDown') {
        scrollTermPage(1);
        e.preventDefault();
      }
    });

    // ---- Touch gestures on the terminal area (mobile) ----
    // Three gestures share the terminal surface:
    //   • swipe        → native momentum scroll (touch-action: pan-y)
    //   • long-press   → copy the word / line under the finger
    //   • quick tap    → focus the hidden input so the keyboard pops
    //
    // xterm.js emulates touch-scroll in JS (viewport.scrollTop += delta, no
    // inertia) on a passive:false touchmove on #terminal. That races the
    // native pan and cancels its inertia every frame, so a swipe skids to a
    // halt on finger-up — nothing like a normal page. We stop xterm's JS
    // handler in the capture phase so only the native pan runs.
    // stopImmediatePropagation does NOT preventDefault, so native inertia is
    // untouched; it only silences xterm's manual scroll.
    const wrap = $('terminal-wrap');
    let touchStartXY = null;          // tap-vs-scroll + keyboard focus
    let lpTimer = null;               // long-press → copy
    let lpXY = null;                  // press point (for tremor tolerance)
    let selectMode = false;           // long-press entered text-selection mode
    // Selection endpoints for the draggable handles. selA is the anchor end
    // (fixed during the initial finger-drag), selB tracks the finger / the
    // right handle. After the finger lifts, each handle re-binds to its own
    // endpoint so the two can be dragged independently for precise edits.
    let selA = null, selB = null;
    let handleDragging = null;        // 'A' | 'B' | null
    const selOverlay = $('sel-overlay');
    const handleA = $('sel-h-a'), handleB = $('sel-h-b');
    const selBar = $('sel-bar'), selCopyBtn = $('sel-copy'), selCancelBtn = $('sel-cancel');
    const LP_MS = 480, LP_MOVE = 8;
    // Swipe-to-wheel state for the alternate screen (Claude Code fullscreen
    // and other full-screen TUIs): native panning has nothing to scroll, so
    // we translate finger movement into wheel notches for the app.
    let altScrollLastY = null, altScrollAccum = 0;
    const ALT_WHEEL_STEP = 36;

    function altScreenActive() {
      if (!term) return false;
      const buf = term.buffer && term.buffer.active;
      return !!(buf && buf.type === 'alternate');
    }

    function clearLP() { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } }

    wrap.addEventListener('touchstart', (e) => {
      if (!isMobile()) return;
      // Touches on the tab drawer / its overlay belong to that UI —
      // don't reset a live selection or seed a terminal long-press.
      if (e.target.closest('#tab-drawer') || e.target.closest('#td-overlay') ||
          e.target.closest('#cc-drawer') || e.target.closest('#cc-overlay') ||
          e.target.closest('#term-search') || e.target.closest('#paste-box')) return;
      // Touches that begin on a handle or the action bar belong to those
      // controls — don't reset the live selection or seed a long-press.
      if (e.target.closest('.sel-handle') || e.target.closest('#sel-bar')) return;
      touchStartXY = null; selectMode = false; selAnchor = null; selA = selB = null; lpXY = null; clearLP(); hideHandles();
      altScrollLastY = null; altScrollAccum = 0;
      // The trigger button & its menu handle their own pointer/touch logic;
      // don't treat a press there as a terminal long-press or tap-to-type.
      if (e.target.closest('#menu-group')) return;
      const t = e.touches[0];
      touchStartXY = { x: t.clientX, y: t.clientY };
      lpXY = { x: t.clientX, y: t.clientY };
      lpTimer = setTimeout(() => {
        lpTimer = null;
        if (!lpXY) return;
        // Long-press → enter selection mode. Pre-select the word under the
        // finger (or the whole line if none) so a still press-and-release
        // still copies something, just like before. The actual clipboard write
        // happens via the action bar's 复制 button — still a user gesture.
        const cell = toCell(lpXY.x, lpXY.y);
        if (!cell) { showToast('无内容'); return; }
        selAnchor = cell;
        const rng = wordRangeAt(cell);
        if (rng) {
          term.select(rng.s, cell.row, rng.e - rng.s);
          selA = { col: rng.s, row: cell.row, line: cell.line };
          selB = { col: rng.e - 1, row: cell.row, line: cell.line };
        } else {
          term.selectLines(cell.row, cell.row);
          const len = cell.line.translateToString(true).length;
          selA = { col: 0, row: cell.row, line: cell.line };
          selB = { col: Math.max(0, len - 1), row: cell.row, line: cell.line };
        }
        selectMode = true;
        showHandles();
        showToast('拖动标尺精确选词，点复制');
      }, LP_MS);
    }, { passive: true });

    // Capture phase: runs before xterm's touchmove on #terminal. In selection
    // mode we own the gesture — preventDefault to stop the native pan-y
    // scroll and redraw the selection to the finger. Otherwise (scrolling)
    // cancel the long-press once the finger pans past the tremor threshold,
    // then stopImmediatePropagation to silence xterm's manual JS scroll so
    // only native momentum runs.
    wrap.addEventListener('touchmove', (e) => {
      if (!isMobile()) return;
      if (e.target.closest('#tab-drawer') || e.target.closest('#td-overlay') ||
          e.target.closest('#cc-drawer') || e.target.closest('#cc-overlay') ||
          e.target.closest('#term-search') || e.target.closest('#paste-box')) return;
      // A handle owns its own drag; let the event reach it.
      if (e.target.closest('.sel-handle') || e.target.closest('#sel-bar')) return;
      if (e.target.closest('#menu-group')) return;
      if (selectMode) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const t = e.touches[0];
        const cur = toCell(t.clientX, t.clientY);
        if (cur && selA) {
          // Anchor end (selA) stays fixed; the finger drives selB so the
          // live selection tracks the drag and the trailing handle follows.
          selB = cur;
          applySelection(selA, selB);
          repositionHandles();
        }
        return;
      }
      if (lpTimer && lpXY) {
        const t = e.touches[0];
        if (Math.hypot(t.clientX - lpXY.x, t.clientY - lpXY.y) > LP_MOVE) clearLP();
      }
      // Alternate screen: the viewport has no scrollback, so a native pan
      // does nothing. Translate the swipe into wheel events the app (Claude
      // Code fullscreen, vim, less…) can consume.
      if (altScreenActive()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const t = e.touches[0];
        if (altScrollLastY === null) altScrollLastY = t.clientY;
        altScrollAccum += t.clientY - altScrollLastY;
        altScrollLastY = t.clientY;
        while (Math.abs(altScrollAccum) >= ALT_WHEEL_STEP) {
          // Finger down → reveal earlier content → wheel up (dir -1).
          const dir = altScrollAccum > 0 ? -1 : 1;
          wheelToApp(dir, 1);
          altScrollAccum += dir > 0 ? -ALT_WHEEL_STEP : ALT_WHEEL_STEP;
        }
        return;
      }
      e.stopImmediatePropagation();
    }, { capture: true, passive: false });

    wrap.addEventListener('touchend', (e) => {
      clearLP(); lpXY = null;
      altScrollLastY = null; altScrollAccum = 0;
      if (e.target.closest('#tab-drawer') || e.target.closest('#td-overlay') ||
          e.target.closest('#cc-drawer') || e.target.closest('#cc-overlay') ||
          e.target.closest('#term-search') || e.target.closest('#paste-box')) return;
      if (e.target.closest('.sel-handle') || e.target.closest('#sel-bar')) return;
      if (e.target.closest('#menu-group')) return;
      if (!isMobile() || !touchStartXY) {
        if (selectMode) { clearSel(); }
        return;
      }
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartXY.x, dy = t.clientY - touchStartXY.y;
      touchStartXY = null;
      if (selectMode) {
        // Selection committed by lift → keep it + the handles visible so the
        // user can fine-tune with the handles, then copy via the action bar.
        repositionHandles();
        return;
      }
      if (Math.hypot(dx, dy) > 10) return;          // it was a scroll
      if (e.target.closest('#mobile-paste-btn')) return;
      if (e.target.closest('#key-pop')) return;
      // A genuine tap → focus the hidden input inside the user gesture (iOS
      // requires this) so the virtual keyboard appears.
      e.preventDefault();
      if (shareMode) return;
      openMobileInput();
    }, { passive: false });

    // Desktop / non-touch: click focuses the terminal directly.
    wrap.addEventListener('click', () => {
      if (!isMobile() && term) term.focus();
    });

    // ---- Mobile text selection (long-press → drag → copy) ----
    // xterm paints to <canvas>, so the browser can't natively select text.
    // On desktop xterm simulates selection with mouse events; on touch we
    // drive it ourselves: long-press seeds a selection at the finger (the
    // word there, or the whole line), drag extends it via term.select /
    // term.selectLines, and touchend copies term.getSelection(). All
    // selection/highlight is xterm's own — it redraws the canvas with the
    // theme's selectionBackground, so it tracks Dark/Light automatically.
    // We read the buffer directly (not xterm's mouse selection) to avoid
    // focusing its helper textarea and popping the keyboard mid-copy.

    // Map a screen point to a buffer cell {col, row, line}. row is the
    // absolute buffer row (viewportY + visible-row) — the same coordinate
    // xterm's select(column, row, length) / selectLines(start, end) expect.
    function toCell(clientX, clientY) {
      if (!term) return null;
      try {
        const buf = (term.buffer && term.buffer.active) || term.buffer;
        const el = $('terminal');
        const rect = el.getBoundingClientRect();
        const cellW = term.cols ? rect.width / term.cols : 0;
        const cellH = term.rows ? rect.height / term.rows : 0;
        if (cellW <= 0 || cellH <= 0) return null;
        const col = Math.max(0, Math.floor((clientX - rect.left) / cellW));
        const rowV = Math.max(0, Math.floor((clientY - rect.top) / cellH));
        const row = buf.viewportY + rowV;
        const line = buf.getLine(row);
        if (!line) return null;
        return { col, row, line };
      } catch (_) { return null; }
    }

    // Word boundaries [s, e) around a cell, or null if the finger isn't on a
    // word character (whitespace/punct → falls back to whole-line elsewhere).
    function wordRangeAt(cell) {
      const full = cell.line.translateToString(true);
      const isWord = c => /[\w一-鿿]/.test(c);
      const idx = Math.min(cell.col, Math.max(0, full.length - 1));
      if (idx < 0 || !isWord(full[idx])) return null;
      let s = idx, e = idx;
      while (s > 0 && isWord(full[s - 1])) s--;
      while (e < full.length && isWord(full[e])) e++;
      return { s, e };
    }

    // Redraw the xterm selection spanning cells a→b. Same row → a precise
    // slice via term.select; across rows → whole-line block via
    // term.selectLines (xterm has no public arbitrary cross-row selection).
    function applySelection(a, b) {
      if (!term) return;
      try {
        if (a.row === b.row) {
          const full = a.line.translateToString(true);
          const sc = Math.min(a.col, b.col);
          const ec = Math.max(a.col, b.col);
          const len = Math.min(ec - sc + 1, Math.max(0, full.length - sc));
          if (len > 0) term.select(sc, a.row, len);
          else term.clearSelection();
        } else {
          const r1 = Math.min(a.row, b.row), r2 = Math.max(a.row, b.row);
          term.selectLines(r1, r2);
        }
      } catch (_) { /* selection API out of range — ignore */ }
    }

    // Word/line text under a point. Kept for callers that want the text
    // directly rather than driving an xterm selection.
    function getWordAtPoint(clientX, clientY) {
      const cell = toCell(clientX, clientY);
      if (!cell) return '';
      const rng = wordRangeAt(cell);
      if (rng) return cell.line.translateToString(true).slice(rng.s, rng.e);
      return cell.line.translateToString(true).trim();
    }

    function copyText(text) {
      const ok = () => showToast('已复制');
      const fail = () => {
        // Clipboard blocked (no permission / non-secure context) → temporary
        // textarea + execCommand fallback so copy still works over plain HTTP.
        // Must be called within a user gesture (touchend) to succeed on iOS.
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); showToast('已复制'); }
        catch (_) { showToast('复制失败'); }
        document.body.removeChild(ta);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, fail);
      } else fail();
    }

    const toastEl = $('copy-toast');
    let toastTimer = null;
    function showToast(msg) {
      if (!toastEl) return;
      toastEl.textContent = msg;
      toastEl.classList.add('visible');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 1200);
    }

    // ---- Draggable selection handles (mobile) ----
    // Long-press seeds a selection; these two ｜ handles overlay its ends so
    // the user can drag each endpoint independently to a precise word/char
    // boundary, then tap 复制. All positioning is in #terminal-wrap-local
    // coordinates computed from the cell grid (the canvas has no DOM text).

    // Map a buffer cell {col, row} to a point + cell size in #terminal-wrap
    // local space. Returns null when the cell is scrolled out of view, so the
    // caller can hide the handle rather than draw it off-screen.
    function cellToScreen(col, row) {
      if (!term) return null;
      try {
        const buf = (term.buffer && term.buffer.active) || term.buffer;
        const el = $('terminal');
        const rect = el.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const cellW = term.cols ? rect.width / term.cols : 0;
        const cellH = term.rows ? rect.height / term.rows : 0;
        if (cellW <= 0 || cellH <= 0) return null;
        const rowV = row - buf.viewportY;
        if (rowV < 0 || rowV >= term.rows) return null;
        const clamped = Math.max(0, Math.min(col, term.cols));
        return {
          x: rect.left - wr.left + clamped * cellW,
          y: rect.top - wr.top + rowV * cellH,
          cellW, cellH,
        };
      } catch (_) { return null; }
    }

    function placeHandle(el, cell, atRight) {
      if (!cell || !term) { el.style.display = 'none'; return; }
      const s = cellToScreen(cell.col, cell.row);
      if (!s) { el.style.display = 'none'; return; }
      el.style.display = '';
      el.style.left = (atRight ? s.x + s.cellW - 1 : s.x - 1) + 'px';
      el.style.top = s.y + 'px';
      el.style.height = s.cellH + 'px';
    }

    function placeBar() {
      if (!selA || !term) { selBar.style.display = 'none'; return; }
      const s = cellToScreen(selA.col, selA.row);
      if (!s) { selBar.style.display = 'none'; return; }
      const wr = wrap.getBoundingClientRect();
      const bw = selBar.offsetWidth, bh = selBar.offsetHeight;
      if (!bw || !bh) { selBar.style.display = 'none'; return; }
      let left = s.x + s.cellW / 2 - bw / 2;
      let top = s.y - bh - 12;          // prefer above the line
      if (top < 4) top = s.y + s.cellH + 8;  // too close to the top → below
      left = Math.max(4, Math.min(left, wr.width - bw - 4));
      selBar.style.display = '';
      selBar.style.left = left + 'px';
      selBar.style.top = top + 'px';
    }

    function repositionHandles() {
      if (!selOverlay.classList.contains('active')) return;
      placeHandle(handleA, selA, false);
      placeHandle(handleB, selB, true);
      placeBar();
    }
    function showHandles() {
      repositionHandles();
      selOverlay.classList.add('active');
      // Sizes are now known (display:block); re-place once for offsetWidth.
      requestAnimationFrame(repositionHandles);
    }
    function hideHandles() { selOverlay.classList.remove('active'); }

    function clearSel() {
      if (term) term.clearSelection();
      selA = selB = selAnchor = null;
      selectMode = false;
      handleDragging = null;
      hideHandles();
    }

    function setupHandle(el, which) {
      el.addEventListener('touchstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDragging = which;
      }, { passive: false });
      el.addEventListener('touchmove', (e) => {
        if (!handleDragging) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const t = e.touches[0];
        const cur = toCell(t.clientX, t.clientY);
        if (cur) {
          if (which === 'A') selA = cur; else selB = cur;
          applySelection(selA, selB);
          repositionHandles();
        }
      }, { passive: false });
      const end = (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDragging = null;
        repositionHandles();
      };
      el.addEventListener('touchend', end, { passive: false });
      el.addEventListener('touchcancel', end, { passive: false });
    }
    setupHandle(handleA, 'A');
    setupHandle(handleB, 'B');

    selCopyBtn.addEventListener('click', () => {
      const text = term ? term.getSelection() : '';
      clearSel();
      if (text) copyText(text); else showToast('无内容');
    });
    selCancelBtn.addEventListener('click', clearSel);

    // Keep handles glued to their cells as the layout resizes (fit / keyboard).
    // Per-terminal viewport-scroll bindings live in initTerminal().
    if (window.visualViewport) window.visualViewport.addEventListener('resize', repositionHandles);

    // ---- Trigger button: tap to expand/collapse the shortcut menu ----
    // The menu only toggles via this button; tapping elsewhere (terminal,
    // menu items) does not close it, and none of these taps affect the
    // soft-keyboard state. A long-press-drag sets dragMoved, in which case
    // we suppress the toggle (see setupDragBtn below).
    let dragMoved = false;
    mobilePasteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Keep focus on the hidden input: a focused <button> blurs it on
      // Android, which leaves the soft keyboard up but the IME unable to
      // switch languages or type.
      e.preventDefault();
      if (dragMoved) { dragMoved = false; return; }
      toggleKeyPop();
    });

    // ---- Draggable trigger button (long-press to move) ----
    // Press and hold the ≡ button ~350ms to pick up the whole menu group
    // (trigger + expanded shortcut circles move together); a quick tap still
    // toggles the menu. Position persists across reloads and re-clamps into
    // view when the keyboard opens. Uses pointer events so drag and tap share
    // the same element without conflict.
    (function setupDragBtn() {
      const group = $('menu-group');
      const btn = mobilePasteBtn;
      if (!group) return;
      const wrapRect = () => $('terminal-wrap').getBoundingClientRect();
      let timer = null, dragging = false, offX = 0, offY = 0, sx = 0, sy = 0;

      function restorePos() {
        const saved = localStorage.getItem('myterm-menu-pos');
        if (!saved) return;
        const [px, py] = saved.split(',').map(Number);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          group.style.left = px + 'px'; group.style.top = py + 'px';
          group.style.right = 'auto'; group.style.bottom = 'auto';
        }
      }
      function clampIntoView() {
        const x = parseFloat(group.style.left), y = parseFloat(group.style.top);
        if (isNaN(x) || isNaN(y)) return;
        const wr = wrapRect();
        if (!wr.width || !wr.height) return;
        const nx = Math.max(4, Math.min(x, wr.width - group.offsetWidth - 4));
        const ny = Math.max(4, Math.min(y, wr.height - group.offsetHeight - 4));
        group.style.left = nx + 'px'; group.style.top = ny + 'px';
      }
      restorePos();
      if (window.visualViewport) window.visualViewport.addEventListener('resize', clampIntoView);

      btn.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        sx = e.clientX; sy = e.clientY; dragging = false; dragMoved = false;
        const r = group.getBoundingClientRect();
        offX = e.clientX - r.left; offY = e.clientY - r.top;
        timer = setTimeout(() => {
          timer = null; dragging = true;
          try { btn.setPointerCapture(e.pointerId); } catch (_) {}
          btn.classList.add('dragging');
        }, 350);
      });
      btn.addEventListener('pointermove', (e) => {
        // Moved before the hold timer fires → it's a tap, not a drag.
        if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) {
          clearTimeout(timer); timer = null;
        }
        if (!dragging) return;
        dragMoved = true;
        const wr = wrapRect();
        let x = e.clientX - wr.left - offX;
        let y = e.clientY - wr.top - offY;
        x = Math.max(4, Math.min(x, wr.width - group.offsetWidth - 4));
        y = Math.max(4, Math.min(y, wr.height - group.offsetHeight - 4));
        group.style.left = x + 'px'; group.style.top = y + 'px';
        group.style.right = 'auto'; group.style.bottom = 'auto';
      });
      function end(e) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (dragging) {
          dragging = false; btn.classList.remove('dragging');
          const x = parseFloat(group.style.left), y = parseFloat(group.style.top);
          if (!isNaN(x) && !isNaN(y)) localStorage.setItem('myterm-menu-pos', x + ',' + y);
          try { btn.releasePointerCapture(e.pointerId); } catch (_) {}
        }
      }
      btn.addEventListener('pointerup', end);
      btn.addEventListener('pointercancel', end);
    })();

    // Populate theme selector
    for (const [n] of Object.entries(THEMES)) {
      const o = document.createElement('option'); o.value = n; o.textContent = n;
      themeSel.appendChild(o);
    }
    const saved = localStorage.getItem('myterm-theme');
    if (saved && THEMES[saved]) {
      themeSel.value = saved;
      applyTheme(saved);
    }
    themeSel.addEventListener('change', () => {
      applyTheme(themeSel.value);
      focusTerminal();
    });

    function applyTheme(name) {
      const t = THEMES[name];
      if (!t) return;
      // Apply to every live terminal, not just the visible one.
      for (const e of terminals.values()) {
        if (e.term) e.term.options.theme = t;
      }
      document.body.style.background = t.background;
      localStorage.setItem('myterm-theme', name);

      // Update UI colors
      if (name === 'Light') {
        document.documentElement.style.setProperty('--toolbar-bg', '#eeeeea');
        document.documentElement.style.setProperty('--border', '#d0d2d8');
        document.documentElement.style.setProperty('--muted', '#808590');
        document.documentElement.style.setProperty('--text', '#3d3f4a');
        document.documentElement.style.setProperty('--accent', '#4a7ecb');
        document.documentElement.style.setProperty('--accent-dim', 'rgba(74,126,203,0.10)');
        document.documentElement.style.setProperty('--danger', '#c9435d');
        document.documentElement.style.setProperty('--success', '#4a9e5e');
        document.documentElement.style.setProperty('--panel-bg', '#ffffff');
        document.documentElement.style.setProperty('--row-line', 'rgba(0,0,0,0.06)');
        document.documentElement.style.setProperty('--act-hover', 'rgba(0,0,0,0.06)');
      } else {
        document.documentElement.style.setProperty('--toolbar-bg', '#000000');
        document.documentElement.style.setProperty('--border', '#2a2a2a');
        document.documentElement.style.setProperty('--muted', '#707070');
        document.documentElement.style.setProperty('--text', '#ffffff');
        document.documentElement.style.setProperty('--accent', '#7aa2f7');
        document.documentElement.style.setProperty('--accent-dim', 'rgba(122,162,247,0.12)');
        document.documentElement.style.setProperty('--danger', '#f7768e');
        document.documentElement.style.setProperty('--success', '#9ece6a');
        document.documentElement.style.setProperty('--panel-bg', '#0d0d0d');
        document.documentElement.style.setProperty('--row-line', 'rgba(255,255,255,0.04)');
        document.documentElement.style.setProperty('--act-hover', 'rgba(255,255,255,0.08)');
      }
    }

    function isMobile() { return window.innerWidth <= 700; }

    // Auto-fit: keep the terminal fitted to its container without a manual
    // click. window.resize only fires on browser-window changes, but the
    // container also resizes when the toolbar wraps (many tabs), when CSS
    // vars (--vh) update, or when the app first becomes visible. A
    // ResizeObserver on the terminal element catches all of these. The fit
    // itself is rAF-debounced so a burst of size changes (drag, keyboard
    // animation) coalesces into one layout pass instead of thrashing.
    let fitRaf = 0;
    function scheduleFit() {
      if (!fitAddon || !term) return;
      // Re-fitting mid-IME-composition reflows the page and can make Android
      // dismiss the candidate window; compositionend re-fits instead.
      if (composing) return;
      if (fitRaf) cancelAnimationFrame(fitRaf);
      fitRaf = requestAnimationFrame(() => {
        fitRaf = 0;
        if (!fitAddon || !term) return;
        // A fit re-lays-out the scroll area; keep the user glued to the bottom
        // if that's where they were.
        const buf = term.buffer && term.buffer.active;
        const wasBottom = buf ? buf.viewportY >= buf.baseY : true;
        fitAddon.fit();
        if (wasBottom) { try { term.scrollToBottom(); } catch (_) {} }
        if (typeof repositionHandles === 'function') repositionHandles();
        updateJumpBottom(activeEntry());
      });
    }
    // One observer on the terminal stack for the life of the page. It fires
    // when the container changes size (window resize, toolbar wrap, --vh
    // changes, first show); only the active pane needs a fresh fit, hidden
    // panes are fitted when they become active.
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => scheduleFit());
      ro.observe($('terminal'));
    }
    // Auto-fit button: re-fit terminal to container and notify backend
    fitBtn.addEventListener('click', () => {
      if (!fitAddon || !term) return;
      fitAddon.fit();
      const w = activeWs();
      if (w) w.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      focusTerminal();
    });

    // ---- File transfer (upload / download) ----
    // POST /upload with the raw file as the request body (XHR for progress),
    // GET /download via fetch + Blob. Both auth with the token in a header so
    // it never lands in URLs/logs. With a dir it writes into that folder;
    // otherwise the server stages the file. onDone receives the saved paths.
    function uploadFiles(files, dir, onDone) {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      const arr = Array.from(files);
      const paths = [];
      let done = 0;
      const finish = () => { done++; if (done === arr.length && onDone) onDone(paths); };
      for (const f of arr) {
        const xhr = new XMLHttpRequest();
        const fallback = `paste-${Date.now()}-${arr.indexOf(f)}` +
          (f.type && f.type.startsWith('image/') ? '.' + f.type.split('/')[1].replace('jpeg', 'jpg') : '');
        const name = f.name || fallback;
        let url = `/upload?session=${encodeURIComponent(currentSession)}&name=${encodeURIComponent(name)}`;
        if (dir) url += `&dir=${encodeURIComponent(dir)}`;
        xhr.open('POST', url);
        xhr.setRequestHeader('X-Myterm-Token', currentToken);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) showToast(`上传 ${name} ${Math.round(e.loaded / e.total * 100)}%`);
        };
        xhr.onload = () => {
          if (xhr.status === 200) {
            let p = null;
            try { p = JSON.parse(xhr.responseText).path; } catch (_) {}
            if (p) paths.push(p);
            // Show where it landed — pasted files go to the staging folder,
            // pane uploads to the browsed directory.
            showToast(p ? `${name} → ${p}` : `${name} 上传完成`);
          } else if (xhr.status === 413) showToast('文件过大');
          else showToast('上传失败 ' + xhr.status);
          finish();
        };
        xhr.onerror = () => { showToast('上传失败'); finish(); };
        xhr.send(f);
      }
    }

    // ---- File manager ----
    // A directory browser living in the sidebar as the 文件 pane, so it
    // docks beside the terminal on desktop instead of covering it. Lists
    // the session's cwd by default; navigation builds absolute paths. Same
    // token+session auth as upload/download. Reuses uploadFiles() (with a
    // dir arg) for uploads and the /download Blob pattern for downloads.
    let fmPathNow = null, fmLoading = false, fmSelectedName = null;

    function fmtSize(n) {
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' K';
      if (n < 1073741824) return (n / 1048576).toFixed(1) + ' M';
      return (n / 1073741824).toFixed(1) + ' G';
    }
    function fmtTime(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    async function fmFetch(url) {
      const r = await fetch(url, { headers: { 'X-Myterm-Token': currentToken } });
      if (r.status === 401) { showToast('未授权'); return null; }
      if (!r.ok) { showToast('失败 ' + r.status); return null; }
      return r;
    }

    async function loadFm(p = '') {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      fmLoading = true;
      fmSelectedName = null;
      updateFmDownloadBtn();
      fmList.innerHTML = '<div class="fm-empty">加载中…</div>';
      try {
        const r = await fmFetch(`/fs/list?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(p)}`);
        if (!r) { fmLoading = false; return; }
        const data = await r.json();
        fmPathNow = data.path;
        fmPath.textContent = data.path || '/';
        renderFm(data.entries);
        updateFmDownloadBtn();
      } catch (_) { showToast('加载失败'); }
      fmLoading = false;
    }

    // path.join isn't available client-side; small helper instead.
    function fmJoin(base, name) {
      if (!base) return name;
      if (base.endsWith('/')) return base + name;
      return base + '/' + name;
    }

    function renderFm(entries) {
      fmList.innerHTML = '';
      if (!entries.length) {
        fmList.innerHTML = '<div class="fm-empty">空目录</div>';
        return;
      }
      for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'fm-row' + (e.dir ? ' dir' : '');
        const ico = document.createElement('span');
        ico.className = 'fm-ico';
        ico.textContent = e.dir ? (e.link ? '⇲' : '▸') : (e.link ? '↳' : '·');
        const name = document.createElement('span');
        name.className = 'fm-name';
        name.textContent = e.name;
        const size = document.createElement('span');
        size.className = 'fm-size';
        size.textContent = e.dir ? '' : fmtSize(e.size);
        const time = document.createElement('span');
        time.className = 'fm-time';
        time.textContent = fmtTime(e.mtime);
        const act = document.createElement('span');
        act.className = 'fm-act';
        if (e.dir) {
          const dl = document.createElement('button');
          dl.textContent = '下载';
          dl.title = '下载整个文件夹（打包 zip）';
          dl.addEventListener('click', (ev) => { ev.stopPropagation(); downloadFolderFromFm(e.name); });
          act.appendChild(dl);
        }
        const rn = document.createElement('button');
        rn.textContent = '改名';
        rn.title = '重命名';
        rn.addEventListener('click', (ev) => { ev.stopPropagation(); fmRename(e); });
        const del = document.createElement('button');
        del.className = 'fm-del';
        del.textContent = '删除';
        del.title = '删除';
        del.addEventListener('click', (ev) => { ev.stopPropagation(); fmDelete(e); });
        act.append(rn, del);
        row.append(ico, name, size, time, act);
        if (e.dir) {
          row.addEventListener('click', () => loadFm(fmJoin(fmPathNow, e.name)));
        } else {
          if (fmSelectedName === e.name) row.classList.add('selected');
          row.addEventListener('click', () => {
            fmSelectedName = e.name;
            fmList.querySelectorAll('.fm-row.selected').forEach(r => r.classList.remove('selected'));
            row.classList.add('selected');
            updateFmDownloadBtn();
          });
        }
        fmList.appendChild(row);
      }
    }

    function updateFmDownloadBtn() {
      if (fmDownloadBtn) fmDownloadBtn.disabled = !fmSelectedName;
    }

    async function downloadFromFm(name) {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      const p = fmJoin(fmPathNow, name);
      try {
        const r = await fmFetch(`/download?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(p)}`);
        if (!r) return;
        const blob = await r.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        URL.revokeObjectURL(a.href);
        showToast('已下载 ' + name);
      } catch (_) { showToast('下载失败'); }
    }

    async function downloadFolderFromFm(name) {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      const p = fmJoin(fmPathNow, name);
      showToast('打包下载 ' + name + ' …');
      try {
        const r = await fmFetch(`/download?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(p)}`);
        if (!r) return;
        const blob = await r.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name + '.zip';
        document.body.appendChild(a); a.click(); a.remove();
        URL.revokeObjectURL(a.href);
        showToast('已下载 ' + name + '.zip');
      } catch (_) { showToast('下载失败'); }
    }

    async function fmRename(e) {
      const to = prompt('重命名 ' + e.name + ' 为', e.name);
      if (!to || to === e.name) return;
      const r = await fmFetch(`/fs/rename?session=${encodeURIComponent(currentSession)}&from=${encodeURIComponent(fmJoin(fmPathNow, e.name))}&to=${encodeURIComponent(fmJoin(fmPathNow, to))}`, { method: 'POST' });
      if (!r) return;
      showToast('已重命名');
      loadFm(fmPathNow);
    }

    async function fmDelete(e) {
      if (!confirm('删除 ' + e.name + (e.dir ? '（目录及其内容）' : '') + '？')) return;
      const r = await fmFetch(`/fs?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(fmJoin(fmPathNow, e.name))}`, { method: 'DELETE' });
      if (!r) return;
      showToast('已删除');
      loadFm(fmPathNow);
    }

    async function fmMkdirAct() {
      const name = prompt('新建文件夹名', 'new-folder');
      if (!name) return;
      const r = await fmFetch(`/fs/mkdir?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(fmJoin(fmPathNow, name))}`, { method: 'POST' });
      if (!r) return;
      showToast('已创建');
      loadFm(fmPathNow);
    }

    // The toolbar ▤ button mirrors "sidebar open on the 文件 pane".
    function updateFilesBtn() {
      if (filesBtn) filesBtn.classList.toggle('active', ccOpen && ccPane === 'files');
    }
    function openFm() {
      if (!ccOpen) { setCcPane('files'); openCcDrawer(); }
      else if (ccPane !== 'files') setCcPane('files');
      updateFilesBtn();
    }
    filesBtn.addEventListener('click', () => {
      if (ccOpen && ccPane === 'files') closeCcDrawer();
      else openFm();
    });
    fmRefresh.addEventListener('click', () => loadFm(fmPathNow));
    // Jump straight to the staging folder where pasted / dropped images land.
    fmStagingBtn.addEventListener('click', async () => {
      if (!currentToken) { showToast('未连接'); return; }
      const r = await fmFetch('/staging');
      if (!r) return;
      try {
        const j = await r.json();
        if (j && j.dir) loadFm(j.dir);
      } catch (_) { showToast('加载失败'); }
    });
    fmUp.addEventListener('click', () => {
      if (!fmPathNow) return;
      const parent = fmPathNow.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
      loadFm(parent);
    });
    fmMkdir.addEventListener('click', fmMkdirAct);
    fmUploadBtn.addEventListener('click', () => fmFileInput.click());
    fmDownloadBtn.addEventListener('click', () => {
      if (!fmSelectedName) return;
      downloadFromFm(fmSelectedName);
    });
    fmFileInput.addEventListener('change', () => {
      if (fmFileInput.files.length) uploadFiles(fmFileInput.files, fmPathNow, () => loadFm(fmPathNow));
      fmFileInput.value = '';
    });
    // Drag-and-drop upload into the panel.
    // Clicking anywhere in the pane moves keyboard focus into it so a paste
    // targets the pane (routed to the browsed folder by the paste handler)
    // instead of the terminal's hidden textarea.
    fm.addEventListener('pointerdown', () => { try { fm.focus({ preventScroll: true }); } catch (_) { fm.focus(); } });
    fm.addEventListener('dragover', (e) => { if (e.dataTransfer) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; fm.classList.add('dragover'); } });
    fm.addEventListener('dragleave', (e) => { if (e.target === fm) fm.classList.remove('dragover'); });
    fm.addEventListener('drop', (e) => {
      e.preventDefault(); fm.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files.length && fmPathNow) uploadFiles(e.dataTransfer.files, fmPathNow, () => loadFm(fmPathNow));
    });

    // ---- Keyboard-safe viewport (mobile) ----
    // On iOS the soft keyboard overlays the page without firing window
    // resize, so the terminal bottom stays hidden behind it. Bind the app
    // height to visualViewport.height and re-fit the terminal when it
    // changes. --vh is set synchronously (smooth with the keyboard
    // animation); the actual xterm fit runs in a rAF to avoid layout thrash.
    let vvRaf = 0;
    function applyViewport() {
      const vv = window.visualViewport;
      document.documentElement.style.setProperty('--vh', vv ? vv.height + 'px' : '100%');
      if (composing) return; // don't reflow under the IME's candidate window
      if (vvRaf) cancelAnimationFrame(vvRaf);
      vvRaf = requestAnimationFrame(() => {
        vvRaf = 0;
        if (!fitAddon || !term) return;
        const buf = term.buffer && term.buffer.active;
        const wasBottom = buf ? buf.viewportY >= buf.baseY : true;
        fitAddon.fit();
        if (wasBottom) { try { term.scrollToBottom(); } catch (_) {} }
        updateJumpBottom(activeEntry());
      });
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewport);
      window.visualViewport.addEventListener('scroll', applyViewport);
    }
    window.addEventListener('resize', applyViewport);
    // Seed --vh immediately: on mobile, 100% of the layout viewport can be
    // taller than the visible area (address bar), clipping the bottom rows.
    applyViewport();
    // Re-fit once the app becomes visible (login screen → terminal).
    document.addEventListener('visibilitychange', () => { if (!document.hidden) applyViewport(); });

    // Pretty name for a session: user rename → terminal title (OSC) →
    // short id. Claude Code sets its title to "✳ Claude Code", which also
    // doubles as the detection signal for the quick bar.
    function displayName(s) {
      if (!s) return '';
      if (s.name) return s.name;
      const e = terminals.get(s.id);
      // Only promote the terminal title to a tab label when it identifies
      // Claude Code — shells set verbose "user@host: ~/dir" titles that
      // would crowd the tab strip.
      if (e && e.oscTitle && /claude/i.test(e.oscTitle)) {
        const t = e.oscTitle.replace(/^[^\p{L}\p{N}]+/u, '').trim();
        if (t) return t;
      }
      return 't-' + String(s.id).slice(0, 4);
    }

    // Close a tab after the user confirms. Works for any session, including
    // the one currently connected — if we delete the active session we switch
    // to another remaining tab (or spawn a fresh one) so the terminal isn't
    // left pointing at a dead pty. Used by the desktop × button, the mobile
    // toolbar ✕ and the mobile sidebar.
    function requestCloseTab(id) {
      const s = sessions.get(id) || { id };
      const name = displayName(s) || (id === currentSession ? '当前标签页' : '标签页');
      askConfirm(`关闭标签页「${name}」？\n标签页里的终端进程会被结束。`, () => doCloseTab(id));
    }

    function doCloseTab(id) {
      const wasCurrent = id === currentSession;
      sessionOrder = sessionOrder.filter(x => x !== id);
      saveOrder();
      const e = terminals.get(id);
      // Tell the server to kill the pty; use the session's own socket when
      // available, otherwise any authenticated one.
      const sender = (e && e.ws && e.ws.readyState === WebSocket.OPEN) ? e.ws : activeWs();
      if (sender) sender.send(JSON.stringify({ type: 'delete', sessionId: id }));
      disposeSession(id);
      sessions.delete(id);
      if (wasCurrent) {
        const other = orderedSessions()[0];
        if (other) setActive(other.id, { pushUrl: true });
        else newSession();
      } else {
        updateTabs();
      }
    }

    // Set by a finished drag so the following click doesn't switch tabs.
    let suppressTabClick = false;

    function updateTabs() {
      tabList.innerHTML = '';
      const list = orderedSessions();
      for (const s of list) {
        const div = document.createElement('div');
        div.className = 'tab' + (s.id === currentSession ? ' active' : '');
        div.dataset.id = s.id;
        const disp = displayName(s);
        div.title = disp;
        const ent = terminals.get(s.id);
        if (ent && ent.unread) div.classList.add('unread');

        // Active dot
        const dot = document.createElement('span');
        dot.className = 'tdot';
        if (!s.active) dot.style.background = 'var(--muted)';

        // Name (editable)
        const nameSpan = document.createElement('span');
        nameSpan.className = 'tname';
        nameSpan.textContent = disp;
        nameSpan.addEventListener('dblclick', () => startRename(s.id));

        // Delete button (desktop: hover-revealed ×). On touch the inline
        // tab strip is hidden in favor of the sidebar drawer, so this ×
        // only matters on desktop. Always asks for confirmation.
        const del = document.createElement('button');
        del.className = 'del-btn';
        del.textContent = '×';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          requestCloseTab(s.id);
        });

        div.appendChild(dot);
        div.appendChild(nameSpan);
        if (ent && ent.working) div.appendChild(ccEl('span', 'tbusy'));
        div.appendChild(del);

        div.addEventListener('click', (e) => {
          if (suppressTabClick) return;
          // Clicks inside the rename input (or on the ×) shouldn't switch tabs.
          if (e.target.closest && e.target.closest('input')) return;
          if (s.id !== currentSession) switchSession(s.id);
        });

        setupTabDrag(div);
        tabList.appendChild(div);
      }
      reconcileOrder();
      if (drawerOpen) renderTabDrawer();
    }

    // Pointer-based drag reordering (mouse on desktop; the strip is hidden
    // on touch). The dragged tab moves with the pointer and the other tabs
    // slide around it; on release the DOM order becomes the saved order.
    function setupTabDrag(div) {
      div.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest('.del-btn') || e.target.closest('input')) return;
        const startX = e.clientX;
        let dragging = false;

        const onMove = (ev) => {
          if (!dragging) {
            if (Math.abs(ev.clientX - startX) < 6) return;
            dragging = true;
            div.classList.add('dragging');
            try { div.setPointerCapture(e.pointerId); } catch (_) {}
          }
          // Auto-scroll the strip when dragging near either edge.
          const lr = tabList.getBoundingClientRect();
          if (ev.clientX < lr.left + 24) tabList.scrollLeft -= 12;
          else if (ev.clientX > lr.right - 24) tabList.scrollLeft += 12;
          // Insert before the first tab whose midpoint is right of the pointer.
          let before = null;
          for (const t of tabList.querySelectorAll('.tab')) {
            if (t === div) continue;
            const r = t.getBoundingClientRect();
            if (ev.clientX < r.left + r.width / 2) { before = t; break; }
          }
          if (before) tabList.insertBefore(div, before);
          else tabList.appendChild(div);
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          if (!dragging) return;
          div.classList.remove('dragging');
          try { div.releasePointerCapture(e.pointerId); } catch (_) {}
          sessionOrder = Array.from(tabList.querySelectorAll('.tab')).map(t => t.dataset.id);
          saveOrder();
          suppressTabClick = true;
          setTimeout(() => { suppressTabClick = false; }, 0);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    }

    // ---- Mobile tab sidebar (drawer) ----
    // On touch the inline tab strip is hidden; a ☰ button opens this
    // left drawer listing every session as full-width rows. Closing a
    // tab lives here (a deliberate × on a row you had to open the drawer
    // to reach) instead of next to the name on a swipe-able strip.
    const tabDrawer = $('tab-drawer');
    const tdOverlay = $('td-overlay');
    const tdList = $('td-list');
    const tabsBtn = $('tabs-btn');
    let drawerOpen = false;

    function renderTabDrawer() {
      if (!tdList) return;
      tdList.innerHTML = '';
      const list = orderedSessions();
      if (!list.length) {
        tdList.innerHTML = '<div class="fm-empty">无标签页</div>';
        return;
      }
      for (const s of list) {
        const row = document.createElement('div');
        row.className = 'td-row' + (s.id === currentSession ? ' active' : '');
        row.dataset.id = s.id;
        const grip = document.createElement('span');
        grip.className = 'td-grip';
        grip.textContent = '≡';
        grip.title = '拖动排序';
        const dot = document.createElement('span');
        dot.className = 'td-dot';
        if (!s.active) dot.style.background = 'var(--muted)';
        const name = document.createElement('span');
        name.className = 'td-name';
        name.textContent = displayName(s);
        const del = document.createElement('button');
        del.className = 'td-del';
        del.textContent = '×';
        del.title = '关闭';
        del.addEventListener('click', (e) => { e.stopPropagation(); requestCloseTab(s.id); });
        row.addEventListener('click', (e) => {
          if (e.target.closest('.td-grip')) return;
          const id = s.id;
          closeDrawer();
          if (id !== currentSession) switchSession(id);
        });
        grip.addEventListener('pointerdown', (e) => { startRowDrag(e, row, grip); });
        row.append(grip, dot, name, del);
        tdList.appendChild(row);
      }
    }

    // Drag-to-reorder for drawer rows via the ≡ grip (the row body keeps
    // normal tap-to-switch and scroll behaviour).
    function startRowDrag(e, row, grip) {
      e.preventDefault();
      e.stopPropagation();
      try { grip.setPointerCapture(e.pointerId); } catch (_) {}
      row.classList.add('dragging');
      const onMove = (ev) => {
        // Auto-scroll the list near its edges while dragging.
        const lr = tdList.getBoundingClientRect();
        if (ev.clientY < lr.top + 40) tdList.scrollTop -= 12;
        else if (ev.clientY > lr.bottom - 40) tdList.scrollTop += 12;
        let before = null;
        for (const r of tdList.querySelectorAll('.td-row')) {
          if (r === row) continue;
          const rect = r.getBoundingClientRect();
          if (ev.clientY < rect.top + rect.height / 2) { before = r; break; }
        }
        if (before) tdList.insertBefore(row, before);
        else tdList.appendChild(row);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        row.classList.remove('dragging');
        try { grip.releasePointerCapture(e.pointerId); } catch (_) {}
        sessionOrder = Array.from(tdList.querySelectorAll('.td-row')).map(r => r.dataset.id);
        saveOrder();
        updateTabs();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    }
    function openDrawer() {
      if (ccOpen) closeCcDrawer();
      drawerOpen = true;
      renderTabDrawer();
      tabDrawer.classList.add('open');
      tdOverlay.classList.add('open');
    }
    function closeDrawer() {
      drawerOpen = false;
      tabDrawer.classList.remove('open');
      tdOverlay.classList.remove('open');
      focusTerminal();
    }
    tabsBtn.addEventListener('click', () => drawerOpen ? closeDrawer() : openDrawer());
    tdOverlay.addEventListener('click', closeDrawer);
    tabDrawer.querySelector('.td-close').addEventListener('click', closeDrawer);
    tabDrawer.querySelector('.td-new').addEventListener('click', () => { closeDrawer(); newSession(); });

    function startRename(id) {
      const item = tabList.querySelector(`[data-id="${id}"]`);
      if (!item) return;
      const s = sessions.get(id);
      const nameSpan = item.querySelector('.tname');
      const input = document.createElement('input');
      input.className = 'tname-input';
      input.value = s.name || '';
      input.placeholder = 'name...';
      nameSpan.replaceWith(input);
      input.focus();
      input.select();

      const finish = () => {
        const newName = input.value.trim() || null;
        s.name = newName;
        const entry = terminals.get(s.id);
        const sender = (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) ? entry.ws : activeWs();
        if (sender) sender.send(JSON.stringify({ type: 'rename', sessionId: s.id, name: newName }));
        updateTabs();
      };
      input.addEventListener('blur', finish);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish();
        if (e.key === 'Escape') { input.value = s.name || ''; finish(); }
      });
    }

    // ==================== Session lifecycle ====================
    // Each tab owns a pane <div>, an xterm instance and a WebSocket. The
    // server binds one socket to one session, so a persistent socket per
    // tab keeps background terminals live (they keep parsing output) and
    // makes switching a pure display toggle: no reconnect, no history
    // replay, scroll position and Claude Code's screen state preserved.

    const termStack = $('terminal');

    function createTerminalEntry(id, opts = {}) {
      const el = document.createElement('div');
      el.className = 'term-pane';
      el.dataset.id = id;
      termStack.appendChild(el);
      const entry = {
        id, el, term: null, fitAddon: null, wg: null, ws: null,
        closed: false, stale: false, oscTitle: '', isClaude: false,
        claudeHinted: false,
        // Read-only share viewer (no input is forwarded).
        share: opts.share || null, readonly: !!opts.share,
        // Activity/notification state (background tabs).
        working: false, unread: false, activityTimer: null,
        lastOutputAt: 0, ccState: null, ccDetected: false,
        // Command to type once this fresh terminal is ready (e.g. resume).
        pendingCmd: null,
      };
      terminals.set(id, entry);
      connectEntry(entry);
      return entry;
    }

    function disposeSession(id) {
      const entry = terminals.get(id);
      if (!entry) return;
      entry.closed = true;
      if (entry.ws) {
        try { entry.ws.onclose = null; entry.ws.onerror = null; entry.ws.close(); } catch (_) {}
      }
      if (entry.term) { try { entry.term.dispose(); } catch (_) {} }
      try { entry.el.remove(); } catch (_) {}
      if (entry.activityTimer) { clearTimeout(entry.activityTimer); entry.activityTimer = null; }
      ccCache.delete(id);
      if (ccConfigFor === id) { ccConfig = null; ccConfigFor = null; }
      pendingInput.delete(id);
      terminals.delete(id);
      if (currentSession === id) {
        term = null; fitAddon = null;
      }
    }

    function connectEntry(entry) {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new WebSocket(`${proto}://${location.host}/ws?session=${encodeURIComponent(entry.id)}`);
      entry.ws = sock;
      entry.stale = false;
      if (entry.id === currentSession) setStatus(false);

      sock.onopen = () => {
        if (entry.closed) { try { sock.close(); } catch (_) {} return; }
        sock.send(JSON.stringify(entry.share
          ? { type: 'auth', share: entry.share }
          : { type: 'auth', token: currentToken, session: entry.id }));
        // Deliver anything typed while the socket was still connecting. The
        // server processes messages in order, so this lands after auth.
        if (!entry.share) flushPendingInput(entry);
      };

      sock.onmessage = (ev) => {
        if (entry.closed) return;
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (_) { /* raw terminal bytes */ }

        if (!entry.term) {
          // The first useful message is 'session'; anything before it is
          // dropped (the server sends session before history).
          if (msg && msg.type === 'session') initTerminal(entry, msg);
          return;
        }
        if (!msg) { entry.term.write(ev.data); noteOutput(entry); return; }
        if (msg.type === 'history') {
          entry.term.write(sanitizeForReplay(msg.data));
        } else if (msg.type === 'sessions') {
          // Every socket receives the broadcast; process it from the active
          // one only to avoid redundant renders/teardowns.
          if (entry.id === currentSession) applySessionsList(msg.list);
        } else if (msg.type === 'notice') {
          entry.term.write(msg.text);
        }
      };

      sock.onclose = (event) => {
        if (entry.closed) return;
        const isActive = entry.id === currentSession;
        if (isActive) setStatus(false);

        if (event.code === 1008) {
          // Auth failure or rate limit
          const reason = event.reason || 'Authentication failed';
          if (entry.term && isActive) {
            entry.term.write(`\r\n\x1b[31m[${reason}]\x1b[0m\r\n`);
          } else if (!entry.term) {
            // Failed before a terminal existed (bad token / rate limit):
            // drop the phantom tab so it doesn't linger after a later login.
            disposeSession(entry.id);
            sessions.delete(entry.id);
            sessionOrder = sessionOrder.filter(x => x !== entry.id);
            saveOrder();
            if (currentSession === entry.id) currentSession = null;
            updateTabs();
            errorMsg.textContent = reason;
            appEl.style.display = 'none';
            loginEl.style.display = 'flex';
          }
        } else if (entry.term && isActive) {
          entry.term.write('\r\n\x1b[31m[Reconnecting...]\x1b[0m\r\n');
        }

        if (isActive) {
          setTimeout(() => {
            if (!entry.closed && terminals.has(entry.id) && entry.id === currentSession) {
              reconnectEntry(entry);
            }
          }, 3000);
        } else {
          // Don't burn a socket on a tab nobody is looking at — rebuild it
          // from server history when it's next shown.
          entry.stale = true;
        }
      };

      sock.onerror = () => {
        if (entry.id === currentSession) {
          dbg.textContent = 'WebSocket连接失败！请检查网络';
          errorMsg.textContent = 'Connection failed.';
        }
      };
    }

    function initTerminal(entry, msg) {
      if (msg.readonly) {
        shareMode = true;
        entry.readonly = true;
        document.body.classList.add('readonly');
      }
      if (msg.id && msg.id !== entry.id) {
        // Defensive: the server normally echoes the id we sent.
        const oldId = entry.id;
        terminals.delete(oldId);
        entry.id = msg.id;
        entry.el.dataset.id = msg.id;
        terminals.set(msg.id, entry);
        sessions.delete(oldId);
        if (currentSession === oldId) currentSession = msg.id;
        sessionOrder = sessionOrder.map(x => (x === oldId ? msg.id : x));
      }
      if (!sessions.has(entry.id)) sessions.set(entry.id, { id: entry.id, name: null, active: 1 });

      const isActive = entry.id === currentSession;
      if (isActive) {
        loginEl.style.display = 'none';
        appEl.style.display = '';
      }

      const theme = THEMES[themeSel.value] || THEMES['Dark'];
      const t = new Terminal({
        cursorBlink: true, fontSize: isMobile() ? 12 : 14,
        fontFamily: '"Menlo", "Consolas", "Courier New", monospace',
        // Deep scrollback so long Claude Code / build output stays
        // reachable when scrolling back up.
        scrollback: 10000,
        theme,
      });
      const fa = new FitAddon.FitAddon();
      t.loadAddon(fa);
      try {
        const wg = new WebglAddon.WebglAddon();
        t.loadAddon(wg);
        wg.onContextLoss(() => { try { wg.dispose(); } catch (_) {} entry.wg = null; });
        entry.wg = wg;
      } catch (_) {}
      t.open(entry.el);
      guardTerminalIme(t);
      entry.term = t;
      entry.fitAddon = fa;
      // The pane is already visible for the active session, so fit before
      // the history replay arrives — otherwise the transcript would be
      // written at xterm's default 80 columns and re-wrapped afterwards.
      try { fa.fit(); } catch (_) {}

      t.onData(d => {
        if (entry.readonly) return;
        const w = entry.ws;
        if (w && w.readyState === WebSocket.OPEN) w.send(JSON.stringify({ type: 'data', data: d }));
      });
      t.onResize(({ cols, rows }) => {
        if (entry.readonly) return;
        const w = entry.ws;
        if (w && w.readyState === WebSocket.OPEN) w.send(JSON.stringify({ type: 'resize', cols, rows }));
        if (entry.id === currentSession) repositionHandles();
      });
      // Make http(s) URLs in the output clickable.
      t.registerLinkProvider({
        provideLinks(y, callback) {
          let line;
          try { line = t.buffer.active.getLine(y - 1); } catch (_) { line = null; }
          if (!line) return callback(undefined);
          const text = line.translateToString(true);
          const re = /https?:\/\/[^\s"'<>`]+/g;
          const links = [];
          let m;
          while ((m = re.exec(text))) {
            links.push({
              range: { start: { x: m.index + 1, y }, end: { x: m.index + m[0].length, y } },
              text: m[0],
              activate: (ev, url) => {
                try { window.open(url, '_blank', 'noopener'); } catch (_) {}
              },
            });
          }
          callback(links.length ? links : undefined);
        },
      });
      // Claude Code sets an OSC title like "✳ Claude Code". Use it both as
      // the tab label (when the user hasn't renamed the tab) and as the
      // signal for the quick-action bar.
      t.onTitleChange(title => {
        entry.oscTitle = title || '';
        const wasClaude = entry.isClaude;
        entry.isClaude = /claude/i.test(entry.oscTitle);
        if (entry.id === currentSession) {
          if (entry.isClaude && !wasClaude && !entry.claudeHinted) {
            entry.claudeHinted = true;
            showToast('Claude Code：滑动或 PgUp/PgDn 回看，Ctrl+O 看记录');
          }
        }
        updateTabs();
      });
      // Keep the mobile selection handles glued to the text while the
      // viewport scrolls (per-terminal; background panes are ignored).
      const vp = entry.el.querySelector('.xterm-viewport');
      if (vp) vp.addEventListener('scroll', () => {
        if (entry.id !== currentSession) return;
        repositionHandles();
        updateJumpBottom(entry);
      }, { passive: true });
      // xterm's own scroll signal (after ydisp is updated) keeps the pill in
      // sync when native momentum scrolling outruns the DOM scroll event.
      t.onScroll(() => { if (entry.id === currentSession) updateJumpBottom(entry); });

      if (!isActive) return;

      term = t;
      fitAddon = fa;
      setStatus(true);
      updateTabs();
      requestAnimationFrame(() => {
        if (entry.id !== currentSession || !entry.fitAddon) return;
        entry.fitAddon.fit();
        entry.term.scrollToBottom();
        updateJumpBottom(entry);
        if (entry.readonly) return;
        const w = entry.ws;
        if (w && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify({ type: 'resize', cols: entry.term.cols, rows: entry.term.rows }));
        }
        if (isMobile()) openMobileInput();
        else entry.term.focus();
        repositionHandles();
        if (entry.pendingCmd) {
          // Fresh tab created from the history panel: run the queued
          // command once the shell has had a moment to start.
          const cmd = entry.pendingCmd;
          entry.pendingCmd = null;
          setTimeout(() => {
            const sock = entry.ws;
            if (sock && sock.readyState === WebSocket.OPEN) {
              sock.send(JSON.stringify({ type: 'data', data: cmd + '\r' }));
            }
          }, 450);
        }
      });
    }

    // Rebuild a session's terminal from scratch when its socket needs to be
    // reopened while it's active. The server replays the full history, so a
    // fresh buffer is required to avoid duplicating the transcript.
    function reconnectEntry(entry) {
      if (entry.closed || !terminals.has(entry.id)) return;
      if (entry.ws) {
        try { entry.ws.onclose = null; entry.ws.onerror = null; entry.ws.close(); } catch (_) {}
      }
      if (entry.term) {
        if (entry.id === currentSession) clearSel();
        try { entry.term.dispose(); } catch (_) {}
        entry.term = null; entry.fitAddon = null; entry.wg = null;
        entry.el.innerHTML = '';
        if (entry.id === currentSession) { term = null; fitAddon = null; }
      }
      connectEntry(entry);
    }

    // Show a session: toggle panes, sync globals/URL/tab strip. Never tears
    // down the previous session.
    function setActive(id, { pushUrl = true } = {}) {
      if (id === currentSession && terminals.has(id)) {
        const e0 = terminals.get(id);
        if (e0.term) { if (isMobile()) openMobileInput(); else e0.term.focus(); }
        return;
      }
      clearSel();
      if (searchOpen) closeSearch();
      // A different session has a different cwd — reset any browsed state in
      // the file pane so it can't show the previous session's paths. When
      // the drawer is showing 文件 it is reloaded against the new session
      // below; otherwise it opens at the new cwd next time.
      const fmWasOpen = ccOpen && ccPane === 'files';
      fmPathNow = null;
      fmSelectedName = null;

      if (pushUrl) {
        const url = new URL(window.location);
        url.searchParams.set('session', id);
        window.history.pushState({}, '', url);
      }

      const switching = currentSession != null && currentSession !== id;
      currentSession = id;
      try { localStorage.setItem('myterm-last-session', id); } catch (_) {}
      if (!sessions.has(id)) sessions.set(id, { id, name: null, active: 1 });
      if (!sessionOrder.includes(id)) { sessionOrder.push(id); saveOrder(); }

      let entry = terminals.get(id);
      if (!entry) entry = createTerminalEntry(id);
      for (const [sid, e] of terminals) e.el.classList.toggle('active', sid === id);
      if (entry) entry.unread = false;
      // iOS only opens the soft keyboard when focus() runs inside the tap
      // gesture — the rAF below is too late. Refocus synchronously on switch.
      if (switching && isMobile() && !entry.readonly && !shareMode) openMobileInput();

      term = entry.term || null;
      fitAddon = entry.fitAddon || null;
      updateTabs();
      setStatus(entry.ws && entry.ws.readyState === WebSocket.OPEN);

      if (entry.stale) reconnectEntry(entry);

      requestAnimationFrame(() => {
        if (currentSession !== id) return;
        if (entry.fitAddon && entry.term) {
          entry.fitAddon.fit();
          // Switching tabs should land on the newest output.
          entry.term.scrollToBottom();
          updateJumpBottom(entry);
          const w = entry.ws;
          if (w && w.readyState === WebSocket.OPEN) {
            w.send(JSON.stringify({ type: 'resize', cols: entry.term.cols, rows: entry.term.rows }));
          }
          if (isMobile()) openMobileInput();
          else entry.term.focus();
        }
        repositionHandles();
      });

      // Keep the status drawer in sync with the newly active tab.
      if (ccOpen) {
        ccHistoryFor = null;
        if (ccPane === 'chat') { ccMsgs = null; ccMsgsFor = null; renderCcChat(); }
        scheduleCcPoll(120);
        if (fmWasOpen) loadFm();
      }
    }

    function switchSession(id) {
      setActive(id, { pushUrl: true });
    }

    function newSession() {
      // Generate a fresh session id client-side so the new terminal gets its
      // own backend session (getSession auto-creates on first connect)
      // without having to open a new browser window/tab.
      const id = genSessionId();
      if (!sessionOrder.includes(id)) { sessionOrder.push(id); saveOrder(); }
      sessions.set(id, { id, name: null, active: 1 });
      setActive(id, { pushUrl: true });
    }

    // Reconcile the server's session list with ours. Entries we created
    // optimistically (not yet confirmed by the server) are protected from
    // being reaped by an older broadcast; confirmed entries that vanished
    // were deleted elsewhere and get torn down.
    function applySessionsList(list) {
      const seen = new Set();
      for (const s of list) {
        const prev = sessions.get(s.id) || {};
        sessions.set(s.id, {
          id: s.id, name: s.name, active: s.active, srvSeen: true, oscTitle: prev.oscTitle,
          cwd: s.cwd || prev.cwd || null,
          project: s.project || prev.project || null,
          projectLabel: s.projectLabel || prev.projectLabel || null,
        });
        seen.add(s.id);
      }
      for (const [id, meta] of Array.from(sessions)) {
        if (seen.has(id) || !meta.srvSeen) continue;
        sessions.delete(id);
        sessionOrder = sessionOrder.filter(x => x !== id);
        const wasCurrent = id === currentSession;
        if (terminals.has(id)) disposeSession(id);
        if (wasCurrent) {
          const other = orderedSessions()[0];
          if (other) setActive(other.id, { pushUrl: true });
          else newSession();
          return;
        }
      }
      saveOrder();
      updateTabs();
    }

    // Ask the server which tabs exist (live + restored from disk). Returns
    // null when the token is rejected or the network is down, in which case
    // the caller falls back to a brand-new session id.
    async function fetchServerSessions(token) {
      try {
        const r = await fetch('/sessions', { headers: { 'X-Myterm-Token': token } });
        if (!r.ok) return null;
        const j = await r.json();
        return Array.isArray(j.sessions) ? j.sessions : null;
      } catch (_) { return null; }
    }

    async function startSession(token, requestedId) {
      currentToken = token;
      let id = requestedId || null;
      // Always fetch the server's session list up front — even when the URL
      // carries ?session=<id> (it does after switching tabs). Seeding from the
      // full list in one go is what preserves the saved tab order: without it
      // updateTabs() prunes sessionOrder down to the single active id and the
      // other tabs get re-appended in the server's broadcast order (most
      // recently active first), so every reload reshuffles the strip.
      const list = await fetchServerSessions(token);
      if (list && list.length) {
        const byId = new Map(list.map(s => [s.id, s]));
        // Seed the tab strip so every existing tab is visible immediately,
        // keeping this browser's saved order and appending unknown ids.
        const ordered = [];
        for (const cand of sessionOrder) {
          if (byId.has(cand) && !ordered.includes(cand)) ordered.push(cand);
        }
        for (const s of list) if (!ordered.includes(s.id)) ordered.push(s.id);
        sessionOrder = ordered;
        for (const s of list) {
          const prev = sessions.get(s.id) || {};
          sessions.set(s.id, {
            id: s.id, name: s.name, active: s.attached ? 1 : 0,
            srvSeen: true, oscTitle: prev.oscTitle,
            cwd: s.cwd || prev.cwd || null,
            project: s.project || prev.project || null,
            projectLabel: s.projectLabel || prev.projectLabel || null,
          });
        }
        saveOrder();
        // Pick the tab to attach to when the URL didn't name one. Order of
        // preference: this browser's last-used tab → first saved-order tab →
        // the server's most recently active tab.
        if (!id) {
          try { id = localStorage.getItem('myterm-last-session'); } catch (_) { id = null; }
          if (!id || !byId.has(id)) {
            id = null;
            for (const cand of sessionOrder) {
              if (byId.has(cand)) { id = cand; break; }
            }
          }
          if (!id) id = list[0].id;
        }
      } else if (!list) {
        // /sessions was unreachable (old server / transient error). Reuse
        // the tab this browser had last instead of spawning a duplicate.
        if (!id) {
          try { id = localStorage.getItem('myterm-last-session'); } catch (_) { id = null; }
        }
      }
      if (!id) id = genSessionId();
      if (!sessionOrder.includes(id)) { sessionOrder.push(id); saveOrder(); }
      if (!sessions.has(id)) sessions.set(id, { id, name: null, active: 1 });
      // Attaching to an existing tab must not rewrite the URL — a reload
      // should still pick the then-current tab.
      setActive(id, { pushUrl: false });
      // Desktop: the sidebar (Claude status / history / file manager) is open
      // by default — it docks on the right and the terminal narrows instead of
      // being covered. Respect an explicit close from a previous visit, and
      // leave it closed on mobile where it overlays the terminal.
      if (!isMobile() && !ccOpen) {
        let pref = null;
        try { pref = localStorage.getItem('myterm-cc-open'); } catch (_) {}
        if (pref !== '0') openCcDrawer();
      }
    }

    // Read-only viewer: the URL carries a share token instead of the access
    // token. The WebSocket auths with it and the server pins the session.
    function startSharedSession(share) {
      shareMode = true;
      document.body.classList.add('readonly');
      loginEl.style.display = 'none';
      appEl.style.display = '';
      const tmpId = 'share-' + Math.random().toString(16).slice(2, 10);
      sessions.set(tmpId, { id: tmpId, name: '只读共享', active: 1 });
      currentSession = tmpId;
      createTerminalEntry(tmpId, { share });
      updateTabs();
    }

    newBtn.addEventListener('click', newSession);

    // Close the currently active session (mobile toolbar ✕), after the
    // confirmation dialog. doCloseTab switches to another remaining tab (or
    // spawns a fresh one) so the terminal never points at a dead pty.
    const closeBtn = $('close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        if (currentSession) requestCloseTab(currentSession);
      });
    }

    function setStatus(on) { statusDot.className = 'tb-status' + (on ? '' : ' offline'); }

    // ==================== Init ====================
    // Fix #2: No sensitive info in debug display
    dbg.textContent = 'JS loaded ✓';
    const up = new URLSearchParams(window.location.search);
    const us = up.get('session');
    const ushare = up.get('share');
    // Try URL token (backward compat), then sessionStorage
    let ut = up.get('token') || sessionStorage.getItem('myterm-token');
    if (ut && !up.get('token')) {
      // Token came from sessionStorage, not URL — still valid
    }
    if (ushare) {
      startSharedSession(ushare);
    } else if (ut) {
      startSession(ut, us);
    } else {
      loginEl.style.display = 'flex';
    }
    connectBtn.addEventListener('click', () => {
      const t = tokenInput.value.trim();
      if (t) {
        sessionStorage.setItem('myterm-token', t); // Store for reconnects
        startSession(t, us);
      }
    });
    tokenInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const t = tokenInput.value.trim();
        if (t) {
          sessionStorage.setItem('myterm-token', t);
          startSession(t, us);
        }
      }
    });
    dbg.textContent = 'Script completed successfully';
    } catch(e) {
      dbg.textContent = 'ERROR: ' + e.message;
    }
