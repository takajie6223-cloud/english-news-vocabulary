// Online MT racing, domain-parameterized LLM calls, glossary injection, batch translation, and session-mirrored caches
import {
  getVocab,
  isValidLlmBaseUrl,
  normalizeWord,
} from '../lib/storage.js';
import { cleanWord, meaningEqualsWord } from './dict-engine.js';

export function capped(promiseOrFn, ms) {
  const ac = (typeof AbortController === 'function' && typeof promiseOrFn === 'function')
    ? new AbortController()
    : null;
  let timer = null;
  const work = typeof promiseOrFn === 'function'
    ? Promise.resolve().then(() => promiseOrFn(ac ? ac.signal : undefined))
    : promiseOrFn;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (ac) { try { ac.abort(); } catch (_) {} }
      reject(new Error(ms + 'ms 超时'));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) { clearTimeout(timer); timer = null; }
  });
}

export async function llmStream(messages, settings, opts = {}) {
  const base = String((settings && settings.llmBaseUrl) || '').trim().replace(/\/$/, '');
  if (!base || !isValidLlmBaseUrl(base)) {
    const err = new Error('无效 LLM Base URL');
    if (typeof opts.onError === 'function') opts.onError(err);
    throw err;
  }
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (settings && settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;

  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const idleMs = Number(opts.idleTimeoutMs) > 0 ? Number(opts.idleTimeoutMs) : 10000;
  const hardMs = Number(opts.hardTimeoutMs) > 0 ? Number(opts.hardTimeoutMs) : 60000;
  let idleTimer = null;
  let hardTimer = null;
  let timedOutReason = '';

  const abortWith = (reason) => {
    timedOutReason = reason;
    if (ac) {
      try { ac.abort(); } catch (_) {}
    }
  };
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abortWith(`流式响应超时 (${Math.round(idleMs / 1000)}s 无新分片)`), idleMs);
  };
  const onExtAbort = () => abortWith('cancelled');
  if (opts.signal) {
    if (opts.signal.aborted) {
      const err = new Error('cancelled');
      if (typeof opts.onError === 'function') opts.onError(err);
      throw err;
    }
    opts.signal.addEventListener('abort', onExtAbort, { once: true });
  }

  hardTimer = setTimeout(() => abortWith(`流式响应总时长超过 ${Math.round(hardMs / 1000)}s`), hardMs);
  resetIdle();

  try {
    const bodyObj = {
      model: (settings && settings.llmModel) || 'qwen3.5:9b',
      temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.2,
      stream: true,
      messages,
    };
    if (typeof opts.maxTokens === 'number' && opts.maxTokens > 0) {
      bodyObj.max_tokens = opts.maxTokens;
    }

    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers,
      ...(ac ? { signal: ac.signal } : {}),
      body: JSON.stringify(bodyObj),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const ct = String((res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '') || '').toLowerCase();
    const isSse = ct.includes('text/event-stream');
    if (!isSse || !res.body || typeof res.body.getReader !== 'function') {
      const data = await res.json();
      const text = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '');
      if (text && typeof opts.onDelta === 'function') opts.onDelta(text, text);
      if (typeof opts.onDone === 'function') opts.onDone(text);
      return text;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let fullText = '';
    let finished = false;

    const processLine = (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') {
        finished = true;
        return;
      }
      try {
        const parsed = JSON.parse(payload);
        const ch = parsed && parsed.choices && parsed.choices[0];
        const delta = (ch && ch.delta && typeof ch.delta.content === 'string' && ch.delta.content)
          || (ch && ch.message && typeof ch.message.content === 'string' && ch.message.content)
          || '';
        if (delta) {
          fullText += delta;
          if (typeof opts.onDelta === 'function') opts.onDelta(delta, fullText);
        }
      } catch (_) {}
    };

    while (!finished) {
      const { value, done } = await reader.read();
      resetIdle();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        processLine(line);
        if (finished) break;
        nl = buf.indexOf('\n');
      }
    }
    if (!finished && buf) processLine(buf);
    if (finished) {
      try { await reader.cancel(); } catch (_) {}
    }
    if (typeof opts.onDone === 'function') opts.onDone(fullText);
    return fullText;
  } catch (err) {
    const finalErr = timedOutReason ? new Error(timedOutReason) : err;
    if (typeof opts.onError === 'function') opts.onError(finalErr);
    throw finalErr;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (hardTimer) clearTimeout(hardTimer);
    if (opts.signal) {
      try { opts.signal.removeEventListener('abort', onExtAbort); } catch (_) {}
    }
  }
}

export function isLowConfidenceTranslation(src, zh) {
  const s = String(src || '').trim();
  const z = String(zh || '').trim();
  if (!z) return true;
  if (s.length >= 20) {
    const ratio = z.length / s.length;
    if (ratio < 0.15 || ratio > 4.0) return true;
    // Strip legitimate acronyms/tickers/handles (e.g. NVDA, FOMC, GDP, AI, @user) before checking ASCII ratio
    const cleanedZ = z.replace(/(?:\$[A-Z]{1,6}|@[A-Za-z0-9_]+|\b[A-Z]{2,6}\b)/g, '');
    const asciiCount = (cleanedZ.match(/[A-Za-z]/g) || []).length;
    if (cleanedZ.length > 0 && asciiCount / cleanedZ.length > 0.65) return true;
  }
  const nums = s.match(/\d+(?:\.\d+)?/g);
  if (nums && nums.length > 0 && nums.length <= 5) {
    let matched = 0;
    for (const n of nums) {
      if (z.includes(n)) matched += 1;
    }
    if (matched === 0) return true;
  }
  return false;
}

export function extractJsonObject(raw) {
  const s = String(raw || '').replace(/```json|```/gi, '').trim();
  try { return JSON.parse(s); } catch (_) {}
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {}
  }
  return null;
}

export function canLLM(settings) {
  if (!settings || !settings.enableLLM) return false;
  const base = String(settings.llmBaseUrl || '').trim();
  if (!base || !isValidLlmBaseUrl(base)) return false;
  try {
    const parsed = new URL(base);
    if (parsed.protocol === 'http:') {
      const h = parsed.hostname;
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    }
  } catch (_) {
    return false;
  }
  return !!settings.llmApiKey;
}

function posAbbr(pos) {
  const key = String(pos || '').toLowerCase();
  const map = {
    noun: 'n.', verb: 'v.', adjective: 'adj.', adverb: 'adv.',
    preposition: 'prep.', conjunction: 'conj.', pronoun: 'pron.',
    interjection: 'int.', exclamation: 'int.', numeral: 'num.',
    '名词': 'n.', '动词': 'v.', '形容词': 'adj.', '副词': 'adv.',
    '介词': 'prep.', '连词': 'conj.', '代词': 'pron.',
    '感叹词': 'int.', '数词': 'num.', '缩写': 'abbr.', '短语': 'phr.',
  };
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;
}

export async function googleTranslate(text, signal) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&dt=bd&dj=1&q=' + encodeURIComponent(String(text || '').slice(0, 1800));
  const res = await fetch(url, signal ? { method: 'GET', signal } : { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  let translation = '';
  if (Array.isArray(data.sentences)) {
    translation = data.sentences.map((s) => s.trans || '').join('');
  }
  let phonetic = '';
  let pos = '';
  let meaning = '';
  const dicts = Array.isArray(data.dict) ? data.dict : [];
  for (let i = 0; i < dicts.length; i++) {
    const d = dicts[i];
    if (!pos && d.pos) pos = posAbbr(d.pos);
    if (!meaning && Array.isArray(d.terms) && d.terms.length) {
      meaning = d.terms.slice(0, 3).join('；');
    }
    if (!phonetic && d.phonetic) phonetic = String(d.phonetic);
  }
  if (!phonetic && typeof data.phonetic === 'string') phonetic = data.phonetic;
  return { translation, phonetic, pos, meaning };
}

export async function myMemoryTranslate(text, signal) {
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(String(text || '').slice(0, 500)) + '&langpair=en|zh-CN';
  const res = await fetch(url, signal ? { method: 'GET', signal } : { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const t = data && data.responseData && data.responseData.translatedText;
  if (!t || /MYMEMORY WARNING|INVALID/i.test(t)) throw new Error('mymemory 无效响应');
  return t;
}

export async function clients5Translate(text, signal) {
  const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN&q=' + encodeURIComponent(String(text || '').slice(0, 1800));
  const res = await fetch(url, signal ? { method: 'GET', signal } : { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  let out = '';
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item === 'string') out += item;
      else if (Array.isArray(item) && typeof item[0] === 'string') out += item[0];
    }
  } else if (typeof data === 'string') {
    out = data;
  }
  if (!out) throw new Error('clients5 空响应');
  return out;
}

// Free Edge/Bing neural translator fallback (no API key; works reliably even when Google is blocked/429)
let _edgeAuthToken = '';
let _edgeAuthExp = 0;
let _edgeFailUntil = 0;

async function getEdgeTranslateToken(signal) {
  const now = Date.now();
  if (_edgeAuthToken && now < _edgeAuthExp) return _edgeAuthToken;
  if (now < _edgeFailUntil) throw new Error('edge 冷却中');
  const res = await fetch('https://edge.microsoft.com/translate/auth', signal ? { method: 'GET', signal } : { method: 'GET' });
  if (!res || !res.ok || typeof res.text !== 'function') {
    _edgeFailUntil = now + 60000;
    throw new Error('edge auth HTTP ' + (res && res.status));
  }
  const token = String(await res.text() || '').trim();
  if (!token || token.split('.').length !== 3) {
    _edgeFailUntil = now + 60000;
    throw new Error('edge auth 无效令牌');
  }
  _edgeAuthToken = token;
  _edgeAuthExp = now + 8 * 60 * 1000;
  return token;
}

export async function edgeFreeTranslate(text, signal) {
  const q = String(text || '').trim().slice(0, 2000);
  if (!q) throw new Error('empty');
  const token = await getEdgeTranslateToken(signal);
  const url = 'https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=zh-Hans';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
    },
    body: JSON.stringify([{ Text: q }]),
    ...(signal ? { signal } : {}),
  });
  if (!res || !res.ok) {
    if (res && (res.status === 401 || res.status === 403)) {
      _edgeAuthToken = '';
      _edgeAuthExp = 0;
    }
    throw new Error('edge HTTP ' + (res && res.status));
  }
  const data = await res.json();
  const translated = Array.isArray(data) && data[0] && Array.isArray(data[0].translations) && data[0].translations[0]
    ? String(data[0].translations[0].text || '').trim()
    : '';
  if (!translated) throw new Error('edge 空响应');
  return translated;
}

// Optional Chrome Built-in Offline Translator API (zero-cost on-device neural MT when supported by Chrome)
let _chromeTranslator = null;
let _chromeTranslatorTried = false;

export async function chromeBuiltinTranslate(text) {
  try {
    const q = String(text || '').trim();
    if (!q || q.length > 2000) return '';
    if (!_chromeTranslator && !_chromeTranslatorTried) {
      _chromeTranslatorTried = true;
      const api = (typeof self !== 'undefined' && self.Translator)
        || (typeof globalThis !== 'undefined' && globalThis.Translator)
        || null;
      if (api && typeof api.availability === 'function' && typeof api.create === 'function') {
        const avail = await api.availability({ sourceLanguage: 'en', targetLanguage: 'zh-Hans' }).catch(() => 'unavailable');
        if (avail === 'available' || avail === 'readily') {
          _chromeTranslator = await api.create({ sourceLanguage: 'en', targetLanguage: 'zh-Hans' }).catch(() => null);
        }
      }
    }
    if (_chromeTranslator && typeof _chromeTranslator.translate === 'function') {
      const out = await _chromeTranslator.translate(q);
      return String(out || '').trim();
    }
  } catch (_) {}
  return '';
}

function raceSuccess(jobs) {
  return new Promise((resolve) => {
    let pending = jobs.length;
    let done = false;
    const errors = [];
    const cancelOthers = (winner) => {
      for (const j of jobs) {
        if (j !== winner && typeof j.cancel === 'function') {
          try { j.cancel(); } catch (_) {}
        }
      }
    };
    if (!pending) { resolve(null); return; }
    jobs.forEach((j) => {
      j.promise.then(
        (text) => {
          if (done) return;
          if (!text) { errors.push(j.src + ': 空结果'); }
          else {
            done = true;
            cancelOthers(j);
            const out = (typeof text === 'object') ? text : { text };
            out.src = j.src;
            resolve(out);
            return;
          }
          pending -= 1;
          if (pending === 0) { done = true; resolve({ errors }); }
        },
        (err) => {
          if (done) return;
          errors.push(j.src + ': ' + String((err && err.message) || err));
          pending -= 1;
          if (pending === 0) { done = true; resolve({ errors }); }
        }
      );
    });
  });
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function domainLabel(domain) {
  switch (String(domain || '').toLowerCase()) {
    case 'social':
      return '社交媒体（X/Twitter 推文与口语缩写/网络热梗）';
    case 'youtube':
      return 'YouTube 视频口语与字幕（自然口语、连读与短语动词）';
    case 'twitch':
      return 'Twitch 直播弹幕与主播口语（游戏/直播黑话与快速对话）';
    default:
      return '英文新闻与深度长文（如 WSJ/FT/经济学人，保持术语严谨与行文地道）';
  }
}

const BRIEF_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'has', 'had', 'were', 'was', 'are', 'but',
  'not', 'you', 'your', 'they', 'their', 'them', 'will', 'would', 'could', 'should', 'can', 'about',
  'into', 'over', 'after', 'before', 'between', 'under', 'above', 'more', 'most', 'some', 'such',
  'than', 'then', 'there', 'these', 'those', 'when', 'where', 'which', 'while', 'what', 'who', 'whom',
  'been', 'being', 'also', 'just', 'like', 'only', 'very', 'much', 'many', 'well', 'even', 'here',
]);

export function createTranslateEngine({ dict }) {
  const LOOKUP_CACHE = new Map();
  const LOOKUP_CACHE_MAX = 500;
  const LOOKUP_CACHE_MIRROR = 'rvLookupCacheMirror';

  const SENTENCE_CACHE = new Map();
  const SENTENCE_CACHE_MAX = 300;
  const SENTENCE_CACHE_MIRROR = 'rvSentenceCacheMirror';
  const SENTENCE_INFLIGHT = new Map();

  const CTX_CACHE = new Map();
  const CTX_CACHE_MAX = 200;
  const CTX_CACHE_MIRROR = 'rvCtxCacheMirror';

  const TAB_GLOSSARY = new Map();
  const TAB_GLOSSARY_MAX = 200;
  const TAB_GLOSSARY_TABS_MAX = 30;
  const TAB_GLOSSARY_MIRROR = 'rvTabGlossary';

  let mirrorTimer = null;
  let mirrorDirty = false;

  function scheduleCacheMirror() {
    mirrorDirty = true;
    if (mirrorTimer) return;
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      if (!mirrorDirty) return;
      mirrorDirty = false;
      try {
        if (chrome.storage && chrome.storage.session) {
          chrome.storage.session.set({
            [LOOKUP_CACHE_MIRROR]: Array.from(LOOKUP_CACHE.entries()),
            [SENTENCE_CACHE_MIRROR]: Array.from(SENTENCE_CACHE.entries()),
            [CTX_CACHE_MIRROR]: Array.from(CTX_CACHE.entries()),
            [TAB_GLOSSARY_MIRROR]: Array.from(TAB_GLOSSARY.entries()).map(([tid, m]) => [tid, Array.from(m.entries())]),
          });
        }
      } catch (_) {}
    }, 5000);
  }

  function restoreMapFromSession(map, max, arr) {
    if (!Array.isArray(arr)) return;
    for (let i = Math.max(0, arr.length - max); i < arr.length; i++) {
      const e = arr[i];
      if (Array.isArray(e) && e[0] && e[1] && !map.has(e[0])) {
        if (map.size >= max) map.delete(map.keys().next().value);
        map.set(e[0], e[1]);
      }
    }
  }

  let CACHE_RESTORING = Promise.resolve();
  try {
    if (chrome.storage && chrome.storage.session) {
      CACHE_RESTORING = chrome.storage.session
        .get([LOOKUP_CACHE_MIRROR, SENTENCE_CACHE_MIRROR, CTX_CACHE_MIRROR, TAB_GLOSSARY_MIRROR])
        .then((d) => {
          if (!d) return;
          restoreMapFromSession(LOOKUP_CACHE, LOOKUP_CACHE_MAX, d[LOOKUP_CACHE_MIRROR]);
          restoreMapFromSession(SENTENCE_CACHE, SENTENCE_CACHE_MAX, d[SENTENCE_CACHE_MIRROR]);
          restoreMapFromSession(CTX_CACHE, CTX_CACHE_MAX, d[CTX_CACHE_MIRROR]);
          if (Array.isArray(d[TAB_GLOSSARY_MIRROR])) {
            for (const pair of d[TAB_GLOSSARY_MIRROR].slice(-TAB_GLOSSARY_TABS_MAX)) {
              if (!Array.isArray(pair) || !pair[0] || !Array.isArray(pair[1])) continue;
              const tabMap = new Map();
              restoreMapFromSession(tabMap, TAB_GLOSSARY_MAX, pair[1]);
              if (tabMap.size) TAB_GLOSSARY.set(String(pair[0]), tabMap);
            }
          }
        })
        .catch(() => {});
    }
  } catch (_) {}

  function getTabGlossary(tabId) {
    if (tabId == null) return [];
    const tabMap = TAB_GLOSSARY.get(String(tabId));
    if (!tabMap || !tabMap.size) return [];
    return Array.from(tabMap.values()).map((v) => ({ term: v.term, zh: v.zh }));
  }

  function upsertTabGlossaryTerm(tabId, term, zh) {
    if (tabId == null) return;
    const t = String(term || '').trim().slice(0, 60);
    const z = String(zh || '').trim().slice(0, 60);
    if (!t || !z) return;
    const tk = String(tabId);
    let tabMap = TAB_GLOSSARY.get(tk);
    if (!tabMap) {
      if (TAB_GLOSSARY.size >= TAB_GLOSSARY_TABS_MAX) {
        TAB_GLOSSARY.delete(TAB_GLOSSARY.keys().next().value);
      }
      tabMap = new Map();
      TAB_GLOSSARY.set(tk, tabMap);
    }
    const lk = t.toLowerCase();
    const prev = tabMap.get(lk);
    if (!prev && tabMap.size >= TAB_GLOSSARY_MAX) {
      tabMap.delete(tabMap.keys().next().value);
    }
    tabMap.set(lk, { term: t, zh: z, ts: Date.now(), hits: (prev ? prev.hits : 0) + 1 });
    scheduleCacheMirror();
  }

  const GLOSSARY_MAX_NGRAM = 6;
  let glossaryIdxCache = { finRef: null, finSize: -1, entRef: null, entSize: -1, map: new Map() };

  function getGlossaryInvertedIndex() {
    const fin = dict && dict.getFinanceDict ? dict.getFinanceDict() : null;
    const ent = dict && dict.getEntityDict ? dict.getEntityDict() : null;
    const finSize = fin ? fin.size : 0;
    const entSize = ent ? ent.size : 0;
    if (
      glossaryIdxCache.finRef === fin &&
      glossaryIdxCache.finSize === finSize &&
      glossaryIdxCache.entRef === ent &&
      glossaryIdxCache.entSize === entSize
    ) {
      return glossaryIdxCache.map;
    }
    const map = new Map();
    const indexEntry = (termKey, displayTerm, zh) => {
      const k = String(termKey || '').trim().toLowerCase();
      const z = String(zh || '').trim();
      if (!k || k.length < 4 || !z) return;
      const words = k.match(/[a-z0-9]+/g);
      if (!words || !words.length || words.length > GLOSSARY_MAX_NGRAM) return;
      const first = words[0];
      let bucket = map.get(first);
      if (!bucket) {
        bucket = [];
        map.set(first, bucket);
      }
      bucket.push({ termLower: k, words, term: String(displayTerm || k).trim(), zh: z });
    };
    if (fin && fin.size) {
      fin.forEach((val, k) => indexEntry(k, k, val && val.zh));
    }
    if (ent && ent.size) {
      ent.forEach((val, k) => indexEntry(k, (val && val.en) || k, val && val.zh));
    }
    glossaryIdxCache = { finRef: fin, finSize, entRef: ent, entSize, map };
    return map;
  }

  function scanDictTermsInText(text, onMatch) {
    const indexMap = getGlossaryInvertedIndex();
    if (!indexMap.size) return;
    const tokens = String(text || '').toLowerCase().match(/[a-z0-9]+/g);
    if (!tokens || !tokens.length) return;
    for (let i = 0; i < tokens.length; i++) {
      const bucket = indexMap.get(tokens[i]);
      if (!bucket) continue;
      for (let b = 0; b < bucket.length; b++) {
        const cand = bucket[b];
        const wlen = cand.words.length;
        if (i + wlen > tokens.length) continue;
        let ok = true;
        for (let j = 1; j < wlen; j++) {
          if (tokens[i + j] !== cand.words[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          if (onMatch(cand.term, cand.zh) === false) return;
        }
      }
    }
  }

  function recordTabGlossaryFromPair(tabId, src, zh, explicitGlossary) {
    if (tabId == null || !src || !zh) return;
    const lowerSrc = String(src).toLowerCase();
    if (Array.isArray(explicitGlossary)) {
      for (const g of explicitGlossary) {
        const term = typeof g === 'string'
          ? (g.includes(':') ? g.slice(0, g.indexOf(':')) : '')
          : (g && (g.term || g.word));
        const meaning = typeof g === 'string'
          ? (g.includes(':') ? g.slice(g.indexOf(':') + 1) : '')
          : (g && (g.meaning || g.zh));
        if (term && meaning && lowerSrc.includes(String(term).toLowerCase())) {
          upsertTabGlossaryTerm(tabId, term, meaning);
        }
      }
    }
    scanDictTermsInText(lowerSrc, (term, termZh) => {
      upsertTabGlossaryTerm(tabId, term, termZh);
    });
  }

  function cacheGet(key) {
    return LOOKUP_CACHE.get(key);
  }

  function cacheSet(key, val) {
    if (LOOKUP_CACHE.size >= LOOKUP_CACHE_MAX) {
      LOOKUP_CACHE.delete(LOOKUP_CACHE.keys().next().value);
    }
    LOOKUP_CACHE.set(key, val);
    scheduleCacheMirror();
  }

  function ctxGet(key) {
    return CTX_CACHE.get(key);
  }

  function ctxSet(key, val) {
    if (CTX_CACHE.size >= CTX_CACHE_MAX) {
      CTX_CACHE.delete(CTX_CACHE.keys().next().value);
    }
    CTX_CACHE.set(key, val);
    scheduleCacheMirror();
  }

  function buildAutoGlossary(text, extraGlossary) {
    const out = [];
    const seen = new Set();
    const pushItem = (term, meaning) => {
      const t = String(term || '').trim().slice(0, 60);
      const m = String(meaning || '').trim().slice(0, 80);
      const kl = t.toLowerCase();
      if (!t || !m || seen.has(kl) || out.length >= 10) return;
      seen.add(kl);
      out.push(t + ' -> ' + m);
    };
    if (Array.isArray(extraGlossary)) {
      for (const g of extraGlossary) {
        if (out.length >= 10) break;
        if (typeof g === 'string') {
          const idx = g.indexOf(':');
          if (idx > 0) pushItem(g.slice(0, idx), g.slice(idx + 1));
        } else if (g && (g.term || g.word)) {
          pushItem(g.term || g.word, g.meaning || g.zh);
        }
      }
    }
    scanDictTermsInText(text, (term, zh) => {
      if (out.length >= 10) return false;
      pushItem(term, zh);
      return out.length < 10;
    });
    return out;
  }

  async function llmExplain(word, sentence, settings, domain) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const dom = domainLabel(domain);
    const data = await capped(async function (signal) {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          model: settings.llmModel || 'gpt-4o-mini',
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content: '你是英语助教（场景：' + dom + '）。根据给出的英文句子解释目标词或短语。只输出 JSON：{"meaning":"中文核心义（短）","pos":"词性","defEn":"简短英文释义"}',
            },
            { role: 'user', content: 'word: ' + word + '\nsentence: ' + sentence },
          ],
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, 20000);
    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.meaning) throw new Error('模型未返回有效 JSON');
    return parsed;
  }

  async function llmEnrichWord(word, sentence, settings) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const data = await capped(async function (signal) {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          model: settings.llmModel || 'gpt-4o-mini',
          temperature: 0.3,
          messages: [
            {
              role: 'system',
              content: '你是英语词典编辑。为给定的英文词（附用户读到它的原句作参考）输出权威简要信息。只输出 JSON：'
                + '{"defEn":"简短英文释义，不超过20词","example":"一条典型英文例句，不超过18词，用到该词",'
                + '"zh":"例句的中文翻译","colloc":[["英文搭配","中文对应"],...] 给2到3条真实高频搭配,'
                + '"etym":"一句中文词源，不超过60字，说清词根含义"}',
            },
            { role: 'user', content: 'word: ' + word + (sentence ? '\nsentence: ' + String(sentence).slice(0, 300) : '') },
          ],
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, 30000);
    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('LLM 输出不是 JSON');
    const str = (v, max) => (typeof v === 'string' && v.trim() ? String(v).trim().slice(0, max) : '');
    const colloc = Array.isArray(parsed.colloc)
      ? parsed.colloc
          .filter((p) => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string' && p[0].trim() && p[1].trim())
          .slice(0, 4)
          .map((p) => [String(p[0]).trim().slice(0, 40), String(p[1]).trim().slice(0, 20)])
      : [];
    return {
      defEn: str(parsed.defEn, 300),
      example: str(parsed.example, 240),
      zh: str(parsed.zh, 120),
      colloc,
      etym: str(parsed.etym, 120),
    };
  }

  async function llmContextSense(word, sentence, senses, settings, signal) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const list = (senses || []).slice(0, 8).map((s, i) => (i + 1) + '. ' + String(s).slice(0, 80)).join('\n');
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers,
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        model: settings.llmModel || 'gpt-4o-mini',
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content: '你是英语助教。给定英文句子和词典义项列表（带编号），判断目标词在本句中的含义。只输出 JSON：{"idx":编号数字,"meaning":"结合本句的中文释义，不超过60字"}',
          },
          { role: 'user', content: 'word: ' + word + '\nsentence: ' + String(sentence || '').slice(0, 300) + '\nsenses:\n' + list },
        ],
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    const parsed = extractJsonObject(raw);
    const meaning = parsed && typeof parsed.meaning === 'string' ? parsed.meaning.trim().slice(0, 60) : '';
    if (!meaning || meaningEqualsWord(meaning, word)) throw new Error('无效结果');
    return { idx: Number(parsed.idx) || 0, meaning };
  }

  function buildSentenceTranslateMessages(text, context, domain, glossary) {
    const ctx = String(context || '').trim().slice(0, 2000);
    const gl = buildAutoGlossary(text, glossary);
    const parts = [];
    if (ctx) parts.push('上一段原文（仅供理解上下文消歧，不要翻译这一段）：\n' + ctx);
    if (gl.length) parts.push('术语对照表（保持一致）：\n' + gl.join('\n'));
    parts.push('待翻译内容：\n' + text);
    const dom = domainLabel(domain);
    return [
      { role: 'system', content: '将以下英文（场景：' + dom + '）翻译成准确、地道、符合语域的中文。只输出译文，不要解释。' },
      { role: 'user', content: parts.join('\n\n') },
    ];
  }

  async function llmTranslateSentence(text, settings, context, domain, glossary, externalSignal) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const messages = buildSentenceTranslateMessages(text, context, domain, glossary);
    const data = await capped(async function (signal) {
      let sig = signal;
      let onExtAbort = null;
      const ac = (externalSignal && typeof AbortController === 'function') ? new AbortController() : null;
      if (ac) {
        if (externalSignal.aborted) ac.abort();
        else {
          onExtAbort = () => ac.abort();
          externalSignal.addEventListener('abort', onExtAbort, { once: true });
        }
        if (signal) {
          if (signal.aborted) ac.abort();
          else signal.addEventListener('abort', () => ac.abort(), { once: true });
        }
        sig = ac.signal;
      }
      try {
        const res = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers,
          ...(sig ? { signal: sig } : {}),
          body: JSON.stringify({
            model: settings.llmModel || 'qwen3.5:9b',
            temperature: 0.2,
            messages,
          }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      } finally {
        if (externalSignal && onExtAbort) {
          try { externalSignal.removeEventListener('abort', onExtAbort); } catch (_) {}
        }
      }
    }, 25000);
    return ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
  }

  function buildSyntaxMessages(text, domain) {
    const dom = domainLabel(domain);
    return [
      {
        role: 'system',
        content: '你是专业英语句法分析助教（场景：' + dom + '）。分析给定英文长难句，只输出合法 JSON：'
          + '{"translation":"流畅中文翻译","structure":"一句话概括主干句型",'
          + '"clauses":[{"role":"主句/从句/短语角色","text":"英文片段","explain":"简明语法与语境解释"}],'
          + '"keywords":[{"word":"关键词或搭配","meaning":"在本句中的中文含义"}]}',
      },
      { role: 'user', content: String(text || '').slice(0, 1200) },
    ];
  }

  function parseSyntaxBreakdownRaw(raw) {
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回有效句法 JSON');
    const clauses = Array.isArray(parsed.clauses)
      ? parsed.clauses.filter((c) => c && (c.text || c.explain)).slice(0, 12).map((c) => ({
          role: String(c.role || '成分').trim().slice(0, 40),
          text: String(c.text || '').trim().slice(0, 300),
          explain: String(c.explain || '').trim().slice(0, 240),
        }))
      : [];
    const keywords = Array.isArray(parsed.keywords)
      ? parsed.keywords.filter((k) => k && (k.word || k.meaning)).slice(0, 10).map((k) => ({
          word: String(k.word || '').trim().slice(0, 60),
          meaning: String(k.meaning || '').trim().slice(0, 120),
        }))
      : [];
    return {
      translation: String(parsed.translation || '').trim().slice(0, 500),
      structure: String(parsed.structure || '').trim().slice(0, 200),
      clauses,
      keywords,
    };
  }

  async function llmSyntaxBreakdown(text, settings, domain) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const data = await capped(async function (signal) {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          model: settings.llmModel || 'qwen3.5:9b',
          temperature: 0.2,
          messages: buildSyntaxMessages(text, domain),
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, 25000);
    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    return parseSyntaxBreakdownRaw(raw);
  }

  function buildSpokenNotesMessages(text, platform, context) {
    const userPrompt = (context ? '场景/频道信息：' + context + '\n' : '') + '台词/字幕：\n' + text;
    return [
      {
        role: 'system',
        content: '你是英语口语、连读弱读与网络/直播俚语助教（场景：' + platform + '）。分析给定英文台词，只输出合法 JSON：'
          + '{"naturalZh":"地道中文意译","tone":"语气/语域简标",'
          + '"reductions":[{"spoken":"连读或缩略形式","standard":"标准完整形式","note":"简明发音或用法说明"}],'
          + '"slang":[{"term":"俚语/黑话/短语动词/缩略词","meaning":"中文释义与语境用法"}]}',
      },
      { role: 'user', content: userPrompt },
    ];
  }

  function parseSpokenNotesRaw(raw) {
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回有效口语解析 JSON');
    const reductions = Array.isArray(parsed.reductions)
      ? parsed.reductions.filter((r) => r && (r.spoken || r.standard)).slice(0, 8).map((r) => ({
          spoken: String(r.spoken || '').trim().slice(0, 60),
          standard: String(r.standard || '').trim().slice(0, 80),
          note: String(r.note || '').trim().slice(0, 180),
        }))
      : [];
    const slang = Array.isArray(parsed.slang)
      ? parsed.slang.filter((s) => s && (s.term || s.meaning)).slice(0, 8).map((s) => ({
          term: String(s.term || '').trim().slice(0, 60),
          meaning: String(s.meaning || '').trim().slice(0, 180),
        }))
      : [];
    return {
      naturalZh: String(parsed.naturalZh || '').trim().slice(0, 400),
      tone: String(parsed.tone || '').trim().slice(0, 40),
      reductions,
      slang,
    };
  }

  async function llmSpokenNotes(text, platform, context, settings) {
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) throw new Error('无效 LLM Base URL');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
    const data = await capped(async function (signal) {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          model: settings.llmModel || 'qwen3.5:9b',
          temperature: 0.2,
          messages: buildSpokenNotesMessages(text, platform, context),
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, 20000);
    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    return parseSpokenNotesRaw(raw);
  }

  async function raceOnlineMt(q, settings) {
    const out = { text: '', source: '', errors: [] };
    const source = (settings && settings.translateSource) || 'auto';
    if (source === 'auto') {
      const localMt = await chromeBuiltinTranslate(q);
      if (localMt) {
        out.text = localMt;
        out.source = 'chrome-ai';
        return out;
      }
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return out;
    const netJobs = [];
    if (source !== 'mymemory' && source !== 'edge') {
      netJobs.push({
        src: 'google',
        promise: capped((signal) => googleTranslate(q, signal), 1600).then(
          (g) => {
            if (!g.translation) throw new Error('google 空结果');
            return { text: g.translation };
          },
          (err) => { throw err; }
        ),
      });
    }
    if (source === 'edge') {
      netJobs.push({
        src: 'edge',
        promise: capped((signal) => edgeFreeTranslate(q, signal), 3500).then((text) => ({ text })),
      });
    }
    if (source === 'auto') {
      netJobs.push({
        src: 'clients5',
        promise: capped((signal) => clients5Translate(q, signal), 3000).then(
          (text) => ({ text }),
          (err) => { throw err; }
        ),
      });
      let edgeTimer = null;
      netJobs.push({
        src: 'edge',
        cancel: () => { if (edgeTimer) { clearTimeout(edgeTimer); edgeTimer = null; } },
        promise: new Promise((resolve, reject) => {
          edgeTimer = setTimeout(() => {
            edgeTimer = null;
            capped((signal) => edgeFreeTranslate(q, signal), 3500)
              .then((text) => resolve({ text }))
              .catch(reject);
          }, 350);
        }),
      });
      let mmTimer = null;
      netJobs.push({
        src: 'mymemory',
        cancel: () => { if (mmTimer) { clearTimeout(mmTimer); mmTimer = null; } },
        promise: new Promise((resolve, reject) => {
          mmTimer = setTimeout(() => {
            mmTimer = null;
            capped((signal) => myMemoryTranslate(q, signal), 4000).then(resolve, reject);
          }, 1000);
        }),
      });
    }
    const won = netJobs.length ? await raceSuccess(netJobs) : null;
    if (won && won.src) {
      out.text = won.text;
      out.source = won.src;
    } else if (won && Array.isArray(won.errors)) {
      for (const e of won.errors) out.errors.push(e);
    }

    if (!out.text && source !== 'google' && source !== 'auto' && source !== 'edge') {
      try {
        const m = await capped((signal) => myMemoryTranslate(q, signal), 5000);
        if (m) {
          out.text = m;
          out.source = 'mymemory';
        }
      } catch (e) {
        out.errors.push('mymemory: ' + (e.message || e));
      }
    }
    return out;
  }

  async function translateSentenceUncached(q, settings, context, domain, glossary) {
    const out = { text: '', source: '', errors: [] };
    const source = settings.translateSource || 'auto';
    const llmEnabled = canLLM(settings);

    // P0 fix: localLLM must never leak sentences to Google/online MT
    if (source === 'localLLM') {
      if (llmEnabled) {
        try {
          out.text = await llmTranslateSentence(q, settings, context, domain, glossary);
          if (out.text) {
            out.source = 'llm';
            out.refined = true;
          }
        } catch (e) {
          out.errors.push('llm: ' + e.message);
        }
      } else {
        out.errors.push('localLLM 未启用或配置不完整');
      }
      return out;
    }

    // Only block on LLM before fast MT if caller explicitly turned off fastSentenceFirst
    const preferLlm = llmEnabled && settings.preferLlmForContext !== false && Boolean(String(context || '').trim() || (Array.isArray(glossary) && glossary.length));
    const waitLlmFirst = preferLlm && settings.fastSentenceFirst === false;
    if (waitLlmFirst) {
      try {
        out.text = await llmTranslateSentence(q, settings, context, domain, glossary);
        if (out.text) {
          out.source = 'llm';
          out.refined = true;
          return out;
        }
      } catch (e) {
        out.errors.push('llm: ' + e.message);
      }
    }

    const mtOut = await raceOnlineMt(q, settings);
    out.text = mtOut.text;
    out.source = mtOut.source;
    for (const e of mtOut.errors) out.errors.push(e);

    if (llmEnabled && !out.text && !waitLlmFirst) {
      try {
        out.text = await llmTranslateSentence(q, settings, context, domain, glossary);
        if (out.text) {
          out.source = 'llm';
          out.refined = true;
        }
      } catch (e) {
        out.errors.push('llm: ' + e.message);
      }
    }
    return out;
  }

  async function streamTranslateSentence(text, settings, opts = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    settings = settings || {};
    const q = String(text || '').trim();
    if (!q) throw new Error('参数不足');
    const source = settings.translateSource || 'auto';
    if (source === 'localOnly') {
      const fail = { ok: false, text: '', source: '', errors: ['localOnly 不支持整句翻译'] };
      if (typeof opts.onDone === 'function') opts.onDone(fail);
      return fail;
    }

    const tabId = opts.tabId != null ? opts.tabId : null;
    const context = opts.context || '';
    const domain = opts.domain || 'news';
    const mergedGlossary = mergeGlossaries(opts.glossary, tabId);
    const llmEnabled = canLLM(settings);
    const ctxKey = llmEnabled ? (String(domain) + '|' + String(context).trim().slice(0, 120)) : '';
    const ckey = source + '|' + (llmEnabled ? '1' : '0') + '|' + ctxKey + '|' + q;
    const hit = SENTENCE_CACHE.get(ckey);

    const cacheStore = (entry) => {
      if (!entry || !entry.text) return;
      if (SENTENCE_CACHE.size >= SENTENCE_CACHE_MAX) {
        SENTENCE_CACHE.delete(SENTENCE_CACHE.keys().next().value);
      }
      SENTENCE_CACHE.set(ckey, entry);
      if (tabId != null) recordTabGlossaryFromPair(tabId, q, entry.text, mergedGlossary);
      scheduleCacheMirror();
    };

    if (hit && hit.text && (hit.refined || !llmEnabled || source === 'localLLM')) {
      SENTENCE_CACHE.delete(ckey);
      SENTENCE_CACHE.set(ckey, hit);
      if (tabId != null) recordTabGlossaryFromPair(tabId, q, hit.text, mergedGlossary);
      const donePayload = { ok: true, ...hit, cached: true };
      if (typeof opts.onDone === 'function') opts.onDone(donePayload);
      return donePayload;
    }

    const runLlmForStream = async () => {
      if (typeof opts.onDelta === 'function') {
        const msgs = buildSentenceTranslateMessages(q, context, domain, mergedGlossary);
        const streamed = await llmStream(msgs, settings, {
          temperature: 0.2,
          signal: opts.signal,
          idleTimeoutMs: 12000,
          hardTimeoutMs: 30000,
          onDelta: (delta, fullText) => {
            try { opts.onDelta(delta, fullText); } catch (_) {}
          },
        });
        return String(streamed || '').trim();
      }
      return llmTranslateSentence(q, settings, context, domain, mergedGlossary, opts.signal);
    };

    // Strict LLM-only mode (localLLM or fastSentenceFirst === false)
    if (source === 'localLLM' || (llmEnabled && settings.fastSentenceFirst === false)) {
      if (!llmEnabled) {
        const fail = { ok: false, text: '', source: '', errors: ['localLLM 未启用或配置不完整'] };
        if (typeof opts.onDone === 'function') opts.onDone(fail);
        return fail;
      }
      try {
        const llmText = await runLlmForStream();
        if (llmText) {
          const entry = { text: llmText, source: 'llm', refined: true, errors: [] };
          cacheStore(entry);
          const donePayload = { ok: true, ...entry };
          if (typeof opts.onDone === 'function') opts.onDone(donePayload);
          return donePayload;
        }
      } catch (e) {
        if (opts.signal && opts.signal.aborted) throw e;
        if (source === 'localLLM') {
          const fail = { ok: false, text: '', source: '', errors: ['llm: ' + e.message] };
          if (typeof opts.onDone === 'function') opts.onDone(fail);
          return fail;
        }
      }
      // Fall back to MT if fastSentenceFirst === false (and not localLLM) and LLM failed
      const mtOut = await raceOnlineMt(q, settings);
      if (mtOut && mtOut.text) {
        cacheStore(mtOut);
        const donePayload = { ok: true, ...mtOut };
        if (typeof opts.onDone === 'function') opts.onDone(donePayload);
        return donePayload;
      }
      const fail = { ok: false, text: '', source: '', errors: (mtOut && mtOut.errors) || ['翻译失败'] };
      if (typeof opts.onDone === 'function') opts.onDone(fail);
      return fail;
    }

    // Fast-first mode: race online MT and run LLM refinement in parallel
    let llmFinished = false;
    const mtPromise = (hit && hit.text)
      ? Promise.resolve(hit)
      : raceOnlineMt(q, settings);

    mtPromise.then((mtOut) => {
      if (llmFinished || (opts.signal && opts.signal.aborted)) return;
      if (mtOut && mtOut.text) {
        if (!hit) cacheStore(mtOut);
        if (typeof opts.onPartial === 'function') {
          opts.onPartial({
            ok: true,
            text: mtOut.text,
            source: mtOut.source,
            draft: true,
            ...(hit ? { cached: true } : {}),
          });
        }
      }
    }).catch(() => {});

    if (llmEnabled) {
      try {
        const llmText = await runLlmForStream();
        llmFinished = true;
        if (llmText) {
          const entry = { text: llmText, source: 'llm', refined: true, errors: [] };
          cacheStore(entry);
          const donePayload = { ok: true, ...entry };
          if (typeof opts.onDone === 'function') opts.onDone(donePayload);
          return donePayload;
        }
      } catch (e) {
        llmFinished = true;
        if (opts.signal && opts.signal.aborted) throw e;
      }
    } else {
      llmFinished = true;
    }

    const mtOut = await mtPromise;
    if (mtOut && mtOut.text) {
      if (!hit) cacheStore(mtOut);
      const donePayload = { ok: true, text: mtOut.text, source: mtOut.source, errors: mtOut.errors || [], refined: false };
      if (typeof opts.onDone === 'function') opts.onDone(donePayload);
      return donePayload;
    }
    const fail = { ok: false, text: '', source: '', errors: (mtOut && mtOut.errors) || ['翻译失败'] };
    if (typeof opts.onDone === 'function') opts.onDone(fail);
    return fail;
  }

  function mergeGlossaries(glossary, tabId) {
    const base = Array.isArray(glossary) ? glossary : [];
    const tabEntries = getTabGlossary(tabId);
    if (!tabEntries.length) return base;
    return base.concat(tabEntries);
  }

  async function translateSentence(text, settings, context, domain, glossary, opts = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    settings = settings || {};
    const q = String(text || '').trim();
    const emptyOut = { text: '', source: '', errors: [] };
    if (!q) return emptyOut;
    const source = settings.translateSource || 'auto';
    if (source === 'localOnly') {
      emptyOut.errors.push('localOnly 不支持整句翻译');
      return emptyOut;
    }

    const tabId = opts && opts.tabId != null ? opts.tabId : null;
    const mergedGlossary = mergeGlossaries(glossary, tabId);
    const llmEnabled = canLLM(settings);
    const ctxKey = llmEnabled ? (String(domain || '') + '|' + String(context || '').trim().slice(0, 120)) : '';
    const ckey = source + '|' + (llmEnabled ? '1' : '0') + '|' + ctxKey + '|' + q;
    const hit = SENTENCE_CACHE.get(ckey);
    if (hit) {
      SENTENCE_CACHE.delete(ckey);
      SENTENCE_CACHE.set(ckey, hit);
      if (tabId != null && hit.text) recordTabGlossaryFromPair(tabId, q, hit.text, mergedGlossary);
      return { ...hit, cached: true };
    }

    if (SENTENCE_INFLIGHT.has(ckey)) {
      return SENTENCE_INFLIGHT.get(ckey);
    }

    const job = translateSentenceUncached(q, settings, context, domain, mergedGlossary)
      .then((out) => {
        if (out && out.text) {
          if (SENTENCE_CACHE.size >= SENTENCE_CACHE_MAX) {
            SENTENCE_CACHE.delete(SENTENCE_CACHE.keys().next().value);
          }
          SENTENCE_CACHE.set(ckey, out);
          if (tabId != null) recordTabGlossaryFromPair(tabId, q, out.text, mergedGlossary);
          scheduleCacheMirror();
        }
        return out;
      })
      .finally(() => {
        SENTENCE_INFLIGHT.delete(ckey);
      });
    SENTENCE_INFLIGHT.set(ckey, job);
    return job;
  }

  async function translateBatch(texts, settings, opts = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    const list = Array.isArray(texts) ? texts.map((t) => String(t || '').trim()).slice(0, 24) : [];
    const translations = new Array(list.length).fill('');
    const errors = [];
    if (!list.length) return { ok: true, translations, errors };
    const source = (settings && settings.translateSource) || 'auto';
    if (source === 'localOnly') {
      return { ok: false, translations, errors: ['localOnly 不支持整句翻译'] };
    }

    const tabId = opts && opts.tabId != null ? opts.tabId : null;
    const domain = String(opts.domain || 'news');
    const context = String(opts.context || '').trim().slice(0, 1500);
    const glossary = mergeGlossaries(opts.glossary, tabId);
    const llmEnabled = canLLM(settings);
    const missingIdx = [];

    for (let i = 0; i < list.length; i++) {
      if (!list[i]) continue;
      const ctxKey = llmEnabled ? (domain + '|' + context.slice(0, 120)) : '';
      const ckey = source + '|' + (llmEnabled ? '1' : '0') + '|' + ctxKey + '|' + list[i];
      const hit = SENTENCE_CACHE.get(ckey);
      if (hit && hit.text) translations[i] = hit.text;
      else missingIdx.push(i);
    }

    if (missingIdx.length && llmEnabled && (source === 'localLLM' || settings.preferLlmForContext !== false)) {
      const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
      if (base && isValidLlmBaseUrl(base)) {
        const headers = { 'Content-Type': 'application/json' };
        if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
        const CHUNK = 8;
        const CONCURRENCY = 2;
        const slices = [];
        for (let c = 0; c < missingIdx.length; c += CHUNK) {
          slices.push(missingIdx.slice(c, c + CHUNK));
        }
        const runSlice = async (sliceIdx) => {
          const numbered = sliceIdx.map((idx, pos) => `${pos + 1}. ${list[idx].slice(0, 600)}`).join('\n');
          const gl = buildAutoGlossary(numbered, glossary);
          try {
            const data = await capped(async function (signal) {
              const res = await fetch(base + '/chat/completions', {
                method: 'POST',
                headers,
                ...(signal ? { signal } : {}),
                body: JSON.stringify({
                  model: settings.llmModel || 'qwen3.5:9b',
                  temperature: 0.2,
                  messages: [
                    {
                      role: 'system',
                      content: '将下列编号英文（场景：' + domainLabel(domain) + '）逐条译为自然中文。只输出 JSON：{"translations":["译文1","译文2",...]}，长度必须与输入条数一致。',
                    },
                    {
                      role: 'user',
                      content: (context ? '背景上下文：\n' + context + '\n\n' : '')
                        + (gl.length ? '术语表：\n' + gl.join('\n') + '\n\n' : '')
                        + numbered,
                    },
                  ],
                }),
              });
              if (!res.ok) throw new Error('HTTP ' + res.status);
              return res.json();
            }, 25000);
            const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
            const parsed = extractJsonObject(raw);
            const arr = parsed && Array.isArray(parsed.translations) ? parsed.translations : [];
            for (let k = 0; k < sliceIdx.length; k++) {
              const idx = sliceIdx[k];
              const zh = typeof arr[k] === 'string' ? arr[k].trim() : '';
              if (zh) {
                translations[idx] = zh;
                const ctxKey = domain + '|' + context.slice(0, 120);
                const ckey = source + '|1|' + ctxKey + '|' + list[idx];
                if (SENTENCE_CACHE.size >= SENTENCE_CACHE_MAX) SENTENCE_CACHE.delete(SENTENCE_CACHE.keys().next().value);
                SENTENCE_CACHE.set(ckey, { text: zh, source: 'llm', errors: [] });
                scheduleCacheMirror();
              }
            }
          } catch (e) {
            errors.push('batch-llm: ' + e.message);
          }
        };
        for (let i = 0; i < slices.length; i += CONCURRENCY) {
          await Promise.all(slices.slice(i, i + CONCURRENCY).map(runSlice));
        }
      }
    }

    // Free MT batching: join up to 6 short/medium segments into 1 HTTP request to cut 429s by ~70%
    const remBeforeBatch = missingIdx.filter((idx) => !translations[idx]);
    if (remBeforeBatch.length >= 2 && source !== 'localLLM') {
      const SEG_MARK = '⟦RVSEG⟧';
      const SEG_SPLIT_RE = /\s*⟦\s*RVSEG\s*⟧\s*/;
      const groups = [];
      let curGrp = [];
      let curLen = 0;
      for (const idx of remBeforeBatch) {
        const seg = list[idx];
        if (!seg || seg.includes(SEG_MARK) || seg.length > 650) continue;
        if (curGrp.length >= 6 || curLen + seg.length + 12 > 1450) {
          if (curGrp.length >= 2) groups.push(curGrp);
          curGrp = [idx];
          curLen = seg.length;
        } else {
          curGrp.push(idx);
          curLen += seg.length + 12;
        }
      }
      if (curGrp.length >= 2) groups.push(curGrp);
      await Promise.all(groups.map(async (grp) => {
        try {
          const joined = grp.map((idx) => list[idx]).join('\n' + SEG_MARK + '\n');
          const mtOut = await raceOnlineMt(joined, settings);
          if (mtOut && mtOut.text) {
            const parts = String(mtOut.text).split(SEG_SPLIT_RE).map((s) => s.trim());
            if (parts.length === grp.length && parts.every(Boolean)) {
              for (let k = 0; k < grp.length; k++) {
                const idx = grp[k];
                translations[idx] = parts[k];
                const ctxKey = llmEnabled ? (domain + '|' + context.slice(0, 120)) : '';
                const ckey = source + '|' + (llmEnabled ? '1' : '0') + '|' + ctxKey + '|' + list[idx];
                if (SENTENCE_CACHE.size >= SENTENCE_CACHE_MAX) SENTENCE_CACHE.delete(SENTENCE_CACHE.keys().next().value);
                SENTENCE_CACHE.set(ckey, { text: parts[k], source: mtOut.source || 'google', errors: [] });
              }
              scheduleCacheMirror();
            }
          }
        } catch (_) {}
      }));
    }

    // Per-index MT/fallback retry for any remaining un-translated items
    const remIdx = missingIdx.filter((idx) => !translations[idx]);
    if (remIdx.length) {
      await Promise.all(remIdx.map(async (idx) => {
        const res = await translateSentence(list[idx], settings, context, domain, glossary, { tabId });
        if (res && res.text) translations[idx] = res.text;
        else if (res && Array.isArray(res.errors) && res.errors.length) errors.push(`#${idx}: ${res.errors[0]}`);
      }));
    }

    // Heuristic translation quality verification: retry suspect indices once via single-sentence MT/LLM
    const suspectIdx = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && translations[i] && isLowConfidenceTranslation(list[i], translations[i])) {
        suspectIdx.push(i);
      }
    }
    const lowConfidenceIdx = [];
    if (suspectIdx.length) {
      await Promise.all(suspectIdx.slice(0, 6).map(async (idx) => {
        try {
          const retry = await translateSentenceUncached(list[idx], settings, context, domain, glossary);
          if (retry && retry.text && !isLowConfidenceTranslation(list[idx], retry.text)) {
            translations[idx] = retry.text;
            const ctxKey = llmEnabled ? (domain + '|' + context.slice(0, 120)) : '';
            const ckey = source + '|' + (llmEnabled ? '1' : '0') + '|' + ctxKey + '|' + list[idx];
            if (SENTENCE_CACHE.size >= SENTENCE_CACHE_MAX) SENTENCE_CACHE.delete(SENTENCE_CACHE.keys().next().value);
            SENTENCE_CACHE.set(ckey, retry);
            scheduleCacheMirror();
          } else {
            lowConfidenceIdx.push(idx);
          }
        } catch (_) {
          lowConfidenceIdx.push(idx);
        }
      }));
    }

    if (tabId != null) {
      for (let i = 0; i < list.length; i++) {
        if (list[i] && translations[i]) {
          recordTabGlossaryFromPair(tabId, list[i], translations[i], glossary);
        }
      }
    }

    return {
      ok: true,
      translations,
      errors,
      ...(lowConfidenceIdx.length ? { lowConfidenceIdx } : {}),
    };
  }

  async function translateWord(word, settings, sentence, domain) {
    try { await CACHE_RESTORING; } catch (_) {}
    settings = settings || {};
    sentence = sentence || '';
    const w = cleanWord(word);
    const source = settings.translateSource || 'auto';
    const llmEnabled = canLLM(settings);
    const useSentenceInKey = llmEnabled || source === 'localLLM';
    const ckey = w.toLowerCase() + '|' + source + '|' + (useSentenceInKey ? (String(domain || '') + '|' + String(sentence || '').slice(0, 80)) : '');
    const hit = cacheGet(ckey);
    if (hit) return hit;

    const results = {
      word: w, phonetic: '', pos: '', meaning: '', defEn: '', sentenceZh: '', source: '', errors: [],
    };
    if (source === 'localOnly') return results;

    const selWords = w.split(/\s+/).filter(Boolean).length;
    if (selWords > 6 || w.length > 60) {
      const out = await translateSentence(w, settings, sentence, domain);
      const mapped = {
        word: w,
        phonetic: '',
        pos: '',
        meaning: out.text || '',
        defEn: '',
        sentenceZh: '',
        source: out.source || '',
        errors: out.errors || [],
      };
      if (mapped.meaning) cacheSet(ckey, mapped);
      return mapped;
    }

    if (source === 'localLLM') {
      if (llmEnabled) {
        try {
          const llm = await llmExplain(w, sentence || w, settings, domain);
          if (llm && llm.meaning && !meaningEqualsWord(llm.meaning, w)) {
            results.meaning = llm.meaning;
            if (llm.defEn) results.defEn = llm.defEn;
            if (llm.pos) results.pos = llm.pos;
            results.source = 'llm';
          }
        } catch (e) {
          results.errors.push('llm: ' + e.message);
        }
      }
      if (results.meaning) cacheSet(ckey, results);
      return results;
    }

    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      const netJobs = [];
      if (source !== 'mymemory') {
        netJobs.push({
          src: 'google',
          promise: capped((signal) => googleTranslate(w, signal), 1500).then(
            (g) => {
              const meaning = meaningEqualsWord(g.meaning, w) ? '' : g.meaning;
              if (!g.translation || meaningEqualsWord(g.translation, w)) throw new Error('google 结果无效');
              return { text: g.translation, phonetic: g.phonetic || '', pos: g.pos || '', meaning: meaning || '' };
            },
            (err) => { throw err; }
          ),
        });
      }
      if (source === 'auto') {
        netJobs.push({
          src: 'clients5',
          promise: capped((signal) => clients5Translate(w, signal), 3000).then(
            (text) => {
              if (meaningEqualsWord(text, w)) throw new Error('clients5 结果无效');
              return { text, phonetic: '', pos: '', meaning: '' };
            },
            (err) => { throw err; }
          ),
        });
        let edgeTimer = null;
        netJobs.push({
          src: 'edge',
          cancel: () => { if (edgeTimer) { clearTimeout(edgeTimer); edgeTimer = null; } },
          promise: new Promise((resolve, reject) => {
            edgeTimer = setTimeout(() => {
              edgeTimer = null;
              capped((signal) => edgeFreeTranslate(w, signal), 3500)
                .then((text) => {
                  if (!text || meaningEqualsWord(text, w)) throw new Error('edge 结果无效');
                  resolve({ text, phonetic: '', pos: '', meaning: '' });
                })
                .catch(reject);
            }, 450);
          }),
        });
        let mmTimer = null;
        netJobs.push({
          src: 'mymemory',
          cancel: () => { if (mmTimer) { clearTimeout(mmTimer); mmTimer = null; } },
          promise: new Promise((resolve, reject) => {
            mmTimer = setTimeout(() => {
              mmTimer = null;
              capped((signal) => myMemoryTranslate(w, signal), 4000)
                .then((m) => {
                  if (!m || meaningEqualsWord(m, w)) throw new Error('mymemory 结果无效');
                  resolve(m);
                })
                .catch(reject);
            }, 1000);
          }),
        });
      }
      const won = netJobs.length ? await raceSuccess(netJobs) : null;
      if (won && won.src) {
        if (!results.meaning) results.meaning = won.meaning || won.text;
        if (won.src === 'google') {
          results.phonetic = won.phonetic || '';
          results.pos = won.pos || '';
        }
        results.source = results.source ? results.source + '+' + won.src : won.src;
      } else if (won && Array.isArray(won.errors)) {
        for (const e of won.errors) results.errors.push(e);
      }

      if (!results.meaning && source !== 'google' && source !== 'auto') {
        try {
          const m = await capped((signal) => myMemoryTranslate(w, signal), 5000);
          if (m && !meaningEqualsWord(m, w)) {
            results.meaning = results.meaning || m;
            results.source = results.source ? results.source + '+mymemory' : 'mymemory';
          }
        } catch (e) {
          results.errors.push('mymemory: ' + (e.message || e));
        }
      }
    }

    if (llmEnabled && !results.meaning) {
      try {
        const llm = await llmExplain(w, sentence || w, settings, domain);
        if (llm && llm.meaning && !meaningEqualsWord(llm.meaning, w)) {
          results.meaning = llm.meaning;
          if (llm.defEn) results.defEn = llm.defEn;
          if (llm.pos) results.pos = llm.pos;
          results.source = 'llm';
        }
      } catch (e) {
        results.errors.push('llm: ' + e.message);
      }
    }

    if (results.meaning) cacheSet(ckey, results);
    return results;
  }

  async function computeLexicalBrief(text) {
    await Promise.all([
      dict.loadLocalDictCore().catch(() => null),
      dict.loadFinanceDict().catch(() => null),
      dict.loadPhraseDict().catch(() => null),
    ]);
    const vocab = await getVocab().catch(() => []);
    const savedSet = new Set(vocab.map((x) => normalizeWord(x && x.word)).filter(Boolean));
    const tokens = String(text || '').match(/[A-Za-z][A-Za-z'-]{2,}/g) || [];
    const counts = new Map();
    const lemmaMap = dict.getLocalLemmaMap();
    for (const raw of tokens) {
      const w = normalizeWord(raw);
      if (!w || w.length < 3 || BRIEF_STOPWORDS.has(w)) continue;
      const base = (lemmaMap && lemmaMap.get(w)) || w;
      if (BRIEF_STOPWORDS.has(base)) continue;
      counts.set(base, (counts.get(base) || 0) + 1);
    }

    let basic = 0, intermediate = 0, advanced = 0, savedCount = 0;
    const candidates = [];
    const finHits = [];
    const phraseHits = [];
    const lowerText = String(text || '').toLowerCase();

    const financeDict = dict.getFinanceDict();
    if (financeDict && financeDict.size) {
      financeDict.forEach((val, k) => {
        if (finHits.length >= 8) return;
        if (k && k.length >= 4 && lowerText.includes(k)) {
          if (new RegExp('\\b' + escapeRegExp(k) + '\\b', 'i').test(lowerText)) {
            finHits.push({ word: k, zh: val.zh || '', note: val.note || '' });
          }
        }
      });
    }

    const phraseDict = dict.getPhraseDict();
    if (phraseDict && phraseDict.size) {
      // Check 2-gram and 3-gram sliding windows against LOCAL_PHRASES in O(N)
      const normWords = tokens.map((t) => normalizeWord(t)).filter(Boolean);
      const seenPhr = new Set();
      for (let i = 0; i < normWords.length && phraseHits.length < 8; i++) {
        for (let span = 3; span >= 2; span--) {
          if (i + span > normWords.length) continue;
          const phr = normWords.slice(i, i + span).join(' ');
          if (seenPhr.has(phr)) continue;
          const hit = phraseDict.get(phr);
          if (hit && Array.isArray(hit.s) && hit.s.length) {
            seenPhr.add(phr);
            phraseHits.push({ word: phr, meaning: hit.s[0] });
            break;
          }
        }
      }
    }

    const localBig = dict.getLocalBigDict();
    counts.forEach((cnt, word) => {
      const entry = localBig ? (localBig.get(word) || null) : null;
      const freqRank = entry && typeof entry.f === 'number' && entry.f > 0 ? entry.f : 999999;
      const isSaved = savedSet.has(word);
      if (isSaved) savedCount += 1;
      if (freqRank <= 2000) basic += 1;
      else if (freqRank <= 6000) intermediate += 1;
      else advanced += 1;

      if (freqRank > 2500 || isSaved) {
        const meaning = entry && Array.isArray(entry.s) && entry.s.length ? entry.s[0] : '';
        candidates.push({
          word,
          freqRank,
          count: cnt,
          saved: isSaved,
          meaning: String(meaning || '').slice(0, 80),
          score: (isSaved ? 50000 : 0) + Math.min(freqRank, 30000) + cnt * 500,
        });
      }
    });

    candidates.sort((a, b) => b.score - a.score);
    const keyTerms = candidates.slice(0, 12).map((c) => ({
      word: c.word,
      meaning: c.meaning,
      saved: c.saved,
      count: c.count,
    }));
    const uniqueWords = counts.size;
    const advRatio = uniqueWords > 0 ? advanced / uniqueWords : 0;
    const level = advRatio >= 0.35 ? 'C1+' : (advRatio >= 0.2 ? 'B2' : (advRatio >= 0.1 ? 'B1' : 'A2'));

    return {
      level,
      totalWords: tokens.length,
      uniqueWords,
      savedCount,
      stats: { totalTokens: tokens.length, uniqueWords, basic, intermediate, advanced, savedInText: savedCount },
      keyTerms,
      finHits,
      financeTerms: finHits,
      phraseHits,
      summary: '',
    };
  }

  function buildPreReadSummaryMessages(text, title) {
    return [
      { role: 'system', content: '用 2-3 句简明中文总结这段英文内容的核心主题、阅读重点与背景，不要逐句翻译。' },
      { role: 'user', content: (title ? '标题：' + title + '\n\n' : '') + String(text || '').slice(0, 4000) },
    ];
  }

  async function buildPreReadBrief(text, title, settings, offlineOnly) {
    try { await CACHE_RESTORING; } catch (_) {}
    const ck = 'brief|' + (offlineOnly ? 'off|' : (canLLM(settings) ? 'llm|' : 'no|')) + String(title || '').slice(0, 60) + '|' + String(text || '').slice(0, 200);
    const cached = ctxGet(ck);
    if (cached) return cached;

    const baseResult = await computeLexicalBrief(text);
    let summary = '';
    if (!offlineOnly && canLLM(settings)) {
      try {
        const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
        if (base && isValidLlmBaseUrl(base)) {
          const headers = { 'Content-Type': 'application/json' };
          if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
          const data = await capped(async function (signal) {
            const res = await fetch(base + '/chat/completions', {
              method: 'POST',
              headers,
              ...(signal ? { signal } : {}),
              body: JSON.stringify({
                model: settings.llmModel || 'qwen3.5:9b',
                temperature: 0.2,
                messages: buildPreReadSummaryMessages(text, title),
              }),
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          }, 15000);
          summary = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim().slice(0, 500);
        }
      } catch (_) {}
    }

    const result = { ...baseResult, summary };
    ctxSet(ck, result);
    return result;
  }

  async function streamPreReadBrief(text, title, settings, offlineOnly, callbacks = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    const ck = 'brief|' + (offlineOnly ? 'off|' : (canLLM(settings) ? 'llm|' : 'no|')) + String(title || '').slice(0, 60) + '|' + String(text || '').slice(0, 200);
    const cached = ctxGet(ck);
    if (cached) {
      if (typeof callbacks.onPartial === 'function') callbacks.onPartial({ ...cached, cached: true });
      if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, brief: cached, cached: true });
      return cached;
    }

    const baseResult = await computeLexicalBrief(text);
    if (callbacks.signal && callbacks.signal.aborted) throw new Error('cancelled');
    if (typeof callbacks.onPartial === 'function') callbacks.onPartial(baseResult);

    let summary = '';
    if (!offlineOnly && canLLM(settings)) {
      try {
        const full = await llmStream(buildPreReadSummaryMessages(text, title), settings, {
          temperature: 0.2,
          signal: callbacks.signal,
          onDelta: (delta) => {
            if (typeof callbacks.onDelta === 'function') callbacks.onDelta(delta);
          },
        });
        summary = String(full || '').trim().slice(0, 500);
      } catch (e) {
        if (callbacks.signal && callbacks.signal.aborted) throw e;
      }
    }

    const result = { ...baseResult, summary };
    ctxSet(ck, result);
    if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, brief: result, cached: false });
    return result;
  }

  async function streamSyntaxBreakdown(text, settings, domain, callbacks = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    const cleanText = String(text || '').trim().slice(0, 1200);
    const dom = String(domain || 'news').slice(0, 24);
    const ck = 'syntax|' + dom + '|' + cleanText.slice(0, 200);
    const hit = ctxGet(ck);
    if (hit) {
      if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, breakdown: hit, cached: true });
      return hit;
    }
    const raw = await llmStream(buildSyntaxMessages(cleanText, dom), settings, {
      temperature: 0.2,
      signal: callbacks.signal,
      onDelta: (delta) => {
        if (typeof callbacks.onDelta === 'function') callbacks.onDelta(delta);
      },
    });
    const breakdown = parseSyntaxBreakdownRaw(raw);
    ctxSet(ck, breakdown);
    if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, breakdown, cached: false });
    return breakdown;
  }

  async function streamSpokenNotes(text, platform, context, settings, callbacks = {}) {
    try { await CACHE_RESTORING; } catch (_) {}
    const cleanText = String(text || '').trim().slice(0, 800);
    const plat = String(platform || 'video').slice(0, 24);
    const ctx = String(context || '').trim().slice(0, 500);
    const ck = 'spoken|' + plat + '|' + cleanText.slice(0, 180) + '|' + ctx.slice(0, 60);
    const hit = ctxGet(ck);
    if (hit) {
      if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, notes: hit, cached: true });
      return hit;
    }
    const raw = await llmStream(buildSpokenNotesMessages(cleanText, plat, ctx), settings, {
      temperature: 0.2,
      signal: callbacks.signal,
      onDelta: (delta) => {
        if (typeof callbacks.onDelta === 'function') callbacks.onDelta(delta);
      },
    });
    const notes = parseSpokenNotesRaw(raw);
    ctxSet(ck, notes);
    if (typeof callbacks.onDone === 'function') callbacks.onDone({ ok: true, notes, cached: false });
    return notes;
  }

  async function generateQuiz(cards, settings) {
    if (!canLLM(settings)) {
      return { ok: false, error: '未启用本机/云端 LLM 模型（设置页可配置）' };
    }
    const base = String(settings.llmBaseUrl || '').trim().replace(/\/$/, '');
    if (!base || !isValidLlmBaseUrl(base)) return { ok: false, error: '无效 LLM Base URL' };
    const safeCards = (Array.isArray(cards) ? cards : [])
      .filter((c) => c && c.word)
      .slice(0, 10)
      .map((c) => ({
        cardId: String(c.id || c.cardId || c.word).slice(0, 64),
        word: String(c.word || '').trim().slice(0, 80),
        meaning: String(c.meaning || '').trim().slice(0, 120),
        pos: String(c.pos || '').trim().slice(0, 24),
        sentence: String(c.sentence || '').trim().slice(0, 240),
      }));
    if (!safeCards.length) return { ok: false, error: '没有可用于出题的词汇' };

    const headers = { 'Content-Type': 'application/json' };
    if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;

    const listText = safeCards.map((c, idx) => (
      `${idx + 1}. id=${c.cardId} | word=${c.word} | meaning=${c.meaning}${c.sentence ? ' | context=' + c.sentence : ''}`
    )).join('\n');

    const data = await capped(async function (signal) {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          model: settings.llmModel || 'qwen3.5:9b',
          temperature: 0.3,
          messages: [
            {
              role: 'system',
              content: '你是英语词汇测验出题助教。根据给定的生词列表生成巩固练习（优先语境完形填空 cloze 或 4 选 1 词义/搭配选择 choice），只输出合法 JSON：'
                + '{"items":[{"cardId":"原id","word":"英文词","type":"cloze|choice","prompt":"英文题干(填空用____)","options":["A","B","C","D"],"answer":"正确答案字符串","hint":"简短中文提示"}]}',
            },
            { role: 'user', content: listText },
          ],
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, 25000);

    const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    const parsed = extractJsonObject(raw);
    const rawItems = parsed && Array.isArray(parsed.items) ? parsed.items : [];
    const items = rawItems
      .filter((it) => it && (it.prompt || it.word) && it.answer)
      .slice(0, safeCards.length)
      .map((it, idx) => {
        const fb = safeCards[idx] || safeCards[0];
        return {
          cardId: String(it.cardId || fb.cardId || '').slice(0, 64),
          word: String(it.word || fb.word || '').trim().slice(0, 80),
          type: it.type === 'cloze' ? 'cloze' : 'choice',
          prompt: String(it.prompt || '').trim().slice(0, 320),
          options: Array.isArray(it.options)
            ? it.options.map((o) => String(o || '').trim().slice(0, 120)).filter(Boolean).slice(0, 4)
            : [],
          answer: String(it.answer || '').trim().slice(0, 120),
          hint: String(it.hint || '').trim().slice(0, 120),
        };
      });
    if (!items.length) return { ok: false, error: '模型未返回有效测验题目' };
    return { ok: true, items };
  }

  function getCacheSizes() {
    return {
      lookup: LOOKUP_CACHE.size,
      sentence: SENTENCE_CACHE.size,
      ctx: CTX_CACHE.size,
      tabGlossaryTabs: TAB_GLOSSARY.size,
    };
  }

  return {
    canLLM,
    llmStream,
    llmExplain,
    llmEnrichWord,
    llmContextSense,
    llmTranslateSentence,
    llmSyntaxBreakdown,
    llmSpokenNotes,
    translateWord,
    translateSentence,
    streamTranslateSentence,
    translateBatch,
    buildPreReadBrief,
    streamPreReadBrief,
    streamSyntaxBreakdown,
    streamSpokenNotes,
    generateQuiz,
    getTabGlossary,
    ctxGet,
    ctxSet,
    getCacheSizes,
    waitCacheRestore: () => CACHE_RESTORING,
  };
}
