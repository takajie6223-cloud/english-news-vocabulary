// 简化间隔重复：stage 0..4 → 1 / 2 / 4 / 7 / 15 天
// R14 FSRS-lite：引入 ease 因子（默认 2.5），间隔 = 阶段基准 × (ease / 2.5)。
// 评分微调 ease：again −0.20 / hard −0.10 / good ±0 / easy +0.10，夹取 [1.3, 3.0]。
// 记不牢的词间隔自动缩短、记得牢的自动拉长；ease=2.5 时与 1.12 旧行为逐字节一致，
// 旧数据无 ease 字段按 2.5 兼容（stage/毕业机制不变）。
const INTERVALS_MS = [
  1 * 24 * 3600 * 1000,
  2 * 24 * 3600 * 1000,
  4 * 24 * 3600 * 1000,
  7 * 24 * 3600 * 1000,
  15 * 24 * 3600 * 1000,
];

export const DEFAULT_EASE = 2.5;
const EASE_MIN = 1.3;
const EASE_MAX = 3.0;
const EASE_DELTA = { again: -0.2, hard: -0.1, good: 0, easy: 0.1 };
export const GRADE_HISTORY_MAX = 200; // R15：单词条评分历史上限（超出丢最旧）
const GRADES = ['again', 'hard', 'good', 'easy'];

function clampEase(e) {
  // 两位小数舍入：防 0.2 步进的浮点漂移（2.3-0.2=2.0999…→2.1），ease 演进确定可断言
  return Math.round(Math.min(EASE_MAX, Math.max(EASE_MIN, e)) * 100) / 100;
}

/** 词条当前 ease（旧数据无字段按 2.5 兼容）。 */
export function easeOf(item) {
  const e = Number(item && item.ease);
  return Number.isFinite(e) && e > 0 ? e : DEFAULT_EASE;
}

export function nextDue(stage, now = Date.now(), ease = DEFAULT_EASE, scale = 1) {
  const s = Math.max(0, Math.min(stage, INTERVALS_MS.length - 1));
  const f = (clampEase(Number(ease) || DEFAULT_EASE) / DEFAULT_EASE) * clampScale(scale);
  // 整日量化：间隔 = 基准天数 × ease 缩放后取整日（至少 1 天）。ease=2.5 且 scale=1 时与
  // 旧版 now + INTERVALS_MS[s] 逐字节一致；预览（previewInterval）与落账共用同一
  // 量化口径，保证「预览天数 × 1天 === dueAt − lastReviewAt」恒成立。
  const days = Math.max(1, Math.round((INTERVALS_MS[s] * f) / DAY_MS));
  return now + days * DAY_MS;
}

/** R17：用户间隔倍率（0.5–2.0，缺省 1 = 原速；非法值钳回该区间）。 */
export function clampScale(scale) {
  const v = Number(scale);
  if (!Number.isFinite(v) || v <= 0) return 1;
  return Math.min(2, Math.max(0.5, v));
}

/** grade: 'again' | 'hard' | 'good' | 'easy'
 *  毕业机制（1.4.35，与 service-worker 内 applyReview 保持同逻辑）：
 *  顶阶评 good / 接近顶阶评 easy → graduated=true 退出常规队列；again 打回第 0 阶。
 *  R14 FSRS-lite：ease 随评分微调并随词条持久化；**本次间隔按「评分前 ease」缩放**，
 *  评分 delta 只调整存储值、影响之后的间隔——ease=2.5 时间隔与 1.12 旧行为一致。
 *  R17：第 4 参 scale = 用户间隔倍率（设置键 fsrsIntervalScale，缺省 1）。 */
export function applyReview(item, grade, now = Date.now(), scale = 1) {
  const stage = Number(item.stage || 0);
  const MAX_STAGE = INTERVALS_MS.length - 1;
  let nextStage = stage;
  let lapses = item.lapses || 0;
  let graduated = !!item.graduated;
  let reviews = (item.reviews || 0) + 1;
  const ease0 = clampEase(easeOf(item)); // 评分前 ease：决定本次间隔
  const nextEase = clampEase(ease0 + (EASE_DELTA[grade] || 0)); // 存储 ease：影响下次
  // R15 复习记忆矩阵：gradeHistory 追加 {t, g}（上限 200 条，超出丢最旧；旧数据无字段自动兼容）
  const gradeHistory = Array.isArray(item.gradeHistory) ? item.gradeHistory.slice() : [];
  gradeHistory.push({ t: now, g: String(grade || 'good') });
  if (gradeHistory.length > GRADE_HISTORY_MAX) gradeHistory.splice(0, gradeHistory.length - GRADE_HISTORY_MAX);

  if (grade === 'again') {
    nextStage = 0;
    lapses += 1;
    graduated = false;
  } else if (grade === 'hard') {
    nextStage = Math.max(0, stage);
  } else if (grade === 'good') {
    nextStage = Math.min(stage + 1, MAX_STAGE);
    if (stage >= MAX_STAGE) graduated = true;
  } else if (grade === 'easy') {
    nextStage = Math.min(stage + 2, MAX_STAGE);
    if (stage >= MAX_STAGE - 1) graduated = true;
  }

  return {
    ...item,
    stage: nextStage,
    reviews,
    lapses,
    graduated,
    ease: nextEase,
    gradeHistory,
    // R25：again 打回时清除 Anki 推送记录（与 service-worker 内 applyReview 同签名镜像）；
    // 其他评分透传原值，无 ankiedAt 的词条输出 undefined（序列化时自动丢弃）。
    ankiedAt: grade === 'again' ? undefined : (item.ankiedAt || undefined),
    graduatedAt: graduated ? now : (item.graduatedAt || undefined),
    dueAt: nextDue(nextStage, now, ease0, scale),
    lastReviewAt: now,
  };
}

export function isDue(item, now = Date.now()) {
  if (item.graduated) return false;
  return !item.dueAt || item.dueAt <= now;
}

export function filterDue(list, now = Date.now()) {
  return list.filter((x) => isDue(x, now));
}

export function stageLabel(stage) {
  const labels = ['新词', '1天', '2天', '4天', '7天', '已掌握'];
  const s = Number(stage || 0);
  return labels[Math.min(s + 1, labels.length - 1)] || '新词';
}

// —— 1.6 R4 复习强化：以下为纯函数扩展，不改动上方既有导出的行为 ——

const DAY_MS = 24 * 3600 * 1000;

/** 1.6 R4：评分间隔预览（评分按钮小字提示用）。
 *  规则与 applyReview 逐条对齐：again→第0阶(1天)；hard 保留当前阶；
 *  good +1（顶阶毕业）；easy +2（stage≥MAX-1 时毕业）。
 *  R14 FSRS-lite：ease 可选（缺省 2.5）——预览天数与 applyReview 落账共用同一
 *  量化口径（基准天数 × 「评分前 ease」缩放、整日取整、至少 1 天），保证
 *  「预览天数 × 1天 === dueAt − lastReviewAt」恒成立；毕业判定不受 ease 影响。
 *  返回中文短文案：'1天'/'2天'/'4天'/'7天'/'15天'/'毕业'。 */
export function previewInterval(stage, grade, ease = DEFAULT_EASE, scale = 1) {
  const MAX_STAGE = INTERVALS_MS.length - 1;
  const s = Math.max(0, Math.min(Number(stage || 0), MAX_STAGE));
  const e0 = clampEase(Number(ease) || DEFAULT_EASE); // 与 applyReview 同口径：按评分前 ease
  const sc = clampScale(scale); // R17：用户间隔倍率与落账同口径
  const daysAt = (st) => Math.max(1, Math.round((INTERVALS_MS[Math.max(0, Math.min(st, MAX_STAGE))] / DAY_MS) * (e0 / DEFAULT_EASE) * sc));
  if (grade === 'again') return `${daysAt(0)}天`;
  if (grade === 'hard') return `${daysAt(s)}天`;
  if (grade === 'good') {
    if (s >= MAX_STAGE) return '毕业';
    return `${daysAt(Math.min(s + 1, MAX_STAGE))}天`;
  }
  if (grade === 'easy') {
    if (s >= MAX_STAGE - 1) return '毕业';
    return `${daysAt(Math.min(s + 2, MAX_STAGE))}天`;
  }
  return `${daysAt(s)}天`;
}

/** 1.6 R4：连续学习天数。按 updatedAt / createdAt / lastReviewAt / gradeHistory[].t 的自然日去重，
 *  从今天往回数连续天数；今天还没学不打断连续（从昨天起算），昨天也没有记录则返回 0。 */
export function streakDays(list, now = Date.now()) {
  try {
    const dayKey = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const days = new Set();
    const addTs = (raw) => {
      const ts = Number(raw || 0);
      if (!Number.isFinite(ts) || ts <= 0) return;
      days.add(dayKey(new Date(ts)));
    };
    for (const x of list || []) {
      if (!x || typeof x !== 'object') continue;
      addTs(x.updatedAt || x.createdAt);
      addTs(x.lastReviewAt);
      if (Array.isArray(x.gradeHistory)) {
        for (const ev of x.gradeHistory) {
          if (ev && ev.t) addTs(ev.t);
        }
      }
    }
    const cur = new Date(now);
    const cursor = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate());
    if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1); // 今天未学不打断，从昨天起算
    let streak = 0;
    while (days.has(dayKey(cursor))) {
      streak += 1;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  } catch (_) {
    return 0;
  }
}

// —— 1.10 R10 学习概览：阶段分布（纯函数，供侧栏「阶段分布条」使用） ——

/** R10：生词本阶段分布。
 *  口径：graduated===true 的词条单列「已毕业」桶（毕业词已退出常规队列，不看 stage）；
 *  其余按 stage 0..4 分桶（stage 缺省按 0、越界钳到 0..4）。
 *  返回定长 6 段数组（未毕业 stage0→stage4 + 已毕业），段序与侧栏 OV_DIST_LABELS 一一对应：
 *  [{stage:0,graduated:false,count},…,{stage:4,graduated:false,count},{stage:4,graduated:true,count}]
 *  不修改入参；空列表/非数组返回全 0 段。 */
export function stageDistribution(list) {
  const MAX_STAGE = INTERVALS_MS.length - 1;
  const buckets = [];
  for (let s = 0; s <= MAX_STAGE; s += 1) buckets.push({ stage: s, graduated: false, count: 0 });
  buckets.push({ stage: MAX_STAGE, graduated: true, count: 0 });
  try {
    for (const x of list || []) {
      if (!x) continue;
      const s = Math.max(0, Math.min(Number(x.stage || 0), MAX_STAGE));
      buckets[x.graduated === true ? buckets.length - 1 : s].count += 1;
    }
  } catch (_) {}
  return buckets;
}

/** R15 复习记忆矩阵：评分历史分布（again/hard/good/easy 历史累计）。
 *  口径：聚合全表各词条 gradeHistory（[{t, g}]，g 为四档评分；非法 g 忽略），
 *  返回 [{grade:'again',count},…,{grade:'easy',count}] 固定四段（旧→新段序固定）。
 *  旧数据无 gradeHistory 字段不报错；不修改入参。供侧栏概览「复习结果分布」使用。 */
export function gradeDistribution(list) {
  const out = GRADES.map((g) => ({ grade: g, count: 0 }));
  try {
    for (const x of list || []) {
      const h = x && x.gradeHistory;
      if (!Array.isArray(h)) continue;
      for (const ev of h) {
        if (!ev) continue;
        const i = GRADES.indexOf(String(ev.g || ''));
        if (i >= 0) out[i].count += 1;
      }
    }
  } catch (_) {}
  return out;
}

/** 1.6 R4：最近 N 天每日新增计数数组（旧→新），按 createdAt 自然日统计。
 *  供侧栏「学习概览」7 天迷你条形图使用；越界（更早/未来）的记录不计入。 */
export function dailyCounts(list, days = 7, now = Date.now()) {
  const n = Math.max(1, Number(days) || 7);
  const out = new Array(n).fill(0);
  try {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (n - 1));
    const startMs = start.getTime();
    for (const x of list || []) {
      const ts = Number((x && x.createdAt) || 0);
      if (!ts) continue;
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      const idx = Math.round((d.getTime() - startMs) / DAY_MS);
      if (idx >= 0 && idx < n) out[idx] += 1;
    }
  } catch (_) {}
  return out;
}

// =====================================================================================
// —— R35 每日新词上限（纯函数段，不动上方既有导出；sidepanel buildDueQueue 消费）——
// 口径：队列侧「新词」= reviews===0 且 !graduated（从未评分、未毕业）；「今日已学新词数」
// 按「首次评分时间在今日（本地时区自然日）」计——评分落账后 reviews>0，故以 gradeHistory[0].t
// （applyReview 顺序 push，[0] 即首评）或旧数据无 gradeHistory 时回退 lastReviewAt 判定，
// 毕业（graduated=true）词不计。limit 生效时到期队列里新词只放行 max(0, limit - learnedToday) 个。
// =====================================================================================

/** R35：今日已学新词数。
 *  一条词条计入当且仅当：未毕业（graduated 非 true）且「首次评分时间」落在今日（与 now 同一
 *  本地时区自然日）。首次评分时间：gradeHistory 为非空数组取 gradeHistory[0].t（首评）；
 *  无 gradeHistory 的旧数据回退 lastReviewAt；两者皆无（从未评分的新词）不计入。
 *  防御式：list 非数组/条目非法/时间非法一律跳过，空表返回 0。 */
export function countLearnedNewToday(list, now = Date.now()) {
  try {
    if (!Array.isArray(list)) return 0;
    const d = new Date(now);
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
  } catch (_) {
    return 0;
  }
}

/** R35：把每日新词上限应用到到期队列。
 *  limit 非正数或非有限值 → 原样返回同一引用（逐字节同旧路径，零行为变化）；
 *  否则返回新数组（不改入参）：新词（reviews===0 且 !graduated）在队列中按序（调用方已按
 *  dueAt 升序排好）只保留前 max(0, limit - learnedToday) 个，其余新词剔除；
 *  非新词（reviews>0，含 again 打回的旧词）全部保留不受限。 */
export function applyDailyNewLimit(queue, limit, learnedToday, now = Date.now()) {
  const lim = Number(limit);
  if (!Number.isFinite(lim) || lim <= 0) return queue; // 0=不限/非法值：原引用原样返回
  const q = Array.isArray(queue) ? queue : [];
  const allow = Math.max(0, Math.floor(lim) - Math.floor(Number(learnedToday) || 0));
  const out = [];
  let newLeft = allow;
  for (const x of q) {
    const isNew = !!x && typeof x === 'object' && !x.graduated && !(Number(x.reviews) > 0);
    if (isNew) {
      if (newLeft <= 0) continue; // 超限新词剔除
      newLeft -= 1;
    }
    out.push(x);
  }
  return out;
}

// =====================================================================================
// —— R36 例句填空（纯函数段，不动上方既有导出；sidepanel 复习卡填空态消费）——
// 口径：word 在 sentence 中大小写不敏感、词边界匹配地替换为 '____'（4 个下划线）；
// 词边界=匹配段前后紧邻字符若是字母/数字/'/- 之一则视为词内、不算完整词出现（"cat" 不切
// "category"/"concat"/"cat's"/"well-known 里的 known"）；找不到完整词出现（或入参非法）
// 返回 null，作为调用方回退既有卡形态的信号。v1 严格原词出现才出题：不做词形容差
// （went→go 这类变形不挖空，属后续轮）。
// =====================================================================================

/** R36：把 sentence 中的 word 挖空为 '____'（例句填空题面）。
 *  - 大小写不敏感；句中多次出现全部替换；
 *  - 词边界匹配：匹配段前/后紧邻字符是 [0-9A-Za-z'-] 视为词内不替换（' 与 - 属英文词内字符）；
 *  - 找不到完整词出现 → null（调用方回退非填空形态）；正则特殊字符（如 c++）按字面匹配；
 *  - 防御式：非字符串入参 / trim 后空 word → null；不修改入参。 */
export function makeCloze(sentence, word) {
  try {
    if (typeof sentence !== 'string' || typeof word !== 'string') return null;
    const w = word.trim();
    if (!w) return null;
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![0-9A-Za-z'-])${esc}(?![0-9A-Za-z'-])`, 'gi');
    let n = 0;
    const out = sentence.replace(re, () => { n += 1; return '____'; });
    return n > 0 ? out : null;
  } catch (_) {
    return null;
  }
}

// =====================================================================================
// —— R39 收藏/复习周趋势（纯函数段，不动上方既有导出；sidepanel 概览 #ov-trend 消费）——
// 口径：按本地时区自然周（周一起算）聚合最近 N 周（含当前周），旧→新定长返回。
// 周界处理与 dailyCounts/streakDays 同款本地时区自然日口径（周一 0 点 = 周界）：
//  - saved = 该周 createdAt 落入的词条数（与概览「今日新收」同按收藏时间视角）；
//  - reviewed = 该周 gradeHistory 各事件 t 落入的次数之和（R15 口径；旧数据无 gradeHistory
//    字段不报错计 0，事件缺 t / 非法 t 跳过）；
//  - start = 该周周一 0 点本地时间戳（含当前周在内往回推 N-1 周，DST 用本地日历 setDate
//    步进，不按毫秒直减，避免夏令时漂移出非 0 点边界）。
// 防御式：list 非数组 / 条目非法 / 时间非法一律跳过；weeks 非法回退 8（钳 1..260）；
// now 非法回退 Date.now()；空表/全越界返回全 0 定长数组。不修改入参。
// =====================================================================================

const R39_WEEK_MS = 7 * DAY_MS;

/** R39：时间戳所在自然周的周一 0 点（本地时区）。 */
function r39MondayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // getDay() 0=周日 → 回退到本周一
  return d.getTime();
}

/** R39：时间戳的「本地时区天数序号」（1970-01-01 本地日起算的整数天）。
 *  供周桶下标运算用：每事件仅 1 次 Date 分配（比 setHours/setDate 变异路径快 ~3 倍，
 *  万词×200 历史 worst-case 从 ~330ms 降到 ~110ms）。无夏令时时区（含国内）为精确整除；
 *  DST 时区在切换日凌晨 1 小时窗口内与 setHours 口径可能有 ±1h 偏差，仅影响跨周界
 *  极端瞬间（与 dailyCounts/streakDays 的本地时区口径同族近似）。 */
function r39LocalDays(ts) {
  return Math.floor((ts - new Date(ts).getTimezoneOffset() * 60000) / DAY_MS);
}

/** R39：最近 N 周收藏/复习趋势。
 *  返回定长 N 数组（旧→新）[{ start, saved, reviewed }]：
 *  start=该周周一 0 点本地时间戳；saved=该周 createdAt 落入的词条数；
 *  reviewed=该周 gradeHistory 各事件 t 落入的次数之和（旧数据无 gradeHistory 不报错计 0）。
 *  窗口外（早于最旧一周 / 晚于当前周的未来时间戳）一律不计。防御式见上方段注释。 */
export function weeklyTrend(list, weeks = 8, now = Date.now()) {
  const w = Math.floor(Number(weeks));
  const n = Number.isFinite(w) && w >= 1 ? Math.min(w, 260) : 8;
  const base = Number(now);
  const at = Number.isFinite(base) && base > 0 ? base : Date.now();
  const out = [];
  try {
    // 各周周一 0 点锚点：从本周一按本地日历 setDate 步进（免疫 DST 毫秒漂移；仅 ≤n 次，非热点）
    const anchors = [];
    const cur = new Date(r39MondayStart(at));
    for (let i = n - 1; i >= 0; i -= 1) {
      const d = new Date(cur);
      d.setDate(d.getDate() - 7 * i);
      anchors.push(d.getTime());
    }
    for (const a of anchors) out.push({ start: a, saved: 0, reviewed: 0 });
    // 事件分桶走「本地天序号」整数运算：idx = floor((当天 - 首锚周一) / 7)，
    // 周日 23:59:59.999 与周一 00:00:00.000 天序号恰好差 1，边界精确（非 DST 时区）
    const firstDay = r39LocalDays(anchors[0]);
    const idxOf = (ts) => {
      const i = Math.floor((r39LocalDays(ts) - firstDay) / 7);
      return i >= 0 && i < n ? i : -1; // 窗口外（越旧/未来周）不计
    };
    for (const x of Array.isArray(list) ? list : []) {
      if (!x || typeof x !== 'object') continue;
      const created = Number(x.createdAt || 0);
      if (Number.isFinite(created) && created > 0) {
        const i = idxOf(created);
        if (i >= 0) out[i].saved += 1;
      }
      const h = Array.isArray(x.gradeHistory) ? x.gradeHistory : null;
      if (!h) continue;
      for (const ev of h) {
        const t = Number(ev && ev.t);
        if (!Number.isFinite(t) || t <= 0) continue;
        const i = idxOf(t);
        if (i >= 0) out[i].reviewed += 1;
      }
    }
  } catch (_) {
    // 防御：任何异常保留已累计部分（anchors 恒有效，start 列不受影响）
  }
  return out;
}

// =====================================================================================
// —— R40 复习优先（纯函数段，不动上方既有导出；sidepanel buildDueQueue 排序层消费）——
// 口径（主控定稿 v2，替代初版「逾期天数降序」方案）：buildDueQueue 上游本就 dueAt 升序——
// 而「逾期天数降序」对已排序输入恒等价于 dueAt 升序（数学对偶，初版套件 A10 断言实证），
// 在真实链路上无可观察效果。本开关的真正价值在**分段**：on=true 时到期复习词（reviews>0，
// 先还旧账）全部排在从未学过的新词（reviews===0）之前，段内保持输入相对序（上游已 dueAt
// 升序，段内即 dueAt 升序）；稳定分区返回新数组（不改入参、元素引用不变）。on 非 true →
// 原引用返回（buildDueQueue 默认关路径逐字节同 v1.39，零迁移）。链序：filterDue+sort →
// 复习优先分区（排序层）→ reviewFilterIds → dailyLimit（过滤层），排序先于过滤。
// =====================================================================================

/** R40：复习优先分区（到期复习词先于新词）。
 *  - on 非 true（含 false/undefined/0/1/'yes' 等一切非严格 true 值）→ 原引用原样返回；
 *  - on=true → 稳定分区新数组（不改入参、元素引用不变）：reviews>0 的词条在前、
 *    reviews 缺失或 0（新词）在后，两段各自保持输入相对次序；
 *  - 防御式：queue 非数组按 [] 处理；空数组返回 []。 */
export function applyOverduePriority(queue, on) {
  if (on !== true) return queue; // 默认关/非法值：原引用原样返回（逐字节同旧路径）
  const q = Array.isArray(queue) ? queue : [];
  const due = [];
  const fresh = [];
  for (const it of q) {
    if (it && Number(it.reviews || 0) === 0) fresh.push(it);
    else due.push(it);
  }
  return due.concat(fresh);
}

// =====================================================================================
// —— R42 词形变化等价判定（纯函数段，不动上方既有导出；sidepanel 拼写/填空 Enter 提交判定消费）——
// 背景：收藏的词是原形（go），句子里遇到/心里记的常是屈折形（went/studies）——拼对了屈折形
// 不该判 ✗（背单词「更记得住」的打磨点）。口径：等价集 = 原词 + 该词的变形家族；family 由调用方
// 传入（sidepanel 侧加载 data/inflection.json，本函数只做「归一 + 去重 + 防御」，不感知数据源）；
// 判定时输入与等价集任一成员 trim+大小写不敏感相等即通过：精确命中原词=旧口径（文案不变），
// 命中变体=新增放行。变体匹配只用于「判对」，不用于挖空生成（makeCloze 仍按原词出题，
// 句子里的原词是 what it is，见上方 R36 段）。等价集为空（无 family）时调用方回落精确判定，
// 行为与 v1.41 逐字节一致。
// =====================================================================================

/** R42：构造拼写等价集（去重归一）。
 *  - 返回 lowercase+trim 归一数组，首元素恒为 normalize(word)（原词优先、原词不重复入列）；
 *  - family 非数组 / 空数组 → 仅 [normalize(word)]（调用方精确判定回落，零行为变化）；
 *  - word 非字符串 / trim 后空 → []（空等价集，调用方同样回落精确判定且不会误放行空输入）；
 *  - family 成员非法（非字符串 / trim 后空）跳过；重复成员（含与原词重复的）只保留首个；
 *  - 多词短语按字符序同样归一（含空格照算）；
 *  - 不修改入参；防御式兜底（任何异常返回 []）。 */
export function buildSpellVariants(word, family) {
  const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
  const base = norm(word);
  if (!base) return []; // 非法/空 word：空等价集（调用方回落精确判定）
  const out = [base];
  try {
    if (Array.isArray(family)) {
      for (const f of family) {
        const n = norm(f);
        if (n && out.indexOf(n) < 0) out.push(n);
      }
    }
  } catch (_) {
    // 防御：family 疑似正常但遍历异常（Proxy/原型篡改等极端环境）——保留已归一前缀
  }
  return out;
}

// =====================================================================================
// —— R46 本周锚点（纯函数段，不动上方既有导出；sidepanel「本周」视图过滤与汇总头消费）——
// 口径与 R39 weeklyTrend 的周界完全同源（内部直接复用 r39MondayStart）：返回「本周一
// 00:00 本地时区」的毫秒值。「本周收藏」= createdAt >= weekMondayStart()（周一起算、
// 到当前时刻）；DST 免疫与 r39MondayStart 相同（本地日历 setHours/setDate 步进）。
// 本文件本轮仅此一个追加导出，任何既有函数行为零改动。
// =====================================================================================

/** R46：本周一 0 点（本地时区）毫秒值——「本周」视图的收藏时间锚点（与 R39 weeklyTrend 周界同源）。
 *  防御式：now 非法（非有限数 / ≤0）回退 Date.now()，与 weeklyTrend 的 now 防御同口径。 */
export function weekMondayStart(now = Date.now()) {
  const base = Number(now);
  return r39MondayStart(Number.isFinite(base) && base > 0 ? base : Date.now());
}
