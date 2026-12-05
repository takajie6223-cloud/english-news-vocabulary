import { ctxAlive } from './site-gate.js';

let _hotDict = null;
let _hotDictPromise = null;

function normalizeHotEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if ('meaning' in raw && typeof raw.meaning === 'string') return raw;
  const rawP = raw.p ? String(raw.p).trim() : '';
  const phonetic = rawP
    ? (/^[\/[\]]/.test(rawP) ? rawP : '/' + rawP + '/')
    : '';
  const pos = raw.k ? String(raw.k) : '';
  const arr = Array.isArray(raw.s) ? raw.s.filter(Boolean).map(String) : null;
  const meaning = arr ? arr.join('；') : String(raw.s || raw.meaning || '');
  const out = {
    phonetic,
    pos,
    meaning,
    defEn: raw.defEn ? String(raw.defEn) : '',
  };
  if (arr && arr.length > 1) out.senses = arr;
  if (raw.cefr) out.cefr = /^CEFR\b/i.test(String(raw.cefr)) ? String(raw.cefr) : 'CEFR ' + String(raw.cefr);
  if (raw.o) out.oxford = true;
  return out;
}

function normalizeHotMap(rawMap) {
  const src = (rawMap && rawMap.e && typeof rawMap.e === 'object')
    ? rawMap.e
    : (rawMap && rawMap.dict && typeof rawMap.dict === 'object')
      ? rawMap.dict
      : rawMap;
  if (!src || typeof src !== 'object') return null;
  const out = {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const norm = normalizeHotEntry(src[k]);
    if (norm) out[k] = norm;
  }
  return Object.keys(out).length ? out : null;
}

export function getPreloadedLocalDict() {
  try {
    return (
      (typeof self !== 'undefined' && self.RV_LOCAL_DICT) ||
      (typeof window !== 'undefined' && window.RV_LOCAL_DICT) ||
      null
    );
  } catch (_) {
    return null;
  }
}

export function hasSyncLocalDict() {
  return Boolean(getPreloadedLocalDict() || _hotDict);
}

/** 页内词表：命中直接用，不发消息（预载 RV_LOCAL_DICT 优先，否则用懒加载的 hot-dict） */
export function getLocalDict() {
  return getPreloadedLocalDict() || _hotDict || {};
}

export async function ensureHotDict() {
  const preloaded = getPreloadedLocalDict();
  if (preloaded) return preloaded;
  if (_hotDict) return _hotDict;
  if (_hotDictPromise) return _hotDictPromise;
  _hotDictPromise = (async () => {
    try {
      // 1. chrome.storage.session cache
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
        try {
          const sess = await chrome.storage.session.get('rvHotDict');
          if (sess && sess.rvHotDict) {
            const norm = normalizeHotMap(sess.rvHotDict);
            if (norm) { _hotDict = norm; return _hotDict; }
          }
        } catch (_) {}
      }
      // 2. Service worker message GET_HOT_DICT
      if (ctxAlive() && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        try {
          const res = await chrome.runtime.sendMessage({ type: 'GET_HOT_DICT' });
          const payload = res && (res.dict || res.entries || res.e || (res.ok && res.data));
          if (payload) {
            const norm = normalizeHotMap(payload);
            if (norm) { _hotDict = norm; return _hotDict; }
          }
        } catch (_) {}
      }
      // 3. Direct package fetch of hot-dict-3500.json (with hot-dict-2500.json fallback)
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function' && typeof fetch === 'function') {
        const candidates = ['src/data/hot-dict-3500.json', 'src/data/hot-dict-2500.json'];
        for (let i = 0; i < candidates.length; i++) {
          try {
            const resp = await fetch(chrome.runtime.getURL(candidates[i]));
            if (resp && resp.ok) {
              const json = await resp.json();
              const norm = normalizeHotMap(json);
              if (norm) {
                _hotDict = norm;
                try {
                  if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.set === 'function') {
                    const rawObj = (json && json.e && typeof json.e === 'object') ? json.e : json;
                    chrome.storage.session.set({ rvHotDict: rawObj }).catch(() => {});
                  }
                } catch (_) {}
                return _hotDict;
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    return _hotDict;
  })().finally(() => {
    _hotDictPromise = null;
  });
  return _hotDictPromise;
}

// High-frequency irregular verbs, plurals, and comparatives (~240 entries, <4KB)
// so page-local hot-dict-3500 hits instantly (<2ms, 0 IPC) on news/X/YouTube text.
export const IRREGULAR_LEMMA = Object.assign(Object.create(null), {
  // Irregular verbs (past / participle)
  was: 'be', were: 'be', been: 'be', am: 'be', is: 'be', are: 'be',
  had: 'have', has: 'have', did: 'do', done: 'do', does: 'do',
  went: 'go', gone: 'go', goes: 'go', said: 'say', made: 'make',
  took: 'take', taken: 'take', came: 'come', saw: 'see', seen: 'see',
  knew: 'know', known: 'know', got: 'get', gotten: 'get',
  gave: 'give', given: 'give', found: 'find', thought: 'think',
  told: 'tell', became: 'become', showed: 'show', shown: 'show',
  left: 'leave', felt: 'feel', brought: 'bring', began: 'begin', begun: 'begin',
  kept: 'keep', held: 'hold', wrote: 'write', written: 'write',
  stood: 'stand', heard: 'hear', meant: 'mean', met: 'meet',
  ran: 'run', paid: 'pay', sat: 'sit', spoke: 'speak', spoken: 'speak',
  lay: 'lie', lain: 'lie', led: 'lead', grew: 'grow', grown: 'grow',
  lost: 'lose', fell: 'fall', fallen: 'fall', sent: 'send', built: 'build',
  understood: 'understand', drew: 'draw', drawn: 'draw',
  broke: 'break', broken: 'break', spent: 'spend', rose: 'rise', risen: 'rise',
  drove: 'drive', driven: 'drive', bought: 'buy', wore: 'wear', worn: 'wear',
  chose: 'choose', chosen: 'choose', sought: 'seek', threw: 'throw', thrown: 'throw',
  caught: 'catch', dealt: 'deal', won: 'win', forgot: 'forget', forgotten: 'forget',
  sold: 'sell', fought: 'fight', bore: 'bear', borne: 'bear', born: 'bear',
  taught: 'teach', ate: 'eat', eaten: 'eat', struck: 'strike', stricken: 'strike',
  hung: 'hang', shook: 'shake', shaken: 'shake', rode: 'ride', ridden: 'ride',
  flew: 'fly', flown: 'fly', blew: 'blow', blown: 'blow',
  woke: 'wake', woken: 'wake', hid: 'hide', hidden: 'hide',
  drank: 'drink', drunk: 'drink', sang: 'sing', sung: 'sing',
  sank: 'sink', sunk: 'sink', swam: 'swim', swum: 'swim',
  rang: 'ring', rung: 'ring', sprang: 'spring', sprung: 'spring',
  shrank: 'shrink', shrunk: 'shrink', froze: 'freeze', frozen: 'freeze',
  stole: 'steal', stolen: 'steal', tore: 'tear', torn: 'tear',
  swore: 'swear', sworn: 'swear', bit: 'bite', bitten: 'bite',
  forgave: 'forgive', forgiven: 'forgive', forbade: 'forbid', forbidden: 'forbid',
  forsook: 'forsake', forsaken: 'forsake', lent: 'lend', bent: 'bend',
  slept: 'sleep', swept: 'sweep', wept: 'weep', crept: 'creep',
  fled: 'flee', fed: 'feed', bled: 'bleed', bred: 'breed', sped: 'speed',
  dug: 'dig', stuck: 'stick', stung: 'sting', swung: 'swing', wrung: 'wring',
  spun: 'spin', clung: 'cling', flung: 'fling', slung: 'sling', slid: 'slide',
  lit: 'light', shot: 'shoot', bound: 'bind', wound: 'wind', ground: 'grind',
  laid: 'lay', proven: 'prove', sown: 'sow', sewn: 'sew', mown: 'mow', beaten: 'beat',
  // High-frequency news/business prefixed irregular verbs
  withdrew: 'withdraw', withdrawn: 'withdraw', upheld: 'uphold', withheld: 'withhold',
  underwent: 'undergo', undergone: 'undergo', undertook: 'undertake', undertaken: 'undertake',
  overtook: 'overtake', overtaken: 'overtake', overcame: 'overcome',
  oversaw: 'oversee', overseen: 'oversee', overthrew: 'overthrow', overthrown: 'overthrow',
  overran: 'overrun', overpaid: 'overpay', overdid: 'overdo', overdone: 'overdo',
  rebuilt: 'rebuild', repaid: 'repay', rewrote: 'rewrite', rewritten: 'rewrite',
  undid: 'undo', undone: 'undo', unwound: 'unwind', withstood: 'withstand',
  misled: 'mislead', misunderstood: 'misunderstand', foresaw: 'foresee', foreseen: 'foresee',
  outgrew: 'outgrow', outgrown: 'outgrow', outspent: 'outspend',
  underpaid: 'underpay', undersold: 'undersell',
  // Irregular plurals
  children: 'child', men: 'man', women: 'woman', people: 'person',
  teeth: 'tooth', feet: 'foot', mice: 'mouse', geese: 'goose', oxen: 'ox',
  crises: 'crisis', analyses: 'analysis', bases: 'basis', theses: 'thesis',
  hypotheses: 'hypothesis', diagnoses: 'diagnosis', axes: 'axis',
  indices: 'index', appendices: 'appendix', matrices: 'matrix', vertices: 'vertex',
  criteria: 'criterion', phenomena: 'phenomenon', stimuli: 'stimulus',
  alumni: 'alumnus', foci: 'focus', radii: 'radius', fungi: 'fungus',
  syllabi: 'syllabus', strata: 'stratum', curricula: 'curriculum', memoranda: 'memorandum',
  lives: 'life', wives: 'wife', knives: 'knife', leaves: 'leaf', halves: 'half',
  shelves: 'shelf', wolves: 'wolf', thieves: 'thief', selves: 'self', loaves: 'loaf', calves: 'calf',
  // Irregular comparatives & superlatives
  better: 'good', best: 'good', worse: 'bad', worst: 'bad',
  further: 'far', furthest: 'far', farther: 'far', farthest: 'far',
  elder: 'old', eldest: 'old', less: 'little', least: 'little',
});

/** Strip English possessive suffixes ('s / ’s / s') cleanly without harming contractions like don't */
export function stripPossessive(w) {
  const s = String(w || '').replace(/[\u2018\u2019]/g, "'").trim();
  if (s.length > 3 && /'s$/i.test(s)) return s.slice(0, -2);
  if (s.length > 3 && /s'$/i.test(s)) return s.slice(0, -1);
  return s;
}

/** Generate US <-> UK spelling variants for offline dictionary resilience */
export function spellingVariants(lower) {
  const out = [];
  const add = (x) => { if (x && x !== lower && out.indexOf(x) === -1) out.push(x); };
  if (lower.length < 4) return out;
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
  if (/re$/.test(lower) && /(?:cent|theat|met|lit|fib|somb|spect|calib|meag)re$/.test(lower)) add(lower.slice(0, -2) + 'er');
  else if (/er$/.test(lower) && /(?:cent|theat|met|lit|fib|somb|spect|calib|meag)er$/.test(lower)) add(lower.slice(0, -2) + 're');
  if (/lled$/.test(lower)) add(lower.slice(0, -4) + 'led');
  if (/lling$/.test(lower)) add(lower.slice(0, -5) + 'ling');
  if (/ller$/.test(lower)) add(lower.slice(0, -4) + 'ler');
  if (/ogue$/.test(lower) && lower.length > 5) add(lower.slice(0, -2));
  return out;
}

/**
 * 词形还原候选：新闻里点到的多是变形词（says/warned/planning/officials/bought/Fed's），
 * 先查不规则映射表，再去所有格与规则屈折、美英拼写变体。
 */
export function lemmaCandidates(w) {
  const out = [];
  const push = (x) => {
    if (x && x.length > 1 && out.indexOf(x) === -1) out.push(x);
  };
  const pushStem = (x) => {
    if (x && x.length > 2 && out.indexOf(x) === -1) out.push(x);
  };
  const deDouble = (x) =>
    x.length > 3 && x.charAt(x.length - 1) === x.charAt(x.length - 2)
      ? x.slice(0, -1)
      : '';
  const rawLower = String(w || '').replace(/[\u2018\u2019]/g, "'").toLowerCase();
  const stripped = stripPossessive(rawLower);
  const lower = stripped || rawLower;
  push(rawLower);
  if (lower !== rawLower) push(lower);
  if (IRREGULAR_LEMMA[lower]) push(IRREGULAR_LEMMA[lower]);

  const addRegular = (lower) => {
    if (lower.endsWith('ies') && lower.length > 4) pushStem(lower.slice(0, -3) + 'y'); // studies→study
    if (lower.endsWith('ves') && lower.length > 4) {
      pushStem(lower.slice(0, -3) + 'f'); // knives→knif → knife 走 fe 分支
      pushStem(lower.slice(0, -3) + 'fe'); // knives→knife
    }
    if (lower.endsWith('es') && lower.length > 3) pushStem(lower.slice(0, -2)); // watches→watch
    if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 3) pushStem(lower.slice(0, -1)); // says→say, officials→official
    if (lower.endsWith('ied') && lower.length > 4) pushStem(lower.slice(0, -3) + 'y'); // satisfied→satisfy
    if (lower.endsWith('ed')) {
      const stem = lower.slice(0, -2);
      pushStem(stem); // warned→warn
      if (lower.length > 3) pushStem(lower.slice(0, -1)); // created→create, forced→force
      pushStem(deDouble(stem)); // stopped→stopp→stop
    }
    if (lower.endsWith('ing')) {
      const stem = lower.slice(0, -3);
      pushStem(deDouble(stem)); // planning→plann→plan
      pushStem(stem); // speaking→speak, working→work
      pushStem(stem + 'e'); // making→make
      if (stem.endsWith('y') && stem.length > 2) pushStem(stem.slice(0, -1) + 'ie'); // lying→lie, dying→die
    }
    if (lower.endsWith('iest') && lower.length > 4) pushStem(lower.slice(0, -4) + 'y'); // easiest→easy
    if (lower.endsWith('ier') && lower.length > 4) pushStem(lower.slice(0, -3) + 'y'); // easier→easy, happier→happy
    if (lower.endsWith('est')) {
      pushStem(lower.slice(0, -3)); // warmest→warm
      pushStem(deDouble(lower.slice(0, -3))); // biggest→bigg→big
      pushStem(lower.slice(0, -3) + 'e'); // largest→larg→large
    }
    if (lower.endsWith('er')) {
      pushStem(lower.slice(0, -2)); // warmer→warm
      pushStem(deDouble(lower.slice(0, -2))); // bigger→bigg→big
      pushStem(lower.slice(0, -2) + 'e'); // nicer→nic→nice
    }
  };

  addRegular(lower);
  const variants = spellingVariants(lower);
  for (let i = 0; i < variants.length; i++) {
    pushStem(variants[i]);
    addRegular(variants[i]);
  }
  return out;
}

export function localDictHit(word) {
  const dict = getLocalDict();
  const w = String(word || '')
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .replace(/^[^\w'-]+|[^\w'-]+$/g, '');
  if (!w || /\s/.test(w)) return null;
  const cands = lemmaCandidates(w);
  for (let i = 0; i < cands.length; i++) {
    const k = cands[i];
    if (!Object.prototype.hasOwnProperty.call(dict, k)) continue;
    const hit = dict[k];
    if (hit) {
      // 命中的是原形时提示一下，避免用户疑惑词义对不上
      const lemma = k !== w.toLowerCase() ? k : '';
      const phonetic = [hit.phonetic || '', lemma ? '原形 ' + lemma : '']
        .filter(Boolean)
        .join(' · ');
      return Object.assign({}, hit, { phonetic, lemma: k });
    }
  }
  return null;
}
