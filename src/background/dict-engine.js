// Offline dictionary layers, personalDict (pd:*), dict-fix-log, lookupFlow, and error queue
import {
  getSettings,
  getVocab,
  saveVocab,
  normalizeWord,
  safeHttpUrl,
  safeAssign,
  findWord,
  findWordOrLemma,
  withLock,
  withVocabLock,
  putCard as storagePutCard,
} from '../lib/storage.js';
import { hasIndexedDB } from '../lib/idb.js';

function stripPossessiveWord(w) {
  const s = String(w || '').replace(/[\u2018\u2019]/g, "'").trim();
  if (s.length > 3 && /'s$/i.test(s)) return s.slice(0, -2);
  if (s.length > 3 && /s'$/i.test(s)) return s.slice(0, -1);
  return s;
}

function usUkSpellingVariants(lower) {
  const out = [];
  const add = (x) => { if (x && x !== lower && out.indexOf(x) === -1) out.push(x); };
  if (!lower || lower.length < 4) return out;
  if (/ise$/.test(lower)) add(lower.slice(0, -3) + 'ize');
  else if (/ize$/.test(lower)) add(lower.slice(0, -3) + 'ise');
  if (/ised$/.test(lower)) add(lower.slice(0, -4) + 'ized');
  else if (/ized$/.test(lower)) add(lower.slice(0, -4) + 'ised');
  if (/ising$/.test(lower)) add(lower.slice(0, -5) + 'izing');
  else if (/izing$/.test(lower)) add(lower.slice(0, -5) + 'ising');
  if (/isation$/.test(lower)) add(lower.slice(0, -7) + 'ization');
  else if (/ization$/.test(lower)) add(lower.slice(0, -7) + 'isation');
  if (/yse$/.test(lower)) add(lower.slice(0, -3) + 'yze');
  else if (/yze$/.test(lower)) add(lower.slice(0, -3) + 'yse');
  if (/our$/.test(lower) && !/(?:hour|four|pour|sour|tour|your)$/.test(lower)) add(lower.slice(0, -3) + 'or');
  else if (/or$/.test(lower) && /(?:col|fav|hon|lab|neighb|rum|vap|vig|arm|behavi|hum|od|parl|splend|tum)or$/.test(lower)) add(lower.slice(0, -2) + 'our');
  if (/lled$/.test(lower)) add(lower.slice(0, -4) + 'led');
  if (/lling$/.test(lower)) add(lower.slice(0, -5) + 'ling');
  if (/ogue$/.test(lower) && lower.length > 5) add(lower.slice(0, -2));
  return out;
}

function quickStemCandidates(w) {
  const out = [];
  const add = (x) => { if (x && x.length > 2 && out.indexOf(x) === -1) out.push(x); };
  const lower = stripPossessiveWord(String(w || '').toLowerCase());
  if (!lower) return out;
  add(lower);
  if (lower.endsWith('ies') && lower.length > 4) add(lower.slice(0, -3) + 'y');
  if (lower.endsWith('es') && lower.length > 3) add(lower.slice(0, -2));
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 3) add(lower.slice(0, -1));
  if (lower.endsWith('ied') && lower.length > 4) add(lower.slice(0, -3) + 'y');
  if (lower.endsWith('ed') && lower.length > 3) {
    const st = lower.slice(0, -2);
    add(st);
    add(lower.slice(0, -1));
    if (st.length > 3 && st[st.length - 1] === st[st.length - 2]) add(st.slice(0, -1));
  }
  if (lower.endsWith('ing') && lower.length > 4) {
    const st = lower.slice(0, -3);
    if (st.length > 3 && st[st.length - 1] === st[st.length - 2]) add(st.slice(0, -1));
    add(st);
    add(st + 'e');
  }
  return out;
}

function raceWithGrace(promise, ms) {
  let t = null;
  return Promise.race([
    promise,
    new Promise((resolve) => { t = setTimeout(resolve, ms); }),
  ]).finally(() => { if (t) clearTimeout(t); });
}

export function cleanWord(w) {
  return String(w || '').trim().replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

export function meaningEqualsWord(meaning, word) {
  const m = String(meaning || '').trim().toLowerCase();
  const w = String(word || '').trim().toLowerCase();
  return !!m && m === w;
}

export function editDistance(a, b) {
  a = String(a || '');
  b = String(b || '');
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function freqChip(entry) {
  if (!entry) return '';
  const parts = [];
  const f = entry.f;
  if (f) parts.push((f <= 3000 ? '高频' : f <= 10000 ? '中频' : '低频') + ' #' + f);
  if (entry.c) parts.push('★'.repeat(entry.c));
  if (entry.o) parts.push('牛津3000');
  return parts.join(' · ');
}

export function createDictEngine({ getTranslateWord, getCanLLM, getLlmEnrichWord }) {
  const PERSONAL_KEY = 'personalDict';
  const PERSONAL_MAX = 10000;
  let PD_MIGRATED = false;
  let PD_MIGRATING = null;
  let PD_EVICTING = false;

  let LOCAL_BIG_DICT = null;
  let LOCAL_LEMMA_MAP = null;
  let LOCAL_CORE_LOADING = null;
  let LOCAL_EXTRAS_LOADING = null;
  let EXAMPLES = null;
  let EXAMPLES_COMMON = null;
  let COLLOC_DICT = null;
  let ETYM_DICT = null;

  let INFLECT_DICT = null;
  let INFLECT_DICT_LOADING = null;
  let LOCAL_PHRASES = null;
  let LOCAL_PHRASES_LOADING = null;
  let EXT_DICT = null;
  let EXT_LEMMA = null;
  let EXT_DICT_LOADING = null;
  let ENTITY_DICT = null;
  let ENTITY_DICT_LOADING = null;
  let FINANCE_DICT = null;
  let FINANCE_DICT_LOADING = null;

  const ENRICHED_KEY = 'enrichedDict';
  let ENRICHED = null;
  let ENRICHED_LOADING = null;

  let SYNONYM_DICT = null;
  let SYNONYM_DICT_LOADING = null;

  let LOOKUP_WARMED = false;

  const DICT_FIX_LOG_URL = 'data/dict-fix-log.tsv';
  const DICT_FIX_PARSE_MAX = 10000;
  let dictFixLoaded = false;
  let dictFixLoadPromise = null;
  const dictFixExact = new Map();
  const dictFixExactLower = new Map();
  const dictFixWild = new Map();
  const dictFixWildLower = new Map();

  async function migratePersonalDict() {
    if (PD_MIGRATED) return;
    if (PD_MIGRATING) return PD_MIGRATING;
    PD_MIGRATING = (async function () {
      try {
        const d = await chrome.storage.local.get(PERSONAL_KEY);
        const old = d[PERSONAL_KEY];
        if (old && typeof old === 'object') {
          const batch = {};
          let count = 0;
          for (const k in old) {
            if (Object.prototype.hasOwnProperty.call(old, k) && old[k]) {
              batch['pd:' + k] = old[k];
              count++;
            }
          }
          if (count) {
            await chrome.storage.local.set(batch);
            await chrome.storage.local.set({ pdCount: count });
          }
          await chrome.storage.local.remove(PERSONAL_KEY);
        }
      } catch (_) {}
      PD_MIGRATED = true;
      PD_MIGRATING = null;
    })();
    return PD_MIGRATING;
  }

  async function getPersonalEntry(word) {
    const w = normalizeWord(word);
    if (!w) return null;
    if (!PD_MIGRATED) await migratePersonalDict();
    try {
      const d = await chrome.storage.local.get('pd:' + w);
      return d['pd:' + w] || null;
    } catch (_) {
      return null;
    }
  }

  async function maybeEvictPersonal(existed) {
    if (existed || PD_EVICTING) return;
    try {
      const d = await chrome.storage.local.get('pdCount');
      const c = (d.pdCount || 0) + 1;
      await chrome.storage.local.set({ pdCount: c });
      if (c <= PERSONAL_MAX) return;
      PD_EVICTING = true;
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all)
        .filter((k) => k.indexOf('pd:') === 0)
        .sort((a, b) => (all[a].ts || 0) - (all[b].ts || 0));
      const evict = keys.slice(0, Math.ceil(PERSONAL_MAX / 10));
      if (evict.length) await chrome.storage.local.remove(evict);
      await chrome.storage.local.set({ pdCount: keys.length - evict.length });
      PD_EVICTING = false;
    } catch (_) {
      PD_EVICTING = false;
    }
  }

  async function rememberWord(word, result) {
    return withLock('pd', async function () {
      try {
        const w = normalizeWord(word);
        if (!w || !result || !result.meaning) return;
        if (!PD_MIGRATED) await migratePersonalDict();
        const key = 'pd:' + w;
        let existed = false;
        try {
          const prev = await chrome.storage.local.get(key);
          existed = !!(prev && prev[key]);
        } catch (_) {}
        await chrome.storage.local.set({
          [key]: {
            meaning: String(result.meaning).slice(0, 500),
            phonetic: String(result.phonetic || '').slice(0, 80),
            pos: String(result.pos || '').slice(0, 40),
            defEn: String(result.defEn || '').slice(0, 500),
            ts: Date.now(),
          },
        });
        await maybeEvictPersonal(existed);
      } catch (_) {}
    });
  }

  // Tier 1: core common dictionary + lemma map (fast cold-start path)
  function loadLocalDictCore() {
    if (LOCAL_BIG_DICT) return Promise.resolve(LOCAL_BIG_DICT);
    if (LOCAL_CORE_LOADING) return LOCAL_CORE_LOADING;
    LOCAL_CORE_LOADING = (async function () {
      const mainMap = new Map();
      const mainJob = (async function () {
        try {
          const res = await fetch(chrome.runtime.getURL('src/data/ecdict-common.json'));
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          for (const e of (data.e || [])) {
            if (e && e.w && !mainMap.has(e.w)) mainMap.set(e.w, e);
          }
          // GitHub 仓库版把常用词典拆成多个文件发布（单文件超限）；本地完整版只有一个文件。
          for (let part = 2; part <= 4; part++) {
            try {
              const resB = await fetch(chrome.runtime.getURL('src/data/ecdict-common-' + part + '.json'));
              if (!resB.ok) break;
              const dataB = await resB.json();
              for (const e of (dataB.e || [])) {
                if (e && e.w && !mainMap.has(e.w)) mainMap.set(e.w, e);
              }
            } catch (_) { break; }
          }
        } catch (_) {}
      })();
      const lemmaJob = (async function () {
        try {
          const res2 = await fetch(chrome.runtime.getURL('src/data/lemma-map.json'));
          if (!res2.ok) throw new Error('HTTP ' + res2.status);
          const obj = await res2.json();
          const lemmas = new Map();
          for (const k in obj) {
            if (Object.prototype.hasOwnProperty.call(obj, k)) lemmas.set(k, obj[k]);
          }
          return lemmas;
        } catch (_) {
          return new Map();
        }
      })();
      const [, lemma] = await Promise.all([mainJob, lemmaJob]);
      LOCAL_LEMMA_MAP = lemma;
      LOCAL_BIG_DICT = mainMap;
      return LOCAL_BIG_DICT;
    })();
    return LOCAL_CORE_LOADING;
  }

  // Tier 2: examples, collocations, etymology (deferred or awaited on dict hit)
  function loadLocalDictExtras() {
    if (EXAMPLES && EXAMPLES_COMMON && COLLOC_DICT && ETYM_DICT) return Promise.resolve();
    if (LOCAL_EXTRAS_LOADING) return LOCAL_EXTRAS_LOADING;
    LOCAL_EXTRAS_LOADING = (async function () {
      const personalExJob = (async function () {
        try {
          const res3 = await fetch(chrome.runtime.getURL('src/data/examples-personal.json'));
          if (!res3.ok) throw new Error('HTTP ' + res3.status);
          const data3 = await res3.json();
          const ex = new Map();
          const src3 = data3.e || {};
          for (const k in src3) {
            if (Object.prototype.hasOwnProperty.call(src3, k)) ex.set(k, src3[k]);
          }
          return ex;
        } catch (_) {
          return new Map();
        }
      })();
      const commonExJob = (async function () {
        try {
          const res4 = await fetch(chrome.runtime.getURL('src/data/examples-common.json'));
          if (!res4.ok) throw new Error('HTTP ' + res4.status);
          const data4 = await res4.json();
          const exc = new Map();
          const src4 = data4.e || {};
          for (const k in src4) {
            if (Object.prototype.hasOwnProperty.call(src4, k)) exc.set(k, src4[k]);
          }
          return exc;
        } catch (_) {
          return new Map();
        }
      })();
      const collocJob = (async function () {
        try {
          const res5 = await fetch(chrome.runtime.getURL('src/data/collocations.json'));
          if (!res5.ok) throw new Error('HTTP ' + res5.status);
          const data5 = await res5.json();
          const col = new Map();
          const src5 = data5.e || {};
          for (const k in src5) {
            if (Object.prototype.hasOwnProperty.call(src5, k) && src5[k]) col.set(k, src5[k].c);
          }
          return col;
        } catch (_) {
          return new Map();
        }
      })();
      const etymJob = (async function () {
        try {
          const res6 = await fetch(chrome.runtime.getURL('src/data/etymology.json'));
          if (!res6.ok) throw new Error('HTTP ' + res6.status);
          const data6 = await res6.json();
          const ety = new Map();
          const src6 = data6.e || {};
          for (const k in src6) {
            if (Object.prototype.hasOwnProperty.call(src6, k) && src6[k]) ety.set(k, src6[k].ety);
          }
          return ety;
        } catch (_) {
          return new Map();
        }
      })();
      const [personalEx, commonEx, colloc, etym] = await Promise.all([
        personalExJob, commonExJob, collocJob, etymJob,
      ]);
      EXAMPLES = personalEx;
      EXAMPLES_COMMON = commonEx;
      COLLOC_DICT = colloc;
      ETYM_DICT = etym;
    })();
    return LOCAL_EXTRAS_LOADING;
  }

  async function loadLocalDict() {
    await loadLocalDictCore();
    await loadLocalDictExtras();
    return LOCAL_BIG_DICT;
  }

  async function lookupLocalBig(word) {
    try {
      const map = await loadLocalDictCore();
      if (!map.size) return null;
      const rawNorm = normalizeWord(word);
      const w = normalizeWord(stripPossessiveWord(rawNorm));
      if (!w || /\s/.test(w)) return null;
      let entry = map.get(w) || null;
      let lemma = (rawNorm && w !== rawNorm) ? w : '';
      if (!entry) {
        const mapped = LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(w);
        if (mapped && map.get(mapped)) {
          lemma = mapped;
          entry = map.get(mapped);
        }
      }
      if (!entry) {
        const variants = usUkSpellingVariants(w);
        for (let i = 0; i < variants.length; i++) {
          const v = variants[i];
          const hitV = map.get(v) || (LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(v) && map.get(LOCAL_LEMMA_MAP.get(v)));
          if (hitV) {
            lemma = hitV.w || v;
            entry = hitV;
            break;
          }
        }
      }
      if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
      const meaning = entry.s.join('；');
      if (!meaning || meaningEqualsWord(meaning, w)) return null;
      const hint = lemma && lemma !== rawNorm ? '原形 ' + lemma : '';
      const phParts = [];
      if (entry.p) phParts.push('英 ' + entry.p);
      if (entry.du) phParts.push('美 ' + entry.du);
      if (hint) phParts.push(hint);
      const result = {
        word: lemma || w,
        lemma: lemma || w,
        phonetic: phParts.join(' · '),
        pos: entry.k || '',
        meaning,
        defEn: entry.d || '',
        source: 'ecdict',
        senses: entry.s,
      };
      const chip = freqChip(entry);
      if (chip) result.freq = chip;
      return result;
    } catch (_) {
      return null;
    }
  }

  function loadInflectDict() {
    if (INFLECT_DICT) return Promise.resolve(INFLECT_DICT);
    if (INFLECT_DICT_LOADING) return INFLECT_DICT_LOADING;
    INFLECT_DICT_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/inflection.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const map = new Map();
        for (const e of data.e || []) {
          if (e && e.w && Array.isArray(e.f) && e.f.length > 1) map.set(e.w, e.f);
        }
        INFLECT_DICT = map;
      } catch (_) {
        INFLECT_DICT = new Map();
      }
      return INFLECT_DICT;
    })();
    return INFLECT_DICT_LOADING;
  }

  function attachInflect(result) {
    if (!result || !INFLECT_DICT || !INFLECT_DICT.size) return result;
    const w = normalizeWord(result.word);
    if (!w || /\s/.test(w)) return result;
    const f = INFLECT_DICT.get(w);
    if (f && f.length > 1) result.inflect = f;
    return result;
  }

  function attachExample(result) {
    if (!result) return result;
    const w = normalizeWord(result.word);
    if (!w || /\s/.test(w)) return result;
    const ex = (EXAMPLES && EXAMPLES.size && EXAMPLES.get(w)) || (EXAMPLES_COMMON && EXAMPLES_COMMON.size && EXAMPLES_COMMON.get(w));
    const en = (ENRICHED && ENRICHED.size && ENRICHED.get(w)) || null;
    if (ex) result.example = ex;
    else if (en && en.example && en.example.s) result.example = en.example;
    if (COLLOC_DICT && COLLOC_DICT.size) {
      const c = COLLOC_DICT.get(w);
      if (c) result.colloc = c;
    }
    if (!result.colloc && en && Array.isArray(en.colloc) && en.colloc.length) result.colloc = en.colloc;
    if (ETYM_DICT && ETYM_DICT.size) {
      const ety = ETYM_DICT.get(w);
      if (ety) result.etym = ety;
    }
    if (!result.etym && en && en.etym) result.etym = en.etym;
    if (!result.defEn && en && en.defEn) result.defEn = en.defEn;
    return result;
  }

  function loadPhraseDict() {
    if (LOCAL_PHRASES) return Promise.resolve(LOCAL_PHRASES);
    if (LOCAL_PHRASES_LOADING) return LOCAL_PHRASES_LOADING;
    LOCAL_PHRASES_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/ecdict-phrases.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const map = new Map();
        for (const e of data.e || []) {
          if (e && e.w && !map.has(e.w)) map.set(e.w, e);
        }
        LOCAL_PHRASES = map;
      } catch (_) {
        LOCAL_PHRASES = new Map();
      }
      return LOCAL_PHRASES;
    })();
    return LOCAL_PHRASES_LOADING;
  }

  async function lookupPhraseDict(word) {
    try {
      const map = await loadPhraseDict();
      if (!map.size) return null;
      const w = normalizeWord(word).replace(/\s+/g, ' ');
      if (!w || !/\s/.test(w)) return null;
      let matchedKey = w;
      let entry = map.get(w);
      // Try lemmatized first word (e.g. "stepped down" -> "step down", "ramping up" -> "ramp up")
      if (!entry) {
        const parts = w.split(' ');
        if (parts.length >= 2) {
          const rest = parts.slice(1).join(' ');
          const firstCands = [];
          const mapped = LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(parts[0]);
          if (mapped && mapped !== parts[0]) firstCands.push(mapped);
          for (const st of quickStemCandidates(parts[0])) {
            if (st !== parts[0] && firstCands.indexOf(st) === -1) firstCands.push(st);
          }
          for (let i = 0; i < firstCands.length; i++) {
            const alt = firstCands[i] + ' ' + rest;
            const hitAlt = map.get(alt);
            if (hitAlt && Array.isArray(hitAlt.s) && hitAlt.s.length) {
              entry = hitAlt;
              matchedKey = alt;
              break;
            }
          }
        }
      }
      if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
      const meaning = entry.s.join('；');
      if (!meaning || meaningEqualsWord(meaning, matchedKey)) return null;
      return {
        word: matchedKey,
        phonetic: matchedKey !== w ? ('原形 ' + matchedKey) : '',
        pos: entry.k || '',
        meaning,
        senses: entry.s.length > 1 ? entry.s : undefined,
        defEn: '',
        source: 'ecdict',
      };
    } catch (_) {
      return null;
    }
  }

  function loadExtDict() {
    if (EXT_DICT) return Promise.resolve(EXT_DICT);
    if (EXT_DICT_LOADING) return EXT_DICT_LOADING;
    EXT_DICT_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/ecdict-full.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        // GitHub 仓库版把全量词典拆成两个文件发布（单文件超限）；本地完整版只有一个文件。
        // 若存在第二部分则合并，缺失时静默跳过（本地版行为不变）。
        try {
          const resB = await fetch(chrome.runtime.getURL('src/data/ecdict-full-2.json'));
          if (resB.ok) {
            const dataB = await resB.json();
            if (dataB && Array.isArray(dataB.e)) data.e = (data.e || []).concat(dataB.e);
          }
        } catch (_) { /* 单文件版无第二部分 */ }
        const map = new Map();
        for (const e of data.e || []) {
          if (!e) continue;
          const keys = Array.isArray(e.w) ? e.w : [e.w];
          for (const key of keys) {
            if (key && !map.has(key)) map.set(key, e);
          }
        }
        EXT_DICT = map;
        try {
          const res2 = await fetch(chrome.runtime.getURL('src/data/lemma-full.json'));
          if (!res2.ok) throw new Error('HTTP ' + res2.status);
          const obj2 = await res2.json();
          const src = obj2 && obj2.m && typeof obj2.m === 'object' ? obj2.m : obj2;
          const m = new Map();
          if (src && typeof src === 'object') {
            for (const k in src) {
              if (Object.prototype.hasOwnProperty.call(src, k)) m.set(k, src[k]);
            }
          }
          EXT_LEMMA = m;
        } catch (_) {
          EXT_LEMMA = new Map();
        }
      } catch (_) {
        EXT_DICT = new Map();
      }
      return EXT_DICT;
    })();
    return EXT_DICT_LOADING;
  }

  function lookupFullDict(word) {
    if (!EXT_DICT || !EXT_DICT.size) return null;
    const rawNorm = normalizeWord(word);
    const w = normalizeWord(stripPossessiveWord(rawNorm));
    if (!w || /\s/.test(w)) return null;
    let entry = EXT_DICT.get(w) || null;
    let lemma = (rawNorm && w !== rawNorm) ? w : '';
    if (!entry) {
      const mapped =
        (EXT_LEMMA && EXT_LEMMA.size && EXT_LEMMA.get(w)) ||
        (LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.size && LOCAL_LEMMA_MAP.get(w)) ||
        '';
      if (mapped) {
        lemma = mapped;
        entry = EXT_DICT.get(mapped) || null;
      }
    }
    if (!entry) {
      const variants = usUkSpellingVariants(w);
      for (let i = 0; i < variants.length; i++) {
        const hitV = EXT_DICT.get(variants[i]);
        if (hitV) {
          lemma = variants[i];
          entry = hitV;
          break;
        }
      }
    }
    if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
    const meaning = entry.s.join('；');
    if (!meaning || meaningEqualsWord(meaning, w)) return null;
    const hint = lemma && lemma !== rawNorm ? '原形 ' + lemma : '';
    return {
      word: lemma || w,
      lemma: lemma || w,
      phonetic: [entry.p || '', hint].filter(Boolean).join(' · '),
      pos: entry.k || '',
      meaning,
      senses: entry.s.length > 1 ? entry.s : undefined,
      defEn: '',
      source: 'ecdict-full',
    };
  }

  /** Split hyphenated compounds (e.g. "rate-cut", "ai-powered") offline when whole-word lookup misses. */
  async function lookupHyphenCompound(word) {
    const w = normalizeWord(stripPossessiveWord(word));
    if (!w || !w.includes('-') || /\s/.test(w)) return null;
    const parts = w.split('-').filter((p) => p && p.length >= 2);
    if (parts.length < 2 || parts.length > 3) return null;
    const hits = [];
    for (let i = 0; i < parts.length; i++) {
      const r = await lookupLocalBig(parts[i]) || lookupFullDict(parts[i]);
      if (!r || !r.meaning) return null;
      const firstSense = (Array.isArray(r.senses) && r.senses[0]) ? r.senses[0] : r.meaning;
      hits.push(`${parts[i]}（${String(firstSense).slice(0, 28)}）`);
    }
    return {
      word: w,
      phonetic: '',
      pos: '复合词',
      meaning: hits.join(' + '),
      defEn: '',
      source: 'ecdict',
    };
  }

  function loadEntityDict() {
    if (ENTITY_DICT) return Promise.resolve(ENTITY_DICT);
    if (ENTITY_DICT_LOADING) return ENTITY_DICT_LOADING;
    ENTITY_DICT_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/entity.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const map = new Map();
        for (const e of data.e || []) {
          if (!e) continue;
          const keys = Array.isArray(e.w) ? e.w : [e.w];
          for (const key of keys) {
            if (key && !map.has(key)) map.set(key, e);
          }
        }
        ENTITY_DICT = map;
      } catch (_) {
        ENTITY_DICT = new Map();
      }
      return ENTITY_DICT;
    })();
    return ENTITY_DICT_LOADING;
  }

  function lookupEntityDict(word) {
    if (!ENTITY_DICT || !ENTITY_DICT.size) return null;
    const w = normalizeWord(word).replace(/\s+/g, ' ');
    if (!w) return null;
    let hit = ENTITY_DICT.get(w);
    if (!hit && LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.size) {
      const lemma = LOCAL_LEMMA_MAP.get(w);
      if (lemma) hit = ENTITY_DICT.get(lemma);
    }
    if (!hit || !hit.zh) return null;
    return hit;
  }

  function attachEntity(result, word) {
    if (!ENTITY_DICT || !ENTITY_DICT.size) return result;
    const hit = lookupEntityDict(word);
    if (hit) result.entity = hit.note ? hit.zh + '（' + hit.note + '）' : hit.zh;
    return result;
  }

  function loadFinanceDict() {
    if (FINANCE_DICT) return Promise.resolve(FINANCE_DICT);
    if (FINANCE_DICT_LOADING) return FINANCE_DICT_LOADING;
    FINANCE_DICT_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/finance.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const map = new Map();
        for (const e of data.e || []) {
          if (!e) continue;
          const keys = Array.isArray(e.w) ? e.w : [e.w];
          for (const key of keys) {
            const lk = String(key || '').toLowerCase();
            if (lk && !map.has(lk)) map.set(lk, e);
          }
        }
        FINANCE_DICT = map;
      } catch (_) {
        FINANCE_DICT = new Map();
      }
      return FINANCE_DICT;
    })();
    return FINANCE_DICT_LOADING;
  }

  function lookupFinanceDict(word) {
    if (!FINANCE_DICT || !FINANCE_DICT.size) return null;
    const w = normalizeWord(word).replace(/\s+/g, ' ').toLowerCase();
    if (!w) return null;
    const hit = FINANCE_DICT.get(w);
    if (!hit || !hit.zh) return null;
    const senses = [hit.note ? hit.zh + '（' + hit.note + '）' : hit.zh];
    if (hit.plain) senses.push('白话：' + hit.plain);
    return {
      word: w,
      phonetic: '',
      pos: '财经',
      meaning: senses[0],
      senses: senses.length > 1 ? senses : undefined,
      defEn: '',
      source: 'finance',
    };
  }

  function loadEnriched() {
    if (ENRICHED) return Promise.resolve(ENRICHED);
    if (ENRICHED_LOADING) return ENRICHED_LOADING;
    ENRICHED_LOADING = (async function () {
      try {
        const data = await chrome.storage.local.get(ENRICHED_KEY);
        const obj = (data && data[ENRICHED_KEY]) || {};
        const m = new Map();
        for (const k in obj) {
          if (Object.prototype.hasOwnProperty.call(obj, k)) m.set(k, obj[k]);
        }
        ENRICHED = m;
      } catch (_) {
        ENRICHED = new Map();
      }
      return ENRICHED;
    })();
    return ENRICHED_LOADING;
  }

  async function saveEnriched() {
    if (!ENRICHED) return;
    try {
      const obj = Object.create(null);
      for (const [k, v] of ENRICHED) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        obj[k] = v;
      }
      await chrome.storage.local.set({ [ENRICHED_KEY]: obj });
    } catch (_) {}
  }

  async function enrichIfThin(word, sentence, settings) {
    try {
      const w = normalizeWord(word);
      const canLLM = getCanLLM();
      const llmEnrichWord = getLlmEnrichWord();
      if (!w || /\s/.test(w) || !canLLM(settings)) return;
      await loadLocalDict();
      const probe = attachExample({ word: w, defEn: '' });
      if (probe.example && probe.colloc && probe.etym && probe.defEn) return;
      if (!ENRICHED) await loadEnriched();
      const prev = ENRICHED.get(w);
      if (prev && Date.now() - (prev.ts || 0) < 7 * 24 * 3600 * 1000) return;
      const llm = await llmEnrichWord(w, sentence || '', settings);
      const old = ENRICHED.get(w) || { defEn: '', example: null, colloc: null, etym: '', ts: 0 };
      ENRICHED.set(w, {
        defEn: llm.defEn || old.defEn || '',
        example: llm.example ? { s: llm.example, zh: llm.zh || '' } : (old.example || null),
        colloc: (llm.colloc && llm.colloc.length) ? llm.colloc : (old.colloc || null),
        etym: llm.etym || old.etym || '',
        ts: Date.now(),
      });
      await saveEnriched();
    } catch (_) {}
  }

  function loadSynonymDict() {
    if (SYNONYM_DICT) return Promise.resolve(SYNONYM_DICT);
    if (SYNONYM_DICT_LOADING) return SYNONYM_DICT_LOADING;
    SYNONYM_DICT_LOADING = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/synonym.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const map = new Map();
        const src = data.e || {};
        for (const k in src) {
          if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
          const v = src[k];
          if (v && ((v.syn && v.syn.length) || (v.ant && v.ant.length))) map.set(k, v);
        }
        SYNONYM_DICT = map;
      } catch (_) {
        SYNONYM_DICT = new Map();
      }
      return SYNONYM_DICT;
    })();
    return SYNONYM_DICT_LOADING;
  }

  function attachSynonym(result) {
    if (!result || !SYNONYM_DICT || !SYNONYM_DICT.size) return result;
    const w = normalizeWord(result.word);
    if (!w || /\s/.test(w)) return result;
    const v = SYNONYM_DICT.get(w);
    if (v) {
      if (v.syn && v.syn.length) result.syn = v.syn.slice(0, 4);
      if (v.ant && v.ant.length) result.ant = v.ant.slice(0, 3);
    }
    return result;
  }

  async function buildConfEntries(synList, selfNorm, lookupFn) {
    const out = [];
    try {
      if (!Array.isArray(synList)) return out;
      const look = lookupFn || lookupLocalBig;
      for (const sw0 of synList.slice(0, 4)) {
        const sw = normalizeWord(sw0);
        if (!sw || sw === selfNorm) continue;
        let big = null;
        try { big = await look(sw); } catch (_) { big = null; }
        if (!big || !big.meaning) continue;
        out.push({
          word: sw,
          meaning: String(big.meaning).slice(0, 120),
          rel: editDistance(selfNorm, sw) <= 2 ? '形近' : '义近',
        });
      }
    } catch (_) {}
    return out;
  }

  // Tier-1 eager warmup on first LOOKUP; Tier-2 starts after Tier-1 core finishes
  function warmupLookupDicts() {
    if (LOOKUP_WARMED) return;
    LOOKUP_WARMED = true;
    let coreP = null;
    try { coreP = loadLocalDictCore(); } catch (_) {}
    try { loadPhraseDict(); } catch (_) {}
    try { loadFinanceDict(); } catch (_) {}
    Promise.resolve(coreP).then(function () {
      try { loadLocalDictExtras(); } catch (_) {}
      try { loadInflectDict(); } catch (_) {}
      try { loadSynonymDict(); } catch (_) {}
      try { loadEnriched(); } catch (_) {}
    }).catch(function () {});
  }

  function parseDictFixLog(text) {
    const out = { exact: new Map(), exactLower: new Map(), wild: new Map(), wildLower: new Map(), dataRows: 0, badRows: 0 };
    if (typeof text !== 'string') return out;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw || raw.charCodeAt(0) === 35) continue;
      const cols = raw.split('\t');
      if (cols.length < 4) { out.badRows += 1; continue; }
      const word = cols[0].trim();
      const source = cols[1].trim();
      const fixedAt = Number(cols[2].trim());
      const revision = cols[3].trim();
      if (!word || !source || !Number.isFinite(fixedAt) || fixedAt < 0 || !revision) { out.badRows += 1; continue; }
      out.dataRows += 1;
      if (out.dataRows > DICT_FIX_PARSE_MAX) break;
      const rc = { fixedAt, revision };
      if (source === '*') {
        const prev = out.wild.get(word);
        if (!prev || fixedAt >= prev.fixedAt) {
          out.wild.set(word, rc);
          out.wildLower.set(word.toLowerCase(), rc);
        }
      } else {
        const key = word + '\u0001' + source;
        const prev = out.exact.get(key);
        if (!prev || fixedAt >= prev.fixedAt) {
          out.exact.set(key, rc);
          out.exactLower.set(key.toLowerCase(), rc);
        }
      }
    }
    return out;
  }

  function applyDictFixLog(parsed) {
    dictFixExact.clear();
    dictFixExactLower.clear();
    dictFixWild.clear();
    dictFixWildLower.clear();
    if (!parsed) return;
    for (const [k, v] of parsed.exact) dictFixExact.set(k, v);
    for (const [k, v] of parsed.exactLower) dictFixExactLower.set(k, v);
    for (const [k, v] of parsed.wild) dictFixWild.set(k, v);
    for (const [k, v] of parsed.wildLower) dictFixWildLower.set(k, v);
  }

  function loadDictFixLog() {
    if (dictFixLoaded) return Promise.resolve();
    if (dictFixLoadPromise) return dictFixLoadPromise;
    dictFixLoadPromise = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL(DICT_FIX_LOG_URL));
        if (res && res.ok && typeof res.text === 'function') {
          applyDictFixLog(parseDictFixLog(await res.text()));
        }
      } catch (_) {}
      dictFixLoaded = true;
    })();
    return dictFixLoadPromise;
  }

  function dictFixLookup(entry) {
    if (!dictFixLoaded || !entry || !entry.word) return null;
    const w = String(entry.word);
    const src = String(entry.source || '');
    const key = w + '\u0001' + src;
    return dictFixExact.get(key)
      || dictFixExactLower.get(key.toLowerCase())
      || dictFixWild.get(w)
      || dictFixWildLower.get(w.toLowerCase())
      || null;
  }

  async function upsertWord(entry) {
    if (!normalizeWord(entry && entry.word)) return { item: null, created: false };
    const persistCard = async (card) => {
      if (hasIndexedDB() && typeof storagePutCard === 'function') {
        await storagePutCard(card);
        return true;
      }
      return false;
    };
    return withVocabLock(async function () {
      const key = normalizeWord(entry.word);
      const resolvedLemma = normalizeWord(entry.lemma || (LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(key)) || '');
      const now = Date.now();
      const useIdb = hasIndexedDB() && typeof storagePutCard === 'function';
      let list = null;
      let existing = null;
      if (useIdb && typeof findWordOrLemma === 'function') {
        existing = await findWordOrLemma(entry.word, resolvedLemma);
      } else {
        list = await getVocab();
        existing = list.find((x) => normalizeWord(x.word) === key)
          || (resolvedLemma && resolvedLemma !== key
            ? list.find((x) => normalizeWord(x.word) === resolvedLemma || (Array.isArray(x.forms) && x.forms.includes(key)))
            : list.find((x) => Array.isArray(x.forms) && x.forms.includes(key)))
          || null;
      }

      if (existing) {
        existing.savedCount = (existing.savedCount || 1) + 1;
        existing.updatedAt = now;
        const existKey = normalizeWord(existing.word);
        if (key && existKey && key !== existKey) {
          const forms = Array.isArray(existing.forms) ? existing.forms.slice() : [];
          if (!forms.includes(key)) {
            forms.push(key);
            existing.forms = forms.slice(0, 12);
          }
        }
        const inMeaning = entry.meaning ? String(entry.meaning).slice(0, 500) : '';
        if (entry.forceMeaning && inMeaning) {
          existing.meaning = inMeaning;
        } else if (inMeaning && (!existing.meaning || existing.meaning.length < inMeaning.length)) {
          existing.meaning = inMeaning;
        }
        if (entry.phonetic) existing.phonetic = String(entry.phonetic).slice(0, 80);
        if (entry.pos) existing.pos = String(entry.pos).slice(0, 40);
        if (entry.defEn) existing.defEn = String(entry.defEn).slice(0, 500);
        if (entry.sentence) {
          const sent = String(entry.sentence).slice(0, 1000);
          const bag = [sent, existing.sentence].concat(existing.sentences || []).filter(Boolean);
          existing.sentences = bag.filter((s, i) => bag.indexOf(s) === i).slice(0, 5);
          existing.sentence = sent;
        }
        if (entry.title) existing.title = String(entry.title).slice(0, 300);
        const validUrl = safeHttpUrl(entry.url);
        if (validUrl) existing.url = validUrl;
        if (entry.type) existing.type = String(entry.type).slice(0, 24);
        if (entry.sourceType) existing.sourceType = String(entry.sourceType).slice(0, 24);
        if (entry.meta && typeof entry.meta === 'object') {
          existing.meta = Object.assign({}, existing.meta || {}, entry.meta);
        }
        if (entry.videoTimeSec != null && Number.isFinite(Number(entry.videoTimeSec))) {
          existing.videoTimeSec = Number(entry.videoTimeSec);
        }
        if (entry.endTimeSec != null && Number.isFinite(Number(entry.endTimeSec))) {
          existing.endTimeSec = Number(entry.endTimeSec);
        }
        if (!(await persistCard(existing))) {
          if (!list) list = await getVocab();
          await saveVocab(list);
        }
        return { item: existing, created: false };
      }

      const item = {
        id: 'w_' + now + '_' + Math.random().toString(36).slice(2, 8),
        word: String(entry.word || '').slice(0, entry.type === 'sentence' ? 160 : 80),
        phonetic: String(entry.phonetic || '').slice(0, 80),
        pos: String(entry.pos || '').slice(0, 40),
        meaning: String(entry.meaning || '').slice(0, 500),
        defEn: String(entry.defEn || '').slice(0, 500),
        sentence: String(entry.sentence || '').slice(0, 1000),
        sentences: entry.sentence ? [String(entry.sentence).slice(0, 1000)] : [],
        title: String(entry.title || '').slice(0, 300),
        url: safeHttpUrl(entry.url),
        createdAt: now,
        updatedAt: now,
        savedCount: 1,
        stage: 0,
        dueAt: now,
        reviews: 0,
        lapses: 0,
      };
      if (entry.type) item.type = String(entry.type).slice(0, 24);
      if (entry.sourceType) item.sourceType = String(entry.sourceType).slice(0, 24);
      if (entry.meta && typeof entry.meta === 'object') item.meta = entry.meta;
      if (entry.videoTimeSec != null && Number.isFinite(Number(entry.videoTimeSec))) {
        item.videoTimeSec = Number(entry.videoTimeSec);
      }
      if (entry.endTimeSec != null && Number.isFinite(Number(entry.endTimeSec))) {
        item.endTimeSec = Number(entry.endTimeSec);
      }
      if (!(await persistCard(item))) {
        if (!list) list = await getVocab();
        list.unshift(item);
        await saveVocab(list);
      }
      return { item, created: true };
    });
  }

  async function lookupFlow(msg) {
    warmupLookupDicts();
    const settings = await getSettings();
    const rawWord = String((msg && msg.word) || '').trim();
    const w = normalizeWord(rawWord);
    if (!w) {
      return {
        word: rawWord,
        phonetic: '', pos: '', meaning: '', defEn: '', sentenceZh: '', source: '',
        errors: ['empty word'],
      };
    }
    const extrasGrace = () => raceWithGrace(
      Promise.all([
        EXAMPLES && EXAMPLES_COMMON && COLLOC_DICT && ETYM_DICT ? Promise.resolve() : loadLocalDictExtras(),
        INFLECT_DICT ? Promise.resolve() : loadInflectDict(),
        SYNONYM_DICT ? Promise.resolve() : loadSynonymDict(),
        ENRICHED ? Promise.resolve() : loadEnriched(),
      ]),
      25
    );
    if (w && /\s/.test(w)) {
      const phr = await lookupPhraseDict(w);
      if (phr) return phr;
      await loadFinanceDict();
      const finPhrase = lookupFinanceDict(w);
      if (finPhrase) return finPhrase;
      await loadEntityDict();
      const entPhrase = lookupEntityDict(w);
      if (entPhrase) {
        return {
          word: w,
          phonetic: '',
          pos: '专名',
          meaning: entPhrase.note ? entPhrase.zh + '（' + entPhrase.note + '）' : entPhrase.zh,
          defEn: '',
          source: 'entity',
        };
      }
    }
    if (w && !/\s/.test(w)) {
      if (!INFLECT_DICT) loadInflectDict();
      if (!SYNONYM_DICT) loadSynonymDict();
      try {
        const local = await lookupLocalBig(w);
        if (local) {
          await extrasGrace();
          return attachExample(attachSynonym(attachInflect(attachEntity(local, msg.word))));
        }
        const looksProperNoun = /[A-Z]/.test(rawWord);
        if (!ENTITY_DICT && looksProperNoun) loadEntityDict();
        if (EXT_DICT) {
          const full = lookupFullDict(w);
          if (full) {
            await extrasGrace();
            return attachExample(attachSynonym(attachInflect(attachEntity(full, msg.word))));
          }
        } else {
          loadExtDict();
        }
        const [personal, saved] = await Promise.all([
          getPersonalEntry(w),
          findWord(w),
        ]);
        if (personal && personal.meaning && !meaningEqualsWord(personal.meaning, w)) {
          await raceWithGrace(loadLocalDictExtras(), 20);
          return attachExample({
            word: w,
            phonetic: personal.phonetic || '',
            pos: personal.pos || '',
            meaning: personal.meaning,
            defEn: personal.defEn || '',
            source: 'personal',
          });
        }
        if (saved && saved.meaning && !meaningEqualsWord(saved.meaning, w)) {
          await raceWithGrace(loadLocalDictExtras(), 20);
          return attachExample({
            word: w,
            phonetic: saved.phonetic || '',
            pos: saved.pos || '',
            meaning: saved.meaning,
            defEn: saved.defEn || '',
            source: 'vocab',
          });
        }
        await loadFinanceDict();
        const fin = lookupFinanceDict(w);
        if (fin) {
          await raceWithGrace(loadLocalDictExtras(), 20);
          return attachExample(fin);
        }
        // Only block on 9.3MB entity.json for proper nouns/acronyms or when already loaded
        if (ENTITY_DICT || looksProperNoun) {
          if (!ENTITY_DICT) await loadEntityDict();
          const ent = lookupEntityDict(w);
          if (ent) {
            await raceWithGrace(loadLocalDictExtras(), 20);
            return attachExample({
              word: w,
              phonetic: '',
              pos: '专名',
              meaning: ent.note ? ent.zh + '（' + ent.note + '）' : ent.zh,
              defEn: '',
              source: 'entity',
            });
          }
        } else {
          loadEntityDict();
        }
        if (w.includes('-')) {
          const compound = await lookupHyphenCompound(w);
          if (compound) return compound;
        }
      } catch (_) {}
    }
    const translateWord = getTranslateWord();
    const r = await translateWord(msg.word, settings, msg.sentence || '', msg.domain);
    if (w && !/\s/.test(w) && r && r.meaning) {
      await rememberWord(msg.word, r);
    }
    return attachExample(r);
  }

  async function lookupPhraseCandidates(candidates) {
    const list = Array.isArray(candidates) ? candidates.slice(0, 16) : [];
    if (!list.length) return { ok: true, hit: null, candidate: '' };
    await Promise.all([
      loadPhraseDict(),
      loadFinanceDict(),
      loadEntityDict(),
    ]);
    for (const raw of list) {
      const cand = normalizeWord(raw).replace(/\s+/g, ' ');
      if (!cand || !/\s/.test(cand)) continue;
      const phr = await lookupPhraseDict(cand);
      if (phr) return { ok: true, hit: phr, candidate: cand };
      const fin = lookupFinanceDict(cand);
      if (fin) return { ok: true, hit: fin, candidate: cand };
      const ent = lookupEntityDict(cand);
      if (ent) {
        return {
          ok: true,
          hit: {
            word: cand,
            phonetic: '',
            pos: '专名',
            meaning: ent.note ? ent.zh + '（' + ent.note + '）' : ent.zh,
            defEn: '',
            source: 'entity',
          },
          candidate: cand,
        };
      }
      const saved = await findWord(cand);
      if (saved && saved.meaning && !meaningEqualsWord(saved.meaning, cand)) {
        return {
          ok: true,
          hit: {
            word: cand,
            phonetic: saved.phonetic || '',
            pos: saved.pos || '',
            meaning: saved.meaning,
            defEn: saved.defEn || '',
            source: 'vocab',
          },
          candidate: cand,
        };
      }
      const personal = await getPersonalEntry(cand);
      if (personal && personal.meaning && !meaningEqualsWord(personal.meaning, cand)) {
        return {
          ok: true,
          hit: {
            word: cand,
            phonetic: personal.phonetic || '',
            pos: personal.pos || '',
            meaning: personal.meaning,
            defEn: personal.defEn || '',
            source: 'personal',
          },
          candidate: cand,
        };
      }
    }
    return { ok: true, hit: null, candidate: '' };
  }

  function getDictSizes() {
    return {
      common: LOCAL_BIG_DICT ? LOCAL_BIG_DICT.size : -1,
      full: EXT_DICT ? EXT_DICT.size : -1,
      extLemma: EXT_LEMMA ? EXT_LEMMA.size : -1,
      phrase: LOCAL_PHRASES ? LOCAL_PHRASES.size : -1,
      entity: ENTITY_DICT ? ENTITY_DICT.size : -1,
      finance: FINANCE_DICT ? FINANCE_DICT.size : -1,
      inflect: INFLECT_DICT ? INFLECT_DICT.size : -1,
      synonym: SYNONYM_DICT ? SYNONYM_DICT.size : -1,
      examplesPersonal: EXAMPLES ? EXAMPLES.size : -1,
      examplesCommon: EXAMPLES_COMMON ? EXAMPLES_COMMON.size : -1,
      collocations: COLLOC_DICT ? COLLOC_DICT.size : -1,
      etymology: ETYM_DICT ? ETYM_DICT.size : -1,
    };
  }

  function getEnrichedSize() {
    return ENRICHED ? ENRICHED.size : -1;
  }

  async function getWordExtras(word) {
    if (!EXAMPLES) await loadLocalDict();
    if (!ENRICHED) await loadEnriched();
    if (!SYNONYM_DICT) await loadSynonymDict();
    const norm = normalizeWord(word);
    const tmp = attachExample(attachSynonym({ word: norm }));
    const conf = await buildConfEntries(tmp.syn, norm);
    return {
      ok: true,
      example: tmp.example || null,
      colloc: tmp.colloc || null,
      etym: tmp.etym || null,
      syn: tmp.syn || null,
      ant: tmp.ant || null,
      conf,
    };
  }

  async function getInflections(words) {
    await loadInflectDict();
    if (!LOCAL_LEMMA_MAP) await loadLocalDictCore();
    const list = Array.isArray(words) ? words.slice(0, 2000) : [];
    const forms = Object.create(null);
    for (const rawWord of list) {
      const w = normalizeWord(rawWord);
      if (!w || /\s/.test(w)) continue;
      const base = (LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(w)) || w;
      const fam = (INFLECT_DICT && (INFLECT_DICT.get(base) || INFLECT_DICT.get(w))) || [];
      const set = new Set([base, w]);
      for (const f of fam) {
        const nf = normalizeWord(f);
        if (nf && !/\s/.test(nf)) set.add(nf);
      }
      forms[w] = Array.from(set);
    }
    return { ok: true, forms };
  }

  async function getCommonSenses(words) {
    const map = await loadLocalDictCore();
    const list = Array.isArray(words) ? words.slice(0, 500) : [];
    const entries = Object.create(null);
    for (const rawWord of list) {
      const key = String(rawWord || '').trim().toLowerCase();
      if (!key || key in entries) continue;
      const e = map.get(key) || map.get(normalizeWord(key));
      if (e && Array.isArray(e.s) && e.s.length) entries[key] = e.s;
    }
    return { ok: true, entries };
  }

  async function exportAnkiData() {
    if (!EXAMPLES) await loadLocalDict();
    if (!ENRICHED) await loadEnriched();
    const list = await getVocab();
    const rows = list.map((item) => {
      const tmp = attachExample({ word: normalizeWord(item.word) });
      return {
        word: item.word, phonetic: item.phonetic || '', pos: item.pos || '',
        meaning: item.meaning || '', defEn: item.defEn || '', sentence: item.sentence || '',
        title: item.title || '', url: item.url || '', stage: item.stage || 0,
        example: tmp.example || null, colloc: tmp.colloc || null, etym: tmp.etym || null,
      };
    });
    return { ok: true, rows };
  }

  async function reportDictError(entry) {
    return withLock('dictErrorQueue', async function () {
      try {
        if (!normalizeWord((entry || {}).word)) return { ok: false, error: 'empty word' };
        const KEY = 'dictErrorQueue';
        const store = await chrome.storage.local.get(KEY);
        const queue = Array.isArray(store[KEY]) ? store[KEY] : [];
        const e = entry || {};
        const w = String(e.word || '').slice(0, 80);
        const src = String(e.source || '').slice(0, 30);
        const existing = queue.find((x) => x && x.word === w && x.source === src);
        if (existing) {
          existing.count = (Number(existing.count) || 1) + 1;
          existing.ts = Date.now();
          existing.meaning = String(e.meaning || '').slice(0, 300);
          existing.page = String(e.page || '').slice(0, 150);
        } else {
          queue.push({
            word: w,
            meaning: String(e.meaning || '').slice(0, 300),
            source: src,
            page: String(e.page || '').slice(0, 150),
            ts: Date.now(),
            count: 1,
          });
        }
        if (queue.length > 500) queue.splice(0, queue.length - 500);
        await chrome.storage.local.set({ [KEY]: queue });
        return { ok: true, count: queue.length };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    });
  }

  async function getDictErrorQueue() {
    if (!dictFixLoaded) await loadDictFixLog();
    const rawQueue = (await chrome.storage.local.get('dictErrorQueue')).dictErrorQueue;
    const list = Array.isArray(rawQueue) ? rawQueue : [];
    let hit = 0;
    const enriched = list.map((x) => {
      const rc = dictFixLookup(x);
      if (!rc) return x;
      hit += 1;
      return safeAssign({}, x, { fixedAt: rc.fixedAt, revision: rc.revision });
    });
    return { ok: true, list: enriched, fixReceipt: { hit } };
  }

  let HOT_DICT = null;
  let HOT_DICT_LOADING = null;
  const HOT_DICT_SESSION_KEY = 'rvHotDict';

  async function getHotDict() {
    if (HOT_DICT) return { ok: true, dict: HOT_DICT, cached: true };
    if (HOT_DICT_LOADING) return HOT_DICT_LOADING;
    HOT_DICT_LOADING = (async function () {
      try {
        if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
          const ses = await chrome.storage.session.get(HOT_DICT_SESSION_KEY).catch(() => null);
          const cached = ses && ses[HOT_DICT_SESSION_KEY];
          if (cached && typeof cached === 'object' && Object.keys(cached).length > 0) {
            HOT_DICT = cached;
            return { ok: true, dict: HOT_DICT, cached: true };
          }
        }
        const res = await fetch(chrome.runtime.getURL('src/data/hot-dict-3500.json'));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const dictObj = (data && data.e && typeof data.e === 'object') ? data.e : {};
        HOT_DICT = dictObj;
        try {
          if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.set === 'function') {
            chrome.storage.session.set({ [HOT_DICT_SESSION_KEY]: HOT_DICT }).catch(() => {});
          }
        } catch (_) {}
        return { ok: true, dict: HOT_DICT, cached: false };
      } catch (_) {
        HOT_DICT = {};
        return { ok: true, dict: HOT_DICT, cached: false };
      }
    })();
    return HOT_DICT_LOADING;
  }

  async function clearDictErrorQueue() {
    return withLock('dictErrorQueue', async function () {
      await chrome.storage.local.set({ dictErrorQueue: [] });
      return { ok: true };
    });
  }

  return {
    loadDictFixLog,
    loadLocalDict,
    loadLocalDictCore,
    loadPhraseDict,
    loadFinanceDict,
    loadEntityDict,
    getHotDict,
    getLocalBigDict: () => LOCAL_BIG_DICT,
    getLocalLemmaMap: () => LOCAL_LEMMA_MAP,
    getFinanceDict: () => FINANCE_DICT,
    getEntityDict: () => ENTITY_DICT,
    getPhraseDict: () => LOCAL_PHRASES,
    rememberWord,
    enrichIfThin,
    upsertWord,
    lookupFlow,
    lookupPhraseCandidates,
    getDictSizes,
    getEnrichedSize,
    getWordExtras,
    getInflections,
    getCommonSenses,
    exportAnkiData,
    reportDictError,
    getDictErrorQueue,
    clearDictErrorQueue,
  };
}
