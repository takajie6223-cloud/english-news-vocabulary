// 统一存储
// - 非敏感设置：chrome.storage.sync（跨设备）
// - 密钥 llmApiKey：仅 chrome.storage.local（禁止进 Google 同步）
// - 生词本：chrome.storage.local（内容不进 sync，避免词汇/例句上传）

export const DEFAULT_SETTINGS = {
  translateSource: 'auto', // auto | google | mymemory | localOnly | localLLM
  enableLLM: false,
  llmBaseUrl: 'http://127.0.0.1:11434/v1',
  llmModel: 'qwen3.5:9b',
  llmApiKey: '',
  fontSize: 15,
  bubbleDensity: 'full', // full=完整（搭配/词源/实体/defEn）| compact=简洁（释义+音标+例句+词频）
  sentenceDefault: true,
  enableSelection: true,
  hotkeysHint: true,
  allSites: false, // 全网站开放（1.5.0）
  ttsVoiceName: '',
  ttsRate: 1,
  // —— 1.6 新增共享设置（与 service-worker.js 内 DEFAULT_SETTINGS / toContentSettings 同步维护）——
  pageHighlight: true, // 页内已收藏生词荧光标记
  ytPauseOnLookup: true, // YouTube 点字幕取词时自动暂停播放
  autoPronounceReview: false, // 复习卡片自动朗读
  reviewReminder: false, // 1.7 每天 20:00 复习提醒通知（SW alarms + notifications）
  ankiEnabled: false, // 1.9 AnkiConnect 本地推送（127.0.0.1:8765，SW 端 DEFAULT_SETTINGS 同步维护）
  ankiDeck: '新闻取词生词本', // Anki 目标牌组
  readStatsEnabled: true, // R15 阅读时长统计（content 端心跳记录各站停留，侧栏概览展示今日阅读分钟）
  fsrsIntervalScale: 1, // R17 FSRS 用户间隔倍率（0.5–2.0，1=原速；复习落账与预览共用）
  spellingMode: false, // R35 复习拼写模式（单词卡正面出中文释义考拼写；句子卡回退翻面）
  dailyNewLimit: 0, // R35 每日新词上限（0=不限；新词按 dueAt 升序取限额，今日已学新词计入）
  clozeMode: false, // R36 例句填空模式（单词卡正面出例句挖空考拼写；与 spellingMode 互斥，spell 优先）
  lookupHistoryPersist: false, // R38 查词历史持久化（默认 false=session 会话级；开启后 local 跨会话）
  overduePriority: false, // R40 复习优先（默认 false=dueAt 升序混排；开启后到期复习词先于新词）
  csvColumns: [], // R49 CSV 列模板（sidepanel 消费；默认 []=旧 4 列复合格式逐字节；非空=按所选字段键出列；不进 toContentSettings）
  lookupTrigger: 'click', // 单词取词触发方式：click | dblclick | alt-click
  autoPauseShadowing: false, // 视频逐句停顿跟读（句末自动暂停）
  highlightMode: 'all', // 页内荧光范围：all（全部生词） | learning（仅在学/未毕业）
};

const SETTINGS_KEY = 'settings';
const SECRETS_KEY = 'secrets';
const VOCAB_KEY = 'vocab';

/** content script 只应拿到这些（绝不含密钥）。
 *  与 SW 内同名函数保持同字段集（1.5.3 统一）：任何新增 UI 配置两边都要同步加。 */
export function toContentSettings(settings) {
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

function splitPatch(patch) {
  const secrets = {};
  const rest = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (k === 'llmApiKey') secrets[k] = v;
    else rest[k] = v;
  }
  return { secrets, rest };
}

export async function getSettings() {
  const sync = await chrome.storage.sync.get(SETTINGS_KEY);
  const local = await chrome.storage.local.get(SECRETS_KEY);
  return {
    ...DEFAULT_SETTINGS,
    ...(sync[SETTINGS_KEY] || {}),
    ...(local[SECRETS_KEY] || {}),
  };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  const { secrets, rest } = splitPatch(next);

  // sync 中永远不落密钥
  const syncPayload = { ...rest };
  delete syncPayload.llmApiKey;
  await chrome.storage.sync.set({ [SETTINGS_KEY]: syncPayload });
  await chrome.storage.local.set({ [SECRETS_KEY]: { llmApiKey: secrets.llmApiKey || '' } });
  return next;
}

export function isValidLlmBaseUrl(url) {
  const u = String(url || '').trim();
  if (!u) return true;
  try {
    const parsed = new URL(u);
    // 公网只允许 https；本机千问/Ollama 等允许 http://127.0.0.1|localhost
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

export async function getVocab() {
  const data = await chrome.storage.local.get(VOCAB_KEY);
  return Array.isArray(data[VOCAB_KEY]) ? data[VOCAB_KEY] : [];
}

// R48：生词本写失败可观测（R46 侦察风险清单 ①——quota 写满/storage 异常时 set 抛错，旧版
// 调用方 try/catch 吞掉后静默丢失，用户无感知）。模块级最后写失败记录 + 查询 getter：sidepanel
// 的 #rv-stor-warn 横幅消费显示「保存失败」红条（与容量预警同位同族），写成功即清除（横幅随之
// 解除）。作用域=本页面实例（sidepanel/popup/options 各自模块实例只见自己的失败——跨页传播
// 不做）；SW 侧写失败走既有 skipped/error 返回通道（SW 有同形副本不经此文件，不受影响）。
let lastVocabWriteError = null; // { ts, message } | null

export function getLastVocabWriteError() {
  return lastVocabWriteError;
}

export async function saveVocab(list) {
  try {
    await chrome.storage.local.set({ [VOCAB_KEY]: list });
    lastVocabWriteError = null; // 成功即清除失败态（横幅随之解除；成功路径语义与旧版逐字节一致）
  } catch (err) {
    lastVocabWriteError = { ts: Date.now(), message: String((err && err.message) || err || 'storage write failed') };
    throw err; // 调用方既有 try/catch 语义不变（该抛照抛——只追加记录，不改错误传播）
  }
  return list;
}

export function normalizeWord(w) {
  return String(w || '').trim().toLowerCase().replace(/^[^\w'-]+|[^\w'-]+$/g, '');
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
  const list = await getVocab();
  return list.find((x) => normalizeWord(x.word) === key) || null;
}

export async function removeWord(id) {
  const list = await getVocab();
  const next = list.filter((x) => x.id !== id);
  await saveVocab(next);
  return next;
}
