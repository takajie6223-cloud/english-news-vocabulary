import { S, settings, setSiteGateState, siteBlocked, readIsTop, ctxAlive } from './site-gate.js';
import { detectContentDomain, isTwitchSite } from './adapters.js';
import { escapeHtml, escapeAttr, updateDock, ensureUi, systemPrefersDark } from './ui-shell.js';

// —— 实时取词双语字幕黑框（方案 A：tabCapture + offscreen；免费 L1：Chrome/原生 CC 联动）——
const LIVECAP_POS_KEY = 'rvLiveCapPos';
const LIVECAP_PREFS_KEY = 'rvLiveCapPrefs';
const LIVECAP_HISTORY_MAX = 50;
const LIVECAP_RECONNECT_MS = [500, 1000, 2000, 4000, 8000];
const WHISPER_START_CMD = 'whisper-server -m ggml-base.en.bin --host 127.0.0.1 --port 18080';
const CHROME_CC_SELS = '.a4cQT, [data-a-target="player-overlay-caption-container"], .player-captions-container__caption-line, .player-captions-container';
const liveCapZhInflight = new Set();
const liveCap = {
  active: false,
  status: 'idle', // idle | starting | listening | error
  backend: 'whisper', // whisper | deepgram | chrome-cc
  bilingual: true,
  error: '',
  errorCode: '',
  whisperUrl: '',
  currentEn: '',
  utteranceId: '',
  durationMs: 0,
  isFinal: false,
  pendingUpdate: null, // { text, isFinal, utteranceId, durationMs }
  hovering: false,
  tall: false,
  passthrough: false,
  history: [], // up to 50 { text, zh, utteranceId, durationMs, ts }
  zhMap: new Map(),
  port: null,
  portRetries: 0,
  portReconnectTimer: null,
  ccTimer: null,
  ccLastText: '',
  ccStableAt: 0,
  ccCommittedText: '',
  box: null,
  histEl: null,
  enEl: null,
  zhEl: null,
  errEl: null,
  dotEl: null,
  badgeEl: null,
  zhBtn: null,
  passBtn: null,
};

function liveCapBubbleOpen() {
  return !!(S.bubble && S.bubble.classList.contains('rv-show') && S.current && S.current.fromLiveCap);
}

function liveCapIsFrozen() {
  return !!(liveCap.hovering || liveCapBubbleOpen());
}

function liveCapTokenizeHtml(text) {
  const s = String(text || '');
  const re = /[A-Za-z][A-Za-z'\u2019-]*/g;
  let out = '';
  let last = 0;
  let idx = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out += escapeHtml(s.slice(last, m.index));
    const tok = m[0];
    out += `<span class="rv-lc-w" data-idx="${idx}" data-w="${escapeAttr(tok)}">${escapeHtml(tok)}</span>`;
    idx++;
    last = re.lastIndex;
  }
  if (last < s.length) out += escapeHtml(s.slice(last));
  return out;
}

function liveCapRenderHistory() {
  if (!liveCap.histEl) return;
  if (!liveCap.tall || !liveCap.history.length) {
    liveCap.histEl.hidden = true;
    return;
  }
  const items = liveCap.history.slice(-LIVECAP_HISTORY_MAX);
  const existingKeys = new Map();
  Array.from(liveCap.histEl.children).forEach(function (node) {
    const k = node.getAttribute('data-ukey');
    if (k) existingKeys.set(k, node);
  });

  const orderedNodes = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const ukey = String((it.utteranceId || '') + '|' + it.ts + '|' + it.text.slice(0, 40));
    const zh = liveCap.bilingual ? (liveCap.zhMap.get(it.text) || (S.ytSub && S.ytSub.cache.get(it.text)) || it.zh || '') : '';
    let row = existingKeys.get(ukey);
    if (!row) {
      row = document.createElement('div');
      row.className = 'rv-lc-hist-row';
      row.setAttribute('data-ukey', ukey);
      row.setAttribute('data-hi', String(i));
      const enSpan = document.createElement('span');
      enSpan.className = 'rv-lc-hist-en';
      enSpan.innerHTML = liveCapTokenizeHtml(it.text);
      row.appendChild(enSpan);
      if (zh) {
        const zhSpan = document.createElement('span');
        zhSpan.className = 'rv-lc-hist-zh';
        zhSpan.textContent = zh;
        row.appendChild(zhSpan);
      }
      existingKeys.set(ukey, row);
    } else {
      row.setAttribute('data-hi', String(i));
      let zhSpan = row.querySelector('.rv-lc-hist-zh');
      if (zh) {
        if (!zhSpan) {
          zhSpan = document.createElement('span');
          zhSpan.className = 'rv-lc-hist-zh';
          row.appendChild(zhSpan);
        }
        if (zhSpan.textContent !== zh) zhSpan.textContent = zh;
      } else if (zhSpan) {
        zhSpan.remove();
      }
    }
    orderedNodes.push(row);
  }

  // Remove dropped leading rows beyond LIVECAP_HISTORY_MAX without disturbing remaining committed nodes
  const keepSet = new Set(orderedNodes);
  Array.from(liveCap.histEl.children).forEach(function (child) {
    if (!keepSet.has(child)) child.remove();
  });
  for (let i = 0; i < orderedNodes.length; i++) {
    const node = orderedNodes[i];
    if (liveCap.histEl.children[i] !== node) {
      liveCap.histEl.insertBefore(node, liveCap.histEl.children[i] || null);
    }
  }
  liveCap.histEl.hidden = false;
  liveCap.histEl.scrollTop = liveCap.histEl.scrollHeight;
}

function liveCapSyncStateUi() {
  if (!liveCap.box) return;
  liveCap.box.hidden = !liveCap.active;
  const frozen = liveCapIsFrozen();
  liveCap.box.classList.toggle('rv-lc-frozen', frozen);
  liveCap.box.classList.toggle('rv-lc-tall', !!liveCap.tall);
  liveCap.box.classList.toggle('rv-lc-passthrough', !!liveCap.passthrough);
  if (liveCap.dotEl) {
    liveCap.dotEl.className = 'rv-lc-dot ' + (liveCap.status === 'error' ? 'error' : (frozen ? 'frozen' : liveCap.status));
  }
  if (liveCap.badgeEl) {
    liveCap.badgeEl.textContent = liveCap.backend === 'deepgram'
      ? 'Deepgram 流式'
      : (liveCap.backend === 'chrome-cc' ? '免费 CC 联动' : 'Whisper 识别');
  }
  if (liveCap.zhBtn) {
    liveCap.zhBtn.classList.toggle('rv-on', !!liveCap.bilingual);
  }
  if (liveCap.passBtn) {
    liveCap.passBtn.classList.toggle('rv-on', !!liveCap.passthrough);
  }
  if (liveCap.errEl) {
    if (liveCap.error) {
      const errSig = liveCap.error + '|' + (liveCap.errorCode || '');
      if (liveCap.errEl.getAttribute('data-err-sig') !== errSig) {
        liveCap.errEl.setAttribute('data-err-sig', errSig);
        const btnStyle = 'all:unset;cursor:pointer;padding:2px 7px;border-radius:5px;font-size:11px;background:rgba(255,255,255,0.14);color:#fff;margin-right:5px;';
        const hiBtnStyle = 'all:unset;cursor:pointer;padding:2px 7px;border-radius:5px;font-size:11px;background:#fa6400;color:#fff;margin-right:5px;';
        let actions = `<button type="button" data-lc-act="retry" style="${btnStyle}">重试连接</button>`;
        if (liveCap.errorCode === 'whisper_offline') {
          actions += `<button type="button" data-lc-act="copy-cmd" style="${btnStyle}">复制 Whisper 启动命令</button>`;
          actions += `<button type="button" data-lc-act="chrome-cc" style="${hiBtnStyle}">免费字幕联动</button>`;
        }
        liveCap.errEl.innerHTML =
          `<span>${escapeHtml(liveCap.error)}</span>` +
          `<div style="margin-top:5px;display:flex;flex-wrap:wrap;gap:4px;align-items:center;">${actions}</div>`;
      }
      liveCap.errEl.hidden = false;
    } else {
      liveCap.errEl.removeAttribute('data-err-sig');
      liveCap.errEl.textContent = '';
      liveCap.errEl.hidden = true;
    }
  }
  updateDock();
}

let liveCapRenderRaf = 0;

function liveCapRenderNow() {
  liveCapRenderRaf = 0;
  if (!liveCap.box || !liveCap.enEl || !liveCap.zhEl) return;
  const en = liveCap.currentEn;
  if (!en) {
    liveCap.enEl.className = 'rv-lc-en rv-lc-placeholder';
    liveCap.enEl.textContent = liveCap.status === 'starting'
      ? '正在启动音频捕获与语音识别…'
      : (liveCap.status === 'error'
        ? '语音识别暂未连上，可使用下方免费方案快速恢复'
        : (liveCap.backend === 'chrome-cc'
          ? '免费字幕联动中：自动捕获播放器 CC / Chrome 系统实时字幕（设置→无障碍→实时字幕）…'
          : '正在监听标签页英文音频，说话后自动显示可点词字幕…'));
    liveCap.zhEl.hidden = true;
    liveCap.zhEl.textContent = '';
  } else if (!liveCap.selectingTokens) {
    liveCap.enEl.className = 'rv-lc-en' + (liveCap.isFinal ? '' : ' rv-lc-interim');
    if (liveCap.isFinal) {
      liveCap.enEl.innerHTML = liveCapTokenizeHtml(en);
    } else {
      let tail = liveCap.enEl.querySelector('.rv-lc-interim-tail');
      if (!tail || liveCap.enEl.childNodes.length !== 1) {
        liveCap.enEl.textContent = '';
        tail = document.createElement('span');
        tail.className = 'rv-lc-interim-tail';
        liveCap.enEl.appendChild(tail);
      }
      tail.innerHTML = liveCapTokenizeHtml(en);
    }
    const zh = liveCap.bilingual ? (liveCap.zhMap.get(en) || S.ytSub && S.ytSub.cache.get(en) || '') : '';
    if (zh && liveCap.bilingual) {
      liveCap.zhEl.textContent = zh;
      liveCap.zhEl.hidden = false;
    } else {
      liveCap.zhEl.textContent = '';
      liveCap.zhEl.hidden = true;
    }
  }
  liveCapRenderHistory();
  liveCapSyncStateUi();
}

function liveCapRender() {
  if (!liveCap.box || !liveCap.enEl || !liveCap.zhEl) return;
  if (!liveCap.currentEn || liveCap.isFinal || typeof requestAnimationFrame !== 'function') {
    if (liveCapRenderRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(liveCapRenderRaf);
      liveCapRenderRaf = 0;
    }
    liveCapRenderNow();
    return;
  }
  if (liveCapRenderRaf) return;
  liveCapRenderRaf = requestAnimationFrame(liveCapRenderNow);
}

function liveCapFlushPending() {
  if (!liveCap.pendingUpdate || liveCapIsFrozen()) return;
  const next = liveCap.pendingUpdate;
  liveCap.pendingUpdate = null;
  liveCap.currentEn = next.text;
  liveCap.isFinal = next.isFinal;
  if (next.utteranceId) liveCap.utteranceId = next.utteranceId;
  if (next.durationMs != null) liveCap.durationMs = next.durationMs;
  liveCapRender();
}

function liveCapOnBubbleHide() {
  liveCapSyncStateUi();
  if (!liveCapIsFrozen()) liveCapFlushPending();
}

function liveCapPersistClip(utteranceId) {
  const id = String(utteranceId || '').trim();
  if (!id || !ctxAlive()) return;
  try {
    if (liveCap.port) {
      liveCap.port.postMessage({ type: 'LIVE_CAP_PERSIST_CLIP', utteranceId: id });
      return;
    }
  } catch (_) {}
  try {
    chrome.runtime.sendMessage({ type: 'LIVE_CAP_PERSIST_CLIP', utteranceId: id }).catch(function () {});
  } catch (_) {}
}

let liveCapPrefsTimer = null;
function liveCapPersistPrefsSoon() {
  if (liveCapPrefsTimer) clearTimeout(liveCapPrefsTimer);
  liveCapPrefsTimer = setTimeout(function () {
    liveCapPrefsTimer = null;
    try {
      const st = S.hooks.rvSubStorageLocal && S.hooks.rvSubStorageLocal();
      if (st && typeof st.set === 'function') {
        Promise.resolve(st.set({
          [LIVECAP_PREFS_KEY]: {
            fontSize: liveCap.fontSize || 16,
            opacity: Number(settings.liveCapOpacity) || 90,
          },
        })).catch(function () {});
      }
    } catch (_) {}
  }, 250);
}

function clampLiveCapPos() {
  try {
    if (!liveCap.box || !liveCap.box.classList.contains('rv-lc-dragged')) return;
    const curL = parseFloat(liveCap.box.style.left);
    const curT = parseFloat(liveCap.box.style.top);
    if (!isFinite(curL) || !isFinite(curT)) return;
    const nl = Math.max(8, Math.min(window.innerWidth - 180, curL));
    const nt = Math.max(8, Math.min(window.innerHeight - 60, curT));
    liveCap.box.style.left = Math.round(nl) + 'px';
    liveCap.box.style.top = Math.round(nt) + 'px';
  } catch (_) {}
}

function liveCapReadNativeOrChromeCc() {
  try {
    const els = document.querySelectorAll(CHROME_CC_SELS);
    if (els && els.length) {
      let buf = '';
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (!el || (el.querySelector && el.querySelector(CHROME_CC_SELS))) continue;
        const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) buf += (buf ? ' ' : '') + t;
      }
      if (buf) return buf.slice(-260).trim();
    }
    const v = S.hooks.findPlayableVideo && S.hooks.findPlayableVideo();
    if (v && v.textTracks && v.textTracks.length) {
      for (let i = 0; i < v.textTracks.length; i++) {
        const tr = v.textTracks[i];
        if (tr && tr.activeCues && tr.activeCues.length) {
          const parts = [];
          for (let j = 0; j < tr.activeCues.length; j++) {
            const ct = String(tr.activeCues[j].text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            if (ct) parts.push(ct);
          }
          const joined = parts.join(' ').trim();
          if (joined) return joined;
        }
      }
    }
  } catch (_) {}
  return '';
}

function liveCapStopChromeCcBridge() {
  if (liveCap.ccTimer) {
    clearInterval(liveCap.ccTimer);
    liveCap.ccTimer = null;
  }
  liveCap.ccLastText = '';
  liveCap.ccStableAt = 0;
  liveCap.ccCommittedText = '';
}

function liveCapStartChromeCcBridge() {
  liveCapStopChromeCcBridge();
  liveCap.active = true;
  liveCap.backend = 'chrome-cc';
  liveCap.status = 'listening';
  liveCap.error = '';
  liveCap.errorCode = '';
  liveCapEnsureUi();
  liveCapRender();
  liveCap.ccTimer = setInterval(function () {
    if (!liveCap.active || liveCap.backend !== 'chrome-cc') {
      liveCapStopChromeCcBridge();
      return;
    }
    const text = liveCapReadNativeOrChromeCc();
    if (!text) return;
    const now = Date.now();
    if (text !== liveCap.ccLastText) {
      // If previous line was different and not yet committed, commit it first
      if (liveCap.ccLastText && liveCap.ccLastText !== liveCap.ccCommittedText && text.indexOf(liveCap.ccLastText) !== 0) {
        liveCap.ccCommittedText = liveCap.ccLastText;
        liveCapHandleText({ text: liveCap.ccLastText, isFinal: true, backend: 'chrome-cc', bilingual: liveCap.bilingual });
      }
      liveCap.ccLastText = text;
      liveCap.ccStableAt = now;
      const endsSentence = /[.?!。？！]$/.test(text) && text.length >= 16;
      if (endsSentence && text !== liveCap.ccCommittedText) {
        liveCap.ccCommittedText = text;
        liveCapHandleText({ text, isFinal: true, backend: 'chrome-cc', bilingual: liveCap.bilingual });
      } else {
        liveCapHandleText({ text, isFinal: false, backend: 'chrome-cc', bilingual: liveCap.bilingual });
      }
    } else if (now - liveCap.ccStableAt >= 1400 && text !== liveCap.ccCommittedText) {
      liveCap.ccCommittedText = text;
      liveCapHandleText({ text, isFinal: true, backend: 'chrome-cc', bilingual: liveCap.bilingual });
    }
  }, 250);
}

function liveCapExportHistory() {
  try {
    const items = liveCap.history.slice(-LIVECAP_HISTORY_MAX);
    if (!items.length && liveCap.currentEn) {
      items.push({ text: liveCap.currentEn, zh: liveCap.zhMap.get(liveCap.currentEn) || '', ts: Date.now() });
    }
    if (!items.length) return;
    let md = '# ' + String(document.title || '实时字幕记录') + '（双语笔记）\n\n';
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const zh = liveCap.zhMap.get(it.text) || (S.ytSub && S.ytSub.cache.get(it.text)) || it.zh || '';
      const d = it.ts ? new Date(it.ts) : new Date();
      const clock = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
      md += `- **[${clock}]** ${it.text}${zh ? '\n  ' + zh : ''}\n`;
    }
    const safeName = (S.hooks.paraExportSafeName && S.hooks.paraExportSafeName(document.title || 'livecap')) || 'livecap';
    const stamp = (S.hooks.paraExportStamp && S.hooks.paraExportStamp()) || String(Date.now());
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName + '_实时字幕_' + stamp + '.md';
    a.click();
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 2000);
  } catch (_) {}
}

async function liveCapTranslateSentence(en, attempt) {
  if (!en || liveCap.zhMap.has(en) || (S.ytSub && S.ytSub.cache.has(en))) return;
  if (liveCapZhInflight.has(en)) return;
  liveCapZhInflight.add(en);
  try {
    const res = await chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: en, domain: detectContentDomain() });
    const zh = res && (res.text || res.meaning) ? String(res.text || res.meaning).trim() : '';
    if (!zh) {
      if (!attempt) {
        setTimeout(function () { liveCapTranslateSentence(en, 1); }, 900);
      }
      return;
    }
    if (liveCap.zhMap.size >= 300) liveCap.zhMap.delete(liveCap.zhMap.keys().next().value);
    liveCap.zhMap.set(en, zh);
    S.ytSub && S.ytSub.cache.set(en, zh);
    for (let i = 0; i < liveCap.history.length; i++) {
      if (liveCap.history[i].text === en) liveCap.history[i].zh = zh;
    }
    if (liveCap.currentEn === en && liveCap.box && !liveCap.box.hidden) {
      liveCapRender();
    } else if (liveCap.tall) {
      liveCapRenderHistory();
    }
    if (S.rvSub.open) S.hooks.rvSubRenderSoon();
  } catch (_) {
  } finally {
    liveCapZhInflight.delete(en);
  }
}

function liveCapRecordCue(en, meta) {
  if (!en) return;
  try {
    const v = S.hooks.findPlayableVideo();
    const startSec = v && isFinite(v.currentTime) ? Math.floor(v.currentTime) : null;
    const uttId = (meta && meta.utteranceId) || '';
    const durMs = (meta && meta.durationMs) || 0;
    const last = liveCap.history.length ? liveCap.history[liveCap.history.length - 1] : null;
    if (!last || last.text !== en) {
      liveCap.history.push({ text: en, zh: liveCap.zhMap.get(en) || '', utteranceId: uttId, durationMs: durMs, ts: Date.now() });
      if (liveCap.history.length > LIVECAP_HISTORY_MAX) liveCap.history.shift();
    }
    if (!S.rvSubSeenRows.has(en)) {
      if (S.rvSubSeenRows.size >= 500) S.rvSubSeenRows.delete(S.rvSubSeenRows.keys().next().value);
      S.rvSubSeenRows.set(en, {
        text: en,
        start: startSec,
        startMs: startSec != null ? startSec * 1000 : Date.now(),
        endMs: null,
        utteranceId: uttId,
      });
      if (S.rvSub.open) S.hooks.rvSubRenderSoon();
    }
  } catch (_) {}
}

function liveCapToggleFromDock() {
  if (!ctxAlive()) return;
  if (liveCap.active) {
    liveCapStopChromeCcBridge();
    liveCap.active = false;
    liveCap.status = 'idle';
    liveCap.error = '';
    liveCap.errorCode = '';
    liveCapSyncStateUi();
    chrome.runtime.sendMessage({ type: 'LIVE_CAP_STOP' }).catch(function () {});
  } else {
    liveCapStopChromeCcBridge();
    liveCap.active = true;
    liveCap.status = 'starting';
    liveCap.error = '';
    liveCap.errorCode = '';
    liveCapEnsureUi();
    liveCapRender();
    connectLiveCapPort();
    chrome.runtime.sendMessage({ type: 'LIVE_CAP_START' }).catch(function () {});
  }
}

function connectLiveCapPort() {
  try {
    if (!readIsTop() || !ctxAlive() || typeof chrome.runtime.connect !== 'function') return;
    if (liveCap.port) return;
    if (liveCap.portReconnectTimer) {
      clearTimeout(liveCap.portReconnectTimer);
      liveCap.portReconnectTimer = null;
    }
    const p = chrome.runtime.connect({ name: 'rv-livecap-port' });
    liveCap.port = p;
    liveCap.portRetries = 0;
    p.onMessage.addListener(function (msg) {
      if (!msg) return;
      if (msg.type === 'LIVE_CAP_STATE') {
        try { liveCapHandleState(msg); } catch (_) {}
      } else if (msg.type === 'LIVE_CAP_TEXT') {
        try { liveCapHandleText(msg); } catch (_) {}
      } else if (msg.type === 'LIVE_CAP_STATUS' && msg.session) {
        try {
          if (liveCap.backend !== 'chrome-cc') {
            liveCapHandleState({
              active: !!msg.session.active,
              status: msg.session.status,
              backend: msg.session.backend,
              bilingual: msg.session.bilingual,
              error: msg.session.error,
              errorCode: msg.session.errorCode,
            });
          }
        } catch (_) {}
      }
    });
    p.onDisconnect.addListener(function () {
      if (liveCap.port === p) liveCap.port = null;
      if (liveCap.active && liveCap.backend !== 'chrome-cc' && ctxAlive() && liveCap.portRetries < LIVECAP_RECONNECT_MS.length) {
        const delay = LIVECAP_RECONNECT_MS[liveCap.portRetries++];
        liveCap.portReconnectTimer = setTimeout(function () {
          liveCap.portReconnectTimer = null;
          if (!liveCap.active || liveCap.backend === 'chrome-cc' || !ctxAlive()) return;
          connectLiveCapPort();
          try {
            if (liveCap.port) liveCap.port.postMessage({ type: 'LIVE_CAP_STATUS' });
          } catch (_) {}
        }, delay);
      }
    });
  } catch (_) {
    liveCap.port = null;
  }
}

function liveCapEnsureUi() {
  if (!readIsTop()) return;
  ensureUi();
  if (!S.shadow || liveCap.box) return;
  const box = document.createElement('section');
  box.className = 'rv-livecap';
  box.id = 'rv-livecap';
  box.setAttribute('aria-label', '实时英文取词字幕');
  box.hidden = true;
  box.innerHTML =
    '<div class="rv-lc-head" id="rv-lc-head">' +
      '<span class="rv-lc-dot" id="rv-lc-dot"></span>' +
      '<span class="rv-lc-title">实时字幕</span>' +
      '<span class="rv-lc-badge" id="rv-lc-badge">Whisper</span>' +
      '<span class="rv-lc-freeze" id="rv-lc-freeze">❄ 悬停冻结中</span>' +
      '<div class="rv-lc-actions">' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-fdown" title="减小字幕字号">A-</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-fup" title="增大字幕字号">A+</button>' +
        '<input type="range" class="rv-lc-opacity" id="rv-lc-opacity" min="35" max="100" value="' + Math.round(Number(settings.liveCapOpacity) || 90) + '" title="背景不透明度" aria-label="字幕背景不透明度" />' +
        '<button type="button" class="rv-lc-btn rv-on" id="rv-lc-zh-btn" title="开/关双语中文翻译">译</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-save" title="收藏当前整句进生词本">★</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-list" title="查看全部逐句字幕">列</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-tall" title="展开/收起最近 50 句回看历史">↕</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-export" title="导出直播双语笔记（Markdown）">导出</button>' +
        '<button type="button" class="rv-lc-btn" id="rv-lc-pass" title="半透明穿透模式（不挡视频点击）">透</button>' +
        '<button type="button" class="rv-lc-btn rv-lc-close" id="rv-lc-close" title="关闭实时字幕">✕</button>' +
      '</div>' +
    '</div>' +
    '<div class="rv-lc-body">' +
      '<div class="rv-lc-history" id="rv-lc-history" hidden></div>' +
      '<p class="rv-lc-en rv-lc-placeholder" id="rv-lc-en"></p>' +
      '<p class="rv-lc-zh" id="rv-lc-zh" hidden></p>' +
      '<p class="rv-lc-err" id="rv-lc-err" hidden></p>' +
    '</div>';
  S.shadow.appendChild(box);
  liveCap.box = box;
  liveCap.histEl = box.querySelector('#rv-lc-history');
  liveCap.enEl = box.querySelector('#rv-lc-en');
  liveCap.zhEl = box.querySelector('#rv-lc-zh');
  liveCap.errEl = box.querySelector('#rv-lc-err');
  liveCap.dotEl = box.querySelector('#rv-lc-dot');
  liveCap.badgeEl = box.querySelector('#rv-lc-badge');
  liveCap.zhBtn = box.querySelector('#rv-lc-zh-btn');
  liveCap.passBtn = box.querySelector('#rv-lc-pass');

  // Restore persisted position & font/opacity prefs if saved
  try {
    const st = S.hooks.rvSubStorageLocal && S.hooks.rvSubStorageLocal();
    if (st && typeof st.get === 'function') {
      st.get([LIVECAP_POS_KEY, LIVECAP_PREFS_KEY]).then(function (d) {
        const pos = d && d[LIVECAP_POS_KEY];
        if (pos && isFinite(pos.left) && isFinite(pos.top) && liveCap.box) {
          liveCap.box.classList.add('rv-lc-dragged');
          liveCap.box.style.left = Math.max(8, Math.min(window.innerWidth - 180, pos.left)) + 'px';
          liveCap.box.style.top = Math.max(8, Math.min(window.innerHeight - 60, pos.top)) + 'px';
          liveCap.box.style.bottom = 'auto';
        }
        const prefs = d && d[LIVECAP_PREFS_KEY];
        if (prefs && liveCap.box) {
          if (isFinite(prefs.fontSize) && prefs.fontSize >= 12 && prefs.fontSize <= 26) {
            liveCap.fontSize = prefs.fontSize;
            settings.liveCapFontSize = prefs.fontSize;
            liveCap.box.style.setProperty('--rv-lc-fs', prefs.fontSize + 'px');
          }
          if (isFinite(prefs.opacity) && prefs.opacity >= 35 && prefs.opacity <= 100) {
            settings.liveCapOpacity = prefs.opacity;
            liveCap.box.style.setProperty('--rv-lc-alpha', String(prefs.opacity / 100));
            const slider = liveCap.box.querySelector('#rv-lc-opacity');
            if (slider) slider.value = String(Math.round(prefs.opacity));
          }
        }
      }).catch(function () {});
    }
  } catch (_) {}
  try {
    window.addEventListener('resize', clampLiveCapPos, { passive: true });
  } catch (_) {}

  // 错误栏内联动作（重试 / 复制 Whisper 启动命令 / 一键免费 CC 联动）
  if (liveCap.errEl) {
    liveCap.errEl.addEventListener('click', function (e) {
      const actBtn = e.target && e.target.closest ? e.target.closest('[data-lc-act]') : null;
      if (!actBtn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = actBtn.getAttribute('data-lc-act');
      if (act === 'retry') {
        liveCapStopChromeCcBridge();
        liveCap.status = 'starting';
        liveCap.error = '';
        liveCap.errorCode = '';
        liveCapRender();
        connectLiveCapPort();
        chrome.runtime.sendMessage({ type: 'LIVE_CAP_START' }).catch(function () {});
      } else if (act === 'copy-cmd') {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(WHISPER_START_CMD).catch(function () {});
          }
        } catch (_) {}
        actBtn.textContent = '已复制 ✓';
        setTimeout(function () { if (actBtn) actBtn.textContent = '复制 Whisper 启动命令'; }, 1800);
      } else if (act === 'chrome-cc') {
        liveCapStartChromeCcBridge();
      }
    });
  }

  box.addEventListener('pointerenter', function () {
    liveCap.hovering = true;
    liveCapSyncStateUi();
  });
  box.addEventListener('pointerleave', function () {
    liveCap.hovering = false;
    liveCapSyncStateUi();
    if (!liveCapIsFrozen()) liveCapFlushPending();
  });

  // 拖动移动黑框位置并持久化
  const headEl = box.querySelector('#rv-lc-head');
  let lcDrag = null;
  if (headEl) {
    headEl.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('button'))) return;
      const r = box.getBoundingClientRect();
      box.classList.add('rv-lc-dragged');
      box.style.left = Math.round(r.left) + 'px';
      box.style.top = Math.round(r.top) + 'px';
      box.style.bottom = 'auto';
      lcDrag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: r.left, top: r.top };
      if (e.cancelable !== false) e.preventDefault();
      try { headEl.setPointerCapture(e.pointerId); } catch (_) {}
    });
    headEl.addEventListener('pointermove', function (e) {
      if (!lcDrag || e.pointerId !== lcDrag.id) return;
      const nl = Math.max(8, Math.min(window.innerWidth - 180, lcDrag.left + (e.clientX - lcDrag.sx)));
      const nt = Math.max(8, Math.min(window.innerHeight - 60, lcDrag.top + (e.clientY - lcDrag.sy)));
      box.style.left = Math.round(nl) + 'px';
      box.style.top = Math.round(nt) + 'px';
    });
    const endLcDrag = function (e) {
      if (!lcDrag || (e && e.pointerId !== lcDrag.id)) return;
      try { headEl.releasePointerCapture(e.pointerId); } catch (_) {}
      lcDrag = null;
      try {
        const st = S.hooks.rvSubStorageLocal();
        if (st && typeof st.set === 'function') {
          Promise.resolve(st.set({ [LIVECAP_POS_KEY]: { left: parseFloat(box.style.left) || 8, top: parseFloat(box.style.top) || 8 } })).catch(function () {});
        }
      } catch (_) {}
    };
    headEl.addEventListener('pointerup', endLcDrag);
    headEl.addEventListener('pointercancel', endLcDrag);
  }

  // 历史回看行：点击英文单词直接查词；点击行其余区域切回主行
  if (liveCap.histEl) {
    liveCap.histEl.addEventListener('click', function (e) {
      const row = e.target && e.target.closest ? e.target.closest('.rv-lc-hist-row') : null;
      if (!row) return;
      e.stopPropagation();
      const hi = Number(row.getAttribute('data-hi'));
      const items = liveCap.history.slice(-LIVECAP_HISTORY_MAX);
      const item = items[hi];
      if (!item) return;
      const tok = e.target && e.target.closest ? e.target.closest('.rv-lc-w') : null;
      if (tok) {
        const word = String(tok.getAttribute('data-w') || '').trim();
        if (word && /^[A-Za-z]/.test(word)) {
          if (item.utteranceId) liveCapPersistClip(item.utteranceId);
          const r = tok.getBoundingClientRect();
          S.hooks.lookupAndShow(word, item.text, r, 'word', {
            fromCaption: true,
            fromLiveCap: true,
            captionLine: item.text,
            utteranceId: item.utteranceId || '',
            durationMs: item.durationMs || 0,
          }).then(function () {
            if (S.bubble && S.bubble.classList.contains('rv-show')) S.hooks.ytPauseForLookup();
          }).catch(function () {});
          liveCapSyncStateUi();
          return;
        }
      }
      liveCap.currentEn = item.text;
      liveCap.utteranceId = item.utteranceId || '';
      liveCap.durationMs = item.durationMs || 0;
      liveCap.isFinal = true;
      liveCapRender();
    });
  }

  // 头部功能按钮 + 字号/透明度控制
  liveCap.fontSize = Number(settings.liveCapFontSize) || 16;
  const applyLcStyle = function () {
    if (!liveCap.box) return;
    liveCap.box.style.setProperty('--rv-lc-fs', liveCap.fontSize + 'px');
    const alpha = Math.min(1, Math.max(0.35, (Number(settings.liveCapOpacity) || 90) / 100));
    liveCap.box.style.setProperty('--rv-lc-alpha', String(alpha));
    liveCap.box.classList.toggle('rv-lc-light', !systemPrefersDark() && settings.themeMode === 'light');
  };
  applyLcStyle();
  box.querySelector('#rv-lc-fdown')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCap.fontSize = Math.max(12, (liveCap.fontSize || 16) - 1);
    settings.liveCapFontSize = liveCap.fontSize;
    applyLcStyle();
    liveCapPersistPrefsSoon();
  });
  box.querySelector('#rv-lc-fup')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCap.fontSize = Math.min(26, (liveCap.fontSize || 16) + 1);
    settings.liveCapFontSize = liveCap.fontSize;
    applyLcStyle();
    liveCapPersistPrefsSoon();
  });
  box.querySelector('#rv-lc-opacity')?.addEventListener('input', function (e) {
    e.stopPropagation();
    settings.liveCapOpacity = Number(this.value) || 90;
    applyLcStyle();
    liveCapPersistPrefsSoon();
  });
  box.querySelector('#rv-lc-zh-btn')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCap.bilingual = !liveCap.bilingual;
    if (liveCap.bilingual && liveCap.currentEn) liveCapTranslateSentence(liveCap.currentEn);
    liveCapRender();
  });
  box.querySelector('#rv-lc-tall')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCap.tall = !liveCap.tall;
    liveCapRenderHistory();
    liveCapSyncStateUi();
  });
  box.querySelector('#rv-lc-export')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCapExportHistory();
  });
  box.querySelector('#rv-lc-pass')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCap.passthrough = !liveCap.passthrough;
    liveCapSyncStateUi();
  });
  box.querySelector('#rv-lc-list')?.addEventListener('click', function (e) {
    e.stopPropagation();
    S.hooks.rvSubToggle();
  });
  box.querySelector('#rv-lc-save')?.addEventListener('click', async function (e) {
    e.stopPropagation();
    const btn = e.currentTarget;
    const en = String(liveCap.currentEn || '').trim();
    if (!en) return;
    if (liveCap.utteranceId) liveCapPersistClip(liveCap.utteranceId);
    const zh = liveCap.zhMap.get(en) || (S.ytSub && S.ytSub.cache.get(en)) || '';
    const srcInfo = S.hooks.buildSaveSourceMeta({
      sourceType: isTwitchSite() ? 'twitch' : 'livecap',
      utteranceId: liveCap.utteranceId || '',
    });
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SAVE_WORD',
        entry: {
          word: en.slice(0, 80),
          meaning: zh,
          sentence: en.slice(0, 1000),
          title: String(document.title || '').slice(0, 300),
          url: S.hooks.ytUrlWithTimestamp(),
          pos: '句',
          sourceType: srcInfo.sourceType,
          meta: srcInfo.meta,
        },
      });
      if (res && res.ok) {
        if (res.created) { S.todayCount += 1; updateDock(); }
        btn.textContent = '★ 已收';
        setTimeout(function () { if (btn) btn.textContent = '★'; }, 1500);
      }
    } catch (_) {}
  });
  box.querySelector('#rv-lc-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    liveCapStopChromeCcBridge();
    liveCap.active = false;
    liveCap.status = 'idle';
    liveCap.error = '';
    liveCap.errorCode = '';
    liveCapSyncStateUi();
    try { chrome.runtime.sendMessage({ type: 'LIVE_CAP_STOP' }).catch(function () {}); } catch (_) {}
  });

  // 黑框内取词：自定义 token 区间拖选（兼容闭式 Shadow DOM）+ 单击查词
  if (liveCap.enEl) {
    let tokDragStart = -1;
    let tokDragEnd = -1;
    const paintTokenRange = function (a, b) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const spans = liveCap.enEl.querySelectorAll('.rv-lc-w');
      for (let i = 0; i < spans.length; i++) {
        const idx = Number(spans[i].getAttribute('data-idx'));
        spans[i].classList.toggle('rv-lc-sel', a >= 0 && idx >= lo && idx <= hi);
      }
    };
    liveCap.enEl.addEventListener('pointerdown', function (e) {
      const tok = e.target && e.target.closest ? e.target.closest('.rv-lc-w') : null;
      if (!tok) { tokDragStart = -1; tokDragEnd = -1; liveCap.selectingTokens = false; return; }
      liveCap.selectingTokens = true;
      tokDragStart = Number(tok.getAttribute('data-idx'));
      tokDragEnd = tokDragStart;
      paintTokenRange(tokDragStart, tokDragEnd);
    });
    liveCap.enEl.addEventListener('pointermove', function (e) {
      if (tokDragStart < 0) return;
      const hit = S.shadow && S.shadow.elementFromPoint ? S.shadow.elementFromPoint(e.clientX, e.clientY) : e.target;
      const tok = hit && hit.closest ? hit.closest('.rv-lc-w') : null;
      if (!tok) return;
      const cur = Number(tok.getAttribute('data-idx'));
      if (!isNaN(cur) && cur !== tokDragEnd) {
        tokDragEnd = cur;
        paintTokenRange(tokDragStart, tokDragEnd);
      }
    });
    const finishTokenSelect = function (e) {
      try {
        if (tokDragStart < 0 || !liveCap.currentEn) {
          paintTokenRange(-1, -1);
          tokDragStart = -1;
          return;
        }
        const lo = Math.min(tokDragStart, tokDragEnd >= 0 ? tokDragEnd : tokDragStart);
        const hi = Math.max(tokDragStart, tokDragEnd >= 0 ? tokDragEnd : tokDragStart);
        const spans = Array.prototype.slice.call(liveCap.enEl.querySelectorAll('.rv-lc-w'));
        const picked = spans.filter(function (sp) {
          const idx = Number(sp.getAttribute('data-idx'));
          return idx >= lo && idx <= hi;
        });
        paintTokenRange(-1, -1);
        tokDragStart = -1;
        tokDragEnd = -1;
        liveCap.selectingTokens = false;
        if (!picked.length) return;
        const phrase = picked.map(function (sp) { return sp.getAttribute('data-w') || sp.textContent || ''; }).join(' ').trim();
        if (!phrase || !/[A-Za-z]/.test(phrase)) return;
        const firstR = picked[0].getBoundingClientRect();
        const lastR = picked[picked.length - 1].getBoundingClientRect();
        const rect = {
          left: Math.min(firstR.left, lastR.left),
          top: Math.min(firstR.top, lastR.top),
          right: Math.max(firstR.right, lastR.right),
          bottom: Math.max(firstR.bottom, lastR.bottom),
          width: Math.max(20, Math.max(firstR.right, lastR.right) - Math.min(firstR.left, lastR.left)),
          height: Math.max(20, Math.max(firstR.bottom, lastR.bottom) - Math.min(firstR.top, lastR.top)),
        };
        const mode = picked.length > 6 ? 'selection' : 'word';
        if (liveCap.utteranceId) liveCapPersistClip(liveCap.utteranceId);
        S.hooks.lookupAndShow(phrase, liveCap.currentEn, rect, mode, {
          fromCaption: true,
          fromLiveCap: true,
          captionLine: liveCap.currentEn,
          utteranceId: liveCap.utteranceId || '',
          durationMs: liveCap.durationMs || 0,
        }).then(function () {
          if (S.bubble && S.bubble.classList.contains('rv-show')) S.hooks.ytPauseForLookup();
        }).catch(function () {});
        liveCapSyncStateUi();
      } catch (_) {}
    };
    liveCap.enEl.addEventListener('pointerup', finishTokenSelect);
    liveCap.enEl.addEventListener('pointercancel', function () {
      paintTokenRange(-1, -1);
      tokDragStart = -1;
      tokDragEnd = -1;
    });
  }
}

function liveCapHandleState(msg) {
  if (!readIsTop()) return;
  setSiteGateState(true, false);
  liveCap.active = !!msg.active;
  if (msg.status) liveCap.status = msg.status;
  if (msg.backend) liveCap.backend = msg.backend;
  if (typeof msg.bilingual === 'boolean') liveCap.bilingual = msg.bilingual;
  liveCap.error = String(msg.error || '');
  liveCap.errorCode = String(msg.errorCode || '');
  if (msg.whisperUrl) liveCap.whisperUrl = String(msg.whisperUrl);
  if (liveCap.active) {
    liveCapEnsureUi();
    liveCapRender();
  } else {
    liveCapStopChromeCcBridge();
    liveCap.pendingUpdate = null;
    liveCapSyncStateUi();
  }
}

function liveCapHandleText(msg) {
  if (!readIsTop()) return;
  const text = String(msg.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  setSiteGateState(true, false);
  liveCap.active = true;
  liveCap.status = 'listening';
  liveCap.error = '';
  if (msg.backend) liveCap.backend = msg.backend;
  if (typeof msg.bilingual === 'boolean') liveCap.bilingual = msg.bilingual;
  liveCapEnsureUi();

  const isFinal = !!msg.isFinal;
  const uttId = msg.utteranceId ? String(msg.utteranceId) : '';
  const durMs = msg.durationMs != null ? Number(msg.durationMs) : 0;
  if (isFinal) {
    liveCapRecordCue(text, { utteranceId: uttId, durationMs: durMs });
    if (liveCap.bilingual) liveCapTranslateSentence(text);
  }

  if (liveCapIsFrozen()) {
    liveCap.pendingUpdate = { text: text, isFinal: isFinal, utteranceId: uttId, durationMs: durMs };
    liveCapSyncStateUi();
    return;
  }

  liveCap.pendingUpdate = null;
  liveCap.currentEn = text;
  liveCap.isFinal = isFinal;
  if (uttId) liveCap.utteranceId = uttId;
  if (durMs) liveCap.durationMs = durMs;
  liveCapRender();
}


// —— Twitch Zero-Auth DOM Hotwords ——
const TWITCH_NON_CHANNELS = new Set([
  'directory', 'videos', 'settings', 'search', 'downloads', 'jobs', 'turbo', 'wallet', 'subscriptions', 'inventory', 'drops',
]);
const TWITCH_KEYTERM_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'live', 'stream', 'streaming', 'watch', 'new', 'day', 'part',
]);

function extractTwitchDomKeyterms() {
  if (!isTwitchSite()) return { channel: '', title: '', game: '', keyterms: [] };
  let channel = '';
  try {
    const m = /^\/([A-Za-z0-9_]{2,30})(?:\/|$)/.exec(String(location.pathname || ''));
    if (m && !TWITCH_NON_CHANNELS.has(m[1].toLowerCase())) channel = m[1];
  } catch (_) {}
  const titleEl = document.querySelector('[data-a-target="stream-title"]');
  const title = String((titleEl && titleEl.textContent) || '').trim();
  const gameEl = document.querySelector('a[data-a-target="stream-game-link"]') ||
    document.querySelector('[data-a-target="stream-game-link"]');
  const game = String((gameEl && gameEl.textContent) || '').trim();

  const keyterms = [];
  const push = (w) => {
    const clean = String(w || '').trim();
    if (!clean || clean.length < 2) return;
    if (TWITCH_KEYTERM_STOP.has(clean.toLowerCase())) return;
    if (!keyterms.includes(clean)) keyterms.push(clean);
  };
  if (channel) push(channel);
  if (game) {
    push(game);
    game.split(/[^A-Za-z0-9'+-]+/).forEach((tok) => { if (tok.length >= 3) push(tok); });
  }
  if (title) {
    title.split(/[^A-Za-z0-9'+-]+/).forEach((tok) => {
      if (tok.length >= 4 && (/^[A-Z]/.test(tok) || /\d/.test(tok) || tok.length >= 6)) push(tok);
    });
  }
  return { channel, title, game, keyterms: keyterms.slice(0, 25) };
}

let twitchKeytermWired = false;
let twitchLastChannel = '';
let twitchLastSig = '';
let twitchKeytermTimer = null;

function pushTwitchKeytermsIfChanged() {
  try {
    if (!isTwitchSite() || !readIsTop() || !ctxAlive()) return;
    const info = extractTwitchDomKeyterms();
    const channelChanged = info.channel !== twitchLastChannel;
    const sig = info.channel + '|' + info.keyterms.join(',');
    if (!channelChanged && sig === twitchLastSig) return;
    if (channelChanged && twitchLastChannel && typeof chrome?.runtime?.sendMessage === 'function') {
      chrome.runtime.sendMessage({ type: 'LIVECAP_UPDATE_KEYTERMS', keyterms: [], channel: info.channel, reset: true }).catch(() => {});
    }
    twitchLastChannel = info.channel;
    twitchLastSig = sig;
    if (info.keyterms.length && typeof chrome?.runtime?.sendMessage === 'function') {
      chrome.runtime.sendMessage({ type: 'LIVECAP_UPDATE_KEYTERMS', keyterms: info.keyterms, channel: info.channel, reset: channelChanged }).catch(() => {});
    }
  } catch (_) {}
}

function initTwitchKeytermSync() {
  if (twitchKeytermWired || !isTwitchSite() || !readIsTop()) return;
  twitchKeytermWired = true;
  pushTwitchKeytermsIfChanged();
  twitchKeytermTimer = setInterval(pushTwitchKeytermsIfChanged, 60000);
  try {
    window.addEventListener('popstate', () => { setTimeout(pushTwitchKeytermsIfChanged, 300); });
    if (typeof history !== 'undefined' && typeof history.pushState === 'function') {
      const origPush = history.pushState;
      history.pushState = function () {
        const ret = origPush.apply(this, arguments);
        setTimeout(pushTwitchKeytermsIfChanged, 400);
        return ret;
      };
    }
  } catch (_) {}
}

S.liveCap = liveCap;

export {
  liveCap,
  liveCapIsFrozen,
  liveCapRender,
  liveCapOnBubbleHide,
  liveCapToggleFromDock,
  connectLiveCapPort,
  liveCapEnsureUi,
  liveCapHandleState,
  liveCapHandleText,
  extractTwitchDomKeyterms,
  pushTwitchKeytermsIfChanged,
  initTwitchKeytermSync,
};
