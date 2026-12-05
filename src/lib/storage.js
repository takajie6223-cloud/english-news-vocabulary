// 统一存储
// - 非敏感设置：chrome.storage.sync（跨设备）
// - 密钥 llmApiKey / liveCapApiKey：仅 chrome.storage.local（禁止进 Google 同步）
// - 生词本：IndexedDB (idb.js) 主存 + O(1) 单卡写入 (putCard/patchCard/deleteCard) +
//           轻量荧光投影 rvHighlightKeys + chrome.storage.local['vocab'] 兼容回落/迁移

import {
  hasIndexedDB,
  idbGet,
  idbPut,
  idbDelete,
  idbGetAll,
  idbCount,
  idbGetAllByIndex,
  idbBulkSyncCards,
  idbBulkPatchCards,
  idbBulkPutEncounters,
} from './idb.js';

export const DEFAULT_SETTINGS = {
  translateSource: 'auto', // auto | google | mymemory | localOnly | localLLM
  enableLLM: false,
  preferLlmForContext: true, // 有上下文时优先使用 LLM（翻译质量优先）
  llmBaseUrl: 'http://127.0.0.1:11434/v1',
  llmModel: 'qwen3.5:9b',
  llmApiKey: '',
  fontSize: 15,
  bubbleDensity: 'full', // full=完整（搭配/词源/实体/defEn）| compact=简洁（释义+音标+例句+词频）
  themeMode: 'auto', // auto | light | dark
  sentenceDefault: true,
  enableSelection: true,
  hotkeysHint: true,
  allSites: false, // 全网站开放（1.5.0）
  ttsVoiceName: '',
  ttsRate: 1,
  autoPronounceLookup: true, // 单击/双击单词查词时自动发音（0ms 响应）
  fastSentenceFirst: true, // 整句翻译先并发快速直译秒出，再后台 LLM 精修
  // —— 1.6 新增共享设置（与 service-worker.js 内 DEFAULT_SETTINGS / toContentSettings 同步维护）——
  pageHighlight: true, // 页内已收藏生词荧光标记
  ytPauseOnLookup: true, // YouTube 点字幕取词时自动暂停播放
  autoPronounceReview: false, // 复习卡片自动朗读
  reviewReminder: false, // 1.7 每天定时复习提醒通知（SW alarms + notifications）
  reminderHour: 20, // 提醒小时（0–23，默认 20:00；兼容旧数据无该字段）
  ankiEnabled: false, // 1.9 AnkiConnect 本地推送（127.0.0.1:8765，SW 端 DEFAULT_SETTINGS 同步维护）
  ankiDeck: '新闻取词生词本', // Anki 目标牌组
  readStatsEnabled: true, // R15 阅读时长统计（content 端心跳记录各站停留，侧栏概览展示今日阅读分钟）
  fsrsIntervalScale: 1, // R17 FSRS 用户间隔倍率（0.5–2.0，1=原速；复习落账与预览共用）
  desiredRetention: 0.90, // FSRS-5 目标记忆保留率（0.70–0.97，默认 0.90）
  spellingMode: false, // R35 复习拼写模式（单词卡正面出中文释义考拼写；句子卡回退翻面）
  dailyNewLimit: 0, // R35 每日新词上限（0=不限；新词按 dueAt 升序取限额，今日已学新词计入）
  dailyReviewLimit: 0, // 每日复习上限（0=不限；已学到期复习词按限额放行，防止积压焦虑）
  dailyGoal: 20, // 今日学习目标词数（0=隐藏进度条；默认 20，无打扰轻量激励）
  sortByRetrievability: false, // 按记忆保留率最低优先排复习队列（false=按 dueAt 升序）
  clozeMode: false, // R36 例句填空模式（单词卡正面出例句挖空考拼写；与 spellingMode 互斥，spell 优先）
  lookupHistoryPersist: false, // R38 查词历史持久化（默认 false=session 会话级；开启后 local 跨会话）
  overduePriority: false, // R40 复习优先（默认 false=dueAt 升序混排；开启后到期复习词先于新词）
  csvColumns: [], // R49 CSV 列模板（sidepanel 消费；默认 []=旧 4 列复合格式逐字节；非空=按所选字段键出列；不进 toContentSettings）
  lookupTrigger: 'click', // 单词取词触发方式：click | dblclick | alt-click
  autoPauseShadowing: false, // 视频逐句停顿跟读（句末自动暂停）
  autoResumeVideo: true, // 查词气泡关闭后自动恢复此前播放的视频
  ytDualOverlay: true, // YouTube Shadow DOM 双语交互字幕覆盖层
  twitchEnabled: true, // Twitch 直播/VOD 字幕与聊天俚语增强
  xAdapterEnabled: true, // X/Twitter 非破坏性高亮与 Thread 精读适配
  preReadBrief: true, // 侧栏伴读预习摘要（CEFR/生词密度）
  highlightMode: 'all', // 页内荧光范围：all（全部生词） | learning（仅在学/未毕业）
  dictationMode: false, // 听写模式
  collocDrillMode: false, // 搭配训练模式
  requeueAgain: false, // 同轮错词重插
  liveCapBackend: 'whisper', // 实时字幕识别后端：whisper | deepgram
  deepgramModel: 'nova-3', // Deepgram 模型：nova-3 (keyterm) | nova-2-general (keywords)
  liveCapWhisperUrl: 'http://127.0.0.1:18080/inference', // Whisper HTTP 服务（兼容 whisper-server 与 /v1/audio/transcriptions）
  liveCapWhisperModel: 'whisper-1', // OpenAI 兼容接口模型名
  liveCapBilingual: true, // 实时字幕黑框默认显示双语中文翻译
  liveCapKeyterms: '', // Deepgram keyterm/keywords 专词/游戏术语逗号分隔列表
  liveCapApiKey: '', // Deepgram / OpenAI / Groq Whisper 密钥（仅存 local secrets，绝不进 sync）
  ttsEngine: 'edge', // 朗读引擎：edge（免费微软神经网络）| system（系统 speechSynthesis）
  edgeTtsVoice: 'en-US-AriaNeural', // Edge 神经网络朗读音色
  ankiModelName: 'Basic', // 自定义 Anki 笔记模板名称
  ankiFieldMap: { front: 'Front', back: 'Back' }, // Anki 映射字段名
  syncType: '', // 云同步类型：'' | webdav | gist | notion | readwise
  syncConfig: { url: '', username: '', gistId: '', pageId: '', tag: 'english-vocab' }, // 非敏感同步配置
  syncToken: '', // Gist / Notion / Readwise 令牌（仅存 local secrets）
  syncPassword: '', // WebDAV 密码（仅存 local secrets）
  syncPassphrase: '', // 端到端加密口令（仅存 local secrets）
};

export const SECRET_SETTING_KEYS = new Set([
  'llmApiKey',
  'liveCapApiKey',
  'syncToken',
  'syncPassword',
  'syncPassphrase',
]);

const SETTINGS_KEY = 'settings';
const SECRETS_KEY = 'secrets';
const VOCAB_KEY = 'vocab';
const IDB_MIGRATED_KEY = 'rvIdbMigrated';
export const HIGHLIGHT_KEYS_KEY = 'rvHighlightKeys';

/** content script 只应拿到这些（绝不含密钥）。
 *  与 SW 内同名函数保持同字段集（1.5.3 统一）：任何新增 UI 配置两边都要同步加。 */
export function toContentSettings(settings) {
  return {
    translateSource: settings.translateSource,
    fontSize: settings.fontSize,
    bubbleDensity: settings.bubbleDensity === 'compact' ? 'compact' : 'full',
    themeMode: (settings.themeMode === 'light' || settings.themeMode === 'dark') ? settings.themeMode : 'auto',
    sentenceDefault: settings.sentenceDefault,
    enableSelection: settings.enableSelection,
    hotkeysHint: settings.hotkeysHint,
    enableLLM: settings.enableLLM,
    preferLlmForContext: settings.preferLlmForContext !== false,
    ttsVoiceName: settings.ttsVoiceName || '',
    ttsRate: Number(settings.ttsRate) || 1,
    autoPronounceLookup: settings.autoPronounceLookup !== false,
    fastSentenceFirst: settings.fastSentenceFirst !== false,
    pageHighlight: settings.pageHighlight !== false,
    ytPauseOnLookup: settings.ytPauseOnLookup !== false,
    autoPronounceReview: !!settings.autoPronounceReview,
    readStatsEnabled: settings.readStatsEnabled !== false,
    lookupTrigger: (settings.lookupTrigger === 'dblclick' || settings.lookupTrigger === 'alt-click') ? settings.lookupTrigger : 'click',
    autoPauseShadowing: !!settings.autoPauseShadowing,
    autoResumeVideo: settings.autoResumeVideo !== false,
    ytDualOverlay: settings.ytDualOverlay !== false,
    twitchEnabled: settings.twitchEnabled !== false,
    xAdapterEnabled: settings.xAdapterEnabled !== false,
    preReadBrief: settings.preReadBrief !== false,
    highlightMode: settings.highlightMode === 'learning' ? 'learning' : 'all',
    liveCapBilingual: settings.liveCapBilingual !== false,
    liveCapBackend: settings.liveCapBackend === 'deepgram' ? 'deepgram' : 'whisper',
    ttsEngine: settings.ttsEngine === 'system' ? 'system' : 'edge',
    edgeTtsVoice: String(settings.edgeTtsVoice || 'en-US-AriaNeural'),
  };
}

function splitPatch(patch) {
  const secrets = {};
  const rest = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (SECRET_SETTING_KEYS.has(k)) secrets[k] = v;
    else rest[k] = v;
  }
  return { secrets, rest };
}

export async function getSettings() {
  const sync = await chrome.storage.sync.get(SETTINGS_KEY);
  const local = await chrome.storage.local.get(SECRETS_KEY);
  const rawSync = sync[SETTINGS_KEY] || {};
  return {
    ...DEFAULT_SETTINGS,
    ...rawSync,
    ankiFieldMap: {
      ...DEFAULT_SETTINGS.ankiFieldMap,
      ...(rawSync.ankiFieldMap && typeof rawSync.ankiFieldMap === 'object' ? rawSync.ankiFieldMap : {}),
    },
    syncConfig: {
      ...DEFAULT_SETTINGS.syncConfig,
      ...(rawSync.syncConfig && typeof rawSync.syncConfig === 'object' ? rawSync.syncConfig : {}),
    },
    ...(local[SECRETS_KEY] || {}),
  };
}

const _inProcLocks = new Map();

/** 跨上下文互斥锁（优先使用 origin 共享的 Web Locks API，缺失时退回进程内队列）。
 *  注意：fn 内部不得再申请同名锁（Web Locks 不可重入）。 */
export function withLock(name, fn) {
  const key = String(name || 'default');
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request('rv:' + key, () => fn());
  }
  const prev = _inProcLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(() => {}, () => {});
  _inProcLocks.set(key, cleanup);
  return next;
}

export function withVocabLock(fn) {
  return withLock('vocab', fn);
}

export function safeAssign(target, ...sources) {
  const out = target || {};
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of Object.keys(src)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = src[k];
    }
  }
  return out;
}

export function saveSettings(patch) {
  return withLock('settings', async () => {
    const current = await getSettings();
    const next = safeAssign({}, current, patch || {});
    const { secrets, rest } = splitPatch(next);

    // sync 中永远不落密钥
    const syncPayload = safeAssign({}, rest);
    const secretsPayload = {};
    for (const secretKey of SECRET_SETTING_KEYS) {
      delete syncPayload[secretKey];
      secretsPayload[secretKey] = secrets[secretKey] || '';
    }
    await chrome.storage.sync.set({ [SETTINGS_KEY]: syncPayload });
    await chrome.storage.local.set({ [SECRETS_KEY]: secretsPayload });
    return next;
  });
}

export function isValidLlmBaseUrl(url) {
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
  } catch {
    return false;
  }
}

export const LLM_PRESETS = {
  ollama: { llmBaseUrl: 'http://127.0.0.1:11434/v1', llmModel: 'qwen3.5:9b', label: 'Ollama · 本机千问（qwen3.5:9b，本机实测机型）' },
  lmstudio: { llmBaseUrl: 'http://127.0.0.1:1234/v1', llmModel: 'qwen3.5-4b', label: 'LM Studio' },
  vllm: { llmBaseUrl: 'http://127.0.0.1:8000/v1', llmModel: 'qwen3.5-4b', label: 'vLLM / 本地服务' },
  deepseek: { llmBaseUrl: 'https://api.deepseek.com/v1', llmModel: 'deepseek-chat', label: 'DeepSeek 官方 API（云端，需在下方填密钥）' },
};

function toHighlightEntry(x) {
  if (!x || typeof x !== 'object' || x.pos === '句') return null;
  const word = String(x.word || '').trim();
  const wordNorm = normalizeWord(word);
  if (!wordNorm) return null;
  return {
    id: String(x.id || ''),
    word,
    wordNorm,
    meaning: String(x.meaning || '').slice(0, 120),
    phonetic: String(x.phonetic || '').slice(0, 60),
    pos: String(x.pos || '').slice(0, 20),
    stage: Number(x.stage) || 0,
    graduated: x.graduated === true,
  };
}

/** 增量更新 chrome.storage.local['rvHighlightKeys']，避免全表扫描重建。 */
export async function patchHighlightKey(cardOrWord, add = true) {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return [];
    const data = await chrome.storage.local.get(HIGHLIGHT_KEYS_KEY);
    const cur = Array.isArray(data[HIGHLIGHT_KEYS_KEY]) ? data[HIGHLIGHT_KEYS_KEY].slice() : [];
    const isObj = cardOrWord && typeof cardOrWord === 'object';
    const targetId = isObj ? String(cardOrWord.id || '') : '';
    const targetNorm = normalizeWord(isObj ? cardOrWord.word : cardOrWord);
    const filtered = cur.filter((item) => {
      if (!item) return false;
      if (targetId && item.id === targetId) return false;
      if (targetNorm && item.wordNorm === targetNorm) return false;
      return true;
    });
    if (add && isObj) {
      const entry = toHighlightEntry(cardOrWord);
      if (entry) filtered.unshift(entry);
    }
    await chrome.storage.local.set({ [HIGHLIGHT_KEYS_KEY]: filtered });
    return filtered;
  } catch (_) {
    return [];
  }
}

/** 轻量荧光投影：全量重建 chrome.storage.local['rvHighlightKeys']。 */
export async function syncHighlightProjection(vocab) {
  const items = Array.isArray(vocab) ? vocab : [];
  const projection = [];
  for (const x of items) {
    const entry = toHighlightEntry(x);
    if (entry) projection.push(entry);
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
      await chrome.storage.local.set({ [HIGHLIGHT_KEYS_KEY]: projection });
    }
  } catch (_) {}
  return projection;
}

/** 读取生词本：优先使用 IndexedDB 'cards'；若尚未迁入则做一次性加锁迁移并清理 legacy chrome.storage.local['vocab']。 */
export async function getVocab() {
  if (hasIndexedDB()) {
    try {
      const count = await idbCount('cards');
      if (count > 0) {
        const rows = await idbGetAll('cards');
        return rows.sort((a, b) => (Number(b && b.updatedAt) || Number(b && b.createdAt) || 0) - (Number(a && a.updatedAt) || Number(a && a.createdAt) || 0));
      }
      return await withLock('vocab-migrate', async () => {
        const recount = await idbCount('cards');
        if (recount > 0) {
          const rows = await idbGetAll('cards');
          return rows.sort((a, b) => (Number(b && b.updatedAt) || Number(b && b.createdAt) || 0) - (Number(a && a.updatedAt) || Number(a && a.createdAt) || 0));
        }
        const migFlag = await chrome.storage.local.get([IDB_MIGRATED_KEY, VOCAB_KEY]);
        if (migFlag[IDB_MIGRATED_KEY]) {
          if (migFlag[VOCAB_KEY] !== undefined) {
            await chrome.storage.local.remove(VOCAB_KEY).catch(() => {});
          }
          return [];
        }
        const legacy = Array.isArray(migFlag[VOCAB_KEY]) ? migFlag[VOCAB_KEY] : [];
        if (legacy.length > 0) {
          await idbBulkSyncCards(legacy, normalizeWord);
          const verifiedCount = await idbCount('cards').catch(() => 0);
          if (verifiedCount > 0) {
            await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true }).catch(() => {});
            await chrome.storage.local.remove(VOCAB_KEY).catch(() => {});
          }
          return legacy;
        }
        await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true }).catch(() => {});
        return [];
      });
    } catch (_) {}
  }
  const data = await chrome.storage.local.get(VOCAB_KEY);
  return Array.isArray(data[VOCAB_KEY]) ? data[VOCAB_KEY] : [];
}

let lastVocabWriteError = null; // { ts, message } | null

export function getLastVocabWriteError() {
  return lastVocabWriteError;
}

/** O(1) 单卡写入：直写 IndexedDB 'cards' + 增量更新 rvHighlightKeys（无 IndexedDB 时回退整表写）。 */
export async function putCard(card) {
  if (!card || typeof card !== 'object' || !card.id) return null;
  const wordNorm = normalizeWord(card.word);
  const record = { ...card, wordNorm };
  if (hasIndexedDB()) {
    try {
      await idbPut('cards', record);
      await patchHighlightKey(record, true);
      await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true, rvVocabRev: Date.now() }).catch(() => {});
      lastVocabWriteError = null;
      return record;
    } catch (err) {
      lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'idb putCard failed') };
      throw err;
    }
  }
  return withVocabLock(async () => {
    const list = await getVocab();
    const idx = list.findIndex((x) => x && x.id === card.id);
    if (idx >= 0) list[idx] = record;
    else list.unshift(record);
    await saveVocab(list);
    return record;
  });
}

/** O(1) 单卡局部更新：按 id 加单卡互斥锁读-改-写并回写 IndexedDB，避免并发丢更新。 */
export async function patchCard(id, patch) {
  if (!id || !patch || typeof patch !== 'object') return null;
  if (hasIndexedDB()) {
    return withLock('card:' + String(id), async () => {
      let existing = await idbGet('cards', String(id)).catch(() => null);
      if (!existing) {
        const list = await getVocab();
        existing = list.find((x) => x && x.id === id) || null;
      }
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id, updatedAt: patch.updatedAt || Date.now() };
      return putCard(next);
    });
  }
  return withVocabLock(async () => {
    const list = await getVocab();
    const idx = list.findIndex((x) => x && x.id === id);
    if (idx < 0) return null;
    const next = { ...list[idx], ...patch, id: list[idx].id, updatedAt: patch.updatedAt || Date.now() };
    list[idx] = next;
    await saveVocab(list);
    return next;
  });
}

/** O(K) 批量局部写入卡片：单事务写 IDB + 合并更新荧光投影 + 单次 rvVocabRev 通知。 */
export async function patchCards(cards) {
  const safeCards = (Array.isArray(cards) ? cards : []).filter((c) => c && typeof c === 'object' && c.id);
  if (!safeCards.length) return [];
  if (hasIndexedDB()) {
    try {
      const normalized = safeCards.map((c) => ({ ...c, wordNorm: normalizeWord(c.word) }));
      await idbBulkPatchCards(normalized, normalizeWord);
      const all = await idbGetAll('cards').catch(() => null);
      if (Array.isArray(all)) await syncHighlightProjection(all);
      await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true, rvVocabRev: Date.now() }).catch(() => {});
      lastVocabWriteError = null;
      return normalized;
    } catch (err) {
      lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'idb patchCards failed') };
      throw err;
    }
  }
  return withVocabLock(async () => {
    const list = await getVocab();
    const byId = new Map(list.map((x, idx) => [x && x.id, idx]));
    for (const c of safeCards) {
      const idx = byId.get(c.id);
      const rec = { ...c, wordNorm: normalizeWord(c.word) };
      if (idx !== undefined) list[idx] = rec;
      else list.unshift(rec);
    }
    await saveVocab(list);
    return safeCards;
  });
}

/** 批量导入遭遇记录到 IndexedDB（用于 JSON/JSONL 备份恢复与词形合并）。 */
export async function restoreEncounters(encounters) {
  if (!hasIndexedDB() || !Array.isArray(encounters) || !encounters.length) return 0;
  const clean = [];
  for (const en of encounters) {
    if (!en || typeof en !== 'object' || !en.cardId) continue;
    const now = Number(en.capturedAt) || Date.now();
    clean.push({
      encounterId: String(en.encounterId || ('enc_' + now + '_' + Math.random().toString(36).slice(2, 8))),
      cardId: String(en.cardId),
      sourceType: String(en.sourceType || 'article').slice(0, 32),
      url: safeHttpUrl(en.url || ''),
      title: String(en.title || '').slice(0, 300),
      snippet: String(en.snippet || en.sentence || '').slice(0, 2000),
      translation: String(en.translation || '').slice(0, 1000),
      senseKey: String(en.senseKey || '').slice(0, 120),
      capturedAt: now,
      meta: safeAssign({}, en.meta && typeof en.meta === 'object' ? en.meta : {}),
    });
  }
  if (!clean.length) return 0;
  return idbBulkPutEncounters(clean).catch(() => 0);
}

/** O(1) 单卡删除：删除 IDB 记录 + 关联遭遇 + 荧光投影（无 IndexedDB 时回退整表写）。 */
export async function deleteCard(id) {
  if (!id) return false;
  if (hasIndexedDB()) {
    try {
      const existing = await idbGet('cards', String(id)).catch(() => null);
      await idbDelete('cards', String(id));
      await patchHighlightKey(existing || { id: String(id) }, false);
      const encs = await idbGetAllByIndex('encounters', 'cardId', String(id)).catch(() => []);
      await Promise.all(encs.map((r) => (r && r.encounterId ? idbDelete('encounters', r.encounterId) : null)));
      await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true, rvVocabRev: Date.now() }).catch(() => {});
      lastVocabWriteError = null;
      return true;
    } catch (err) {
      lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'idb deleteCard failed') };
      throw err;
    }
  }
  await removeWord(id);
  return true;
}

export async function saveVocab(list) {
  const safeList = Array.isArray(list) ? list : [];
  if (hasIndexedDB()) {
    try {
      await idbBulkSyncCards(safeList, normalizeWord);
      await syncHighlightProjection(safeList);
      await chrome.storage.local.set({ [IDB_MIGRATED_KEY]: true, rvVocabRev: Date.now() }).catch(() => {});
      // 已全面切至 IndexedDB，清理遗留 chrome.storage.local['vocab'] 避免冗余占用
      await chrome.storage.local.remove(VOCAB_KEY).catch(() => {});
      lastVocabWriteError = null;
      return safeList;
    } catch (err) {
      lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'idb save failed') };
      throw err;
    }
  }
  try {
    await chrome.storage.local.set({ [VOCAB_KEY]: safeList });
    lastVocabWriteError = null;
  } catch (err) {
    lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'storage write failed') };
    throw err;
  }
  syncHighlightProjection(safeList).catch(() => {});
  return safeList;
}

/** 写入或更新一条多源上下文遭遇记录（IndexedDB 'encounters' 存储；Node 环境无 indexedDB 时安全回退）。 */
export async function upsertEncounter(cardId, encounter) {
  if (!cardId || !encounter || typeof encounter !== 'object') return null;
  const now = Number(encounter.capturedAt) || Date.now();
  const safeUrl = safeHttpUrl(encounter.url || '');
  const snippet = String(encounter.snippet || encounter.sentence || '').slice(0, 2000);
  const sourceType = String(encounter.sourceType || 'article').slice(0, 32);
  const meta = safeAssign({}, encounter.meta && typeof encounter.meta === 'object' ? encounter.meta : {});
  if (encounter.videoTimeSec != null && meta.videoTimeSec == null) meta.videoTimeSec = Number(encounter.videoTimeSec) || 0;
  if (encounter.endTimeSec != null && meta.endTimeSec == null) meta.endTimeSec = Number(encounter.endTimeSec) || 0;
  if (encounter.audioClipId && !meta.audioClipId) meta.audioClipId = String(encounter.audioClipId);
  if (encounter.tweetAuthor && !meta.tweetAuthor) meta.tweetAuthor = String(encounter.tweetAuthor).slice(0, 120);
  if (encounter.threadUrl && !meta.threadUrl) meta.threadUrl = safeHttpUrl(encounter.threadUrl);
  if (encounter.channel && !meta.channel) meta.channel = String(encounter.channel).slice(0, 120);
  if (encounter.game && !meta.game) meta.game = String(encounter.game).slice(0, 120);

  let encounterId = String(encounter.encounterId || '').trim();
  if (!encounterId && hasIndexedDB()) {
    try {
      const existing = await idbGetAllByIndex('encounters', 'cardId', String(cardId));
      const dup = existing.find((e) => e && e.url === safeUrl && e.snippet === snippet && e.sourceType === sourceType);
      if (dup) encounterId = dup.encounterId;
    } catch (_) {}
  }
  if (!encounterId) {
    encounterId = 'enc_' + now + '_' + Math.random().toString(36).slice(2, 8);
  }

  const record = {
    encounterId,
    cardId: String(cardId),
    sourceType,
    url: safeUrl,
    title: String(encounter.title || '').slice(0, 300),
    snippet,
    translation: String(encounter.translation || '').slice(0, 1000),
    senseKey: String(encounter.senseKey || '').slice(0, 120),
    capturedAt: now,
    meta,
  };

  if (hasIndexedDB()) {
    try {
      await idbPut('encounters', record);
    } catch (_) {}
  }
  return record;
}

/** 获取指定词条的多源上下文遭遇记录（按 capturedAt 降序）。 */
export async function getEncountersForCard(cardId) {
  if (!cardId || !hasIndexedDB()) return [];
  try {
    const rows = await idbGetAllByIndex('encounters', 'cardId', String(cardId));
    return rows.sort((a, b) => (Number(b && b.capturedAt) || 0) - (Number(a && a.capturedAt) || 0));
  } catch (_) {
    return [];
  }
}

export function normalizeWord(w) {
  return String(w || '')
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .toLowerCase()
    .replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

export function safeHttpUrl(u) {
  try {
    const parsed = new URL(String(u || ''));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    /* ignore */
  }
  return '';
}

export async function findWord(word) {
  const key = normalizeWord(word);
  if (!key) return null;
  if (hasIndexedDB()) {
    try {
      const count = await idbCount('cards');
      if (count > 0) {
        const hits = await idbGetAllByIndex('cards', 'wordNorm', key);
        if (hits && hits.length) return hits[0];
      }
    } catch (_) {}
  }
  const list = await getVocab();
  return list.find((x) => normalizeWord(x.word) === key) || null;
}

/** O(1) 按字面或词元（lemma）查找已有生词卡（供 dict-engine 收词去重合并词形）。
 *  先查 word 的 wordNorm 索引；未命中且 lemma 不同时再查 lemma；
 *  同时兼容已有卡片 forms[] 中收录过的屈折形。返回命中的 card 对象或 null。 */
export async function findWordOrLemma(word, lemma = '') {
  const key = normalizeWord(word);
  const lemKey = normalizeWord(lemma);
  if (!key && !lemKey) return null;
  if (hasIndexedDB()) {
    try {
      const count = await idbCount('cards');
      if (count > 0) {
        if (key) {
          const exact = await idbGetAllByIndex('cards', 'wordNorm', key);
          if (exact && exact.length) return exact[0];
        }
        if (lemKey && lemKey !== key) {
          const byLem = await idbGetAllByIndex('cards', 'wordNorm', lemKey);
          if (byLem && byLem.length) return byLem[0];
        }
        return null;
      }
    } catch (_) {}
  }
  const list = await getVocab();
  if (key) {
    const exact = list.find((x) => x && normalizeWord(x.word) === key);
    if (exact) return exact;
  }
  if (lemKey && lemKey !== key) {
    const byLem = list.find((x) => x && normalizeWord(x.word) === lemKey);
    if (byLem) return byLem;
  }
  if (key) {
    const byForm = list.find((x) => x && Array.isArray(x.forms) && x.forms.some((f) => normalizeWord(f) === key));
    if (byForm) return byForm;
  }
  return null;
}

/** 按 id O(1) 读取单条词卡（供 service-worker REVIEW_GRADE 替代全表扫描）。 */
export async function getCardById(id) {
  if (!id) return null;
  if (hasIndexedDB()) {
    try {
      const hit = await idbGet('cards', String(id));
      if (hit) return hit;
    } catch (_) {}
  }
  const list = await getVocab();
  return list.find((x) => x && x.id === id) || null;
}

export async function removeWord(id) {
  if (hasIndexedDB()) {
    await deleteCard(id);
    return getVocab();
  }
  return withVocabLock(async () => {
    const list = await getVocab();
    const next = list.filter((x) => x.id !== id);
    await saveVocab(next);
    return next;
  });
}
