import { getVocab, getSettings, saveSettings, toContentSettings } from '../lib/storage.js';
import { streakDays } from '../lib/srs.js'; // 1.7 连续学习天数（与侧栏概览同口径）

const $ = (id) => document.getElementById(id);

function applyPopupTheme(mode) {
  const m = mode === 'dark' || mode === 'light' ? mode : 'auto';
  if (m === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', m);
}

let popToastTimer = 0;
function showPopStatus(text, ok = false) {
  let el = $('pop-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pop-toast';
    el.className = 'pop-toast';
    el.setAttribute('role', 'alert');
    const box = document.querySelector('.box');
    const stats = box && box.querySelector('.stats');
    if (box && stats) box.insertBefore(el, stats);
    else if (box) box.prepend(el);
  }
  el.textContent = String(text || '');
  el.classList.toggle('ok', !!ok);
  el.classList.remove('hidden');
  clearTimeout(popToastTimer);
  popToastTimer = setTimeout(() => { el.classList.add('hidden'); }, 4500);
}

function isWebTab(tab) {
  return !!(tab && tab.id != null && typeof tab.url === 'string' && /^(https?|chrome-extension):/i.test(tab.url));
}

// —— 当前站点一键启用 / 停用 ——
let currentSiteStatus = null;

function renderSiteBar(st) {
  const bar = $('site-bar');
  const hostEl = $('site-host');
  const tagEl = $('site-tag');
  const btn = $('btn-site-toggle');
  if (!bar || !hostEl || !tagEl || !btn) return;
  if (!st || !st.supported || !st.origin) {
    bar.classList.add('hidden');
    return;
  }
  currentSiteStatus = st;
  hostEl.textContent = st.host || st.origin;
  hostEl.title = st.origin;
  bar.dataset.state = st.enabled ? 'on' : 'off';
  if (st.mode === 'builtin') {
    tagEl.textContent = '内置已启用';
    btn.textContent = '在本站停用';
    btn.classList.remove('enable');
  } else if (st.mode === 'allSites') {
    tagEl.textContent = '全站已启用';
    btn.textContent = '在本站停用';
    btn.classList.remove('enable');
  } else if (st.mode === 'user') {
    tagEl.textContent = '已启用';
    btn.textContent = '在本站停用';
    btn.classList.remove('enable');
  } else if (st.mode === 'disabled') {
    tagEl.textContent = '已暂停';
    btn.textContent = '恢复启用';
    btn.classList.add('enable');
  } else {
    tagEl.textContent = '未启用';
    btn.textContent = '在本站启用';
    btn.classList.add('enable');
  }
  bar.classList.remove('hidden');
}

async function loadSiteBar() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !/^https?:/i.test(tab.url)) return;
    const res = await chrome.runtime.sendMessage({ type: 'GET_SITE_STATUS', url: tab.url });
    if (res && res.ok) renderSiteBar(res);
  } catch (_) {}
}

function setupSiteToggle() {
  const btn = $('btn-site-toggle');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const st = currentSiteStatus;
    if (!st || !st.origin) return;
    btn.disabled = true;
    try {
      if (!st.enabled) {
        if (st.mode === 'disabled') {
          const res = await chrome.runtime.sendMessage({ type: 'SET_SITE_DISABLED', origin: st.origin, disabled: false });
          if (!res || !res.ok) throw new Error((res && res.error) || '恢复失败');
          showPopStatus(`已恢复 ${st.host} 取词`, true);
        } else {
          const pattern = st.origin + '/*';
          const granted = await chrome.permissions.request({ origins: [pattern] });
          if (!granted) {
            showPopStatus('未授予该站点权限');
            return;
          }
          const res = await chrome.runtime.sendMessage({ type: 'REGISTER_SITE', origin: st.origin, pattern });
          if (!res || !res.ok) throw new Error((res && res.error) || '启用失败');
          showPopStatus(`已在 ${st.host} 启用，可直接双击取词`, true);
        }
      } else if (st.mode === 'user') {
        const res = await chrome.runtime.sendMessage({ type: 'UNREGISTER_SITE', origin: st.origin });
        if (!res || !res.ok) throw new Error((res && res.error) || '停用失败');
        showPopStatus(`已在 ${st.host} 停用`, true);
      } else {
        const res = await chrome.runtime.sendMessage({ type: 'SET_SITE_DISABLED', origin: st.origin, disabled: true });
        if (!res || !res.ok) throw new Error((res && res.error) || '停用失败');
        showPopStatus(`已在 ${st.host} 暂停取词`, true);
      }
      await loadSiteBar();
    } catch (e) {
      showPopStatus('操作失败：' + ((e && e.message) || e));
    } finally {
      btn.disabled = false;
    }
  });
}

// —— Popup 快捷发音（Edge TTS 优先 + 美/英音 + 本地 speechSynthesis 秒级兜底） ——
let popupAudio = null;
async function speakInPopup(text, accent) {
  const clean = String(text || '').trim();
  if (!clean) return;
  if (popupAudio) {
    try { popupAudio.pause(); } catch (_) {}
    popupAudio = null;
  }
  let settings = null;
  try { settings = await getSettings(); } catch (_) {}
  const rate = (settings && Number(settings.ttsRate)) || 1;
  const wantEdge = !settings || settings.ttsEngine !== 'system';
  if (wantEdge && typeof Audio !== 'undefined') {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'EDGE_TTS_SYNTH',
        text: clean,
        accent: accent || undefined,
        rate,
      });
      if (res && res.ok && res.dataUrl) {
        const audio = new Audio(res.dataUrl);
        popupAudio = audio;
        await audio.play();
        return;
      }
    } catch (_) {}
  }
  try {
    if (typeof speechSynthesis === 'undefined') return;
    const u = new SpeechSynthesisUtterance(clean);
    const wantLang = accent === 'uk' ? /^en[-_]GB/i : /^en[-_]US/i;
    const voices = speechSynthesis.getVoices();
    const matched = voices.find((v) => v && wantLang.test(v.lang)) || voices.find((v) => v && /^en/i.test(v.lang));
    if (matched) u.voice = matched;
    u.lang = (matched && matched.lang) || (accent === 'uk' ? 'en-GB' : 'en-US');
    u.rate = 0.95 * rate;
    if (speechSynthesis.paused) speechSynthesis.resume();
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) {}
}

getSettings().then((s) => applyPopupTheme(s && s.themeMode)).catch(() => {});
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.settings && changes.settings.newValue) {
      applyPopupTheme(changes.settings.newValue.themeMode);
    }
  });
}

// 1.6 R4：popup 内 HTML 转义（最近收藏列表动态渲染用）
function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function refreshStats() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_TODAY_COUNT' });
    const dueCount = res?.dueQueueCount ?? res?.due ?? 0;
    $('total').textContent = res?.total ?? 0;
    $('due').textContent = dueCount;
    $('today').textContent = res?.count ?? 0;
    // 1.6 R4：没有到期待复习的词 → 按钮变完成态并禁用（打开侧栏仍可看列表）
    const btnReview = $('btn-review');
    if (btnReview && dueCount === 0) {
      btnReview.textContent = '今日复习完成 ✓';
      btnReview.disabled = true;
    } else if (btnReview) {
      btnReview.textContent = dueCount > 0 ? `开始复习 (${dueCount})` : '开始复习';
      btnReview.disabled = false;
    }
  } catch (_) {}
}

// 1.7：stats 三卡下一行小字——连续 x 天 · 毕业词 y 个（streakDays 用 lib/srs.js，读不到数据时保持隐藏）
async function loadStreakLine() {
  const el = $('streak-line');
  if (!el) return;
  try {
    const list = await getVocab();
    const graduated = list.filter((x) => x && x.graduated === true).length;
    const streak = streakDays(list);
    el.textContent = `连续 ${streak} 天 · 毕业词 ${graduated} 个`;
    el.classList.remove('hidden');
  } catch (_) {
    // 读不到生词本（扩展刚重载等）时静默，保持区块隐藏
  }
}

// —— R19：今日阅读行「📖 阅读 N 分钟」——
// 数据源 rvReadStats（chrome.storage.local，content 端心跳写入）：{ 'YYYY-MM-DD': { '<host>': 秒 } }。
// 与侧栏概览（sidepanel.js loadReadStats）同口径：当日键各站秒数合计 → floor 取整分钟。
// 无当日数据 / 结构不符 / storage 读取异常 → 整行移除（不占位更干净），绝不抛错影响其他区块。
async function loadReadLine() {
  let el = $('read-line');
  let sec = 0;
  try {
    const res = await chrome.storage.local.get('rvReadStats');
    const data = (res && res.rvReadStats) || {};
    const d = new Date();
    const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const hosts = data[ymd];
    if (hosts && typeof hosts === 'object') {
      for (const v of Object.values(hosts)) sec += Number(v) || 0;
    }
  } catch (_) {
    sec = 0; // 读取失败按无数据口径：整行移除（静默）
  }
  if (sec > 0) {
    if (!el) {
      const anchor = $('streak-line');
      if (!anchor || !anchor.parentNode) return;
      el = document.createElement('p');
      el.className = 'streak-line hidden';
      el.id = 'read-line';
      anchor.insertAdjacentElement('afterend', el);
    }
    el.textContent = `📖 阅读 ${Math.floor(sec / 60)} 分钟`;
    el.classList.remove('hidden');
  } else if (el) {
    el.remove(); // 无当日数据/读取失败：DOM 移除该行，不占位（verify-r19-polish 锁定）
  }
}

// 1.6 R4：最近收藏 5 条（按 updatedAt 排序取 5），点击打开侧栏
async function loadRecent() {
  const box = $('recent');
  const ul = $('recent-list');
  if (!box || !ul) return;
  try {
    const list = await getVocab();
    const recent = list
      .slice()
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
      .slice(0, 3);
    box.classList.remove('hidden');
    if (!recent.length) {
      ul.innerHTML = '<li class="recent-empty">还没有收藏，去文章里双击单词试试</li>';
      return;
    }
    ul.innerHTML = '';
    for (const x of recent) {
      const li = document.createElement('li');
      li.title = x.word || '';
      // 先截 20 字再转义，避免把转义序列截断
      li.innerHTML = `<span class="w">${esc(x.word)}</span><span class="m">${esc(String(x.meaning || '').slice(0, 20))}</span>`;
      li.addEventListener('click', async () => {
        try {
          await chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' });
        } catch (_) {}
        window.close();
      });
      ul.appendChild(li);
    }
  } catch (_) {
    // 读不到生词本（扩展刚重载等）时静默，保持区块隐藏
  }
}

// —— R27 v1.27.0：最近查词（chrome.storage.session['rvLookupHistory']）——
// SW 在 LOOKUP 处理成功（返回体有 meaning 且非错误体）后写入：normalizeWord 归一化、最新在前、
// 重复查询提到最前、上限 20；查询失败不记。popup 只读展示前 5 条，点击一条 → 词填入快速查词
// 输入框并复用 setupQuickLookup 的 doLookup 触发查询（不重复实现查询逻辑）。
// R38 查词历史持久化（settings.lookupHistoryPersist，默认 false）：false=读 session（现状路径）；
// true=读 storage.local['rvLookupHistoryLocal']（SW 开启后同步镜像写的独立环形队列，跨会话保留）。
// 防御口径（无 session API 的老桩环境是常态）：chrome.storage.session 缺失、读取抛错、键不存在、
// 值不是字符串数组 → 一律按空历史处理，整区保持隐藏，绝不抛错影响其他区块。settings 读取失败
// 也按现状口径（session）处理，persist 路径不会在老桩环境意外接管。
const RECENT_LOOKUP_KEY = 'rvLookupHistory';
const RECENT_LOOKUP_LOCAL_KEY = 'rvLookupHistoryLocal'; // R38：persist 开启后的 local 数据源（SW 同款键）
const RECENT_LOOKUP_SHOW = 5; // popup 侧展示条数（SW 上限 20 之外 popup 再截一道，双保险）

// setupQuickLookup 注入的 doLookup 引用（模块级中转：最近查词点击复用既有查询链路，含 loading 防连点）
let quickLookupTrigger = null;

// R38：当前数据源开关（现读现判，每次 loadRecentLookups 都取最新设置——options 里切换后
// 打开着的老 popup 也能在下一次刷新时跟随，无需重启）
async function recentLookupPersistOn() {
  try {
    const settings = await getSettings();
    return !!(settings && settings.lookupHistoryPersist === true);
  } catch (_) {
    return false; // settings 读不到（老桩/扩展刚重载）按现状口径：session
  }
}

async function loadRecentLookups() {
  const box = $('recent-lookup');
  const ul = $('recent-lookup-list');
  if (!box || !ul) return;
  const persist = await recentLookupPersistOn();
  let history = [];
  try {
    if (persist) {
      const res = await chrome.storage.local.get(RECENT_LOOKUP_LOCAL_KEY);
      const arr = res && res[RECENT_LOOKUP_LOCAL_KEY];
      if (Array.isArray(arr)) history = arr.filter((w) => typeof w === 'string' && w.trim());
    } else {
      const res = await chrome.storage.session.get(RECENT_LOOKUP_KEY);
      const arr = res && res[RECENT_LOOKUP_KEY];
      if (Array.isArray(arr)) history = arr.filter((w) => typeof w === 'string' && w.trim());
    }
  } catch (_) {
    history = []; // session/local 不可用 / 读取失败 → 空态（整区隐藏），静默不报错
  }
  const recent = history.slice(0, RECENT_LOOKUP_SHOW);
  if (!recent.length) {
    // 空态：整区隐藏（连区头都不出现）。与「最近收藏」的空态文案刻意区分——收藏是持久数据，
    // 空态给引导文案合适；查词历史是 session 临时数据（关浏览器即没），空态不值得占一行版面。
    // R38：persist 开启时 local 键缺失/为空同样按空态隐藏（SW 侧 local 队列只在 persist 开启后才写）。
    box.classList.add('hidden');
    ul.innerHTML = '';
    return;
  }
  ul.innerHTML = '';
  for (const w of recent) {
    const li = document.createElement('li');
    li.title = w; // 超长词 hover 看全称
    li.innerHTML = `<span class="w">${esc(w)}</span>`;
    li.addEventListener('click', () => {
      const input = $('ql-input');
      if (!input) return;
      input.value = w; // 回填历史词（SW 已归一化），查询走既有 doLookup
      if (typeof quickLookupTrigger === 'function') quickLookupTrigger();
    });
    ul.appendChild(li);
  }
  box.classList.remove('hidden');
}

// 「清空」小按钮：删 session 键 + 即时清空列表区（不等回读，点了立刻消失）。
// R38：persist 开启时同删 local 键（session 键也顺路删，双清——两份数据都归零，重开 popup 即空态）；
// 关闭时现状口径（只删 session，local 遗留数据不清，重新开启后恢复展示——SW 侧同口径）。
// 用 remove 而非 set 空数组：语义是"删除历史"（键消失，get 拿不到即空态），与 SW 侧
// "session 从空数组起步"的初始口径一致，也避免在 session 里留一个空数组键。
function setupRecentLookupClear() {
  const btn = $('recent-lookup-clear');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    if (await recentLookupPersistOn()) {
      try {
        await chrome.storage.local.remove(RECENT_LOOKUP_LOCAL_KEY);
      } catch (_) {} // local 不可用也继续清 session（双清尽量完成，UI 一定清）
    }
    try {
      await chrome.storage.session.remove(RECENT_LOOKUP_KEY);
    } catch (_) {} // session 不可用也照常清 UI（下次打开 popup 读不到键即空态）
    const box = $('recent-lookup');
    const ul = $('recent-lookup-list');
    if (ul) ul.innerHTML = '';
    if (box) box.classList.add('hidden');
  });
}

// onChanged 兜底刷新：SW 写历史与应答 popup 的先后顺序不受控（页内气泡等其他上下文
// 查询也会写历史），一有变化就重读渲染，打开着的 popup 也能看到最新历史。
// R38：local.onChanged 也挂上（persist 开启时数据源是 local，镜像写入同样要触发刷新；
// 关闭时 local 变化只触发一次按现状口径的重读，无副作用）。防御式注册：无对应 API 的
// 老桩环境直接跳过（可选链 + try/catch，绝不报错）。
function setupRecentLookupSync() {
  try {
    chrome.storage?.session?.onChanged?.addListener(() => {
      loadRecentLookups();
    });
  } catch (_) {}
  try {
    chrome.storage?.local?.onChanged?.addListener(() => {
      loadRecentLookups();
    });
  } catch (_) {}
}

// —— R11：页内生词荧光开关直接放 popup ——
// 与 options 设置页同一条链路：saveSettings({pageHighlight}) 落 chrome.storage.sync
// → toContentSettings 取不含密钥的 UI 配置 → 遍历所有 tab 广播 SETTINGS_UPDATED（options.js 同款逻辑）。
// 广播要带全量 content 键：传合并后的完整设置而非单键补丁，避免 toContentSettings 把缺失键回落成默认值。
async function setupHighlightToggle() {
  const box = $('opt-page-highlight');
  if (!box) return;
  let settings = null;
  try {
    settings = await getSettings();
  } catch (_) {}
  box.checked = settings ? settings.pageHighlight !== false : true; // 默认开（与 toContentSettings 的 !== false 语义一致）
  box.addEventListener('change', async () => {
    try {
      // 切换时现读现合并，避免广播出打开 popup 时刻的旧快照
      const cur = await getSettings();
      await saveSettings({ pageHighlight: box.checked });
      const safePatch = toContentSettings({ ...cur, pageHighlight: box.checked }); // 绝不含 API Key
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (!isWebTab(tab)) continue;
        chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safePatch }).catch(() => {});
      }
    } catch (_) {}
  });
}

// 底部悬浮栏显隐开关：读写 chrome.storage.local['rvDockHidden']（与 content.js 同键），
// 切换时同步落盘并向所有标签页广播 DOCK_VISIBILITY，确保完全隐藏后也能随时手动重开。
const DOCK_HIDDEN_KEY = 'rvDockHidden';

async function syncDockToggleFromStorage() {
  const box = $('opt-show-dock');
  if (!box) return;
  try {
    const res = await chrome.storage.local.get(DOCK_HIDDEN_KEY);
    box.checked = !(res && res[DOCK_HIDDEN_KEY]);
  } catch (_) {
    box.checked = true;
  }
}

async function setupDockToggle() {
  const box = $('opt-show-dock');
  if (!box) return;
  await syncDockToggleFromStorage();
  box.addEventListener('change', async () => {
    const hidden = !box.checked;
    try {
      await chrome.storage.local.set({ [DOCK_HIDDEN_KEY]: hidden });
    } catch (_) {}
    try {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (!isWebTab(tab)) continue;
        chrome.tabs.sendMessage(tab.id, { type: 'DOCK_VISIBILITY', hidden }).catch(() => {});
      }
    } catch (_) {}
  });
  try {
    chrome.storage?.local?.onChanged?.addListener((changes) => {
      if (changes && DOCK_HIDDEN_KEY in changes) {
        box.checked = !(changes[DOCK_HIDDEN_KEY] && changes[DOCK_HIDDEN_KEY].newValue);
      }
    });
  } catch (_) {}
}

// —— R11：版本行「v1.41.0 · 本地词典 49k+332k」——（R42 侦察定案：本行自 R11 起就是运行时拼接，
// HTML 占位一直是空 <p id="ver-line">，从无静态「v1.15.0」文案——R41 扫描所记「静态 v1.15.0」
// 系 R11 发布版恰为 v1.15.0 之误记，本轮已核对 git -S 历史与 v1.15.0 发布包源码确认。）
// 版本取 manifest；词典条数取 src/data/_versions.json 的 ecdict-common / ecdict-full 条数，
// 任一环节失败都静默（只显示已拿到的部分，全失败则整行维持空占位，不报错不阻塞其他功能）。
async function loadVersionLine() {
  const el = $('ver-line');
  if (!el) return;
  let ver = '';
  try {
    // R42：防御式可选链——chrome.runtime / getManifest 缺失或抛错时静默放弃版本段（不报错不阻塞）
    const mv = chrome.runtime?.getManifest?.()?.version;
    if (mv) ver = 'v' + mv;
  } catch (_) {}
  let dict = '';
  try {
    const res = await fetch(chrome.runtime.getURL('src/data/_versions.json'));
    const meta = await res.json();
    const fmt = (n) => (n >= 10000 ? Math.round(n / 1000) + 'k' : String(n || 0));
    const common = (meta.files || []).find((x) => x && x.f === 'ecdict-common.json');
    const full = (meta.files || []).find((x) => x && x.f === 'ecdict-full.json');
    if (common && common.n && full && full.n) dict = `本地词典 ${fmt(common.n)}+${fmt(full.n)}`;
  } catch (_) {}
  const parts = [ver, dict].filter(Boolean);
  if (parts.length) el.textContent = parts.join(' · ');
}

// —— R13：popup 快速查词框 ——
// 链路：输入回车/点「查词」→ chrome.runtime.sendMessage({type:'LOOKUP', word}) → SW 返回
// { word, phonetic, pos, meaning, defEn, source, ... }（与页内气泡同源；SW 落空时返回体无 meaning，
// sendMessage 异常时走 catch → 两者都显示错误文案）。★ → SAVE_WORD（entry 形状对齐
// content.js saveCurrent 的 payload：word/phonetic/pos/meaning/defEn，popup 无句子场景，
// sentence/title 不传、url 传空）。耗时在 popup 侧计时回显（同 content.js 的 elapsedMs 口径）。
// R64：★ 增加义项选择器门槛（与气泡 runAction('rv-save') 同款口径）——本地词典多义词条
// （回包带 senses 且 length>1）且未收藏时，点 ★ 先在结果区内展开轻量义项列表（首行固定
// 「用默认释义收藏」= res.meaning 走纯旧路径，其余行 forceMeaning:true 选中即存）；无 senses /
// 恰 1 条 / 句子等结果 → ★ 行为与 R13 现状逐字节一致（直存）。仅本地词典层（lookupLocalBig）
// 返回 senses：personal/vocab/entity/LLM/句子源不受影响。
const LOOKUP_SOURCE_LABEL = {
  ecdict: '本地词典',
  'ecdict-full': '本地词典·全量',
  personal: '个人词库',
  vocab: '生词本',
  entity: '专名库',
  finance: '财经表',
  google: '谷歌',
  clients5: '谷歌直连',
  mymemory: 'MyMemory',
  llm: 'AI模型',
};

function setupQuickLookup() {
  const input = $('ql-input');
  const btn = $('ql-btn');
  const resultBox = $('ql-result');
  const wordEl = $('ql-word');
  const prEl = $('ql-pr');
  const meaningEl = $('ql-meaning-text');
  const srcEl = $('ql-src');
  const saveBtn = $('ql-save');
  const errEl = $('ql-error');
  const pickerEl = $('ql-picker'); // R64：义项选择器容器（popup.html 内置；缺失时静默降级=点 ★ 直存旧行为）
  if (!input || !btn || !resultBox || !saveBtn) return;

  let lastResult = null; // LOOKUP 成功的返回体（收藏 payload 来源）
  let saved = false; // 本次结果是否已收藏（防重复）
  let querying = false; // loading 态防连点

  // —— R64：义项选择器（content.js showSensePicker 的 popup 版，门槛/口径对齐气泡）——
  // senses 元素实读为字符串（SW lookupLocalBig 返回 entry.s，词性已内嵌如「n. 通货膨胀」），
  // {p,s} 形状仅为防御兜底（按「pos + 释义」拼）。PICKER_MAX=4：最多展示前 4 条义项（主控规格
  // 定案的气泡同款上限）。展开状态以 DOM 为准（容器有子元素=已展开），再次点 ★ 不重建（气泡
  // showSensePicker 的 childElementCount 守卫同款）。
  const PICKER_MAX = 4;

  function senseLabel(s) {
    if (typeof s === 'string') return s;
    if (s && typeof s === 'object') return [s.p, s.s].filter(Boolean).join(' ').trim();
    return String(s || '');
  }

  function closePicker() {
    if (!pickerEl) return;
    pickerEl.classList.add('hidden');
    pickerEl.innerHTML = ''; // 连选择态一起清，下次展开全量重建
  }

  function openPicker() {
    if (!pickerEl || pickerEl.childElementCount) return; // 已展开则不重建（气泡同款守卫）
    const r = lastResult || {};
    const rows = [{ key: 'default', label: '用默认释义收藏' }]; // 首行固定：res.meaning 纯旧路径（不带 forceMeaning）
    (Array.isArray(r.senses) ? r.senses : []).slice(0, PICKER_MAX).forEach((s, i) => {
      const label = senseLabel(s);
      if (label) rows.push({ key: String(i), label }); // 空义项跳过，避免存空释义
    });
    pickerEl.innerHTML = '';
    for (const o of rows) {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = 'ql-pick-' + o.key;
      b.className = 'ql-pick-row' + (o.key === 'default' ? ' ql-pick-default' : '');
      b.textContent = o.label; // textContent 赋值不经 innerHTML，无注入面
      b.addEventListener('click', () => {
        closePicker(); // 选择后立即收起，再走收藏链路
        if (o.key === 'default') {
          doSave(); // 旧行为逐字节保持：不带 forceMeaning
        } else {
          doSave({ meaning: o.label, forceMeaning: true }); // 义项收藏：SW upsertWord 无条件覆盖既有释义
        }
      });
      pickerEl.appendChild(b);
    }
    pickerEl.classList.remove('hidden');
  }

  // R163（v1.163.0，R116 分级⑤归位）：快查 ★ 可访问名从符号变语义——#ql-save 内容仅字符
  // 「★」，AT 可访问名=符号（R116 分级⑤/R145 评估档案在案，popup 四面板唯一 icon-only 缺名钮）。
  // 修法=动态 aria-label 随态两处设置（resetSaveState/收藏成功，与 title 同位同源）；不取 R145
  // 档案「静态 1 行」案：aria-label 在可访问名计算中覆盖元素文本——静态设置后收藏成功态的
  // 「✓ 已收藏」文本名反被遮蔽（态可辨性回退），动态随态才同时闭合「符号名」缺口与收藏态名。
  // 零视觉零行为：纯属性，textContent/title/class/disabled 三件套与 r13/r64/r82/r92/r17-polish
  // 锁面零触碰；popup.html 零改动（本线只读）。
  function resetSaveState() {
    saved = false;
    closePicker(); // R64：新查询复位必须清掉上一词的义项列表与选择态（showResult 经本函数复位）
    saveBtn.classList.remove('ql-saved');
    saveBtn.textContent = '★';
    saveBtn.title = '收藏进生词本';
    saveBtn.setAttribute('aria-label', '收藏进生词本'); // R163：未收藏态可访问名（与 title 同文案）
    saveBtn.disabled = false;
  }

  function showResult(res, elapsed) {
    wordEl.textContent = res.word || input.value.trim();
    const pr = [res.phonetic, res.pos].filter(Boolean).join(' ');
    prEl.textContent = pr; // 音标+词性，无则整段隐藏
    prEl.classList.toggle('hidden', !pr);
    meaningEl.textContent = res.meaning || '';
    const src = LOOKUP_SOURCE_LABEL[res.source] || res.source || '';
    srcEl.textContent = src ? `${src} · ${elapsed}ms` : `${elapsed}ms`;
    resetSaveState();
    resultBox.classList.remove('hidden');
  }

  function showError(text, keepCard) {
    // R82：keepCard=true 不藏结果卡——收藏失败时 ★ 必须留在可见面，错误文案「请重试」才有可点的重试入口
    // （查询失败路径不传参，r13 E1 的「失败藏结果卡」口径逐字节不变）
    if (!keepCard) resultBox.classList.add('hidden');
    errEl.textContent = text;
    errEl.classList.remove('hidden');
  }

  async function doLookup() {
    const raw = String(input.value || '').trim();
    if (!raw || querying) return; // 空输入不触发；查询中防连点
    querying = true;
    btn.disabled = true;
    btn.textContent = '查询中…';
    errEl.classList.add('hidden');
    resultBox.classList.add('hidden');
    const t0 = Date.now();
    try {
      const res = await chrome.runtime.sendMessage({ type: 'LOOKUP', word: raw });
      // 与 content.js 同口径：返回体无 meaning 一律按失败处理（含 ok:false 的错误体）
      if (res && res.meaning) {
        lastResult = res;
        showResult(res, Date.now() - t0);
        loadRecentLookups(); // R27：查询成功（SW 已记录历史）→ 重读「最近查词」（R38 起按 persist 开关选 session/local 数据源）
        // 后台静默预取发音，点 🔊 秒出
        try {
          chrome.runtime.sendMessage({ type: 'EDGE_TTS_PREFETCH', text: res.word || raw, accent: 'us' }).catch(() => {});
        } catch (_) {}
      } else {
        const why = res && res.error ? String(res.error) : '没有查到「' + raw + '」';
        showError('查询失败：' + why);
        lastResult = null;
      }
    } catch (_) {
      lastResult = null;
      showError('查询失败，扩展可能已更新，请重新打开 popup');
    }
    querying = false;
    btn.disabled = false;
    btn.textContent = '查词';
  }

  async function doSave(override) {
    if (!lastResult || saved || saveBtn.disabled) return;
    saveBtn.disabled = true; // 请求期间防连点
    const entry = {
      word: lastResult.word || String(input.value || '').trim(),
      phonetic: lastResult.phonetic || '',
      pos: lastResult.pos || '',
      meaning: override && override.meaning ? override.meaning : (lastResult.meaning || ''),
      defEn: lastResult.defEn || '',
      url: '', // popup 场景无页面上下文：来源页留空（SW upsertWord 对空 url 兼容）
    };
    // R64：仅义项收藏追加 forceMeaning:true（原 6 键基础上仅加此键，url 仍空、无 sentence/title）；
    // 默认路径绝不带该键——entry 保持原 6 键形状，旧行为逐字节保持
    if (override && override.forceMeaning) entry.forceMeaning = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry });
      if (res && res.ok) {
        saved = true;
        saveBtn.textContent = '✓ 已收藏';
        saveBtn.classList.add('ql-saved');
        saveBtn.title = '已收藏，下次查询新词自动复位';
        saveBtn.setAttribute('aria-label', '已收藏'); // R163：已收藏态可访问名（aria-label 覆盖文本名，须随态改——见 resetSaveState 上方注）
        // R71：收藏成功即刷新顶部统计与「最近收藏」——R64 后收藏多为两步郑重动作，
        // 同屏「今日 N」徽章/最近列表滞后 1 词（R71 三旅程走查可选候选采纳，2 行零撞锁）
        loadSiteBar();
setupSiteToggle();
refreshStats();
        loadRecent();
      } else {
        saveBtn.disabled = false;
        showError('收藏失败' + (res && res.error ? '：' + res.error : '，请重试'), true); // R82：keepCard——结果卡与 ★ 留在可见面供重试
      }
    } catch (_) {
      saveBtn.disabled = false;
      showError('收藏失败，扩展可能已更新，请重新打开 popup', true); // R82：同上
    }
  }

  quickLookupTrigger = doLookup; // R27：把查询入口交给「最近查词」点击复用（同一防连点/loading 链路）
  btn.addEventListener('click', doLookup);
  $('ql-speak-us')?.addEventListener('click', () => {
    const w = (lastResult && lastResult.word) || String(input.value || '').trim();
    if (w) speakInPopup(w, 'us');
  });
  $('ql-speak-uk')?.addEventListener('click', () => {
    const w = (lastResult && lastResult.word) || String(input.value || '').trim();
    if (w) speakInPopup(w, 'uk');
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doLookup();
    }
  });
  saveBtn.addEventListener('click', () => {
    // R64 门槛（气泡 runAction('rv-save') 同款）：多义词条（senses>1）且未收藏 → 先弹义项选择，
    // 不直存；saved 后门槛短路 → 落到 doSave() 的 saved 守卫（幂等 no-op，不会重复收藏）
    const r = lastResult;
    if (!saved && r && Array.isArray(r.senses) && r.senses.length > 1) {
      if (!pickerEl) { doSave(); return; } // R65 终审 A1：picker 容器缺失（防御不可达分支）兑现契约=降级直存
      openPicker();
      return;
    }
    doSave();
  });

  // R92（R82 挂账 C3）：picker 收起路径——Esc / 点外部收起。原实现弹出后只能选中/收藏，无取消口。
  // content.js 气泡同场景的 isTypingTarget 守卫不适用 popup：popup 是自有 UI（无页面级 Esc 冲突
  // 面，全文件唯一输入框 ql-input 也属本面），Esc 收起不劫持任何行为。R64 口径零动：PICKER_MAX=4
  // + 默认行 + childElementCount 守卫——★ 是展开把手不做 toggle（二次 ★ 走守卫保持展开），收起只走 Esc/外点。
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pickerEl && pickerEl.childElementCount) closePicker();
  });
  document.addEventListener('click', (e) => {
    if (!pickerEl || !pickerEl.childElementCount) return; // 未展开零开销直通（不拦任何点击）
    const t = e.target;
    if (pickerEl.contains(t)) return; // 义项行点击归行 handler（选择后本就收起）
    if (t === saveBtn || saveBtn.contains(t)) return; // ★ 把手豁免：二次 ★ 走 R64 守卫保持展开
    closePicker(); // 其余任意位置点击 → 收起（取消语义）
  });
}

// R91（R81 挂账 F2）：SW 重载窗口期 OPEN_SIDEPANEL 会 reject——旧实现两处 await 无 catch →
// unhandled rejection、popup 卡住无反馈。修法：try/catch + alert 提示（R61 评分失败反馈同口感），
// 失败时 popup 保持打开供用户重试；成功路径 window.close() 语义不变。
// btn-review 侧栏没打开成功就不发 REVIEW_MODE（复习模式只该在侧栏确实打开后进入）。
const OPEN_PANEL_FAIL_MSG = '侧栏暂时无法打开：扩展刚重载？请重试';

$('btn-panel').addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' });
    window.close();
  } catch (_) {
    showPopStatus(OPEN_PANEL_FAIL_MSG);
  }
});

$('btn-companion')?.addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' });
  } catch (_) {
    showPopStatus(OPEN_PANEL_FAIL_MSG);
    return;
  }
  for (let attempt = 0; attempt <= RV_REVIEW_MODE_RETRY_MAX; attempt++) {
    try {
      await chrome.runtime.sendMessage({ type: 'OPEN_COMPANION_TAB' });
      window.close();
      return;
    } catch (_) {
      if (attempt < RV_REVIEW_MODE_RETRY_MAX) {
        await new Promise((r) => setTimeout(r, RV_REVIEW_MODE_RETRY_MS));
      }
    }
  }
  window.close();
});

// R132（v1.132.0，R101 SW 侧 rvSendReviewModeWithRetry 同构平移·F94-1 popup 侧）：
// OPEN_SIDEPANEL resolve 只证明 SW 收到开面板指令，面板页监听未必注册完毕（冷启动/慢机加载窗）
// ——旧实现单发 REVIEW_MODE .catch(()=>{}) 把「Receiving end does not exist」静默吞掉 →
// 「只开面板不进复习」（R94 挂账 popup 侧同构竞态）。修法：有界重试，参数对齐 R101 SW 侧；
// 信号语义与 R101 一致——全扩展仅 sidepanel.js 注册 onMessage 监听（R106 走查#2 前提，
// popup/options 零监听——字面哨兵禁写「runtime.」前缀，见 r101 P1），reject=面板未就绪、
// resolve=面板已收到并同步执行 startReview，
// resolve 即停发=零重复投递（sidepanel startReview 无重入守卫，禁止盲重试）。与 SW 侧差异：
// ①重试窗内 popup 必须存活（window.close 销毁上下文会掐断重试链），故 await 落定后再关——
// 热路径（面板已就绪）首发即 resolve，关窗时机与旧实现观感一致；②耗尽升级为 alert（R91
// 口感：popup 保持打开供用户重试），对齐「每次失败都有反馈、不卡死」。
const REVIEW_MODE_FAIL_MSG = '复习模式暂时未能进入：扩展刚重载？请重试';
const RV_REVIEW_MODE_RETRY_MAX = 20; // 首发外最多再试 20 次，间隔 300ms ≈ 6s，覆盖慢机冷启动加载窗（对齐 R101）
const RV_REVIEW_MODE_RETRY_MS = 300;
async function rvSendReviewModeWithRetry() {
  for (let attempt = 0; attempt <= RV_REVIEW_MODE_RETRY_MAX; attempt++) {
    try {
      await chrome.runtime.sendMessage({ type: 'REVIEW_MODE' });
      return true; // resolve 即停发：面板已收到并同步执行 startReview（零重复投递，同 R101）
    } catch (_) {
      if (attempt < RV_REVIEW_MODE_RETRY_MAX) {
        await new Promise((r) => setTimeout(r, RV_REVIEW_MODE_RETRY_MS));
      }
    }
  }
  return false; // 耗尽降级终点=修复前（REVIEW_MODE 丢失不进复习），升级为 R91 口感 alert 反馈
}

$('btn-review').addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' });
  } catch (_) {
    showPopStatus(OPEN_PANEL_FAIL_MSG);
    return;
  }
  const delivered = await rvSendReviewModeWithRetry();
  if (!delivered) {
    showPopStatus(REVIEW_MODE_FAIL_MSG);
    return;
  }
  window.close();
});

$('btn-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

async function refreshLiveCapBtn() {
  const btn = $('btn-livecap');
  if (!btn) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.runtime.sendMessage({ type: 'LIVE_CAP_STATUS' });
    const activeHere = !!(res?.ok && res.session?.active && tab && res.session.tabId === tab.id);
    btn.dataset.active = activeHere ? '1' : '0';
    btn.textContent = activeHere ? '⏹ 关闭字幕' : '🎙 实时字幕';
  } catch { /* ignore */ }
}

$('btn-livecap')?.addEventListener('click', async () => {
  const btn = $('btn-livecap');
  const errEl = $('livecap-err');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  btn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('未找到活动标签页');
    const isStop = btn.dataset.active === '1';
    const res = await chrome.runtime.sendMessage(
      isStop ? { type: 'LIVE_CAP_STOP' } : { type: 'LIVE_CAP_START', tabId: tab.id }
    );
    if (!res?.ok) throw new Error(res?.error || '实时字幕切换失败');
    await refreshLiveCapBtn();
    window.close();
  } catch (e) {
    if (errEl) {
      errEl.textContent = e?.message || String(e);
      errEl.classList.remove('hidden');
    }
  } finally {
    btn.disabled = false;
  }
});

// R17 清理：移除旧的新闻站直达入口按钮及其处理器——插件早已是通用新闻工具，
// 单一品牌残留按钮不再保留（popup.html 同步删除该按钮；无其他常量/引用依赖此入口）

$('btn-pdf').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/pdf/viewer.html') });
  window.close();
});

$('btn-epub').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/epub/viewer.html') });
  window.close();
});

loadSiteBar();
setupSiteToggle();
refreshStats();
refreshLiveCapBtn();
loadRecent(); // 1.6 R4：最近收藏列表
loadStreakLine(); // 1.7：连续天数 · 毕业词
setupHighlightToggle(); // R11：页内生词荧光开关（saveSettings + 广播，与 options 同链路）
setupDockToggle(); // 底部悬浮栏显隐开关（chrome.storage.local['rvDockHidden'] + DOCK_VISIBILITY 广播）
loadVersionLine(); // R11：版本行（manifest 版本 + _versions.json 词典条数，失败静默）
setupQuickLookup(); // R13：popup 快速查词框（LOOKUP + ★ 一键收藏）
loadReadLine(); // R19：今日阅读分钟行（rvReadStats 当日合计取整分钟，无数据整行移除）
loadRecentLookups(); // R27：最近查词区（默认读 session rvLookupHistory 前 5；R38 persist 开启改读 local，无历史整区隐藏）
setupRecentLookupClear(); // R27：「清空」小按钮（remove session 键 + 即时清列表；R38 persist 开启时 local 键一并双清）
setupRecentLookupSync(); // R27：onChanged 兜底刷新（R38 起 session/local 两区都挂，SW 写入与应答先后不受控）
