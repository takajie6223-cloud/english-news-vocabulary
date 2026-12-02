import { getVocab, saveVocab as libSaveVocab, getLastVocabWriteError, removeWord, getSettings, saveSettings, safeHttpUrl } from '../lib/storage.js';
import { filterDue, stageLabel, isDue, nextDue, previewInterval, streakDays, dailyCounts, stageDistribution, gradeDistribution, easeOf, clampScale, countLearnedNewToday, applyDailyNewLimit, makeCloze, weeklyTrend, applyOverduePriority, buildSpellVariants, weekMondayStart } from '../lib/srs.js';
import { toAnkiCsv, toAnkiTsvEnriched, toMarkdown, toJsonBackup, parseJsonBackup, mergeJsonBackup, toAnkiPushItems, toQuizletTsv, toJsonl, parseJsonl, toWordList, downloadText, stamp } from '../lib/export.js';

let list = [];
let filter = 'all';
let query = '';
let domainFilter = ''; // 1.7 来源域名筛选（页面会话内记忆，不持久化；'' = 全部来源）
let tagFilter = ''; // R13 自定义标签筛选（会话内记忆；'' = 全部标签）
let sortMode = 'group'; // R12 排序模式（会话内记忆）：group=按文章分组（默认）/ alpha=字母序 / favtime=收藏时间倒序；R19 新增 tag=按标签分组（独立「按标签」按钮承载，#sort-mode 选项集被既有断言锁定为三项）
let reviewQueue = [];
let reviewIndex = 0;
let flipped = false;
let pendingNext = false; // 答"忘了"后的场景记忆停留态：空格再进入下一张
let settings = {}; // 1.6 R4：全量设置（GET_SETTINGS / storage.sync 变更时刷新），自动朗读开关用
let sessionCounts = { again: 0, hard: 0, good: 0, easy: 0 }; // 1.6 R4：本轮复习各评分计数
let reviewStartedAt = 0; // 1.10 R10 会话小结：本轮开始时刻（startReview 重置，队列走完时算「本次用时」）
let batchMode = false; // R14 批量模式开关（会话内记忆；与复习模式互斥，进复习自动退出批量）
let selectedIds = new Set(); // R14 批量已选词条 id（按 entry.id 记，分批渲染/列表刷新后勾选态还原）
let readStatsTodaySec = 0; // R15 今日阅读秒数（refresh 时从 rvReadStats 汇总，概览卡展示分钟）
let readStatsWeek = { todaySec: 0, week: new Array(7).fill(0), weekTotal: 0 }; // R18：最近 7 天阅读分钟
let spellMode = false; // R35 拼写模式（review 内布尔）：startReview 时从 settings.spellingMode 读初值，btn-spell 切换并写回
let clozeMode = false; // R36 填空模式（review 内布尔）：startReview 时从 settings.clozeMode 读初值，btn-cloze 切换并写回；与 spellMode 互斥（渲染优先级 spell > cloze）
let dictationMode = false; // Phase 4 听写模式（Listening-First）：与 spellMode/clozeMode 互斥
let requeueMode = false; // Phase 4 同轮重插：评「忘了」的词条在 3-4 张后重现巩固一次
let currentClozeTarget = ''; // Phase 4 当前填空卡命中的词形（原词或屈折变体）
let sessionAgainIds = []; // R36 本轮评「忘了」的词条 id（startReview 清空；gradeReview 去重追加、首次答错序）
let reviewFilterIds = null; // R36 一键重学的一次性队列过滤器（btn-relearn-again 置入，buildDueQueue 消费后即焚）
let reviewForceIds = null; // Phase 4 顽固词专项复习一次性过滤器（不限 dueAt，startReview 消费后即焚）
let relearnBusy = false; // R36 重学按钮防重入（点击后有多段 await，防连点双开）
let articleMode = false; // R37 本页态（会话内记忆）：只看当前文章的生词（#btn-this-page 切换；再点或 Esc 退出）
let articleFilter = null; // R37 当前文章标识 { url, title, host }（GET_ACTIVE_ARTICLE ok:true 时置入；ok:false 保持 null）
let articleTip = ''; // R37 ok:false 时的错误原因原文（提示行 .rv-thispage-tip 展示；退出本页态时清空）
let weekMode = false; // R46 本周态（会话内记忆，不持久化）：只看本周（周一起算）收藏的生词（#btn-this-week 切换；再点或 Esc 退出；与 articleMode 互斥）

const $ = (id) => document.getElementById(id);

// R15 今日阅读秒数：rvReadStats → { '<ymd>': { '<host>': 秒 } }（content 端心跳写入），
// 汇总当日各站秒数；键缺失/结构不符按 0 处理（旧数据与未装 content 的场景兼容）。
// R18：顺带聚合最近 7 天每日阅读分钟（旧→新 7 槽数组），概览阅读行内迷你条展示。
// R21：再聚合今日/7 天的各站秒数（todayHosts/weekHosts），概览阅读行 title 列分钟数 Top3 站点。
const READ_STATS_KEY = 'rvReadStats';
function readYmd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
async function loadReadStats() {
  // R21：+ todayHosts/weekHosts（各站秒数聚合，概览阅读行 title 站点排行用；合计口径不变）
  const out = { todaySec: 0, week: new Array(7).fill(0), weekTotal: 0, todayHosts: {}, weekHosts: {} };
  try {
    const res = await chrome.storage.local.get(READ_STATS_KEY);
    const data = (res && res[READ_STATS_KEY]) || {};
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today);
    start.setDate(start.getDate() - 6); // 含今天共 7 天窗口
    const startMs = start.getTime();
    for (const [ymd, hosts] of Object.entries(data)) {
      if (!hosts || typeof hosts !== 'object') continue;
      // 日期键只认 YYYY-MM-DD 形状（内容端写入口径）；逐日累加各站秒数
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd));
      if (!m) continue;
      const dayMs = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      if (dayMs < startMs || dayMs > today.getTime()) continue;
      const isToday = dayMs === today.getTime();
      let sum = 0;
      for (const [host, v] of Object.entries(hosts)) {
        const sec = Number(v) || 0;
        if (!(sec > 0)) continue; // 0/负值不计入站点聚合（对合计秒数的影响与原实现 Number(v)||0 一致）
        sum += sec;
        out.weekHosts[host] = (out.weekHosts[host] || 0) + sec;
        if (isToday) out.todayHosts[host] = (out.todayHosts[host] || 0) + sec;
      }
      const idx = Math.round((dayMs - startMs) / (24 * 3600 * 1000));
      if (idx >= 0 && idx < 7) out.week[idx] += sum;
      out.weekTotal += sum;
      if (isToday) out.todaySec = sum;
    }
  } catch (_) {}
  return out;
}

// —— R45 生词本容量预警（数据健康保险；分片存储迁移不在本轮）——
// 背景（R41 压测实证；R46 勘误「单键」归因→全区总配额 QUOTA_BYTES，vocab 占 ~99% 数值结论不变）：chrome.storage.local 10MiB 总配额（manifest 无 unlimitedStorage）
// ≈3.9 万词条封顶，写满后生词本保存会静默失败=数据丢失风险。本轮只做预警横幅 UI。
// 档位：≥8MiB 琥珀 warn（≈3.1 万词）/ ≥9MiB 红 crit（≈3.5 万词）/ 阈值以下 hidden 恒在
// （零视觉零布局影响）。全防御 try/catch：API 缺失/异常/返回非数字 → 横幅保持隐藏并 return。
// 时机落位（按现有代码结构）：挂在 refresh() 尾部每次现读——refresh 的既有触发面恰为
// 「初始化直调一次 + storage.onChanged(vocab) 词条变更路径 + 各编辑操作后」（R79 移除
// VOCAB_CHANGED 死面监听后口径：该消息生产码零发送方，storage.onChanged 已覆盖同语义），
// 即规格要求的「初始化一次 + vocabulary 变更路径跟随」；refresh 无滚动/输入热路径调用，
// 非高频，每次现读保证档位可升可降（清理存储后预警自动解除）。读取不 await（自守异步），
// 不影响 R16 的 refresh 耗时采样 V.lastRefreshMs。
const STOR_WARN_BYTES = 8 * 1024 * 1024; // 琥珀预警线（≈3.1 万词）
const STOR_CRIT_BYTES = 9 * 1024 * 1024; // 红色危急线（≈3.5 万词）
const STOR_CEIL_BYTES = 10 * 1024 * 1024; // chrome.storage.local 总配额（全区 QUOTA_BYTES，R46 勘误归因）
const STOR_MB = 1048576;

// R48：saveVocab 本地包装——写失败/恢复立即刷新容量预警横幅（横幅读 lib 的
// getLastVocabWriteError()，见 updateStorageWarn 错误态）。语义与 lib 逐字节一致（成功返回
// list、失败照抛不改调用方 try/catch 行为），仅 finally 追加一次横幅刷新（幂等：成功路径
// refresh() 尾部本就会再调一次）。不改 13 处调用点。
async function saveVocab(nextList) {
  ovTrendCache = ''; // Phase 4：本地修改生词本立即失效趋势缓存
  try {
    return await libSaveVocab(nextList);
  } finally {
    try { updateStorageWarn(); } catch (_) {}
  }
}

async function updateStorageWarn() {
  const el = document.getElementById('rv-stor-warn');
  if (!el) return;
  // R48 错误态优先：本实例最近一次 saveVocab 写失败（quota/异常）→ 红条「保存失败」
  // （无论容量档位——写失败比容量预警更紧急）。写成功即由 lib 清除，横幅回落容量档位。
  const werr = getLastVocabWriteError();
  if (werr && typeof werr === 'object' && werr.message) {
    el.className = 'rv-stor-err';
    el.textContent = `🛑 生词本保存失败（${werr.message}）——刚才的改动可能没有保存！请先导出 JSON 备份，清理存储（删除已掌握词 / 设置页清空段译缓存）后重试`;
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
  // API 缺失/异常/返回非数字/阈值以下：hidden 恒在并清空现场（静默降级，绝不影响既有面板）
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < STOR_WARN_BYTES) {
    el.hidden = true;
    el.className = '';
    el.textContent = '';
    return;
  }
  const crit = bytes >= STOR_CRIT_BYTES;
  const mb = (bytes / STOR_MB).toFixed(1);
  const n = list.length; // 与概览「总词数」卡同口径（refresh 已载入的 list 数据源）
  el.className = crit ? 'rv-stor-crit' : 'rv-stor-warn';
  el.textContent = crit
    ? `🛑 生词本存储已用 ${mb} MB / ${STOR_CEIL_BYTES / STOR_MB} MB（约 ${n} 词）——即将写满，新词可能保存失败！请立即导出 JSON 备份并清理已掌握词`
    : `⚠ 生词本存储已用 ${mb} MB / ${STOR_CEIL_BYTES / STOR_MB} MB（约 ${n} 词），接近本机上限——建议尽快导出 JSON 备份`;
  el.hidden = false;
}

async function refresh() {
  const t0 = performance.now(); // R16：refresh 耗时采样（__spTest.lastRefreshMs）
  list = await getVocab();
  // Phase 4：概览收起态时随词表更新失效趋势缓存；展开态保留当前快照（兼容 R39 B6）
  if (!$('overview')?.open) ovTrendCache = '';
  // Phase 4：清理已删除词条在虚拟列表高度覆盖表中的残留
  if (V.hOver.size) {
    const liveIds = new Set(list.map((x) => String(x && x.id)));
    for (const k of [...V.hOver.keys()]) {
      if (!String(k).startsWith('g:') && !liveIds.has(k)) V.hOver.delete(k);
    }
  }
  // R14：批量已选项剔除已消失的词条（其他端删除等场景），操作条计数保持真实
  if (selectedIds.size) {
    const ids = new Set(list.map((x) => x.id));
    for (const id of [...selectedIds]) if (!ids.has(id)) selectedIds.delete(id);
    if (batchMode) updateBatchBar();
  }
  const readStats = await loadReadStats(); // R15/R18：概览阅读行（今日秒数 + 7 天迷你条）数据源
  readStatsTodaySec = readStats.todaySec;
  readStatsWeek = readStats;
  // R17：筛选器重建提到 renderList 之前——标签/来源被管理操作或外部变更移除时，
  // 失效选中先回落（全部标签/全部来源），随后的 renderList 直接按回落后的口径渲染，
  // 避免「下拉已清回全部、列表却还是旧筛选空窗」的一帧错位
  renderDomainFilter(); // 1.7：来源域名下拉选项随生词本刷新
  renderTagFilter(); // R13：标签筛选下拉选项随生词本刷新（R17 起选项带词条计数）
  renderTagDatalist(); // R17：详情标签输入 datalist 聚合已有标签（自动补全防同义碎片化）
  if (tagOpsOpen()) renderTagOpsList(); // R17：标签管理面板开着时随词表同步（计数/行集实时）
  // R16：keepScroll——refresh 由编辑保存/外部变更触发，虚拟态下保留滚动现场不跳位
  // （分批路径不读该参数，行为与原先逐字节一致）
  renderList({ keepScroll: true });
  renderStats();
  renderOverview();
  updateStorageWarn(); // R45：容量预警档位随 refresh 现读（不 await，见函数头注释；init 直调 refresh + 词条变更路径均覆盖）
  V.lastRefreshMs = performance.now() - t0;
}

function renderStats() {
  // R35：待复习口径统一为到期队列 buildDueQueue()（dailyNewLimit>0 时已按每日新词上限过滤超限新词，
  // 与概览计划卡/复习队列数量恒一致）；limit=0 时与 filterDue 全等，旧断言零影响
  const due = buildDueQueue().length;
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const today = list.filter((x) => (x.updatedAt || x.createdAt) >= todayStart.getTime()).length;
  $('stats').textContent = `共 ${list.length} · 待复习 ${due} · 今日 ${today}`;
}

// —— 1.6 R4 学习概览：数字卡（总词/待复习/今日新收/连续天数/毕业词）+ 最近 7 天收藏迷你条形图 ——
// 1.10 R10 追加三块：阶段分布条 / 最近 30 天收藏热力图 / 今日复习计划卡
const OV_DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六']; // getDay() 0=周日
// R10 阶段分布 6 段标签（与 srs.js stageDistribution 桶序一一对应：前 5 段=未毕业 stage0..4，末段=已毕业单列）
const OV_DIST_LABELS = ['新词', '1天', '2天', '4天', '7天', '已毕业'];

// R10 热力图格子串：7 行（周一…周日）× 按周对齐列，覆盖最近 30 天（含今天）。
// 按每日收藏数（createdAt 自然日）分 4 档色深：0 灰 / 1-2 / 3-5 / 6+ 橙加深；周对齐越界处补空位。
function heatmapCellsHtml(now) {
  const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const counts = new Map();
  for (const x of list || []) {
    const ts = Number((x && x.createdAt) || 0);
    if (!ts) continue;
    const k = keyOf(new Date(ts));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const firstReal = new Date(today);
  firstReal.setDate(firstReal.getDate() - 29); // 含今天共 30 天
  const colStart = new Date(firstReal);
  colStart.setDate(colStart.getDate() - ((colStart.getDay() + 6) % 7)); // 回退到所在周的周一
  let html = '';
  const cur = new Date(colStart);
  while (cur.getTime() <= today.getTime()) {
    for (let r = 0; r < 7; r += 1) {
      const d = new Date(cur);
      d.setDate(d.getDate() + r);
      if (d.getTime() < firstReal.getTime() || d.getTime() > today.getTime()) {
        html += '<i class="hm-cell blank"></i>'; // 周对齐补位（首列头部 / 尾列尾部的空格）
        continue;
      }
      const n = counts.get(keyOf(d)) || 0;
      const level = n >= 6 ? 3 : n >= 3 ? 2 : n >= 1 ? 1 : 0;
      const isToday = d.getTime() === today.getTime();
      html += `<i class="hm-cell lv${level}${isToday ? ' today' : ''}" title="${escapeAttr(`${d.getMonth() + 1}月${d.getDate()}日 · ${n} 个`)}" data-count="${n}"></i>`;
    }
    cur.setDate(cur.getDate() + 7);
  }
  return html;
}

// R25 最近 7 天复习活动迷你热力：聚合全表各词条 gradeHistory（R15 复习落账数组 [{t,g}]，
// 旧数据可能缺失/为空，按 0 兼容）按自然日计数，取最近 7 天（含今天）横向一行 7 格。
// ⚠️ 独立类名 .rvh-*（.rvh-grid/.rvh-cell/.rvh-cell.today/.rvh-cell.lv1-3），绝不可复用 .hm-*：
// verify-r10 B2 组断言数值精确锁定 30 天收藏热力的 #ov-body .hm-grid .hm-cell / .hm-cell.today。
// 色阶 4 档阈值与 30 天热力同口径（0 灰 / 1-2 lv1 / 3-5 lv2 / 6+ lv3），保持视觉语言一致。
// 空态口径（二选一取「整块仍渲染、7 格全灰」）：无任何复习记录时保持 7 格 DOM 恒定渲染
// （格子数可被套件稳定断言），灰格 title 照常显示「复习 0 次」，不再额外渲染次级文案。
function reviewHeatCellsHtml(now) {
  const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const counts = new Map();
  for (const x of list || []) {
    const h = x && x.gradeHistory;
    if (!Array.isArray(h)) continue;
    for (const ev of h) {
      const ts = Number((ev && ev.t) || 0);
      if (!ts) continue;
      const k = keyOf(new Date(ts));
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let html = '';
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const n = counts.get(keyOf(d)) || 0;
    const level = n >= 6 ? 3 : n >= 3 ? 2 : n >= 1 ? 1 : 0;
    const isToday = i === 0;
    html += `<i class="rvh-cell lv${level}${isToday ? ' today' : ''}" title="${escapeAttr(`${d.getMonth() + 1}月${d.getDate()}日 · 复习 ${n} 次`)}" data-count="${n}"></i>`;
  }
  return html;
}

// Phase 4：未来 14 天待复习负荷预测（第 0 天含已逾期到期词，第 1..13 天按本地自然日统计未毕业词条的 dueAt）
function forecast14Days(items, now = Date.now()) {
  const DAY = 24 * 3600 * 1000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const startMs = start.getTime();
  const out = [];
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    out.push({ dayOffset: i, dateMs: d.getTime(), label: `${d.getMonth() + 1}/${d.getDate()}`, count: 0 });
  }
  for (const x of Array.isArray(items) ? items : []) {
    if (!x || x.graduated === true) continue;
    const due = Number(x.dueAt || 0);
    if (!due || due <= startMs + DAY) {
      out[0].count += 1;
      continue;
    }
    const d = new Date(due);
    d.setHours(0, 0, 0, 0);
    const idx = Math.round((d.getTime() - startMs) / DAY);
    if (idx >= 1 && idx < 14) out[idx].count += 1;
  }
  return out;
}

// Phase 4：顽固词筛选（lapses >= 3 且未毕业，按遗忘次数降序）
function leechWords(items) {
  return (Array.isArray(items) ? items : [])
    .filter((x) => x && x.graduated !== true && Number(x.lapses || 0) >= 3)
    .sort((a, b) => Number(b.lapses || 0) - Number(a.lapses || 0) || Number(a.dueAt || 0) - Number(b.dueAt || 0));
}

function renderOverview() {
  const body = $('ov-body');
  if (!body) return;
  try {
    const now = Date.now();
    // R35：概览「待复习」数字卡与计划卡统一用 buildDueQueue() 口径（dailyNewLimit>0 时已按
    // 每日新词上限过滤超限新词，两处数量恒一致；limit=0 时与 filterDue 全等，旧断言零影响），
    // 数字卡 title 注明过滤口径
    const dueQ = buildDueQueue();
    const due = dueQ.length;
    const limitOn = (Number(settings && settings.dailyNewLimit) || 0) > 0;
    const dueCardTitle = limitOn ? ' title="已按每日新词上限过滤"' : '';
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    // R12 口径说明：概览卡「今日新收」按 createdAt（收藏时间）统计今天新收藏的词（纯「新收」视角）。
    // 注意与「今日」主口径的差异——顶部统计行与 popup（GET_TODAY_COUNT）的「今日」按 updatedAt||createdAt
    // （今天有任何编辑/复习动作都算，见 service-worker.js GET_TODAY_COUNT）；主口径被 verify 断言锁定、
    // 沿用现状不改语义，仅在概览单列新收口径并以「（按收藏时间）」标注。
    const today = list.filter((x) => Number(x.createdAt || 0) >= todayStart.getTime()).length;
    const graduatedN = list.filter((x) => x.graduated === true).length;
    const streak = streakDays(list, now);
    const counts = dailyCounts(list, 7, now); // 按 createdAt 统计
    const max = Math.max(1, ...counts);
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);
    const bars = counts
      .map((n, i) => {
        const d = new Date(start);
        d.setDate(d.getDate() + i);
        // 高度按最大值归一（上限 38px，留出日期标签行）；0 收藏给 3px 底线
        const h = n > 0 ? Math.max(8, Math.round((n / max) * 38)) : 3;
        const tip = `${d.getMonth() + 1}月${d.getDate()}日 · 收藏 ${n} 个`;
        return `<div class="ov-bar-col"><div class="ov-bar${n === 0 ? ' zero' : ''}" style="height:${h}px" title="${escapeAttr(tip)}" data-count="${n}"></div><span class="ov-day">${OV_DAY_LABELS[d.getDay()]}</span></div>`;
      })
      .join('');
    // R10 阶段分布条：graduated 单列（stageDistribution 口径），段宽按数量占比、毕业段绿色
    const dist = stageDistribution(list);
    const distTotal = dist.reduce((s, b) => s + b.count, 0);
    const segs = dist
      .map((b, i) => {
        if (!b.count) return '';
        const pct = distTotal ? ((b.count / distTotal) * 100).toFixed(2) : '0';
        const cls = b.graduated ? 'grad' : `s${b.stage}`;
        return `<div class="ov-dist-seg ${cls}" style="width:${pct}%" title="${escapeAttr(`${OV_DIST_LABELS[i]} · ${b.count} 个`)}" data-count="${b.count}"></div>`;
      })
      .join('');
    const legend = dist
      .map((b, i) => `<span class="ov-dist-leg"><i class="dot ${b.graduated ? 'grad' : `s${b.stage}`}"></i>${OV_DIST_LABELS[i]} ${b.count}</span>`)
      .join('');
    // R10 今日复习计划卡：到期词前 8（dueAt 最早优先，与 startReview 队列同序）；行点击直接进入复习
    // R35：dueQ 已在函数开头统一口径（buildDueQueue），此处复用不重复构建
    const planRows = dueQ
      .slice(0, 8)
      .map((x) => {
        const sent = isSentCard(x);
        const full = oneLine(sent ? x.sentence || x.word : x.word);
        return `<div class="ov-plan-row${sent ? ' sent' : ''}" data-id="${escapeAttr(x.id)}" title="${escapeAttr(`进入复习：${trunc(full, 40)}`)}"><span class="ov-plan-word">${escapeHtml(sent ? trunc(full, 16) : full)}</span><span class="ov-plan-stage">${escapeHtml(stageLabel(x.stage))}</span>${x.lapses > 0 ? `<span class="ov-plan-lapse" title="曾忘了 ${x.lapses} 次">忘了 ${x.lapses} 次</span>` : ''}</div>`;
      })
      .join('');
    const planMore = dueQ.length > 8 ? `<div class="ov-plan-more">还有 ${dueQ.length - 8} 个…</div>` : '';
    const planHtml = dueQ.length
      ? `<p class="ov-plan-title">今日复习计划 · ${dueQ.length} 个待复习</p><div class="ov-plan-list">${planRows}${planMore}</div>`
      : `<p class="ov-plan-title">今日复习计划</p><p class="ov-plan-none">今天没有到期词 ✓</p>`;
    // R15 复习结果分布：gradeHistory 历史累计（again/hard/good/easy 四段，段宽按占比着色）
    const gd = gradeDistribution(list);
    const gdTotal = gd.reduce((s, b) => s + b.count, 0);
    const GD_LABELS = { again: '忘了', hard: '模糊', good: '记得', easy: '太简单' };
    const gdSegs = gd
      .map((b) => {
        if (!b.count) return '';
        const pct = gdTotal ? ((b.count / gdTotal) * 100).toFixed(2) : '0';
        // R25：title 追加占比（保留一位小数）。gdTotal 恒 >0（0 计数段不渲染），不出除零；
        // data-count 属性口径不变（段宽 style.width 仍按原 toFixed(2)，只增强 title 文案）。
        const share = gdTotal ? ((b.count / gdTotal) * 100).toFixed(1) : '0.0';
        return `<div class="gd-seg ${b.grade}" style="width:${pct}%" title="${escapeAttr(`${GD_LABELS[b.grade]} · ${b.count} 次 · 占比 ${share}%`)}" data-count="${b.count}"></div>`;
      })
      .join('');
    const gdLegend = gd
      .map((b) => `<span class="ov-dist-leg"><i class="dot gd-${b.grade}"></i>${GD_LABELS[b.grade]} ${b.count}</span>`)
      .join('');
    const gdHtml = gdTotal
      ? `<div class="ov-dist gd-dist"><div class="ov-dist-bar">${gdSegs}</div><div class="ov-dist-legend">${gdLegend}</div></div>`
      : `<div class="ov-dist gd-dist"><p class="gd-none">还没有复习记录 ✓</p></div>`;
    // R15 今日阅读行：content 端心跳记录的当日停留分钟（rvReadStats，多站合计；无数据 0 分钟）。
    // 注意：R10 断言锁定 .ov-cards 恰五张数字卡，故阅读分钟用独立提示行（.ov-read）展示。
    // R18：行内追加最近 7 天阅读迷你条（7 格按分钟着色，与收藏柱状图同风格；纯展示无断言锁定）。
    const readMin = Math.floor(readStatsTodaySec / 60);
    const weekMin = readStatsWeek.week.map((s) => Math.floor(s / 60));
    const readWeekMax = Math.max(1, ...weekMin);
    const readSpark = weekMin
      .map((m, i) => {
        const lv = m >= 30 ? 3 : m >= 10 ? 2 : m >= 1 ? 1 : 0;
        const d = new Date(now);
        d.setDate(d.getDate() - (6 - i));
        return `<i class="rd-cell lv${lv}" title="${escapeAttr(`${d.getMonth() + 1}月${d.getDate()}日 · 阅读 ${m} 分钟`)}"></i>`;
      })
      .join('');
    const readWeekTotalMin = Math.floor(readStatsWeek.weekTotal / 60);
    // R21 阅读站点排行：title 列出分钟数 Top3 站点（当日必带、7 天合计可选带）；纯 title 文案增强，
    // DOM 结构不变（.ov-cards 五卡与 .ov-plan 既有断言锁定勿碰）。站点名即 rvReadStats 的 host 键，
    // 排序按秒数降序（同秒按站点名稳定序），分钟数与合计同一 Math.floor 口径（不足 1 分显示 0 分）。
    const readTopSites = (hosts) => Object.entries(hosts || {})
      .sort((a, b) => (b[1] || 0) - (a[1] || 0) || String(a[0]).localeCompare(String(b[0])))
      .slice(0, 3)
      .map(([h, s]) => `${h} ${Math.floor((s || 0) / 60)} 分`)
      .join(' · ');
    const readTodayTop = readTopSites(readStatsWeek.todayHosts);
    const readWeekTop = readTopSites(readStatsWeek.weekHosts);
    const readTip = readStatsTodaySec > 0
      ? `今日已阅读 ${readMin} 分钟${readTodayTop ? ` · ${readTodayTop}` : ''}`
      : '今天还没有阅读记录';
    const readWeekTip = `最近 7 天合计 ${readWeekTotalMin} 分钟${readWeekTop ? ` · ${readWeekTop}` : ''}`;
    const fc = forecast14Days(list, now);
    const fcMax = Math.max(1, ...fc.map((d) => d.count));
    const fcBars = fc
      .map((d, i) => {
        const h = d.count > 0 ? Math.max(6, Math.round((d.count / fcMax) * 32)) : 3;
        const tip = `${i === 0 ? '今天(含逾期)' : d.label} · 预计待复习 ${d.count} 词`;
        return `<div class="ov-fc-col" title="${escapeAttr(tip)}"><div class="ov-fc-bar${i === 0 ? ' today' : ''}${d.count === 0 ? ' zero' : ''}" style="height:${h}px" data-count="${d.count}"></div><span class="ov-fc-day">${i % 3 === 0 ? escapeHtml(i === 0 ? '今' : d.label) : ''}</span></div>`;
      })
      .join('');
    const leeches = leechWords(list);
    const leechHtml = leeches.length
      ? `<div class="ov-leech" id="ov-leech"><span>⚠ 顽固词 <b>${leeches.length}</b> 个（遗忘 ≥ 3 次）</span><button class="btn-mini ov-leech-btn" id="btn-review-leeches" type="button">专项复习</button></div>`
      : '';
    body.innerHTML = `
      <div class="ov-cards">
        <div class="ov-card"><b>${list.length}</b><span>总词数</span></div>
        <div class="ov-card"${dueCardTitle}><b>${due}</b><span>待复习</span></div>
        <div class="ov-card"><b>${today}</b><span>今日新收</span><i class="ov-cal">（按收藏时间）</i></div>
        <div class="ov-card"><b>${streak}</b><span>连续天数</span></div>
        <div class="ov-card"><b>${graduatedN}</b><span>毕业词</span></div>
      </div>
      <div class="ov-chart">${bars}</div>
      <p class="ov-note">最近 7 天每日收藏（按收藏时间统计，悬停看数字）</p>
      <p class="ov-note ov-read" id="ov-read" title="${escapeAttr(readTip)}">📖 今日阅读 ${readMin} 分钟<span class="rd-spark" title="${escapeAttr(readWeekTip)}">${readSpark}</span><span class="rd-week">7 天 ${readWeekTotalMin} 分</span></p>
      <p class="ov-cap">阶段分布</p>
      <div class="ov-dist"><div class="ov-dist-bar">${segs}</div><div class="ov-dist-legend">${legend}</div></div>
      <p class="ov-cap">复习结果分布（历史累计${gdTotal ? ` · 共 ${gdTotal} 次` : ''}）</p>
      ${gdHtml}
      <p class="ov-cap">最近 30 天收藏热力</p>
      <div class="ov-heat"><div class="hm-grid">${heatmapCellsHtml(now)}</div><div class="hm-legend">少<i class="hm-sw s0"></i><i class="hm-sw s1"></i><i class="hm-sw s2"></i><i class="hm-sw s3"></i>多</div></div>
      <p class="ov-cap">最近 7 天复习活动</p>
      <div class="rvh-grid">${reviewHeatCellsHtml(now)}</div>
      <div class="ov-plan" id="ov-plan">${planHtml}</div>
      ${leechHtml}
      <div class="ov-forecast" id="ov-forecast"><p class="ov-cap">📅 未来 14 天待复习负荷预测</p><div class="ov-fc-chart">${fcBars}</div></div>
      ${ovTrendBlockHtml()}`;
    const sub = $('ov-summary-sub');
    if (sub) sub.textContent = ` · 共 ${list.length} 词 · 待复习 ${due} · 连续 ${streak} 天`;
  } catch (_) {
    // 概览渲染失败不影响主列表
  }
}

// =====================================================================================
// —— R39 最近 8 周收藏/复习趋势（概览 #ov-trend 区块，全新 .ov-trend-* 类族）——
// ⚠️ 不挪用任何既有被锁定类名（.ov-cards 五卡 / .hm-* / .rvh-* / .gd-* / .ov-plan-* 均有
// 既有套件断言锁定），双序列柱状：收藏=橙系 / 复习=蓝系，色板走 CSS 变量主题令牌
// --ov-trend-saved / --ov-trend-reviewed（定义在 sidepanel.css 的 #ov-trend 作用域）。
// 渲染口径：
//  - 每周一列两根并列柱（saved 左橙 / reviewed 右蓝），列下周标签=该周周一（MM/DD）；
//  - 悬停 title=「第 n 周（M/D–M/D）：收藏 a · 复习 b」（n 旧→新 1..8，区间=周一–周日）；
//  - 柱高按两序列全局最大值归一（上限 36px）；0 值出 3px 淡色零柱（.zero，同 .ov-bar.zero 视觉语言）；
//  - 空态（生词本为空且趋势全 0）→ .ov-trend-none「还没有学习记录」行（独立类，
//    不是 .ov-plan-none/.gd-none）。
// 性能取舍（实测决策）：万词级 weeklyTrend（总词条 × gradeHistory 上限 200 ≈ 200 万事件）
// Node 实测 ~130ms > 50ms 阈值 → 采用「#overview 首展开才算并缓存」懒加载模式（与 #about
// 同款语义，见文件底部 toggle 监听）：未首展开时 renderOverview 只出标题 + 占位行（收起态
// 不可见）；首展开算一次并缓存 ovTrendCache，之后 refresh/renderOverview 恒走缓存零重算——
// 复习落账等高频刷新路径零开销；代价是趋势为首展开时刻的快照（与 #about 版本表一致）。
// =====================================================================================
let ovTrendCache = ''; // R39：趋势块内容缓存（''=尚未计算过；首次展开 #overview 时计算一次）
const OV_TREND_PENDING = '<p class="ov-trend-pending">展开后计算最近 8 周趋势…</p>';

/** R39：趋势块内容（8 列双柱图 + 双序列图例；空态出 .ov-trend-none 行）。数据同源 list。 */
function ovTrendContentHtml(now) {
  const trend = weeklyTrend(list, 8, now);
  const none = list.length === 0 && trend.every((w) => !w.saved && !w.reviewed);
  if (none) return '<p class="ov-trend-none">还没有学习记录</p>';
  const max = Math.max(1, ...trend.map((w) => Math.max(w.saved, w.reviewed)));
  const fmtMD = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const cols = trend
    .map((w, i) => {
      const endD = new Date(w.start);
      endD.setDate(endD.getDate() + 6); // 该周周日（title 区间终点，本地日历步进免疫 DST）
      const tip = `第 ${i + 1} 周（${fmtMD(w.start)}–${fmtMD(endD.getTime())}）：收藏 ${w.saved} · 复习 ${w.reviewed}`;
      const bar = (v, kind) => `<i class="ov-trend-bar ${kind}${v > 0 ? '' : ' zero'}" style="height:${v > 0 ? Math.max(8, Math.round((v / max) * 36)) : 3}px" data-count="${v}"></i>`;
      return `<div class="ov-trend-col" title="${escapeAttr(tip)}"><span class="ov-trend-bars">${bar(w.saved, 'saved')}${bar(w.reviewed, 'reviewed')}</span><span class="ov-trend-week">${fmtMD(w.start)}</span></div>`;
    })
    .join('');
  return `<div class="ov-trend-chart">${cols}</div><div class="ov-trend-legend"><span class="ov-trend-leg"><i class="ov-trend-dot saved"></i>收藏</span><span class="ov-trend-leg"><i class="ov-trend-dot reviewed"></i>复习</span></div>`;
}

/** R39：趋势块整体（renderOverview 尾部挂点）。未展开出占位；已展开但无缓存（含极端时序：
 *  首次 renderOverview 前就展开、toggle 时 #ov-trend 尚不存在）就地补算一次，此后恒走缓存。 */
function ovTrendBlockHtml() {
  const open = !!$('overview')?.open;
  if (open && !ovTrendCache) ovTrendCache = ovTrendContentHtml(Date.now());
  const content = ovTrendCache || OV_TREND_PENDING;
  return `<div class="ov-trend" id="ov-trend"><p class="ov-trend-cap">📈 最近 8 周趋势</p>${content}</div>`;
}

// =====================================================================================
// —— R37 文章生词汇总（侧栏「本页」视图，纯函数段）——
// 词条与「当前文章」的匹配按两条独立规则判定，命中任一即匹配：
//  a. url 规则：entry.url 与当前 url 的 origin+pathname 相等（即只比协议+主机+路径，忽略 query
//     与 hash——YouTube 句子卡 url 带 &t=42s 时间戳天然被剥掉；普通文章同一篇的多参数页视同
//     匹配）。任一方无法解析为 http(s)（非法串/其他协议）则 url 规则不命中；
//  b. title 规则：仅 entry.url 为空（popup 收藏的词条没有 url）且 entry.title 非空时，按
//     entry.title === 当前 title 精确匹配（trim 后比对、大小写敏感）。
// 有 url 的词条只走 url 规则（不回退 title——url 才是文章身份的权威标识）；
// 两条都不满足 → 不匹配。防御式：entry 非对象/入参异常一律 false，绝不抛错。
// =====================================================================================

// R37：把 url 归一成「origin + pathname」比对键（忽略 query 与 hash）；非 http(s) 或解析失败 → null
function articleUrlKey(u) {
  try {
    const p = new URL(String(u));
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return null;
    return p.origin + p.pathname;
  } catch (_) {
    return null;
  }
}

// R37：词条是否属于当前文章（入参：词条、当前页 url、当前页 title；口径见上方说明）
function matchArticle(entry, url, title) {
  try {
    if (!entry || typeof entry !== 'object') return false;
    const eUrl = String(entry.url || '').trim();
    const curKey = articleUrlKey(url);
    if (curKey && eUrl) {
      const eKey = articleUrlKey(eUrl);
      return !!eKey && eKey === curKey; // 有 url 的词条只按 url 规则判定
    }
    if (!eUrl) {
      const t = String(entry.title || '').trim();
      const ct = String(title || '').trim();
      return !!t && !!ct && t === ct;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function filtered() {
  let out = list.slice();
  if (filter === 'due') out = out.filter((x) => isDue(x));
  if (filter === 'mastered') out = out.filter((x) => Boolean(x.graduated));
  // R8 句子卡筛选：只看 pos='句' 的收句词条（「全部」仍含句子卡）
  if (filter === 'sent') out = out.filter((x) => isSentCard(x));
  if (filter === 'recent') {
    out.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  }
  // 1.7 来源域名筛选：与搜索词、chip 过滤叠加（hostname 不匹配的词条剔除）
  if (domainFilter) out = out.filter((x) => hostOf(x && x.url) === domainFilter);
  // R13 标签筛选：与 chip/来源/搜索叠加（词条 tags 数组不含所选标签的剔除）
  if (tagFilter) out = out.filter((x) => userTags(x).includes(tagFilter));
  // R37 本页态：只留属于当前文章的词条（matchArticle 口径见上）；ok:false（articleFilter=null）
  // 时直接空列表（提示行走 .rv-thispage-tip）。与搜索/chip/域名/标签叠加生效（AND 同层过滤）
  if (articleMode) {
    out = articleFilter ? out.filter((x) => matchArticle(x, articleFilter.url, articleFilter.title)) : [];
  }
  // R46 本周态：只留本周（周一起算）收藏的词条——createdAt >= weekMondayStart()（lib/srs.js
  // 导出，与 R39 weeklyTrend 周界同源）。createdAt 过滤是纯函数（词条不会变历史时间），每次
  // filtered() 现算即可、无需快照；weekMode 关时零影响；与搜索/chip/域名/标签/本页叠加生效（AND 同层）
  if (weekMode) out = out.filter((x) => Number(x.createdAt || 0) >= weekMondayStart());
  if (query) {
    const q = query.toLowerCase();
    out = out.filter(
      (x) =>
        (x.word || '').toLowerCase().includes(q) ||
        (x.meaning || '').toLowerCase().includes(q) ||
        (x.sentence || '').toLowerCase().includes(q) ||
        (x.title || '').toLowerCase().includes(q)
    );
  }
  // R12 排序模式：字母序 / 收藏时间倒序（renderList 侧同步切换为平铺列表，不按文章分组；
  // 显式排序优先于「最近」chip 的 updatedAt 时间序）
  if (sortMode === 'alpha') out.sort((a, b) => String(a.word || '').localeCompare(String(b.word || '')));
  else if (sortMode === 'favtime') out.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return out;
}

let expandedRows = new Set();   // 行内展开详情的词条 id
let collapsedGroups = new Set(); // 收起的文章分组（会话内记忆）

// —— R12 分批渲染（生词本大数据量优化）：单次最多渲染 PAGE_SIZE 行词条，其余出「显示更多」分批加载 ——
// 组头/分组结构不计入行数预算（组内行计）；「显示更多」每次 +PAGE_SIZE；
// 筛选/搜索/排序/词表刷新（新口径）时重置回首批判，「显示更多」与分组折叠的重渲保持已加载批数。
const PAGE_SIZE = 200;
let renderLimit = PAGE_SIZE; // 当前单次渲染的行数上限

function fmtDay(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function oneLine(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

// —— R8 句子卡（pos='句'，YouTube 字幕 ★收句：word=英文行截80 / meaning=中文译文 / sentence=英文整行）——
const isSentCard = (x) => !!x && x.pos === '句';

function trunc(s, n) {
  const t = oneLine(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function rowMeta(x) {
  if (x.graduated === true) return '<span class="row-ok" title="已掌握">✓</span>';
  if (x.lapses > 0) return `<span class="row-lapse" title="曾忘了 ${x.lapses} 次">⟳${x.lapses}</span>`;
  if (isDue(x)) return '<span class="row-due" title="待复习"></span>';
  return '';
}

// Phase 4：解析 URL 中的视频时间戳（&t=42s / ?t=42 / #t=42 → mm:ss / h:mm:ss）
function formatVideoTime(u) {
  try {
    const parsed = new URL(String(u || ''));
    const raw = parsed.searchParams.get('t') || (parsed.hash && /^#t=(\d+s?)/i.exec(parsed.hash)?.[1]) || '';
    const m = /^(\d+)/.exec(String(raw || '').trim());
    if (!m) return '';
    const sec = Number(m[1]);
    if (!Number.isFinite(sec) || sec < 0) return '';
    const h = Math.floor(sec / 3600);
    const min = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${h}:${String(min).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(min).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  } catch (_) {
    return '';
  }
}

// Phase 4：同词族/词形关联（从当前生词本找出与 x 共享词根/屈折家族的其他已收藏词条）
function wordFamilyMatches(x) {
  if (!x || isSentCard(x) || !inflectionMap) return [];
  const members = spellVariantsFor(x.word);
  if (!members || members.length <= 1) return [];
  const famSet = new Set(members);
  const out = [];
  for (const other of list) {
    if (!other || other.id === x.id || isSentCard(other)) continue;
    const ow = String(other.word || '').trim().toLowerCase();
    if (ow && famSet.has(ow)) out.push(other);
    if (out.length >= 8) break;
  }
  return out;
}

function detailHtml(x) {
  const safeUrl = safeHttpUrl(x.url);
  const vTime = safeUrl ? formatVideoTime(safeUrl) : '';
  // 操作按钮（单词卡/句子卡共用）：回原文按 url 渲染（句子卡 url 带 &t= 时间戳，可跳到视频位置）
  const actions = `
      ${safeUrl ? `<a class="btn primary" href="${escapeAttr(safeUrl)}" target="_blank" rel="noreferrer">${vTime ? `回原文 ${escapeHtml(vTime)}` : '回原文'}</a>` : ''}
      <button class="btn d-speak" data-id="${escapeAttr(x.id)}" title="朗读">🔊 朗读</button>
      ${!isSentCard(x) && x.sentence ? `<button class="btn d-speak-ex" data-id="${escapeAttr(x.id)}" title="朗读例句">🔊 例句</button>` : ''}
      ${x.graduated === true ? '' : `<button class="btn d-master" data-id="${escapeAttr(x.id)}" title="直接置为毕业阶，15 天后再复习">标为已掌握</button>`}
      ${(x.graduated === true || (x.stage || 0) >= 4) ? `<button class="btn d-relearn" data-id="${escapeAttr(x.id)}" title="重置为第 0 阶并立即进入待复习；复习/忘记次数保留">回炉重学</button>` : ''}
      <button class="btn d-del" data-id="${escapeAttr(x.id)}">删除</button>
      <button class="btn ghost d-fold" data-id="${escapeAttr(x.id)}">收起</button>`;
  // R13 标签编辑区（单词卡/句子卡共用）：已有标签 chips（× 删除）+ 小输入框回车添加；
  // R17：输入框挂 list="tag-suggest"（datalist 原生前缀匹配聚合已有标签，选中即用现有标签防同义碎片化）
  const tagsBlock = `
    <p class="kv kv-tags"><strong>标签</strong><span class="tag-chips">${userTags(x)
      .map((t) => `<span class="tag-chip"><span class="tag-chip-text">${escapeHtml(t)}</span><button class="tag-del" data-id="${escapeAttr(x.id)}" data-tag="${escapeAttr(t)}" title="删除标签「${escapeAttr(t)}」">×</button></span>`)
      .join('')}</span><input class="tag-add-input" data-id="${escapeAttr(x.id)}" type="text" placeholder="加标签，回车添加" maxlength="24" list="tag-suggest" /></p>`;
  const fam = wordFamilyMatches(x);
  const famBlock = fam.length
    ? `<p class="kv kv-family"><strong>同词族</strong><span class="family-chips">${fam
        .map((m) => `<button type="button" class="family-chip" data-id="${escapeAttr(m.id)}" title="${escapeAttr(m.meaning || '')}">${escapeHtml(m.word)}</button>`)
        .join('')}</span></p>`
    : '';
  if (isSentCard(x)) {
    // R8 句子卡详情：突出英文原句（衬线大字）+ 中文译文块
    return `
    <p class="rd-sent-badge">📃 句子卡</p>
    <h3 class="rd-word rd-sent-en">${escapeHtml(oneLine(x.sentence || x.word))}</h3>
    <p class="kv kv-sent-zh"><strong>中文译文</strong> ${escapeHtml(x.meaning || '')}</p>
    ${x.title ? `<p class="kv"><strong>来源</strong> ${escapeHtml(x.title)}</p>` : ''}
    ${tagsBlock}
    <p class="kv"><strong>复习</strong> ${stageLabel(x.stage)} · ${x.reviews || 0} 次 · 忘了 ${x.lapses || 0} 次</p>
    <div class="detail-actions">${actions}</div>`;
  }
  return `
    <h3 class="rd-word">${escapeHtml(x.word)}</h3>
    <p class="kv">${escapeHtml(x.phonetic || '')} ${escapeHtml(x.pos || '')}</p>
    <p class="kv kv-meaning"><strong>释义</strong> <span class="meaning-text">${escapeHtml(x.meaning || '')}</span><button class="btn-mini d-edit" data-id="${escapeAttr(x.id)}" title="行内编辑释义">编辑</button></p>
    ${x.defEn ? `<p class="kv"><strong>英文</strong> ${escapeHtml(x.defEn)}</p>` : ''}
    ${x.sentence ? `<p class="kv"><strong>例句</strong> ${escapeHtml(x.sentence)}</p>` : ''}
    ${x.title ? `<p class="kv"><strong>来源</strong> ${escapeHtml(x.title)}</p>` : ''}
    ${famBlock}
    ${tagsBlock}
    <p class="kv"><strong>复习</strong> ${stageLabel(x.stage)} · ${x.reviews || 0} 次 · 忘了 ${x.lapses || 0} 次</p>
    <div class="detail-actions">${actions}</div>`;
}

// R13 列表行标签小 chips：最多 2 个 + 「+n」（悬停看全部），不挤爆行高
function rowTagsHtml(x) {
  const tags = userTags(x);
  if (!tags.length) return '';
  const shown = tags.slice(0, 2);
  const more = tags.length - shown.length;
  const chips = shown.map((t) => `<span class="row-tag" title="${escapeAttr(t)}">${escapeHtml(t)}</span>`).join('');
  return `<span class="row-tags">${chips}${more > 0 ? `<span class="row-tag more" title="${escapeAttr(tags.join('、'))}">+${more}</span>` : ''}</span>`;
}

function rowHtml(x) {
  const open = expandedRows.has(x.id);
  const sent = isSentCard(x); // R8 句子卡行：📃 图标 + 英文行截32（title 放全文）/ 中文译文截24
  const enFull = oneLine(sent ? (x.sentence || x.word) : x.word);
  // R25 行「已推」小标：ankiedAt（Anki 推送成功回写的时间戳）truthy 才渲染，日期与 fmtDay 同款。
  // 推送记录≠复习状态（rowMeta 是 ✓/⟳/到期点等状态符号），故独立 span 放 rowTagsHtml 之后、
  // row-meta 之前，不塞进 rowMeta 返回值，避免与既有状态逻辑耦合；
  // 普通分批渲染与 R16 虚拟滚动（vSlotHtml→rowHtml）走同一函数，两条路径天然同时生效。
  const ankiChip = x.ankiedAt
    ? `<span class="row-anki" title="${escapeAttr(`已推送 Anki · ${fmtDay(x.ankiedAt)}`)}">已推</span>`
    : '';
  return `
      <div class="row${sent ? ' sent' : ''}${open ? ' open' : ''}${batchMode ? ' batchable' : ''}" data-id="${escapeAttr(x.id)}">
        ${batchMode ? `<input type="checkbox" class="row-check" data-id="${escapeAttr(x.id)}" aria-label="选择 ${escapeAttr(sent ? oneLine(x.meaning || '') : x.word || '')}"${selectedIds.has(x.id) ? ' checked' : ''} />` : ''}
        ${sent ? '<span class="row-sent-ico" title="句子卡">📃</span>' : ''}
        <span class="row-word"${sent ? ` title="${escapeAttr(enFull)}"` : ''}>${escapeHtml(sent ? trunc(enFull, 32) : x.word)}</span>
        <span class="row-meaning">${escapeHtml(sent ? trunc(x.meaning, 24) : oneLine(x.meaning))}</span>
        ${rowTagsHtml(x)}
        ${ankiChip}
        <span class="row-meta">${rowMeta(x)}</span>
      </div>${open ? `<div class="row-detail" data-for="${escapeAttr(x.id)}">${detailHtml(x)}</div>` : ''}`;
}

function renderList(opts = {}) {
  const t0 = performance.now(); // R16：渲染耗时采样（__spTest.lastRenderMs，万词性能验收用）
  const el = $('list');
  const rows = filtered();
  // R37：本页汇总头/错误提示行随列表重渲（rows=filtered() 已含本页过滤与全部叠加筛选）
  renderThisPageBars(rows);
  // R46：本周汇总头随列表重渲（rows 同上已含本周过滤与全部叠加筛选；weekMode 关时整行隐藏零影响）
  renderWeekBar(rows);
  // R12 分批：新口径（筛选/搜索/排序/词表刷新）把渲染行数上限重置回首批判；
  // 「显示更多」与分组折叠的重渲传 keepLimit=true，保留用户已加载的批数
  if (!opts.keepLimit) renderLimit = PAGE_SIZE;
  // 1.7：不再整体清空展开态——只剔除已不在当前列表的 id，
  // 行内编辑释义保存 refresh 后详情保持展开、直接显示新释义
  const ids = new Set(rows.map((x) => x.id));
  for (const id of [...expandedRows]) if (!ids.has(id)) expandedRows.delete(id);
  if (!rows.length) {
    vDeactivate(el); // R16：退出虚拟态（清 #list-vbody 由下方 innerHTML 覆盖完成）
    el.innerHTML = `<div class="empty">暂无词条<br/>在 Reuters 文章里双击单词并点 ★ 收藏</div>`;
    V.lastRenderMs = performance.now() - t0;
    return;
  }
  // R16 万词级虚拟滚动：词条数超过 VIRTUAL_THRESHOLD 走可视区窗口化渲染（DOM 行数恒有界）；
  // 阈值以内保持 R12 分批渲染原路径不动（verify-r12/r14 断言锁定 200/批 + 「显示更多」语义）
  if (rows.length > VIRTUAL_THRESHOLD) {
    vRender(el, rows, opts);
  } else {
    vDeactivate(el);
    el.innerHTML = renderSectionsHtml(rows);
  }
  V.lastRenderMs = performance.now() - t0;
}

// =====================================================================================
// —— R37 侧栏「本页」视图（文章生词汇总）——
// chip #btn-this-page 切换 articleMode：进入时 sendMessage({type:'GET_ACTIVE_ARTICLE'}) 取活动
// 标签页 {url,title,host}（仅扩展页可调，SW 端 v1.37 新增消息）；ok:true → articleFilter 置入、
// filtered() 按 matchArticle 过滤（与搜索/chip/域名/标签叠加）；ok:false → articleTip 记原因、
// 列表清空走既有空态样式、提示行 .rv-thispage-tip 显示「无法识别当前文章：<原因>」，chip 保持
// active 可再点退出。退出（再点/Esc）清空三态回全量列表，汇总头/提示行隐藏（默认关，零影响）。
// =====================================================================================

// R37：chip 激活态同步（.active + aria-pressed，与 #btn-sort-tag 同形制）
function syncThisPageBtn() {
  const btn = $('btn-this-page');
  if (!btn) return;
  btn.classList.toggle('active', articleMode);
  btn.setAttribute('aria-pressed', articleMode ? 'true' : 'false');
}

// R37：汇总头/提示行随 renderList 重渲（两行都在 .toolbar 内——复习态 .toolbar 整体隐藏时
// 自动跟随隐藏，退出复习自动恢复，无需在 startReview/exitReview 特判）。
// 汇总头「本篇 N 词 · 待复习 M」：N=rows.length（叠加筛选后）、M=其中 isDue 数；「复习本篇」
// 把 rows 的 id 集塞给 buildDueQueue 头部消费（reviewFilterIds 一次性过滤，先文章后限额）。
// ok:false 态只显示提示行（原文带原因），汇总头隐藏；非本页态两行都清空隐藏（零影响）。
function renderThisPageBars(rows) {
  const tip = $('rv-thispage-tip');
  const sum = $('rv-page-summary');
  if (!tip || !sum) return;
  if (!articleMode) {
    tip.textContent = '';
    tip.classList.add('hidden');
    sum.innerHTML = '';
    sum.classList.add('hidden');
    return;
  }
  if (articleTip) {
    tip.textContent = `无法识别当前文章：${articleTip}`;
    tip.classList.remove('hidden');
    sum.innerHTML = '';
    sum.classList.add('hidden');
    return;
  }
  tip.textContent = '';
  tip.classList.add('hidden');
  sum.classList.remove('hidden'); // ok:true 本页态：汇总头显示（ok:false / 非本页态均保持隐藏）
  const n = rows.length;
  const m = rows.reduce((acc, x) => acc + (isDue(x) ? 1 : 0), 0);
  sum.innerHTML = `<span class="rv-page-sum-text">本篇 <b>${n}</b> 词 · 待复习 <b>${m}</b></span>`
    + `<button class="btn-mini rv-page-review-btn" id="btn-review-this-page" type="button" title="只考本篇到期的词：先按本篇过滤、再按每日新词限额放行新词（超限新词不出现在队列）">复习本篇</button>`;
  const rbtn = document.getElementById('btn-review-this-page');
  if (rbtn) rbtn.addEventListener('click', startThisPageReview); // 随重渲重建，元素是新的不叠加
}

// R37：进入/退出本页态（chip 点击与 Esc 共用；每次进入现取 GET_ACTIVE_ARTICLE——切换标签页后
// 退出重进即跟随新文章；不发第二次消息的退出路径直接走同步分支）
async function toggleThisPage() {
  if (!articleMode) {
    if (weekMode) { // R46 互斥：进本页先退本周（对称分支在 toggleThisWeek——进本周也退本页）
      weekMode = false;
      syncThisWeekBtn();
    }
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_ARTICLE' });
    } catch (_) {
      res = null; // SW 刚重载等消息异常：按不可识别处理
    }
    articleMode = true; // ok:false 也进本页态（chip active、提示行给原因、列表空），可再点退出
    if (res && res.ok) {
      articleFilter = { url: String(res.url || ''), title: String(res.title || ''), host: String(res.host || '') };
      articleTip = '';
    } else {
      articleFilter = null;
      articleTip = String((res && res.error) || '读取活动标签页失败');
    }
  } else {
    articleMode = false;
    articleFilter = null;
    articleTip = '';
  }
  syncThisPageBtn();
  renderList(); // 汇总头/提示行随 renderThisPageBars 重渲；新口径渲染回首批判
}

// R37：复习本篇——把当前筛选下本篇词条 id 集塞给 reviewFilterIds（复用 R36 答错重学的一次性
// 过滤机制：buildDueQueue 头部 filterDue∩ids 后即焚），叠加序=先文章过滤、后每日新词限额
// （applyDailyNewLimit 只剔 reviews===0 的新词，重学/复习旧词天然全保留，R36 语义不变）。
// reviewFilterIds 同一时刻只有一个入口在用（答错重学/复习本篇互斥场景），冲突不可能。
// 本页无词条直接不动（汇总头已显示 0 词）；本篇全无到期词则 startReview 走既有 alert 提示。
function startThisPageReview() {
  if (!articleMode || !articleFilter) return;
  const ids = filtered().map((x) => x.id);
  if (!ids.length) return;
  reviewFilterIds = ids.slice(); // startReview → buildDueQueue 消费后即焚（同步链路无误消费窗口）
  startReview();
}

// =====================================================================================
// —— R46 侧栏「本周」视图（读后沉淀闭环补全）——
// chip #btn-this-week 切换 weekMode：只看本周（周一起算）收藏的生词——filtered() 按
// createdAt >= weekMondayStart() 过滤（lib/srs.js 导出，与 R39 weeklyTrend 周界同源），
// 与搜索/chip/域名/标签叠加生效。与「本页」互斥（进入一方自动退出另一方，同 R35
// 拼写/填空互斥先例）；再点或 Esc 退出。汇总头 #rv-week-summary 为独立元素（不复用
// #rv-page-summary——r37 套件锁定其「本篇」语义）：
//   「本周 N 篇 · M 词 · 待复习 K + 复习本周」
//   N = 本周窗口词条（createdAt >= weekMondayStart()，不随搜索/域名/标签叠加筛选收窄——
//       spec 对 M/K 明确写 filtered() 而 N 写「本周词条中」，按字面取周窗口全集）中不同
//       文章数（口径见 weekArticleCount 注释）；
//   M = filtered().length（叠加筛选后所见即所考，同 R37 口径）；
//   K = filtered() 中 isDue 的词条数。
// 「复习本周」复用 R36/R37 reviewFilterIds 一次性过滤（先本周范围、后每日新词限额）；
// 空集时按钮禁用。weekMode 关时汇总头整体 hidden（display:none 不占布局空间）。
// =====================================================================================

// R46：chip 激活态同步（.active + aria-pressed，与 #btn-this-page 同形制）
function syncThisWeekBtn() {
  const btn = $('btn-this-week');
  if (!btn) return;
  btn.classList.toggle('active', weekMode);
  btn.setAttribute('aria-pressed', weekMode ? 'true' : 'false');
}

// R46：本周不同文章数（N 篇）——口径：有 url 词条按 articleUrlKey(url)（origin+pathname，
// 与 matchArticle 同一归一函数）计篇；无 url 词条按 title 兜底计篇，其中 title 与某篇
// url 文章的 title 相同者并入该篇（popup 收藏的同篇文章语义，同 matchArticle 的 title
// 兜底规则）；无 url 且无 title 的孤条不计篇、但计入 M 词（M=filtered().length 独立统计）。
// 不修改入参；防御式：非数组/条目非法一律跳过不抛错。
function weekArticleCount(rows) {
  const keys = new Set(); // 有 url 词条的 articleUrlKey 集合（一篇一个 key）
  const titleToKey = new Map(); // title → urlKey（有 url 词条登记；同 title 共用首现 key）
  for (const x of Array.isArray(rows) ? rows : []) {
    const key = articleUrlKey(x && x.url);
    if (!key) continue;
    keys.add(key);
    const t = String((x && x.title) || '').trim();
    if (t && !titleToKey.has(t)) titleToKey.set(t, key);
  }
  const loneTitles = new Set(); // 无 url 词条按 title 计篇（title 未命中任何 url 文章的独立篇）
  for (const x of Array.isArray(rows) ? rows : []) {
    if (articleUrlKey(x && x.url)) continue;
    const t = String((x && x.title) || '').trim();
    if (!t) continue; // 无 url 且无 title 的孤条不计篇（仍计入 M 词）
    if (!titleToKey.has(t)) loneTitles.add(t); // title 命中某 url 文章 → 并入该篇不另计
  }
  return keys.size + loneTitles.size;
}

// R46：本周汇总头随 renderList 重渲（与 #rv-page-summary 同在 .toolbar 内——复习态 .toolbar
// 整体隐藏时自动跟随隐藏，退出复习自动恢复，无需 startReview/exitReview 特判）。
// N=weekArticleCount(本周窗口全集)（不随叠加筛选收窄，口径见上方段注释）；M/K=filtered()
// 叠加筛选后的词数与 isDue 数（所见即所考，同 R37）。weekMode 关时整行 hidden（零布局）。
function renderWeekBar(rows) {
  const el = $('rv-week-summary');
  if (!el) return;
  if (!weekMode) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  const monday = weekMondayStart();
  const weekRows = list.filter((x) => Number(x.createdAt || 0) >= monday); // N 的口径源：本周窗口全集
  const n = weekArticleCount(weekRows);
  const m = rows.length;
  const k = rows.reduce((acc, x) => acc + (isDue(x) ? 1 : 0), 0);
  el.classList.remove('hidden');
  el.innerHTML = `<span class="rv-week-sum-text">本周 <b>${n}</b> 篇 · <b>${m}</b> 词 · 待复习 <b>${k}</b></span>`
    + `<button class="btn-mini rv-week-review-btn" id="btn-review-week" type="button" title="只考本周到期的词：先按本周范围过滤、再按每日新词限额放行新词（超限新词不出现在队列）">复习本周</button>`;
  const rbtn = document.getElementById('btn-review-week');
  if (rbtn) {
    rbtn.disabled = m === 0; // 空集禁用（M=0）；全无到期词走 startReview 既有 alert 提示（同复习本篇）
    rbtn.addEventListener('click', startThisWeekReview); // 随重渲重建，元素是新的不叠加
  }
}

// R46：进入/退出本周态（chip 点击与 Esc 共用）。与 articleMode 互斥：进本周先退本页
// （对称分支在 toggleThisPage——进本页也退本周）。createdAt 过滤是纯函数（词条不会变
// 历史时间），无需快照，每次 filtered() 现算。
function toggleThisWeek() {
  if (!weekMode) {
    weekMode = true;
    if (articleMode) { // 互斥：进本周退本页（退出路径无需发消息，直接清 R37 三态）
      articleMode = false;
      articleFilter = null;
      articleTip = '';
      syncThisPageBtn();
    }
  } else {
    weekMode = false;
  }
  syncThisWeekBtn();
  renderList(); // 汇总头随 renderWeekBar 重渲；新口径渲染回首批判
}

// R46：复习本周——把当前筛选下本周词条 id 集塞给 reviewFilterIds（复用 R36 答错重学 /
// R37 复习本篇的一次性过滤机制：buildDueQueue 头部 filterDue∩ids 后即焚），叠加序=
// 先本周范围、后每日新词限额（同 R37 语义：applyDailyNewLimit 只剔 reviews===0 且未毕业
// 的新词，超限新词按限额放行、复习旧词天然全保留）。空集直接不动（按钮已禁用，此为防御）。
function startThisWeekReview() {
  if (!weekMode) return;
  const ids = filtered().map((x) => x.id);
  if (!ids.length) return;
  reviewFilterIds = ids.slice(); // startReview → buildDueQueue 消费后即焚（同步链路无误消费窗口）
  startReview();
}

// —— R19/R12 共用分组器：renderSectionsHtml（分批路径）与 vBuildSlots（虚拟路径）同一口径 ——
// mode='group'：按来源文章分组（title||url||'未记录来源'）；mode='tag'（R19）：按词条第一个标签
// （tags[0]，词条唯一出现）；无标签（空数组/旧数据无字段）归「未分组」且恒在组尾。
// 组序：filter!=='recent' 时按组内最新 updatedAt 倒序（「未分组」不参与排序恒组尾）；「最近」chip
// 保持 filtered() 时间序（组按首现序、组内不重排）。组内序：filter!=='recent' 时字母序
// （与 group 模式组内排序一致，R19 口径说明）；不修改入参。
const TAG_UNGROUPED = '未分组'; // R19 按标签分组时无标签词条的组名（恒组尾）

function maxTs(items) {
  let m = 0;
  for (const x of items) {
    const t = Number((x && (x.updatedAt || x.createdAt)) || 0);
    if (t > m) m = t;
  }
  return m;
}

function buildGroups(rows, mode) {
  const groups = new Map();
  for (const x of rows) {
    let k;
    if (mode === 'tag') {
      const tags = userTags(x);
      k = tags.length ? tags[0] : TAG_UNGROUPED;
    } else {
      k = (x && (x.title || x.url)) || '未记录来源';
    }
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(x);
  }
  if (filter !== 'recent') {
    const newestOf = (k, items) => (mode === 'tag' && k === TAG_UNGROUPED ? -Infinity : maxTs(items));
    const arr = [...groups.entries()].sort((a, b) => newestOf(b[0], b[1]) - newestOf(a[0], a[1]));
    groups.clear();
    for (const [k, v] of arr) groups.set(k, v);
    for (const v of groups.values()) v.sort((a, b) => String(a.word).localeCompare(String(b.word)));
  }
  return groups;
}

// R12：把过滤后的词条渲染成段——默认按来源文章分组；字母序/收藏时间倒序为平铺单段（无组头）；
// R19 新增 tag=按标签分组（组头「标签名（N词）」，无标签「未分组」恒组尾）。
// 单次只渲染 renderLimit 行（组头不计行数预算，行计），未出的行数由底部「显示更多（剩余 n 条）」分批加载；
// 预算耗尽后的分组（组内已无可见行）整组留给后续批次，避免渲染一串空组头；
// 已展开的行即使落在预算之外也自动追加渲染（不计预算），保证 row-detail 不因分批丢行（跨批展开保障）。
function renderSectionsHtml(rows) {
  const parts = [];
  let budget = renderLimit;
  let rendered = 0;
  const pushRows = (items) => {
    const take = Math.max(0, Math.min(budget, items.length));
    const shown = items.slice(0, take);
    for (let i = take; i < items.length; i += 1) {
      if (expandedRows.has(items[i].id)) shown.push(items[i]); // 跨批保障：已展开行照渲，不占预算
    }
    budget -= take;
    rendered += shown.length;
    if (shown.length) parts.push(shown.map(rowHtml).join(''));
    return shown.length > 0;
  };
  // 组遍历渲染（文章分组 / 标签分组共用）：收起的组只出组头（不占行数预算）；预算耗尽且该组
  // 没有可见行时整组留给后续批次；组头插在本组行之前。isTag=true 时组头计数口径「（N词）」
  // （R19「标签名（组内词数）」），文章分组保持「N词 · 日期」。
  const pushGroups = (groups, isTag) => {
    const headHtml = (k, items, arrow) => {
      const cnt = isTag ? `（${items.length}词）` : `${items.length}词 · ${fmtDay(maxTs(items))}`;
      return `<div class="grp-head" data-g="${escapeAttr(k)}"><span class="grp-arrow">${arrow}</span><span class="grp-title">${escapeHtml(k)}</span><span class="grp-n">${cnt}</span></div>`;
    };
    for (const [k, items] of groups) {
      if (collapsedGroups.has(k)) {
        // 收起的组只出组头（不占行数预算）；折叠行不算「剩余未渲染」（展开即见），预算耗尽后也保留组头
        rendered += items.length;
        parts.push(headHtml(k, items, '▸'));
        continue;
      }
      const before = parts.length;
      const visible = pushRows(items);
      if (!visible && parts.length === before) continue; // 预算耗尽且该组没有可见行：整组留给后续批次
      parts.splice(before, 0, headHtml(k, items, '▾')); // 组头插在本组行之前
    }
  };
  if (sortMode === 'tag') {
    // R19 按标签分组（词条按 tags[0] 归组、唯一出现；无标签「未分组」组尾）
    pushGroups(buildGroups(rows, 'tag'), true);
  } else if (sortMode !== 'group') {
    // R12 字母序 / 收藏时间倒序：平铺列表（排序已在 filtered() 内完成）
    pushRows(rows);
  } else {
    // 按来源文章分组；「最近」保持时间序，其余组按组内最新时间倒序（分组口径见 buildGroups）
    pushGroups(buildGroups(rows, 'group'), false);
  }
  const remaining = rows.length - rendered;
  if (remaining > 0) {
    parts.push(`<button class="btn list-more" id="list-more" type="button">显示更多（剩余 ${remaining} 条）</button>`);
  }
  return parts.join('');
}

// =====================================================================================
// —— R16 万词级虚拟滚动（可视区窗口化，backlog #8）——
// 方案：filtered() 行数超过 VIRTUAL_THRESHOLD 时启用。#list 内放单个容器 #list-vbody
// （position:relative，显式 height=虚拟总高），可视区 ± 缓冲的「槽位」（组头/词条行，
// 组头同样参与窗口）以 position:absolute + 计算出的 top 绝对定位铺进容器——
// 万词时 DOM 行数恒 ≈ 可视行数 + 2×缓冲（760px 视口约 45 行），滚动 rAF 节流重算窗口。
// 行高策略：首启时用隐藏探针实测 .row/.grp-head 高与 .list 的 flex gap（字体/缩放自适应，
// 常量兜底）；行高即视为槽位高，展开详情的行按「行高 + gap + 实测详情高」计（详情渲染在
// 同一槽位 wrapper 内、绘后实测回填 detailH，未测前用估值），实测与预估偏差超 1px 的槽位
// 记入 hOver 覆盖表并重排一次（收敛，不循环）。
// 「显示更多」语义：阈值内沿用 R12 分批按钮（verify-r12/r14 断言口径不变）；虚拟态下
// 全部行都「在册」、窗口随滚动即取即渲，按钮不再出现。
// 滚动复位语义：搜索/筛选/域名/标签/排序等新口径渲染回到顶部（现有行为）；refresh()
// 传 keepScroll 保留现场（行内编辑/标签操作/外部变更不跳位）。R21 起 keepScroll 在虚拟态
// 走「锚定补偿」：按视口顶部词条（已删取后继）的新 offset 重设滚动位置，批量删除不再整体跳位。
// =====================================================================================
const VIRTUAL_THRESHOLD = 1000; // 超过该词条数启用虚拟滚动（既有套件最大种子 600，全部走原路径）
const V_OVERSCAN_ROWS = 12;     // 可视区上下各多渲 12 行缓冲
const V_DETAIL_EST = 280;       // 展开详情未实测前的高度估值（px）
const V = {
  on: false,
  slots: [],        // 槽位：{t:'h',g,n,newest,key} 组头 | {t:'r',x,key} 词条行
  offsets: [],      // 每槽位 top（px）
  heights: [],      // 每槽位高（px）
  totalH: 0,
  rowH: 37.5,       // 探针实测兜底常量（与 CSS .row 行高一致量级）
  headH: 31,
  gap: 8,           // .list 的 flex column gap
  overscanPx: 550,
  detailH: new Map(), // 已实测的展开详情高（按词条 id）
  hOver: new Map(),   // 实测槽位高覆盖表（按槽位 key：行 id / 'g:'+组名）
  start: -1,
  end: -1,
  lastRenderMs: 0,  // 最近一次 renderList 耗时（__spTest 采样）
  lastRefreshMs: 0, // 最近一次 refresh 耗时
};

function vBodyEl() {
  return document.getElementById('list-vbody');
}

// 退出虚拟态：状态清零 + 摘掉 virtual 类（DOM 由调用方 innerHTML 覆盖）
function vDeactivate(el) {
  V.on = false;
  V.slots = [];
  V.offsets = [];
  V.heights = [];
  V.start = -1;
  V.end = -1;
  if (el) el.classList.remove('virtual');
}

// 首启（及退出复习回来）实测行高：隐藏探针复刻真实 .grp-head/.row 结构，
// 放进 #list-vbody 内量 getBoundingClientRect 高度（与真实行同宽、分数像素精确），
// 失败沿用常量兜底；槽位间距 gap 与 .vslot 的 flex gap 同源（8px）
function vCalibrate(container) {
  const probe = document.createElement('div');
  probe.className = 'vprobe';
  probe.innerHTML = `<div class="grp-head"><span class="grp-arrow">▾</span><span class="grp-title">probe-title</span><span class="grp-n">100词 · 1月1日</span></div><div class="row"><span class="row-word">probe</span><span class="row-meaning">probe-meaning</span><span class="row-meta"></span></div>`;
  try {
    container.appendChild(probe);
    const hh = probe.firstElementChild.getBoundingClientRect().height;
    const rh = probe.lastElementChild.getBoundingClientRect().height;
    if (hh > 0) V.headH = hh;
    if (rh > 0) V.rowH = rh;
  } catch (_) {
    // 度量失败保持常量兜底
  } finally {
    probe.remove(); // 无论成败都摘掉探针，避免污染 #list 查询
  }
  try {
    const gap = parseFloat(getComputedStyle($('list')).rowGap);
    V.gap = Number.isFinite(gap) ? gap : 8;
    V.overscanPx = V_OVERSCAN_ROWS * (V.rowH + V.gap);
  } catch (_) {
    // 保持常量兜底
  }
}

// 槽位模型：与 renderSectionsHtml 同口径分组（buildGroups：组序=组内最新时间倒序、组内字母序；
// 「最近」chip 保持 filtered() 时间序；R19 tag 模式按第一标签归组、「未分组」恒组尾；收起的组只出组头）。
// 组头槽位 tag=true 标记标签分组（vSlotHtml 按此切换计数文案口径）
function vBuildSlots(rows) {
  const slots = [];
  if (sortMode === 'tag') {
    for (const [k, items] of buildGroups(rows, 'tag')) {
      slots.push({ t: 'h', g: k, n: items.length, newest: maxTs(items), key: 'g:' + k, tag: true });
      if (collapsedGroups.has(k)) continue;
      for (const x of items) slots.push({ t: 'r', x, key: String(x.id) });
    }
  } else if (sortMode !== 'group') {
    for (const x of rows) slots.push({ t: 'r', x, key: String(x.id) });
  } else {
    for (const [k, items] of buildGroups(rows, 'group')) {
      slots.push({ t: 'h', g: k, n: items.length, newest: maxTs(items), key: 'g:' + k });
      if (collapsedGroups.has(k)) continue;
      for (const x of items) slots.push({ t: 'r', x, key: String(x.id) });
    }
  }
  // 详情高缓存只留仍在列表里的行（其余随渲染剔除）
  const live = new Set();
  for (const s of slots) if (s.t === 'r') live.add(s.key);
  for (const id of [...V.detailH.keys()]) if (!live.has(id)) V.detailH.delete(id);
  V.slots = slots;
}

function vSlotH(s) {
  const ov = V.hOver.get(s.key);
  if (ov !== undefined) return ov;
  if (s.t === 'h') return V.headH;
  let h = V.rowH;
  if (expandedRows.has(s.x.id)) h += V.gap + (V.detailH.get(s.x.id) || V_DETAIL_EST);
  return h;
}

function vComputeLayout() {
  const n = V.slots.length;
  const offs = new Array(n);
  const hts = new Array(n);
  let y = 0;
  for (let i = 0; i < n; i += 1) {
    offs[i] = y;
    hts[i] = vSlotH(V.slots[i]);
    y += hts[i] + V.gap;
  }
  V.offsets = offs;
  V.heights = hts;
  V.totalH = n ? y - V.gap : 0;
}

function vSlotHtml(s, top) {
  if (s.t === 'h') {
    const collapsed = collapsedGroups.has(s.g);
    // R19：tag 槽位组头计数「（N词）」，文章分组保持「N词 · 日期」（与 renderSectionsHtml 同口径）
    const cnt = s.tag ? `（${s.n}词）` : `${s.n}词 · ${fmtDay(s.newest)}`;
    return `<div class="vslot" style="top:${top}px" data-vkey="${escapeAttr(s.key)}"><div class="grp-head" data-g="${escapeAttr(s.g)}"><span class="grp-arrow">${collapsed ? '▸' : '▾'}</span><span class="grp-title">${escapeHtml(s.g)}</span><span class="grp-n">${cnt}</span></div></div>`;
  }
  return `<div class="vslot" style="top:${top}px" data-vkey="${escapeAttr(s.key)}">${rowHtml(s.x)}</div>`;
}

// 二分：最后一个 offsets[i] <= y 的槽位下标（-1 = y 在首槽位之上）
function vSlotAt(y) {
  const offs = V.offsets;
  let lo = 0;
  let hi = offs.length - 1;
  let res = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offs[mid] <= y) { res = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return res;
}

// 按当前滚动位置重算窗口并重铺 DOM（rAF 节流的 scroll 事件驱动；force=无条件重铺）
function vPaint(force) {
  if (!V.on) return;
  const el = $('list');
  const body = vBodyEl();
  if (!el || !body || el.offsetParent === null) return; // 复习模式等隐藏态：退出时补渲
  const rect = body.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 760;
  const y0 = -rect.top - V.overscanPx;
  const y1 = -rect.top + vh + V.overscanPx;
  let start = Math.max(0, vSlotAt(y0));
  let end = Math.min(V.slots.length, vSlotAt(y1) + 1);
  if (end <= start) end = Math.min(V.slots.length, start + 1);
  if (!force && start === V.start && end === V.end) return;
  V.start = start;
  V.end = end;
  let html = '';
  for (let i = start; i < end; i += 1) html += vSlotHtml(V.slots[i], V.offsets[i]);
  body.innerHTML = html;
  vScheduleMeasure();
}

// 绘后实测：窗口内槽位高与预估差 >1px 的记入 hOver（展开行差值记入 detailH）并重排一次。
// 绝对定位不影响槽位自身高度，重排后度量值不变 → 天然收敛不循环。
function vMeasure() {
  if (!V.on || !V.slots.length || V.start < 0) return; // start<0：列表隐藏期间未铺窗口，跳过
  const body = vBodyEl();
  if (!body) return;
  let changed = false;
  const nodes = body.children;
  for (let i = 0; i < nodes.length; i += 1) {
    const idx = V.start + i;
    if (idx >= V.slots.length) break;
    const node = nodes[i];
    if (!node.classList || !node.classList.contains('vslot')) continue;
    const h = node.getBoundingClientRect().height;
    if (h <= 0) continue;
    const expect = vSlotH(V.slots[idx]);
    if (Math.abs(h - expect) > 1) {
      const s = V.slots[idx];
      if (s.t === 'r' && expandedRows.has(s.x.id)) V.detailH.set(s.x.id, Math.max(0, h - V.rowH - V.gap));
      V.hOver.set(s.key, h);
      changed = true;
    }
  }
  if (changed) vRelayout();
}

function vRelayout() {
  if (!V.on) return;
  vComputeLayout();
  const body = vBodyEl();
  if (body) body.style.height = `${Math.ceil(V.totalH)}px`;
  vPaint(true);
}

let vMeasureRaf = 0;
function vScheduleMeasure() {
  if (vMeasureRaf) return;
  vMeasureRaf = requestAnimationFrame(() => {
    vMeasureRaf = 0;
    vMeasure();
  });
}

function vRender(el, rows, opts = {}) {
  // R21：锚点捕获必须在旧布局（V.slots/V.offsets）被 vBuildSlots 重建之前做——
  // keepScroll（refresh）场景记录「视口顶部对应的词条行」及其相对视口顶的偏移
  const anchor = opts.keepScroll && V.on && V.slots.length ? vCaptureAnchor() : null;
  V.on = true;
  el.classList.add('virtual');
  let body = vBodyEl();
  if (!body) {
    body = document.createElement('div');
    body.id = 'list-vbody';
    el.innerHTML = '';
    el.appendChild(body);
  }
  vCalibrate(body); // 探针放 vbody 内：与真实行同宽，行高度量才准确
  vBuildSlots(rows);
  vComputeLayout();
  body.style.height = `${Math.ceil(V.totalH)}px`;
  // 滚动复位：搜索/筛选/域名/标签/排序等新口径渲染回顶部（现有行为）；
  // refresh()（keepScroll）与分组折叠/批量开关（keepLimit）保留滚动现场；
  // R21：keepScroll 且旧态为虚拟时不再裸保像素——按锚点词条（已删取后继）的新 offset 重设滚动位置
  if (!opts.keepScroll && !opts.keepLimit) {
    window.scrollTo(0, 0);
  } else if (opts.keepScroll) {
    vApplyAnchor(anchor);
  }
  V.start = -1;
  V.end = -1;
  vPaint(true);
}

// =====================================================================================
// —— R21 虚拟滚动锚定补偿（keepScroll 场景内容不跳）——
// 背景：refresh()（keepScroll）原先裸保像素滚动位置——批量删除大量词条后，像素位置对应的
// 词条整体位移，视口内容跳变（Agent G 未尽事项 #2）。
// 方案：重建布局前从旧布局表反查「视口顶部对应的词条行」（视口顶压在组头上时越过组头取其后
// 首个词条行；列表隐藏/页首等场景不锚定），记录锚点及其后最多 3 个后继行的 id 与各自刷新前
// 相对视口顶的偏移 deltas；refresh 重建布局后按同一词条的新 offset 反推新 scrollTop——
// 已删除则依次取后继兜底（各候选锚定「自己」刷新前的视口位置，可见内容零位移），候选全灭
// （连同后继一起被删）回退像素位置。普通态（≤1000 分批）不经虚拟模块，行为不变。
// __spTest.anchorInfo 报告最近一次补偿结果，slotRowIds 给出当前槽位序的词条 id 全列。
// =====================================================================================
let vAnchorLog = null; // 最近一次 keepScroll 锚定补偿记录（__spTest.anchorInfo）

function vCaptureAnchor() {
  try {
    const el = $('list');
    const body = vBodyEl();
    if (!el || !body || el.offsetParent === null) return null; // 列表隐藏（复习中等）：不锚定
    const yTop = -body.getBoundingClientRect().top; // 视口顶在内容坐标里的 y
    if (!(yTop >= 0)) return null; // 页首（视口顶还在列表上沿之上）：无需锚定
    const i = vSlotAt(yTop);
    if (i < 0) return null;
    let j = i;
    while (j < V.slots.length && V.slots[j].t !== 'r') j += 1; // 压在组头上：越过取其后首个词条行
    if (j >= V.slots.length) return null;
    const ids = [];
    const deltas = [];
    for (let k = j; k < V.slots.length && ids.length < 3; k += 1) {
      if (V.slots[k].t === 'r') {
        ids.push(V.slots[k].x.id);
        deltas.push(V.offsets[k] - yTop); // 各候选自己的视口偏移（兜底时锚自己，不做位移换算）
      }
    }
    return ids.length ? { ids, deltas } : null;
  } catch (_) {
    return null;
  }
}

// 按锚点候选链重设滚动位置：首个仍存在的候选按其刷新前视口偏移落位；全灭则不动（回退像素位置）。
// 返回落位词条 id（无则 null）；无论成败都写 vAnchorLog（__spTest.anchorInfo 报告）。
function vApplyAnchor(anchor) {
  let applied = null;
  if (anchor && Array.isArray(anchor.ids) && anchor.ids.length) {
    try {
      const el = $('list');
      const body = vBodyEl();
      if (el && body && el.offsetParent !== null) {
        for (let k = 0; k < anchor.ids.length; k += 1) {
          const j = V.slots.findIndex((s) => s.t === 'r' && s.x.id === anchor.ids[k]);
          if (j < 0) continue; // 该候选（锚点/后继）已被删除：取下一候选
          const bodyDocTop = body.getBoundingClientRect().top + window.scrollY;
          window.scrollTo(0, Math.max(0, bodyDocTop + V.offsets[j] - anchor.deltas[k]));
          applied = anchor.ids[k];
          break;
        }
      }
    } catch (_) {
      applied = null; // 度量/滚动失败：保持像素位置
    }
  }
  vAnchorLog = anchor
    ? { ids: anchor.ids.slice(), delta: Math.round(anchor.deltas[0] * 100) / 100, applied, mode: applied === null ? 'pixel' : applied === anchor.ids[0] ? 'anchor' : 'successor' }
    : { ids: [], delta: 0, applied: null, mode: 'pixel' };
  return applied;
}

// 虚拟态行展开/收起：详情渲染在同一槽位 wrapper 内（wrapper flex column gap=8px，
// 与原 8px flex 间距一致），随后重排让后续槽位 top 让出详情高度
function vDetail(id, open, item) {
  V.hOver.delete(id);
  if (open) V.detailH.delete(id);
  const row = document.querySelector(`#list .row[data-id="${CSS.escape(id)}"]`);
  const wrap = row && row.closest('.vslot');
  if (wrap) {
    if (open) {
      const x = item || list.find((y) => y.id === id);
      if (x) wrap.insertAdjacentHTML('beforeend', `<div class="row-detail" data-for="${escapeAttr(id)}">${detailHtml(x)}</div>`);
    } else {
      const det = wrap.querySelector(`.row-detail[data-for="${CSS.escape(id)}"]`);
      if (det) det.remove();
    }
  }
  vRelayout();
}

function toggleRow(rowEl) {
  const id = rowEl.dataset.id;
  const item = list.find((x) => x.id === id);
  if (!item) return;
  const open = rowEl.classList.toggle('open');
  if (V.on) { // R16 虚拟态：详情进槽位 wrapper，由重排消化高度
    if (open) expandedRows.add(id);
    else expandedRows.delete(id);
    vDetail(id, open, item);
    return;
  }
  if (open) {
    expandedRows.add(id);
    rowEl.insertAdjacentHTML('afterend', `<div class="row-detail" data-for="${escapeAttr(id)}">${detailHtml(item)}</div>`);
  } else {
    expandedRows.delete(id);
    rowEl.nextElementSibling?.remove();
  }
}

function closeExpanded(id) {
  expandedRows.delete(id);
  if (V.on) { // R16 虚拟态
    const row = document.querySelector(`#list .row[data-id="${CSS.escape(id)}"]`);
    if (row) row.classList.remove('open');
    vDetail(id, false);
    return;
  }
  const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
  row?.classList.remove('open');
  document.querySelector(`.row-detail[data-for="${CSS.escape(id)}"]`)?.remove();
}

// —— 1.7 来源域名筛选：从词条 url 提取 hostname，去重排序取前 20（其余直接截断不单列） ——
function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

function renderDomainFilter() {
  const sel = $('src-filter');
  if (!sel) return;
  try {
    // Phase 4：按词条数降序排序取前 20（同数按域名字母序），防止高频网站如 youtube.com/wsj.com 被字母截断
    const hostCounts = new Map();
    for (const x of list) {
      const h = hostOf(x && x.url);
      if (h) hostCounts.set(h, (hostCounts.get(h) || 0) + 1);
    }
    const hosts = [...hostCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20)
      .map((en) => en[0]);
    // 会话内记忆：重建选项时保留当前选择；所选域名已不在候选里（词条被删光等）则回落到「全部来源」
    const cur = domainFilter && hosts.includes(domainFilter) ? domainFilter : '';
    domainFilter = cur;
    sel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = '全部来源';
    sel.appendChild(optAll);
    for (const h of hosts) {
      const o = document.createElement('option');
      o.value = h;
      o.textContent = h; // DOM API 赋值，域名不经 HTML 拼接，防注入
      sel.appendChild(o);
    }
    sel.value = cur;
  } catch (_) {
    // 下拉渲染失败不影响主列表
  }
}

// —— R13 自定义标签（entry.tags: string[]，旧数据无该字段按空数组容错）——
// 取某词条的干净标签数组（转字符串、去首尾空白、去空项）
function userTags(x) {
  return Array.isArray(x && x.tags) ? x.tags.map((t) => String(t || '').trim()).filter(Boolean) : [];
}

// 聚合当前生词本全部标签（去重 + 排序），供筛选下拉使用
function allTags() {
  const s = new Set();
  for (const x of list || []) for (const t of userTags(x)) s.add(t);
  return [...s].sort((a, b) => a.localeCompare(b));
}

// R13 标签筛选下拉：聚 vocab 全部标签生成选项；无任何标签时只有「全部标签」空态（不报错）。
// 会话内记忆：重建选项时保留当前选择；所选标签已不存在（标签被删光等）则回落「全部标签」
function renderTagFilter() {
  const sel = $('tag-filter');
  if (!sel) return;
  try {
    const tags = allTags();
    const counts = tagUsageMap(); // R17：各标签词条计数（选项文案展示用）
    const cur = tagFilter && tags.includes(tagFilter) ? tagFilter : '';
    tagFilter = cur;
    sel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = '全部标签';
    sel.appendChild(optAll);
    for (const t of tags) {
      const o = document.createElement('option');
      o.value = t;
      const n = counts.get(t) || 0;
      // R17：选项带词条计数「考研（12）」；value 仍为纯标签名，筛选/合并口径不变
      o.textContent = n > 0 ? `${t}（${n}）` : t; // DOM API 赋值，标签不经 HTML 拼接，防注入
      sel.appendChild(o);
    }
    sel.value = cur;
  } catch (_) {
    // 下拉渲染失败不影响主列表
  }
}

// =====================================================================================
// —— R17 标签管理增强（R13 标签功能的运营层）——
// ① 管理入口：筛选区「管理」按钮 → 标签管理面板（侧栏内浮层，独立于 R16 虚拟窗口，Esc/backdrop/× 关闭）
// ② 筛选器带计数：renderTagFilter 选项文案「标签（n）」（value 仍纯标签名）
// ③ 重命名/删除：getVocab → 遍历改 tags → saveVocab 直读直写（不新增 SW 消息）；
//    重命名为已存在标签时合并去重；删除 confirm 文案带词条数
// ④ 详情输入 datalist 自动补全：聚合已有标签（原生前缀匹配），虚拟态槽位内同样生效
// 面板行渲染全程 DOM API（textContent/属性赋值），标签名不经 HTML 拼接，无注入面
// =====================================================================================

// 各标签 → 使用词条数（Map；面板列表按此计数排序，筛选器选项取文案用）
function tagUsageMap() {
  const counts = new Map();
  for (const x of list || []) for (const t of userTags(x)) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

// 管理面板数据源：[[tag, count]] 按使用次数降序、同数按名称排序
function tagUsageList() {
  return [...tagUsageMap().entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// R17 ④详情标签输入 datalist：聚合已有标签为 <datalist id="tag-suggest"> 选项（静态单例，
// 详情输入框以 list 属性引用；原生前缀匹配，选中即用现有标签，避免同义标签碎片化）
function renderTagDatalist() {
  const dl = $('tag-suggest');
  if (!dl) return;
  try {
    dl.innerHTML = '';
    for (const t of allTags()) {
      const o = document.createElement('option');
      o.value = t; // DOM API 赋值，标签不经 HTML 拼接，防注入
      dl.appendChild(o);
    }
  } catch (_) {
    // 补全列表渲染失败不影响主流程
  }
}

// —— R17 ①标签管理面板（浮层开关与渲染）——
let tagOpsEditing = ''; // 当前行内重命名的标签名（''=无编辑行；面板重渲后编辑行保持）

function tagOpsOpen() {
  const el = $('tag-ops');
  return !!el && !el.classList.contains('hidden');
}

function openTagOps() {
  tagOpsEditing = '';
  renderTagOpsList();
  $('tag-ops-backdrop')?.classList.remove('hidden');
  $('tag-ops')?.classList.remove('hidden');
  // R116 a11y：role=dialog aria-modal=true 面板打开时焦点移入（关×按钮=面板内静态元素，
  // 不随 renderTagOpsList 行重建漂移），键盘用户 Tab 序从面板内起步——此前焦点留在触发按钮，
  // aria-modal 把面板外内容对读屏隐藏后焦点悬空。
  $('btn-tag-ops-close')?.focus();
}

function closeTagOps() {
  $('tag-ops-backdrop')?.classList.add('hidden');
  $('tag-ops')?.classList.add('hidden');
  tagOpsEditing = '';
  // R116 a11y：关闭（×/Esc/遮罩三路径共用本函数）焦点还原触发按钮——对话模式闭合惯例，
  // 键盘用户回到起点；触发按钮为静态元素恒在。
  $('btn-tag-manage')?.focus();
}

// 面板行：标签名 + 使用计数（data-count）+ 重命名/删除按钮；编辑行换成输入框（Enter 确认/Esc 取消）+ 保存/取消。
// 空标签本出空态文案不报错（R17 验收⑩）
function renderTagOpsList() {
  const wrap = $('tag-ops-list');
  if (!wrap) return;
  try {
    wrap.innerHTML = '';
    const usages = tagUsageList();
    if (!usages.length) {
      const p = document.createElement('p');
      p.className = 'tag-ops-empty';
      p.textContent = '还没有任何标签。在词条详情的标签输入框回车即可添加。';
      wrap.appendChild(p);
      return;
    }
    for (const [tag, n] of usages) {
      const row = document.createElement('div');
      row.className = 'tag-ops-row';
      row.dataset.tag = tag;
      if (tagOpsEditing === tag) {
        row.classList.add('editing');
        const inp = document.createElement('input');
        inp.className = 'tag-ops-input';
        inp.type = 'text';
        inp.maxLength = 24;
        inp.value = tag; // 属性赋值不走 HTML，防注入
        inp.dataset.orig = tag;
        inp.placeholder = '新名称，Enter 确认，Esc 取消';
        const btnSave = document.createElement('button');
        btnSave.type = 'button';
        btnSave.className = 'btn-mini tag-ops-save';
        btnSave.textContent = '保存';
        const btnCancel = document.createElement('button');
        btnCancel.type = 'button';
        btnCancel.className = 'btn-mini tag-ops-cancel';
        btnCancel.textContent = '取消';
        row.append(inp, btnSave, btnCancel);
      } else {
        const name = document.createElement('span');
        name.className = 'tag-ops-name';
        name.textContent = tag;
        name.title = tag;
        const cnt = document.createElement('span');
        cnt.className = 'tag-ops-count';
        cnt.dataset.count = String(n);
        cnt.textContent = `${n} 词条`;
        const ren = document.createElement('button');
        ren.type = 'button';
        ren.className = 'btn-mini tag-ops-rename';
        ren.textContent = '重命名';
        ren.dataset.tag = tag;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn-mini tag-ops-del';
        del.textContent = '删除';
        del.dataset.tag = tag;
        del.title = `将从 ${n} 个词条移除该标签`;
        row.append(name, cnt, ren, del);
      }
      wrap.appendChild(row);
    }
  } catch (_) {
    // 面板渲染失败不影响主列表
  }
}

// 行内重命名提交：无变化（空值/同名）直接退出编辑；有变化走 renameTag 批量更新
async function submitTagRename(from, raw) {
  const to = String(raw ?? '').trim();
  const fromT = String(from || '').trim();
  if (!fromT || !to || to === fromT) {
    tagOpsEditing = '';
    renderTagOpsList();
    return;
  }
  await renameTag(fromT, to);
  tagOpsEditing = '';
  renderTagOpsList(); // renameTag→refresh 已同步列表/筛选/概览；这里按新数据重渲面板行（失败也退出编辑态）
}

// R17 ②重命名标签 from→to：读全表 → 遍历替换 tags → 写回；重命名为已存在标签时
// 保序合并去重（词条 tags 内不重复）；只改动了含 from 的词条（updatedAt 盖新，其余字段原样展开保留）
async function renameTag(from, to) {
  const fromT = String(from || '').trim();
  const toT = String(to || '').trim();
  if (!fromT || !toT || fromT === toT) return false;
  try {
    const cur = await getVocab();
    const now = Date.now();
    let changed = false;
    const next = cur.map((x) => {
      const tags = userTags(x);
      if (!tags.includes(fromT)) return x;
      changed = true;
      const merged = []; // 替换 fromT→toT 后保序去重（toT 已存在即合并）
      for (const t of tags) {
        const nt = t === fromT ? toT : t;
        if (!merged.includes(nt)) merged.push(nt);
      }
      return { ...x, tags: merged, updatedAt: now };
    });
    if (!changed) return false;
    await saveVocab(next);
    // 原选中筛选标签被改名时，refresh → renderTagFilter 自动回落「全部标签」
    await refresh();
    return true;
  } catch (_) {
    // 保存失败静默：数据保持原状
    return false;
  }
}

// R17 ③删除标签：confirm 文案带词条数（取消不动数据）；读全表 → 遍历移除该标签（其余标签保留）→ 写回。
// 删除当前筛选正选中的标签时，refresh → renderTagFilter 回落「全部标签」且列表同帧恢复全量
async function deleteTag(tag) {
  const t = String(tag || '').trim();
  if (!t) return false;
  const n = (list || []).filter((x) => userTags(x).includes(t)).length;
  if (!confirm(`将从 ${n} 个词条移除标签「${t}」（只移除标签，不删除词条）。继续？`)) return false;
  try {
    const cur = await getVocab();
    const now = Date.now();
    let changed = false;
    const next = cur.map((x) => {
      const tags = userTags(x);
      if (!tags.includes(t)) return x;
      changed = true;
      return { ...x, tags: tags.filter((y) => y !== t), updatedAt: now };
    });
    if (!changed) return false;
    await saveVocab(next);
    await refresh();
    return true;
  } catch (_) {
    // 保存失败静默：数据保持原状
    return false;
  }
}

// —— 1.7 行内编辑释义：详情「释义」行 → textarea → 保存写回 storage ——
function detailElFor(id) {
  return document.querySelector(`.row-detail[data-for="${CSS.escape(id)}"]`);
}

function startEditMeaning(id) {
  const item = list.find((x) => x.id === id);
  const kv = detailElFor(id)?.querySelector('.kv-meaning');
  if (!item || !kv || kv.querySelector('textarea')) return; // 找不到详情或已在编辑态
  try {
    kv.classList.add('editing');
    kv.innerHTML = ''; // 先清空再用 DOM API 重建：meaning 只经 value 属性赋值，不拼 HTML，防 XSS
    const strong = document.createElement('strong');
    strong.textContent = '释义';
    const box = document.createElement('span');
    box.className = 'edit-meaning-box';
    const ta = document.createElement('textarea');
    ta.className = 'edit-meaning-input';
    ta.rows = 2;
    ta.placeholder = '编辑释义（Enter 保存，Esc 取消）';
    ta.value = String(item.meaning || ''); // 安全：属性赋值，不走 HTML
    const btnSave = document.createElement('button');
    btnSave.type = 'button';
    btnSave.className = 'btn-mini d-edit-save';
    btnSave.textContent = '保存';
    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'btn-mini d-edit-cancel';
    btnCancel.textContent = '取消';
    box.append(ta, btnSave, btnCancel);
    kv.append(strong, box);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length); // 光标到末尾，方便续写
    btnSave.addEventListener('click', () => saveMeaningEdit(id, ta.value));
    btnCancel.addEventListener('click', () => cancelEditMeaning(id));
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); saveMeaningEdit(id, ta.value); }
      else if (ev.key === 'Escape') { ev.preventDefault(); cancelEditMeaning(id); }
    });
  } catch (_) {
    // 进入编辑态失败静默：详情保持只读
  }
}

function cancelEditMeaning(id) {
  // 取消：用 detailHtml 还原该行详情（释义走 escapeHtml，无注入面）
  const item = list.find((x) => x.id === id);
  const det = detailElFor(id);
  if (det && item) det.innerHTML = detailHtml(item);
}

async function saveMeaningEdit(id, raw) {
  const meaning = String(raw ?? '').trim();
  try {
    const cur = await getVocab();
    const idx = cur.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const now = Date.now();
    cur[idx] = { ...cur[idx], meaning, updatedAt: now }; // 1.7：改 meaning 并盖 updatedAt（最近排序/备份合并按新者胜）
    await saveVocab(cur);
    // refresh 后 renderList 保留展开态（1.7 起只剔除失效 id），详情直接显示新释义
    await refresh();
  } catch (_) {
    cancelEditMeaning(id); // 保存失败静默还原，不动数据
  }
}

// —— R13 自定义标签：详情区回车添加 / chips × 删除（直接读写 storage，不新增 SW 消息）——
// 更新模式与 saveMeaningEdit / markMastered 一致：先读全表，展开旧条目只覆盖 tags/updatedAt，
// 其余字段（savedCount/stage/graduated…）原样保留；旧数据无 tags 字段时从这里创建数组。
async function addTag(id, raw) {
  const tag = String(raw ?? '').trim();
  if (!tag || !id) return;
  try {
    const cur = await getVocab();
    const idx = cur.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const tags = userTags(cur[idx]);
    if (!tags.includes(tag)) tags.push(tag);
    const now = Date.now();
    cur[idx] = { ...cur[idx], tags, updatedAt: now };
    await saveVocab(cur);
    await refresh(); // renderList 只剔除失效展开 id，详情保持展开并显示新标签
  } catch (_) {
    // 保存失败静默：详情保持原状
  }
}

async function removeTag(id, rawTag) {
  const tag = String(rawTag ?? '');
  if (!tag || !id) return;
  try {
    const cur = await getVocab();
    const idx = cur.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const tags = userTags(cur[idx]).filter((t) => t !== tag);
    const now = Date.now();
    cur[idx] = { ...cur[idx], tags, updatedAt: now };
    await saveVocab(cur);
    await refresh();
  } catch (_) {
    // 保存失败静默：详情保持原状
  }
}

// —— R14 批量操作（多选 checkbox）：进入/退出、选择同步、批量删除/标掌握/推送 Anki ——
// 选择按 entry.id 记在 Set 里：分批渲染「显示更多」、筛选/刷新重渲后按 Set 还原勾选态（跨批选择有效）；
// 写操作沿用 markMastered / saveMeaningEdit / addTag 的「getVocab 读全表 → 改 → saveVocab 写回」直读直写模式，不新增 SW 消息。
function setBatchMode(on) {
  // 与复习模式互斥：复习进行中不允许进批量模式（按钮已禁用，此处双保险）
  if (on && !$('review').classList.contains('hidden')) return;
  batchMode = on;
  if (!on) selectedIds.clear(); // 退出批量（按钮/Esc）清空全部选择
  const btn = $('btn-batch');
  if (btn) {
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.textContent = on ? '退出批量' : '批量';
  }
  $('batch-bar')?.classList.toggle('hidden', !on);
  document.body.classList.toggle('batch-mode', on); // CSS 给底部固定操作条预留空间，不遮内容
  renderList({ keepLimit: true }); // 行首 checkbox 出现/消失；不重置分批（保留已加载批数）
  updateBatchBar();
}

// 操作条计数与按钮可用态：已选 0 项时除「全选」外全部禁用（防误触空操作）
function updateBatchBar() {
  const cnt = $('batch-count');
  if (cnt) cnt.textContent = `已选 ${selectedIds.size} 项`;
  for (const id of ['batch-clear', 'batch-master', 'batch-anki', 'batch-delete']) {
    const b = $(id);
    if (b) b.disabled = selectedIds.size === 0;
  }
}

// 把 DOM 里已渲染出的 checkbox 勾选态与 selectedIds 对齐（全选/清空后不整表重渲，直接同步）
function syncBatchChecks() {
  document.querySelectorAll('#list .row-check').forEach((chk) => {
    chk.checked = selectedIds.has(chk.dataset.id);
  });
}

async function batchDelete() {
  const ids = [...selectedIds];
  if (!ids.length) return;
  const items = list.filter((x) => ids.includes(x.id));
  const preview = items.map((x) => oneLine(x.word || x.meaning || '')).filter(Boolean).slice(0, 5).join('、');
  if (!confirm(`将删除 ${ids.length} 项${preview ? `（${preview}${items.length > 5 ? ' 等' : ''}）` : ''}，删除后不可恢复。继续？`)) return;
  try {
    const cur = await getVocab();
    const idSet = new Set(ids);
    await saveVocab(cur.filter((x) => !idSet.has(x.id)));
    selectedIds.clear(); // 删掉的即已选项，清空后操作条归零
    await refresh(); // storage.onChanged 也会触发 refresh，这里主动刷一次保证口径即时
  } catch (_) {
    // 保存失败静默：列表保持原状
  }
}

// 批量标为已掌握：与单条 markMastered 同口径（stage=4、graduated=true、graduatedAt=now、dueAt 按 ease 与倍率缩放、updatedAt=now）
async function batchMarkMastered() {
  const ids = [...selectedIds];
  if (!ids.length) return;
  try {
    const cur = await getVocab();
    const idSet = new Set(ids);
    const now = Date.now();
    const scale = settings && settings.fsrsIntervalScale;
    await saveVocab(cur.map((x) => (idSet.has(x.id)
      ? { ...x, stage: 4, graduated: true, graduatedAt: now, dueAt: nextDue(4, now, easeOf(x), scale), updatedAt: now }
      : x)));
    await refresh();
  } catch (_) {
    // 保存失败静默：列表保持原状
  }
}

// =====================================================================================
// —— R26 Anki 推送确认弹窗（v1.26.0：整表 + 批量两条推送流程共用的自绘确认，替换原生 confirm()）——
// R17 标签管理面板同款浮层套路（backdrop / Esc / × 关闭，role=dialog）；sidepanel.html 不动，
// 弹窗 DOM 全程 DOM API 懒构建单例挂 document.body（词条/标签文本不经 HTML 拼接，无注入面）。
// openAnkiPushConfirm({ deck, items, vocabList }) → Promise<null | { items, onlyUnpushed }>：
//   取消 / Esc / backdrop / × → resolve(null)，调用方直接 return 不发任何消息；
//   确认推送 → resolve({ items, onlyUnpushed })，调用方 sendMessage { type:'ANKI_PUSH', items, onlyUnpushed }。
// 计数行：勾选「仅推送未推过」时「将推送 n-m 条（已跳过 m 条已推过的）」（m=待推清单里 ankiedAt 有值的
// 条数，词匹配口径与 SW normalizeWord 相同、不在生词本的词条视为未推；m=0 不显示跳过部分）；
// 不勾选时「全部重推：n 条」。
// 标签预览逐条「词条 → 将带标签」：base（news-vocab · stageN）+ 用户自定义标签清洗形态
// （trim→空白转下划线→截 40 字→去空去重，与 SW R21 同口径；预览性质，SW 端仍是最终真相）。
// =====================================================================================

// 与 SW normalizeWord 同口径的词归一（ankiedAt 过滤计数 / 标签回查都用它匹配）
function normWordForAnki(w) {
  return String(w || '').trim().toLowerCase().replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

// SW R21 清洗同口径：trim → 空白转下划线 → 截 40 字（预览专用；SW 端仍是最终真相）
function cleanAnkiTagPreview(t) {
  return String(t || '').trim().replace(/\s+/g, '_').slice(0, 40);
}

let ankiPushDom = null;   // 弹窗单例（懒构建；元素引用 { backdrop, box, deckName, countLine, onlyBox, tagList }）
let ankiPushState = null; // 打开中的会话 { items, resolve, renderCount }（null=未打开）

function ankiPushOpen() {
  return !!ankiPushDom && !ankiPushDom.box.classList.contains('hidden');
}

// 取消语义（取消按钮 / × / Esc / backdrop 共用）：resolve(null)，调用方不发任何消息
function cancelAnkiPush() {
  if (ankiPushState) {
    const r = ankiPushState.resolve;
    ankiPushState = null;
    if (r) r(null);
  }
  if (ankiPushDom) {
    ankiPushDom.box.classList.add('hidden');
    ankiPushDom.backdrop.classList.add('hidden');
  }
}

// 弹窗 DOM 懒构建（事件只挂一次；每次打开重填数据与会话）
function buildAnkiPushDom() {
  if (ankiPushDom) return ankiPushDom;
  const backdrop = document.createElement('div');
  backdrop.className = 'anki-push-backdrop hidden';
  backdrop.id = 'anki-push-backdrop';
  const box = document.createElement('section');
  box.className = 'anki-push hidden';
  box.id = 'anki-push';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', '推送到 Anki');

  const head = document.createElement('div');
  head.className = 'anki-push-head';
  const title = document.createElement('strong');
  title.textContent = '推送到 Anki';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'anki-push-close';
  closeBtn.id = 'btn-anki-push-close';
  closeBtn.title = '关闭（Esc）';
  closeBtn.textContent = '×';
  head.append(title, closeBtn);

  const deckLine = document.createElement('p');
  deckLine.className = 'anki-push-deck';
  const deckLabel = document.createElement('span');
  deckLabel.textContent = '牌组：';
  const deckName = document.createElement('strong');
  deckName.id = 'anki-push-deck';
  deckLine.append(deckLabel, deckName);

  const onlyWrap = document.createElement('label');
  onlyWrap.className = 'anki-push-onlyun';
  const onlyBox = document.createElement('input');
  onlyBox.type = 'checkbox';
  onlyBox.id = 'anki-push-only-unpushed';
  const onlyText = document.createElement('span');
  onlyText.textContent = '仅推送未推过的（跳过上次推送成功、已回填「已推」的词条）';
  onlyWrap.append(onlyBox, onlyText);

  // R38 标签筛选区（「仅推送未推过」复选框下方）：chips 多选，首枚「全部」默认选中；chips 在每次
  // openAnkiPushConfirm 时按本次待推词条涉及的自定义标签重建；0 个 chip → 整区隐藏（items 原样零改动路径）。
  // 点击事件容器级委托只挂一次，具体选中态存 ankiPushState.tagSel（每次打开重置）。
  const tagFilter = document.createElement('div');
  tagFilter.className = 'anki-push-tagfilter hidden';
  tagFilter.id = 'anki-push-tagfilter';
  const tfCap = document.createElement('span');
  tfCap.className = 'anki-push-tagfilter-cap';
  tfCap.textContent = '按标签：';
  const tfChips = document.createElement('span');
  tfChips.className = 'anki-push-tagfilter-chips';
  tagFilter.append(tfCap, tfChips);

  const countLine = document.createElement('p');
  countLine.className = 'anki-push-count';
  countLine.id = 'anki-push-count';

  const tagsCap = document.createElement('p');
  tagsCap.className = 'anki-push-cap';
  tagsCap.textContent = '标签预览（词条 → 将带标签）';
  const tagList = document.createElement('div');
  tagList.className = 'anki-push-tags';
  tagList.id = 'anki-push-tags';

  const hint = document.createElement('p');
  hint.className = 'anki-push-hint';
  hint.textContent = '标签清洗与 SW R21 同口径（预览性质，SW 端仍是最终真相）：trim→空白转下划线→截 40 字→去空去重。';

  const actions = document.createElement('div');
  actions.className = 'anki-push-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn anki-push-cancel';
  cancelBtn.id = 'btn-anki-push-cancel';
  cancelBtn.textContent = '取消';
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn primary anki-push-confirm';
  confirmBtn.id = 'btn-anki-push-confirm';
  confirmBtn.textContent = '确认推送';
  actions.append(cancelBtn, confirmBtn);

  box.append(head, deckLine, onlyWrap, tagFilter, countLine, tagsCap, tagList, hint, actions);
  document.body.append(backdrop, box);

  // 事件（只挂一次）：取消/×/backdrop → 不发消息；确认 → 携带复选框现值 + R38 标签筛选结果 resolve；
  // 复选框变化只刷新计数行（预览/牌组不变）；chips 点击只改选中态并刷新计数行/高亮
  closeBtn.addEventListener('click', cancelAnkiPush);
  cancelBtn.addEventListener('click', cancelAnkiPush);
  backdrop.addEventListener('click', cancelAnkiPush);
  confirmBtn.addEventListener('click', () => {
    if (!ankiPushState) return;
    const st = ankiPushState;
    ankiPushState = null;
    box.classList.add('hidden');
    backdrop.classList.add('hidden');
    // R38：选了具体标签 → 按标签过滤 items 再 resolve（口径：entry 自定义标签清洗形态含任一所选标签）；
    // 「全部」态（tagSel 空）或无筛选区 → items 原样（同一引用，默认路径零改动）
    const tagSel = st && Array.isArray(st.tagSel) ? st.tagSel : [];
    const outItems = (tagSel.length > 0 && typeof st.itemHitsTagSel === 'function')
      ? st.items.filter((it) => st.itemHitsTagSel(it, tagSel))
      : st.items;
    if (st.resolve) st.resolve({ items: outItems, onlyUnpushed: !!onlyBox.checked });
  });
  onlyBox.addEventListener('change', () => {
    if (ankiPushState && typeof ankiPushState.renderCount === 'function') ankiPushState.renderCount();
  });
  tfChips.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.anki-push-tfchip') : null;
    if (!btn || !ankiPushState) return;
    const st = ankiPushState;
    if (!st.tagSel) st.tagSel = [];
    if (btn.classList.contains('anki-push-tf-all')) {
      st.tagSel = []; // 「全部」= 清空具体选择，回到未筛选默认态
    } else {
      const t = btn.getAttribute('data-tag') || '';
      const i = st.tagSel.indexOf(t);
      if (i >= 0) st.tagSel.splice(i, 1);
      else st.tagSel.push(t);
    }
    if (typeof st.renderCount === 'function') st.renderCount();
  });

  ankiPushDom = { backdrop, box, deckName, countLine, onlyBox, tagList, tagFilter, tfChips, confirmBtn };
  return ankiPushDom;
}

// 打开确认弹窗（整表 / 批量共用）：items 为 toAnkiPushItems 输出的 8 键数组，vocabList 用于
// ankiedAt 过滤计数与自定义标签回查（按 normalizeWord 匹配，与 SW 同口径）。Promise<null | {items, onlyUnpushed}>
function openAnkiPushConfirm({ deck, items, vocabList }) {
  const dom = buildAnkiPushDom();
  if (ankiPushOpen()) return Promise.resolve(null); // 弹窗已开：忽略重复触发（防双开）
  const safeItems = Array.isArray(items) ? items : [];
  const total = safeItems.length;
  // ankiedAt 过滤计数：不在生词本的词条视为未推（SW R26 同口径）
  const ankied = new Set();
  for (const e of Array.isArray(vocabList) ? vocabList : []) {
    if (e && e.ankiedAt) {
      const w = normWordForAnki(e.word);
      if (w) ankied.add(w);
    }
  }
  const skippedCount = safeItems.reduce((s, it) => s + (ankied.has(normWordForAnki(it && it.word)) ? 1 : 0), 0);

  // 标签预览逐条「词条 → 标签」：base（news-vocab · stageN）+ 自定义标签清洗形态（去重、不入 base）
  const tagsByWord = new Map(); // 词 → 该词条自定义标签（首个命中；与 SW tagsByWord 同口径）
  for (const e of Array.isArray(vocabList) ? vocabList : []) {
    const w = normWordForAnki(e && e.word);
    if (w && Array.isArray(e.tags) && e.tags.length && !tagsByWord.has(w)) tagsByWord.set(w, e.tags);
  }

  // —— R38 标签筛选：聚合本次待推词条涉及的全部自定义标签（清洗形态去重，按词条数降序、
  // 同数按首次出现序稳定排序）→ chips；0 个 → 筛选区整区隐藏（items 原样零改动路径） ——
  const tagCounts = new Map(); // 清洗标签 → 涉及词条数
  for (const it of safeItems) {
    const seen = new Set();
    for (const t of tagsByWord.get(normWordForAnki(it && it.word)) || []) {
      const c = cleanAnkiTagPreview(t);
      if (c && !seen.has(c)) { seen.add(c); tagCounts.set(c, (tagCounts.get(c) || 0) + 1); }
    }
  }
  const filterTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).map((en) => en[0]);
  dom.tagFilter.classList.toggle('hidden', filterTags.length === 0);
  dom.tfChips.innerHTML = '';
  for (const t of filterTags) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'anki-push-tfchip';
    chip.setAttribute('data-tag', t);
    chip.setAttribute('aria-pressed', 'false');
    chip.textContent = t;
    dom.tfChips.appendChild(chip);
  }
  if (filterTags.length) {
    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = 'anki-push-tfchip anki-push-tf-all';
    allChip.setAttribute('aria-pressed', 'true');
    allChip.textContent = '全部';
    dom.tfChips.insertBefore(allChip, dom.tfChips.firstChild);
  }

  // 命中口径：entry 自定义标签（清洗形态）含任一所选标签 → 命中（与 tagsByWord 回查同源）
  const itemHitsTagSel = (it, sel) => {
    const tags = tagsByWord.get(normWordForAnki(it && it.word)) || [];
    for (const t of tags) {
      if (sel.indexOf(cleanAnkiTagPreview(t)) >= 0) return true;
    }
    return false;
  };

  // chips 高亮同步：tagSel 空 → 「全部」亮；否则命中的具体 chip 亮
  const syncTagChips = () => {
    const st = ankiPushState;
    const sel = st && Array.isArray(st.tagSel) ? st.tagSel : [];
    for (const b of dom.tfChips.children) {
      const on = b.classList.contains('anki-push-tf-all') ? sel.length === 0 : sel.indexOf(b.getAttribute('data-tag')) >= 0;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };

  // 计数行：默认路径（未选具体标签）与 R26 逐字节一致——勾选=「将推送 n-m 条（已跳过 m 条已推过的）」
  // （m=0 不显示跳过部分）；不勾选=「全部重推：n 条」。R38 选了具体标签 → 只计含所选标签的词条
  // （matched 代替 n），文案末尾追加「（按标签：a/b）」；筛光全部（无可推条目）→「0 条（换选标签）」
  // + 确认按钮禁用。
  const renderCount = () => {
    const st = ankiPushState;
    const tagSel = st && Array.isArray(st.tagSel) ? st.tagSel : [];
    if (tagSel.length === 0) {
      dom.confirmBtn.disabled = false;
      if (dom.onlyBox.checked) {
        dom.countLine.textContent = skippedCount > 0
          ? `将推送 ${total - skippedCount} 条（已跳过 ${skippedCount} 条已推过的）`
          : `将推送 ${total} 条`;
      } else {
        dom.countLine.textContent = `全部重推：${total} 条`;
      }
      syncTagChips();
      return;
    }
    const matchedItems = safeItems.filter((it) => itemHitsTagSel(it, tagSel));
    const matched = matchedItems.length;
    const skippedM = matchedItems.reduce((s, it) => s + (ankied.has(normWordForAnki(it && it.word)) ? 1 : 0), 0);
    const willPush = dom.onlyBox.checked ? matched - skippedM : matched;
    if (willPush <= 0) {
      dom.countLine.textContent = '0 条（换选标签）';
      dom.confirmBtn.disabled = true;
      syncTagChips();
      return;
    }
    dom.confirmBtn.disabled = false;
    const suffix = `（按标签：${matched}/${total}）`;
    if (dom.onlyBox.checked) {
      dom.countLine.textContent = skippedM > 0
        ? `将推送 ${matched - skippedM} 条（已跳过 ${skippedM} 条已推过的）${suffix}`
        : `将推送 ${matched} 条${suffix}`;
    } else {
      dom.countLine.textContent = `全部重推：${matched} 条${suffix}`;
    }
    syncTagChips();
  };

  dom.tagList.innerHTML = '';
  for (const it of safeItems) {
    const row = document.createElement('div');
    row.className = 'anki-push-tagrow';
    const word = document.createElement('span');
    word.className = 'anki-push-word';
    word.textContent = String((it && it.word) || '');
    word.title = word.textContent;
    const arrow = document.createElement('span');
    arrow.className = 'anki-push-arrow';
    arrow.textContent = '→';
    const line = document.createElement('span');
    line.className = 'anki-push-tagline';
    const tags = ['news-vocab', 'stage' + ((it && it.stage) || 0)];
    for (const t of tagsByWord.get(normWordForAnki(it && it.word)) || []) {
      const c = cleanAnkiTagPreview(t);
      if (c && tags.indexOf(c) < 0) tags.push(c);
    }
    line.textContent = tags.join(' · ');
    line.title = line.textContent;
    row.append(word, arrow, line);
    dom.tagList.appendChild(row);
  }

  dom.deckName.textContent = String(deck || '');

  // 会话态在 Promise 执行器内先行落位（tagSel 每次打开重置为「全部」），再初渲计数行/高亮——
  // 保证重开弹窗不会吃到上一次会话的标签选择（executor 同步执行，对调用方时序无感）
  return new Promise((resolve) => {
    ankiPushState = { items: safeItems, resolve, renderCount, itemHitsTagSel, tagSel: [] };
    dom.onlyBox.checked = true; // 默认勾选「仅推送未推过」
    renderCount();
    dom.backdrop.classList.remove('hidden');
    dom.box.classList.remove('hidden');
  });
}

// 批量推送 Anki：复用既有 ANKI_PUSH 链路（SW 端 case 'ANKI_PUSH' 收 msg.items 数组），
// 只是把整表 toAnkiPushItems(list) 换成勾选子集；未开启 ankiEnabled 时给与单表推送一致的错误提示且不发消息。
// R26：原生 confirm() 换成整表/批量共用的自绘确认弹窗（取消/Esc/backdrop 不发任何消息），
// onlyUnpushed 随复选框下发；结果文案 res.unpushedFiltered 有值（>0）时追加「（未推过滤 m 条）」。
let batchAnkiPushing = false;
async function batchPushAnki() {
  if (batchAnkiPushing) return;
  const ids = [...selectedIds];
  if (!ids.length) return;
  const btn = $('batch-anki');
  let s;
  try { s = await getSettings(); } catch (_) { s = {}; } // 点击时现读设置（设置页保存后无需刷新侧栏）
  if (!s || !s.ankiEnabled) {
    alert('尚未开启 Anki 推送：请点右上角 ⚙ 打开设置 →「Anki 本地推送」勾选启用（需本机已打开 Anki 并安装 AnkiConnect 插件）');
    return;
  }
  const deck = String(s.ankiDeck || '').trim() || '新闻取词生词本';
  const idSet = new Set(ids);
  const items = toAnkiPushItems(list.filter((x) => idSet.has(x.id))); // 与整表推送同一整形函数，只换成勾选子集
  if (!items.length) {
    alert('没有可推送的词条');
    return;
  }
  const confirmed = await openAnkiPushConfirm({ deck, items, vocabList: list });
  if (!confirmed) return; // 取消 / Esc / backdrop：不发任何消息
  batchAnkiPushing = true;
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '推送中…';
  try {
    // R38：发送确认弹窗 resolve 回来的 items——默认（全部）态与原 items 同引用逐字节一致；
    // 选了具体标签时是过滤后的子集
    const res = await chrome.runtime.sendMessage({ type: 'ANKI_PUSH', items: confirmed.items, onlyUnpushed: confirmed.onlyUnpushed });
    if (!res || !res.ok) {
      alert('推送失败：' + ((res && res.error) || '扩展刚重载？刷新侧栏后重试'));
      return;
    }
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    let text = `已推送 ${res.pushed} 条，跳过 ${skipped.length} 条`;
    if (res && res.pushed === 0 && res.allConnectFail) text += '\n连接失败：Anki 可能没开，或 AnkiConnect 端口不对'; // 1.62：全军覆没给原因（SW 可选键，全部网络失败才置位——与「已推过跳过」可区分；侧栏再守 pushed===0 双保险）
    const uf = Number(res.unpushedFiltered); // R26：可选键防御式读取（仅 onlyUnpushed 时返回，>0 才追加）
    if (Number.isFinite(uf) && uf > 0) text += `（未推过滤 ${uf} 条）`;
    if (skipped.length > 5) text += `\n跳过词前 5 个：${skipped.slice(0, 5).join('、')}`;
    alert(text);
  } catch (e) {
    alert('推送失败：' + ((e && e.message) || e));
  } finally {
    batchAnkiPushing = false;
    btn.disabled = false;
    btn.textContent = origText;
  }
}

// R10：到期队列（dueAt 升序、同 dueAt 按 stage 升序）——「开始复习」与概览「今日复习计划」共用，
// 保证计划卡行点击进入复习时队列与计划展示同序（复用 startReview，队列不变）
// R35：dailyNewLimit>0 时队列按「今日已学新词数」放行限额内的新词（applyDailyNewLimit 纯函数包一层，
// 复习词/again 打回词不受限）；limit=0（默认）原样返回 filterDue+sort 结果，逐字节同旧路径。
// settings 即模块级缓存（启动 getSettings 后 refresh 会带着真值重渲概览），此处直读无需再开异步。
// R36：reviewFilterIds 非空时一次性消费——队列仅含这批 id（保持 dueAt/stage 排序口径），
// 用后即焚（后续 refresh 的 renderStats/renderOverview 调用回归常规路径）。
// R37 叠加序：先文章/重学过滤、后每日新词限额——过滤后的队列仍过 applyDailyNewLimit；该纯函数
// 只剔 reviews===0 且未毕业的新词，R36 重学词均为已评分旧词（reviews>0）天然全保留
// （「答错重学不受限额」语义逐字节不变），R37「复习本篇」的超限新词则按限额放行，与全局口径一致。
// R40 复习优先（settings.overduePriority，默认 false）——主控定稿链序「排序层先于过滤层」：
// filterDue+sort → 复习优先分区 → reviewFilterIds → dailyLimit。on=false 原引用直通（base 原样
// 下传，全链路逐字节同 v1.39 零迁移）；on=true 到期复习词（reviews>0）全部先于新词（reviews===0）
// 稳定分区（先还旧账再学新词），与 R35 dailyNewLimit 同款模块级 settings 缓存直读。
function buildDueQueue({ consumeFilter = false } = {}) {
  if (consumeFilter && Array.isArray(reviewForceIds) && reviewForceIds.length) {
    const forceSet = new Set(reviewForceIds);
    reviewForceIds = null;
    return list
      .filter((x) => x && x.graduated !== true && forceSet.has(x.id))
      .sort((a, b) => Number(b.lapses || 0) - Number(a.lapses || 0) || Number(a.dueAt || 0) - Number(b.dueAt || 0));
  }
  const base = filterDue(list).sort((a, b) => {
    const da = Number(a.dueAt || 0);
    const db = Number(b.dueAt || 0);
    if (da !== db) return da - db;
    return Number(a.stage || 0) - Number(b.stage || 0);
  });
  let q = applyOverduePriority(base, !!(settings && settings.overduePriority));
  if (consumeFilter && Array.isArray(reviewFilterIds) && reviewFilterIds.length) {
    const set = new Set(reviewFilterIds);
    reviewFilterIds = null;
    q = q.filter((x) => set.has(x.id));
  }
  const limit = Number(settings && settings.dailyNewLimit) || 0;
  return limit > 0 ? applyDailyNewLimit(q, limit, countLearnedNewToday(list)) : q;
}

// =====================================================================================
// —— R35 拼写模式（settings.spellingMode，默认 false；review 内布尔 spellMode 承载会话态）——
// 单词卡正面出中文释义考拼写：音标/英文词/翻面按钮隐藏（防作弊），Enter 提交 trim+大小写不敏感
// 比对，全对/有误自动翻面并显示状态行，评分仍由用户 1-4 键/按钮决定（绝不自动评分）；
// 句子卡（pos==='句'）不参与拼写，保持既有翻面卡形态。拼写关闭时渲染路径与旧版逐字节一致。
// =====================================================================================

// R35：当前卡是否处于拼写态（拼写开 且 是单词卡；句子卡不参与）
function spellActiveFor(item) {
  return !!spellMode && !!item && !isSentCard(item);
}

// R35：字母数提示（只给长度形态防作弊）：单词「N 个字母」；多词短语「含空格 · N 个字符」（N 含空格）
function spellHintText(word) {
  const w = String(word || '').trim();
  if (!w) return '';
  return /\s/.test(w) ? `含空格 · ${w.length} 个字符` : `${w.length} 个字母`;
}

// R35：拼写按钮激活态同步（.active + aria-pressed，与 #btn-batch 同形制）
function syncSpellBtn() {
  const btn = $('btn-spell');
  if (!btn) return;
  btn.classList.toggle('active', spellMode);
  btn.setAttribute('aria-pressed', spellMode ? 'true' : 'false');
}

// —— R36 填空模式（settings.clozeMode，默认 false；review 内布尔 clozeMode 承载会话态）——
// 单词卡正面出挖空例句（makeCloze：原词→____）+ 中文释义提示行，复用拼写输入框机制
// （自动聚焦/前缀即时反馈/Enter 提交自动翻面）；与拼写互斥（渲染优先级 spell > cloze）；
// 无例句的词条/句子卡/找不到完整原词 → 回退 R35 既有形态。填空关闭时渲染路径与旧版逐字节一致。

// R36：当前卡的填空题面与命中的词形（clozeMode 开 且 单词卡 且 原词或屈折变体在例句中 makeCloze 成功）
function clozeMatchFor(item) {
  if (!clozeMode || !item || isSentCard(item)) return null;
  const exact = makeCloze(item.sentence, item.word);
  if (exact !== null) return { text: exact, targetForm: String(item.word || '').trim() };
  const forms = allInflectionFormsFor(item.word)
    .filter((f) => f !== String(item.word || '').trim().toLowerCase())
    .sort((a, b) => b.length - a.length);
  for (const form of forms) {
    const t = makeCloze(item.sentence, form);
    if (t !== null) return { text: t, targetForm: form };
  }
  return null;
}

function clozeTextFor(item) {
  const m = clozeMatchFor(item);
  return m ? m.text : null;
}

// Phase 4：听写模式（Listening-First）
function dictationActiveFor(item) {
  return !!dictationMode && !!item && !isSentCard(item);
}

// R36：当前卡正面是否带拼写输入框（拼写态 / 填空态 / 听写态）——自动聚焦与翻面收起输入框共用判断；
// 优先级：spell > cloze > dictation
function inputActiveFor(item) {
  return spellActiveFor(item) || clozeTextFor(item) !== null || dictationActiveFor(item);
}

// R36：填空按钮激活态同步（与 syncSpellBtn 同形制）
function syncClozeBtn() {
  const btn = $('btn-cloze');
  if (!btn) return;
  btn.classList.toggle('active', clozeMode);
  btn.setAttribute('aria-pressed', clozeMode ? 'true' : 'false');
}

function syncDictationBtn() {
  const btn = $('btn-dictation');
  if (!btn) return;
  btn.classList.toggle('active', dictationMode);
  btn.setAttribute('aria-pressed', dictationMode ? 'true' : 'false');
}

function syncRequeueBtn() {
  const btn = $('btn-requeue');
  if (!btn) return;
  btn.classList.toggle('active', requeueMode);
  btn.setAttribute('aria-pressed', requeueMode ? 'true' : 'false');
}

// =====================================================================================
// —— R42 词形变化等价判定（拼写 Enter 提交与填空提交共用，见下方 spell-input keydown）——
// 痛点：收藏的词是原形（go），句子里遇到/心里记的是屈折形（went/studies），拼对了屈折形却被
// 判 ✗。数据源 extension/src/data/inflection.json（实际结构 {v,n,e:[{w:'go',f:['went',…]},…]}，
// 常用层 7747 词家族，只读消费）：启动时惰性 fetch 一次并缓存 Map（w→变形家族数组）；
// 加载失败/该词不在表 → 等价集=仅原词（精确判定回落，与 v1.41 逐字节一致，零行为变化）。
// =====================================================================================

let inflectionMap = null; // R42：词(lowercase) → 变形家族数组；null=尚未加载或加载失败（回落精确判定）
let reverseInflectionMap = null; // Phase 4：变形词(lowercase) → 原词 Set（支持反查与同词族关联）
let inflectionMapPromise = null; // R42：一次加载缓存（失败同样缓存，本会话不重试不打扰）

// R42：inflection.json 惰性加载（启动预载 fire-and-forget + Enter 提交前 await 双保险）。
// 任何失败（网络/解析/异常环境）都静默回落 null：等价集=仅原词，精确判定基线零变化。
function ensureInflectionLoaded() {
  if (inflectionMapPromise) return inflectionMapPromise;
  try {
    inflectionMapPromise = fetch(chrome.runtime.getURL('src/data/inflection.json'))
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
        inflectionMap = m;
        reverseInflectionMap = rev;
        return m;
      })
      .catch(() => {
        inflectionMap = null; // 加载失败：本会话永久回落精确判定（静默，不重试）
        reverseInflectionMap = null;
        return null;
      });
  } catch (_) {
    inflectionMapPromise = Promise.resolve(null); // getURL/fetch 同步抛异常（异常环境）同回落
  }
  return inflectionMapPromise;
}

// Phase 4：聚合目标词的正/反向词形家族
function allInflectionFormsFor(word) {
  if (!inflectionMap) return [];
  const key = String(word || '').trim().toLowerCase();
  if (!key) return [];
  const out = [];
  const seen = new Set([key]);
  const add = (w) => {
    if (typeof w !== 'string') return;
    const k = w.trim().toLowerCase();
    if (k && !seen.has(k)) { seen.add(k); out.push(k); }
  };
  const direct = inflectionMap.get(key);
  if (Array.isArray(direct)) for (const f of direct) add(f);
  const heads = reverseInflectionMap && reverseInflectionMap.get(key);
  if (heads) {
    for (const h of heads) {
      add(h);
      const fam = inflectionMap.get(h);
      if (Array.isArray(fam)) for (const f of fam) add(f);
    }
  }
  return out;
}

// R42：当前目标词的拼写等价集（去重归一，含原词）。无表/加载失败/该词无 family → null（=仅原词）
function spellVariantsFor(word) {
  if (!inflectionMap) return null;
  const key = String(word || '').trim().toLowerCase();
  if (!key) return null;
  const fam = allInflectionFormsFor(key);
  if (!fam.length) return null;
  return buildSpellVariants(word, fam);
}

// —— R42 拼写渐进提示（拼写态/填空态共用 #btn-spell-hint，位于 #rv-spell 内随块显隐）：点击递进
// 揭示目标词前缀——第 1 次首字母、之后每次再揭示一个字母（按字符序，多词短语含空格照算），
// 最多到词长-1（永远不给全词）；揭示直接填入 #spell-input 并聚焦（光标保持末尾，实现简单可断言）；
// 每张卡重置计数（showReviewCard → resetSpellUi）；提示不影响评分语义（用户仍自评 1-4）。
let spellHintRevealed = 0; // 当前卡已揭示字母数（resetSpellUi 随卡清零）

// R42：提示按钮随卡重置（计数清零、文案回「提示」、解除上限禁用）
function resetSpellHintBtn() {
  spellHintRevealed = 0;
  const btn = $('btn-spell-hint');
  if (!btn) return;
  btn.textContent = '提示';
  btn.disabled = false;
}

// R42：提示点击——揭示下一个字母（上限后按钮置灰，再点无操作）。
// stopPropagation：#review-card 的 click 委托是翻面，提示点击绝不能冒泡翻面泄题。
function onSpellHintClick(ev) {
  ev.stopPropagation();
  const item = reviewQueue[reviewIndex];
  const inp = $('spell-input');
  const btn = $('btn-spell-hint');
  if (!item || flipped || pendingNext || !inp || !btn) return;
  const w = String(currentClozeTarget || item.word || '').trim();
  if (!w) return;
  const maxReveal = Math.max(0, w.length - 1); // 永不给全词
  if (spellHintRevealed >= maxReveal) return;
  spellHintRevealed += 1;
  inp.value = w.slice(0, spellHintRevealed); // 直接填入揭示前缀（覆盖未完成的输入）
  inp.focus();
  try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (_) {} // 光标保持末尾
  btn.textContent = `提示(${spellHintRevealed})`;
  if (spellHintRevealed >= maxReveal) btn.disabled = true;
  updateSpellInputFeedback(); // 程序赋值不触发 input 事件，前缀即时反馈手动同步
}

// R35：拼写输入框/状态行随卡重置（下一张/评分后 showReviewCard 统一走这里；
// 非拼写卡也清空输入与状态行，防上一张的残留泄漏到句子卡/普通卡正面）
function resetSpellUi(item, spell, hintWord) {
  const wrap = $('rv-spell');
  const st = $('spell-status');
  const inp = $('spell-input');
  const hint = $('spell-hint');
  resetSpellHintBtn(); // R42：渐进提示按钮随卡重置（计数清零/文案回「提示」/解除上限禁用）
  if (wrap) wrap.classList.toggle('hidden', !spell);
  if (st) {
    st.textContent = '';
    st.classList.remove('spell-ok', 'spell-bad');
    st.classList.add('hidden');
  }
  if (inp) {
    inp.value = '';
    inp.classList.remove('spell-ok', 'spell-bad');
  }
  if (hint) hint.textContent = spell ? spellHintText(hintWord || (item && item.word)) : '';
}

// R35：卡片显示后把焦点交给拼写输入框（延迟一拍等 #review 可见；翻面/换卡后的旧回调不抢焦点）
function focusSpellInput(item) {
  setTimeout(() => {
    const inp = $('spell-input');
    if (!inp || flipped) return;
    if ($('review').classList.contains('hidden')) return;
    if (reviewQueue[reviewIndex] !== item) return;
    inp.focus();
  }, 0);
}

// R35：复习界面配额行（limit>0 才显示）：「今日新词 已学/上限」，limit=0 整元素隐藏（零影响）；
// 今日已学新词达到上限时追加提示「今日新词已满，明天再来」（主控追加要求②）
function updateNewQuota() {
  const el = $('new-quota');
  if (!el) return;
  const limit = Number(settings && settings.dailyNewLimit) || 0;
  if (!(limit > 0)) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  const learned = countLearnedNewToday(list);
  const full = learned >= limit;
  el.textContent = `今日新词 ${learned}/${limit}${full ? ' · 今日新词已满，明天再来' : ''}`;
  el.classList.remove('hidden');
}

function startReview() {
  // R14 批量模式与复习互斥：进复习前自动退出批量（清空选择、收起操作条），并禁用「批量」按钮
  if (batchMode) setBatchMode(false);
  const btnBatch = $('btn-batch');
  if (btnBatch) btnBatch.disabled = true;
  // R35：拼写态从 settings 读初值（设置页/上次会话写回的 spellingMode）
  spellMode = !!(settings && settings.spellingMode);
  // R36：填空态从 settings 读初值；settings 双 true（异常/导入态）不改写，渲染按 spell > cloze 优先
  clozeMode = !!(settings && settings.clozeMode);
  dictationMode = !!(settings && settings.dictationMode);
  requeueMode = !!(settings && settings.requeueAgain);
  syncSpellBtn();
  syncClozeBtn();
  syncDictationBtn();
  syncRequeueBtn();
  // 1.6 R4 队列顺序：dueAt 升序、同 dueAt 按 stage 升序（Array.sort 稳定排序，保持原有相对次序）
  reviewQueue = buildDueQueue({ consumeFilter: true });
  // R40：overduePriority 开启（buildDueQueue 复习优先分区生效）时在复习 tag 行 title 追加「· 复习优先」
  // 提示字样（最小侵入：不加按钮/不加 UI 结构；默认关置空串=无 title 提示，与旧版观感一致零影响；
  // 判定与 buildDueQueue 同款 !! 包裹，title 提示与重排生效恒同步）
  const tagRow = $('review-tag');
  if (tagRow) tagRow.title = !!(settings && settings.overduePriority) ? '复习队列 · 复习优先' : '';
  if (!reviewQueue.length) {
    alert('当前没有到期待复习的词');
    // R174 S3 收编（R146 评估存档修法 A 落地，R14 旧账）：唯一恢复点 exitReview 对本路径
    // 不可达（复习界面从未打开，禁用态残留到重载或出现到期词）——空队列早退时恢复批量
    // 按钮可用态；startReview 同步函数禁用→检查间零 await 无重入窗，非空路径禁用语义
    // 逐字节不变（r14 锁面扰动最小——不动 :2391 既有禁用行）。
    if (btnBatch) btnBatch.disabled = false;
    return;
  }
  reviewIndex = 0;
  flipped = false;
  sessionCounts = { again: 0, hard: 0, good: 0, easy: 0 }; // 1.6 R4 会话统计清零
  sessionAgainIds = []; // R36 答错词集合随新会话清空（重学会话的答错记录从零开始）
  reviewStartedAt = Date.now(); // 1.10 R10 会话用时计时起点（到队列走完）
  $('review-session')?.classList.add('hidden');
  $('rv-again')?.classList.add('hidden'); // R36 答错词小结整块收起（仅结束页渲染）
  $('rv-today-line')?.classList.add('hidden'); // R55「今日战绩」行随新会话复位收起（仅结束页渲染）
  const prog = $('review-progress');
  if (prog) prog.style.width = '0%';
  $('list').classList.add('hidden');
  $('detail')?.classList.add('hidden');
  document.querySelector('.toolbar').classList.add('hidden');
  document.querySelector('.about')?.classList.add('hidden');
  $('review').classList.remove('hidden');
  showReviewCard();
}

function showReviewCard() {
  // 1.6 R4 进度条：reviewIndex/total（结束页推到 100%）
  const prog = $('review-progress');
  if (prog) prog.style.width = `${Math.round((reviewIndex / Math.max(1, reviewQueue.length)) * 100)}%`;
  updateNewQuota(); // R35：配额行随卡刷新（评分落账后今日已学数会变）；limit=0 时保持隐藏零影响
  const item = reviewQueue[reviewIndex];
  if (!item) {
    currentClozeTarget = '';
    $('review-card').classList.remove('sent'); // R8 结束页恢复单词卡样式
    $('review-card').classList.remove('spell'); // R35 结束页还原拼写态样式
    $('review-card').classList.remove('cloze'); // R36 结束页还原填空态样式
    $('review-card').classList.remove('dictation');
    $('rv-audio-bar')?.classList.add('hidden');
    $('rv-dictation-word')?.classList.add('hidden');
    $('rv-ctx-bar')?.classList.add('hidden');
    $('review-word').textContent = '本轮复习完成 🎉'.replace('🎉', '');
    $('review-phonetic').textContent = '';
    $('review-back').classList.add('hidden');
    $('review-tag').textContent = '全部搞定';
    $('btn-flip').classList.add('hidden');
    $('grade').classList.add('hidden');
    $('btn-skip')?.classList.add('hidden'); // 1.7 结束页没有可跳的卡
    resetSpellUi(item, false); // R35 结束页收起拼写输入框与状态行
    const srsEl = $('review-srs');
    if (srsEl) srsEl.textContent = ''; // R19 结束页清空 FSRS 信息行（答案区已隐藏，防残留）
    if (prog) prog.style.width = '100%';
    renderSessionStats(); // 1.6 R4：本轮 again/hard/good/easy 各几次
    renderAgainSummary(); // R36：答错词清单 + 一键重学（无答错词整块隐藏；既有统计行零改动）
    renderTodayLine(); // R55：「今日战绩」行（今日数 + 连续学习天数；独立元素，既有两块渲染字节零接触）
    return;
  }
  const sent = isSentCard(item); // R8 句子卡：正面中文译文（考回译），翻面英文原句
  const spell = spellActiveFor(item); // R35 拼写态：拼写开且单词卡；句子卡不参与（保持翻面卡形态）
  // R36 填空态：填空开且单词卡且例句含原词或屈折变体；优先级 spell > cloze > dictation
  const clozeMatch = spell ? null : clozeMatchFor(item);
  const clozeText = clozeMatch ? clozeMatch.text : null;
  const cloze = clozeText !== null;
  const dictation = (!spell && !cloze) ? dictationActiveFor(item) : false;
  currentClozeTarget = clozeMatch ? clozeMatch.targetForm : '';
  const activeInput = spell || cloze || dictation;
  flipped = false;
  pendingNext = false;
  $('btn-skip')?.classList.remove('hidden'); // 1.7 跳过按钮：队列里还有卡就可用（翻面前后一致）
  $('review-card').classList.remove('again-flash');
  $('review-card').classList.toggle('sent', sent);
  $('review-card').classList.toggle('spell', spell); // R35：拼写态卡面样式（中文释义大号、音标隐藏）
  $('review-card').classList.toggle('cloze', cloze); // R36：填空态卡面样式（挖空句、音标隐藏）
  $('review-card').classList.toggle('dictation', dictation);
  $('review-tag').textContent = `${reviewIndex + 1} / ${reviewQueue.length} · ${item._requeued ? '巩固重现 · ' : ''}${sent ? '句子卡 · ' : ''}${stageLabel(item.stage)}`;
  if (spell) $('review-word').textContent = item.meaning || '（未收录中文释义）';
  else if (cloze) $('review-word').textContent = clozeText; // R36：正面=挖空例句（英文原词隐藏在 ____ 里）
  else if (dictation) $('review-word').textContent = '🎧 听音拼写';
  else $('review-word').textContent = sent ? (item.meaning || '（未收录中文译文）') : item.word;
  $('review-phonetic').textContent = activeInput ? '' : (sent ? '' : (item.phonetic || '')); // R35/R36：拼写/填空/听写态音标隐藏（防作弊）
  const audioBar = $('rv-audio-bar');
  if (audioBar) audioBar.classList.remove('hidden');
  const exAudioBtn = $('btn-rv-speak-ex');
  if (exAudioBtn) exAudioBtn.classList.toggle('hidden', sent || !item.sentence || activeInput);
  const dictWordEl = $('rv-dictation-word');
  if (dictWordEl) {
    if (dictation) {
      dictWordEl.innerHTML = `${escapeHtml(item.word || '')}${item.phonetic ? `<span class="rv-dictation-pr">${escapeHtml(item.phonetic)}</span>` : ''}`;
      dictWordEl.classList.remove('hidden');
    } else {
      dictWordEl.innerHTML = '';
      dictWordEl.classList.add('hidden');
    }
  }
  const clozeHint = $('rv-cloze-hint'); // R36 填空提示行：中文释义（meaning）；非填空态整行隐藏
  if (clozeHint) {
    clozeHint.textContent = cloze ? (item.meaning || '（未收录中文释义）') : '';
    clozeHint.classList.toggle('hidden', !cloze);
  }
  resetSpellUi(item, activeInput, currentClozeTarget || item.word); // R35/R36/Phase4：输入框/字母数提示/状态行随卡重置
  if (activeInput) focusSpellInput(item); // R35/R36：卡片显示后自动聚焦拼写输入框
  updateGradePreviews(item); // 1.6 R4：评分按钮小字预览下次间隔
  const spokenText = sent ? (item.sentence || item.word) : item.word;
  if (dictation) speakText(spokenText);
  else autoPronounce(spokenText); // R8 句子卡读英文原句，单词卡照旧读 word（R35：拼写态正面仍读原词=听写模式，翻面不朗读不双读）
  $('review-back').classList.add('hidden');
  $('grade').classList.add('hidden');
  $('btn-flip').classList.toggle('hidden', activeInput); // R35/R36：拼写/填空/听写态正面不给翻面按钮（防作弊，Enter 提交翻面）
  if (!activeInput) $('btn-flip').textContent = '显示答案（空格）';
  $('review-meaning').textContent = sent ? oneLine(item.sentence || item.word) : (item.meaning || '');
  $('review-def').textContent = item.defEn || '';
  $('review-sentence').textContent = sent ? '' : (item.sentence || ''); // 句子卡的「答案」已在 meaning 行，不重复展示
  const ctxBar = $('rv-ctx-bar');
  if (ctxBar) {
    const safeUrl = safeHttpUrl(item.url);
    const vTime = safeUrl ? formatVideoTime(safeUrl) : '';
    const host = safeUrl ? hostOf(safeUrl) : '';
    if (safeUrl) {
      const label = vTime
        ? `🎬 ${host || '视频'} · ${vTime}`
        : `📰 ${host || '原文'}${item.title ? ' · ' + trunc(item.title, 26) : ''}`;
      ctxBar.innerHTML = `<a class="rv-ctx-chip" href="${escapeAttr(safeUrl)}" target="_blank" rel="noreferrer" title="${escapeAttr(item.title || safeUrl)}">${escapeHtml(label)}</a>`;
      ctxBar.classList.remove('hidden');
    } else if (item.title) {
      ctxBar.innerHTML = `<span class="rv-ctx-chip" title="${escapeAttr(item.title)}">📰 ${escapeHtml(trunc(item.title, 34))}</span>`;
      ctxBar.classList.remove('hidden');
    } else {
      ctxBar.innerHTML = '';
      ctxBar.classList.add('hidden');
    }
  }
  const srsEl = $('review-srs');
  if (srsEl) srsEl.textContent = srsLineText(item); // R19 FSRS 信息小字（答案区随翻面显示，句子卡同样显示）
  // 附加数据（例句/搭配/词源）异步取，翻牌时已在卡上；句子卡 word 是整句、词典无意义，跳过
  const extrasEl = $('review-extras');
  extrasEl.classList.add('hidden');
  extrasEl.innerHTML = '';
  if (!sent) {
    const cardIdx = reviewIndex;
    chrome.runtime.sendMessage({ type: 'GET_WORD_EXTRAS', word: item.word }).then((res) => {
      // R208 S2 竞态守卫补卡身份比对（R117 §S2 存档案1，R136 指纹套件实锤后转交本线实施）：
      // skip 挪队尾 reviewIndex 不变——既有 index 守卫漏放同位晚到回包（A 附加数据渲染进 B 卡）。
      // 卡对象引用 !== 当前位卡对象时丢弃；内容按 word 键取，重复 show 同卡=新请求新回包，语义自洽。
      // 同族先例：focusSpellInput「换卡后的旧回调不抢焦点」/拼写提交「提交等待期间已换卡本次提交作废」。
      if (cardIdx !== reviewIndex || reviewQueue[reviewIndex] !== item || !res || !res.ok) return;
      const parts = [];
      if (res.example) {
        const src = res.example.ym ? ` <span class="x-src">你在 ${escapeHtml(res.example.ym)}《${escapeHtml(res.example.t)}》读过</span>` : '';
        parts.push(`<p class="x-line x-ex"><strong>例句</strong> ${escapeHtml(res.example.s)}${res.example.s2 ? '<br/>' + escapeHtml(res.example.s2) : ''}${src}</p>`);
      }
      if (res.colloc) parts.push(`<p class="x-line"><strong>搭配</strong> ${res.colloc.map((p) => `${escapeHtml(p[0])} ${escapeHtml(p[1])}`).join(' · ')}</p>`);
      if (res.etym) parts.push(`<p class="x-line x-etym"><strong>词源</strong> ${escapeHtml(res.etym)}</p>`);
      if (Array.isArray(res.syn) && res.syn.length) parts.push(`<p class="x-line"><strong>同义</strong> ${res.syn.map(escapeHtml).join(' · ')}</p>`);
      if (Array.isArray(res.ant) && res.ant.length) parts.push(`<p class="x-line"><strong>反义</strong> ${res.ant.map(escapeHtml).join(' · ')}</p>`);
      // R38 混淆词对比（conf 由 SW 从同反义列表逐词离线取释义组装）：数组非空才渲染「易混」行
      // （独立 class .x-confuse，风格对齐既有 syn/ant 行）；每条「词（形近|义近）· 释义」小 chip，
      // ≤4 条全显（超出截断防挤爆卡面）；v1 只读展示不做点击行为。conf 空数组/缺失键（旧 SW/旧桩）
      // → 整行不渲染零噪音；GET_WORD_EXTRAS 返回体其余键消费逻辑一律不动。
      if (Array.isArray(res.conf) && res.conf.length) {
        const confChips = res.conf.slice(0, 4).map((c) => {
          const rel = c && c.rel ? `（${escapeHtml(c.rel)}）` : '';
          return `<span class="x-confuse-chip"><span class="x-confuse-word">${escapeHtml(c && c.word)}</span><span class="x-confuse-rel">${rel}</span><span class="x-confuse-mean">· ${escapeHtml(c && c.meaning)}</span></span>`;
        }).join('');
        parts.push(`<p class="x-line x-confuse"><strong>易混</strong><span class="x-confuse-chips">${confChips}</span></p>`);
      }
      if (parts.length) {
        extrasEl.innerHTML = parts.join('');
        extrasEl.classList.remove('hidden');
      }
    }).catch(() => {});
  }
}

function flipReview() {
  if (reviewIndex >= reviewQueue.length) return;
  if (pendingNext) {
    pendingNext = false;
    $('review-card').classList.remove('again-flash');
    reviewIndex += 1;
    showReviewCard();
    return;
  }
  flipped = !flipped;
  $('review-back').classList.toggle('hidden', !flipped);
  $('grade').classList.toggle('hidden', !flipped);
  $('btn-flip').classList.toggle('hidden', flipped);
  // R35 拼写态/R36 填空态/Phase 4 听写态：翻面后收起拼写输入框（答案区接管，状态行保留显示提交结果）；翻回正面恢复输入（焦点回归）
  const item = reviewQueue[reviewIndex];
  if (item && inputActiveFor(item)) {
    $('rv-spell')?.classList.toggle('hidden', flipped);
    if (!flipped) focusSpellInput(item);
  }
  const exAudioBtn = $('btn-rv-speak-ex');
  if (exAudioBtn && item) {
    const sent = isSentCard(item);
    const activeInput = inputActiveFor(item);
    exAudioBtn.classList.toggle('hidden', sent || !item.sentence || (!flipped && activeInput));
  }
}

// R56 评分防重入守卫（R56 旅程摩擦侦察复跑产出，R49-F8 同型）：评分落账是 async——REVIEW_GRADE
// 消息往返 + refresh() 全量刷新的窗口内（SW 冷启动/万词 refresh 可达数百 ms）双击评分按钮或连按
// 数字键会再次通过全部守卫，同一张卡被评两次（reviews+2/ease 双调/stage 连跳/本轮统计翻倍；第二击
// 若落在 showReviewCard 之后还会误评下一张卡）。grading 标志与 relearnBusy/ankiPushing/
// spellSubmitting 同型先例：窗口内第二发直接丢弃，单发行为逐字节不变（verify-sidepanel/r35/r36/
// r40-overdue/r50-guard 全部单发驱动，零锁定面影响）。
let grading = false;
async function gradeReview(grade) {
  if (grading) return;
  grading = true;
  try {
    await gradeReviewApply(grade);
  } finally {
    grading = false;
  }
}

async function gradeReviewApply(grade) {
  const item = reviewQueue[reviewIndex];
  if (!item) return;
  const counted = sessionCounts[grade] !== undefined;
  const againNew = grade === 'again' && !sessionAgainIds.includes(item.id);
  if (counted) sessionCounts[grade] += 1; // 1.6 R4 会话统计
  // R36 答错词入集：评「忘了」按 id 去重追加（首次答错序；同一词重复再错不重复入列）
  if (againNew) sessionAgainIds.push(item.id);
  let gradeRes = null;
  try {
    gradeRes = await chrome.runtime.sendMessage({ type: 'REVIEW_GRADE', id: item.id, grade });
  } catch (err) {
    // 1.61 评分失败反馈：扩展重载（chrome://extensions 手动重载解压安装常态）后未关侧栏的
    // extension context 失效——此前 unhandled rejection 静默无反馈且会话统计已虚增、卡片不动。
    // 回滚本发增量 + alert 明示（与 Anki 推送失败同因同果同先例）+ return 卡片不推进；
    // 成功路径逐字节不变（r56 A1-A3 锁定面），grading 标志仍由外层 finally 复位。
    if (counted) sessionCounts[grade] -= 1;
    if (againNew) sessionAgainIds.pop();
    alert('评分失败：扩展刚重载？刷新侧栏后重试');
    return;
  }
  // R120 评分业务失败收编（R117 复跑#7 候选池头名 S1 落地）：SW 消息总线包装层把 handler 内
  // throw 收编为 sendResponse({ok:false})（resolve 而非 reject，上方 catch 收不到——R81 走查
  // 记录的收编形态）；REVIEW_GRADE 契约成功恒 {ok:true}（SW :2334-2342，not found/存储写失败
  // 均 {ok:false}）。此前回包被整个忽略=业务失败静默当成功：统计虚增+卡片照常推进+零提示，
  // 「评分失败」alert 实际只覆盖 transport reject 一种形态。此处与 1.61 失败语义同构收编：
  // 回滚增量+alert+return 不推进。文案取「评分失败：请刷新侧栏后重试」——业务失败源（词条
  // 已在别处删除/存储暂不可用）不含「扩展刚重载」前提，去掉误导猜测保留可执行建议（家族
  // 前缀「评分失败：」不变；场景差异化与 popup R91 先例同型）。
  if (!gradeRes || gradeRes.ok !== true) {
    if (counted) sessionCounts[grade] -= 1;
    if (againNew) sessionAgainIds.pop();
    alert('评分失败：请刷新侧栏后重试');
    return;
  }
  // R98 gradeReviewApply 裁决（R83 修复案落实，原挂账「refresh 与评分同 try 误报+双评风险」）：
  // refresh() 移出评分 try——sendMessage 成功（评分已落库）后 refresh 失败（getVocab storage 读
  // 失败/renderList 等 DOM 渲染抛错）不再误报「评分失败」（文案与实际相反）+不回滚会话统计
  // +不诱发同词双评（R83 第 4 节触发场景）。独立 try 静默收编：评分已落库=事实成立，卡片推进
  // 是本地态（reviewIndex/showReviewCard 不依赖 refresh 结果），会话照常走；列表/统计短暂滞后
  // 由下一次 refresh（后续评分/词条变更/onChanged 链）自愈。r83 修复案「移出 try」两形态中取
  // 独立 try 形态——裸移出会把渲染失败换成 unhandled rejection（另一种错误模式，R83 已点名）。
  // sendMessage 失败路径（上方 catch）与成功全路径逐字节不变（r61 A1-A5/r56 A1-A3 锁定面）。
  try {
    await refresh();
  } catch (_) {}
  if (grade === 'again') {
    if (requeueMode && !item._requeued) {
      const insertAt = Math.min(reviewQueue.length, reviewIndex + 4);
      reviewQueue.splice(insertAt, 0, { ...item, _requeued: true });
    }
    // U1 场景记忆：答错就翻页等于没复习——停在当前卡，高亮你读过的例句与词源锚点
    pendingNext = true;
    flipped = true;
    $('review-card').classList.add('again-flash');
    $('review-tag').textContent = isSentCard(item)
      ? '忘了 · 对照下方英文原句，把整句再记一遍'
      : `忘了 · 结合例句和词源再记一遍「${item.word}」`;
    $('grade').classList.add('hidden');
    $('review-back').classList.remove('hidden');
    const extrasEl = $('review-extras');
    extrasEl.classList.remove('hidden');
    extrasEl.querySelectorAll('.x-ex, .x-etym').forEach((el) => el.classList.add('hl'));
    if (!extrasEl.querySelector('.x-ex')) {
      const tip = isSentCard(item) ? '再对照下方英文原句读一遍，注意整句的地道表达' : '暂无你的个性化例句，先用释义与词源记一遍';
      extrasEl.insertAdjacentHTML('afterbegin', `<p class="x-line x-ex hl"><strong>例句</strong>${tip}</p>`);
    }
    $('btn-flip').classList.remove('hidden');
    $('btn-flip').textContent = '下一个（空格）';
    return;
  }
  reviewIndex += 1;
  showReviewCard();
}

// —— 1.7 复习卡「跳过这张」：当前卡挪到队尾（reviewIndex 不变、队列重排），不计入评分统计 ——
// 进度条总数不变；结束条件仍按走完整个队列。翻面前后都可调用（正面/翻面/忘了停留态均可）。
function skipReviewCard() {
  if (reviewIndex >= reviewQueue.length) return;     // 结束页：没有可跳的卡
  if (reviewQueue.length - reviewIndex <= 1) return; // 只剩当前一张：挪到队尾=原地，忽略避免闪卡
  const [item] = reviewQueue.splice(reviewIndex, 1);
  reviewQueue.push(item);
  showReviewCard(); // 重置为正面（翻面态/忘了停留态一并复位）
}

function exitReview() {
  $('review').classList.add('hidden');
  $('list').classList.remove('hidden');
  $('review-session')?.classList.add('hidden');
  $('rv-again')?.classList.add('hidden'); // R36 答错词小结随复习界面收起
  $('rv-today-line')?.classList.add('hidden'); // R55「今日战绩」行随复习界面收起（仅结束页渲染）
  document.querySelector('.about')?.classList.remove('hidden');
  document.querySelector('.toolbar').classList.remove('hidden');
  const btnBatch = $('btn-batch'); // R14：退出复习恢复「批量」按钮可用
  if (btnBatch) btnBatch.disabled = false;
  // R16：复习期间 #list 隐藏、虚拟窗口计算暂停（vPaint 的 offsetParent 守卫），
  // 退出后重校行高并补渲当前窗口
  if (V.on) {
    vCalibrate(vBodyEl() || $('list'));
    vRelayout();
  }
}

// —— 1.6 R4 评分按钮间隔预览（previewInterval 与 applyReview 同规则） ——
function updateGradePreviews(item) {
  const fmt = (t) => (t === '毕业' ? '毕业' : `${t}后再见`);
  for (const g of ['again', 'hard', 'good', 'easy']) {
    const el = document.querySelector(`.grade [data-grade="${g}"] .grade-prev`);
    // R14 FSRS-lite：ease 参与预览；R17：用户间隔倍率（fsrsIntervalScale）与落账同口径
    if (el) el.textContent = fmt(previewInterval(item && item.stage, g, item && item.ease, settings && settings.fsrsIntervalScale));
  }
}

// —— R19 复习卡 FSRS 信息小字（纯展示，#review-srs / .rv-srs-line，答案区底部） ——
// 文案：「阶段 X/4 · 记忆强度 ease N · 节奏 M×」；毕业词（graduated=true，不进到期队列）
// 阶段段显示「已毕业」；ease 取 easeOf（旧数据按 2.5 兼容）、节奏取 settings.fsrsIntervalScale
// 经 clampScale（与 previewInterval/落账同口径）；数值两位舍入去尾零（2.40→2.4 / 1.00→1）。
function srsLineText(item) {
  if (!item) return '';
  const num = (v) => String(parseFloat(Number(v).toFixed(2)));
  const head = item.graduated === true ? '已毕业' : `阶段 ${Math.max(0, Math.min(Number(item.stage) || 0, 4))}/4`;
  return `${head} · 记忆强度 ease ${num(easeOf(item))} · 节奏 ${num(clampScale(settings && settings.fsrsIntervalScale))}×`;
}

// —— 1.6 R4 会话统计（复习结束页显示本轮各评分次数） ——
// 1.10 R10：统计下加一行小字「本次用时 mm:ss」（startReview 计时到队列走完，跳过卡不计评分但时间照走）
function fmtElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderSessionStats() {
  const el = $('review-session');
  if (!el) return;
  try {
    const elapsed = reviewStartedAt ? Date.now() - reviewStartedAt : 0;
    el.innerHTML = `<b>本轮统计</b> · 忘了 ${sessionCounts.again} · 模糊 ${sessionCounts.hard} · 记得 ${sessionCounts.good} · 太简单 ${sessionCounts.easy}<span class="rv-elapsed">本次用时 ${fmtElapsed(elapsed)}</span>`;
    el.classList.remove('hidden');
  } catch (_) {}
}

// —— R36 会话小结增强：答错词清单 + 一键重学（结束页挂在 #review-session 同容器之后）——
// 清单口径：本轮评「忘了」的词按首次答错序列 chips（单词卡=word；句子卡=meaning 截 12 字），
// ≤10 全列、>10 列前 10 +「等 n 个」；无答错词整块隐藏（结束页既有文案与统计行零改动）。
function againChipLabel(x) {
  return isSentCard(x) ? trunc(x.meaning, 12) : oneLine(x.word || '');
}

function renderAgainSummary() {
  const wrap = $('rv-again');
  if (!wrap) return;
  try {
    const seen = new Set();
    const items = [];
    for (const id of sessionAgainIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const x = list.find((w) => w && w.id === id);
      if (x) items.push(x); // 词条已消失（其他端删除等场景）不列
    }
    const listEl = $('review-again-list');
    const btn = $('btn-relearn-again');
    if (!items.length) {
      wrap.classList.add('hidden');
      if (listEl) listEl.innerHTML = '';
      if (btn) btn.textContent = '';
      return;
    }
    if (listEl) {
      const chips = items.slice(0, 10)
        .map((x) => `<span class="rv-again-chip${isSentCard(x) ? ' sent' : ''}" data-id="${escapeAttr(x.id)}" title="${escapeAttr(isSentCard(x) ? oneLine(x.meaning || '') : (x.word || ''))}">${escapeHtml(againChipLabel(x))}</span>`)
        .join('');
      const more = items.length > 10 ? `<span class="rv-again-more">等 ${items.length} 个</span>` : '';
      listEl.innerHTML = chips + more;
    }
    if (btn) btn.textContent = `重学本轮答错 ${items.length} 词`;
    wrap.classList.remove('hidden');
  } catch (_) {
    wrap.classList.add('hidden');
  }
}

// —— R55 复习结束页「今日战绩」行（#rv-today-line，HTML 挂在 #review-session 之后）——
// 口径（跨会话「今日」）：updatedAt||createdAt 落在今天（本地自然日 0 点起）的词条数，
// 与顶部统计行 renderStats 的「今日」、popup GET_TODAY_COUNT 完全同款（今天有任何收藏/编辑
// 动作都算）。注意 applyReview 不盖 updatedAt（SW 只写 lastReviewAt/gradeHistory），故纯复习
// 评分不改变该数——本轮成绩由上方「本轮统计」承载，本行只报「今天目前为止」的跨会话进度，
// 三处界面同一数字，退出复习即可与顶部行对账。连续天数复用 srs.streakDays（概览「连续天数」
// 数字卡同款函数同款数，纯只读）。数据从本侧栏已加载的 list 自聚合：不加存储键、不加 SW 消息。
// 既有 #review-session / #rv-again 渲染字节零接触；startReview / exitReview 复位 hidden。
function renderTodayLine() {
  const el = $('rv-today-line');
  if (!el) return;
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    // 过滤式与 renderStats「今日」逐字同款（不包 Number()，数据同源故行为恒一致）
    const n = list.filter((x) => (x.updatedAt || x.createdAt) >= todayStart.getTime()).length;
    // R70：今日复习数=今天有评分动作（gradeHistory 含今日评分）的词条数——「今日 0 词」不再
    // 掩盖复习量（R68 用户亲答有挫败感、想看到复习计入——候选池 4 晋级）；词条级去重
    // （gradeHistory 按词条挂，一词多评只算一词条），昨日评分不计入
    const m = list.filter((x) => Array.isArray(x.gradeHistory) && x.gradeHistory.some((g) => g && g.t >= todayStart.getTime())).length;
    const streak = streakDays(list, Date.now());
    el.innerHTML = `<b>今日战绩</b> · 今日 ${n} 词 · 今日复习 ${m} 词 · 连续学习 ${streak} 天`;
    el.classList.remove('hidden');
  } catch (_) {}
}

// —— 1.6 R4 + Phase 4 复习卡朗读（支持 settings.ttsVoiceName / settings.ttsRate，默认 1 保持 0.95 倍兼容既有断言）——
let cachedTtsVoice;
function pickTtsVoice(preferredName) {
  try {
    const voices = speechSynthesis.getVoices();
    if (preferredName) {
      const exact = voices.find((v) => v && v.name === preferredName);
      if (exact) return exact;
    }
    const enVoices = voices.filter((v) => /^en([-_]|$)/i.test(v.lang));
    if (!enVoices.length) return null;
    const score = (v) => {
      const n = String(v.name || '').toLowerCase();
      let s = 0;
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

function speakText(text, opts = {}) {
  try {
    const str = String(text || '').trim();
    if (!str) return;
    if (typeof speechSynthesis === 'undefined' || !speechSynthesis.getVoices) return;
    const prefName = settings && settings.ttsVoiceName ? String(settings.ttsVoiceName) : '';
    const voice = prefName ? pickTtsVoice(prefName) : (cachedTtsVoice === undefined ? (cachedTtsVoice = pickTtsVoice('')) : cachedTtsVoice);
    const u = new SpeechSynthesisUtterance(str);
    if (voice) u.voice = voice;
    u.lang = 'en-US';
    if (typeof opts.rate === 'number' && Number.isFinite(opts.rate) && opts.rate > 0) {
      u.rate = opts.rate;
    } else {
      const sr = Number(settings && settings.ttsRate);
      u.rate = Number.isFinite(sr) && sr > 0 && sr !== 1 ? sr : 0.95;
    }
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) {
    // 朗读失败静默
  }
}

function autoPronounce(word) {
  if (!settings || !settings.autoPronounceReview) return;
  speakText(word);
}

// —— 1.6 R4 行内快操作：标为已掌握（扩展页可直接读写生词本，不走 SW 消息）——
async function markMastered(id) {
  try {
    const cur = await getVocab();
    const idx = cur.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const now = Date.now();
    const item = cur[idx];
    cur[idx] = {
      ...item,
      stage: 4,
      graduated: true,
      graduatedAt: now,
      dueAt: nextDue(4, now, easeOf(item), settings && settings.fsrsIntervalScale),
      updatedAt: now,
    };
    await saveVocab(cur);
    closeExpanded(id);
    await refresh();
  } catch (_) {
    // 保存失败静默：行保持原状，下次刷新可见
  }
}

// —— R8 行内「回炉重学」：毕业词/顶阶词重置回第 0 阶并立即进待复习队列（dueAt=now）；reviews/lapses 保留 ——
async function relearnWord(id) {
  try {
    const cur = await getVocab();
    const idx = cur.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const now = Date.now();
    cur[idx] = { ...cur[idx], stage: 0, graduated: false, dueAt: now, updatedAt: now };
    await saveVocab(cur);
    closeExpanded(id);
    await refresh();
  } catch (_) {
    // 保存失败静默：行保持原状，下次刷新可见
  }
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

// UI 绑定
// —— R12 搜索防抖：大词量（>300 条）时每键全量重渲会卡顿，输入停顿 250ms 才渲染一次；
// 小词量全量重渲本身耗时 <几 ms，保持原来的即时渲染（老行为不变，兼容既有验收断言）；
// 清空搜索词（含搜索框 × 一键清空）永远立即渲染，保留「清空立刻看到全量列表」的即时反馈。
const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_DEBOUNCE_MIN_WORDS = 300;
let searchTimer = 0;
$('search').addEventListener('input', (e) => {
  query = e.target.value.trim();
  clearTimeout(searchTimer);
  if (!query || list.length <= SEARCH_DEBOUNCE_MIN_WORDS) {
    renderList(); // 清空立即渲染；小词量无需防抖
    return;
  }
  searchTimer = setTimeout(renderList, SEARCH_DEBOUNCE_MS);
});

// R173 a11y：filters chips tabs 模型补全（R144 评估降级项实施归位——R116 分级③落实；容器
// role=tablist 既有，chip 补 role=tab+aria-selected+方向键 roving tabindex 循环+Home/End；
// aria-selected 跟随激活=tabs 自动激活惯例。R144 存档改 1 的 HTML 五属性因本批 sidepanel.html
// 归乙域禁改，以 JS 初始化在此等价落地——运行时语义一致，静态化交验收主控合并集成裁量。
// 方向键为纯新增：全局 keydown 无既有方向键分支（grep 实证）；方向键处理挂 chip 元素自身
// keydown，与全局 keydown（Esc/空格/评分键）零交叉；复习态 chips 不在焦点序（R72 复习键盘
// 守卫面零触碰）。
const chips = Array.from(document.querySelectorAll('.chip'));
const chipTablist = document.querySelector('.filters');
if (chipTablist) chipTablist.setAttribute('aria-label', '生词本筛选');
chips.forEach((btn) => btn.setAttribute('role', 'tab'));
function syncChipsAria() {
  chips.forEach((b) => {
    const active = b.classList.contains('active');
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1; // roving tabindex：激活 chip 唯一可 Tab 入组
  });
}
syncChipsAria(); // 启动态对齐（HTML .active 与 aria 一致性双保险）
chips.forEach((btn, i) => {
  btn.addEventListener('click', () => {
    chips.forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    filter = btn.dataset.filter;
    renderList();
    syncChipsAria();
  });
  btn.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    let j = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % chips.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + chips.length) % chips.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = chips.length - 1;
    if (j === null) return;
    e.preventDefault();
    chips[j].focus();
    chips[j].click(); // 跟随焦点激活（tabs 自动激活惯例；r30 目录 Enter 跳转为双态模型不适用此处）
  });
});

// 1.7 来源域名筛选切换（选择只存页面会话变量，不持久化）
$('src-filter')?.addEventListener('change', (e) => {
  domainFilter = e.target.value || '';
  renderList();
});

// R13 标签筛选切换（选择只存页面会话变量，不持久化；'' = 全部标签）
$('tag-filter')?.addEventListener('change', (e) => {
  tagFilter = e.target.value || '';
  renderList();
});

// —— R17 标签管理面板交互（面板行随重渲重建，事件委托绑定在固定容器 #tag-ops-list 上）——
$('btn-tag-manage')?.addEventListener('click', () => {
  openTagOps();
});
$('btn-tag-ops-close')?.addEventListener('click', closeTagOps);
$('tag-ops-backdrop')?.addEventListener('click', closeTagOps); // 点击遮罩关闭
$('tag-ops-list')?.addEventListener('click', (ev) => {
  const ren = ev.target.closest('.tag-ops-rename');
  if (ren) {
    tagOpsEditing = ren.dataset.tag || '';
    renderTagOpsList();
    const inp = $('tag-ops-list')?.querySelector('.tag-ops-input');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length); // 光标到末尾，方便续写
    }
    return;
  }
  const cancel = ev.target.closest('.tag-ops-cancel');
  if (cancel) {
    tagOpsEditing = '';
    renderTagOpsList();
    return;
  }
  const save = ev.target.closest('.tag-ops-save');
  if (save) {
    const inp = save.closest('.tag-ops-row')?.querySelector('.tag-ops-input');
    if (inp) submitTagRename(inp.dataset.orig, inp.value);
    return;
  }
  const del = ev.target.closest('.tag-ops-del');
  if (del) {
    // confirm 取消（deleteTag 返回 false）不动面板；确认后 refresh 链路已重渲面板，这里再兜底一次
    // R235 收编（R193 立案 Low 落地/R180 N1 同款网）：deleteTag 为 async 函数——try 外的同步段
    // （userTags 过滤/confirm）若抛出即 rejected promise，裸 .then 派生链无人接走 unhandled
    // rejection（r235 套件 A1/E1 红证实证）。补网吞掉：confirm 抛出前零动作、数据保持原状，
    // 下次刷新自愈；成功路径（tagOpsEditing 清空+renderTagOpsList）逐字节不变。
    deleteTag(del.dataset.tag).then((ok) => {
      if (ok) {
        tagOpsEditing = '';
        renderTagOpsList();
      }
    }).catch(() => {});
  }
});
$('tag-ops-list')?.addEventListener('keydown', (ev) => {
  const inp = ev.target && ev.target.classList && ev.target.classList.contains('tag-ops-input') ? ev.target : null;
  if (!inp) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    submitTagRename(inp.dataset.orig, inp.value); // 行内输入框 Enter 确认重命名
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation(); // 编辑态 Esc 只取消重命名（不冒泡到 document 的「Esc 关闭面板」）
    tagOpsEditing = '';
    renderTagOpsList();
  }
});

// R12 排序模式切换：默认按文章分组；字母序 / 收藏时间倒序为平铺列表。选择会话内记忆（模块变量，与来源筛选一致不持久化）
// R19：「按标签」（sortMode='tag'）由独立分段按钮 #btn-sort-tag 承载——#sort-mode 的选项集被
// 既有套件断言锁定（verify-r12 A0：恰为 group/alpha/favtime 三项），不往下拉里加第四项。
// 点击按钮进/出 tag 模式；下拉任一变更自动退出 tag 模式；按钮激活态橙色高亮（与 #btn-batch.active 同风格）。
function syncSortControls() {
  const btn = $('btn-sort-tag');
  if (btn) {
    btn.classList.toggle('active', sortMode === 'tag');
    btn.setAttribute('aria-pressed', sortMode === 'tag' ? 'true' : 'false');
  }
  const sel = $('sort-mode');
  if (sel && sortMode !== 'tag') sel.value = sortMode; // tag 态下拉保持原值，由按钮激活态示意
}

$('btn-sort-tag')?.addEventListener('click', () => {
  sortMode = sortMode === 'tag' ? 'group' : 'tag';
  syncSortControls();
  renderList();
});

// R37 本页态 chip：进入现取 GET_ACTIVE_ARTICLE、再点退出（Esc 同效，见全局 keydown R37 分支）
$('btn-this-page')?.addEventListener('click', () => {
  toggleThisPage();
});

// R46 本周态 chip：进入/退出（Esc 同效，见全局 keydown R46 分支）；与「本页」互斥（见 toggleThisWeek/toggleThisPage 对称分支）
$('btn-this-week')?.addEventListener('click', () => {
  toggleThisWeek();
});

$('sort-mode')?.addEventListener('change', (e) => {
  sortMode = e.target.value === 'alpha' || e.target.value === 'favtime' ? e.target.value : 'group';
  syncSortControls(); // R19：下拉变更退出 tag 模式时同步按钮态
  renderList();
});

$('btn-review').addEventListener('click', startReview);

// R14 批量操作绑定：工具栏「批量」开关 + 操作条四个动作（全选/清空/标掌握/推送 Anki/删除）
$('btn-batch')?.addEventListener('click', () => setBatchMode(!batchMode));
$('batch-select-all')?.addEventListener('click', () => {
  // 全选 = 当前筛选结果全量（替换式；含分批未渲染的跨批词条）
  selectedIds = new Set(filtered().map((x) => x.id));
  syncBatchChecks();
  updateBatchBar();
});
$('batch-clear')?.addEventListener('click', () => {
  selectedIds.clear();
  syncBatchChecks();
  updateBatchBar();
});
$('batch-master')?.addEventListener('click', batchMarkMastered);
$('batch-anki')?.addEventListener('click', batchPushAnki);
$('batch-delete')?.addEventListener('click', batchDelete);

// 1.10 R10 今日复习计划 + Phase 4 顽固词专项复习：点行收起概览并直接进入复习
$('overview')?.addEventListener('click', (ev) => {
  const leechBtn = ev.target.closest('#btn-review-leeches');
  if (leechBtn) {
    const ids = leechWords(list).map((x) => x.id);
    if (!ids.length) return;
    const ov = $('overview');
    if (ov) ov.open = false;
    reviewForceIds = ids;
    startReview();
    return;
  }
  const row = ev.target.closest('.ov-plan-row');
  if (!row) return;
  const ov = $('overview');
  if (ov) ov.open = false;
  startReview();
});
$('btn-exit-review').addEventListener('click', exitReview);
$('btn-flip').addEventListener('click', flipReview);
// R50 防作弊补洞：拼写态/填空态正面点卡体任意空白处不翻面（英文词藏在正面/挖空里，点击翻面=泄题）。
// 守卫判定复用既有 inputActiveFor(reviewQueue[reviewIndex])——spellMode/clozeMode 渲染布尔 + 当前卡
// 形态（与 showReviewCard 的 .spell/.cloze class 切换、flipReview 翻面收输入框同款判断），只挡
// 「未翻面的拼写/填空卡」：Enter 提交/空格/评分/自动翻面直接调 flipReview 函数不经此监听（零影响）；
// 翻面后背面点击照旧翻回；普通翻面卡/句子卡（inputActiveFor=false）点击翻面行为逐字节不变。
$('review-card').addEventListener('click', () => {
  const item = reviewQueue[reviewIndex];
  if (!flipped && item && inputActiveFor(item)) return; // R50：拼写/填空正面点击不泄题
  flipReview();
});
$('btn-skip')?.addEventListener('click', skipReviewCard); // 1.7 跳过这张
document.querySelectorAll('[data-grade]').forEach((btn) => {
  btn.addEventListener('click', () => gradeReview(btn.dataset.grade));
});

// —— R35 拼写模式绑定（静态 HTML 单例，事件只挂一次）——
// 拼写开关：切换 review 内 spellMode 并写回 settings.spellingMode（saveSettings 既有链路：
// chrome.storage.sync 落盘 → storage.onChanged 回读 settings 双保险；返回的合并结果直接更新本地缓存）。
// R36 互斥：开拼写自动关填空（两键一起写回 settings 持久化）。
// 未翻面时当前卡正面即时重渲（句子卡路径不变）；已翻面则下一张卡生效。
$('btn-spell')?.addEventListener('click', async () => {
  spellMode = !spellMode;
  if (spellMode) { clozeMode = false; dictationMode = false; } // R36/Phase4 互斥
  syncSpellBtn();
  syncClozeBtn();
  syncDictationBtn();
  try {
    settings = await saveSettings({ spellingMode: spellMode, clozeMode: clozeMode, dictationMode: dictationMode });
  } catch (_) {
    // 写回失败静默：会话内拼写态仍然生效，下次进入复习按 settings 原值
  }
  const item = reviewQueue[reviewIndex];
  if (item && !flipped && !$('review').classList.contains('hidden')) showReviewCard();
});

// —— R36 填空模式绑定：与拼写/听写互斥 ——
$('btn-cloze')?.addEventListener('click', async () => {
  clozeMode = !clozeMode;
  if (clozeMode) { spellMode = false; dictationMode = false; }
  syncSpellBtn();
  syncClozeBtn();
  syncDictationBtn();
  try {
    settings = await saveSettings({ spellingMode: spellMode, clozeMode: clozeMode, dictationMode: dictationMode });
  } catch (_) {
    // 写回失败静默：会话内填空态仍然生效，下次进入复习按 settings 原值
  }
  const item = reviewQueue[reviewIndex];
  if (item && !flipped && !$('review').classList.contains('hidden')) showReviewCard();
});

// —— Phase 4 听写模式绑定：与拼写/填空互斥 ——
$('btn-dictation')?.addEventListener('click', async () => {
  dictationMode = !dictationMode;
  if (dictationMode) { spellMode = false; clozeMode = false; }
  syncSpellBtn();
  syncClozeBtn();
  syncDictationBtn();
  try {
    settings = await saveSettings({ spellingMode: spellMode, clozeMode: clozeMode, dictationMode: dictationMode });
  } catch (_) {}
  const item = reviewQueue[reviewIndex];
  if (item && !flipped && !$('review').classList.contains('hidden')) showReviewCard();
});

// —— Phase 4 同轮错词重插开关 ——
$('btn-requeue')?.addEventListener('click', async () => {
  requeueMode = !requeueMode;
  syncRequeueBtn();
  try {
    settings = await saveSettings({ requeueAgain: requeueMode });
  } catch (_) {}
});

// —— Phase 4 复习卡音频按钮（stopPropagation 防冒泡翻面） ——
function speakCurrentCard(rate) {
  const item = reviewQueue[reviewIndex];
  if (!item) return;
  const text = isSentCard(item) ? (item.sentence || item.word) : item.word;
  speakText(text, typeof rate === 'number' ? { rate } : {});
}
$('btn-rv-speak')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  speakCurrentCard();
});
$('btn-rv-slow')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  speakCurrentCard(0.75);
});
$('btn-rv-speak-ex')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const item = reviewQueue[reviewIndex];
  if (item && item.sentence) speakText(item.sentence);
});

// —— R36 一键重学本轮答错词：对答错词逐个套用回炉重学同口径（R8 relearnWord：stage=0、
// graduated=false、dueAt=now 立即到期、reviews/lapses 保留、updatedAt 刷新，storage 落账），
// 再用这批 id 组仅含答错词的队列重新进入复习（reviewFilterIds 一次性消费；reviewIndex=0、
// 会话统计/答错集合由 startReview 清零重开；结束页隐藏、复习界面回归）。
$('btn-relearn-again')?.addEventListener('click', async () => {
  if (relearnBusy) return;
  const ids = sessionAgainIds.slice();
  if (!ids.length) return;
  relearnBusy = true;
  try {
    const set = new Set(ids);
    const cur = await getVocab();
    const now = Date.now();
    let hit = false;
    const next = cur.map((x) => {
      if (!x || !set.has(x.id)) return x;
      hit = true;
      return { ...x, stage: 0, graduated: false, dueAt: now, updatedAt: now }; // 回炉重学同口径
    });
    if (hit) await saveVocab(next);
    await refresh(); // list 先同步落账结果（过滤器置入必须晚于 refresh 内的 renderStats/renderOverview，防误消费）
    sessionAgainIds = []; // 重学会话的答错集合从零开始（startReview 亦兜底清空）
    reviewFilterIds = ids.slice(); // startReview → buildDueQueue 消费后即焚
    startReview();
  } catch (_) {
    // 落账/刷新失败：留在结束页，答错清单保留可重试
  } finally {
    relearnBusy = false;
  }
});

// 拼写输入框 input：与目标词做前缀逐字符比对（大小写不敏感）——完全匹配前缀挂 .spell-ok（绿），
// 不匹配挂 .spell-bad（红）；空输入两态皆无（中性）。
// R42：前缀比对扩展到等价集任一成员（拼屈折形 went/studies 逐字母也即时绿，与 Enter 判定同口径，
// 避免「打字时红、Enter 却 ✓」的观感割裂）；等价集为空（无表/无 family）时仅比对原词，与 v1.41 逐字节一致。
const spellInputEl = $('spell-input');
function updateSpellInputFeedback() {
  const item = reviewQueue[reviewIndex];
  if (!item || flipped) return;
  const target = String(item.word || '').toLowerCase();
  const clozeT = String(currentClozeTarget || '').toLowerCase();
  const members = spellVariantsFor(item.word); // null=无表/加载失败/无 family → 仅原词
  const accepted = members ? members.slice() : [target];
  if (clozeT && !accepted.includes(clozeT)) accepted.push(clozeT);
  const v = spellInputEl.value;
  const has = v.length > 0;
  const vl = v.toLowerCase();
  const ok = has && accepted.some((m) => m.startsWith(vl));
  spellInputEl.classList.toggle('spell-ok', ok);
  spellInputEl.classList.toggle('spell-bad', has && !ok);
}
spellInputEl?.addEventListener('input', updateSpellInputFeedback);
// R50：拼写输入框点击 stopPropagation（双保险）——输入框在 #review-card 内，点击冒泡会命中卡体
// 翻面分支；上方 R50 卡体守卫已挡「正面翻面」，这里显式阻断与 R42 提示按钮（onSpellHintClick）
// 同款手法：拼写/填空态下点输入框（聚焦/选词）绝不触发翻面链路。
spellInputEl?.addEventListener('click', (ev) => ev.stopPropagation());

// =====================================================================================
// —— R47 拼写「接近」提示（拼写 Enter 提交与填空提交共用，见下方 keydown ✗ 分支）——
// 痛点：拼错但只差一个字母时（gob→go / gave up→give up），✗ 文案干巴巴给出正确拼写，挫败感强
// 且注意力没有落在「差在哪」上。折中（R42 结论「编辑距离容错判对不做」的 UX 落地）：**判错就是
// 判错**——不自动放行、不改评分、翻面/防作弊/提示计数全部不动；仅当「精确判定（含等价集）失败
// 且归一化编辑距离恰 1」时，在 ✗ 文案「你的输入」括号内追加「，很接近，差 1 个字母！」作挫败感
// 缓冲（R55 打磨：原「）（」双全角括号合为单对「，」，判错语义零变化）。
// 距离 ≥2 或输入为空 → 既有 ✗ 文案逐字节不变（r35/r36/r42 既有断言基线）。距离只对「精确目标词」
// （base）计算，等价集不参与——went/go 这类已判对的输入根本走不到 ✗ 分支，不会多算。
// 实现：本地 helper spellEditDistance（不进 lib/srs.js、不进 SW，不扩公共面）。与 service-worker.js
// R38 形近词的 editDistance 是**两处独立实现**（那边 ≤2 宽松阈值供混淆词对比，这里只认 ===1），
// 互不依赖互不共享，仅注释互引防误合并/误复用。
// =====================================================================================
// R47：两串编辑距离（Levenshtein DP，滚动数组）。短词专用（拼写目标词场景）：
// 长度差 >1 直接返回 2 提前退出（只关心是否 ===1，≥2 一律按 2 上报）；防御式非字符串返回大值。
function spellEditDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return 99; // 防御式：非字符串永不触发「接近」
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 1) return 2; // 长度差 >1：必然 ≥2，提前退出（O(1)）
  if (m === 0) return n; // 走到这里长度差 ≤1：空串对 ≤1 长的串（0 或 1）
  if (n === 0) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// 拼写输入框 Enter 提交：trim + 大小写不敏感比对；全对/有误都自动翻面（复用 flipReview）并显示
// 状态行（✓ 绿 / ✗ 红带正确拼写），评分仍由用户 1-4 键/按钮决定——绝不自动评分；
// 空输入 Enter 不翻面不动。stopPropagation 防止 Enter 冒泡触发全局「翻面后 Enter=good 评分」。
// R42 词形等价：输入与等价集（原词+变形家族）任一成员 trim+大小写不敏感相等 → 通过——
// 精确命中原词=「✓ 拼写正确」（文案不变）；命中变体=「✓ 拼写正确（went → go）」（用户输入 → 目标词）；
// ✗ 分支：距离 ≥2 文案逐字节不变；距离恰 1 时「你的输入」括号内追加「，很接近，差 1 个字母！」
// （R47；R55 打磨合括号，见上）。
// inflection 未就绪/无 family → 回落精确判定（基线零变化）。提交经
// ensureInflectionLoaded 一拍微任务就绪（启动已预载，常态即时）；等待窗口内连点/翻面作废防双翻面。
let spellSubmitting = false; // R42：Enter 提交防重入（等待 inflection 就绪的一拍窗口内连点只算一次）
spellInputEl?.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter') return; // 其余按键正常输入（空格由全局 keydown 的 isTypingTarget 守卫放行）
  ev.preventDefault();
  ev.stopPropagation();
  const item = reviewQueue[reviewIndex];
  if (!item || flipped || pendingNext || spellSubmitting) return;
  const target = String(item.word || '');
  const v = spellInputEl.value;
  if (!v.trim()) return; // 空输入 Enter：不翻面不动
  spellSubmitting = true;
  Promise.resolve(ensureInflectionLoaded()).then(() => {
    spellSubmitting = false;
    // 提交等待期间已翻面/换卡（评分/跳过/退出）：本次提交作废
    if (reviewQueue[reviewIndex] !== item || flipped || pendingNext) return;
    const base = target.trim().toLowerCase();
    const clozeBase = String(currentClozeTarget || '').trim().toLowerCase();
    const inL = v.trim().toLowerCase();
    const members = spellVariantsFor(target); // null=无表/加载失败/无 family → 仅原词精确判定
    const ok = (members ? members.includes(inL) : base === inL) || (!!clozeBase && clozeBase === inL);
    const variantHit = ok && inL !== base; // 命中的是变体（非原词本身）
    // R47「接近」提示：判错（含等价集未命中）且归一化编辑距离恰 1 → ✗ 文案末尾追加缓冲文案。
    // 铁律：判错就是判错——本变量只影响文案，不参与 ok/评分/翻面任何语义；inL 非空（上方空输入
    // 已 return）为双保险；距离只对精确目标词 base 算（等价集不参与，见上方 R47 注释块）。
    const nearMiss = !ok && inL && spellEditDistance(inL, base) === 1;
    flipReview(); // R35：自动翻面（拼写输入框随翻面收起；评分交还给用户）
    const st = $('spell-status');
    if (st) {
      st.textContent = ok
        ? (variantHit ? `✓ 拼写正确（${v.trim()} → ${target.trim()}）` : '✓ 拼写正确')
        : (nearMiss
          ? `✗ 正确拼写：${target}（你的输入：${v}，很接近，差 1 个字母！）`
          : `✗ 正确拼写：${target}（你的输入：${v}）`);
      st.classList.remove('spell-ok', 'spell-bad');
      st.classList.add(ok ? 'spell-ok' : 'spell-bad');
      st.classList.remove('hidden');
    }
  }, () => { spellSubmitting = false; });
});

// —— R42 拼写渐进提示绑定（静态 HTML 单例，事件只挂一次；拼写态/填空态共用，随 #rv-spell 显隐）——
$('btn-spell-hint')?.addEventListener('click', onSpellHintClick);

$('btn-settings').addEventListener('click', () => {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL('src/options/options.html'));
  }
});

// R15 导出范围：勾选「按筛选结果导出」时各文本导出只取当前筛选结果（filtered()），
// 文件名带「筛选」标记；未勾选 = 整个生词本（list）。Anki+ 全量（走 SW 聚合数据）恒为整表。
function exportScope() {
  const useFiltered = !!($('exp-scope-filtered') && $('exp-scope-filtered').checked);
  return { rows: useFiltered ? filtered() : list, suffix: useFiltered ? '_筛选' : '' };
}

$('btn-export-csv').addEventListener('click', () => {
  const sc = exportScope();
  // R49 CSV 列模板：settings.csvColumns 非空数组 → 按所选字段键出列（toAnkiCsv 内部再做
  // 非法键过滤/去重/全非法回落旧格式）；空/缺失/非数组 → 不带 opts 走旧 4 列复合格式（逐字节同旧版）。
  // 导出范围（exportScope：整表/按筛选）与列模板正交——scope 只决定 rows 集与文件名「筛选」后缀。
  const csvCols = Array.isArray(settings.csvColumns) ? settings.csvColumns : [];
  const csv = csvCols.length ? toAnkiCsv(sc.rows, { columns: csvCols }) : toAnkiCsv(sc.rows);
  downloadText(`生词本_Anki${sc.suffix}_${stamp()}.csv`, csv, 'text/csv;charset=utf-8');
});

// —— R49 CSV 列模板：导出菜单子区 #csv-tpl（12 字段 checkbox）↔ settings.csvColumns 双向同步 ——
// 回显：checkbox 勾选态 ← settings.csvColumns（该框 data-csv-col 的全部键都在数组里才算勾上；
// front+back 复合框需两键齐备）。getSettings 失败/键缺失/非数组 → 全不选（=旧复合格式），不抛错。
function applyCsvTplChecks() {
  const cols = Array.isArray(settings && settings.csvColumns) ? settings.csvColumns : [];
  const set = new Set(cols);
  document.querySelectorAll('#csv-tpl-cols input[data-csv-col]').forEach((chk) => {
    const keys = String(chk.dataset.csvCol || '').split(',').map((s) => s.trim()).filter(Boolean);
    chk.checked = keys.length > 0 && keys.every((k) => set.has(k));
  });
}

// 勾选变更 → 按 DOM 顺序展开各勾选框的 data-csv-col 键（去重保序）组装 csvColumns →
// saveSettings 既有链路持久化（chrome.storage.sync 落盘 → storage.onChanged 回读双保险，
// 同 R35 拼写开关模式；返回的合并结果直接更新本地 settings 缓存）。写失败静默：
// 会话内勾选态保留，下次进页面按 settings 原值回显。
$('csv-tpl-cols')?.addEventListener('change', async (ev) => {
  const chk = ev.target;
  if (!chk || !chk.matches || !chk.matches('input[data-csv-col]')) return;
  const cols = [];
  document.querySelectorAll('#csv-tpl-cols input[data-csv-col]').forEach((c) => {
    if (!c.checked) return;
    String(c.dataset.csvCol || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((k) => {
      if (!cols.includes(k)) cols.push(k);
    });
  });
  try {
    settings = await saveSettings({ csvColumns: cols });
  } catch (_) {
    // 写回失败静默（同 R35 拼写/填空开关先例）
  }
});

$('btn-export-anki-plus').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'EXPORT_ANKI_DATA' }).catch(() => null);
  if (!res || !res.ok) { alert('导出失败：扩展刚重载？刷新侧栏后重试'); return; }
  const tsv = toAnkiTsvEnriched(res.rows);
  downloadText(`生词本_Anki全量_${stamp()}.txt`, tsv, 'text/tab-separated-values;charset=utf-8');
});

$('btn-export-md').addEventListener('click', () => {
  const sc = exportScope();
  const md = toMarkdown(sc.rows);
  downloadText(`生词本${sc.suffix}_${stamp()}.md`, md, 'text/markdown;charset=utf-8');
});

// R15：Quizlet TSV（Quizlet 导入格式：每行「正面<TAB>背面」，句子卡正面=中文译文考回译）
$('btn-export-quizlet').addEventListener('click', () => {
  const sc = exportScope();
  const tsv = toQuizletTsv(sc.rows);
  downloadText(`生词本_Quizlet${sc.suffix}_${stamp()}.txt`, tsv, 'text/tab-separated-values;charset=utf-8');
});

// R15：JSONL（逐行完整词条 JSON，含标签/复习进度；程序化处理与再导入友好）
$('btn-export-jsonl').addEventListener('click', () => {
  const sc = exportScope();
  const jsonl = toJsonl(sc.rows);
  downloadText(`生词本${sc.suffix}_${stamp()}.jsonl`, jsonl, 'application/x-ndjson;charset=utf-8');
});

// R15：纯单词列表（每行一个词，可选去重——小写归一、保首现顺序）
$('btn-export-words').addEventListener('click', () => {
  const sc = exportScope();
  const words = toWordList(sc.rows, { unique: true });
  downloadText(`生词本_单词表${sc.suffix}_${stamp()}.txt`, words, 'text/plain;charset=utf-8');
});

// 1.6 R4：JSON 全量备份导出（含复习进度，可导入恢复）
$('btn-export-json').addEventListener('click', () => {
  try {
    const sc = exportScope();
    downloadText(`生词本_备份${sc.suffix}_${stamp()}.json`, toJsonBackup(sc.rows), 'application/json;charset=utf-8');
  } catch (e) {
    alert('导出失败：' + ((e && e.message) || e));
  }
});

// 1.6 R4：导入备份——解析/校验失败只报错不动数据；同词合并（updatedAt 新者胜，缺字段用旧条目补）
$('import-file').addEventListener('change', async (ev) => {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = ''; // 立即清空，允许重复导入同一文件
  if (!file) return;
  let words = null;
  try {
    words = parseJsonBackup(await file.text());
  } catch (e) {
    alert(`导入失败：${(e && e.message) || e}。未改动任何数据。`);
    return;
  }
  try {
    const cur = await getVocab();
    const r = mergeJsonBackup(cur, words);
    await saveVocab(r.next);
    await refresh();
    alert(`导入 ${r.imported} 条，合并 ${r.merged} 条，跳过 ${r.skipped} 条`);
  } catch (e) {
    alert(`导入失败：${(e && e.message) || e}。未改动任何数据。`);
  }
});

// R15：JSONL 导入（与「导出 JSONL」成对）——逐行完整词条，坏行报错带行号；
// 合并口径与 JSON 备份一致（同词 mergeJsonBackup 处理，其余追加），解析失败不动数据。
$('import-jsonl').addEventListener('change', async (ev) => {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = ''; // 立即清空，允许重复导入同一文件
  if (!file) return;
  let words = null;
  try {
    words = parseJsonl(await file.text());
  } catch (e) {
    alert(`导入失败：${(e && e.message) || e}。未改动任何数据。`);
    return;
  }
  words = words.filter((x) => x && typeof x === 'object' && x.word); // 无 word 的行不进合并
  if (!words.length) {
    alert('导入失败：文件里没有有效词条（每行需为含 word 字段的 JSON 对象）。未改动任何数据。');
    return;
  }
  try {
    const cur = await getVocab();
    const r = mergeJsonBackup(cur, words);
    await saveVocab(r.next);
    await refresh();
    alert(`导入 ${r.imported} 条，合并 ${r.merged} 条，跳过 ${r.skipped} 条`);
  } catch (e) {
    alert(`导入失败：${(e && e.message) || e}。未改动任何数据。`);
  }
});

// 1.9 推送到 Anki（AnkiConnect）：设置页开启后把生词本整表直推本机 Anki（127.0.0.1:8765）。
// 重复词条由 Anki 端 allowDuplicate:false 判定跳过；推送中按钮禁用防重复提交。
// R26：原生 confirm() 换成整表/批量共用的自绘确认弹窗（取消/Esc/backdrop 不发任何消息），
// onlyUnpushed 随复选框下发；结果文案 res.unpushedFiltered 有值（>0）时追加「（未推过滤 m 条）」。
let ankiPushing = false;
$('btn-anki-push')?.addEventListener('click', async () => {
  if (ankiPushing) return;
  const btn = $('btn-anki-push');
  let s;
  try { s = await getSettings(); } catch (_) { s = {}; } // 点击时现读设置（设置页保存后无需刷新侧栏）
  if (!s || !s.ankiEnabled) {
    alert('尚未开启 Anki 推送：请点右上角 ⚙ 打开设置 →「Anki 本地推送」勾选启用（需本机已打开 Anki 并安装 AnkiConnect 插件）');
    return;
  }
  const deck = String(s.ankiDeck || '').trim() || '新闻取词生词本';
  const items = toAnkiPushItems(list); // 整表映射 {word, phonetic, pos, meaning, defEn, sentence, title, stage}
  if (!items.length) {
    alert('生词本为空，没有可推送的词条');
    return;
  }
  const confirmed = await openAnkiPushConfirm({ deck, items, vocabList: list });
  if (!confirmed) return; // 取消 / Esc / backdrop：不发任何消息
  ankiPushing = true;
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '推送中…';
  try {
    // R38：发送确认弹窗 resolve 回来的 items——默认（全部）态与原 items 同引用逐字节一致；
    // 选了具体标签时是过滤后的子集
    const res = await chrome.runtime.sendMessage({ type: 'ANKI_PUSH', items: confirmed.items, onlyUnpushed: confirmed.onlyUnpushed });
    if (!res || !res.ok) {
      alert('推送失败：' + ((res && res.error) || '扩展刚重载？刷新侧栏后重试'));
      return;
    }
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    let text = `已推送 ${res.pushed} 条，跳过 ${skipped.length} 条`;
    if (res && res.pushed === 0 && res.allConnectFail) text += '\n连接失败：Anki 可能没开，或 AnkiConnect 端口不对'; // 1.62：全军覆没给原因（SW 可选键，全部网络失败才置位——与「已推过跳过」可区分；侧栏再守 pushed===0 双保险）
    const uf = Number(res.unpushedFiltered); // R26：可选键防御式读取（仅 onlyUnpushed 时返回，>0 才追加）
    if (Number.isFinite(uf) && uf > 0) text += `（未推过滤 ${uf} 条）`;
    if (skipped.length > 5) text += `\n跳过词前 5 个：${skipped.slice(0, 5).join('、')}`;
    alert(text);
  } catch (e) {
    alert('推送失败：' + ((e && e.message) || e));
  } finally {
    ankiPushing = false;
    btn.disabled = false;
    btn.textContent = origText;
  }
});

// 1.6 R4 键盘评分：1/2/3/4 = again/hard/good/easy（翻面后才生效）
const GRADE_KEYS = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' };

// 输入框聚焦时不劫持按键（侧栏有搜索框）
function isTypingTarget(e) {
  const t = e.target;
  if (!t) return false;
  const tag = String(t.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || !!t.isContentEditable;
}

// R174 a11y：tag-ops aria-modal 完整 Tab trap（R144 存档面⑦落地——R116 分级⑦「循环边界
// 补全」；R116 修③焦点移入/还原主路径之外补 trap：aria-modal 把面板外内容对读屏隐藏后
// Tab 仍可走出面板=焦点落入 AT 隐形区）。行集按键现算：renderTagOpsList 行重建后缓存即
// 失效；零触碰面：重命名输入框 Esc stopPropagation 委托（Tab 分支不拦 Esc）、closeTagOps
// 三路径还原（r116 B2/B3 锁面）、行内编辑流程。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !tagOpsOpen()) return;
  const panel = $('tag-ops');
  if (!panel) return;
  const focusables = Array.from(panel.querySelectorAll('button, input, [tabindex]'))
    .filter((el) => !el.disabled && el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  else if (!panel.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
});

document.addEventListener('keydown', (e) => {
  // R26 推送确认弹窗：Esc=取消（优先级最高——弹窗在最上层，压过标签面板关闭/批量退出；
  // cancelAnkiPush 只收起弹窗并 resolve(null)，不发任何消息）
  if (e.key === 'Escape' && ankiPushOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    cancelAnkiPush();
    return;
  }
  const inReview = !$('review').classList.contains('hidden');
  if (!inReview) {
    // R17 标签管理面板：Esc 关闭（浮层优先于批量退出；重命名输入框内的 Esc 已在 #tag-ops-list
    // 委托里 stopPropagation 走「取消编辑」，到不了这里）
    if (e.key === 'Escape' && tagOpsOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      closeTagOps();
      return;
    }
    // R172 a11y：导出菜单 Esc 收起（R143 评估降级项实施归位——R116 分级②落实；层级低于
    // ankiPush/tagOps 对话、高于本页/本周/批量退出；菜单内无文本输入框——仅 checkbox 与隐藏
    // file input，无需 isTypingTarget 守卫；组合键不劫持）
    if (e.key === 'Escape' && exportMenuOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      $('export-menu')?.classList.add('hidden');
      syncExportMenuAria();
      return;
    }
    // R14 批量模式：Esc 退出并清空选择（文本输入态/组合键不劫持；勾选框聚焦不算输入态，Esc 照常退出）
    const onRowCheck = !!(e.target && e.target.classList && e.target.classList.contains('row-check'));
    // R37 本页态：Esc 退出（浮层/批量优先——批量开着时 Esc 先退批量，下一次再退本页；
    // 输入态不劫持，搜索框内 Esc 走原生清空不动本页态）
    if (e.key === 'Escape' && articleMode && !batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleThisPage(); // articleMode 已 on → 走同步退出分支
      return;
    }
    // R46 本周态：Esc 退出（与本页态同款守卫：浮层/批量优先、输入态不劫持）
    if (e.key === 'Escape' && weekMode && !batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleThisWeek(); // weekMode 已 on → 走同步退出分支
      return;
    }
    if (e.key === 'Escape' && batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setBatchMode(false);
    }
    return;
  }
  // R72 修2：复习内 Esc=退出复习——键盘流收尾缺口（空格/Enter/1-4/S 已全键盘化，退出此前只能
  // 鼠标点「退出复习」）。守卫与本监听既有 Esc 分支同款：输入态（拼写/填空输入框聚焦，
  // isTypingTarget 先判——输入框内 Esc 走原生行为不劫持）与组合键不劫持；ankiPush 弹窗 Esc 已
  // 在本监听最前优先处理到不了这里。exitReview 与按钮同函数：列表回归+会话区复位 hidden 语义一致。
  if (e.key === 'Escape' && !isTypingTarget(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    exitReview();
    return;
  }
  // R35 守卫修复：本分支原先无 isTypingTarget 守卫——拼写输入框内按空格（多词短语 "give up"）
  // 会误触发翻面；补上输入态守卫（复习界面原本没有输入框，拼写关闭时零行为变化）
  if (e.key === ' ' && !isTypingTarget(e)) {
    e.preventDefault();
    // R72 修1：拼写/填空正面空格泄题旁路——R50 只堵了 click 路径（点卡体监听），空格走全局
    // keydown 不经它，正面失焦后按空格仍会翻面泄题。守卫判定与 R50 click 守卫同一权威判定
    // inputActiveFor(reviewQueue[reviewIndex])，只挡「未翻面的拼写/填空卡」；普通卡/句子卡
    // （inputActiveFor=false）与翻面后/停留态（pendingNext）空格行为逐字节不变。
    if (!flipped && reviewQueue[reviewIndex] && inputActiveFor(reviewQueue[reviewIndex])) return;
    // 1.6 R4：答"忘了"的停留态下空格=下一个，让按钮「下一个（空格）」的提示真正可用（原实现翻面后空格无效）
    if (!flipped || pendingNext) flipReview();
  }
  if (e.key === 'Enter' && flipped && !pendingNext && !isTypingTarget(e)) {
    gradeReview('good');
  }
  // 1.6 R4：数字键评分——仅在已翻面、非「忘了」停留态时生效
  const grade = GRADE_KEYS[e.key];
  if (grade && flipped && !pendingNext && !isTypingTarget(e)) {
    e.preventDefault();
    gradeReview(grade);
  }
  // 1.7 S = 跳过这张（把当前卡挪到队尾）：翻面前后都可用；组合键/输入态不劫持
  if ((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
    e.preventDefault();
    skipReviewCard();
  }
  // Phase 4 R = 慢速 0.75× 重听当前卡
  if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
    e.preventDefault();
    speakCurrentCard(0.75);
  }
});

// E1 数据版本戳：展开「数据版本」时才拉 _versions.json
// R39 修复：展开判定改用元素 open 属性——details 的 toggle 事件在 Chromium 不填 ev.newValue
// （那是 popover 事件的字段，实测 undefined），旧判定恒 return，「展开加载」从未触发过。
// 与下方 #ov-trend 监听（R39）同口径。
let aboutLoaded = false;
$('about')?.addEventListener('toggle', async (ev) => {
  if (!$('about').open || aboutLoaded) return;
  aboutLoaded = true;
  const body = $('about-body');
  try {
    const res = await fetch(chrome.runtime.getURL('src/data/_versions.json'));
    const v = await res.json();
    const rows = v.files.map((x) =>
      `<tr><td>${escapeHtml(x.f)}</td><td>${x.n ?? '—'}</td><td>${x.kb}KB</td><td>${escapeHtml(x.mtime)}</td></tr>`).join('');
    body.innerHTML = `<p class="about-ext">扩展 v${escapeHtml(v.ext)} · 数据戳 ${escapeHtml(v.generated)}</p>
      <table class="about-table"><tr><th>文件</th><th>条数</th><th>大小</th><th>更新</th></tr>${rows}</table>`;
  } catch (_) { body.textContent = '版本信息加载失败'; }
});

// R39 最近 8 周趋势：#overview 首展开才算一次 weeklyTrend 并缓存（懒加载，#about 同款思路；
// 万词级 worst-case ~130ms 不进每次 renderOverview 的刷新路径）。展开瞬间替换占位行；
// 极端时序（首次渲染前展开、块尚不存在）不缓存，交由下一次 renderOverview 就地补算。
// ⚠️ 展开判定用元素 open 属性而非 ev.newValue：details 的 toggle 事件虽是 ToggleEvent，
// 但 newValue/oldValue 仅 popover 场景填充（Chromium 实测 undefined），newState/oldState 才有值；
// 读元素 open 在新旧引擎下都可靠（#about 监听沿用的 ev.newValue 判定因此存在同款隐患，见交付报告）。
$('overview')?.addEventListener('toggle', () => {
  if (!$('overview')?.open || ovTrendCache) return;
  const box = $('ov-trend');
  if (!box) return;
  ovTrendCache = ovTrendContentHtml(Date.now());
  box.innerHTML = `<p class="ov-trend-cap">📈 最近 8 周趋势</p>${ovTrendCache}`;
});

// —— 列表交互（事件委托）：分组折叠 / 行展开 / 删除 / 收起 / 批量勾选 ——
$('list').addEventListener('click', (ev) => {
  const chk = ev.target.closest('.row-check'); // R14 批量勾选：checkbox 点击不触发行展开（勾选态由下方 change 委托处理）
  if (chk) return;
  const head = ev.target.closest('.grp-head');
  if (head) {
    const g = head.dataset.g;
    if (collapsedGroups.has(g)) collapsedGroups.delete(g);
    else collapsedGroups.add(g);
    renderList({ keepLimit: true }); // R12：分组折叠重渲不重置分批，保留已加载批数
    return;
  }
  const del = ev.target.closest('.d-del');
  if (del) {
    const item = list.find((x) => x.id === del.dataset.id);
    if (item && confirm(`删除「${item.word}」？`)) {
      // R180 N1 收编（R148 复跑#9 存档主案落地）：removeWord 经 saveVocab 该抛照抛（quota 写满/
      // 扩展重载窗 storage 拒绝）——此前裸链产生 unhandled rejection 且 confirm 确认后界面静默
      // 零反馈（行不消失无解释）。对齐同族静默形态（markMastered/relearnWord try/catch「保存失败
      // 静默：行保持原状」同语义）：写失败行保持原状，下次刷新可见；成功路径（收起+refresh）逐字节不变。
      removeWord(item.id).then(() => {
        closeExpanded(del.dataset.id);
        refresh();
      }).catch(() => {});
    }
    return;
  }
  const fold = ev.target.closest('.d-fold');
  if (fold) { closeExpanded(fold.dataset.id); return; }
  const speakBtn = ev.target.closest('.d-speak');
  if (speakBtn) {
    const item = list.find((x) => x.id === speakBtn.dataset.id);
    if (item) speakText(isSentCard(item) ? (item.sentence || item.word) : item.word);
    return;
  }
  const speakExBtn = ev.target.closest('.d-speak-ex');
  if (speakExBtn) {
    const item = list.find((x) => x.id === speakExBtn.dataset.id);
    if (item && item.sentence) speakText(item.sentence);
    return;
  }
  const famChip = ev.target.closest('.family-chip');
  if (famChip) {
    const targetId = famChip.dataset.id;
    if (targetId) {
      expandedRows.add(targetId);
      renderList({ keepLimit: true });
      const row = document.querySelector(`#list .row[data-id="${CSS.escape(targetId)}"]`);
      if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    return;
  }
  const master = ev.target.closest('.d-master'); // 1.6 R4 行内「标为已掌握」
  if (master) { markMastered(master.dataset.id); return; }
  const relearn = ev.target.closest('.d-relearn'); // R8 行内「回炉重学」
  if (relearn) { relearnWord(relearn.dataset.id); return; }
  const edit = ev.target.closest('.d-edit'); // 1.7 行内编辑释义
  if (edit) { startEditMeaning(edit.dataset.id); return; }
  const tagDel = ev.target.closest('.tag-del'); // R13 详情标签 chips × 删除
  if (tagDel) { removeTag(tagDel.dataset.id, tagDel.dataset.tag); return; }
  const more = ev.target.closest('.list-more'); // R12 分批加载：每次多渲染一批（PAGE_SIZE 行）
  if (more) { renderLimit += PAGE_SIZE; renderList({ keepLimit: true }); return; }
  const row = ev.target.closest('.row');
  if (row) toggleRow(row);
});

// R14 批量勾选（change 委托）：checkbox 勾选/取消 → selectedIds 增删 + 操作条计数
$('list').addEventListener('change', (ev) => {
  const chk = ev.target;
  if (!chk || !chk.classList || !chk.classList.contains('row-check') || !batchMode) return;
  if (chk.checked) selectedIds.add(chk.dataset.id);
  else selectedIds.delete(chk.dataset.id);
  updateBatchBar();
});

// R13 标签输入框：回车添加 / Esc 清空（委托监听——详情随重渲重建，不逐个绑；输入态不会触发复习快捷键）
$('list').addEventListener('keydown', (ev) => {
  const inp = ev.target && ev.target.classList && ev.target.classList.contains('tag-add-input') ? ev.target : null;
  if (!inp) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    addTag(inp.dataset.id, inp.value);
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    inp.value = '';
  }
});

// —— 导出下拉菜单 ——
// R172 a11y：disclosure 语义——aria-expanded 随开合态同步（R143 评估降级项实施归位，三收起
// 路径+toggl 单点收敛 helper），AT 用户可感知菜单开合（R116 分级①落实）。R143 存档改 1 的
// HTML 静态属性（aria-haspopup/aria-controls/aria-expanded）因本批 sidepanel.html 归乙域禁改，
// 以 JS 初始化在此等价落地——运行时语义一致，静态化交验收主控合并集成时裁量。
function exportMenuOpen() { return !$('export-menu')?.classList.contains('hidden'); }
function syncExportMenuAria() {
  const btn = $('btn-export-toggle');
  if (!btn) return;
  btn.setAttribute('aria-haspopup', 'true');
  btn.setAttribute('aria-controls', 'export-menu');
  btn.setAttribute('aria-expanded', String(exportMenuOpen()));
}
syncExportMenuAria(); // 启动态对齐（初始 hidden → aria-expanded="false"）
$('btn-export-toggle')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  $('export-menu').classList.toggle('hidden');
  syncExportMenuAria();
});
document.addEventListener('click', (ev) => {
  if (!ev.target.closest('.menu-wrap')) {
    $('export-menu')?.classList.add('hidden');
    syncExportMenuAria();
  }
});
$('export-menu')?.addEventListener('click', (ev) => {
  // 1.62：「按筛选结果导出」勾选区（label.menu-item）点击不再收起菜单——此前点一次菜单就合上，
  // 勾选后必须重新展开才能选导出项（R62 走查④）；其余导出项照旧点击即收起，菜单外点击收起
  // 委托（上方 document 级）不受影响；不动 DOM，r49 U1 十一项 id 顺序哨兵零影响。
  if (ev.target.closest('.menu-item') && !ev.target.closest('#exp-scope-wrap')) {
    $('export-menu')?.classList.add('hidden');
    syncExportMenuAria();
  }
});

// R122 案②去重锚：rvReviewPending 标志消费自启时记录该 Alt+R 代次（SW rvSetReviewPending
// 写入、Date.now() 口径）；REVIEW_MODE 监听对同代次投递去重——双保险并存且零重复投递
//（R101 禁盲投不变式：startReview 无重入守卫，同代次双至会空队列双 alert/重置新会话）
let rvReviewConsumedGen = 0;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'REVIEW_MODE') {
    // 无 gen（popup.js:513 单发路径/旧载荷）照常 startReview；同代次=标志消费已处理，跳过
    if (!(msg.gen != null && msg.gen === rvReviewConsumedGen)) startReview();
  }
  // R79：VOCAB_CHANGED 监听移除（R75 终审观察项 4 兑现）——v1.4.1 时代遗留死面：生产码
  // 零发送方（全仓 grep 仅本文件注释与本行），词条变更实时刷新由下方 storage.onChanged(vocab)
  // 完整覆盖（同语义路径）；SW 侧 DELETE_WORD case（service-worker.js:2404）为 API 面
  // 记录性保留，sidepanel 删除词经 lib/storage.js removeWord 直写。裁决证据链见
  // 迭代工作记录/R8x-线乙-R79.md。
});

chrome.storage.onChanged.addListener((changes, area) => {
  // R124（R98 观察项 #2 收编/R115 同款）：vocab 变更触发的 refresh() 为 async fire-and-forget
  // ——扩展重载窗 storage 读失败不再产生 unhandled rejection（列表短暂滞后由后续链自愈，
  // R115 启动面同口径收编）；锚勘正说明见 r124 套件（锚自校验断言防再漂移）。
  if (area === 'local' && changes.vocab) refresh().catch(() => {});
  // 1.6 R4：设置页保存（写 chrome.storage.sync）后同步刷新本地 settings，自动朗读开关即时生效
  // R49：settings 变更同步回显 CSV 列模板勾选态（含本子区自身 saveSettings 写回的确认回环）
  if (area === 'sync' && changes.settings) {
    getSettings().then((s) => { settings = s; applyCsvTplChecks(); }).catch(() => {});
  }
});

// R49：启动载入 settings 后回显 CSV 列模板勾选态（getSettings 失败跳过=保持全不选默认）
// R122：链尾挂案②消费（rvConsumeReviewPending）——startReview→buildDueQueue 读启动加载的
// 词库态，settings+词库双就绪后再自启；先于词库就绪会误报空队列 alert（REVIEW_MODE 消息
// 路径靠 SW 投递时差天然晚于 boot，标志路径零时差须显式串行）。链 reject（getSettings/
// refresh 失败）→ 消费跳过、标志留存下次加载补偿，与 R115 收编网同语义。
getSettings().then((s) => { settings = s; applyCsvTplChecks(); return refresh(); })
  .then(() => rvConsumeReviewPending())
  .catch(() => {});
// R115：启动 refresh 裸调用收编（R99 Low 挂账修法落地）——refresh 为 async 函数（:143），
// 模块顶层无 await，字面 try 对 async rejection 无效；取 promise 形独立静默收编（与上行
// getSettings 链同款网）：扩展重载窗 storage.local.get 读失败不再产生 unhandled rejection，
// 列表/统计短暂滞后由后续链（onChanged/评分/下次打开）自愈。
refresh().catch(() => {});
ensureInflectionLoaded(); // R42：inflection.json 启动惰性预载（异步不阻塞渲染；失败静默回落精确判定）

// —— R122 案②双保险消费端（R101 留档兑现；调用点=上方 getSettings→refresh 链尾）——
// Alt+R 时 SW 置 storage.session 标志 rvReviewPending=代次（rvSetReviewPending，SW 侧）；
// 面板初始化读→清→startReview（零时序缝：覆盖 ③ 6s 有界重试窗之外的慢机冷启动）。
// 消费代次记入 rvReviewConsumedGen（上方监听去重锚），SW 送达 resolve 亦清标志——双保险
// 并存且零重复投递；清先行后启动（startReview 空队列 alert 前标志已焚，无重消费窗）。
// session 标志随扩展重载清空、送达/消费双路即焚，无跨会话残留面。
function rvConsumeReviewPending() {
  try {
    if (!(chrome.storage && chrome.storage.session)) return;
    chrome.storage.session.get('rvReviewPending').then((res) => {
      const gen = res && res.rvReviewPending;
      if (!gen) return;
      rvReviewConsumedGen = gen;
      chrome.storage.session.remove('rvReviewPending').catch(() => {});
      startReview();
    }).catch(() => {});
  } catch (_) {}
}

// —— R16 虚拟滚动事件绑定：页面滚动（rAF 节流，60fps 级）+ 视口尺寸变化 ——
let vScrollRaf = 0;
window.addEventListener('scroll', () => {
  if (!V.on || vScrollRaf) return;
  vScrollRaf = requestAnimationFrame(() => {
    vScrollRaf = 0;
    vPaint(false);
  });
}, { passive: true });
window.addEventListener('resize', () => { if (V.on) vPaint(true); }, { passive: true });

// —— R16 测试钩子（verify-r16-virtual.mjs 专用；不改任何既有行为）——
// isVirtual/virtualInfo：虚拟态与槽位/窗口状态；lastRenderMs/lastRefreshMs：耗时采样；
// rerender()：同步触发一次 renderList 并返回耗时（万词首屏性能断言用）；
// R19 srsLine(item)：FSRS 信息行文案（与复习卡 #review-srs 同一渲染函数 srsLineText）——
// 毕业词不进到期队列（srs.js isDue 锁定行为、UI 无法直接触达毕业卡），毕业分支经此钩子断言。
// R21 anchorInfo/slotRowIds：keepScroll 锚定补偿报告 + 当前槽位序词条 id 全列（verify-r21-panel 用）。
window.__spTest = {
  isVirtual: () => V.on,
  virtualInfo: () => ({
    on: V.on,
    slots: V.slots.length,
    rowSlots: V.slots.reduce((n, s) => (s.t === 'r' ? n + 1 : n), 0),
    headSlots: V.slots.reduce((n, s) => (s.t === 'h' ? n + 1 : n), 0),
    winStart: V.start,
    winEnd: V.end,
    domSlots: V.start >= 0 ? Math.max(0, V.end - V.start) : 0,
    totalH: Math.round(V.totalH),
    rowH: Math.round(V.rowH * 100) / 100,
    headH: Math.round(V.headH * 100) / 100,
    gap: V.gap,
  }),
  lastRenderMs: () => Math.round(V.lastRenderMs * 100) / 100,
  lastRefreshMs: () => Math.round(V.lastRefreshMs * 100) / 100,
  rerender: () => {
    const t0 = performance.now();
    renderList();
    return Math.round((performance.now() - t0) * 100) / 100;
  },
  srsLine: (item) => srsLineText(item),
  // R21：锚定补偿报告——最近一次 keepScroll 虚拟重渲 { ids, delta, applied, mode }
  // （mode：anchor=锚点词条落位 / successor=后继兜底 / pixel=回退像素位置；无虚拟重渲时 null）
  anchorInfo: () => (vAnchorLog ? JSON.parse(JSON.stringify(vAnchorLog)) : null),
  // R21：当前槽位序的词条 id 全列（测试侧据此取「某词条之前的 N 条」，任意分组模式口径一致）
  slotRowIds: () => V.slots.filter((s) => s.t === 'r').map((s) => s.x.id),
  // R37：matchArticle 纯函数直测钩子（verify-r37-article 用；不改任何既有行为）
  matchArticle: (entry, url, title) => matchArticle(entry, url, title),
  // R37：本页态三变量快照（mode/filter/tip）
  thisPageInfo: () => ({ mode: articleMode, filter: articleFilter ? { ...articleFilter } : null, tip: articleTip }),
  // R46：weekMondayStart 纯函数直测钩子（verify-r46-week 用；不改任何既有行为）
  weekMondayStart: (now) => weekMondayStart(now),
  // R46：weekArticleCount 纯函数直测钩子（N 篇口径：url 归一 + title 兜底并入 + 孤条不计篇）
  weekArticleCount: (rows) => weekArticleCount(rows),
  // R46：本周态变量快照（mode）
  weekInfo: () => ({ mode: weekMode }),
  // R47：spellEditDistance 纯函数直测钩子（verify-r47-near 用；含长度差>1 提前退出与非字符串防御，
  // 页面侧无法经 UI 触达这些分支，先例同 R37 matchArticle/R46 weekMondayStart）
  spellEditDistance: (a, b) => spellEditDistance(a, b),
  // R48：写失败可观测直测钩子（verify-r48-savefail 用——读 lib 的最后写失败记录；成功= null）
  lastVocabWriteError: () => getLastVocabWriteError(),
  // Phase 4：新功能直测钩子
  forecast14Days: (items, now) => forecast14Days(items, now),
  leechWords: (items) => leechWords(items),
  clozeMatchFor: (item) => clozeMatchFor(item),
  wordFamilyMatches: (item) => wordFamilyMatches(item),
  formatVideoTime: (u) => formatVideoTime(u),
  vHoverSize: () => V.hOver.size,
};
