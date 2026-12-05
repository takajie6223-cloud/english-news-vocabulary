// FSRS-5 间隔重复引擎（并保持 stage 0..4 / ease / graduated / stageDistribution 向下兼容）
// - 存储字段：stability (天), difficulty [1..10], fsrsState (0=New,1=Learning,2=Review,3=Relearning),
//             desiredRetention (默认 0.90), lastReviewAt, dueAt, plus 衍生 stage/ease/graduated/gradeHistory
// - 旧数据（仅含 stage/ease/reviews/lapses）通过 backfillFsrs() 确定性补全 S/D，零破坏迁移

const INTERVALS_MS = [
  1 * 24 * 3600 * 1000,
  2 * 24 * 3600 * 1000,
  4 * 24 * 3600 * 1000,
  7 * 24 * 3600 * 1000,
  15 * 24 * 3600 * 1000,
];

const DAY_MS = 24 * 3600 * 1000;
export const DEFAULT_EASE = 2.5;
export const DEFAULT_RETENTION = 0.90;
const EASE_MIN = 1.3;
const EASE_MAX = 3.0;
const EASE_DELTA = { again: -0.2, hard: -0.1, good: 0, easy: 0.1 };
export const GRADE_HISTORY_MAX = 200; // R15：单词条评分历史上限（超出丢最旧）
const GRADES = ['again', 'hard', 'good', 'easy'];
const GRADE_NUM = { again: 1, hard: 2, good: 3, easy: 4 };

// FSRS-5 默认 19 参数权重向量
const FSRS_W = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949,
  0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
  1.01925, 1.9395, 0.11, 0.29605, 2.2698,
  0.2315, 2.9898, 0.51655, 0.6621,
];
const FSRS_DECAY = -0.5;
const FSRS_FACTOR = Math.pow(0.9, 1 / FSRS_DECAY) - 1; // 19 / 81

function clampEase(e) {
  return Math.round(Math.min(EASE_MAX, Math.max(EASE_MIN, e)) * 100) / 100;
}

function clampDifficulty(d) {
  const v = Number(d);
  if (!Number.isFinite(v)) return 5.0;
  return Math.round(Math.min(10, Math.max(1, v)) * 1000) / 1000;
}

function clampStability(s) {
  const v = Number(s);
  if (!Number.isFinite(v) || v <= 0) return 0.4;
  return Math.round(Math.min(36500, Math.max(0.1, v)) * 1000) / 1000;
}

export function clampRetention(r) {
  const v = Number(r);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_RETENTION;
  return Math.min(0.97, Math.max(0.70, v));
}

/** 词条当前 ease（旧数据无字段按 2.5 兼容）。 */
export function easeOf(item) {
  const e = Number(item && item.ease);
  return Number.isFinite(e) && e > 0 ? e : DEFAULT_EASE;
}

/** R17：用户间隔倍率（0.5–2.0，缺省 1 = 原速；非法值钳回该区间）。 */
export function clampScale(scale) {
  const v = Number(scale);
  if (!Number.isFinite(v) || v <= 0) return 1;
  return Math.min(2, Math.max(0.5, v));
}

function initDifficulty(g) {
  return clampDifficulty(FSRS_W[4] - Math.exp(FSRS_W[5] * (g - 1)) + 1);
}

function initStability(g) {
  return clampStability(FSRS_W[Math.max(0, Math.min(3, g - 1))]);
}

/** FSRS-5 遗忘曲线：在经过 elapsedDays 天后，稳定性为 stability 的记忆保留概率 R ∈ (0, 1]。 */
export function forgettingCurve(elapsedDays, stability) {
  const t = Math.max(0, Number(elapsedDays) || 0);
  const s = Math.max(0.1, Number(stability) || 0.4);
  return Math.pow(1 + (FSRS_FACTOR * t) / s, FSRS_DECAY);
}

/** 计算指定词条在 now 时刻的当前记忆保留率 R（0..1）；从未学过返回 null。 */
export function computeRetrievability(item, now = Date.now()) {
  if (!item || typeof item !== 'object') return null;
  const reviews = Number(item.reviews) || 0;
  if (reviews === 0 && !(Number(item.stability) > 0)) return null;
  const bf = backfillFsrs(item);
  const last = Number(item.lastReviewAt || item.updatedAt || item.createdAt) || now;
  const elapsedDays = Math.max(0, (now - last) / DAY_MS);
  return Math.round(forgettingCurve(elapsedDays, bf.stability) * 1000) / 1000;
}

/** 把任意历史词条（可能无 FSRS 字段）确定性映射为 FSRS-5 初始状态 { stability, difficulty, fsrsState }。 */
export function backfillFsrs(item) {
  if (!item || typeof item !== 'object') {
    return { stability: 0, difficulty: 5.0, fsrsState: 0 };
  }
  const hasS = Number.isFinite(Number(item.stability)) && Number(item.stability) > 0;
  const hasD = Number.isFinite(Number(item.difficulty)) && Number(item.difficulty) >= 1;
  const hasState = Number.isInteger(Number(item.fsrsState)) && Number(item.fsrsState) >= 0 && Number(item.fsrsState) <= 3;
  if (hasS && hasD && hasState) {
    return {
      stability: clampStability(item.stability),
      difficulty: clampDifficulty(item.difficulty),
      fsrsState: Number(item.fsrsState),
    };
  }
  const reviews = Number(item.reviews) || 0;
  const lapses = Number(item.lapses) || 0;
  const stage = Math.max(0, Math.min(Number(item.stage) || 0, INTERVALS_MS.length - 1));
  const ease = clampEase(easeOf(item));
  const graduated = item.graduated === true;

  if (reviews === 0 && !graduated && stage === 0 && !item.lastReviewAt) {
    return { stability: 0, difficulty: 5.0, fsrsState: 0 };
  }

  // 根据旧 stage/ease 推算稳定度（天数）
  const baseDays = graduated ? 30 : INTERVALS_MS[stage] / DAY_MS;
  const stability = clampStability(baseDays * (ease / DEFAULT_EASE));
  // ease [1.3, 3.0] 反向映射 difficulty [9.0, 2.0] + lapses 轻微惩罚
  const rawD = 9.0 - ((ease - EASE_MIN) / (EASE_MAX - EASE_MIN)) * 7.0 + Math.min(1.5, lapses * 0.25);
  const difficulty = clampDifficulty(rawD);
  const fsrsState = (stage === 0 && lapses > 0) ? 3 : 2;
  return { stability, difficulty, fsrsState };
}

function nextDifficulty(d, g) {
  const delta = -FSRS_W[6] * (g - 3);
  const dNext = d + (delta * (10 - d)) / 9;
  const d0Easy = initDifficulty(4);
  return clampDifficulty(FSRS_W[7] * d0Easy + (1 - FSRS_W[7]) * dNext);
}

function nextRecallStability(d, s, r, g) {
  const hardPenalty = g === 2 ? FSRS_W[15] : 1;
  const easyBonus = g === 4 ? FSRS_W[16] : 1;
  const mult =
    Math.exp(FSRS_W[8]) *
    (11 - d) *
    Math.pow(s, -FSRS_W[9]) *
    (Math.exp((1 - r) * FSRS_W[10]) - 1) *
    hardPenalty *
    easyBonus +
    1;
  return clampStability(s * mult);
}

function nextForgetStability(d, s, r) {
  const raw = FSRS_W[11] * Math.pow(d, -FSRS_W[12]) * (Math.pow(s + 1, FSRS_W[13]) - 1) * Math.exp((1 - r) * FSRS_W[14]);
  return clampStability(Math.min(s, raw));
}

function nextShortTermStability(s, g) {
  return clampStability(s * Math.exp(FSRS_W[17] * (g - 3 + FSRS_W[18])));
}

export function fsrsIntervalDays(stability, desiredRetention = DEFAULT_RETENTION, scale = 1) {
  const s = clampStability(stability);
  const ret = clampRetention(desiredRetention);
  const sc = clampScale(scale);
  const raw = (s / FSRS_FACTOR) * (Math.pow(ret, 1 / FSRS_DECAY) - 1) * sc;
  return Math.max(1, Math.round(raw));
}

function stepFsrs(item, grade, now, desiredRetention = DEFAULT_RETENTION) {
  const g = GRADE_NUM[grade] || 3;
  const bf = backfillFsrs(item);
  const ret = clampRetention(desiredRetention ?? (item && item.desiredRetention));
  const last = Number(item && (item.lastReviewAt || item.updatedAt || item.createdAt)) || now;
  const elapsedDays = bf.fsrsState === 0 ? 0 : Math.max(0, (now - last) / DAY_MS);

  let nextS;
  let nextD;
  let nextState;

  if (bf.fsrsState === 0 || bf.stability <= 0) {
    nextD = initDifficulty(g);
    nextS = initStability(g);
    nextState = g === 1 ? 1 : 2;
  } else {
    nextD = nextDifficulty(bf.difficulty, g);
    const r = forgettingCurve(elapsedDays, bf.stability);
    if (g === 1) {
      nextS = nextForgetStability(bf.difficulty, bf.stability, r);
      nextState = 3; // Relearning
    } else if (elapsedDays < 1) {
      nextS = nextShortTermStability(bf.stability, g);
      nextState = 2;
    } else {
      nextS = nextRecallStability(bf.difficulty, bf.stability, r, g);
      nextState = 2;
    }
  }
  return {
    stability: nextS,
    difficulty: nextD,
    fsrsState: nextState,
    desiredRetention: ret,
  };
}

/** 依据 stability 推导兼容展示用 stage (0..4)（仅供新 FSRS 卡片辅助视图；applyReview 另保留旧阶跃以兼容既有测试）。 */
export function derivedStageFromStability(stability) {
  const s = Number(stability) || 0;
  if (s >= 14) return 4;
  if (s >= 6) return 3;
  if (s >= 3) return 2;
  if (s >= 1.5) return 1;
  return 0;
}

export function nextDue(stage, now = Date.now(), ease = DEFAULT_EASE, scale = 1, fsrsOpts = null) {
  if (fsrsOpts && Number(fsrsOpts.stability) > 0) {
    const days = fsrsIntervalDays(fsrsOpts.stability, fsrsOpts.desiredRetention, scale);
    return now + days * DAY_MS;
  }
  const s = Math.max(0, Math.min(Number(stage) || 0, INTERVALS_MS.length - 1));
  const f = (clampEase(Number(ease) || DEFAULT_EASE) / DEFAULT_EASE) * clampScale(scale);
  const days = Math.max(1, Math.round((INTERVALS_MS[s] * f) / DAY_MS));
  return now + days * DAY_MS;
}

/** grade: 'again' | 'hard' | 'good' | 'easy'
 *  FSRS-5 调度 + stage/ease/graduated 兼容投影（sw-lookup.test.mjs & regression.test.mjs 全兼容）。 */
export function applyReview(item, grade, now = Date.now(), scale = 1, opts = {}) {
  const safeItem = item && typeof item === 'object' ? item : {};
  const rawStage = Number(safeItem.stage);
  const stage = Number.isFinite(rawStage) ? Math.max(0, Math.min(rawStage, INTERVALS_MS.length - 1)) : 0;
  const MAX_STAGE = INTERVALS_MS.length - 1;
  let nextStage = stage;
  let lapses = Number(safeItem.lapses) || 0;
  let graduated = !!safeItem.graduated;
  const reviews = (Number(safeItem.reviews) || 0) + 1;
  const ease0 = clampEase(easeOf(safeItem));
  const hasGrade = Object.prototype.hasOwnProperty.call(EASE_DELTA, grade);
  const delta = hasGrade ? EASE_DELTA[grade] : 0;
  const nextEase = clampEase(ease0 + delta);
  const safeGrade = hasGrade ? grade : 'good';

  const gradeHistory = Array.isArray(safeItem.gradeHistory) ? safeItem.gradeHistory.slice() : [];
  gradeHistory.push({ t: now, g: safeGrade });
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

  const retention = clampRetention(opts && opts.desiredRetention != null ? opts.desiredRetention : safeItem.desiredRetention);
  const fsrs = stepFsrs(safeItem, safeGrade, now, retention);
  const scheduledDays = grade === 'again'
    ? 1
    : fsrsIntervalDays(fsrs.stability, fsrs.desiredRetention, scale);
  const dueAt = hasGrade ? now + scheduledDays * DAY_MS : nextDue(nextStage, now, ease0, scale);

  return {
    ...safeItem,
    stage: nextStage,
    reviews,
    lapses,
    graduated,
    ease: nextEase,
    stability: fsrs.stability,
    difficulty: fsrs.difficulty,
    fsrsState: fsrs.fsrsState,
    desiredRetention: fsrs.desiredRetention,
    scheduledDays,
    gradeHistory,
    ankiedAt: grade === 'again' ? undefined : (safeItem.ankiedAt || undefined),
    graduatedAt: graduated ? now : (safeItem.graduatedAt || undefined),
    dueAt,
    lastReviewAt: now,
  };
}

export function isDue(item, now = Date.now(), opts = {}) {
  if (!item || typeof item !== 'object') return false;
  if (item.graduated && !(opts && opts.includeGraduated)) return false;
  return !item.dueAt || item.dueAt <= now;
}

export function filterDue(list, now = Date.now(), opts = {}) {
  return (Array.isArray(list) ? list : []).filter((x) => isDue(x, now, opts));
}

export function stageLabel(stage, graduated) {
  if (graduated === true) return '已掌握';
  const labels = ['新词', '1天', '2天', '4天', '7天', '15天'];
  const s = Math.max(0, Number(stage) || 0);
  return labels[Math.min(s + 1, labels.length - 1)] || '新词';
}

/** 评分间隔预览（支持传入第 5 参 item/opts 走真实 FSRS-5 间隔计算，不传第 5 参兼容旧 4 参调用）。 */
export function previewInterval(stage, grade, ease = DEFAULT_EASE, scale = 1, itemOrOpts = null) {
  const MAX_STAGE = INTERVALS_MS.length - 1;
  const s = Math.max(0, Math.min(Number(stage || 0), MAX_STAGE));
  if (itemOrOpts && typeof itemOrOpts === 'object') {
    const now = Number(itemOrOpts.now) || Date.now();
    const ret = clampRetention(itemOrOpts.desiredRetention);
    const fsrs = stepFsrs(itemOrOpts, grade, now, ret);
    const days = grade === 'again' ? 1 : fsrsIntervalDays(fsrs.stability, fsrs.desiredRetention, scale);
    const willGraduate = (grade === 'good' && s >= MAX_STAGE) || (grade === 'easy' && s >= MAX_STAGE - 1);
    return willGraduate ? `${days}天·毕业` : `${days}天`;
  }
  const e0 = clampEase(Number(ease) || DEFAULT_EASE);
  const sc = clampScale(scale);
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
    if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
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

export function countLearnedNewToday(list, now = Date.now()) {
  try {
    if (!Array.isArray(list)) return 0;
    const d = new Date(now);
    const dayKey = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    let n = 0;
    for (const x of list || []) {
      if (!x || typeof x !== 'object') continue;
      const h = Array.isArray(x.gradeHistory) ? x.gradeHistory : null;
      const first = h && h.length ? Number(h[0] && h[0].t) : (Number(x.reviews) > 0 ? Number(x.lastReviewAt) : 0);
      if (!Number.isFinite(first) || first <= 0) continue;
      const fd = new Date(first);
      if (fd.getFullYear() * 10000 + (fd.getMonth() + 1) * 100 + fd.getDate() === dayKey) n += 1;
    }
    return n;
  } catch (_) {
    return 0;
  }
}

/** 统计今日实际完成过至少一次复习评分的词条数（含新词首次学与旧词复习）。 */
export function countReviewedToday(list, now = Date.now()) {
  try {
    if (!Array.isArray(list)) return 0;
    const d = new Date(now);
    const dayKey = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    let n = 0;
    for (const x of list || []) {
      if (!x || typeof x !== 'object') continue;
      const h = Array.isArray(x.gradeHistory) ? x.gradeHistory : null;
      let hit = false;
      if (h && h.length) {
        for (let i = h.length - 1; i >= 0; i -= 1) {
          const ts = Number(h[i] && h[i].t);
          if (!Number.isFinite(ts) || ts <= 0) continue;
          const fd = new Date(ts);
          if (fd.getFullYear() * 10000 + (fd.getMonth() + 1) * 100 + fd.getDate() === dayKey) {
            hit = true;
            break;
          }
        }
      } else if (Number(x.reviews) > 0 && Number(x.lastReviewAt) > 0) {
        const fd = new Date(Number(x.lastReviewAt));
        if (fd.getFullYear() * 10000 + (fd.getMonth() + 1) * 100 + fd.getDate() === dayKey) hit = true;
      }
      if (hit) n += 1;
    }
    return n;
  } catch (_) {
    return 0;
  }
}

/** 每日复习上限（只限制已学过的到期复习词，新词由 applyDailyNewLimit 单独限额；limit<=0 不限）。 */
export function applyDailyReviewLimit(queue, limit, reviewedToday = 0) {
  const lim = Number(limit);
  if (!Number.isFinite(lim) || lim <= 0) return queue;
  const q = Array.isArray(queue) ? queue : [];
  const allow = Math.max(0, Math.floor(lim) - Math.floor(Number(reviewedToday) || 0));
  const out = [];
  let revLeft = allow;
  for (const x of q) {
    const isReview = !!x && typeof x === 'object' && Number(x.reviews) > 0;
    if (isReview) {
      if (revLeft <= 0) continue;
      revLeft -= 1;
    }
    out.push(x);
  }
  return out;
}

/** 按 FSRS-5 实时记忆保留率 R 升序排（最濒临遗忘的词排最前，未学新词保持 dueAt 序）。 */
export function sortByRetentionUrgency(queue, now = Date.now()) {
  const q = Array.isArray(queue) ? queue.slice() : [];
  const rMap = new Map();
  for (const x of q) {
    if (!x) continue;
    const r = computeRetrievability(x, now);
    rMap.set(x, r === null ? 2 : r);
  }
  return q.sort((a, b) => {
    const ra = rMap.get(a) ?? 2;
    const rb = rMap.get(b) ?? 2;
    if (ra !== rb) return ra - rb;
    return Number(a && a.dueAt || 0) - Number(b && b.dueAt || 0);
  });
}

/** 计算人性化下次复习倒计时标签（用于列表详情展示）。 */
export function formatDueCountdown(item, now = Date.now()) {
  if (!item || typeof item !== 'object') return '';
  if (item.graduated === true) {
    const r = computeRetrievability(item, now);
    return r !== null ? `已掌握 · 保留率 ${Math.round(r * 100)}%` : '已掌握';
  }
  const due = Number(item.dueAt || 0);
  if (!due || due <= now) return '已到期';
  const diffDays = Math.ceil((due - now) / DAY_MS);
  if (diffDays <= 1) return '明天复习';
  return `${diffDays}天后复习`;
}

export function applyDailyNewLimit(queue, limit, learnedToday, now = Date.now()) {
  const lim = Number(limit);
  if (!Number.isFinite(lim) || lim <= 0) return queue;
  const q = Array.isArray(queue) ? queue : [];
  const allow = Math.max(0, Math.floor(lim) - Math.floor(Number(learnedToday) || 0));
  const out = [];
  let newLeft = allow;
  for (const x of q) {
    const isNew = !!x && typeof x === 'object' && !x.graduated && !(Number(x.reviews) > 0);
    if (isNew) {
      if (newLeft <= 0) continue;
      newLeft -= 1;
    }
    out.push(x);
  }
  return out;
}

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

function r39MondayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function r39LocalDays(ts) {
  return Math.floor((ts - new Date(ts).getTimezoneOffset() * 60000) / DAY_MS);
}

export function weeklyTrend(list, weeks = 8, now = Date.now()) {
  const w = Math.floor(Number(weeks));
  const n = Number.isFinite(w) && w >= 1 ? Math.min(w, 260) : 8;
  const base = Number(now);
  const at = Number.isFinite(base) && base > 0 ? base : Date.now();
  const out = [];
  try {
    const anchors = [];
    const cur = new Date(r39MondayStart(at));
    for (let i = n - 1; i >= 0; i -= 1) {
      const d = new Date(cur);
      d.setDate(d.getDate() - 7 * i);
      anchors.push(d.getTime());
    }
    for (const a of anchors) out.push({ start: a, saved: 0, reviewed: 0 });
    const firstDay = r39LocalDays(anchors[0]);
    const idxOf = (ts) => {
      const i = Math.floor((r39LocalDays(ts) - firstDay) / 7);
      return i >= 0 && i < n ? i : -1;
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
  } catch (_) {}
  return out;
}

export function applyOverduePriority(queue, on) {
  if (on !== true) return queue;
  const q = Array.isArray(queue) ? queue : [];
  const due = [];
  const fresh = [];
  for (const it of q) {
    if (it && Number(it.reviews || 0) === 0) fresh.push(it);
    else due.push(it);
  }
  return due.concat(fresh);
}

export function buildSpellVariants(word, family) {
  const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
  const base = norm(word);
  if (!base) return [];
  const out = [base];
  try {
    if (Array.isArray(family)) {
      for (const f of family) {
        const n = norm(f);
        if (n && out.indexOf(n) < 0) out.push(n);
      }
    }
  } catch (_) {}
  return out;
}

export function weekMondayStart(now = Date.now()) {
  const base = Number(now);
  return r39MondayStart(Number.isFinite(base) && base > 0 ? base : Date.now());
}

// =====================================================================================
// —— SVG 分析纯函数：retentionStats / sourceDistribution / cefrDistribution ——
// =====================================================================================

/** 计算词条的 FSRS 稳定度分桶键（new | lt3 | d3_14 | d14_60 | gt60）。 */
export function stabilityBucketOf(x) {
  const bf = backfillFsrs(x);
  if (bf.fsrsState === 0 || bf.stability <= 0) return 'new';
  if (bf.stability < 3) return 'lt3';
  if (bf.stability < 14) return 'd3_14';
  if (bf.stability < 60) return 'd14_60';
  return 'gt60';
}

/** FSRS-5 记忆保持与稳定度分布统计（供侧栏 SVG 图表消费）。 */
export function retentionStats(list, now = Date.now()) {
  const items = Array.isArray(list) ? list : [];
  const buckets = [
    { key: 'new', label: '未学', count: 0 },
    { key: 'lt3', label: '<3天', count: 0 },
    { key: 'd3_14', label: '3–14天', count: 0 },
    { key: 'd14_60', label: '14–60天', count: 0 },
    { key: 'gt60', label: '60天+', count: 0 },
  ];
  const bucketMap = new Map(buckets.map((b) => [b.key, b]));
  let reviewedCards = 0;
  let sumS = 0;
  let sumD = 0;
  let sumR = 0;
  let rCount = 0;
  let totalPass = 0;
  let totalGrades = 0;
  const stabilities = [];

  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    const h = Array.isArray(x.gradeHistory) ? x.gradeHistory : [];
    for (const ev of h) {
      if (!ev || !ev.g) continue;
      totalGrades += 1;
      if (ev.g !== 'again') totalPass += 1;
    }
    const bKey = stabilityBucketOf(x);
    bucketMap.get(bKey).count += 1;
    if (bKey === 'new') continue;
    const bf = backfillFsrs(x);
    reviewedCards += 1;
    sumS += bf.stability;
    sumD += bf.difficulty;
    stabilities.push(bf.stability);

    const r = computeRetrievability(x, now);
    if (r !== null) {
      sumR += r;
      rCount += 1;
    }
  }

  const avgStability = reviewedCards ? Math.round((sumS / reviewedCards) * 10) / 10 : 0;
  const avgDifficulty = reviewedCards ? Math.round((sumD / reviewedCards) * 10) / 10 : 0;
  const avgRetrievability = rCount ? Math.round((sumR / rCount) * 1000) / 1000 : 1;
  const trueRetention = totalGrades ? Math.round((totalPass / totalGrades) * 1000) / 1000 : 1;

  const curveDays = [0, 1, 3, 7, 14, 30, 60];
  const curvePoints = curveDays.map((day) => {
    if (!stabilities.length) return { day, retention: 1 };
    let sR = 0;
    for (const s of stabilities) sR += forgettingCurve(day, s);
    return { day, retention: Math.round((sR / stabilities.length) * 1000) / 1000 };
  });

  return {
    totalCards: items.length,
    reviewedCards,
    avgStability,
    avgDifficulty,
    avgRetrievability,
    trueRetention,
    totalGrades,
    stabilityBuckets: buckets,
    curvePoints,
  };
}

const SOURCE_LABELS = [
  ['article', '新闻/文章'],
  ['tweet', 'X/推文'],
  ['youtube', 'YouTube'],
  ['twitch', 'Twitch'],
  ['pdf', 'PDF'],
  ['epub', 'ePub'],
  ['manual', '手动/快查'],
];

export function inferSourceType(x, encSourceByCard = null) {
  if (!x || typeof x !== 'object') return 'manual';
  const fromEnc = encSourceByCard && x.id ? encSourceByCard.get(x.id) : '';
  if (fromEnc && SOURCE_LABELS.some((s) => s[0] === fromEnc)) return fromEnc;
  const explicit = String(x.sourceType || (x.meta && x.meta.sourceType) || '').toLowerCase();
  if (SOURCE_LABELS.some((s) => s[0] === explicit)) return explicit;
  const u = String(x.url || '').toLowerCase();
  if (!u) {
    const t = String(x.title || '').toLowerCase();
    if (t.includes('pdf')) return 'pdf';
    if (t.includes('epub')) return 'epub';
    return 'manual';
  }
  if (/youtube\.com|youtu\.be/.test(u)) return 'youtube';
  if (/twitch\.tv/.test(u)) return 'twitch';
  if (/(?:^|\/\/)(?:mobile\.)?(?:x|twitter)\.com/.test(u)) return 'tweet';
  if (/\.pdf(?:$|\?)/i.test(u)) return 'pdf';
  return 'article';
}

/** 来源渠道分布（结合 card 字段与 IDB encounters 列表）。 */
export function sourceDistribution(list, encounters = []) {
  const items = Array.isArray(list) ? list : [];
  const byCard = new Map();
  for (const en of Array.isArray(encounters) ? encounters : []) {
    if (!en || !en.cardId || !en.sourceType) continue;
    if (!byCard.has(en.cardId)) byCard.set(en.cardId, String(en.sourceType).toLowerCase());
  }
  const counts = new Map(SOURCE_LABELS.map(([k]) => [k, 0]));
  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    const st = inferSourceType(x, byCard);
    counts.set(st, (counts.get(st) || 0) + 1);
  }
  return SOURCE_LABELS.map(([sourceType, label]) => ({
    sourceType,
    label,
    count: counts.get(sourceType) || 0,
  }));
}

const CEFR_LEVEL_SET = new Set(['A2', 'B1', 'B2', 'C1+']);

/** 词条 CEFR 分级（A2 | B1 | B2 | C1+），句子卡返回空串。 */
export function cefrLevelOf(x, freqLookupFn = null) {
  if (!x || typeof x !== 'object' || x.pos === '句') return '';
  const explicit = String(x.cefr || '').toUpperCase();
  if (CEFR_LEVEL_SET.has(explicit)) return explicit;
  const rank = typeof freqLookupFn === 'function' ? Number(freqLookupFn(x.word)) : Number(x.freqRank);
  if (Number.isFinite(rank) && rank > 0) {
    if (rank <= 1500) return 'A2';
    if (rank <= 4000) return 'B1';
    if (rank <= 10000) return 'B2';
    return 'C1+';
  }
  const w = String(x.word || '').trim();
  const pos = String(x.pos || '');
  if (pos === '专名' || pos === '财经' || w.length >= 10) return 'C1+';
  if (w.length >= 7 || /\s/.test(w)) return 'B2';
  if (w.length >= 5) return 'B1';
  return 'A2';
}

/** CEFR / 词频金字塔分布（排除句子卡 pos==='句'）。 */
export function cefrDistribution(list, freqLookupFn = null) {
  const levels = [
    { level: 'A2', label: 'A2 基础', count: 0, mastered: 0 },
    { level: 'B1', label: 'B1 进阶', count: 0, mastered: 0 },
    { level: 'B2', label: 'B2 高频新闻', count: 0, mastered: 0 },
    { level: 'C1+', label: 'C1+ 高阶/专名', count: 0, mastered: 0 },
  ];
  const idxMap = { A2: 0, B1: 1, B2: 2, 'C1+': 3 };
  for (const x of Array.isArray(list) ? list : []) {
    const lvl = cefrLevelOf(x, freqLookupFn);
    if (!lvl) continue;
    const b = levels[idxMap[lvl]];
    b.count += 1;
    if (x.graduated === true || (Number(x.stability) || 0) >= 21) b.mastered += 1;
  }
  return levels;
}

