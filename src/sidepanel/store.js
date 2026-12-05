// Sidepanel 集中状态与基础纯工具函数
import { getLastVocabWriteError, saveVocab as libSaveVocab, normalizeWord } from '../lib/storage.js';
import { getMediaClip, hasIndexedDB } from '../lib/idb.js';
import { buildSpellVariants } from '../lib/srs.js';

export const $ = (id) => document.getElementById(id);

export const S = {
  list: [],
  filter: 'all', // all | due | mastered | recent | sent
  query: '',
  domainFilter: '',
  tagFilter: '',
  sourceTypeFilter: '', // '' | article | tweet | youtube | twitch | pdf | epub | manual
  cefrFilter: '', // '' | A2 | B1 | B2 | C1+
  stabilityFilter: '', // '' | new | lt3 | d3_14 | d14_60 | gt60
  sortMode: 'group', // group | alpha | favtime | tag
  longTailMode: false, // 是否包含已毕业词的 FSRS 长尾复习
  settings: {},
  batchMode: false,
  selectedIds: new Set(),
  expandedRows: new Set(),
  collapsedGroups: new Set(),
  readStatsTodaySec: 0,
  readStatsWeek: { todaySec: 0, week: new Array(7).fill(0), weekTotal: 0, todayHosts: {}, weekHosts: {} },
  encountersList: [], // IDB encounters 全量摘要（概览展开时惰性加载）
  encountersLoaded: false,
  cardEncountersCache: new Map(),
  cardCollocCache: new Map(),
  ovTrendCache: '',
  lastLocalCardUpdateTs: 0,
  articleMode: false,
  articleFilter: null,
  articleTip: '',
  weekMode: false,
  reviewFilterIds: null,
  reviewForceIds: null,
  workspaceTab: 'vocab', // vocab | companion
  dirtyListAfterReview: false,
};

export function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

export function fmtDay(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function oneLine(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

export function trunc(s, n) {
  const t = oneLine(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

export const isSentCard = (x) => !!x && x.pos === '句';

export function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

export function userTags(x) {
  return Array.isArray(x && x.tags) ? x.tags.map((t) => String(t || '').trim()).filter(Boolean) : [];
}

export function allTags(list = S.list) {
  const s = new Set();
  for (const x of list || []) for (const t of userTags(x)) s.add(t);
  return [...s].sort((a, b) => a.localeCompare(b));
}

export function formatVideoTime(u) {
  try {
    const parsed = new URL(String(u || ''));
    const raw = parsed.searchParams.get('t') || (parsed.hash && /^#t=([0-9hms]+)/i.exec(parsed.hash)?.[1]) || '';
    const sec = parseTimeParamSec(raw);
    if (sec === null) return '';
    return formatSecClock(sec);
  } catch (_) {
    return '';
  }
}

export function parseTimeParamSec(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+s?$/i.test(s)) {
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(s);
  if (hms && (hms[1] || hms[2] || hms[3])) {
    const sec = (Number(hms[1] || 0) * 3600) + (Number(hms[2] || 0) * 60) + Number(hms[3] || 0);
    return Number.isFinite(sec) && sec >= 0 ? sec : null;
  }
  return null;
}

export function formatSecClock(sec) {
  const s0 = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s0 / 3600);
  const min = Math.floor((s0 % 3600) / 60);
  const s = s0 % 60;
  return h > 0
    ? `${h}:${String(min).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(min).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 为 YouTube / Twitch VOD 链接补齐或覆写精确时间戳参数（非视频链接原样返回）。 */
export function buildTimestampedUrl(rawUrl, videoTimeSec) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const sec = Math.floor(Number(videoTimeSec));
    if (Number.isFinite(sec) && sec > 0) {
      const h = parsed.hostname.toLowerCase();
      if (h.includes('youtube.com') || h === 'youtu.be') {
        if (!parsed.searchParams.has('t')) parsed.searchParams.set('t', `${sec}s`);
      } else if (h.includes('twitch.tv') && /\/videos\/\d+/.test(parsed.pathname)) {
        if (!parsed.searchParams.has('t')) {
          const hh = Math.floor(sec / 3600);
          const mm = Math.floor((sec % 3600) / 60);
          const ss = sec % 60;
          parsed.searchParams.set('t', `${hh}h${mm}m${ss}s`);
        }
      }
    }
    return parsed.href;
  } catch (_) {
    return '';
  }
}

export function extractVideoSeekInfo(rawUrl, fallbackSec) {
  const url = buildTimestampedUrl(rawUrl, fallbackSec);
  if (!url) return { isVideo: false, videoId: '', vodId: '', sec: null, url: '' };
  try {
    const parsed = new URL(url);
    const h = parsed.hostname.toLowerCase();
    const rawT = parsed.searchParams.get('t') || (parsed.hash && /^#t=([0-9hms]+)/i.exec(parsed.hash)?.[1]) || '';
    const tSec = parseTimeParamSec(rawT);
    const sec = tSec !== null ? tSec : (Number.isFinite(Number(fallbackSec)) && Number(fallbackSec) > 0 ? Math.floor(Number(fallbackSec)) : null);
    if (h.includes('youtube.com') || h === 'youtu.be') {
      let videoId = parsed.searchParams.get('v') || '';
      if (!videoId && h === 'youtu.be') videoId = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
      if (!videoId && parsed.pathname.startsWith('/shorts/')) videoId = parsed.pathname.split('/')[2] || '';
      return { isVideo: Boolean(videoId), videoId, vodId: '', sec, url };
    }
    if (h.includes('twitch.tv')) {
      const m = /\/videos\/(\d+)/.exec(parsed.pathname);
      if (m) return { isVideo: true, videoId: '', vodId: m[1], sec, url };
    }
    return { isVideo: false, videoId: '', vodId: '', sec, url };
  } catch (_) {
    return { isVideo: false, videoId: '', vodId: '', sec: null, url };
  }
}

/** 优先向已打开的同视频标签页发送 SEEK_VIDEO_TIME 实现零刷新跳转；无匹配页则新开带时间戳的标签页。 */
export async function openOrSeekUrl(rawUrl, fallbackSec) {
  const info = extractVideoSeekInfo(rawUrl, fallbackSec);
  if (!info.url) return false;
  if (info.isVideo && info.sec !== null && typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.query === 'function') {
    try {
      const tabs = await chrome.tabs.query({});
      const matched = tabs.find((t) => {
        if (!t || !t.id || !t.url) return false;
        const ti = extractVideoSeekInfo(t.url);
        if (info.videoId && ti.videoId === info.videoId) return true;
        if (info.vodId && ti.vodId === info.vodId) return true;
        return false;
      });
      if (matched) {
        const res = await chrome.tabs.sendMessage(matched.id, {
          type: 'SEEK_VIDEO_TIME',
          sec: info.sec,
          videoId: info.videoId || undefined,
          url: info.url,
        }).catch(() => null);
        if (res && res.ok) {
          await chrome.tabs.update(matched.id, { active: true }).catch(() => {});
          if (matched.windowId != null && chrome.windows && typeof chrome.windows.update === 'function') {
            await chrome.windows.update(matched.windowId, { focused: true }).catch(() => {});
          }
          return true;
        }
      }
    } catch (_) {}
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.create === 'function') {
      await chrome.tabs.create({ url: info.url });
      return true;
    }
  } catch (_) {}
  try {
    window.open(info.url, '_blank', 'noopener,noreferrer');
    return true;
  } catch (_) {
    return false;
  }
}

/** 预计算小写检索索引，消除万词下输入防抖期间的反复字符串分配。 */
export function ensureSearchBlob(x) {
  if (!x || typeof x !== 'object') return '';
  if (typeof x._searchBlob === 'string') return x._searchBlob;
  const blob = [x.word, x.meaning, x.sentence, x.title].filter(Boolean).join('\t').toLowerCase();
  try {
    Object.defineProperty(x, '_searchBlob', { value: blob, enumerable: false, writable: true, configurable: true });
  } catch (_) {
    x._searchBlob = blob;
  }
  return blob;
}

export function upsertLocalCard(card) {
  if (!card || !card.id) return;
  ensureSearchBlob(card);
  const idx = S.list.findIndex((x) => x && x.id === card.id);
  if (idx >= 0) S.list[idx] = card;
  else {
    const key = normalizeWord(card.word);
    const byWord = key ? S.list.findIndex((x) => x && normalizeWord(x.word) === key) : -1;
    if (byWord >= 0) S.list[byWord] = card;
    else S.list.unshift(card);
  }
  S.ovTrendCache = '';
}

export function removeLocalCard(id) {
  S.list = S.list.filter((x) => x && x.id !== id);
  S.selectedIds.delete(id);
  S.expandedRows.delete(id);
  S.ovTrendCache = '';
}

export function applyThemeMode(mode) {
  const m = mode === 'dark' || mode === 'light' ? mode : 'auto';
  const root = document.documentElement;
  if (!root) return;
  if (m === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', m);
  const btn = $('btn-theme-toggle');
  if (btn) {
    const isDark = m === 'dark' || (m === 'auto' && typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    btn.textContent = isDark ? '☀' : '🌙';
    btn.title = m === 'auto' ? '主题：跟随系统（点击切换深/浅色）' : (m === 'dark' ? '主题：深色（点击切换浅色）' : '主题：浅色（点击切换跟随系统）');
  }
}

const STOR_WARN_BYTES = 8 * 1024 * 1024;
const STOR_CRIT_BYTES = 9 * 1024 * 1024;
const STOR_MB = 1048576;

export async function saveVocab(nextList) {
  S.ovTrendCache = '';
  try {
    return await libSaveVocab(nextList);
  } finally {
    try { updateStorageWarn(); } catch (_) {}
  }
}

let storWarnSeq = 0;
export async function updateStorageWarn() {
  const seq = ++storWarnSeq;
  const el = document.getElementById('rv-stor-warn');
  if (!el) return;
  const werr = getLastVocabWriteError();
  if (werr && typeof werr === 'object' && werr.message) {
    el.className = 'rv-stor-err';
    el.textContent = `🛑 生词本保存失败（${werr.message}）——刚才的改动可能没有保存！请先导出 JSON 备份后重试`;
    el.hidden = false;
    return;
  }
  let bytes = NaN;
  try {
    const local = (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) || null;
    if (!local || typeof local.getBytesInUse !== 'function') throw new Error('getBytesInUse unavailable');
    bytes = await local.getBytesInUse(['vocab']);
  } catch (_) {
    bytes = NaN;
  }
  if (seq !== storWarnSeq) return;
  const werrAfter = getLastVocabWriteError();
  if (werrAfter && typeof werrAfter === 'object' && werrAfter.message) return;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < STOR_WARN_BYTES) {
    // IDB 迁移后同时监控真实 IndexedDB / 浏览器存储配额健康度
    try {
      if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        if (seq !== storWarnSeq) return;
        const usage = Number(est && est.usage) || 0;
        const quota = Number(est && est.quota) || 0;
        const pct = quota > 0 ? usage / quota : 0;
        if (pct >= 0.85 || usage >= 150 * STOR_MB) {
          const mb = (usage / STOR_MB).toFixed(1);
          el.className = pct >= 0.92 ? 'rv-stor-crit' : 'rv-stor-warn';
          el.textContent = `⚠ 本地存储（含录音缓存）已用 ${mb} MB（约 ${S.list.length} 词），建议导出 JSON 备份`;
          el.hidden = false;
          return;
        }
      }
    } catch (_) {}
    el.hidden = true;
    el.className = '';
    el.textContent = '';
    return;
  }
  const crit = bytes >= STOR_CRIT_BYTES;
  const mb = (bytes / STOR_MB).toFixed(1);
  const n = S.list.length;
  el.className = crit ? 'rv-stor-crit' : 'rv-stor-warn';
  el.textContent = crit
    ? `🛑 生词本旧存储体积已达 ${mb} MB（约 ${n} 词）——建议立即导出 JSON 备份`
    : `⚠ 生词本旧存储体积已达 ${mb} MB（约 ${n} 词），建议导出 JSON 备份`;
  el.hidden = false;
}

let _inflectionMap = null;
let _reverseInflectionMap = null;
let _inflectionPromise = null;

/** 惰性加载词形变化表 inflection.json，用于拼写等价与同词族关联。 */
export function ensureInflectionLoaded() {
  if (_inflectionPromise) return _inflectionPromise;
  try {
    _inflectionPromise = fetch(chrome.runtime.getURL('src/data/inflection.json'))
      .then((res) => (res && res.ok ? res.json() : Promise.reject(new Error('inflection http ' + (res && res.status)))))
      .then((data) => {
        const m = new Map();
        const rev = new Map();
        const arr = data && Array.isArray(data.e) ? data.e : [];
        for (const ent of arr) {
          if (ent && typeof ent.w === 'string' && Array.isArray(ent.f)) {
            const head = ent.w.trim().toLowerCase();
            if (!head) continue;
            m.set(head, ent.f);
            for (const form of ent.f) {
              if (typeof form !== 'string') continue;
              const fk = form.trim().toLowerCase();
              if (!fk) continue;
              if (!rev.has(fk)) rev.set(fk, new Set());
              rev.get(fk).add(head);
            }
          }
        }
        _inflectionMap = m;
        _reverseInflectionMap = rev;
        return m;
      })
      .catch(() => {
        _inflectionMap = null;
        _reverseInflectionMap = null;
        return null;
      });
  } catch (_) {
    _inflectionPromise = Promise.resolve(null);
  }
  return _inflectionPromise;
}

export function allInflectionFormsFor(word) {
  if (!_inflectionMap) return [];
  const key = String(word || '').trim().toLowerCase();
  if (!key) return [];
  const out = [];
  const seen = new Set([key]);
  const add = (w) => {
    if (typeof w !== 'string') return;
    const k = w.trim().toLowerCase();
    if (k && !seen.has(k)) { seen.add(k); out.push(k); }
  };
  const direct = _inflectionMap.get(key);
  if (Array.isArray(direct)) for (const f of direct) add(f);
  const heads = _reverseInflectionMap && _reverseInflectionMap.get(key);
  if (heads) {
    for (const h of heads) {
      add(h);
      const fam = _inflectionMap.get(h);
      if (Array.isArray(fam)) for (const f of fam) add(f);
    }
  }
  return out;
}

export function spellVariantsFor(word) {
  if (!_inflectionMap) return null;
  const key = String(word || '').trim().toLowerCase();
  if (!key) return null;
  const fam = allInflectionFormsFor(key);
  if (!fam.length) return null;
  return buildSpellVariants(word, fam);
}

let _activeClipAudio = null;
let _activeClipUrl = '';

export function stopActiveClipAudio() {
  if (_activeClipAudio) {
    try { _activeClipAudio.pause(); } catch (_) {}
    _activeClipAudio = null;
  }
  if (_activeClipUrl) {
    try { URL.revokeObjectURL(_activeClipUrl); } catch (_) {}
    _activeClipUrl = '';
  }
}

export async function playMediaClip(utteranceId, rate = 1) {
  if (!utteranceId) return false;
  stopActiveClipAudio();
  try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); } catch (_) {}
  try {
    let srcUrl = '';
    if (hasIndexedDB()) {
      const clip = await getMediaClip(utteranceId);
      if (clip && clip.blob) {
        _activeClipUrl = URL.createObjectURL(clip.blob);
        srcUrl = _activeClipUrl;
      }
    }
    if (!srcUrl) {
      const res = await chrome.runtime.sendMessage({ type: 'GET_MEDIA_CLIP', utteranceId }).catch(() => null);
      if (res && res.ok && res.dataUrl) srcUrl = res.dataUrl;
    }
    if (!srcUrl) return false;
    const audio = new Audio(srcUrl);
    audio.playbackRate = Number.isFinite(Number(rate)) && Number(rate) > 0 ? Number(rate) : 1;
    _activeClipAudio = audio;
    audio.onended = () => {
      if (_activeClipAudio === audio) stopActiveClipAudio();
    };
    await audio.play();
    return true;
  } catch (_) {
    stopActiveClipAudio();
    return false;
  }
}

let _activeTtsAudio = null;
let _ttsSeq = 0;
const _ttsAudioCache = new Map();
const TTS_CACHE_MAX = 60;

export function stopActiveTtsAudio() {
  _ttsSeq += 1;
  if (_activeTtsAudio) {
    try { _activeTtsAudio.pause(); } catch (_) {}
    _activeTtsAudio = null;
  }
}

let _cachedTtsVoice;
if (typeof speechSynthesis !== 'undefined' && speechSynthesis.addEventListener) {
  speechSynthesis.addEventListener('voiceschanged', () => {
    _cachedTtsVoice = undefined;
  });
}

function pickTtsVoice(preferredName, accent = '') {
  try {
    const voices = speechSynthesis.getVoices();
    if (preferredName) {
      const exact = voices.find((v) => v && v.name === preferredName);
      if (exact) return exact;
    }
    const wantUk = accent === 'uk';
    const enVoices = voices.filter((v) => /^en([-_]|$)/i.test(v.lang));
    if (!enVoices.length) return null;
    const score = (v) => {
      const n = String(v.name || '').toLowerCase();
      const l = String(v.lang || '').toLowerCase();
      let s = 0;
      if (wantUk && /en[-_]gb/.test(l)) s += 150;
      if (!wantUk && /en[-_]us/.test(l)) s += 50;
      if (/premium|enhanced/.test(n)) s += 100;
      if (/google/.test(n)) s += 90;
      if (v.default) s += 20;
      return s;
    };
    return enVoices.slice().sort((a, b) => score(b) - score(a))[0] || null;
  } catch (_) {
    return null;
  }
}

function resolveTtsRate(opts = {}) {
  const sr = Number(S.settings && S.settings.ttsRate);
  const baseRate = Number.isFinite(sr) && sr > 0 ? sr : 1;
  if (typeof opts.rate === 'number' && Number.isFinite(opts.rate) && opts.rate > 0) {
    return Number.isFinite(sr) && sr > 0 && sr !== 1 ? opts.rate * sr : opts.rate;
  }
  return baseRate;
}

function resolveAccent(opts = {}) {
  if (opts.accent === 'uk' || opts.accent === 'us') return opts.accent;
  const v = String((opts.voice || (S.settings && S.settings.edgeTtsVoice)) || '');
  return /^en-GB/i.test(v) ? 'uk' : 'us';
}

function speakWithSystem(str, opts = {}) {
  try {
    if (typeof speechSynthesis === 'undefined' || !speechSynthesis.getVoices) return;
    const accent = resolveAccent(opts);
    const prefName = S.settings && S.settings.ttsVoiceName ? String(S.settings.ttsVoiceName) : '';
    let voice;
    if (prefName || opts.accent) {
      voice = pickTtsVoice(prefName, accent);
    } else if (_cachedTtsVoice === undefined) {
      const picked = pickTtsVoice('', accent);
      if (speechSynthesis.getVoices().length > 0) _cachedTtsVoice = picked;
      voice = picked;
    } else {
      voice = _cachedTtsVoice;
    }
    const u = new SpeechSynthesisUtterance(str);
    if (voice) u.voice = voice;
    u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
    const r = resolveTtsRate(opts);
    u.rate = Math.max(0.5, Math.min(2, opts.rate ? r : r * 0.95));
    if (speechSynthesis.paused) speechSynthesis.resume();
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) {}
}

function cacheTtsDataUrl(key, dataUrl) {
  if (_ttsAudioCache.has(key)) _ttsAudioCache.delete(key);
  _ttsAudioCache.set(key, dataUrl);
  if (_ttsAudioCache.size > TTS_CACHE_MAX) {
    const oldest = _ttsAudioCache.keys().next().value;
    if (oldest !== undefined) _ttsAudioCache.delete(oldest);
  }
}

function playDataUrl(dataUrl, mySeq) {
  return new Promise((resolve) => {
    try {
      if (mySeq !== _ttsSeq) { resolve(true); return; }
      const audio = new Audio(dataUrl);
      _activeTtsAudio = audio;
      audio.onended = () => {
        if (_activeTtsAudio === audio) _activeTtsAudio = null;
      };
      audio.onerror = () => {
        if (_activeTtsAudio === audio) _activeTtsAudio = null;
        resolve(false);
      };
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => resolve(true)).catch(() => {
          if (_activeTtsAudio === audio) _activeTtsAudio = null;
          resolve(false);
        });
      } else {
        resolve(true);
      }
    } catch (_) {
      resolve(false);
    }
  });
}

/** 统一朗读入口：优先 Edge 免费神经网络 TTS（带 LRU 缓存），断网/失败瞬降系统 speechSynthesis。 */
export function speakText(text, opts = {}) {
  try {
    const str = String(text || '').trim();
    if (!str) return;
    stopActiveClipAudio();
    stopActiveTtsAudio();
    try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); } catch (_) {}

    const mySeq = _ttsSeq;
    const useEdge = !(S.settings && S.settings.ttsEngine === 'system')
      && typeof chrome !== 'undefined'
      && chrome.runtime
      && typeof chrome.runtime.sendMessage === 'function';

    if (!useEdge) {
      speakWithSystem(str, opts);
      return;
    }

    const accent = resolveAccent(opts);
    const voice = opts.voice || (opts.accent ? '' : ((S.settings && S.settings.edgeTtsVoice) || ''));
    const rate = Math.round(Math.max(0.5, Math.min(2, resolveTtsRate(opts))) * 100) / 100;
    const cacheKey = `${voice}|${accent}|${rate}|${str}`;
    const cached = _ttsAudioCache.get(cacheKey);
    if (cached) {
      cacheTtsDataUrl(cacheKey, cached);
      playDataUrl(cached, mySeq).then((ok) => {
        if (!ok && mySeq === _ttsSeq) speakWithSystem(str, opts);
      });
      return;
    }

    chrome.runtime.sendMessage({
      type: 'EDGE_TTS_SYNTH',
      text: str.slice(0, 600),
      ...(voice ? { voice } : {}),
      accent,
      rate,
    }).then((res) => {
      if (mySeq !== _ttsSeq) return;
      if (res && res.ok && res.dataUrl) {
        cacheTtsDataUrl(cacheKey, res.dataUrl);
        playDataUrl(res.dataUrl, mySeq).then((ok) => {
          if (!ok && mySeq === _ttsSeq) speakWithSystem(str, opts);
        });
      } else {
        speakWithSystem(str, opts);
      }
    }).catch(() => {
      if (mySeq === _ttsSeq) speakWithSystem(str, opts);
    });
  } catch (_) {}
}

/** 静默预取下一张复习卡的 Edge 神经网络语音（失败完全静默，不影响交互）。 */
export function prefetchSpeakText(text, opts = {}) {
  try {
    const str = String(text || '').trim();
    if (!str || (S.settings && S.settings.ttsEngine === 'system')) return;
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return;
    const accent = resolveAccent(opts);
    const voice = opts.voice || ((S.settings && S.settings.edgeTtsVoice) || '');
    const rate = Math.round(Math.max(0.5, Math.min(2, resolveTtsRate(opts))) * 100) / 100;
    const cacheKey = `${voice}|${accent}|${rate}|${str}`;
    if (_ttsAudioCache.has(cacheKey)) return;
    chrome.runtime.sendMessage({
      type: 'EDGE_TTS_PREFETCH',
      text: str.slice(0, 300),
      ...(voice ? { voice } : {}),
      accent,
      rate,
    }).catch(() => {});
  } catch (_) {}
}

export function autoPronounce(word) {
  if (!S.settings || !S.settings.autoPronounceReview) return;
  speakText(word);
}
