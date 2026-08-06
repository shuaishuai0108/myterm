    // debug
    dbg.textContent = 'Script starting...';
    try {
    // ==================== Themes ====================
    const THEMES = {
      Dark: {
        background:'#1a1b26',foreground:'#a9b1d6',cursor:'#c0caf5',cursorAccent:'#1a1b26',selectionBackground:'#33467c',
        black:'#32344a',red:'#f7768e',green:'#9ece6a',yellow:'#e0af68',blue:'#7aa2f7',magenta:'#bb9af7',cyan:'#7dcfff',white:'#a9b1d6',
        brightBlack:'#444b71',brightRed:'#f7768e',brightGreen:'#9ece6a',brightYellow:'#e0af68',brightBlue:'#7aa2f7',brightMagenta:'#bb9af7',brightCyan:'#7dcfff',brightWhite:'#c0caf5',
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
    const uploadBtn = $('upload-btn'), downloadBtn = $('download-btn'), fileInput = $('file-input');
    const tabList = $('tab-list');
    const newBtn = $('new-btn');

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

    let ws = null, term = null, fitAddon = null;
    let currentToken = null, currentSession = null;
    let sessions = new Map();
    let imeOpen = false;
    const mobileInput = $('mobile-input');
    const mobilePasteBtn = $('mobile-paste-btn');

    // ---- Mobile input bridge ----
    // On mobile, xterm.js key events are unreliable. We use a hidden <textarea>
    // as the real input target — the virtual keyboard types into it, and we
    // forward the characters to the terminal.
    function openMobileInput() {
      // Don't disturb the IME buffer mid-composition.
      if (composing) return;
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
    mobileInput.addEventListener('blur', () => { imeOpen = false; stopRepeat(); });

    let composing = false;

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
        if (!ws || ws.readyState !== WebSocket.OPEN || composing) { stopRepeat(); return; }
        ws.send(JSON.stringify({ type: 'data', data }));
        repeatTimer = setTimeout(kick, 70);
      };
      // Slight pause before repeating, to match OS feel.
      repeatTimer = setTimeout(kick, 380);
    }

    // Flush whatever committed text is sitting in the buffer textarea, then
    // clear it. Called on input (non-composing) and on compositionend.
    function flushInput() {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const val = mobileInput.value;
      if (!val) return;
      ws.send(JSON.stringify({ type: 'data', data: val }));
      mobileInput.value = '';
    }

    // Track IME composition so we only forward committed characters, not the
    // intermediate pinyin/kanji candidates. Without this, raw pinyin letters
    // get typed straight into the shell on CJK input methods.
    mobileInput.addEventListener('compositionstart', () => { composing = true; stopRepeat(); });
    mobileInput.addEventListener('compositionend', () => {
      composing = false;
      flushInput();
    });
    mobileInput.addEventListener('keyup', (e) => { if (e.key === 'Backspace') stopRepeat(); });

    // ---- Accessory key bar (mobile) ----
    // The soft keyboard's Backspace doesn't fire reliable keydown repeats on
    // iOS, so long-press delete only dropped one char. These buttons are
    // driven by pointer events we fully control, so ⌫ can repeat on hold.
    // Using <div> (not <button>) keeps focus on the hidden input so the
    // keyboard stays up.
    const KEYMAP = {
      BS: '\x7f', UP: '\x1b[A', DOWN: '\x1b[B', LEFT: '\x1b[D',
      RIGHT: '\x1b[C', TAB: '\t', ESC: '\x1b', CTRLC: '\x03',
    };
    function sendKey(seq) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'data', data: seq }));
      }
    }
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
            try {
              const text = await navigator.clipboard.readText();
              if (text) sendKey(text);
            } catch (err) {
              // Clipboard blocked — fall back to the OS paste menu via textarea
              mobileInput.value = '';
              mobileInput.focus();
            }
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

    // Also capture keydown as a fallback (desktop-like keyboards)
    mobileInput.addEventListener('keydown', (e) => {
      // While the IME is composing, hand all keys (Enter to confirm a
      // candidate, arrows to navigate, Backspace inside the composition)
      // back to the IME — don't send them to the terminal.
      if (composing || e.isComposing) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (e.key === 'Enter') {
        ws.send(JSON.stringify({ type: 'data', data: '\r' }));
        e.preventDefault();
      } else if (e.key === 'Backspace') {
        // OS-supplied repeats (Android) are handled by the timer below; skip
        // them here to avoid double-deletes. iOS doesn't repeat at all, so
        // the timer is what makes long-press delete work on iPhone.
        if (e.repeat) { e.preventDefault(); return; }
        ws.send(JSON.stringify({ type: 'data', data: '\x7f' }));
        e.preventDefault();
        startRepeat('\x7f');
      } else if (e.key === 'Tab') {
        ws.send(JSON.stringify({ type: 'data', data: '\t' }));
        e.preventDefault();
      } else if (e.key === 'Escape') {
        ws.send(JSON.stringify({ type: 'data', data: '\x1b' }));
        e.preventDefault();
      } else if (e.key === 'ArrowUp') {
        ws.send(JSON.stringify({ type: 'data', data: '\x1b[A' }));
        e.preventDefault();
      } else if (e.key === 'ArrowDown') {
        ws.send(JSON.stringify({ type: 'data', data: '\x1b[B' }));
        e.preventDefault();
      } else if (e.key === 'ArrowLeft') {
        ws.send(JSON.stringify({ type: 'data', data: '\x1b[D' }));
        e.preventDefault();
      } else if (e.key === 'ArrowRight') {
        ws.send(JSON.stringify({ type: 'data', data: '\x1b[C' }));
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
    let longPressed = false;          // long-press fired this gesture
    const LP_MS = 480, LP_MOVE = 8;

    function clearLP() { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } }

    wrap.addEventListener('touchstart', (e) => {
      if (!isMobile()) return;
      touchStartXY = null; longPressed = false; lpXY = null; clearLP();
      // The trigger button & its menu handle their own pointer/touch logic;
      // don't treat a press there as a terminal long-press or tap-to-type.
      if (e.target.closest('#menu-group')) return;
      const t = e.touches[0];
      touchStartXY = { x: t.clientX, y: t.clientY };
      lpXY = { x: t.clientX, y: t.clientY };
      lpTimer = setTimeout(() => {
        lpTimer = null;
        if (!lpXY) return;
        // Mark the gesture; the actual clipboard write happens on touchend,
        // which is still a user gesture (browsers — iOS especially — reject
        // clipboard writes from a setTimeout because transient activation
        // is gone by then).
        longPressed = true;
        showToast('松开复制');
      }, LP_MS);
    }, { passive: true });

    // Capture phase: runs before xterm's touchmove on #terminal. Cancel the
    // long-press once the finger actually pans (a sub-pixel tremor shouldn't
    // cancel it), then stop xterm's manual scroll so native momentum is the
    // only scroll driver.
    wrap.addEventListener('touchmove', (e) => {
      if (!isMobile()) return;
      if (lpTimer && lpXY) {
        const t = e.touches[0];
        if (Math.hypot(t.clientX - lpXY.x, t.clientY - lpXY.y) > LP_MOVE) clearLP();
      }
      e.stopImmediatePropagation();
    }, { capture: true, passive: true });

    wrap.addEventListener('touchend', (e) => {
      clearLP(); lpXY = null;
      if (!isMobile() || !touchStartXY) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartXY.x, dy = t.clientY - touchStartXY.y;
      touchStartXY = null;
      if (Math.hypot(dx, dy) > 10) return;          // it was a scroll
      if (longPressed) {
        // Long-press confirmed → copy now, inside the touchend user gesture
        // so the clipboard write is allowed (it would be blocked from a
        // setTimeout on iOS / non-secure contexts).
        longPressed = false;
        const text = getWordAtPoint(t.clientX, t.clientY);
        if (text) copyText(text); else showToast('无内容');
        return;
      }
      if (e.target.closest('#mobile-paste-btn')) return;
      if (e.target.closest('#key-pop')) return;
      // A genuine tap → focus the hidden input inside the user gesture (iOS
      // requires this) so the virtual keyboard appears.
      e.preventDefault();
      openMobileInput();
    }, { passive: false });

    // Desktop / non-touch: click focuses the terminal directly.
    wrap.addEventListener('click', () => {
      if (!isMobile() && term) term.focus();
    });

    // ---- Long-press → copy word/line (mobile) ----
    // Long-pressing the terminal copies the word under the finger (falls
    // back to the whole line if there's no word there), like the native iOS
    // text callout. We read the buffer directly instead of driving xterm's
    // mouse selection, which would focus its helper textarea and pop the
    // keyboard — not what you want mid-copy. No focus, no scroll disruption.
    // This only *reads* the text; the clipboard write happens in touchend
    // (see gesture block) so it runs inside a user gesture.
    function getWordAtPoint(clientX, clientY) {
      if (!term) return '';
      try {
        // term.buffer may be the active buffer directly (older xterm) or a
        // namespace with .active — handle both.
        const buf = (term.buffer && term.buffer.active) || term.buffer;
        const el = $('terminal');
        const rect = el.getBoundingClientRect();
        const cellW = term.cols ? rect.width / term.cols : 0;
        const cellH = term.rows ? rect.height / term.rows : 0;
        if (cellW <= 0 || cellH <= 0) return '';
        const col = Math.max(0, Math.floor((clientX - rect.left) / cellW));
        const rowV = Math.max(0, Math.floor((clientY - rect.top) / cellH));
        const line = buf.getLine(buf.viewportY + rowV);
        if (!line) return '';
        const full = line.translateToString(true);
        const isWord = c => /[\w一-鿿]/.test(c);
        let s = Math.min(col, full.length - 1), e = s;
        if (s >= 0) {
          while (s > 0 && isWord(full[s - 1])) s--;
          while (e < full.length && isWord(full[e])) e++;
        }
        let text = e > s ? full.slice(s, e) : '';
        if (!text) text = full.trim();            // no word → copy whole line
        return text;
      } catch (_) { return ''; }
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

    // ---- Trigger button: tap to expand/collapse the shortcut menu ----
    // The menu only toggles via this button; tapping elsewhere (terminal,
    // menu items) does not close it, and none of these taps affect the
    // soft-keyboard state. A long-press-drag sets dragMoved, in which case
    // we suppress the toggle (see setupDragBtn below).
    let dragMoved = false;
    mobilePasteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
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
    });

    function applyTheme(name) {
      const t = THEMES[name];
      if (!t) return;
      if (term) term.options.theme = t;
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
      } else {
        document.documentElement.style.setProperty('--toolbar-bg', '#16161e');
        document.documentElement.style.setProperty('--border', '#292e42');
        document.documentElement.style.setProperty('--muted', '#565b7a');
        document.documentElement.style.setProperty('--text', '#a9b1d6');
        document.documentElement.style.setProperty('--accent', '#7aa2f7');
        document.documentElement.style.setProperty('--accent-dim', 'rgba(122,162,247,0.12)');
        document.documentElement.style.setProperty('--danger', '#f7768e');
        document.documentElement.style.setProperty('--success', '#9ece6a');
      }
    }

    function isMobile() { return window.innerWidth <= 700; }

    // Auto-fit button: re-fit terminal to container and notify backend
    fitBtn.addEventListener('click', () => {
      if (!fitAddon || !term) return;
      fitAddon.fit();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    });

    // ---- File transfer (upload / download) ----
    // POST /upload with the raw file as the request body (XHR for progress),
    // GET /download via fetch + Blob. Both auth with the token in a header so
    // it never lands in URLs/logs. Uploads land in the session's current cwd
    // and the server echoes the path into the terminal.
    function uploadFiles(files) {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      for (const f of Array.from(files)) {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/upload?session=${encodeURIComponent(currentSession)}&name=${encodeURIComponent(f.name)}`);
        xhr.setRequestHeader('X-Myterm-Token', currentToken);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) showToast(`上传 ${f.name} ${Math.round(e.loaded / e.total * 100)}%`);
        };
        xhr.onload = () => {
          if (xhr.status === 200) showToast(`${f.name} 上传完成`);
          else if (xhr.status === 413) showToast('文件过大');
          else showToast('上传失败 ' + xhr.status);
        };
        xhr.onerror = () => showToast('上传失败');
        xhr.send(f);
      }
    }
    uploadBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      if (fileInput.files.length) uploadFiles(fileInput.files);
      fileInput.value = '';
    });
    // Drag-and-drop onto the terminal area (desktop).
    wrap.addEventListener('dragover', (e) => { if (e.dataTransfer) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    wrap.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); uploadFiles(e.dataTransfer.files); }
    });

    downloadBtn.addEventListener('click', async () => {
      if (!currentToken || !currentSession) { showToast('未连接'); return; }
      // Prefill with the current selection (xterm selection), if any.
      let p = term ? term.getSelection().trim() : '';
      p = (prompt('下载文件路径（服务器，可相对当前目录）', p) || '').trim();
      if (!p) return;
      try {
        const r = await fetch(`/download?session=${encodeURIComponent(currentSession)}&path=${encodeURIComponent(p)}`, {
          headers: { 'X-Myterm-Token': currentToken },
        });
        if (!r.ok) { showToast('下载失败 ' + r.status); return; }
        const blob = await r.blob();
        let name = p;
        const cd = r.headers.get('content-disposition') || '';
        const m = cd.match(/filename="?([^"]+)"?/);
        if (m) { try { name = decodeURIComponent(m[1]); } catch (_) {} }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name.split('/').pop();
        document.body.appendChild(a); a.click(); a.remove();
        URL.revokeObjectURL(a.href);
        showToast('已下载 ' + a.download);
      } catch (_) { showToast('下载失败'); }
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
      if (vvRaf) cancelAnimationFrame(vvRaf);
      vvRaf = requestAnimationFrame(() => {
        vvRaf = 0;
        if (fitAddon && term) fitAddon.fit();
      });
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewport);
      window.visualViewport.addEventListener('scroll', applyViewport);
    }

    function updateTabs() {
      tabList.innerHTML = '';
      const list = Array.from(sessions.values());
      for (const s of list) {
        const div = document.createElement('div');
        div.className = 'tab' + (s.id === currentSession ? ' active' : '');
        div.dataset.id = s.id;
        div.title = s.name || ('t-' + s.id.slice(0, 4));

        // Active dot
        const dot = document.createElement('span');
        dot.className = 'tdot';
        if (!s.active) dot.style.background = 'var(--muted)';

        // Name (editable)
        const nameSpan = document.createElement('span');
        nameSpan.className = 'tname';
        nameSpan.textContent = s.name || ('t-' + s.id.slice(0, 4));
        nameSpan.addEventListener('dblclick', () => startRename(s.id));

        // Delete button
        const del = document.createElement('button');
        del.className = 'del-btn';
        del.textContent = '×';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          if (s.id === currentSession) return;
          if (ws) ws.send(JSON.stringify({ type: 'delete', sessionId: s.id }));
          sessions.delete(s.id);
          updateTabs();
        });

        div.appendChild(dot);
        div.appendChild(nameSpan);
        div.appendChild(del);

        div.addEventListener('click', (e) => {
          if (e.target === del || e.target === nameSpan?.querySelector?.('input')) return;
          if (s.id !== currentSession) switchSession(s.id);
        });

        tabList.appendChild(div);
      }
    }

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
        if (ws) ws.send(JSON.stringify({ type: 'rename', sessionId: s.id, name: newName }));
        updateTabs();
      };
      input.addEventListener('blur', finish);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish();
        if (e.key === 'Escape') { input.value = s.name || ''; finish(); }
      });
    }

    function switchSession(id) {
      if (id === currentSession) return;
      const url = new URL(window.location);
      url.searchParams.set('session', id);
      window.history.pushState({}, '', url);
      cleanup();
      connect(currentToken, id);
    }

    function newSession() {
      // Generate a fresh session id client-side so the new terminal gets its
      // own backend session (getSession auto-creates on first connect) without
      // having to open a new browser window/tab.
      const arr = new Uint8Array(4);
      crypto.getRandomValues(arr);
      const id = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
      const url = new URL(window.location);
      url.searchParams.set('session', id);
      window.history.pushState({}, '', url);
      cleanup();
      connect(currentToken, id);
    }

    newBtn.addEventListener('click', newSession);

    function setStatus(on) { statusDot.className = 'tb-status' + (on ? '' : ' offline'); }

    function cleanup() {
      if (ws) { ws.onclose = null; ws.close(); ws = null; }
      if (term) { term.dispose(); term = null; fitAddon = null; }
    }

    function connect(token, session) {
      currentToken = token;
      // Fix #1: No token in URL — auth via first message
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const wsUrl = `${proto}://${location.host}/ws${session ? '?session=' + encodeURIComponent(session) : ''}`;

      setStatus(false);
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        // Fix #1: Send auth as first message
        ws.send(JSON.stringify({ type: 'auth', token, session: session || null }));
      };

      ws.onmessage = (ev) => {
        if (!term) {
          // Check for auth failure before terminal is created
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'session') {
              // Auth succeeded — initialize terminal
              currentSession = msg.id;
              loginEl.style.display = 'none';
              appEl.style.display = '';
              setStatus(true);

              const theme = THEMES[themeSel.value] || THEMES['Dark'];
              applyTheme(themeSel.value);

              term = new Terminal({
                cursorBlink: true, fontSize: isMobile() ? 12 : 14,
                fontFamily: '"Menlo", "Consolas", "Courier New", monospace',
                theme,
              });
              fitAddon = new FitAddon.FitAddon();
              term.loadAddon(fitAddon);
              try {
                const wg = new WebglAddon.WebglAddon();
                term.loadAddon(wg);
                wg.onContextLoss(() => wg.dispose());
              } catch (e) {}
              term.open($('terminal'));
              fitAddon.fit();

              term.onData(d => ws.send(JSON.stringify({ type: 'data', data: d })));
              term.onResize(({ cols, rows }) => ws.send(JSON.stringify({ type: 'resize', cols, rows })));
              window.addEventListener('resize', () => fitAddon.fit());

              if (isMobile()) {
                openMobileInput();
              } else {
                term.focus();
              }
            }
            return;
          } catch (e) {
            // Non-JSON data before terminal — write it
          }
        }

        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'history') {
            // Replayed scrollback may contain terminal *query* sequences a
            // previous program emitted (DA, OSC color, DECRQM, DSR…). Writing
            // them to the freshly-opened xterm makes it treat them as live
            // queries and re-emit the responses into the pty — and since the
            // querying program has usually exited by now, bash echoes them as
            // visible garbage on every switch. Strip query sequences before
            // replay; they render nothing visible, so nothing is lost.
            term.write(sanitizeForReplay(msg.data));
          } else if (msg.type === 'session') {
            currentSession = msg.id;
          } else if (msg.type === 'sessions') {
            for (const s of msg.list) {
              sessions.set(s.id, { id: s.id, name: s.name, active: s.active });
            }
            updateTabs();
          } else if (msg.type === 'notice') {
            // Server-side line (e.g. upload result) — render it in-place.
            if (term) term.write(msg.text);
          }
        } catch (e) {
          term.write(ev.data);
        }
      };

      ws.onclose = (event) => {
        setStatus(false);
        if (event.code === 1008) {
          // Auth failure or rate limit
          const reason = event.reason || 'Authentication failed';
          if (term) {
            term.write(`\r\n\x1b[31m[${reason}]\x1b[0m\r\n`);
          } else {
            errorMsg.textContent = reason;
            loginEl.style.display = 'flex';
          }
          setTimeout(() => { if (ws && ws.readyState === WebSocket.CLOSED) connect(token, session); }, 3000);
          return;
        }
        if (term) term.write('\r\n\x1b[31m[Reconnecting...]\x1b[0m\r\n');
        setTimeout(() => { if (ws && ws.readyState === WebSocket.CLOSED) connect(token, session); }, 3000);
      };
      ws.onerror = () => {
        dbg.textContent = 'WebSocket连接失败！请检查网络';
        errorMsg.textContent = 'Connection failed.';
      };
    }

    // ==================== Init ====================
    // Fix #2: No sensitive info in debug display
    dbg.textContent = 'JS loaded ✓';
    const up = new URLSearchParams(window.location.search);
    const us = up.get('session');
    // Try URL token (backward compat), then sessionStorage
    let ut = up.get('token') || sessionStorage.getItem('myterm-token');
    if (ut && !up.get('token')) {
      // Token came from sessionStorage, not URL — still valid
    }
    if (ut) {
      connect(ut, us);
    } else {
      loginEl.style.display = 'flex';
    }
    connectBtn.addEventListener('click', () => {
      const t = tokenInput.value.trim();
      if (t) {
        sessionStorage.setItem('myterm-token', t); // Store for reconnects
        connect(t, us);
      }
    });
    tokenInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const t = tokenInput.value.trim();
        if (t) {
          sessionStorage.setItem('myterm-token', t);
          connect(t, us);
        }
      }
    });
    dbg.textContent = 'Script completed successfully';
    } catch(e) {
      dbg.textContent = 'ERROR: ' + e.message;
    }
