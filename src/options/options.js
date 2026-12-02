import { getSettings, saveSettings, toContentSettings, isValidLlmBaseUrl, LLM_PRESETS, getVocab, saveVocab, DEFAULT_SETTINGS } from '../lib/storage.js';
import { toJsonBackup, downloadText, stamp } from '../lib/export.js'; // 1.7 数据管理：JSON 备份导出（与侧栏同一套函数）

const ids = [
  'translateSource',
  'fontSize',
  'bubbleDensity',
  'enableSelection',
  'sentenceDefault',
  'hotkeysHint',
  'enableLLM',
  'llmBaseUrl',
  'llmModel',
  'llmApiKey',
  'pageHighlight', // 1.6 R4 学习偏好三开关
  'ytPauseOnLookup',
  'autoPronounceReview',
  'readStatsEnabled', // R16 阅读统计开关（R15 遗留接线：content 端心跳计时消费该字段）
  'reviewReminder', // 1.7 每天 20:00 复习提醒（SW 闹钟读这个设置）
  'ankiEnabled', // 1.9 AnkiConnect 本地推送（SW 端 ANKI_PUSH 读这个开关）
  'ankiDeck', // 1.9 目标牌组名（留空时 SW 端回落默认「新闻取词生词本」）
  'fsrsIntervalScale', // R17 FSRS 用户间隔倍率（0.5–2.0，仅存 sync；SW 落账与侧栏预览消费）
  'settings-spelling-mode', // R35 复习拼写模式（仅存 sync；sidepanel 复习端消费）
  'settings-cloze-mode', // R36 例句填空模式（仅存 sync；sidepanel 复习端消费；与拼写模式互斥逻辑在侧栏端实现）
  'settings-daily-new-limit', // R35 每日新词上限（0/5/10/20/30/50 六档，仅存 sync；sidepanel 消费）
  'settings-lookup-history-persist', // R38 查词历史持久化（仅存 sync；SW 端 LOOKUP 成功读此键决定是否镜像写 local，popup 数据源随之切换）
  'settings-overdue-priority', // R40 复习优先（仅存 sync；sidepanel buildDueQueue 排序层消费——复习词先于新词）
];

const $ = (id) => document.getElementById(id);

// —— R11 锚点导航：点击顶部导航条平滑滚动到对应分组卡片 ——
// id 加在各 card 的 h2 上；滚动目标取 h2 所在 section（含描边整体入视口，scroll-margin-top 留边距）。
// 纯前端：不写任何存储。
document.querySelectorAll('#sec-nav a[href^="#"]').forEach((a) => {
  a.addEventListener('click', (e) => {
    e.preventDefault();
    const target = document.getElementById((a.getAttribute('href') || '').slice(1));
    if (!target) return;
    (target.closest('.card') || target).scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
});

function fill(settings) {
  $('translateSource').value = settings.translateSource;
  if ($('lookupTrigger')) {
    $('lookupTrigger').value = (settings.lookupTrigger === 'dblclick' || settings.lookupTrigger === 'alt-click')
      ? settings.lookupTrigger : 'click';
  }
  $('fontSize').value = settings.fontSize;
  $('fontSizeVal').textContent = `${settings.fontSize}px`;
  $('bubbleDensity').value = settings.bubbleDensity === 'compact' ? 'compact' : 'full';
  $('ttsVoice').value = settings.ttsVoiceName || '';
  $('ttsRate').value = String(settings.ttsRate || 1);
  $('enableSelection').checked = !!settings.enableSelection;
  $('sentenceDefault').checked = !!settings.sentenceDefault;
  $('hotkeysHint').checked = !!settings.hotkeysHint;
  $('enableLLM').checked = !!settings.enableLLM;
  $('llmBaseUrl').value = settings.llmBaseUrl || '';
  $('llmModel').value = settings.llmModel || '';
  $('llmApiKey').value = settings.llmApiKey || '';
  $('allSites').checked = !!settings.allSites;
  // 1.6 R4 学习偏好三开关（pageHighlight/ytPauseOnLookup 默认开，与 toContentSettings 的 !== false 语义一致）
  $('pageHighlight').checked = settings.pageHighlight !== false;
  $('ytPauseOnLookup').checked = settings.ytPauseOnLookup !== false;
  $('autoPronounceReview').checked = !!settings.autoPronounceReview;
  // R16 阅读统计开关（默认开，与 toContentSettings 的 !== false 语义一致）
  $('readStatsEnabled').checked = settings.readStatsEnabled !== false;
  $('reviewReminder').checked = !!settings.reviewReminder;
  // 1.9 Anki 本地推送（ankiDeck 留空显示占位符「新闻取词生词本」，保存后由 SW 端回落默认牌组）
  $('ankiEnabled').checked = !!settings.ankiEnabled;
  $('ankiDeck').value = settings.ankiDeck || '';
  // R17 FSRS 间隔倍率：非法值（undefined/0/字符串/越界 0.5–2.0）回退显示 1×，与 SW 端 clampScale 口径一致；
  // 合法但不在选项集（下拉只列 6 档）同样回落 1×，保证显示始终落在有效档位
  const scaleSel = $('fsrsIntervalScale');
  if (scaleSel) {
    const n = Number(settings.fsrsIntervalScale);
    const valid = Number.isFinite(n) && n >= 0.5 && n <= 2 &&
      Array.from(scaleSel.options).some((o) => o.value === String(n));
    scaleSel.value = valid ? String(n) : '1';
  }
  // R35 复习拼写模式（默认关）：!! 布尔回显，口径同 autoPronounceReview
  $('settings-spelling-mode').checked = !!settings.spellingMode;
  // R36 例句填空模式（默认关）：!! 布尔回显，口径同 spellingMode——truthy（含字符串/数字）即视为开；
  // 非法真值不做钳制（本页只作布尔存储回显，与拼写模式的互斥由侧栏消费端实现）
  $('settings-cloze-mode').checked = !!settings.clozeMode;
  // R38 查词历史持久化（默认关）：!! 布尔回显，口径同 spellingMode/clozeMode——truthy 即视为开；
  // 非法真值不做钳制（SW 端消费口径为 === true，回显只负责布尔存储的如实呈现）
  $('settings-lookup-history-persist').checked = !!settings.lookupHistoryPersist;
  // R40 复习优先（默认关）：!! 布尔回显，口径同 spellingMode/clozeMode
  $('settings-overdue-priority').checked = !!settings.overduePriority;
  if ($('highlightMode')) {
    $('highlightMode').value = settings.highlightMode === 'learning' ? 'learning' : 'all';
  }
  if ($('autoPauseShadowing')) {
    $('autoPauseShadowing').checked = !!settings.autoPauseShadowing;
  }
  // R35 每日新词上限：非法值（undefined/非数字/负数/不在 0–50 六档）钳回 0（不限），与侧栏端消费口径一致；
  // 合法但不在选项集（下拉只列 6 档）同样回落 0，保证显示始终落在有效档位
  const dnlSel = $('settings-daily-new-limit');
  if (dnlSel) {
    const n = Number(settings.dailyNewLimit);
    const valid = Number.isFinite(n) && n >= 0 &&
      Array.from(dnlSel.options).some((o) => o.value === String(n));
    dnlSel.value = valid ? String(n) : '0';
  }
}

function collect() {
  return {
    translateSource: $('translateSource').value,
    lookupTrigger: ($('lookupTrigger') && ($('lookupTrigger').value === 'dblclick' || $('lookupTrigger').value === 'alt-click'))
      ? $('lookupTrigger').value : 'click',
    fontSize: Number($('fontSize').value) || 15,
    bubbleDensity: $('bubbleDensity').value === 'compact' ? 'compact' : 'full',
    ttsVoiceName: $('ttsVoice').value,
    ttsRate: parseFloat($('ttsRate').value) || 1,
    enableSelection: $('enableSelection').checked,
    sentenceDefault: $('sentenceDefault').checked,
    hotkeysHint: $('hotkeysHint').checked,
    enableLLM: $('enableLLM').checked,
    llmBaseUrl: $('llmBaseUrl').value.trim(),
    llmModel: $('llmModel').value.trim(),
    llmApiKey: $('llmApiKey').value.trim(),
    // 1.6 R4 学习偏好三开关：随「保存设置」提交，广播链路会把这三个键发给各页面
    pageHighlight: $('pageHighlight').checked,
    ytPauseOnLookup: $('ytPauseOnLookup').checked,
    autoPronounceReview: $('autoPronounceReview').checked,
    // R16 阅读统计开关：随「保存设置」统一提交，toContentSettings 会带上下发到 content
    readStatsEnabled: $('readStatsEnabled').checked,
    reviewReminder: $('reviewReminder').checked,
    // 1.9 Anki 本地推送：随「保存设置」统一提交（SW 端 ANKI_PUSH / 测试连接读这两个键）
    ankiEnabled: $('ankiEnabled').checked,
    ankiDeck: $('ankiDeck').value.trim(),
    // R17 FSRS 间隔倍率：随「保存设置」统一提交；仅存 sync（不进 toContentSettings 广播），
    // SW 端 REVIEW_GRADE 落账 nextDue 与侧栏预览消费该键
    fsrsIntervalScale: parseFloat($('fsrsIntervalScale').value) || 1,
    // R35 复习拼写模式与每日新词上限：随「保存设置」统一提交（仅存 sync；sidepanel 复习端消费，
    // 不进 toContentSettings 广播——与 fsrsIntervalScale 同口径）；上限 value 存数字
    spellingMode: $('settings-spelling-mode').checked,
    dailyNewLimit: parseInt($('settings-daily-new-limit').value, 10) || 0,
    // R36 例句填空模式：随「保存设置」统一提交（boolean，仅存 sync；sidepanel 复习端消费，
    // 不进 toContentSettings 广播——与 spellingMode 同口径）；与拼写模式互斥逻辑在侧栏端实现
    clozeMode: $('settings-cloze-mode').checked,
    // R38 查词历史持久化：随「保存设置」统一提交（boolean，仅存 sync；SW 端 LOOKUP 成功读此键
    // 决定是否镜像写 storage.local，popup「最近查词」数据源随之切换；不进 toContentSettings 广播）
    lookupHistoryPersist: $('settings-lookup-history-persist').checked,
    // R40 复习优先：随「保存设置」统一提交（boolean，仅存 sync；sidepanel buildDueQueue 排序层消费）
    overduePriority: $('settings-overdue-priority').checked,
    highlightMode: ($('highlightMode') && $('highlightMode').value === 'learning') ? 'learning' : 'all',
    autoPauseShadowing: !!($('autoPauseShadowing') && $('autoPauseShadowing').checked),
  };
}

// —— 朗读嗓音（系统英语嗓音列表；voiceschanged 后自动刷新） ——
function fillVoices() {
  try {
    const voices = speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
    const sel = $('ttsVoice');
    const cur = sel.value;
    sel.innerHTML = '<option value="">自动（推荐）</option>';
    for (const v of voices) {
      const o = document.createElement('option');
      o.value = v.name;
      o.textContent = v.name + (v.default ? '（默认）' : '');
      sel.appendChild(o);
    }
    sel.value = cur || '';
  } catch (_) {}
}
if (typeof speechSynthesis !== 'undefined') {
  fillVoices();
  speechSynthesis.addEventListener('voiceschanged', fillVoices);
}

$('btn-test-voice')?.addEventListener('click', () => {
  try {
    const u = new SpeechSynthesisUtterance('This is a voice test.');
    const v = speechSynthesis.getVoices().find((x) => x.name === $('ttsVoice').value);
    if (v) u.voice = v;
    u.lang = (v && v.lang) || 'en-US';
    u.rate = 0.95 * (parseFloat($('ttsRate').value) || 1);
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) {}
});

$('fontSize').addEventListener('input', () => {
  $('fontSizeVal').textContent = `${$('fontSize').value}px`;
});

// —— 全网站开放（1.5.0）：开关即时生效（权限请求必须在点击手势内），不走「保存设置」 ——
$('allSites')?.addEventListener('change', async () => {
  const box = $('allSites');
  const msg = $('allSites-msg');
  const on = box.checked;
  try {
    if (on) {
      const granted = await chrome.permissions.request({ origins: ['http://*/*', 'https://*/*'] });
      if (!granted) {
        box.checked = false;
        msg.textContent = '未授权访问所有网站，未开启';
        msg.className = 'msg err';
        setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
        return;
      }
    }
    const res = await chrome.runtime.sendMessage({ type: 'SET_ALL_SITES', enabled: on });
    if (!res || !res.ok) throw new Error((res && res.error) || '设置失败');
    if (!on) {
      try { await chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }); } catch (_) {}
    }
    msg.textContent = on ? '已开启：新开或刷新页面后生效' : '已关闭';
    msg.className = 'msg ok';
  } catch (e) {
    box.checked = !on;
    // R243 收编（R236 走查#5 观察项#5 首记落地/R120 transport 分支同族）：MV3 扩展重载窗
    // sendMessage reject（"Extension context invalidated" 英文串此前直入 msg）——chrome.runtime.id
    // 消失为上下文失效权威信号（非脆弱的消息串匹配），走 R183 家族文案（与 :380/:440/:553/:1039
    // 同款「本页」）；业务错误（含 res.error）保持原样直出（r243 套件 A2 逐字节锁）。
    msg.textContent = (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id)
      ? '操作失败：扩展刚重载？刷新本页后重试'
      : '操作失败：' + e.message;
    msg.className = 'msg err';
  }
  setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
});

$('btn-save').addEventListener('click', async () => {
  const patch = collect();
  if (patch.llmBaseUrl && !isValidLlmBaseUrl(patch.llmBaseUrl)) {
    $('msg').textContent = 'LLM Base URL 必须是 https:// 地址';
    $('msg').className = 'msg err';
    return;
  }
  try {
    await saveSettings(patch);
    // 只广播 UI 配置，绝不把 API Key 发给 content script
    const safePatch = toContentSettings(patch);
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safePatch }).catch(() => {});
    }
    $('msg').textContent = '已保存';
    $('msg').className = 'msg ok';
    setTimeout(() => {
      $('msg').textContent = '';
      $('msg').className = 'msg';
    }, 1600);
  } catch (e) {
    $('msg').textContent = `保存失败：${e.message}`;
    $('msg').className = 'msg err';
  }
});

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = LLM_PRESETS[btn.dataset.preset];
    if (!p) return;
    $('llmBaseUrl').value = p.llmBaseUrl;
    $('llmModel').value = p.llmModel;
    $('enableLLM').checked = true;
  });
});

$('btn-fetch-models')?.addEventListener('click', async () => {
  const msg = $('llm-test-msg');
  const dl = $('llm-model-list');
  if (msg) {
    msg.textContent = '拉取模型中…';
    msg.className = 'msg';
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'FETCH_LLM_MODELS',
      llmBaseUrl: $('llmBaseUrl').value.trim(),
      llmApiKey: $('llmApiKey').value.trim(),
    });
    if (res && res.ok && Array.isArray(res.models)) {
      if (dl) {
        dl.innerHTML = '';
        for (const id of res.models) {
          const opt = document.createElement('option');
          opt.value = id;
          dl.appendChild(opt);
        }
      }
      if (res.models.length && !$('llmModel').value.trim()) {
        $('llmModel').value = res.models[0];
      }
      if (msg) {
        msg.textContent = res.models.length
          ? `已拉取 ${res.models.length} 个模型（可在模型框下拉选用）`
          : '连接成功，但接口未返回模型列表';
        msg.className = 'msg ok';
      }
    } else if (msg) {
      msg.textContent = (res && res.error) || '拉取模型失败';
      msg.className = 'msg err';
    }
  } catch (e) {
    if (msg) {
      msg.textContent = '拉取模型失败：' + ((e && e.message) || e);
      msg.className = 'msg err';
    }
  }
});

$('btn-test-llm')?.addEventListener('click', async () => {
  const msg = $('llm-test-msg');
  msg.textContent = '测试中…';
  msg.className = 'msg';
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'TEST_LLM',
      llmBaseUrl: $('llmBaseUrl').value.trim(),
      llmModel: $('llmModel').value.trim(),
      llmApiKey: $('llmApiKey').value.trim(),
    });
    if (res && res.ok) {
      // R76 观察项②：TEST_LLM 发的是表单现值（options.js:251-255），而查词链路 SW 端读已保存
      // 设置——「测试连上了」≠「查词会用这套配置」，不点保存实际查词仍走旧值/旧密钥。成功文案
      // 追加提示消歧（失败分支不动，保持原样）。
      msg.textContent = '连上了：' + (res.model || 'ok') + '（测试用表单现值；点「保存设置」后才会用于查词）';
      msg.className = 'msg ok';
    } else {
      msg.textContent = (res && res.error) || '连接失败';
      msg.className = 'msg err';
    }
  } catch (e) {
    msg.textContent = '连接失败：' + e.message;
    msg.className = 'msg err';
  }
});

// —— R76 观察项③：双入口 settings 回读双保险（storage.onChanged） ——
// 缺口（R62 ①(3)）：popup 荧光开关 / 侧栏拼写·填空·CSV 模板等写 sync settings 时，开着的
// options 页表单不刷新，用户据此点「保存设置」会把整份旧表单无感回写（collect 全量覆盖）。
// 修法收敛：只回显 checkbox 类（状态非开即关，覆盖成本≈0）；select/text 一律不碰——不覆盖
// 用户正在编辑的 API Key / 牌组名 / Base URL。remove 路径（newValue 缺失，恢复默认设置）
// 不处理——恢复默认链路自带 fill 回显，避免双重处理。saveSettings 恒写全量合并对象
// （lib/storage.js:81-89），newValue 不存在 checkbox 缺键刷关的坑。
const CHECKBOX_ECHO = [
  // [元素 id, settings 键, 默认开]——「默认开」= 回显口径 settings.x !== false（与 fill 一致）
  ['enableSelection', 'enableSelection', false],
  ['sentenceDefault', 'sentenceDefault', false],
  ['hotkeysHint', 'hotkeysHint', false],
  ['enableLLM', 'enableLLM', false],
  ['allSites', 'allSites', false],
  ['pageHighlight', 'pageHighlight', true],
  ['ytPauseOnLookup', 'ytPauseOnLookup', true],
  ['autoPronounceReview', 'autoPronounceReview', false],
  ['readStatsEnabled', 'readStatsEnabled', true],
  ['reviewReminder', 'reviewReminder', false],
  ['ankiEnabled', 'ankiEnabled', false],
  ['settings-spelling-mode', 'spellingMode', false],
  ['settings-cloze-mode', 'clozeMode', false],
  ['settings-lookup-history-persist', 'lookupHistoryPersist', false],
  ['settings-overdue-priority', 'overduePriority', false],
  ['autoPauseShadowing', 'autoPauseShadowing', false],
];
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  const nv = changes.settings && changes.settings.newValue;
  if (!nv || typeof nv !== 'object') return;
  for (const [id, key, defaultOn] of CHECKBOX_ECHO) {
    const el = $(id);
    if (!el) continue;
    const v = nv[key];
    el.checked = defaultOn ? v !== false : !!v;
  }
});

// —— 1.9 Anki 本地推送：测试 AnkiConnect 连通性（SW → 127.0.0.1:8765，仅本机回环、无密钥） ——
$('btn-test-anki')?.addEventListener('click', async () => {
  const msg = $('anki-test-msg');
  msg.textContent = '测试中…';
  msg.className = 'msg';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'ANKI_TEST' });
    if (res && res.ok) {
      msg.textContent = `已连接 AnkiConnect v${res.version ?? '?'}`;
      msg.className = 'msg ok';
    } else {
      msg.textContent = '连接失败：' + ((res && res.error) || '请确认 Anki 已打开并安装 AnkiConnect 插件（插件代码 2053509284）');
      msg.className = 'msg err';
    }
  } catch (e) {
    msg.textContent = '连接失败：' + e.message;
    msg.className = 'msg err';
  }
});

// —— R12 运行诊断：GET_DIAG 只读各词典层/缓存装载状态（SW 端校验仅扩展页可调） ——
// 数值语义：-1 = 尚未加载（懒加载属正常，点词后自动加载）；0 = 加载过但为空；>0 = 当前条目数。
// SW 冷启动预热会自动装好常用层等大部分层；全量低频层（27.8MB）保持懒加载。
const DICT_LAYERS = [
  ['common', '常用词典层'], ['full', '全量低频层'], ['extLemma', '全量词形还原'],
  ['phrase', '短语层'], ['entity', '专名实体层'], ['finance', '财经术语层'],
  ['inflect', '词形变化层'], ['synonym', '同反义词层'],
  ['examplesPersonal', '个人例句'], ['examplesCommon', '通用例句'],
  ['collocations', '搭配层'], ['etymology', '词源层'],
];
const DIAG_CACHES = [
  ['lookup', '查询缓存'], ['ctx', '本句义缓存'], ['enriched', '补卡（LLM 整卡）'],
];

/** 状态徽章：-1 ⏳未载 / 0 ⚠️空 / 个人例句<1000 中性「较少」（数据本来就小）/ 其余 >0 ✅已载 N 条 */
function diagBadge(n, key) {
  if (n === -1) return '<span class="diag-badge wait" title="懒加载属正常，点词后自动加载">⏳ 未载</span>';
  if (n === 0) return '<span class="diag-badge warn">⚠️ 空</span>';
  if (key === 'examplesPersonal' && n < 1000) return '<span class="diag-badge mid">较少（个人例句本来就不多）</span>';
  return `<span class="diag-badge ok">✅ 已载 ${n} 条</span>`;
}

function renderDiag(d) {
  $('diag-online').textContent = '网络状态：' + (d.online ? '✅ 在线' : '⛔ 离线（本地词典仍可离线查）');
  $('diag-dict-body').innerHTML = DICT_LAYERS.map(([k, name]) => {
    const n = d.dicts ? d.dicts[k] : -1;
    return `<tr><td>${name}</td><td>${n === -1 ? '—' : n}</td><td>${diagBadge(n, k)}</td></tr>`;
  }).join('');
  $('diag-cache-body').innerHTML = DIAG_CACHES.map(([k, name]) => {
    const n = d.caches ? d.caches[k] : -1;
    const badge = n === -1 ? '<span class="diag-badge wait" title="懒加载属正常，点词后自动加载">⏳ 未载</span>' : '—';
    return `<tr><td>${name}</td><td>${n === -1 ? '—' : n}</td><td>${badge}</td></tr>`;
  }).join('');
}

async function refreshDiag() {
  const msg = $('diag-msg');
  if (!msg || !$('diag-dict-body')) return;
  msg.textContent = '读取中…';
  msg.className = 'msg';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_DIAG' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'empty');
    renderDiag(res);
    msg.textContent = '已刷新';
    msg.className = 'msg ok';
    setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
  } catch (_) {
    // SW 刚重载时 sendMessage 会失败（扩展上下文失效）：不判数据故障，提示刷新本页后重试
    // （R183 失败族前缀统一：与 r87 清空卡/r33 站点卡/r70 纠错卡同族「X失败：扩展刚重载？刷新本页后重试」）
    msg.textContent = '诊断读取失败：扩展刚重载？刷新本页后重试';
    msg.className = 'msg err';
  }
}

$('btn-refresh-diag')?.addEventListener('click', refreshDiag);
refreshDiag(); // 打开设置页自动刷一次

// —— 词典纠错反馈队列（任务7：气泡「报错」→ 待审 → overrides 批量修正） ——
function fmtTs(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// —— R32 合并次数徽章：SW 端 REPORT_DICT_ERROR 同词同源去重合并（count 累计、ts/meaning/page 刷新为最新上报）——
// 仅 count 为数值且 >1 时渲染 ×N 小标（title 说明合并口径）；count 缺失或 =1（旧数据/单次上报）不渲染，零噪音。
// R87：回执「已修正」徽标——SW GET_DICT_ERROR_QUEUE 命中 dict-fix-log.tsv 回执的条目带
// fixedAt/revision 可选键（R86 落地），渲染独立徽标（独立 span + fixed-badge class，标记档不删条目）。
// 零触碰：err-count 徽标（R32-① 锁面）、#error-list li 结构（无 fixedAt 的条目输出空串=与今日逐字节一致）、
// 计数 span/倒序渲染/CSV 列序/TSV 草稿全部不动。
function fixedBadge(x) {
  return x && x.fixedAt
    ? `<span class="fixed-badge" title="dict-build 已修正该词（overrides 落库回执 ${esc(String(x.revision || ''))}）——队列条目保留，核对后可清空">✓ 已修正 ${esc(String(x.fixedAt))}</span>`
    : '';
}

function errCountBadge(x) {
  const n = Number(x && x.count);
  return Number.isFinite(n) && n > 1
    ? `<span class="err-count" title="同一词同源合并计数">×${n}</span>`
    : '';
}

async function loadErrorQueue() {
  const ul = $('error-list');
  if (!ul) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_DICT_ERROR_QUEUE' });
    const list = (res && res.list) || [];
    ul.innerHTML = list.length
      ? list.slice().reverse().map((x) =>
        `<li><code>${esc(x.word)}</code> — ${esc(String(x.meaning).slice(0, 60))}（${esc(x.source)} · ${fmtTs(x.ts)}）${errCountBadge(x)}${fixedBadge(x)}</li>`).join('')
      : '<li>暂无反馈记录</li>';
    // R70：队列计数 + 500 满态提示——SW 第 501 条起静默挤掉最旧（气泡仍提示「已记录」），
    // 用户与维护者两侧此前都不可见；计数放独立 span（不碰 #error-list 的 li 与 #errors-msg
    // 的 4s 复位语义——verify-r19 ⑤/verify-r62 A2/A4 锁面零触碰）
    const totalEl = $('err-queue-total');
    if (totalEl) {
      totalEl.textContent = list.length
        ? (list.length >= 500
          ? `（当前 ${list.length} 条——队列已满，新报错将挤掉最旧记录，请尽快导出后清空）`
          : `（当前 ${list.length} 条）`)
        : '';
    }
  } catch (_) {
    // R183 失败族前缀统一：括号句式改「队列读取失败：」家族口感（span='' 不写计数语义不动）
    // R213 失败样式家族统一（R205 走查#4 真摩擦#1 落地——R183 f② 丙域移交）：catch 哨兵 li 补
    // class="queue-fail"（红字=同族 r33 site-fail 失败信号视觉统一；textContent 逐字节不变，
    // r70 D2 listText 逐字节锁/r19 队列锁面零触碰）
    ul.innerHTML = '<li class="queue-fail">队列读取失败：扩展刚重载？刷新本页后重试</li>';
    const totalEl = $('err-queue-total');
    if (totalEl) totalEl.textContent = '';
  }
}

$('btn-copy-errors')?.addEventListener('click', async () => {
  const msg = $('errors-msg');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_DICT_ERROR_QUEUE' });
    const list = (res && res.list) || [];
    let byWord = null;
    try {
      const swRes = await chrome.runtime.sendMessage({
        type: 'GET_COMMON_SENSES',
        words: list.map((x) => x.word).filter(Boolean),
      });
      if (swRes && swRes.ok && swRes.entries && typeof swRes.entries === 'object') {
        byWord = new Map(Object.entries(swRes.entries).map(([k, s]) => [String(k).toLowerCase(), { s }]));
      }
    } catch (_) {}
    if (!byWord) {
      // 兼容测试桩环境（SW 未实现 GET_COMMON_SENSES 时回落静态读取）
      const res2 = await fetch(chrome.runtime.getURL('src/data/ecdict-common.json'));
      const common = await res2.json();
      byWord = new Map((common.e || []).map((e) => {
        const keys = Array.isArray(e.w) ? e.w : [e.w];
        return [String(keys[0]).toLowerCase(), e];
      }));
    }
    const rows = [];
    for (const x of list) {
      const entry = byWord.get(String(x.word).toLowerCase());
      if (entry && Array.isArray(entry.s)) rows.push([x.word, ...entry.s].join('\t'));
      else rows.push([x.word, x.meaning, '（非常用层词条，人工处理）'].join('\t'));
    }
    const tsv = [
      '# overrides-senses 草稿（报错队列导出）：逐行核对义项列，改完整段粘贴到 dict-build/overrides-senses.tsv 重跑 merge-senses',
      '# 词条\t义项1\t义项2…',
      ...rows,
    ].join('\n');
    await navigator.clipboard.writeText(tsv);
    const inCommon = list.filter((x) => byWord.get(String(x.word).toLowerCase())).length;
    msg.textContent = `已复制 ${list.length} 条草稿（常用层 ${inCommon} 条可直接改，其余人工处理）`;
    msg.className = 'msg ok';
  } catch (e) {
    msg.textContent = '复制失败：' + e.message;
    msg.className = 'msg err';
  }
  setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
});

// —— R19：纠错队列导出 CSV（与上方「复制为 TSV」并存：TSV 供 overrides-senses 草稿，CSV 供人工核对/存档）——
// 列按队列条目实际字段（SW REPORT_DICT_ERROR 落库形状 word/meaning/source/page/ts）映射：
//   word=word, source=source（报错时释义来源词典层，即出错环节）, detail=meaning（报错时的释义）,
//   url=page（报错页面）, time=ts（毫秒时间戳 → ISO 8601）。
// 转义：全字段双引号包裹、内部 " 翻倍（逗号/引号/换行全部安全，RFC 4180）；
// 文本以 \uFEFF BOM 开头，保证 Excel 按 UTF-8 读中文不乱码；行尾 \r\n。
// R32：SW 端 REPORT_DICT_ERROR 同词同源合并后条目新增 count 字段（重复上报累计次数，新条目 count:1，
// 旧数据无该字段按 1 兼容）。列序决策——count 追加为最后一列（最少破坏既有列序），且仅当队列中
// 存在带 count 字段的条目时才升级为 6 列：纯旧数据（全部无 count 字段）输出保持 R19 原 5 列逐字节不变，
// 既有 verify-r19-polish ⑦ 断言（EXPECT_QUEUE_ROWS 对解析行精确比对锁定 word,source,detail,url,time）
// 零改动即绿；无 count 字段的旧条目在 6 列输出里按 SW 同口径计 1。
const ERROR_CSV_HEADER = 'word,source,detail,url,time';
function csvCell(v) {
  return '"' + String(v ?? '').replace(/"/g, '""') + '"';
}
function toErrorCsv(list) {
  const items = Array.isArray(list) ? list : [];
  const hasCount = items.some((x) => x && x.count !== undefined && x.count !== null);
  const header = hasCount ? ERROR_CSV_HEADER + ',count' : ERROR_CSV_HEADER;
  const rows = items.map((x) => {
    const cells = [
      x && x.word,
      x && x.source,
      x && x.meaning,
      x && x.page,
      x && x.ts ? new Date(Number(x.ts)).toISOString() : '',
    ];
    if (hasCount) cells.push(Number(x && x.count) || 1);
    return cells.map(csvCell).join(',');
  });
  return '\uFEFF' + [header, ...rows].join('\r\n');
}
$('btn-export-csv')?.addEventListener('click', async () => {
  const msg = $('errors-msg');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_DICT_ERROR_QUEUE' });
    const list = (res && res.list) || [];
    if (!list.length) {
      // 空队列：只提示、不发下载
      msg.textContent = '队列为空，没有可导出的纠错记录';
      msg.className = 'msg';
    } else {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const name = `词典纠错_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.csv`;
      downloadText(name, toErrorCsv(list), 'text/csv;charset=utf-8');
      msg.textContent = `已导出 ${list.length} 条 CSV`;
      msg.className = 'msg ok';
    }
  } catch (e) {
    msg.textContent = '导出失败：' + ((e && e.message) || e);
    msg.className = 'msg err';
  }
  setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
});

// 1.62：清空队列补确认与反馈——此前全页唯一无确认的危险操作（待审报错清空不可恢复，R62 走查①④）
// F3（R81 挂账，R87 修）：SW 回包非 ok（{ok:false,error}，SW 刚重载/存储异常被 onMessage 包装层收编）
// 或 sendMessage reject 时，此前一律走成功文案=误报成功。修法=按 ok 分支：失败走 err 文案，成功文案
// 「已清空纠错队列」与 4s 复位语义逐字节不动（r62 A1 confirm/A3 成功/A4 复位锁面零触碰）。
$('btn-clear-errors')?.addEventListener('click', async () => {
  if (!confirm('确定清空词典纠错队列？待审报错将全部移除，不可恢复。')) return;
  let clearFailed = false;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CLEAR_DICT_ERROR_QUEUE' });
    if (!res || res.ok !== true) clearFailed = true;
  } catch (_) {
    clearFailed = true;
  }
  loadErrorQueue();
  const m = $('errors-msg');
  if (m) {
    if (clearFailed) {
      m.textContent = '清空失败：扩展刚重载？刷新本页后重试';
      m.className = 'msg err';
    } else {
      m.textContent = '已清空纠错队列';
      m.className = 'msg ok';
    }
    setTimeout(() => { m.textContent = ''; m.className = 'msg'; }, 4000);
  }
});

loadErrorQueue();

// —— 1.7 数据管理：local 占用统计 / JSON 备份导出 / 清空生词本 ——
function showDataMsg(text, ok) {
  const msg = $('data-msg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = ok ? 'msg ok' : 'msg err';
  setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
}

/** 1.7：chrome.storage.local 占用字节数（getBytesInUse(null)）。
 *  Promise 式优先（MV3 默认），失败退回回调式；都拿不到返回 null（防御式，绝不抛错）。 */
async function readLocalBytes(api) {
  try {
    const r = api.getBytesInUse(null);
    if (r && typeof r.then === 'function') return Number(await r) || 0;
  } catch (_) {}
  return await new Promise((resolve) => {
    try {
      let settled = false;
      api.getBytesInUse(null, (b) => { settled = true; resolve(Number(b) || 0); });
      setTimeout(() => { if (!settled) resolve(null); }, 800);
    } catch (_) { resolve(null); }
  });
}

async function loadStorageUsage() {
  const el = $('storage-usage');
  if (!el) return;
  try {
    const api = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
    if (!api || typeof api.getBytesInUse !== 'function') {
      el.textContent = '本地存储占用：当前环境不支持统计';
      return;
    }
    const bytes = await readLocalBytes(api);
    if (bytes === null) {
      el.textContent = '本地存储占用：统计失败';
      return;
    }
    el.textContent = `本地存储占用：${(bytes / 1024).toFixed(1)} KB`;
    const meter = $('storage-meter');
    const fillEl = $('storage-meter-fill');
    const detailEl = $('storage-meter-detail');
    if (meter && fillEl && detailEl && typeof api.get === 'function') {
      try {
        const snap = await api.get(['vocab', 'enrichedDict', 'rvParaCache', 'pdCount']);
        const approxKb = (v) => (v ? (JSON.stringify(v).length / 1024).toFixed(1) : '0.0');
        const quota = Number(api.QUOTA_BYTES) || 10 * 1024 * 1024;
        const pct = Math.min(100, Math.max(bytes > 0 ? 2 : 0, Math.round((bytes / quota) * 100)));
        fillEl.style.width = `${pct}%`;
        const vocabN = Array.isArray(snap && snap.vocab) ? snap.vocab.length : 0;
        const pdN = Number((snap && snap.pdCount) || 0);
        detailEl.textContent = `生词本 ${vocabN} 词（约 ${approxKb(snap && snap.vocab)} KB） · 个人词库 ${pdN} 词 · 补卡约 ${approxKb(snap && snap.enrichedDict)} KB · 段译约 ${approxKb(snap && snap.rvParaCache)} KB`;
        meter.hidden = false;
      } catch (_) {}
    }
  } catch (_) {
    el.textContent = '本地存储占用：统计失败';
  }
}

$('btn-export-json-backup')?.addEventListener('click', async () => {
  try {
    const list = await getVocab();
    downloadText(`生词本_备份_${stamp()}.json`, toJsonBackup(list), 'application/json;charset=utf-8');
    showDataMsg(`已导出 ${list.length} 条`, true);
  } catch (e) {
    showDataMsg('导出失败：' + ((e && e.message) || e), false);
  }
});

$('btn-clear-vocab')?.addEventListener('click', async () => {
  // 1.7 危险操作双重确认：第一次 confirm；第二次必须手动输入「清空」——取消或输错都不执行任何写入
  if (!confirm('确定清空生词本？该操作不可撤销（建议先导出 JSON 备份）。')) return;
  const answer = prompt('请输入「清空」以确认执行（输入其他内容或取消都不会执行）：');
  if (answer !== '清空') { showDataMsg('已取消，未改动任何数据', true); return; }
  try {
    const cur = await getVocab();
    if (!Array.isArray(cur) || !cur.length) { showDataMsg('生词本已经是空的，无需清空', true); return; }
    await saveVocab([]);
    alert(`已清空，原 ${cur.length} 条`);
    loadStorageUsage();
  } catch (e) {
    showDataMsg('清空失败：' + ((e && e.message) || e), false);
  }
});

loadStorageUsage();

// —— R23 段译缓存管理（数据管理卡补全）：占用/篇数统计 + 清空（rvParaCache，content 端段译持久化）——
// 容量口径见 content.js R18 模块（LRU 20 篇 / 单篇 200 段 / 2MB 防御）；此处只读统计 + 一键清空，
// 清空后重开文章会重新翻译，生词本与设置不受影响。
const PARA_CACHE_KEY = 'rvParaCache';

async function loadParaCacheUsage() {
  const el = $('para-cache-usage');
  if (!el) return;
  try {
    const api = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
    if (!api || typeof api.get !== 'function') {
      el.textContent = '段译缓存占用：当前环境不支持统计';
      return;
    }
    const res = await api.get(PARA_CACHE_KEY);
    const data = (res && res[PARA_CACHE_KEY]) || {};
    const articles = Object.keys(data).length;
    let segs = 0;
    for (const k of Object.keys(data)) {
      const bucket = data[k];
      const bSegs = bucket && typeof bucket === 'object' && bucket.segs && typeof bucket.segs === 'object' ? Object.keys(bucket.segs).length : 0;
      segs += bSegs;
    }
    let bytes = null;
    try {
      if (typeof api.getBytesInUse === 'function') bytes = await api.getBytesInUse([PARA_CACHE_KEY]);
    } catch (_) {}
    if (articles === 0) el.textContent = '段译缓存占用：空（0 篇文章）';
    else el.textContent = `段译缓存占用：${articles} 篇文章 · ${segs} 段译文${bytes !== null ? ` · ${(bytes / 1024).toFixed(1)} KB` : ''}`;
  } catch (_) {
    el.textContent = '段译缓存占用：统计失败';
  }
}

$('btn-clear-para-cache')?.addEventListener('click', async () => {
  // 危险操作双重确认（与清空生词本同款交互）：confirm + 手动输入「清空」
  if (!confirm('确定清空段译缓存？清空后重开文章会重新翻译（生词本与设置不受影响）。')) return;
  const answer = prompt('请输入「清空」以确认执行（输入其他内容或取消都不会执行）：');
  if (answer !== '清空') { showDataMsg('已取消，未改动任何数据', true); return; }
  try {
    const api = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
    if (!api || typeof api.remove !== 'function') { showDataMsg('当前环境不支持清理段译缓存', false); return; }
    const res = await api.get(PARA_CACHE_KEY);
    const articles = res && res[PARA_CACHE_KEY] ? Object.keys(res[PARA_CACHE_KEY]).length : 0;
    if (!articles) { showDataMsg('段译缓存已经是空的，无需清空', true); return; }
    await api.remove(PARA_CACHE_KEY);
    showDataMsg(`已清空段译缓存（原 ${articles} 篇）`, true);
    loadParaCacheUsage();
  } catch (e) {
    showDataMsg('清空失败：' + ((e && e.message) || e), false);
  }
});

loadParaCacheUsage();

// —— R20 设置备份导入/导出（数据管理卡补全：生词本已有 JSON 备份，设置此前只能靠 Chrome sync 漂移）——
// 隐私口径：settings 备份绝不包含 llmApiKey（密钥只存 local secrets，与 toContentSettings「绝不含密钥」同口径）。
// 防注入口径：导入只接受 settings 对象里存在于 DEFAULT_SETTINGS 的键（safeAssign 思路的白名单过滤，
// 防未知键注入/原型污染），llmApiKey 永不接受；未知键一律忽略，不写 storage。
const SETTINGS_BACKUP_APP = 'news-vocab-capture-settings';

/** R20：导出设置 → 插件设置_YYYYMMDD-HHmmss.json。getSettings 全量 → delete llmApiKey；
 *  结构与生词本备份（toJsonBackup）同款：{ app, version, exportedAt, settings }。 */
$('btn-export-settings')?.addEventListener('click', async () => {
  try {
    const settings = await getSettings();
    const payload = { ...settings };
    delete payload.llmApiKey; // 密钥绝不进导出文件
    // JSON.stringify 放进 try：万一序列化失败（异常对象等）走 catch 提示，不动任何数据
    const body = JSON.stringify(
      {
        app: SETTINGS_BACKUP_APP,
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: payload,
      },
      null,
      2
    );
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `插件设置_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
    downloadText(name, body, 'application/json;charset=utf-8');
    showDataMsg(`已导出 ${Object.keys(payload).length} 项设置（不含 API Key）`, true);
  } catch (e) {
    showDataMsg('导出设置失败：' + ((e && e.message) || e), false);
  }
});

// R20：点「导入设置」→ 触发隐藏 file input（先清 value，同一文件可重复选择重导）
$('btn-import-settings')?.addEventListener('click', () => {
  const fileInput = $('import-settings-file');
  if (!fileInput) return;
  fileInput.value = '';
  fileInput.click();
});

$('import-settings-file')?.addEventListener('change', async () => {
  const fileInput = $('import-settings-file');
  const file = fileInput && fileInput.files && fileInput.files[0];
  if (!file) return; // 用户取消选择，什么都不做
  let text = '';
  try {
    text = await file.text();
  } catch (e) {
    showDataMsg('读取文件失败：' + ((e && e.message) || e), false);
    return;
  }
  // 解析/校验失败一律在 confirm 之前返回：不动任何数据（不写 storage、不广播）
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    showDataMsg('文件不是有效的 JSON，未改动任何设置', false);
    return;
  }
  if (!data || typeof data !== 'object' || data.app !== SETTINGS_BACKUP_APP ||
    !data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) {
    // 文案口径仿 parseJsonBackup 的「不是本插件」
    showDataMsg(`不是本插件的设置备份（缺少 app: "${SETTINGS_BACKUP_APP}" 标识），未改动任何设置`, false);
    return;
  }
  // 双重确认：导入会覆盖现有设置；生词本与复习进度不受影响（只写 settings 键）
  if (!confirm('导入设置备份将覆盖当前设置（生词本与复习进度不受影响），API Key 不会被导入。确定继续？')) {
    showDataMsg('已取消导入，未改动任何设置', true);
    return;
  }
  try {
    // 白名单过滤：键集来源 = lib/storage.js 的 DEFAULT_SETTINGS（getSettings 合并的基准），
    // 只拷贝备份里「存在且合法」的键；llmApiKey 永不接受；__proto__/constructor 等不在白名单，天然被拒
    const patch = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key === 'llmApiKey') continue;
      if (Object.prototype.hasOwnProperty.call(data.settings, key)) patch[key] = data.settings[key];
    }
    const importedCount = Object.keys(patch).length;
    const merged = await saveSettings(patch); // 只写 sync settings + local secrets（secrets 原值回写，不引入新密钥）
    // saveSettings 不广播：复用「保存设置」的手动广播链路——toContentSettings 过滤后发 SETTINGS_UPDATED（绝不含 API Key）
    const safePatch = toContentSettings(merged);
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safePatch }).catch(() => {});
    }
    fill(await getSettings()); // 刷新表单回显（llmApiKey 输入框维持本机原值）
    showDataMsg(`已导入 ${importedCount} 项设置（生词本与复习进度不受影响）`, true);
  } catch (e) {
    showDataMsg('导入设置失败：' + ((e && e.message) || e), false);
  }
});

// —— R11 危险区：恢复默认设置 ——
// 只重置设置键：chrome.storage.sync.remove('settings') + storage.local remove 'secrets'（API Key 一并清除，confirm 文案已说明）。
// 生词本 vocab / 复习进度完全不动。双重确认与「清空生词本」同款：第一次 confirm；第二次必须手动输入「重置」。
// 广播说明：toContentSettings 只认传入对象的字段，空补丁广播不出 content 相关键——
// 这里直接用 DEFAULT_SETTINGS 过 toContentSettings，把默认 content 键发给所有已开页面。
$('btn-reset-settings')?.addEventListener('click', async () => {
  if (!confirm('确定恢复默认设置？翻译源、字号、学习偏好、Anki 牌组等全部回到默认值；本机模型 API Key 也会清除。生词本与复习进度不受影响。')) return;
  const answer = prompt('请输入「重置」以确认执行（输入其他内容或取消都不会执行）：');
  if (answer !== '重置') { showDataMsg('已取消，未改动任何设置', true); return; }
  try {
    const prev = await getSettings();
    await chrome.storage.sync.remove('settings');
    await chrome.storage.local.remove('secrets');
    // 重新 fill 合并默认值（getSettings 读空键后回落 DEFAULT_SETTINGS）
    fill(await getSettings());
    // 广播默认 content 配置到所有已开页面（与「保存设置」同一链路；绝不含 API Key）
    const safePatch = toContentSettings(DEFAULT_SETTINGS);
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safePatch }).catch(() => {});
    }
    // 之前开过「全网站开放」的话，顺路把动态注册也关掉（SW 端会写回 allSites:false 并注销全站脚本）
    if (prev.allSites) {
      await chrome.runtime.sendMessage({ type: 'SET_ALL_SITES', enabled: false }).catch(() => {});
    }
    showDataMsg('已恢复默认设置', true);
  } catch (e) {
    showDataMsg('恢复默认失败：' + ((e && e.message) || e), false);
  }
});

// —— R16 快捷键自定义（backlog #9）：chrome.commands 运行时改绑 ——
// 持久化语义：改绑/重置是浏览器级（chrome.commands 自管），绝不写 settings；与阅读统计开关互不干扰。
// 全防御式：chrome.commands 不存在（测试桩/旧环境）时整卡显示「当前环境不支持快捷键修改」并回落默认键位，不绑定任何事件。
// 4 个命令与 manifest.json commands 段一致（manifest 只读，此处仅作展示兜底）。
const COMMAND_ROWS = [
  { name: 'save-word', desc: '收藏当前气泡中的词', fallback: 'Alt+S' },
  { name: 'open-panel', desc: '打开生词本侧栏', fallback: 'Alt+V' },
  { name: 'review-mode', desc: '进入复习模式', fallback: 'Alt+R' },
  { name: 'para-toggle', desc: '开/关段落对照阅读', fallback: 'Alt+T' },
];
const SHORTCUTS_URL = 'chrome://extensions/shortcuts';

/** keydown → Chrome 快捷键格式串（Ctrl/Alt/Shift/Meta 顺序 + 主键，如 Alt+K）。
 *  返回 {shortcut} 有效 / {invalid: 提示} 无效；Esc 的取消语义由调用方先处理。 */
function eventToShortcut(e) {
  const key = String(e.key || '');
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) {
    return { invalid: '组合键需包含修饰键 + 主键（字母/数字/F1-F12），当前只按了修饰键' };
  }
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');
  // 主键优先取 e.code（AltGr/输入法下 e.key 可能变成非拉丁字符），回落 e.key
  let main = null;
  const code = String(e.code || '');
  let m = code.match(/^(?:Key([A-Z])|Digit([0-9])|Numpad([0-9]))$/);
  if (m) main = m[1] || m[2] || m[3];
  else if (/^F([1-9]|1[0-2])$/.test(code)) main = code;
  else if (/^[a-zA-Z]$/.test(key)) main = key.toUpperCase();
  else if (/^[0-9]$/.test(key)) main = key;
  else if (/^F([1-9]|1[0-2])$/i.test(key)) main = key.toUpperCase();
  if (!main) return { invalid: `不支持按键「${key}」，请使用字母/数字/F1-F12` };
  if (!mods.length) return { invalid: '必须包含 Alt/Ctrl/Shift 任一修饰键（如 Alt+K），单个字母不能作为快捷键' };
  return { shortcut: [...mods, main].join('+') };
}

function initShortcutCommands() {
  const listEl = $('cmd-list');
  const banner = $('cmd-unsupported');
  if (!listEl) return;
  const api = (typeof chrome !== 'undefined' && chrome.commands) || null;
  const supported = !!(api && typeof api.getAll === 'function');

  // 先按本地清单静态渲染 4 行（作用名 + 默认键兜底）；支持时再由 getAll 回填当前键/作用名
  listEl.innerHTML = COMMAND_ROWS.map((c) => `
    <li class="cmd-row" data-name="${c.name}">
      <span class="cmd-desc">${c.desc}</span>
      <kbd class="cmd-key">${c.fallback}</kbd>
      ${supported ? `<button type="button" class="btn" data-act="edit" data-cmd="${c.name}">修改</button>
      <button type="button" class="btn" data-act="reset" data-cmd="${c.name}">重置</button>` : ''}
      <span class="cmd-msg msg"></span>
    </li>`).join('');

  if (!supported) {
    if (banner) banner.hidden = false;
    return; // 不监听、不调用，绝不报错
  }

  let capturing = null; // {name, row, btn}

  function setRowMsg(row, text, cls) {
    const el = row.querySelector('.cmd-msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'cmd-msg msg' + (cls ? ' ' + cls : '');
  }

  function stopCapture() {
    if (!capturing) return;
    const { row, btn } = capturing;
    row.classList.remove('capturing');
    if (btn) btn.textContent = '修改';
    setRowMsg(row, '', '');
    capturing = null;
    listEl.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  }

  function startCapture(row) {
    if (capturing) stopCapture();
    const btn = row.querySelector('button[data-act="edit"]');
    capturing = { name: row.dataset.name, row, btn };
    row.classList.add('capturing');
    if (btn) btn.textContent = '取消捕获';
    setRowMsg(row, '请按下新组合键（需含 Alt/Ctrl/Shift 任一修饰键 + 字母/数字/F1-F12，Esc 取消）');
    listEl.querySelectorAll('li.cmd-row').forEach((li) => {
      if (li !== row) li.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    });
  }

  // updateShortcut/resetShortcut：MV3 Promise 式优先，回调式/同步抛错一并兜住，绝不裸抛
  function callCommands(method, arg) {
    return new Promise((resolve, reject) => {
      try {
        const r = api[method](arg);
        if (r && typeof r.then === 'function') r.then(resolve, reject);
        else resolve();
      } catch (e) { reject(e); }
    });
  }

  async function refreshRows() {
    try {
      const list = await api.getAll();
      if (!Array.isArray(list)) return;
      const byName = new Map(list.filter((c) => c && c.name).map((c) => [c.name, c]));
      for (const c of COMMAND_ROWS) {
        const row = listEl.querySelector(`li[data-name="${c.name}"]`);
        const remote = byName.get(c.name);
        if (!row) continue;
        if (remote && remote.shortcut) row.querySelector('.cmd-key').textContent = remote.shortcut;
        else row.querySelector('.cmd-key').textContent = remote && 'shortcut' in remote ? '未设置' : c.fallback;
        if (remote && remote.description) row.querySelector('.cmd-desc').textContent = remote.description;
      }
    } catch (_) { /* getAll 失败保持兜底显示，不报错 */ }
  }

  async function applyShortcut(name, shortcut, row) {
    setRowMsg(row, `正在改绑为 ${shortcut}…`);
    try {
      await callCommands('updateShortcut', { name, shortcut });
      await refreshRows();
      setRowMsg(row, `已改绑为 ${shortcut}；如未立即生效，可能需在 ${SHORTCUTS_URL} 确认`, 'ok');
    } catch (e) {
      // 冲突/失败：行内红字，不改绑显示（refreshRows 不跑，键位保持原值）
      setRowMsg(row, `改绑失败：${(e && e.message) || e}（保持原键位；冲突请在 ${SHORTCUTS_URL} 处理）`, 'err');
    }
  }

  async function resetShortcut(name, row) {
    setRowMsg(row, '正在恢复默认…');
    try {
      await callCommands('resetShortcut', name);
      await refreshRows();
      setRowMsg(row, '已恢复 manifest 默认键位', 'ok');
    } catch (e) {
      setRowMsg(row, `恢复失败：${(e && e.message) || e}`, 'err');
    }
  }

  listEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    const row = btn.closest('li.cmd-row');
    if (!row) return;
    if (btn.dataset.act === 'edit') {
      // 捕获态中点同一行的「取消捕获」→ 退出；点其他行（按钮已被禁用，防御性兜底）→ 切换
      if (capturing && capturing.row === row) stopCapture();
      else startCapture(row);
    } else if (btn.dataset.act === 'reset') {
      if (capturing) stopCapture();
      resetShortcut(btn.dataset.cmd || row.dataset.name, row);
    }
  });

  // 单个全局 keydown（捕获阶段），仅在捕获态消费并拦截；非捕获态不影响页面其他快捷键/输入
  document.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    const { name, row } = capturing;
    if (e.key === 'Escape') { stopCapture(); return; }
    const parsed = eventToShortcut(e);
    if (parsed.invalid) { setRowMsg(row, parsed.invalid, 'err'); return; } // 捕获态保持，等待重按
    stopCapture();
    applyShortcut(name, parsed.shortcut, row);
  }, true);

  refreshRows();
}

initShortcutCommands();

// —— R33 站点管理（v1.33.0「我的站点」卡）：右键「在本站启用取词」写入的永久站点清单（storage.sync rvUserSites）——
// 读取走 GET_USER_SITES（{ok, list:[{origin,pattern,id,ts}], registered}）；移除走 REMOVE_USER_SITE
// （SW 端 rvRemoveSite 链路：注销动态注入脚本 + 撤 optional host 授权 + 清单移除，与右键「停用」同一条；
// 不在清单的站 removed=false 不报错）。移除成功后直接用返回的 res.list 重渲染，不再多查一次 GET_USER_SITES。
// 防御口径：SW 刚重载时 sendMessage 会 reject（扩展上下文失效）——列表区显示「读取失败」提示刷新本页，
// 与 GET_DIAG 卡同款文案风格，绝不裸抛。
function fmtSiteDate(ts) {
  const d = new Date(Number(ts));
  return Number.isFinite(d.getTime()) ? `${d.getMonth() + 1}月${d.getDate()}日` : '';
}

function renderUserSites(list) {
  const box = $('mysite-list');
  if (!box) return;
  const items = (Array.isArray(list) ? list : []).filter((s) => s && s.origin);
  // 属性上下文额外转义双引号（esc 只覆盖 & < >；先 esc 再替引号，&quot; 不会被二次转义）
  const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
  box.innerHTML = items.length
    ? items.map((s) => `
      <li class="site-row">
        <code class="site-origin">${esc(s.origin)}</code>
        <span class="site-date">${s.ts ? fmtSiteDate(s.ts) + ' 启用' : ''}</span>
        <button type="button" class="btn" data-origin="${escAttr(s.origin)}">移除</button>
      </li>`).join('')
    // R150 文案口感：引号家族统一「」（同卡 HTML tip 用「在本站启用取词」，JS 空态此前用『』——
    // r33 A2 includes 子串断言不受引号影响，零锁面破坏）
    : '<li class="site-empty">还没有手动启用的站点——在白名单外的网页右键选「在本站启用取词」后出现在这里</li>';
}

function showSiteMsg(text, ok) {
  const msg = $('mysite-msg');
  if (!msg) return;
  msg.textContent = text || '';
  msg.className = 'msg' + (ok ? ' ok' : ' err');
  setTimeout(() => { msg.textContent = ''; msg.className = 'msg'; }, 4000);
}

async function loadUserSites() {
  const box = $('mysite-list');
  if (!box) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_USER_SITES' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'empty');
    renderUserSites(res.list);
  } catch (_) {
    box.innerHTML = '<li class="site-fail">读取失败：扩展刚重载？刷新本页后重试</li>';
  }
}

$('mysite-list')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-origin]');
  if (!btn) return;
  const origin = btn.dataset.origin || '';
  if (!confirm(`停用 ${origin} 的取词并从列表移除？`)) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'REMOVE_USER_SITE', origin });
    if (!res || !res.ok) throw new Error((res && res.error) || '移除失败');
    // removed=false：站点已不在清单（SW 端不视为错误），提示后照常用返回清单刷新
    showSiteMsg(res.removed ? `已停用 ${origin}` : '该站点已不在列表', !!res.removed);
    renderUserSites(res.list);
  } catch (err) {
    showSiteMsg('移除失败：' + ((err && err.message) || err), false);
  }
});

loadUserSites();

// R142：启动 getSettings 链裸 promise 收编（R117 候选池「域外裸 promise 4 处」之 options 面）。
// 扩展重载窗 storage.sync.get('settings')/storage.local.get('secrets') 拒绝（lib/storage.js
// getSettings 双 await 直传）此前直达模块顶层产生 unhandled rejection；收编后降级语义不变——
// 表单静默保持 HTML 默认态不误报，settings 后续落盘时由 r76 onChanged checkbox 回显链自愈。
// 同款网先例：sidepanel.js 启动 getSettings 链（R49）/启动 refresh 链（R115）。
getSettings().then(fill).catch(() => {});
