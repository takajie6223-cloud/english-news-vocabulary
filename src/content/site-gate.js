// Site access gate, shared mutable state, settings, safeAssign, context utils, and reading stats heartbeat.
// —— 全网站开放门禁（1.5.0）——
// 静态清单命中的站点（内置新闻站）同步放行、零开销；动态注入的站点（全站模式/扩展
// 自有页面）异步问 SW 一次。门禁未放行时所有取词监听器直接空转，不弹任何 UI。
let siteGatePending = false;
let siteEnabled = true;
let siteGatePromise = null;

function matchPatternToRegExp(pattern) {
  try {
    const m = /^(\*|https?|file|ftp):\/\/(\*|(?:\*\.)?[^\s/*][^\s/]*)(\/.*)$/.exec(pattern);
    if (!m) return null;
    const esc = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    let rx = '^';
    rx += m[1] === '*' ? 'https?' : m[1];
    rx += ':\\/\\/';
    if (m[2] === '*') rx += '[^/]+?';
    else if (m[2].startsWith('*.')) rx += '(?:[^./]+\\.)*' + esc(m[2].slice(2)); // *.youtube.com = 本域+任意层级子域
    else rx += esc(m[2]); // 裸域名单精确匹配，不吃子域
    rx += esc(m[3]).replace(/\*/g, '.*');
    return new RegExp(rx + '$', 'i');
  } catch (_) {
    return null;
  }
}

let _manifestMatchCache = null;

function getManifestHostIndex() {
  if (_manifestMatchCache) return _manifestMatchCache;
  const exact = new Set();
  const suffixes = new Set();
  const extraRegexes = [];
  try {
    const csList = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().content_scripts) || [];
    for (const cs of csList) {
      for (const p of cs.matches || []) {
        const m = /^(\*|https?):\/\/(\*|(?:\*\.)?[^\s/*][^\s/]*)(\/.*)$/.exec(String(p || ''));
        if (m && m[3] === '/*' && m[2] !== '*') {
          const host = m[2].toLowerCase();
          if (host.startsWith('*.')) suffixes.add(host.slice(2));
          else exact.add(host);
        } else {
          const re = matchPatternToRegExp(p);
          if (re) extraRegexes.push(re);
        }
      }
    }
  } catch (_) {}
  _manifestMatchCache = { exact, suffixes, extraRegexes };
  return _manifestMatchCache;
}

function isHostInManifest(hostname, href) {
  const { exact, suffixes, extraRegexes } = getManifestHostIndex();
  const hn = String(hostname || '').toLowerCase();
  if (hn) {
    if (exact.has(hn) || suffixes.has(hn)) return true;
    let idx = hn.indexOf('.');
    while (idx > 0) {
      if (suffixes.has(hn.slice(idx + 1))) return true;
      idx = hn.indexOf('.', idx + 1);
    }
  }
  for (let i = 0; i < extraRegexes.length; i++) {
    if (extraRegexes[i].test(href)) return true;
  }
  return false;
}

function resolveSiteGate() {
  try {
    let isTop = true;
    try { isTop = window.top === window; } catch (_) { isTop = false; }
    const isYtFrame = /(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname || '') &&
      /^\/(watch|shorts\/|live\/|embed\/)/i.test(location.pathname || '');
    if (!isTop && !isYtFrame) { siteEnabled = false; return; }
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return; // 扩展自有页面：放行
    const matched = isHostInManifest(location.hostname, location.href);
    if (matched) {
      // 内置白名单同步放行（O(1) 零阻塞），后台检查单站停用黑名单（rvDisabledSites）
      try {
        if (chrome.storage && chrome.storage.sync && typeof chrome.storage.sync.get === 'function') {
          chrome.storage.sync.get('rvDisabledSites').then(function (d) {
            const list = d && Array.isArray(d.rvDisabledSites) ? d.rvDisabledSites : [];
            if (list.includes(location.origin)) siteEnabled = false;
          }).catch(function () {});
        }
      } catch (_) {}
      return;
    }
    siteGatePending = true;
    siteEnabled = false;
    siteGatePromise = chrome.runtime
      .sendMessage({ type: 'CHECK_SITE', url: location.href })
      .then(function (res) {
        siteEnabled = !!(res && res.enabled);
        siteGatePending = false;
      })
      .catch(function () { siteGatePending = false; });
  } catch (_) {}
}

// 接收来自 Popup / 右键菜单的即时单站开关广播（免刷新立即生效）
try {
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage &&
      typeof chrome.runtime.onMessage.addListener === 'function') {
    chrome.runtime.onMessage.addListener(function (msg) {
      if (!msg || msg.type !== 'SITE_GATE_UPDATED') return;
      try {
        if (msg.origin && typeof location !== 'undefined' && location.origin === msg.origin) {
          siteEnabled = !!msg.enabled;
          siteGatePending = false;
          if (!siteEnabled && S.hooks && typeof S.hooks.hideBubble === 'function') {
            S.hooks.hideBubble();
          }
          readSync();
        }
      } catch (_) {}
    });
  }
} catch (_) {}

function siteBlocked() {
  return siteGatePending || !siteEnabled;
}

export function isSiteEnabled() { return siteEnabled; }
export function isSiteGatePending() { return siteGatePending; }
export function setSiteGateState(enabled, pending) { siteEnabled = !!enabled; siteGatePending = !!pending; }
export function getSiteGatePromise() { return siteGatePromise; }
export { resolveSiteGate, siteBlocked };

export const settings = {
  fontSize: 15,
  bubbleDensity: 'full',
  sentenceDefault: true, // 与 storage.js DEFAULT_SETTINGS 对齐
  enableSelection: true,
  hotkeysHint: true,
  translateSource: 'auto',
  enableLLM: false,
  ttsEngine: 'edge', // 'edge' | 'system'
  edgeTtsVoice: 'en-US-AriaNeural',
  ttsVoiceName: '',
  ttsRate: 1,
  autoPronounceLookup: true,
  fastSentenceFirst: true,
  // 1.6 新增（SW toContentSettings 会下发；此处为消息失败时的兜底默认值）
  pageHighlight: true, // 页内生词荧光标记：正文中标出已收藏生词
  ytPauseOnLookup: true, // 字幕区取词弹出气泡后自动暂停播放
  // R15 新增（SW toContentSettings 下发前，字段缺席时保持 true——向后兼容旧广播）
  readStatsEnabled: true, // 阅读时长统计（心跳测量，落 chrome.storage.local 键 rvReadStats）
  lookupTrigger: 'click', // 'click' | 'dblclick' | 'alt-click'
  autoPauseShadowing: false,
  autoResumeVideo: true,
  ytDualOverlay: true,
  twitchEnabled: true,
  xAdapterEnabled: true,
  preReadBrief: true,
  highlightMode: 'all', // 'all' | 'learning'
  liveCapBilingual: true,
  liveCapBackend: 'whisper',
  themeMode: 'auto', // 'auto' | 'light' | 'dark'
  preferLlmForContext: true,
  liveCapOpacity: 90,
  liveCapFontSize: 16,
};

// 1.10 审计：Object.assign 按 [[Set]] 语义拷贝——来源若带自有 __proto__ 键
// （JSON.parse / 结构化克隆都可能造出这种自有数据属性），会触发
// Object.prototype.__proto__ 访问器把 target 的原型整个换掉（实测确认）。
// SETTINGS_UPDATED/GET_SETTINGS 当前来源虽是扩展自身（可接受），但统一走
// 安全合并兜底：只拷贝 own 可枚举键，跳过 __proto__/constructor/prototype。
function safeAssign(target, patch) {
  if (!patch || typeof patch !== 'object') return target;
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    target[k] = patch[k];
  }
  return target;
}
export { safeAssign };

export const DOCK_HIDDEN_KEY = 'rvDockHidden';
export const PREFETCH_MAX = 20;

export const S = {
  host: null,
  shadow: null,
  bubble: null,
  dock: null,
  hlTip: null,
  hlTipTimer: null,
  dockHidden: false,
  current: null,
  todayCount: 0,
  lookupSeq: 0,
  selectTimer: null,
  ignoreSelectUntil: 0,
  saving: false,
  justShownAt: 0,
  bubbleHidden: false,
  bubblePinned: false,
  selEnHidden: false,
  downX: 0,
  downY: 0,
  downAt: 0,
  maxDrag: 0,
  prefetchTimer: null,
  prefetchCache: new Map(),
  scrollHideTimer: null,
  ytCaptionPress: null,
  ytCaptionCtxEl: null,
  wasPlayingBeforeLookup: false,
  ytSub: null,
  rvSub: null,
  rvSubSeenRows: null,
  paraState: null,
  rvReader: null,
  liveCap: null,
  hlState: null,
  hooks: {},
};

function ctxAlive() {
  try {
    return !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
  } catch (_) {
    return false;
  }
}
function isInvalidContext(e) {
  const msg = String((e && e.message) || e || e || '');
  return /Extension context invalidated|message port closed|Extension is reloading|Receiving end does not exist|The extensions gallery cannot be scripted/i.test(msg);
}

function hintError(e) {
  if (isInvalidContext(e)) {
    return '扩展已更新，请刷新本页（Cmd+R）后再查词';
  }
  const msg = String((e && e.message) || e || '');
  return '查询失败：' + msg;
}
export { ctxAlive, isInvalidContext, hintError };

//   日期键为本地日期（补零，字典序=时间序）；写入时顺手清理，只保留最近 7 天（含今天）。
const READ_KEY = 'rvReadStats';
const READ_DAYS = 7;        // 只保留最近 7 天（含今天）
const READ_TAIL_MIN = 5;    // hide/unload 尾段 ≥5 秒才入账（防抖噪声）
const readState = {
  enabled: true,            // readStatsEnabled 的最新生效值
  on: false,                // 心跳是否在跑（防重入；探测用）
  timer: null,
  tickMs: 30000,            // 心跳间隔；测试钩子 window.__rvReadTickMs 可覆盖（生产零开销）
  tailMin: READ_TAIL_MIN,   // 尾段阈值；测试钩子 window.__rvReadTailMin 可覆盖（生产零开销）
  segStart: 0,              // 当前可见段起点（Date.now 毫秒）；0=无进行中段
};
try {
  if (typeof window.__rvReadTickMs === 'number' && window.__rvReadTickMs > 0) {
    readState.tickMs = window.__rvReadTickMs;
  }
  if (typeof window.__rvReadTailMin === 'number' && window.__rvReadTailMin >= 0) {
    readState.tailMin = window.__rvReadTailMin;
  }
} catch (_) {}

function readIsTop() {
  try { return window.top === window; } catch (_) { return false; }
}

function readHost() {
  try { return location.hostname || ''; } catch (_) { return ''; }
}

// 本地日期键 YYYY-MM-DD（补零；与侧栏/主控口径一致）
function readYmd(d) {
  const x = d instanceof Date ? d : new Date();
  return (
    x.getFullYear() +
    '-' +
    String(x.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(x.getDate()).padStart(2, '0')
  );
}

// 最近 7 天的日期键集合（含今天）；写入时只保留这些键（旧日期顺手清理）
function readKeepKeys() {
  const keep = new Set();
  const now = Date.now();
  for (let i = 0; i < READ_DAYS; i++) keep.add(readYmd(new Date(now - i * 86400000)));
  return keep;
}

function readVisible() {
  try { return document.visibilityState === 'visible'; } catch (_) { return false; }
}

// 结算当前段：secs=段时长；达到 thresholdSec 才入账（心跳结算传 0 照记，
// hide/unload 尾段传 tailMin 过阈值）。无论是否入账都把段起点拨到当前时刻。
function readSettle(thresholdSec) {
  if (!readState.segStart) return;
  let secs = 0;
  try { secs = (Date.now() - readState.segStart) / 1000; } catch (_) { return; }
  readState.segStart = Date.now();
  if (secs > 0 && secs >= thresholdSec) readAddSeconds(secs);
}

// 读-改-写：写前重读合并本 host 增量（同 host 多标签页并发容忍）；顺手清理旧日期。
// 全链路 try/catch 静默降级（无 storage 的桩页/异常绝不影响页面与取词主链路）。
async function readAddSeconds(secs) {
  try {
    const inc = Number(secs) || 0;
    if (!(inc > 0)) return;
    const d = await chrome.storage.local.get(READ_KEY);
    const prev = d ? d[READ_KEY] : null;
    const stats = (prev && typeof prev === 'object') ? prev : {};
    const ymd = readYmd();
    const prevDay = stats[ymd];
    const day = (prevDay && typeof prevDay === 'object') ? prevDay : {};
    // 1.10 审计同款防线：只拷贝 own 可枚举键，跳过 __proto__/constructor/prototype
    const keep = readKeepKeys();
    const out = {};
    const sk = Object.keys(stats);
    for (let i = 0; i < sk.length; i++) {
      const k = sk[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (!keep.has(k)) continue; // 清理：只保留最近 7 天
      out[k] = stats[k];
    }
    const dk = Object.keys(day);
    const newDay = {};
    for (let i = 0; i < dk.length; i++) {
      const k = dk[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      newDay[k] = Number(day[k]) || 0;
    }
    newDay[readHost()] = (Number(newDay[readHost()]) || 0) + inc;
    out[ymd] = newDay;
    await chrome.storage.local.set({ [READ_KEY]: out });
  } catch (_) {}
}

function readTick() {
  if (!readState.enabled || !readState.on) return;
  if (!ctxAlive()) { readStop(); return; }
  if (!readVisible()) return; // 不可见/最小化不累计（段起点由 hide 结算拨过，回来再起新段）
  if (!readState.segStart) { readState.segStart = Date.now(); return; } // 起跳时不可见的自愈
  readSettle(0); // 心跳结算无阈值：可见时长照记（正常 ≈ tickMs）
}

function readStart() {
  if (readState.on || !readState.enabled || !readIsTop()) return;
  readState.on = true;
  if (readVisible()) readState.segStart = Date.now();
  readState.timer = setInterval(readTick, readState.tickMs);
}

// 完全停用：清心跳 + 清掉本次会话未落盘尾段（segStart 归零，零头不写盘）
function readStop() {
  readState.on = false;
  if (readState.timer) { try { clearInterval(readState.timer); } catch (_) {} readState.timer = null; }
  readState.segStart = 0;
}

// 设置开关同步（GET_SETTINGS 初值 + SETTINGS_UPDATED 广播 → 起/停）
function readSync() {
  try {
    if (typeof location !== 'undefined' && location.protocol === 'chrome-extension:') {
      if (readState.on) readStop();
      return;
    }
    readState.enabled = settings.readStatsEnabled !== false;
    if (!readState.enabled) {
      if (readState.on) readStop();
      return;
    }
    if (siteBlocked() || !readIsTop()) return;
    if (!readState.on) readStart();
  } catch (_) {}
}

// init 末尾调用（站点门禁已放行、GET_SETTINGS 已回）：只挂顶层框架的事件监听
function readInit() {
  try {
    if (typeof location !== 'undefined' && location.protocol === 'chrome-extension:') return;
    if (!readIsTop()) return; // iframe 多层注入不重复计时
    document.addEventListener('visibilitychange', function () {
      try {
        if (!readState.enabled || !readState.on) return;
        if (readVisible()) {
          readState.segStart = Date.now(); // 回到可见：新段起点（hidden 时段不计）
        } else {
          readSettle(readState.tailMin); // 切走：立即结算尾段（防丢秒；<tailMin 的零头丢弃）
        }
      } catch (_) {}
    });
    // 卸载前结算尾段（visibilitychange 已结算过的场景这里只剩 ~0 秒零头，
    // 过不了阈值不会重复入账）
    window.addEventListener('pagehide', function () {
      try {
        if (readState.enabled && readState.on) readSettle(readState.tailMin);
      } catch (_) {}
    });
    readSync();
  } catch (_) {}
}
export { READ_KEY, READ_DAYS, READ_TAIL_MIN, readState, readIsTop, readHost, readYmd, readSync, readInit };
