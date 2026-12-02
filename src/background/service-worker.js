self.addEventListener('error', function () {});
self.addEventListener('unhandledrejection', function () {});
// MV3 service worker（经典脚本）
// 注意：不要 importScripts 大词表（易导致 SW 启动/运行失败）。
// 页内词表在 content 的 local-dict.js；这里只负责网络翻译与存储。

const DEFAULT_SETTINGS = {
  translateSource: 'auto',
  enableLLM: false,
  llmBaseUrl: 'http://127.0.0.1:11434/v1',
  llmModel: 'qwen3.5:9b',
  llmApiKey: '',
  fontSize: 15,
  sentenceDefault: true,
  enableSelection: true,
  hotkeysHint: true,
  allSites: false, // 全网站开放（1.5.0）：所有 http/https 页面注入取词脚本
  // —— 1.6 新增共享设置（content / sidepanel / options 三处共用，字段集与 lib/storage.js 保持一致）——
  pageHighlight: true, // 页内已收藏生词荧光标记
  ytPauseOnLookup: true, // YouTube 点字幕取词时自动暂停播放
  autoPronounceReview: false, // 复习卡片自动朗读
  reviewReminder: false, // 1.7 每天 20:00 复习提醒通知
  ankiEnabled: false, // 1.9 AnkiConnect 本地推送（127.0.0.1:8765）
  ankiDeck: '新闻取词生词本', // 目标牌组
  readStatsEnabled: true, // R15 阅读时长统计（content 端心跳记录，侧栏概览展示今日阅读分钟）
  fsrsIntervalScale: 1, // R17 FSRS 用户间隔倍率（0.5–2.0，1=原速；复习落账与预览共用）
  spellingMode: false, // R35 复习拼写模式（sidepanel 消费；不进 toContentSettings）
  dailyNewLimit: 0, // R35 每日新词上限（0=不限；sidepanel 消费；不进 toContentSettings）
  clozeMode: false, // R36 例句填空模式（sidepanel 消费；与 spellingMode 互斥 spell 优先；不进 toContentSettings）
  lookupHistoryPersist: false, // R38 查词历史持久化（默认 false=session 会话级；开启后 local 跨会话）
  overduePriority: false, // R40 复习优先（sidepanel 消费；默认 false=dueAt 升序口径不变；开启后复习词先于新词）
  csvColumns: [], // R49 CSV 列模板（sidepanel 导出消费；默认 []=旧格式逐字节；不进 toContentSettings）
  lookupTrigger: 'click', // 单词取词触发方式：click | dblclick | alt-click
  autoPauseShadowing: false, // 视频逐句停顿跟读
  highlightMode: 'all', // 页内荧光范围：all | learning
};

const SETTINGS_KEY = 'settings';
const SECRETS_KEY = 'secrets';
const VOCAB_KEY = 'vocab';
const USER_SITES_KEY = 'rvUserSites'; // 用户右键手动启用的站点（动态注册，持久生效）

function toContentSettings(settings) {
  return {
    translateSource: settings.translateSource,
    fontSize: settings.fontSize,
    bubbleDensity: settings.bubbleDensity === 'compact' ? 'compact' : 'full',
    sentenceDefault: settings.sentenceDefault,
    enableSelection: settings.enableSelection,
    hotkeysHint: settings.hotkeysHint,
    enableLLM: settings.enableLLM,
    ttsVoiceName: settings.ttsVoiceName || '',
    ttsRate: Number(settings.ttsRate) || 1,
    pageHighlight: settings.pageHighlight !== false,
    ytPauseOnLookup: settings.ytPauseOnLookup !== false,
    autoPronounceReview: !!settings.autoPronounceReview,
    readStatsEnabled: settings.readStatsEnabled !== false, // R15：默认开，关掉则 content 停止计时
    lookupTrigger: (settings.lookupTrigger === 'dblclick' || settings.lookupTrigger === 'alt-click') ? settings.lookupTrigger : 'click',
    autoPauseShadowing: !!settings.autoPauseShadowing,
    highlightMode: settings.highlightMode === 'learning' ? 'learning' : 'all',
  };
}

function safeHttpUrl(u) {
  try {
    const parsed = new URL(String(u || ''));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch (_) {}
  return '';
}

function isValidLlmBaseUrl(url) {
  const u = String(url || '').trim();
  if (!u) return true;
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') {
      const h = parsed.hostname;
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    }
    return false;
  } catch (_) {
    return false;
  }
}

// Chrome 153 起，扩展页发出的消息 sender.tab 也有值，
// 须用 sender.url 前缀区分「内容脚本」与「本扩展页面」。
function isContentScriptSender(sender) {
  try {
    return !!sender && !!sender.tab && typeof sender.url === 'string' &&
      sender.url.indexOf('chrome-extension://') !== 0;
  } catch (_) {
    return false;
  }
}

function isOurExtensionPage(sender) {
  try {
    return !!sender && typeof sender.url === 'string' &&
      sender.url.indexOf('chrome-extension://' + chrome.runtime.id + '/') === 0;
  } catch (_) {
    return false;
  }
}

const INTERVALS_MS = [
  1 * 24 * 3600 * 1000,
  2 * 24 * 3600 * 1000,
  4 * 24 * 3600 * 1000,
  7 * 24 * 3600 * 1000,
  15 * 24 * 3600 * 1000,
];

const LOOKUP_CACHE = new Map();
const LOOKUP_CACHE_MAX = 500;
// 1.8：缓存跨 SW 重启复用——MV3 SW 闲置即休眠，内存缓存随之蒸发；
// storage.session 在浏览器会话内持久（Chrome 112+），SW 一醒来异步回填。
// 内存 Map 始终是查询热路径的真相源，session 只是镜像；写入节流防抖。
const LOOKUP_CACHE_MIRROR = 'rvLookupCacheMirror';
let cacheMirrorTimer = null;
let cacheMirrorPending = false;

function cacheGet(key) {
  return LOOKUP_CACHE.get(key);
}
function cacheSet(key, val) {
  if (LOOKUP_CACHE.size >= LOOKUP_CACHE_MAX) {
    const first = LOOKUP_CACHE.keys().next().value;
    LOOKUP_CACHE.delete(first);
  }
  LOOKUP_CACHE.set(key, val);
  scheduleCacheMirror();
}
function scheduleCacheMirror() {
  if (cacheMirrorTimer) return;
  cacheMirrorTimer = setTimeout(function () {
    cacheMirrorTimer = null;
    if (!cacheMirrorPending) return;
    cacheMirrorPending = false;
    try {
      if (chrome.storage && chrome.storage.session) {
        chrome.storage.session.set({ [LOOKUP_CACHE_MIRROR]: Array.from(LOOKUP_CACHE.entries()) });
      }
    } catch (_) {}
  }, 5000);
  cacheMirrorPending = true;
}
(function restoreCacheMirror() {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    chrome.storage.session
      .get(LOOKUP_CACHE_MIRROR)
      .then(function (d) {
        const arr = d && d[LOOKUP_CACHE_MIRROR];
        if (!Array.isArray(arr)) return;
        for (let i = Math.max(0, arr.length - LOOKUP_CACHE_MAX); i < arr.length; i++) {
          const e = arr[i];
          if (Array.isArray(e) && e[0] && e[1]) LOOKUP_CACHE.set(e[0], e[1]);
        }
      })
      .catch(function () {});
  } catch (_) {}
})();

// 个人词库（1.4.35 单键化）：一词一键 `pd:<word>`，查询/沉淀都是 O(1) 单键读写。
// 旧版整包存 `personalDict`（每次查询全量读 2-3MB、沉淀整包写回），首次访问自动迁移拆键。
const PERSONAL_KEY = 'personalDict'; // 旧格式，仅迁移时读取
const PERSONAL_MAX = 10000;
let PD_MIGRATED = false;
let PD_MIGRATING = null;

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
    } catch (_) {} // 迁移失败静默：旧数据仍在原键，下次再试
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

async function rememberWord(word, result) {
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
    maybeEvictPersonal(existed);
  } catch (_) {}
}

// 超量惰性淘汰（罕见路径）：仅新增 pd:<word> 时累加 pdCount，超上限时全量扫一遍按 ts 淘汰最旧 10%
let PD_EVICTING = false;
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
      .filter(function (k) { return k.indexOf('pd:') === 0; })
      .sort(function (a, b) { return (all[a].ts || 0) - (all[b].ts || 0); });
    const evict = keys.slice(0, Math.ceil(PERSONAL_MAX / 10));
    if (evict.length) await chrome.storage.local.remove(evict);
    await chrome.storage.local.set({ pdCount: keys.length - evict.length });
    PD_EVICTING = false;
  } catch (_) {
    PD_EVICTING = false;
  }
}

// cacheGet/cacheSet/scheduleCacheMirror 定义见 LOOKUP_CACHE 处（1.8 起带 session 镜像）

function normalizeWord(w) {
  return String(w || '').trim().toLowerCase().replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

// 「译文=原词」校验：任何来源的 meaning 与原词相同都视为无效结果，
// 换下一来源，且不写入任何缓存。
function meaningEqualsWord(meaning, word) {
  const m = String(meaning || '').trim().toLowerCase();
  const w = String(word || '').trim().toLowerCase();
  return !!m && m === w;
}

// —— 本地大词典（ECDICT 精简版常用词，MIT License，见 README）——
// 查询第一优先级：离线秒出音标/词性/2~3 条中文义项。
// 加载模式照抄日语插件 loadLocalDict：fetch(chrome.runtime.getURL(...)) + Map 惰性加载，
// 失败降级为空 Map，不许报错冒泡。
let LOCAL_BIG_DICT = null;
let LOCAL_LEMMA_MAP = null;
let LOCAL_DICT_LOADING = null;
// 个人例句层（本地积累的例句，一词一句）：体积小，跟随常用层加载，首查即可用
let EXAMPLES = null;
// 通用例句（LLM 生成+判收，对准第一义项）：个人例句的兜底，同载同降级
let EXAMPLES_COMMON = null;
// 高频词搭配栏（[英文搭配, 中文对应] 数组）
let COLLOC_DICT = null;
// 词源栏（一句中文词源）
let ETYM_DICT = null;

function loadLocalDict() {
  if (LOCAL_BIG_DICT) return Promise.resolve(LOCAL_BIG_DICT);
  if (LOCAL_DICT_LOADING) return LOCAL_DICT_LOADING;
  // 冷启动并行化（1.4.35）：6 个文件全部同时 fetch，主词典就绪即查即答；
  // 附表并行收尾后一次挂上——总时长≈最慢单个（~130ms），不再串行累加（旧 ~250ms+）。
  // 各附表独立降级：任何一个失败只影响自己的附栏，绝不拖垮词典主链。
  LOCAL_DICT_LOADING = (async function () {
    const mainMap = new Map();
    const mainJob = (async function () {
      try {
        const res = await fetch(chrome.runtime.getURL('src/data/ecdict-common.json'));
        const data = await res.json();
        for (const e of (data.e || [])) {
          if (e && e.w && !mainMap.has(e.w)) mainMap.set(e.w, e);
        }
      } catch (_) {
        // 主文件缺失：返回空表，查询照旧走后续来源（与旧降级语义一致）
      }
    })();

    const lemmaJob = (async function () {
      try {
        const res2 = await fetch(chrome.runtime.getURL('src/data/lemma-map.json'));
        const obj = await res2.json();
        const lemmas = new Map();
        for (const k in obj) lemmas.set(k, obj[k]);
        return lemmas;
      } catch (_) {
        return new Map();
      }
    })();

    // 个人例句独立降级：加载失败只影响例句行，绝不拖垮词典
    const personalExJob = (async function () {
      try {
        const res3 = await fetch(chrome.runtime.getURL('src/data/examples-personal.json'));
        const data3 = await res3.json();
        const ex = new Map();
        for (const k in (data3.e || {})) ex.set(k, data3.e[k]);
        return ex;
      } catch (_) {
        return new Map();
      }
    })();

    // 通用例句（对准第一义项）同模式加载
    const commonExJob = (async function () {
      try {
        const res4 = await fetch(chrome.runtime.getURL('src/data/examples-common.json'));
        const data4 = await res4.json();
        const exc = new Map();
        for (const k in (data4.e || {})) exc.set(k, data4.e[k]);
        return exc;
      } catch (_) {
        return new Map();
      }
    })();

    // 高频词搭配栏（词+词的固定组合）同模式加载
    const collocJob = (async function () {
      try {
        const res5 = await fetch(chrome.runtime.getURL('src/data/collocations.json'));
        const data5 = await res5.json();
        const col = new Map();
        for (const k in (data5.e || {})) col.set(k, data5.e[k].c);
        return col;
      } catch (_) {
        return new Map();
      }
    })();

    // 词源栏（一句中文词源）同模式加载
    const etymJob = (async function () {
      try {
        const res6 = await fetch(chrome.runtime.getURL('src/data/etymology.json'));
        const data6 = await res6.json();
        const ety = new Map();
        for (const k in (data6.e || {})) ety.set(k, data6.e[k].ety);
        return ety;
      } catch (_) {
        return new Map();
      }
    })();

    await mainJob;
    LOCAL_BIG_DICT = mainMap; // 主词典先就绪：后续查询即可命中（附表未齐时附栏暂缺）
    const [lemma, personalEx, commonEx, colloc, etym] = await Promise.all([
      lemmaJob, personalExJob, commonExJob, collocJob, etymJob,
    ]);
    LOCAL_LEMMA_MAP = lemma;
    EXAMPLES = personalEx;
    EXAMPLES_COMMON = commonEx;
    COLLOC_DICT = colloc;
    ETYM_DICT = etym;
    return LOCAL_BIG_DICT;
  })();
  return LOCAL_DICT_LOADING;
}

// 本地大词典查询：优先查自身词条（being/means/living 等有独立义项的变形词显示自己的释义）；
// 自身没有词条的变形词（went/signaled）经 lemma-map 还原成原形再查。失败一律返回 null。
async function lookupLocalBig(word) {
  try {
    const map = await loadLocalDict();
    if (!map.size) return null;
    const w = normalizeWord(word);
    if (!w || /\s/.test(w)) return null;
    let entry = map.get(w) || null;
    let lemma = '';
    if (!entry) {
      const mapped = LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.get(w);
      if (mapped && map.get(mapped)) {
        lemma = mapped;
        entry = map.get(mapped);
      }
    }
    if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
    const meaning = entry.s.join('；');
    if (!meaning || meaningEqualsWord(meaning, w)) return null;
    // 变形词命中时提示原形（与页内小词表的 localDictHit 行为一致）；英美双音标（du=CMUdict 美音）
    const hint = lemma && lemma !== w ? '原形 ' + lemma : '';
    const phParts = [];
    if (entry.p) phParts.push('英 ' + entry.p);
    if (entry.du) phParts.push('美 ' + entry.du);
    if (hint) phParts.push(hint);
    const result = {
      word: lemma || w,
      phonetic: phParts.join(' · '),
      pos: entry.k || '',
      meaning: meaning,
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

// 词频徽章文本（annotate-freq.mjs 写入的 f/c/o 字段）：高频/中频/低频 + 语料排名 + 柯林斯星级 + 牛津3000
function freqChip(entry) {
  if (!entry) return '';
  const parts = [];
  const f = entry.f;
  if (f) parts.push((f <= 3000 ? '高频' : f <= 10000 ? '中频' : '低频') + ' #' + f);
  if (entry.c) parts.push('★'.repeat(entry.c));
  if (entry.o) parts.push('牛津3000');
  return parts.join(' · ');
}

// —— 词形变化表（build_inflection.mjs：常用层 7,747 词的不规则动词/比较级/复数家族）——
// 懒加载（火后不理，模式同 ENTITY_DICT），命中时气泡附「词形」行：went·gone·goes·going
let INFLECT_DICT = null;
let INFLECT_DICT_LOADING = null;

function loadInflectDict() {
  if (INFLECT_DICT) return Promise.resolve(INFLECT_DICT);
  if (INFLECT_DICT_LOADING) return INFLECT_DICT_LOADING;
  INFLECT_DICT_LOADING = (async function () {
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/inflection.json'));
      const data = await res.json();
      const map = new Map();
      for (const e of data.e || []) {
        if (e && e.w && Array.isArray(e.f) && e.f.length > 1) map.set(e.w, e.f);
      }
      INFLECT_DICT = map;
    } catch (_) {
      INFLECT_DICT = new Map(); // 数据缺失不影响查询
    }
    return INFLECT_DICT;
  })();
  return INFLECT_DICT_LOADING;
}

// 词形附加：只挂单词结果；变形词经屈折还原后 result.word 已是原形，正好展示原形的整个家族
function attachInflect(result) {
  if (!result || !INFLECT_DICT || !INFLECT_DICT.size) return result;
  const w = normalizeWord(result.word);
  if (!w || /\s/.test(w)) return result;
  const f = INFLECT_DICT.get(w);
  if (f && f.length > 1) result.inflect = f;
  return result;
}

// 附加例句：个人例句优先（"你在某篇读过"），通用例句兜底（对准第一义项的常见用法）；
// 内置层都没有时用按需整卡（enrichedDict，LLM 补卡）兜底；搭配/词源/defEn 同样内置层优先、LLM 补缺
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

// —— 短语词典（ECDICT 多词条目精选：短语动词/功能性短语，约 9 千条）——
// 划选整串短语时第一优先：离线返回词组释义；未命中照旧走 LLM/在线。
// 加载模式与 loadLocalDict 相同：fetch + Map 惰性加载，失败降级为空 Map，不报错冒泡。
let LOCAL_PHRASES = null;
let LOCAL_PHRASES_LOADING = null;

function loadPhraseDict() {
  if (LOCAL_PHRASES) return Promise.resolve(LOCAL_PHRASES);
  if (LOCAL_PHRASES_LOADING) return LOCAL_PHRASES_LOADING;
  LOCAL_PHRASES_LOADING = (async function () {
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/ecdict-phrases.json'));
      const data = await res.json();
      const map = new Map();
      for (const e of data.e || []) {
        if (e && e.w && !map.has(e.w)) map.set(e.w, e);
      }
      LOCAL_PHRASES = map;
    } catch (_) {
      LOCAL_PHRASES = new Map(); // 数据缺失不影响在线流程
    }
    return LOCAL_PHRASES;
  })();
  return LOCAL_PHRASES_LOADING;
}

// 短语查询：归一化（小写、压缩空白、去首尾标点）后整串匹配；失败一律返回 null。
async function lookupPhraseDict(word) {
  try {
    const map = await loadPhraseDict();
    if (!map.size) return null;
    const w = normalizeWord(word).replace(/\s+/g, ' ');
    if (!w || !/\s/.test(w)) return null;
    const entry = map.get(w);
    if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
    const meaning = entry.s.join('；');
    if (!meaning || meaningEqualsWord(meaning, w)) return null;
    return {
      word: w,
      phonetic: '',
      pos: entry.k || '',
      meaning: meaning,
      defEn: '',
      source: 'ecdict',
    };
  } catch (_) {
    return null;
  }
}

// —— 全量词典（ECDICT 全量低频词，懒加载）——
// 常用层（ecdict-common）未命中才拉起：火后不理，本次查询照旧走后续来源，
// 加载完成后常驻 SW，之后生僻词离线秒出。加载失败降级为空 Map，不报错冒泡。
// 加载模式与 loadPhraseDict 相同；词条 w 允许是数组（本词 + exchange 生成的屈折别名）。
let EXT_DICT = null;
let EXT_LEMMA = null;
let EXT_DICT_LOADING = null;

function loadExtDict() {
  if (EXT_DICT) return Promise.resolve(EXT_DICT);
  if (EXT_DICT_LOADING) return EXT_DICT_LOADING;
  EXT_DICT_LOADING = (async function () {
    try {
      // 开源版将全量词典拆为两文件（单文件超 GitHub 推送上限），合并加载
      const res = await fetch(chrome.runtime.getURL('src/data/ecdict-full.json'));
      const data = await res.json();
      let extraEntries = [];
      try {
        const resB = await fetch(chrome.runtime.getURL('src/data/ecdict-full-2.json'));
        const dataB = await resB.json();
        extraEntries = dataB.e || [];
      } catch (_) { extraEntries = []; }
      const map = new Map();
      for (const e of (data.e || []).concat(extraEntries)) {
        const keys = Array.isArray(e.w) ? e.w : [e.w];
        for (const key of keys) {
          if (key && !map.has(key)) map.set(key, e);
        }
      }
      EXT_DICT = map;
      // 全量层屈折还原（任务5 补全）：变形词→原形，体量小随全量层同载，独立降级。
      // 1.7 起文件带元信息壳（{generated,note,m:{...}}），兼容旧版裸映射两种格式
      try {
        const res2 = await fetch(chrome.runtime.getURL('src/data/lemma-full.json'));
        const obj2 = await res2.json();
        const src = obj2 && obj2.m && typeof obj2.m === 'object' ? obj2.m : obj2;
        const m = new Map();
        if (src && typeof src === 'object') for (const k in src) m.set(k, src[k]);
        EXT_LEMMA = m;
      } catch (_) {
        EXT_LEMMA = new Map();
      }
    } catch (_) {
      EXT_DICT = new Map(); // 数据缺失不影响在线流程
    }
    return EXT_DICT;
  })();
  return EXT_DICT_LOADING;
}

// 全量词典查询：仅单词；变形词未命中时经 EXT_LEMMA 还原原形再查（与常用层 lemma-map 同模式）；
// 失败一律返回 null（守卫与 lookupLocalBig 相同）。
function lookupFullDict(word) {
  if (!EXT_DICT || !EXT_DICT.size) return null;
  const w = normalizeWord(word);
  if (!w || /\s/.test(w)) return null;
  let entry = EXT_DICT.get(w) || null;
  let lemma = '';
  if (!entry) {
    const mapped =
      (EXT_LEMMA && EXT_LEMMA.size && EXT_LEMMA.get(w)) ||
      (LOCAL_LEMMA_MAP && LOCAL_LEMMA_MAP.size && LOCAL_LEMMA_MAP.get(w)) || // 1.7：全量层缺映射时回落常用层 lemma-map（was→be 等不规则形）
      '';
    if (mapped) {
      lemma = mapped;
      entry = EXT_DICT.get(mapped) || null;
    }
  }
  if (!entry || !Array.isArray(entry.s) || !entry.s.length) return null;
  const meaning = entry.s.join('；');
  if (!meaning || meaningEqualsWord(meaning, w)) return null;
  const hint = lemma && lemma !== w ? '原形 ' + lemma : '';
  return {
    word: lemma || w,
    phonetic: [entry.p || '', hint].filter(Boolean).join(' · '),
    pos: entry.k || '',
    meaning: meaning,
    defEn: '',
    source: 'ecdict-full',
  };
}

// —— 新闻专名实体层（Wikidata：enwiki∩zhwiki 实体 → 中文标准译名 + 身份注释）——
// 常用/全量层未命中才拉起（火后不理，模式同 EXT_DICT），失败降级为空 Map。
// 两个用途：① 词典命中时附 entity 注释行（对标日语插件 etymon）；② 各本地层全部
// 未命中时实体卡直接作结果（source='entity'），知名专名不再等网络。
let ENTITY_DICT = null;
let ENTITY_DICT_LOADING = null;

function loadEntityDict() {
  if (ENTITY_DICT) return Promise.resolve(ENTITY_DICT);
  if (ENTITY_DICT_LOADING) return ENTITY_DICT_LOADING;
  ENTITY_DICT_LOADING = (async function () {
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/entity.json'));
      const data = await res.json();
      const map = new Map();
      for (const e of data.e || []) {
        const keys = Array.isArray(e.w) ? e.w : [e.w];
        for (const key of keys) {
          if (key && !map.has(key)) map.set(key, e);
        }
      }
      ENTITY_DICT = map;
    } catch (_) {
      ENTITY_DICT = new Map(); // 数据缺失不影响在线流程
    }
    return ENTITY_DICT;
  })();
  return ENTITY_DICT_LOADING;
}

// 实体查询：整串匹配（支持多词专名如 jerome powell / federal reserve，键见 extend-entity-multi.mjs）
// + 单词 lemma-map 原形回落；返回 {zh, note} 或 null。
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

// 词典命中时附实体注释行（释义照旧，气泡下方多一行标准译名+身份）
function attachEntity(result, word) {
  if (!ENTITY_DICT || !ENTITY_DICT.size) return result;
  const hit = lookupEntityDict(word);
  if (hit) result.entity = hit.note ? hit.zh + '（' + hit.note + '）' : hit.zh;
  return result;
}

// —— 财经术语专表（财经新闻阅读场景，多词术语为主）——
// 懒加载（火后不理，模式同 ENTITY_DICT），失败降级为空 Map。
// 多词短语在短语词典未命中后、单词在实体卡之前直接作结果（source='finance'）。
let FINANCE_DICT = null;
let FINANCE_DICT_LOADING = null;

function loadFinanceDict() {
  if (FINANCE_DICT) return Promise.resolve(FINANCE_DICT);
  if (FINANCE_DICT_LOADING) return FINANCE_DICT_LOADING;
  FINANCE_DICT_LOADING = (async function () {
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/finance.json'));
      const data = await res.json();
      const map = new Map();
      for (const e of data.e || []) {
        const keys = Array.isArray(e.w) ? e.w : [e.w];
        for (const key of keys) {
          if (key && !map.has(key)) map.set(String(key).toLowerCase(), e);
        }
      }
      FINANCE_DICT = map;
    } catch (_) {
      FINANCE_DICT = new Map(); // 数据缺失不影响在线流程
    }
    return FINANCE_DICT;
  })();
  return FINANCE_DICT_LOADING;
}

// 财经术语查询：归一化后整串匹配；失败一律返回 null。
function lookupFinanceDict(word) {
  if (!FINANCE_DICT || !FINANCE_DICT.size) return null;
  const w = normalizeWord(word).replace(/\s+/g, ' ').toLowerCase();
  if (!w) return null;
  const hit = FINANCE_DICT.get(w);
  if (!hit || !hit.zh) return null;
  const senses = [hit.note ? hit.zh + '（' + hit.note + '）' : hit.zh];
  if (hit.plain) senses.push('白话：' + hit.plain); // 大白话解释（enrich-finance 灌入），气泡里作第二行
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

// —— 按需整卡（内容侧2）：收藏的低频词由 LLM 补齐 defEn/例句/搭配/词源 ——
// 全量层 33 万词只有音标+词性+义项，恰是最需要帮助的生僻词信息最少。
// 策略：不为长尾词做全量外包，只对用户收藏的词补卡；结果缓存进 storage.local `enrichedDict`，
// 下次查询 attachExample 自动并入（内置层字段优先，LLM 只补缺）。单键存储、SW 常驻内存，
// 写入 O(1)，不做个人词库那种整包读写。
const ENRICHED_KEY = 'enrichedDict';
let ENRICHED = null;
let ENRICHED_LOADING = null;

function loadEnriched() {
  if (ENRICHED) return Promise.resolve(ENRICHED);
  if (ENRICHED_LOADING) return ENRICHED_LOADING;
  ENRICHED_LOADING = (async function () {
    try {
      const data = await chrome.storage.local.get(ENRICHED_KEY);
      const obj = (data && data[ENRICHED_KEY]) || {};
      const m = new Map();
      for (const k in obj) m.set(k, obj[k]);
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
    const obj = {};
    for (const [k, v] of ENRICHED) obj[k] = v;
    await chrome.storage.local.set({ [ENRICHED_KEY]: obj });
  } catch (_) {}
}

function canLLM(settings) {
  if (!settings || !settings.enableLLM) return false;
  const base = String(settings.llmBaseUrl || '').trim();
  if (!base) return false;
  try {
    const h = new URL(base).hostname;
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return true;
  } catch (_) {
    return false;
  }
  return !!settings.llmApiKey;
}

async function llmEnrichWord(word, sentence, settings) {
  const base = (settings.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
  const res = await capped(function (signal) {
    return fetch(base + '/chat/completions', {
      method: 'POST',
      headers: headers,
      ...(signal ? { signal: signal } : {}),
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
  }, 30000); // 1.7：本机模型冷启动可能 20s+，30s 封顶防挂起
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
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
    colloc: colloc,
    etym: str(parsed.etym, 120),
  };
}

// 收藏后异步补卡（火后不理）：内置例句/搭配/词源齐备的词不花钱；7 天内补过的不重试
async function enrichIfThin(word, sentence, settings) {
  try {
    const w = normalizeWord(word);
    if (!w || /\s/.test(w) || !canLLM(settings)) return;
    if (!EXAMPLES) await loadLocalDict();
    const probe = attachExample({ word: w, defEn: '' });
    const hasAll = !!probe.example && !!probe.colloc && !!probe.etym && !!probe.defEn;
    if (hasAll) return;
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
  } catch (_) {} // 补卡失败完全静默：不影响收藏主流程
}

// —— 同反义层（build-synonym.mjs：WordNet 3.1，常用层 23,569 词）——
// 懒加载（火后不理，模式同 INFLECT_DICT），词典命中时气泡附「同反」行
let SYNONYM_DICT = null;
let SYNONYM_DICT_LOADING = null;

function loadSynonymDict() {
  if (SYNONYM_DICT) return Promise.resolve(SYNONYM_DICT);
  if (SYNONYM_DICT_LOADING) return SYNONYM_DICT_LOADING;
  SYNONYM_DICT_LOADING = (async function () {
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/synonym.json'));
      const data = await res.json();
      const map = new Map();
      for (const k in (data.e || {})) {
        const v = data.e[k];
        if (v && ((v.syn && v.syn.length) || (v.ant && v.ant.length))) map.set(k, v);
      }
      SYNONYM_DICT = map;
    } catch (_) {
      SYNONYM_DICT = new Map(); // 数据缺失不影响查询
    }
    return SYNONYM_DICT;
  })();
  return SYNONYM_DICT_LOADING;
}

// 同反义附加：只挂单词结果；syn ≤4、ant ≤3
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

// —— R38 混淆词对比：syn 列表内两两比对 + 离线释义聚合 ——

// 两词编辑距离（Levenshtein DP，短词专用：syn 列表 ≤4 词、每词 ≤40 字符，O(mn) 可忽略）。
function editDistance(a, b) {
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

// 混淆词条目组：syn 词名列表逐词离线取释义（lookupLocalBig，可注入便于单测），组
// [{word, meaning(截120), rel}]——rel 口径：与原词编辑距离 ≤2 =「形近」（adapt/adopt 类），
// 否则「义近」。自身/空串跳过、至多 4 条（syn 截 4 上限内）、lookup 落空或抛错跳过该词；
// 任何异常返回 []。GET_WORD_EXTRAS 返回体加键（无锁定，前端 conf 空数组不渲染）。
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

// —— 「本句义」语境消歧（1.4.35，②）：LLM 从候选义项中挑出本句含义 ——
// 词典命中秒出首答后，content 对多义词异步发 CONTEXT_SENSE；不阻塞主查询，失败静默。
const CTX_CACHE = new Map();
const CTX_CACHE_MAX = 200;

async function llmContextSense(word, sentence, senses, settings) {
  const base = (settings.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
  const list = (senses || []).slice(0, 8).map(function (s, i) { return (i + 1) + '. ' + String(s).slice(0, 40); }).join('\n');
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({
      model: settings.llmModel || 'gpt-4o-mini',
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content: '你是英语助教。给定英文句子和词典义项列表（带编号），判断目标词在本句中的含义。只输出 JSON：{"idx":编号数字,"meaning":"结合本句的中文释义，不超过20字"}',
        },
        { role: 'user', content: 'word: ' + word + '\nsentence: ' + String(sentence || '').slice(0, 300) + '\nsenses:\n' + list },
      ],
    }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
  const meaning = parsed && typeof parsed.meaning === 'string' ? parsed.meaning.trim().slice(0, 30) : '';
  if (!meaning || meaningEqualsWord(meaning, word)) throw new Error('无效结果');
  return { idx: Number(parsed.idx) || 0, meaning: meaning };
}

async function getSettings() {
  const sync = await chrome.storage.sync.get(SETTINGS_KEY);
  const local = await chrome.storage.local.get(SECRETS_KEY);
  return Object.assign({}, DEFAULT_SETTINGS, sync[SETTINGS_KEY] || {}, local[SECRETS_KEY] || {});
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = Object.assign({}, current, patch || {});
  const syncPayload = Object.assign({}, next);
  delete syncPayload.llmApiKey;
  await chrome.storage.sync.set({ [SETTINGS_KEY]: syncPayload });
  await chrome.storage.local.set({ [SECRETS_KEY]: { llmApiKey: next.llmApiKey || '' } });
  return next;
}

async function getVocab() {
  const data = await chrome.storage.local.get(VOCAB_KEY);
  return Array.isArray(data[VOCAB_KEY]) ? data[VOCAB_KEY] : [];
}

async function saveVocab(list) {
  await chrome.storage.local.set({ [VOCAB_KEY]: list });
  return list;
}

async function upsertWord(entry) {
  // R123（R105-O1 留档兑现）：空词条守卫——normalizeWord 后为空的 entry（null/缺 word/
  // 空白/纯标点）不创建不写库；可达性=零生产发送方（合法链路恒带非空 word；SAVE_WORD
  // 单调用点 msg.entry||{}），畸形消息直接打 SW 属理论面——旧行为会走创建分支产生
  // word:'' junk 词条。返回 { item: null, created: false } 与 SAVE_WORD 解构兼容
  //（created=false 走「已存在幂等」语义；enrichIfThin 已有空词自防）。
  if (!normalizeWord(entry && entry.word)) return { item: null, created: false };
  const list = await getVocab();
  const key = normalizeWord(entry.word);
  const now = Date.now();
  const existing = list.find(function (x) {
    return normalizeWord(x.word) === key;
  });

  if (existing) {
    existing.savedCount = (existing.savedCount || 1) + 1;
    existing.updatedAt = now;
    // 选义项收藏（forceMeaning）：用户明确挑了义项，无条件覆盖；常规收藏仍取更长释义
    if (entry.forceMeaning && entry.meaning) {
      existing.meaning = entry.meaning;
    } else if (entry.meaning && (!existing.meaning || existing.meaning.length < entry.meaning.length)) {
      existing.meaning = entry.meaning;
    }
    if (entry.phonetic) existing.phonetic = entry.phonetic;
    if (entry.pos) existing.pos = entry.pos;
    if (entry.defEn) existing.defEn = entry.defEn;
    if (entry.sentence) {
      const bag = [entry.sentence, existing.sentence].concat(existing.sentences || []).filter(Boolean);
      existing.sentences = bag.filter(function (s, i) { return bag.indexOf(s) === i; }).slice(0, 5);
      existing.sentence = entry.sentence;
    }
    if (entry.title) existing.title = String(entry.title).slice(0, 300);
    if (entry.url) existing.url = safeHttpUrl(entry.url);
    await saveVocab(list);
    return { item: existing, created: false };
  }

  const item = {
    id: 'w_' + now + '_' + Math.random().toString(36).slice(2, 8),
    word: String(entry.word || '').slice(0, 80),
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
  list.unshift(item);
  await saveVocab(list);
  return { item: item, created: true };
}

async function findWord(word) {
  const key = normalizeWord(word);
  const list = await getVocab();
  return list.find(function (x) {
    return normalizeWord(x.word) === key;
  }) || null;
}

// R14 FSRS-lite：ease 因子（默认 2.5），间隔 = 阶段基准 × (ease / 2.5)。
// 评分微调：again −0.20 / hard −0.10 / good ±0 / easy +0.10，夹取 [1.3, 3.0]。
// 与 lib/srs.js 保持同逻辑（两处同步维护）；ease=2.5 与旧行为一致，旧数据无字段按 2.5 兼容。
const EASE_MIN = 1.3;
const EASE_MAX = 3.0;
const EASE_DELTA = { again: -0.2, hard: -0.1, good: 0, easy: 0.1 };
const GRADE_HISTORY_MAX = 200; // R15：单词条评分历史上限（超出丢最旧）
function clampEase(e) {
  // 两位小数舍入：防 0.2 步进的浮点漂移（与 lib/srs.js 同口径）
  return Math.round(Math.min(EASE_MAX, Math.max(EASE_MIN, e)) * 100) / 100;
}
function easeOf(item) {
  const e = Number(item && item.ease);
  return Number.isFinite(e) && e > 0 ? e : 2.5;
}

function nextDue(stage, now, ease, scale) {
  const s = Math.max(0, Math.min(stage, INTERVALS_MS.length - 1));
  // R17：scale = 用户间隔倍率（fsrsIntervalScale，0.5–2.0，缺省 1；非法值钳回区间）
  let sc = Number(scale);
  if (!Number.isFinite(sc) || sc <= 0) sc = 1;
  sc = Math.min(2, Math.max(0.5, sc));
  const f = (clampEase(Number(ease) || 2.5) / 2.5) * sc;
  // 整日量化（与 lib/srs.js 同口径）：ease=2.5 且 scale=1 时与旧版 now + INTERVALS_MS[s] 一致
  const days = Math.max(1, Math.round((INTERVALS_MS[s] * f) / (24 * 3600 * 1000)));
  return now + days * 24 * 3600 * 1000;
}

function applyReview(item, grade, now, scale) {
  now = now || Date.now();
  const stage = Number(item.stage || 0);
  const MAX_STAGE = INTERVALS_MS.length - 1;
  let nextStage = stage;
  let lapses = item.lapses || 0;
  let graduated = !!item.graduated;
  const reviews = (item.reviews || 0) + 1;
  const ease0 = clampEase(easeOf(item)); // 评分前 ease：决定本次间隔
  const nextEase = clampEase(ease0 + (EASE_DELTA[grade] || 0)); // 存储 ease：影响下次
  // R15 复习记忆矩阵：gradeHistory 追加 {t, g}（上限 200 条，超出丢最旧），
  // 侧栏概览「复习结果分布」（again/hard/good/easy 历史累计）从这里统计。
  // 旧数据无字段自动兼容（首次评分时创建）。
  const gradeHistory = Array.isArray(item.gradeHistory) ? item.gradeHistory.slice() : [];
  gradeHistory.push({ t: now, g: String(grade || 'good') });
  if (gradeHistory.length > GRADE_HISTORY_MAX) gradeHistory.splice(0, gradeHistory.length - GRADE_HISTORY_MAX);

  if (grade === 'again') {
    // 毕业词答错：打回第 0 阶重新爬（毕业机制 1.4.35）
    nextStage = 0;
    lapses += 1;
    graduated = false;
  } else if (grade === 'hard') {
    // 在顶阶选 hard = 仍有不稳，留在顶阶按 15 天滚动，不毕业
    nextStage = Math.max(0, stage);
  } else if (grade === 'good') {
    nextStage = Math.min(stage + 1, MAX_STAGE);
    if (stage >= MAX_STAGE) graduated = true; // 顶阶评 good → 毕业，退出常规复习队列
  } else if (grade === 'easy') {
    nextStage = Math.min(stage + 2, MAX_STAGE);
    if (stage >= MAX_STAGE - 1) graduated = true; // 接近顶阶评 easy 也算足够牢
  }

  // R25：again 打回时清除 Anki 推送记录（记不牢 → 推送标记复位，侧栏「已推」小标消失可重推）；
  // 其他评分透传原值。无 ankiedAt 的词条输出 undefined（chrome.storage 序列化时自动丢弃该键）。
  const nextAnkiedAt = grade === 'again' ? undefined : (item.ankiedAt || undefined);

  return Object.assign({}, item, {
    stage: nextStage,
    reviews: reviews,
    lapses: lapses,
    graduated: graduated,
    ease: nextEase,
    gradeHistory: gradeHistory, // R15：评分历史（记忆矩阵统计）
    ankiedAt: nextAnkiedAt, // R25：Anki 推送记录（again 复位）
    graduatedAt: graduated ? now : (item.graduatedAt || undefined),
    dueAt: nextDue(nextStage, now, ease0, scale), // R14：按评分前 ease 缩放；R17：叠加用户间隔倍率
    lastReviewAt: now,
  });
}

function isDue(item, now) {
  now = now || Date.now();
  if (item.graduated) return false; // 已毕业：退出常规队列（again 会打回）
  return !item.dueAt || item.dueAt <= now;
}

function filterDue(list, now) {
  return list.filter(function (x) { return isDue(x, now); });
}

function cleanWord(w) {
  return String(w || '').trim().replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

function posAbbr(pos) {
  const key = String(pos || '').toLowerCase();
  // Google 按 tl=zh-CN 返回的词性可能是中文（名词/动词/…），一并映射成缩写
  const map = {
    noun: 'n.', verb: 'v.', adjective: 'adj.', adverb: 'adv.',
    preposition: 'prep.', conjunction: 'conj.', pronoun: 'pron.',
    interjection: 'int.', exclamation: 'int.', numeral: 'num.',
    '名词': 'n.', '动词': 'v.', '形容词': 'adj.', '副词': 'adv.',
    '介词': 'prep.', '连词': 'conj.', '代词': 'pron.',
    '感叹词': 'int.', '数词': 'num.', '缩写': 'abbr.', '短语': 'phr.',
  };
  return map[key] || key;
}

async function googleTranslate(text, signal) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&dt=bd&dj=1&q=' + encodeURIComponent(String(text || '').slice(0, 1800));
  const res = await fetch(url, signal ? { method: 'GET', signal: signal } : { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  let translation = '';
  if (Array.isArray(data.sentences)) {
    translation = data.sentences.map(function (s) { return s.trans || ''; }).join('');
  }
  // 解析词典段（dt=bd）：词性缩写 + 多个中文释义（最多 3 个）+ 音标（如有）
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
  return { translation: translation, phonetic: phonetic, pos: pos, meaning: meaning };
}

async function myMemoryTranslate(text, signal) {
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=en|zh-CN';
  const res = await fetch(url, signal ? { method: 'GET', signal: signal } : { method: 'GET' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const t = data && data.responseData && data.responseData.translatedText;
  if (!t || /MYMEMORY WARNING|INVALID/i.test(t)) throw new Error('mymemory 无效响应');
  return t;
}

/**
 * Chrome 词典接口（clients5）：国内网络直连可用，CORS 全开放。
 * 纯译文，作为 google 主源挂起/不可达时的中继源。
 */
async function clients5Translate(text, signal) {
  const url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN&q=' + encodeURIComponent(String(text || '').slice(0, 1800));
  const res = await fetch(url, signal ? { method: 'GET', signal: signal } : { method: 'GET' });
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

// 单个请求封顶：超时按失败处理并主动 abort 底层 fetch + 清理定时器，避免挂起连接泄漏
function capped(promiseOrFn, ms) {
  const ac = (typeof AbortController === 'function' && typeof promiseOrFn === 'function')
    ? new AbortController()
    : null;
  let timer = null;
  const work = typeof promiseOrFn === 'function'
    ? Promise.resolve().then(function () { return promiseOrFn(ac ? ac.signal : undefined); })
    : promiseOrFn;
  const timeout = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      if (ac) { try { ac.abort(); } catch (_) {} }
      reject(new Error(ms + 'ms 超时'));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(function () {
    if (timer) { clearTimeout(timer); timer = null; }
  });
}

// 首个成功即返回：任一源成功立刻采用（不陪其他源慢失败）；全部失败返回 null（附各源错误）
function raceSuccess(jobs) {
  return new Promise(function (resolve) {
    let pending = jobs.length;
    let done = false;
    const errors = [];
    if (!pending) { resolve(null); return; }
    jobs.forEach(function (j) {
      j.promise.then(
        function (text) {
          if (done) return;
          if (!text) { errors.push(j.src + ': 空结果'); }
          else {
            done = true;
            const out = (typeof text === 'object') ? text : { text: text };
            out.src = j.src;
            resolve(out);
            return;
          }
          pending -= 1;
          if (pending === 0) { done = true; resolve({ errors: errors }); }
        },
        function (err) {
          if (done) return;
          errors.push(j.src + ': ' + String((err && err.message) || err));
          pending -= 1;
          if (pending === 0) { done = true; resolve({ errors: errors }); }
        }
      );
    });
  });
}

async function llmExplain(word, sentence, settings) {
  const base = (settings.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
  const res = await capped(function (signal) {
    return fetch(base + '/chat/completions', {
      method: 'POST',
      headers: headers,
      ...(signal ? { signal: signal } : {}),
      body: JSON.stringify({
        model: settings.llmModel || 'gpt-4o-mini',
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: '你是英语新闻助教。根据给出的英文句子解释目标词。只输出 JSON：{"meaning":"中文核心义（短）","pos":"词性","defEn":"简短英文释义"}',
          },
          { role: 'user', content: 'word: ' + word + '\nsentence: ' + sentence },
        ],
      }),
    });
  }, 20000); // 1.7：LLM 补查 20s 封顶（调用方 content 层已有 12s 竞速，这里兜住 SW 内部链路）
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  try {
    return JSON.parse(raw.replace(/```json|```/g, '').trim());
  } catch (_) {
    return { meaning: raw.slice(0, 80) };
  }
}

// R31：llmTranslateSentence 增可选 context（前一段原文）——拼入 user prompt 做上下文消歧
//（代词指代/术语一致性）；在线源不消费 context（translateSentence 只传给 LLM 路径）。
// context 截 2000 字防御式封顶；空/非字符串与旧版逐字节一致。
async function llmTranslateSentence(text, settings, context) {
  const base = (settings.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
  const ctx = String(context || '').trim().slice(0, 2000);
  const userContent = ctx
    ? '上一段原文（仅供理解上下文消歧，不要翻译这一段）：\n' + ctx + '\n\n待翻译句子：\n' + text
    : text;
  const res = await capped(function (signal) {
    return fetch(base + '/chat/completions', {
      method: 'POST',
      headers: headers,
      ...(signal ? { signal: signal } : {}),
      body: JSON.stringify({
        model: settings.llmModel || 'qwen3.5:9b',
        temperature: 0.2,
        messages: [
          { role: 'system', content: '把用户给出的英文新闻句子翻译成流畅中文。只输出译文，不要解释。' },
          { role: 'user', content: userContent },
        ],
      }),
    });
  }, 25000); // 1.7：整句 LLM 翻译 25s 封顶
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  return ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '').trim();
}

async function translateWord(word, settings, sentence) {
  settings = settings || {};
  sentence = sentence || '';
  const w = cleanWord(word);
  const source = settings.translateSource || 'auto';
  const llmEnabled = canLLM(settings);
  // 非 LLM 路径（google / clients5 / mymemory）结果与句上下文无关，缓存键去掉 sentence 提升跨句命中率
  const useSentenceInKey = llmEnabled || source === 'localLLM';
  const ckey = w.toLowerCase() + '|' + source + '|' + (useSentenceInKey ? String(sentence || '').slice(0, 80) : '');
  const hit = cacheGet(ckey);
  if (hit) return hit;
  const results = {
    word: w,
    phonetic: '',
    pos: '',
    meaning: '',
    defEn: '',
    sentenceZh: '',
    source: '',
    errors: [],
  };

  // 本地大词典已在 LOOKUP 入口优先查询（离线第一优先）；
  // 走到这里的就是词典/个人词库都没有的词，进 LLM/网络流程。
  if (source === 'localOnly') return results;

  // ★ 长选区（整句/段落，判据与 content 划选 mode='selection' 一致：词数>6 或长度>60）：
  //   转整句翻译链路——联网与单词共用 Google/clients5/MyMemory，断网或在线源全挂时
  //   落到本机模型整句翻译。避免把整句塞进「解释目标词」提示词（模型只会抠第一个词）。
  const selWords = w.split(/\s+/).filter(Boolean).length;
  if (selWords > 6 || w.length > 60) {
    const out = await translateSentence(w, settings);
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
    // 空结果不进内存缓存：查询失败的整句在 SW 存活期间重试应走真网络
    if (mapped.meaning) cacheSet(ckey, mapped);
    return mapped;
  }

  // localLLM 模式保持原语义：本地词典之后直接问 LLM，不碰任何在线源
  if (source === 'localLLM') {
    if (llmEnabled) {
      try {
        const llm = await llmExplain(w, sentence || w, settings);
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
    // 空结果（含「译文=原词」被剔除后为空）不进内存缓存
    if (results.meaning) cacheSet(ckey, results);
    return results;
  }

  // ③ 在线翻译：Google（最长等 1.5 秒）与 clients5（国内直连，3 秒封顶）并行发出，
  // 首个成功即返回；MyMemory 延迟 1 秒后加入同一竞速（1.4.35：不再等前两个源全部失败才串行启动，
  // 最坏路径 ~8-10s → ~5s；1 秒延迟保住 Google/clients5 的质量优先级）。
  // 各源结果先过「译文=原词」校验：无效视为该源失败，raceSuccess 自动换下一来源。
  // 断网（navigator.onLine === false）时整段跳过，直接落到下面的本机模型。
  if (navigator.onLine) {
    const netJobs = [];
    if (source !== 'mymemory') {
      netJobs.push({
        src: 'google',
        promise: capped(function (signal) { return googleTranslate(w, signal); }, 1500).then(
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
        promise: capped(function (signal) { return clients5Translate(w, signal); }, 3000).then(
          (text) => {
            if (meaningEqualsWord(text, w)) throw new Error('clients5 结果无效');
            return { text: text, phonetic: '', pos: '', meaning: '' };
          },
          (err) => { throw err; }
        ),
      });
      netJobs.push({
        src: 'mymemory',
        promise: new Promise(function (resolve, reject) {
          setTimeout(function () {
            capped(function (signal) { return myMemoryTranslate(w, signal); }, 4000).then(resolve, reject);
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
      // 1.8：在线竞速全败时把各源错误带出去（原实现丢弃，气泡上「查询失败」无诊断线索）
      for (const e of won.errors) results.errors.push(e);
    }

    // MyMemory 兜底仅剩非 auto 源走到这里（auto 已在竞速里）
    if (!results.meaning && source !== 'google' && source !== 'auto') {
      try {
        const m = await capped(function (signal) { return myMemoryTranslate(w, signal); }, 5000);
        if (m && !meaningEqualsWord(m, w)) {
          results.meaning = results.meaning || m;
          results.source = results.source ? results.source + '+mymemory' : 'mymemory';
        }
      } catch (e) {
        results.errors.push('mymemory: ' + (e.message || e));
      }
    }
  }

  // ④ 本机模型最后兜底：联网时在线源全部失败才轮到；断网时短路直达这里
  if (llmEnabled && !results.meaning) {
    try {
      const llm = await llmExplain(w, sentence || w, settings);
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

  // 空结果不进内存缓存：查询失败的词在 SW 存活期间重试应走真网络
  if (results.meaning) cacheSet(ckey, results);
  return results;
}

async function translateSentence(text, settings, context) {
  settings = settings || {};
  const q = String(text || '').trim();
  const out = { text: '', source: '', errors: [] };
  if (!q) return out;
  const source = settings.translateSource || 'auto';
  if (source === 'localOnly') {
    out.errors.push('localOnly 不支持整句翻译');
    return out;
  }

  // LLM 兜底与 translateWord 共用 canLLM(settings)（校验 enableLLM + llmBaseUrl + 本机免 Key 或已填 Key）
  const llmEnabled = canLLM(settings);

  // Google（1.5 秒封顶）与 clients5（3 秒封顶）并行发出，首个成功即返回；
  // MyMemory 延迟 1 秒加入同一竞速（1.4.35，最坏 ~8-10s → ~5s）；
  // 断网（navigator.onLine === false）时整段跳过，直接落到下面的本机模型。
  if (navigator.onLine) {
    const netJobs = [];
    if (source !== 'mymemory') {
      netJobs.push({
        src: 'google',
        promise: capped(function (signal) { return googleTranslate(q, signal); }, 1500).then(
          (g) => {
            if (!g.translation) throw new Error('google 空结果');
            return { text: g.translation };
          },
          (err) => { throw err; }
        ),
      });
    }
    if (source === 'auto') {
      netJobs.push({
        src: 'clients5',
        promise: capped(function (signal) { return clients5Translate(q, signal); }, 3000).then(
          (text) => ({ text: text }),
          (err) => { throw err; }
        ),
      });
      netJobs.push({
        src: 'mymemory',
        promise: new Promise(function (resolve, reject) {
          setTimeout(function () {
            capped(function (signal) { return myMemoryTranslate(q, signal); }, 4000).then(resolve, reject);
          }, 1000);
        }),
      });
    }
    const won = netJobs.length ? await raceSuccess(netJobs) : null;
    if (won && won.src) {
      out.text = won.text;
      out.source = won.src;
    } else if (won && Array.isArray(won.errors)) {
      // 1.8：整句竞速全败同样带出各源错误
      for (const e of won.errors) out.errors.push(e);
    }

    // MyMemory 兜底仅剩非 auto 源走到这里（auto 已在竞速里）
    if (!out.text && source !== 'google' && source !== 'auto') {
      try {
        const m = await capped(function (signal) { return myMemoryTranslate(q, signal); }, 5000);
        if (m) {
          out.text = m;
          out.source = 'mymemory';
        }
      } catch (e) {
        out.errors.push('mymemory: ' + (e.message || e));
      }
    }
  }

  // LLM 最后兜底：联网时在线源全部失败才轮到；断网时短路直达这里。
  // R31：context（可选，前一段原文）只在 LLM 路径消费——在线源 API 无上下文位，忽略。
  if (llmEnabled && !out.text) {
    try {
      out.text = await llmTranslateSentence(q, settings, context);
      if (out.text) out.source = 'llm';
    } catch (e) {
      out.errors.push('llm: ' + e.message);
    }
  }
  return out;
}

// —— 全网站开放（1.5.0）——
// 设置 allSites=true 时把 content.js 动态注册到所有 http/https 页面（不注册 583KB 的页内
// 词表 local-dict.js，普通站点直接走 SW 词典层）。SW 每次启动对账一次注册状态。
const ALL_SITES_SCRIPT_ID = 'rv_all_sites';

async function rvSyncAllSites() {
  try {
    if (!chrome.scripting || !chrome.scripting.getRegisteredContentScripts) return;
    const settings = await getSettings();
    const registered = await chrome.scripting.getRegisteredContentScripts();
    const has = registered.some(function (s) { return s.id === ALL_SITES_SCRIPT_ID; });
    if (settings.allSites && !has) {
      await chrome.scripting.registerContentScripts([{
        id: ALL_SITES_SCRIPT_ID,
        matches: ['http://*/*', 'https://*/*'],
        js: ['src/content/content.js'],
        css: ['src/content/content.css'],
        runAt: 'document_idle',
        persistAcrossSessions: true,
        allFrames: false, // 只注入主框架，避免广告 iframe 每个都跑一份
      }]);
    } else if (!settings.allSites && has) {
      await chrome.scripting.unregisterContentScripts({ ids: [ALL_SITES_SCRIPT_ID] });
    }
  } catch (_) {} // 权限未授予/注册失败静默：设置页开开关时会先请求权限
}

try { rvSyncAllSites(); } catch (_) {}

// —— SW 冷启动预热（1.5.3）——
// MV3 SW 闲置 ~30s 即休眠；旧逻辑等第一次 LOOKUP 才拉词典，15MB JSON 的
// fetch+parse 全算进用户查词延迟。现在 SW 一醒来（任意消息/事件唤醒）就后台
// 预热全部离线层，用户点词时热路径大概率已就绪。fire-and-forget，失败静默。
try { loadLocalDict(); } catch (_) {}
try { loadPhraseDict(); } catch (_) {}
try { loadInflectDict(); } catch (_) {}
try { loadSynonymDict(); } catch (_) {}
try { loadEnriched(); } catch (_) {}
chrome.runtime.onStartup.addListener(function () {
  try { loadLocalDict(); } catch (_) {}
  try { loadPhraseDict(); } catch (_) {}
});

// —— dict-build 落库回执（R86，标记档·档位 1，docs/dict-build-回执约定-草案.md）——
// dict-build（仓库外数据生产侧）merge-senses 落库成功后把已修正清单写为 TSV 随包交付
// （extension/data/dict-fix-log.tsv，4 列 word/source/fixedAt/revision，# 注释行跳过）。
// SW 启动链只读一次缓存进内存；GET_DICT_ERROR_QUEUE 命中条目就地补 fixedAt/revision 可选键
// + 回包统计 fixReceipt.hit。队列条目不删不写（标记档默认，运行时零写入，storage 零触碰）。
// 六错误路径全静默降级（草案 §4）：① 404/缺失→空缓存 ② 坏行跳过 ③ 重复行取最新 fixedAt
// ④ 编码错/空文件→空缓存 ⑤ 解析上限 10000 截断 ⑥ 回执链任何失败不产生新 reject 形态。
const DICT_FIX_LOG_URL = 'data/dict-fix-log.tsv';
const DICT_FIX_PARSE_MAX = 10000;
let dictFixLoaded = false; // SW 生命周期内只读一次（回执随包更新，发版必伴随 SW 重启天然刷新）
let dictFixLoadPromise = null;
const dictFixExact = new Map();      // 'word\u0001source' → {fixedAt, revision}（精确匹配）
const dictFixExactLower = new Map(); // lowercase(word)+\u0001+source（word 大小写兜底副集，草案 §1.4）
const dictFixWild = new Map();       // word → {fixedAt, revision}（source='*' 通配：该词全部来源视为已修正）
const dictFixWildLower = new Map();  // lowercase(word) 通配兜底

// 纯解析函数（不碰缓存、不抛错；坏行/空文件/纯注释静默跳过——单测可直调，verify-r86/sw-lookup 断言用）
function parseDictFixLog(text) {
  const out = { exact: new Map(), exactLower: new Map(), wild: new Map(), wildLower: new Map(), dataRows: 0, badRows: 0 };
  if (typeof text !== 'string') return out;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line || line.charAt(0) === '#') continue; // 注释头/空行
    if (out.dataRows >= DICT_FIX_PARSE_MAX) break; // §4.5 超大防御：超 10000 行截断
    const cols = line.split('\t');
    if (cols.length < 2) { out.badRows += 1; continue; } // §4.2 列数<2
    const word = cols[0];
    const source = cols[1];
    const fixedAt = cols[2] || '';
    const revision = cols[3] || '';
    if (!word || !source) { out.badRows += 1; continue; } // §4.2 word 空
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fixedAt)) { out.badRows += 1; continue; } // §4.2 fixedAt 非日期形态
    const rc = { fixedAt, revision };
    out.dataRows += 1;
    // §4.3 重复行取最新：fixedAt 逐字比较（YYYY-MM-DD 定长格式字典序=时间序安全）；同日后者胜（=新 revision）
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
      // 404/网络错/编码错/桩缺 text → 全部走空缓存（草案 §4.1/§4.4/§4.6，零抛错出 SW）
      if (res && res.ok && typeof res.text === 'function') {
        applyDictFixLog(parseDictFixLog(await res.text()));
      }
    } catch (_) {}
    dictFixLoaded = true;
  })();
  return dictFixLoadPromise;
}

function dictFixLookup(entry) {
  // 命中=word+source 匹配（source 支持通配），word 先精确后 lowercase 兜底（草案 §2.1/§1.4）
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

try { loadDictFixLog(); } catch (_) {} // 启动链即刷新（fire-and-forget，同上方预热块模式；存活期不重读）

chrome.runtime.onInstalled.addListener(function (details) {
  try {
    chrome.contextMenus.removeAll(function () {
      chrome.contextMenus.create({ id: 'rv-root', title: '新闻取词生词本', contexts: ['page', 'selection', 'editable'] });
      chrome.contextMenus.create({
        id: 'rv-site-enable', parentId: 'rv-root', title: '在本站启用（英文划词翻译）',
        contexts: ['page', 'selection', 'editable'],
        documentUrlPatterns: ['http://*/*', 'https://*/*'],
      });
      chrome.contextMenus.create({
        id: 'rv-site-disable', parentId: 'rv-root', title: '在本站停用',
        contexts: ['page', 'selection', 'editable'],
        documentUrlPatterns: ['http://*/*', 'https://*/*'],
      });
      // PDF 阅读（1.5.0）：右键 PDF 链接 / 已在 Chrome 里打开的 PDF 页 → 送进自带阅读器
      const PDF_URL_PATTERNS = ['*://*/*.pdf', '*://*/*.pdf?*'];
      chrome.contextMenus.create({
        id: 'rv-open-pdf-link', title: '在阅读器中打开此 PDF',
        contexts: ['link'],
        targetUrlPatterns: PDF_URL_PATTERNS,
      });
      chrome.contextMenus.create({
        id: 'rv-open-pdf-page', title: '在阅读器中打开当前 PDF',
        contexts: ['page'],
        documentUrlPatterns: PDF_URL_PATTERNS,
      });
    });
  } catch (_) {}
  try {
    if (details && details.reason === 'install') {
      chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html') });
    }
  } catch (_) {}
  // 有 default_popup 时不要再设 openPanelOnActionClick / onClicked，避免行为冲突导致错误
});

chrome.commands.onCommand.addListener(async function (command) {
  try {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (command === 'save-word') {
    if (tab && tab.id != null) {
      chrome.tabs.sendMessage(tab.id, { type: 'CMD_SAVE' }).catch(function () {});
    }
  } else if (command === 'open-panel') {
    openSidePanel(tab);
  } else if (command === 'review-mode') {
    // F94-1（R101）：Alt+R 冷启动竞态修复（线乙 R94 挂账，三案裁决=①+③混合、SW 域内闭合，
    // 选型理由与技术前提见 rvSendReviewModeWithRetry 处注释）
    // R122 案②双保险（R101 留档兑现）：置 storage.session 标志 rvReviewPending=代次，面板
    // 初始化读→清→startReview（零时序缝，覆盖 ③ 6s 重试窗之外的慢机冷启动）；代次随
    // REVIEW_MODE 载荷同发，面板对同代次投递去重=双保险并存且零重复投递（维持 R101
    // 「startReview 无重入守卫禁盲投」不变式——重复投递空队列双 alert、重置进行中会话）。
    const rvGen = Date.now();
    rvSetReviewPending(rvGen);
    await openSidePanel(tab);
    rvSendReviewModeWithRetry(rvGen);
  } else if (command === 'para-toggle') {
    // 1.9：段落对照阅读开关（Alt+T），转发给当前页 content script
    if (tab && tab.id != null) {
      chrome.tabs.sendMessage(tab.id, { type: 'CMD_PARA_TOGGLE' }).catch(function () {});
    }
  }
  } catch (_) {}
});

async function openSidePanel(tab) {
  try {
    if (chrome.sidePanel && chrome.sidePanel.open) {
      let t = tab;
      if (!t) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        t = tabs[0];
      }
      if (t && t.windowId != null) {
        await chrome.sidePanel.open({ windowId: t.windowId });
        return;
      }
    }
  } catch (_) {}
  chrome.tabs.create({ url: chrome.runtime.getURL('src/sidepanel/sidepanel.html') });
}

// F94-1（R101）：REVIEW_MODE 面板监听确认有界重试（SW 域内闭合，不触 sidepanel 域）。
// R94 线乙走查挂账：原实现 openSidePanel 未 await 即发 REVIEW_MODE，冷启动时面板页监听
// 未注册，runtime 消息不排队、迟到监听不收 →「只开面板不进复习」。三案裁决：②
// storage.session 标志方案需改 sidepanel 消费端（本批 sidepanel 属乙/丙禁改域）不取；
// 取 ① await openSidePanel（面板/兜底标签先开，缩小竞速窗）+ ③ 带监听确认的有界重试——
// chrome.runtime.sendMessage 无监听时 reject「Receiving end does not exist」，而全扩展仅
// sidepanel.js:3577 注册 runtime.onMessage（popup/options 零监听；content script 不收
// SW 的 runtime.sendMessage 广播；SW 自身为发送方被 Chrome 排除），故 reject=面板未就绪、
// resolve=面板已收到并同步执行 startReview。resolve 即停发=零重复投递（sidepanel
// startReview 无重入守卫，盲重试会重置进行中会话——禁止盲重试）；重试耗尽静默放弃，
// 与修复前无监听时的降级终点一致。「sidepanel 是唯一扩展页 runtime.onMessage 监听者」
// 此前提由 R106 消息总线走查#2 复核；若未来 popup/options 增注册监听，本信号失效须回改。
const RV_REVIEW_MODE_RETRY_MAX = 20; // 首发外最多再试 20 次，间隔 300ms ≈ 6s，覆盖慢机冷启动加载窗
const RV_REVIEW_MODE_RETRY_MS = 300;
function rvSendReviewModeWithRetry(gen, attempt) {
  attempt = attempt || 0;
  chrome.runtime.sendMessage({ type: 'REVIEW_MODE', gen: gen }).then(function () {
    rvClearReviewPending(); // R122 案②收尾：送达确认即清标志（防面板后续重开误消费已送达代次）
  }).catch(function () {
    if (attempt < RV_REVIEW_MODE_RETRY_MAX) {
      setTimeout(function () { rvSendReviewModeWithRetry(gen, attempt + 1); }, RV_REVIEW_MODE_RETRY_MS);
    }
  });
}

// R122 案②：rvReviewPending session 标志写/清（Alt+R 路径专用；守卫与 try/catch 同
// scheduleCacheMirror :137 idiom——storage.session 不可用（<Chrome 102 / 桩缺面）静默跳过，
// 标志缺失时面板走既有 ③ 有界重试路径，行为不劣于 R101。标志值=代次（Date.now()），
// 面板消费后记入去重锚，见 sidepanel.js rvReviewConsumedGen 注释）
function rvSetReviewPending(gen) {
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ rvReviewPending: gen }).catch(function () {});
    }
  } catch (_) {}
}
function rvClearReviewPending() {
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove('rvReviewPending').catch(function () {});
    }
  } catch (_) {}
}

// —— 用户右键手动启用的站点（动态注册，持久生效） ——

function rvSiteId(origin) {
  return 'rv_' + String(origin).replace(/[^a-z0-9]/gi, '_');
}

// Chrome 153 起扩展页的 sender.tab 也有值，须用 sender.url 前缀判定本扩展页面
// F1（R89）：本函数与 :93 isOurExtensionPage 函数体逐字节重复——收敛为转发（行为零变化，
// 调用点 :2498/:2510 均事件期触发；保留 function 形态=提升语义与 vm 沙箱可断言性不变）
function rvIsOurExtensionPage(sender) {
  return isOurExtensionPage(sender);
}

function rvOriginFromInfo(info) {
  try {
    const u = new URL(info.pageUrl || '');
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch (_) {
    return null;
  }
}

async function rvGetUserSites() {
  try {
    const data = await chrome.storage.sync.get(USER_SITES_KEY);
    return Array.isArray(data[USER_SITES_KEY]) ? data[USER_SITES_KEY] : [];
  } catch (_) {
    return [];
  }
}

async function rvSaveUserSites(list) {
  await chrome.storage.sync.set({ [USER_SITES_KEY]: list });
}

function pdfViewerUrl(u) {
  return chrome.runtime.getURL('src/pdf/viewer.html') + '?url=' + encodeURIComponent(u);
}

async function rvInjectIntoTabs(origin) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id == null || !(t.url || '').startsWith(origin)) continue;
      try {
        if (chrome.scripting.insertCSS) {
          await chrome.scripting.insertCSS({
            target: { tabId: t.id, allFrames: true },
            files: ['src/content/content.css'],
          });
        }
      } catch (_) {}
      try {
        await chrome.scripting.executeScript({
          target: { tabId: t.id, allFrames: true },
          files: ['src/content/content.js'],
        });
      } catch (_) {}
    }
  } catch (_) {}
}

async function rvRegisterSite(origin, pattern) {
  const id = rvSiteId(origin);
  try {
    await chrome.scripting.registerContentScripts([{
      id: id,
      matches: [pattern],
      js: ['src/content/content.js'],
      css: ['src/content/content.css'],
      runAt: 'document_idle',
      persistAcrossSessions: true,
      allFrames: true,
    }]);
  } catch (e) {
    // 同 id 重复注册视为已启用
    if (!/duplicate|already/i.test(String(e && e.message || e))) throw e;
  }
  const list = await rvGetUserSites();
  if (!list.some(function (x) { return x.origin === origin; })) {
    list.push({ origin: origin, pattern: pattern, id: id, ts: Date.now() });
    await rvSaveUserSites(list);
  }
}

async function rvRemoveSite(origin) {
  const list = await rvGetUserSites();
  const entry = list.find(function (x) { return x.origin === origin; });
  if (!entry) return false;
  try { await chrome.scripting.unregisterContentScripts({ ids: [entry.id] }); } catch (_) {}
  try { await chrome.permissions.remove({ origins: [entry.pattern] }); } catch (_) {}
  await rvSaveUserSites(list.filter(function (x) { return x.origin !== origin; }));
  return true;
}

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  try {
    if (info.menuItemId === 'rv-site-enable') {
      const origin = rvOriginFromInfo(info);
      if (!origin) return;
      chrome.permissions.request({ origins: [origin + '/*'] })
        .then(function (granted) {
          if (!granted) return;
          return rvRegisterSite(origin, origin + '/*').then(function () {
            return rvInjectIntoTabs(origin);
          });
        })
        .catch(function () {});
    } else if (info.menuItemId === 'rv-site-disable') {
      const origin = rvOriginFromInfo(info);
      if (origin) rvRemoveSite(origin);
    } else if (info.menuItemId === 'rv-open-pdf-link' && info.linkUrl) {
      chrome.tabs.create({ url: pdfViewerUrl(info.linkUrl) });
    } else if (info.menuItemId === 'rv-open-pdf-page') {
      const pdfUrl = info.pageUrl || (tab && tab.url) || '';
      if (/\.pdf($|\?)/i.test(pdfUrl)) chrome.tabs.create({ url: pdfViewerUrl(pdfUrl) });
    }
  } catch (_) {}
});

// —— 每日复习角标（1.7）——
// 工具栏图标显示「待复习」数量（含到期新词），橙色底；
// 数据变化（收藏/评分/删除，皆动 vocab 键）与每小时闹钟都会刷新。
// 全部防御式：测试桩/旧浏览器缺 chrome.action 或 alarms 时静默跳过。
const BADGE_ALARM = 'rvBadgeRefresh';
let badgeRefreshTimer = null;

async function updateBadge() {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    const list = await getVocab();
    const due = filterDue(list).length;
    await chrome.action.setBadgeBackgroundColor({ color: '#FA6400' });
    await chrome.action.setBadgeText({ text: due > 0 ? String(Math.min(due, 99)) : '' });
  } catch (_) {}
}

function scheduleBadgeRefresh() {
  // vocab 连续变化时 3 秒防抖合并刷新
  if (badgeRefreshTimer) clearTimeout(badgeRefreshTimer);
  badgeRefreshTimer = setTimeout(function () { updateBadge(); }, 3000);
}

try {
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area === 'local' && changes.vocab) scheduleBadgeRefresh();
    });
  }
} catch (_) {}
function ensureAlarm(name, alarmInfo) {
  try {
    if (!chrome.alarms || !chrome.alarms.create) return;
    if (typeof chrome.alarms.get === 'function') {
      let done = false;
      const handleExisting = function (existing) {
        if (done) return;
        done = true;
        if (!existing) {
          try { chrome.alarms.create(name, alarmInfo); } catch (_) {}
        }
      };
      const maybe = chrome.alarms.get(name, handleExisting);
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(handleExisting).catch(function () {});
      }
    } else {
      chrome.alarms.create(name, alarmInfo);
    }
  } catch (_) {}
}

try {
  if (chrome.alarms) {
    ensureAlarm(BADGE_ALARM, { periodInMinutes: 60 });
    chrome.alarms.onAlarm.addListener(function (a) {
      if (!a) return;
      if (a.name === BADGE_ALARM) updateBadge();
      if (a.name === REMINDER_ALARM) reviewReminderTick();
    });
  }
} catch (_) {}

// —— 复习提醒通知（1.7）——
// 设置开启后每天 20:00 检查一次：有待复习词才发系统通知（不骚扰）。
// 下次触发点按「当天 20:00 或明天 20:00」就近计算；设置关闭时闹钟仍存在但 tick 直接空转。
const REMINDER_ALARM = 'rvReviewReminder';

function nextTwentyOclock() {
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 20, 0, 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t.getTime();
}

async function reviewReminderTick() {
  try {
    const settings = await getSettings();
    if (!settings.reviewReminder) return;
    if (!chrome.notifications || !chrome.notifications.create) return;
    const list = await getVocab();
    const due = filterDue(list).length;
    if (due <= 0) return;
    chrome.notifications.create(REMINDER_ALARM, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: '新闻取词生词本 · 复习提醒',
      message: '今天有 ' + due + ' 个词到期待复习，按 Alt+V 打开侧栏开始吧',
      priority: 1,
    });
  } catch (_) {}
}

try {
  if (chrome.alarms && chrome.alarms.create) {
    ensureAlarm(REMINDER_ALARM, { when: nextTwentyOclock(), periodInMinutes: 1440 });
  }
} catch (_) {}
// 1.9：点击复习提醒通知 → 打开生词本侧栏
try {
  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener(function () {
      openSidePanel(null);
    });
  }
} catch (_) {}
try { setTimeout(function () { updateBadge(); }, 2000); } catch (_) {}
chrome.runtime.onStartup.addListener(function () { try { updateBadge(); } catch (_) {} });
chrome.runtime.onInstalled.addListener(function () { try { updateBadge(); } catch (_) {} });

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  Promise.resolve()
    .then(function () {
      return handle(msg, sender || {});
    })
    .then(function (result) {
      try {
        sendResponse(result);
      } catch (_) {}
    })
    .catch(function (e) {
      try {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      } catch (_) {}
    });
  return true;
});

// —— R27 查词历史：LOOKUP 成功后把归一词写入 storage.session（rvLookupHistory，最新在前、
// 去重、上限 20 条；失败不记）。session 不可用（旧浏览器/测试桩缺失）静默跳过——历史是
// 锦上添花，绝不影响查询主链。popup「最近查词」区读同一键。
const LOOKUP_HISTORY_KEY = 'rvLookupHistory';
const LOOKUP_HISTORY_MAX = 20;
// R38 查词历史持久化（设置键 lookupHistoryPersist，默认 false）：开启时额外镜像一份到
// storage.local（rvLookupHistoryLocal，独立环形队列最新在前去重上限 20）——popup「最近查词」
// 开启后读 local（跨会话保留），关闭时 session 行为不变、已有 local 数据不清（重开即恢复）。
const LOOKUP_HISTORY_LOCAL_KEY = 'rvLookupHistoryLocal';
async function recordLookupHistory(w, persist = false) {
  if (!w) return;
  try {
    const o = await chrome.storage.session.get(LOOKUP_HISTORY_KEY);
    const arr = Array.isArray(o && o[LOOKUP_HISTORY_KEY]) ? o[LOOKUP_HISTORY_KEY].filter((x) => x !== w) : [];
    arr.unshift(w);
    if (arr.length > LOOKUP_HISTORY_MAX) arr.length = LOOKUP_HISTORY_MAX;
    await chrome.storage.session.set({ [LOOKUP_HISTORY_KEY]: arr });
    if (persist === true) {
      const o2 = await chrome.storage.local.get(LOOKUP_HISTORY_LOCAL_KEY);
      const arr2 = Array.isArray(o2 && o2[LOOKUP_HISTORY_LOCAL_KEY]) ? o2[LOOKUP_HISTORY_LOCAL_KEY].filter((x) => x !== w) : [];
      arr2.unshift(w);
      if (arr2.length > LOOKUP_HISTORY_MAX) arr2.length = LOOKUP_HISTORY_MAX;
      await chrome.storage.local.set({ [LOOKUP_HISTORY_LOCAL_KEY]: arr2 });
    }
  } catch (_) {}
}

// R27：LOOKUP 查询主链（原 case 体原样提取，行为逐字节一致）。
async function lookupFlow(msg) {
  const settings = await getSettings();
  // ⓪ 本地大词典（ECDICT）：离线第一优先，查不到先经 lemma-map 还原再查
  // ① 个人词库：查过的词（含划选短语）持久化秒回，SW 重启后依然有效
  // ② 已收藏生词：storage 里就有释义，不再走网络
  // （三层都做「译文=原词」校验：相同视为无效，落空换下一来源）
  const w = normalizeWord(msg.word);
  if (w && /\s/.test(w)) {
    // 短语层：划选整串短语先查短语词典（离线第一优先），未命中查财经术语表，
    // 再未命中查多词实体卡（Jerome Powell / Federal Reserve），全部落空才走 LLM/在线
    const phr = await lookupPhraseDict(w);
    if (phr) return phr;
    if (!FINANCE_DICT) loadFinanceDict(); // 火后不理
    const finPhrase = lookupFinanceDict(w);
    if (finPhrase) return finPhrase;
    // 多词专名第一次就要命中：这里 await（仅短语/财经都未命中才走到，一次加载常驻）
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
    if (!ENTITY_DICT) loadEntityDict(); // 火后不理：首次查询即后台拉起实体层
    if (!FINANCE_DICT) loadFinanceDict();
    if (!INFLECT_DICT) loadInflectDict();
    if (!SYNONYM_DICT) loadSynonymDict();
    try {
      const local = await lookupLocalBig(w);
      if (local) return attachExample(attachSynonym(attachInflect(attachEntity(local, msg.word))));
      // 全量层：已加载则离线秒查；未加载火后不理（本次走个人词库/在线，下次起受益）
      if (EXT_DICT) {
        const full = lookupFullDict(w);
        if (full) return attachExample(attachSynonym(attachInflect(attachEntity(full, msg.word))));
      } else {
        loadExtDict();
      }
      const personal = await getPersonalEntry(w); // O(1) 单键读取（1.4.35）
      if (personal && personal.meaning && !meaningEqualsWord(personal.meaning, w)) {
        return attachExample({
          word: w,
          phonetic: personal.phonetic || '',
          pos: personal.pos || '',
          meaning: personal.meaning,
          defEn: personal.defEn || '',
          source: 'personal',
        });
      }
      const saved = await findWord(w);
      if (saved && saved.meaning && !meaningEqualsWord(saved.meaning, w)) {
        return attachExample({
          word: w,
          phonetic: saved.phonetic || '',
          pos: saved.pos || '',
          meaning: saved.meaning,
          defEn: saved.defEn || '',
          source: 'vocab',
        });
      }
      // 财经术语卡：各词典层未命中且是收录的财经术语 → 标准译名+机制注释，不等网络
      const fin = lookupFinanceDict(w);
      if (fin) {
        return attachExample(fin);
      }
      // 实体卡：各本地层都未命中、且是知名专名 → 直接返回标准译名+身份，不等网络
      const ent = lookupEntityDict(w);
      if (ent) {
        return attachExample({
          word: w,
          phonetic: '',
          pos: '专名',
          meaning: ent.note ? ent.zh + '（' + ent.note + '）' : ent.zh,
          defEn: '',
          source: 'entity',
        });
      }
    } catch (_) {}
  }
  const r = await translateWord(msg.word, settings, msg.sentence || '');
  // 网络查询有结果就沉淀进个人词库（只记单词；空结果不缓存，避免污染）
  if (w && !/\s/.test(w) && r && r.meaning) {
    await rememberWord(msg.word, r);
  }
  return attachExample(r);
}

function isTrustedAdminSender(sender) {
  // Chrome onMessage 监听器规范传入对象（含 sender || {} 兜底）；唯有历史单测直调 sandbox.handle(msg) 省略第二参（undefined）
  if (sender === undefined) return true;
  return isOurExtensionPage(sender);
}

function countLearnedNewTodaySW(list, now) {
  const d = new Date(now || Date.now());
  const dayKey = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  let n = 0;
  for (const x of list || []) {
    if (!x || typeof x !== 'object' || x.graduated === true) continue;
    const h = Array.isArray(x.gradeHistory) ? x.gradeHistory : null;
    const first = h && h.length ? Number(h[0] && h[0].t) : Number(x.lastReviewAt);
    if (!Number.isFinite(first) || first <= 0) continue;
    const fd = new Date(first);
    if (fd.getFullYear() * 10000 + (fd.getMonth() + 1) * 100 + fd.getDate() === dayKey) n += 1;
  }
  return n;
}

function computeDueSummary(list, settings) {
  const now = Date.now();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const t0 = start.getTime();
  const count = list.filter(function (x) {
    return (x.updatedAt || x.createdAt) >= t0;
  }).length;
  const dueList = filterDue(list, now);
  const due = dueList.length;
  const limit = Number(settings && settings.dailyNewLimit) || 0;
  const learnedNewToday = limit > 0 ? countLearnedNewTodaySW(list, now) : 0;
  let dueQueueCount = due;
  if (limit > 0) {
    let newLeft = Math.max(0, Math.floor(limit) - learnedNewToday);
    dueQueueCount = 0;
    for (const x of dueList) {
      const isNew = !!x && !x.graduated && !(Number(x.reviews) > 0);
      if (isNew) {
        if (newLeft <= 0) continue;
        newLeft -= 1;
      }
      dueQueueCount += 1;
    }
  }
  return {
    count: count,
    due: due,
    dueQueueCount: dueQueueCount,
    total: list.length,
    dailyNewLimit: limit,
    learnedNewToday: learnedNewToday,
  };
}

function extractJsonObject(raw) {
  const s = String(raw || '').replace(/```json|```/gi, '').trim();
  try { return JSON.parse(s); } catch (_) {}
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {}
  }
  return null;
}

async function llmSyntaxBreakdown(text, settings) {
  const base = (settings.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.llmApiKey) headers.Authorization = 'Bearer ' + settings.llmApiKey;
  const res = await capped(function (signal) {
    return fetch(base + '/chat/completions', {
      method: 'POST',
      headers: headers,
      ...(signal ? { signal: signal } : {}),
      body: JSON.stringify({
        model: settings.llmModel || 'qwen3.5:9b',
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: '你是专业英语新闻句法分析助教。分析给定英文长难句，只输出合法 JSON：'
              + '{"translation":"流畅中文翻译","structure":"一句话概括主干句型",'
              + '"clauses":[{"role":"主句/从句/短语角色","text":"英文片段","explain":"简明语法与语境解释"}],'
              + '"keywords":[{"word":"关键词或搭配","meaning":"在本句中的中文含义"}]}',
          },
          { role: 'user', content: String(text || '').slice(0, 1200) },
        ],
      }),
    });
  }, 25000);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回有效句法 JSON');
  const clauses = Array.isArray(parsed.clauses)
    ? parsed.clauses
        .filter(function (c) { return c && (c.text || c.explain); })
        .slice(0, 12)
        .map(function (c) {
          return {
            role: String(c.role || '成分').trim().slice(0, 40),
            text: String(c.text || '').trim().slice(0, 300),
            explain: String(c.explain || '').trim().slice(0, 240),
          };
        })
    : [];
  const keywords = Array.isArray(parsed.keywords)
    ? parsed.keywords
        .filter(function (k) { return k && (k.word || k.meaning); })
        .slice(0, 10)
        .map(function (k) {
          return {
            word: String(k.word || '').trim().slice(0, 60),
            meaning: String(k.meaning || '').trim().slice(0, 120),
          };
        })
    : [];
  return {
    translation: String(parsed.translation || '').trim().slice(0, 500),
    structure: String(parsed.structure || '').trim().slice(0, 200),
    clauses: clauses,
    keywords: keywords,
  };
}

async function handle(msg, sender) {
  switch (msg && msg.type) {
    case 'GET_DIAG': {
      // 1.11 诊断数据源：各词典层/缓存装载状态（-1 = 尚未加载，0 = 加载过但为空）
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      return {
        ok: true,
        online: !!navigator.onLine,
        dicts: {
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
        },
        caches: {
          lookup: LOOKUP_CACHE.size,
          ctx: CTX_CACHE.size,
          enriched: ENRICHED ? ENRICHED.size : -1,
        },
      };
    }

    case 'GET_SETTINGS': {
      const settings = await getSettings();
      // 仅本扩展页拿完整设置（含 llmApiKey）；非扩展页一律只返白名单脱敏字段
      if (!isOurExtensionPage(sender)) {
        return { ok: true, settings: toContentSettings(settings) };
      }
      return { ok: true, settings: settings };
    }

    case 'SAVE_SETTINGS': {
      // 仅扩展页可改设置；content script 不可改（防止改 LLM 地址偷钥匙）
      if (!isOurExtensionPage(sender)) {
        return { ok: false, error: 'forbidden' };
      }
      const patch = msg.patch || {};
      if (patch.llmBaseUrl != null && !isValidLlmBaseUrl(patch.llmBaseUrl)) {
        return { ok: false, error: 'llmBaseUrl 必须是 https:// 地址' };
      }
      return { ok: true, settings: await saveSettings(patch) };
    }

    case 'LOOKUP': {
      // R27：查询主链提取为上方 lookupFlow（行为不变）；成功返回体在此层记最近查词历史
      // （失败返回体无 meaning / 带 error，不记）。R38：持久化开关开启时同步落 local。
      const res = await lookupFlow(msg);
      if (res && res.meaning && !res.error) {
        let persistHist = false;
        try { persistHist = (await getSettings()).lookupHistoryPersist === true; } catch (_) {}
        await recordLookupHistory(normalizeWord(msg.word), persistHist);
      }
      return res;
    }

    case 'TRANSLATE_SENTENCE': {
      const settings = await getSettings();
      // R31：msg.context（前一段原文，可选字段——不带时行为与旧版逐字节一致）随消息透传，
      // 仅 enableLLM 的 LLM 兜底路径拼入 prompt（上下文消歧）；在线源忽略。
      return await translateSentence(msg.text || '', settings, msg.context);
    }

    case 'SAVE_WORD': {
      const r = await upsertWord(msg.entry || {});
      // 按需整卡：收藏的低频词（内置例句/搭配/词源不全）后台 LLM 补卡，火后不理
      try {
        const settings = await getSettings();
        enrichIfThin(msg.entry && msg.entry.word, msg.entry && msg.entry.sentence, settings);
      } catch (_) {}
      return { ok: true, created: r.created, item: r.item };
    }

    case 'REPORT_DICT_ERROR': {
      // 任务7：气泡「报错」→ 待审队列（storage.local，上限 500 条超出丢弃最旧；设置页查看/导出/清空，确认修正走 dict-build/overrides-senses.tsv 批量落库）。R32：同词同源去重合并——同 word+source 不新增，count 累计、ts/meaning/page 刷最新（设置页计数与 CSV count 列可见）。
      // R152（R126 挂账 1 行兑现）：normalizeWord 后为空的 entry（null/缺 word/空串/空白/纯标点/无 entry 键）幂等早退 {ok:false,'empty word'}——不入队不写 storage、r70 GET/r86 回执 enrich 零触碰（守卫在 storage 前）。
      // 可达性=零生产发送方理论面（content rv-report 恒带 current.head），旧行为会推 word:'' junk 条目进待审队列。
      try {
        if (!normalizeWord((msg.entry || {}).word)) return { ok: false, error: 'empty word' };
        const KEY = 'dictErrorQueue';
        const store = await chrome.storage.local.get(KEY);
        const queue = Array.isArray(store[KEY]) ? store[KEY] : [];
        const e = msg.entry || {};
        const w = String(e.word || '').slice(0, 80);
        const src = String(e.source || '').slice(0, 30);
        const existing = queue.find(function (x) { return x && x.word === w && x.source === src; });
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
            count: 1, // R32：合并计数（旧条目无该字段按 1 兼容）
          });
        }
        if (queue.length > 500) queue.splice(0, queue.length - 500);
        await chrome.storage.local.set({ [KEY]: queue });
        return { ok: true, count: queue.length };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    }

    case 'GET_DICT_ERROR_QUEUE': {
      // R86 标记档消费点（草案 §2.1 消费点 A）：命中回执的条目就地补 fixedAt/revision 可选键
      // + 回包统计 fixReceipt.hit。零触碰 r70 锁面：条目不删不改不写回 storage、不动 500 挤旧
      // （REPORT_DICT_ERROR 原样）；回执未就绪时惰性 await 一次（loadDictFixLog 永不 reject），
      // 回执为空/加载失败时条目无附加键，返回体与今日完全一致（§4.6）。
      if (!dictFixLoaded) await loadDictFixLog();
      const list = (await chrome.storage.local.get('dictErrorQueue')).dictErrorQueue || [];
      let hit = 0;
      const enriched = list.map(function (x) {
        const rc = dictFixLookup(x);
        if (!rc) return x;
        hit += 1;
        return Object.assign({}, x, { fixedAt: rc.fixedAt, revision: rc.revision });
      });
      return { ok: true, list: enriched, fixReceipt: { hit } };
    }

    case 'CLEAR_DICT_ERROR_QUEUE':
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      await chrome.storage.local.set({ dictErrorQueue: [] });
      return { ok: true };

    case 'EXPORT_ANKI_DATA': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      // 生词导出增强：每词条附带 通用例句/个人例句/按需补卡、搭配、词源（侧栏 Anki+ 全量导出用）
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

    case 'GET_WORD_EXTRAS': {
      // 复习卡片附加数据：例句（个人优先）/按需补卡/搭配/词源/同反义
      if (!EXAMPLES) await loadLocalDict();
      if (!ENRICHED) await loadEnriched();
      if (!SYNONYM_DICT) await loadSynonymDict();
      const tmp = attachExample(attachSynonym({ word: normalizeWord(msg.word) }));
      // R38 混淆词对比：syn 列表逐词离线取释义组 conf（rel=形近/义近，见 buildConfEntries）；
      // 返回体加键零锁定风险，conf 恒为数组（空=前端不渲染）。
      const conf = await buildConfEntries(tmp.syn, normalizeWord(msg.word));
      return {
        ok: true, example: tmp.example || null, colloc: tmp.colloc || null, etym: tmp.etym || null,
        syn: tmp.syn || null, ant: tmp.ant || null, conf,
      };
    }

    case 'GET_INFLECTIONS': {
      await loadInflectDict();
      if (!LOCAL_LEMMA_MAP) await loadLocalDict();
      const words = Array.isArray(msg.words) ? msg.words.slice(0, 500) : [];
      const forms = {};
      for (const rawWord of words) {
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
      return { ok: true, forms: forms };
    }

    case 'GET_COMMON_SENSES': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const map = await loadLocalDict();
      const words = Array.isArray(msg.words) ? msg.words.slice(0, 500) : [];
      const entries = {};
      for (const rawWord of words) {
        const key = String(rawWord || '').trim().toLowerCase();
        if (!key || entries[key]) continue;
        const e = map.get(key) || map.get(normalizeWord(key));
        if (e && Array.isArray(e.s) && e.s.length) entries[key] = e.s;
      }
      return { ok: true, entries: entries };
    }

    case 'LLM_SYNTAX_BREAKDOWN': {
      const settings = await getSettings();
      if (!canLLM(settings)) return { ok: false, error: '未启用模型或缺少 API Key（设置页可配置）' };
      const text = String(msg.text || '').trim().slice(0, 1200);
      if (!text) return { ok: false, error: '参数不足' };
      const ck = 'syntax|' + text.slice(0, 200);
      const hit = CTX_CACHE.get(ck);
      if (hit) return { ok: true, breakdown: hit, cached: true };
      try {
        const breakdown = await llmSyntaxBreakdown(text, settings);
        if (CTX_CACHE.size >= CTX_CACHE_MAX) CTX_CACHE.delete(CTX_CACHE.keys().next().value);
        CTX_CACHE.set(ck, breakdown);
        return { ok: true, breakdown: breakdown, cached: false };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'FETCH_LLM_MODELS': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const baseUrl = String(msg.llmBaseUrl || '').trim().replace(/\/$/, '');
      if (!baseUrl || !isValidLlmBaseUrl(baseUrl)) {
        return { ok: false, error: 'Base URL 须为 https，或本机 http://127.0.0.1' };
      }
      try {
        const headers = { Accept: 'application/json' };
        if (msg.llmApiKey) headers.Authorization = 'Bearer ' + msg.llmApiKey;
        const r = await capped(function (signal) {
          return fetch(baseUrl + '/models', { headers: headers, ...(signal ? { signal: signal } : {}) });
        }, 10000);
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        const data = await r.json();
        const rawList = Array.isArray(data && data.data) ? data.data : (Array.isArray(data && data.models) ? data.models : []);
        const models = rawList
          .map(function (x) { return typeof x === 'string' ? x : (x && (x.id || x.name || x.model)); })
          .filter(Boolean)
          .slice(0, 100);
        return { ok: true, models: models };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'LLM_EXPLAIN': {
      // 1.9：气泡「AI 补查」按钮直查通道——在线源全失败/无释义时，用户手动点名让
      // 本机模型（或已配置的 LLM）解释这个词。与 LOOKUP 自动兜底同 prompt，带缓存。
      const settings1 = await getSettings();
      if (!canLLM(settings1)) return { ok: false, error: '未启用本机模型（设置页可开启）' };
      const word1 = normalizeWord(msg.word);
      const sentence1 = String(msg.sentence || '').slice(0, 300);
      if (!word1) return { ok: false, error: '参数不足' };
      const ck1 = 'explain|' + word1 + '|' + sentence1.slice(0, 80);
      const hit1 = CTX_CACHE.get(ck1);
      if (hit1) return { ok: true, ...hit1 };
      try {
        const out1 = await capped(llmExplain(word1, sentence1 || word1, settings1), 20000);
        if (!out1 || !out1.meaning || meaningEqualsWord(out1.meaning, word1)) {
          return { ok: false, error: '模型未返回有效释义' };
        }
        const val1 = { meaning: String(out1.meaning).slice(0, 120), pos: String(out1.pos || '').slice(0, 20), defEn: String(out1.defEn || '').slice(0, 200) };
        if (CTX_CACHE.size >= CTX_CACHE_MAX) CTX_CACHE.delete(CTX_CACHE.keys().next().value);
        CTX_CACHE.set(ck1, val1);
        // 有效结果顺手沉淀个人词库（下次秒回）
        rememberWord(word1, val1);
        return { ok: true, ...val1 };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'CONTEXT_SENSE': {
      // 「本句义」语境消歧（②）：只在 enableLLM 时服务；带缓存防同词重复烧钱
      const settings = await getSettings();
      if (!canLLM(settings)) return { ok: false, error: 'LLM 未启用' };
      const word = normalizeWord(msg.word);
      const sentence = String(msg.sentence || '').trim();
      const senses = Array.isArray(msg.senses) ? msg.senses : [];
      if (!word || !sentence || senses.length < 2) return { ok: false, error: '参数不足' };
      const ck = word + '|' + sentence.slice(0, 100);
      const hit = CTX_CACHE.get(ck);
      if (hit) return { ok: true, meaning: hit.meaning, idx: hit.idx };
      try {
        const out = await capped(llmContextSense(word, sentence, senses, settings), 6000);
        if (CTX_CACHE.size >= CTX_CACHE_MAX) {
          CTX_CACHE.delete(CTX_CACHE.keys().next().value);
        }
        CTX_CACHE.set(ck, out);
        return { ok: true, meaning: out.meaning, idx: out.idx };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'FIND_WORD': {
      const item = await findWord(msg.word);
      return { ok: true, found: !!item, item: item };
    }

    case 'GET_VOCAB':
      return { ok: true, list: await getVocab() };

    case 'REVIEW_GRADE': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const list = await getVocab();
      const idx = list.findIndex(function (x) { return x.id === msg.id; });
      if (idx < 0) return { ok: false, error: 'not found' };
      // R17：用户间隔倍率随评分落账（fsrsIntervalScale，缺省 1）
      const st3 = await getSettings();
      list[idx] = applyReview(list[idx], msg.grade || 'good', undefined, st3.fsrsIntervalScale);
      await saveVocab(list);
      return { ok: true, item: list[idx], list: list };
    }

    case 'DELETE_WORD': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const list = (await getVocab()).filter(function (x) { return x.id !== msg.id; });
      await saveVocab(list);
      return { ok: true, list: list };
    }

    case 'GET_TODAY_COUNT': {
      const list = await getVocab();
      const settings = await getSettings();
      const sum = computeDueSummary(list, settings);
      return { ok: true, count: sum.count, due: sum.due, dueQueueCount: sum.dueQueueCount, total: sum.total };
    }

    case 'GET_DUE_SUMMARY': {
      const list = await getVocab();
      const settings = await getSettings();
      return { ok: true, ...computeDueSummary(list, settings) };
    }

    case 'GET_USER_SITES': {
      const list = await rvGetUserSites();
      let registered = [];
      try {
        const reg = await chrome.scripting.getRegisteredContentScripts();
        registered = reg.map(function (x) { return x.id; });
      } catch (_) {}
      return { ok: true, list: list, registered: registered };
    }

    case 'REMOVE_USER_SITE': {
      // R33：站点管理 UI——options「我的站点」卡单站移除，与右键菜单「停用」同一条
      // rvRemoveSite 链路（注销动态注入脚本 + 撤销 optional host 授权 + 持久清单移除）。
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      if (!origin) return { ok: false, error: 'missing origin' };
      const removed = await rvRemoveSite(origin);
      return { ok: true, removed: removed, list: await rvGetUserSites() };
    }

    case 'GET_ACTIVE_ARTICLE': {
      // R37 文章生词汇总：侧栏「本页」视图取当前活动标签页的文章标识（url + title）。
      // 仅扩展页可调（sender 校验同 GET_DIAG）。宿主授权站点 tab.url 直读可覆盖全部
      // 有生词的场景（白名单/全站/右键启用站均已授权）；未授权或非 http(s) 页面拿不到
      // url → ok:false 带原因，侧栏防御式提示。不做 content 回退（v1 简化，少一个文件面）。
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = Array.isArray(tabs) ? tabs[0] : null;
        const url = tab && typeof tab.url === 'string' && /^https?:/i.test(tab.url) ? tab.url : '';
        // R66：本扩展阅读器页放行——阅读器内收藏词条 url 本就为空（safeHttpUrl 只收 http(s)），
        // title=document.title=书名（R66 setTitle 起）；返回 url:'' + 书名，侧栏「本页」按
        // title 规则归并（matchArticle 空 url 词条精确匹配），阅读器 tab 上「本页」视图可用
        if (!url && tab && typeof tab.url === 'string') {
          const extPrefix = chrome.runtime.getURL('');
          if (tab.url.startsWith(extPrefix) &&
              /^src\/(pdf|epub)\/viewer\.html(\?|$)/.test(tab.url.slice(extPrefix.length))) {
            return { ok: true, url: '', title: String(tab.title || ''), host: '' };
          }
        }
        if (!url) return { ok: false, error: '当前标签页不可读（未授权或非 http/https 页面）' };
        let host = '';
        try { host = new URL(url).hostname; } catch (_) {}
        return { ok: true, url: url, title: String((tab && tab.title) || ''), host: host };
      } catch (e) {
        return { ok: false, error: '读取活动标签页失败：' + ((e && e.message) || e) };
      }
    }

    case 'CHECK_SITE': {
      // 全网站开放门禁（1.5.0）：白名单站点由 content 同步判定（不发消息），
      // 动态注入的页面到这里问一次。扩展自有页面（阅读器等）一律放行。
      const settings = await getSettings();
      const url = String(msg.url || '');
      let enabled = false;
      try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          enabled = true;
        } else if (settings.allSites) {
          enabled = true;
        } else {
          const sites = await rvGetUserSites();
          enabled = sites.some(function (s) { return url.indexOf(s.origin + '/') === 0; });
        }
      } catch (_) {}
      return { ok: true, enabled: enabled };
    }

    case 'SET_ALL_SITES': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      await saveSettings({ allSites: !!msg.enabled });
      await rvSyncAllSites();
      return { ok: true, enabled: !!msg.enabled };
    }

    case 'REGISTER_SITE': {
      // 仅本扩展页面可调用（权限请求由调用方在用户手势下完成）
      if (!rvIsOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      const pattern = String(msg.pattern || '');
      if (!/^https?:\/\/[^/]+$/.test(origin) || pattern !== origin + '/*') {
        return { ok: false, error: 'origin 不合法' };
      }
      await rvRegisterSite(origin, pattern);
      await rvInjectIntoTabs(origin);
      return { ok: true, list: await rvGetUserSites() };
    }

    case 'UNREGISTER_SITE': {
      if (!rvIsOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      const removed = await rvRemoveSite(origin);
      return { ok: true, removed: removed, list: await rvGetUserSites() };
    }

    case 'TEST_LLM': {
      // R103 安全审计：仅本扩展页面可调用——LLM 地址族门禁对齐 SAVE_SETTINGS 先例（该 case
      // 注释自证威胁模型「content script 不可改（防止改 LLM 地址偷钥匙）」），TEST_LLM 同族
      // 面收敛：content script/未知发送方不可借 SW 之手指向任意 https/本机端点发探测请求
      // （isValidLlmBaseUrl 允许 http://127.0.0.1 全端口=本机面扫描中继）。合法发送方仅
      // options 设置页测试按钮（options.js:252），门禁零合法破坏。
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const baseUrl = String(msg.llmBaseUrl || '').trim().replace(/\/$/, '');
      if (!isValidLlmBaseUrl(baseUrl)) {
        return { ok: false, error: 'Base URL 须为 https，或本机 http://127.0.0.1' };
      }
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (msg.llmApiKey) headers.Authorization = 'Bearer ' + msg.llmApiKey;
        // 优先列模型（10s 封顶，防挂起连接把测试按钮卡死——1.7）
        let model = msg.llmModel;
        try {
          const r = await capped(function (signal) {
            return fetch(baseUrl + '/models', {
              headers: { Accept: 'application/json', ...(headers.Authorization ? { Authorization: headers.Authorization } : {}) },
              ...(signal ? { signal: signal } : {}),
            });
          }, 10000);
          if (r.ok) {
            const data = await r.json();
            const ids = (data && data.data && data.data.map(function (x) { return x.id; })) || [];
            if (ids.length && !model) model = ids[0];
            if (ids.length && model && ids.indexOf(model) < 0 && ids.indexOf(String(model).split(':').pop()) < 0) {
              // 提示实际可用
              return { ok: true, model: model, available: ids.slice(0, 12) };
            }
          }
        } catch (_) {}
        // 再发一条极短 chat 探测（10s 封顶，同上）
        const res = await capped(function (signal) {
          return fetch(baseUrl + '/chat/completions', {
            method: 'POST',
            headers: headers,
            ...(signal ? { signal: signal } : {}),
            body: JSON.stringify({
              model: model || 'qwen3.5:9b',
              max_tokens: 4,
              messages: [{ role: 'user', content: 'hi' }],
            }),
          });
        }, 10000);
        if (!res.ok) return { ok: false, error: 'HTTP ' + res.status + ' ' + (await res.text()).slice(0, 120) };
        return { ok: true, model: model || 'ok' };
      } catch (e) {
        return { ok: false, error: String(e.message || e) };
      }
    }

    case 'OPEN_SIDEPANEL':
      await openSidePanel(sender && sender.tab);
      return { ok: true };

    case 'ANKI_TEST': {
      // 1.9 AnkiConnect 连通性测试（扩展页调用；仅本机回环地址，无密钥）
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      try {
        const r = await capped(function (signal) {
          return fetch('http://127.0.0.1:8765', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            ...(signal ? { signal: signal } : {}),
            body: JSON.stringify({ action: 'version', version: 6 }),
          });
        }, 5000);
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        const d = await r.json();
        return { ok: true, version: d.result };
      } catch (e) {
        return { ok: false, error: String(e.message || e) };
      }
    }

    case 'ANKI_PUSH': {
      // 1.9 生词批量推送 Anki：addNote 逐条发（AnkiConnect 单条原子），返回成功/跳过明细。
      // Front/Back 与导出 TSV 同语义（句子卡 Front=中文译文）；词不存在/重复由 Anki 端 duplicate 判定。
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const settings2 = await getSettings();
      if (!settings2.ankiEnabled) return { ok: false, error: '设置里未开启 AnkiConnect' };
      const deck = String(settings2.ankiDeck || '新闻取词生词本').slice(0, 80) || '新闻取词生词本';
      const items = Array.isArray(msg.items) ? msg.items.slice(0, 500) : [];
      if (!items.length) return { ok: false, error: '没有可推送的词条' };
      // R21：合流用户自定义标签——items 契约保持 8 键不变（verify-r9 锁定），SW 端按 word
      // 从生词本回查 entry.tags，清洗（空白→下划线、截 40 字、去空去重）后并入 Anki note tags。
      const vocabForTags = await getVocab();
      const tagsByWord = new Map();
      for (const e of vocabForTags) {
        if (!e || !Array.isArray(e.tags) || !e.tags.length) continue;
        const w = normalizeWord(e.word);
        if (w && !tagsByWord.has(w)) tagsByWord.set(w, e.tags);
      }
      // R26：msg.onlyUnpushed=true 时服务端二次过滤已推词条（侧栏弹窗已按 ankiedAt 预过滤并
      // 显示计数，此处防御式兜底——旧版侧栏/直接调用不带该键时行为与旧版逐字节一致）。
      // 按 normalizeWord 匹配 ankiedAt；不在生词本的词条视为未推。返回体附 unpushedFiltered 计数。
      let workItems = items;
      let onlyUnpushedFiltered = 0;
      if (msg.onlyUnpushed === true) {
        const ankiedByWord = new Set();
        for (const e of vocabForTags) {
          if (e && e.ankiedAt) {
            const w = normalizeWord(e.word);
            if (w) ankiedByWord.add(w);
          }
        }
        if (ankiedByWord.size) {
          workItems = items.filter((it) => {
            const w = normalizeWord(it && it.word);
            if (w && ankiedByWord.has(w)) { onlyUnpushedFiltered += 1; return false; }
            return true;
          });
        }
      }
      if (!workItems.length) {
        const r0 = { ok: true, pushed: 0, skipped: [] };
        if (msg.onlyUnpushed === true) r0.unpushedFiltered = onlyUnpushedFiltered;
        return r0;
      }
      // R36：牌组不存在时自动建组——deckNames 探测 → 缺失则 createDeck；任一步失败降级不阻断
      // addNote 循环（Anki 端逐条报错进 skipped 的旧路径兜底，与未开启本逻辑时同表现）。
      // 返回体可选键 deckCreated（仿 R26 unpushedFiltered 先例）：仅真正新建了牌组才为 true，
      // 牌组已存在不带键（响应逐字节同旧版）、建组尝试失败为 false。items 8 键契约不受影响。
      let deckCreated;
      try {
        const dnRes = await capped(function (signal) {
          return fetch('http://127.0.0.1:8765', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            ...(signal ? { signal: signal } : {}),
            body: JSON.stringify({ action: 'deckNames', version: 6 }),
          });
        }, 8000);
        const dn = await dnRes.json();
        const names = (!dn.error && Array.isArray(dn.result)) ? dn.result : null;
        if (names && names.indexOf(deck) < 0) {
          const cdRes = await capped(function (signal) {
            return fetch('http://127.0.0.1:8765', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              ...(signal ? { signal: signal } : {}),
              body: JSON.stringify({ action: 'createDeck', version: 6, params: { deck } }),
            });
          }, 8000);
          const cd = await cdRes.json();
          deckCreated = !cd.error && cd.result !== false;
        }
      } catch (_) {
        deckCreated = false; // 探测/建组网络异常：降级放行 addNote 循环
      }
      let pushed = 0;
      const skipped = [];
      const pushedKeys = new Set(); // R25：推送成功的词（normalizeWord 归一），用于回写 ankiedAt
      // 1.62：失败原因分计——netFail=网络层失败（Anki 没开/端口不对）、ankiErr=Anki 业务错
      // （如重复卡拒绝）、emptySkip=front/back 为空未发请求。全部网络失败时返回体置可选键
      // allConnectFail（锁定语义「ANKI_PUSH 返回体加可选键安全」，R26 unpushedFiltered / R36
      // deckCreated 同先例）；混有任何 anki 业务错或成功时不置位（零误报：宁可不出提示）
      let netFail = 0, ankiErr = 0, emptySkip = 0;
      for (const it of workItems) {
        const isSent = it.pos === '句';
        const front = isSent ? String(it.meaning || '').slice(0, 200) : String(it.word || '').slice(0, 80);
        const backParts = isSent
          ? [it.sentence || it.word, it.title || '']
          : [it.phonetic, it.pos, it.meaning, it.defEn, it.sentence ? '例：' + it.sentence : ''].filter(Boolean);
        if (!front || !backParts.length) { skipped.push(String(it.word || '?')); emptySkip += 1; continue; }
        // R21：用户标签清洗并入（Anki tags 以空格分隔，故空白转下划线）
        const noteTags = ['news-vocab', 'stage' + (it.stage || 0)];
        const userTags0 = tagsByWord.get(normalizeWord(it.word)) || [];
        for (const tg of userTags0) {
          const clean = String(tg || '').trim().replace(/\s+/g, '_').slice(0, 40);
          if (clean && noteTags.indexOf(clean) < 0) noteTags.push(clean);
        }
        try {
          const r = await capped(function (signal) {
            return fetch('http://127.0.0.1:8765', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              ...(signal ? { signal: signal } : {}),
              body: JSON.stringify({
                action: 'addNote',
                version: 6,
                params: {
                  note: {
                    deckName: deck,
                    modelName: 'Basic',
                    fields: { Front: front, Back: backParts.join('<br>') },
                    tags: noteTags,
                    options: { allowDuplicate: false },
                  },
                },
              }),
            });
          }, 8000);
          const d = await r.json();
          if (d.error) { skipped.push(String(it.word || '?')); ankiErr += 1; continue; }
          pushed += 1;
          const wk = normalizeWord(it.word);
          if (wk) pushedKeys.add(wk); // R25：Anki 端确认成功才记录
        } catch (_) {
          skipped.push(String(it.word || '?'));
          netFail += 1;
        }
      }
      // R25：推送成功回写 entry.ankiedAt（侧栏行「已推」小标 + R26 仅推未推过滤的数据基础）。
      // items 只有 8 键无 id，按 normalizeWord 匹配，与 R21 标签回查同口径；生词本里没有
      // 对应词条的条目静默跳过。重复推送刷新时间戳。
      // R47 竞态修复：推送循环（每条 8s cap × 最多 500 条）期间生词本可能被并发改写
      // （SAVE_WORD / REVIEW_GRADE / DELETE_WORD / 侧栏编辑——R46 侦察实证本消息的读-改-写
      // 窗口可达分钟级，旧版把开头读到的快照整表写回，窗口内的收藏/评分/删除全被覆盖丢失）。
      // 改为写回前重读最新全表、只把 ankiedAt 合并到最新条目上（其余字段一律以最新表为准）：
      // 并发写入全保留、推送期间被删除的词条自然不复活（最新表里已没有它）；ankiedAt 语义
      // 不变（推送成功才记、重复推送刷新时间戳、again 清除后若词条又被推送则如实再记——
      // 推送事实先行于评分复位，与旧版同口径）。重读异常回落旧快照写回（宁可丢并发变更
      // 也不丢推送记录——storage 异常时 getVocab/saveVocab 大概率同源失败，此路几乎不可达）。
      if (pushedKeys.size) {
        const nowMs = Date.now();
        let touched = false;
        try {
          const fresh = await getVocab();
          for (const e of fresh) {
            if (e && pushedKeys.has(normalizeWord(e.word)) && e.ankiedAt !== nowMs) {
              e.ankiedAt = nowMs;
              touched = true;
            }
          }
          if (touched) await saveVocab(fresh);
        } catch (_) {
          for (const e of vocabForTags) {
            if (e && pushedKeys.has(normalizeWord(e.word)) && e.ankiedAt !== nowMs) {
              e.ankiedAt = nowMs;
              touched = true;
            }
          }
          if (touched) await saveVocab(vocabForTags);
        }
      }
      const result = { ok: true, pushed: pushed, skipped: skipped };
      const attempted = workItems.length - emptySkip; // 实际发出 addNote 请求的条数
      if (attempted > 0 && pushed === 0 && ankiErr === 0 && netFail === attempted) {
        result.allConnectFail = true; // 1.62：全军覆没=连接失败（侧栏据此提示原因）
      }
      if (msg.onlyUnpushed === true) result.unpushedFiltered = onlyUnpushedFiltered; // R26：可选键
      if (deckCreated === true) result.deckCreated = true; // R36：可选键（仅真新建牌组时出现）
      return result;
    }

    default:
      return { ok: false, error: 'unknown type ' + (msg && msg.type) };
  }
}
