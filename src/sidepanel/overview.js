// 学习概览与 3 套交互式纯 SVG 图表（FSRS 记忆曲线与稳定度 / 14天负荷预测 / 来源×CEFR分布）
import {
  filterDue,
  stageLabel,
  streakDays,
  dailyCounts,
  stageDistribution,
  gradeDistribution,
  weeklyTrend,
  retentionStats,
  sourceDistribution,
  cefrDistribution,
  applyDailyNewLimit,
  countLearnedNewToday,
  isDue,
} from '../lib/srs.js';
import { $, S, escapeHtml, escapeAttr, oneLine, trunc, isSentCard } from './store.js';

const READ_STATS_KEY = 'rvReadStats';
const OV_DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];
const OV_DIST_LABELS = ['新词', '1天', '2天', '4天', '7天', '已毕业'];
const OV_TREND_PENDING = '<p class="ov-trend-pending">展开后计算最近 8 周趋势…</p>';

export async function loadReadStats() {
  const out = { todaySec: 0, week: new Array(7).fill(0), weekTotal: 0, todayHosts: {}, weekHosts: {} };
  try {
    const res = await chrome.storage.local.get(READ_STATS_KEY);
    const data = (res && res[READ_STATS_KEY]) || {};
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today);
    start.setDate(start.getDate() - 6);
    const startMs = start.getTime();
    for (const [ymd, hosts] of Object.entries(data)) {
      if (!hosts || typeof hosts !== 'object') continue;
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd));
      if (!m) continue;
      const dayMs = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      if (dayMs < startMs || dayMs > today.getTime()) continue;
      const isToday = dayMs === today.getTime();
      let sum = 0;
      for (const [host, v] of Object.entries(hosts)) {
        const sec = Number(v) || 0;
        if (!(sec > 0)) continue;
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

export function heatmapCellsHtml(now) {
  const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const counts = new Map();
  for (const x of S.list || []) {
    const ts = Number((x && x.createdAt) || 0);
    if (!ts) continue;
    const k = keyOf(new Date(ts));
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const firstReal = new Date(today);
  firstReal.setDate(firstReal.getDate() - 29);
  const colStart = new Date(firstReal);
  colStart.setDate(colStart.getDate() - ((colStart.getDay() + 6) % 7));
  let html = '';
  const cur = new Date(colStart);
  while (cur.getTime() <= today.getTime()) {
    for (let r = 0; r < 7; r += 1) {
      const d = new Date(cur);
      d.setDate(d.getDate() + r);
      if (d.getTime() < firstReal.getTime() || d.getTime() > today.getTime()) {
        html += '<i class="hm-cell blank"></i>';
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

export function reviewHeatCellsHtml(now) {
  const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const counts = new Map();
  for (const x of S.list || []) {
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

/** 14 天复习+新词双序列预测（第 0 天含逾期）。 */
export function forecast14Days(items, now = Date.now(), dailyNewLimit = 0) {
  const DAY = 24 * 3600 * 1000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const startMs = start.getTime();
  const out = [];
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    out.push({ dayOffset: i, dateMs: d.getTime(), label: `${d.getMonth() + 1}/${d.getDate()}`, count: 0, reviewCount: 0, newCount: 0 });
  }
  let newPool = 0;
  for (const x of Array.isArray(items) ? items : []) {
    if (!x || x.graduated === true) continue;
    const isNew = !(Number(x.reviews) > 0);
    const due = Number(x.dueAt || 0);
    if (!due || due <= startMs + DAY) {
      if (isNew) {
        newPool += 1;
        out[0].newCount += 1;
      } else {
        out[0].reviewCount += 1;
      }
      out[0].count += 1;
      continue;
    }
    const d = new Date(due);
    d.setHours(0, 0, 0, 0);
    const idx = Math.round((d.getTime() - startMs) / DAY);
    if (idx >= 1 && idx < 14) {
      if (isNew) out[idx].newCount += 1;
      else out[idx].reviewCount += 1;
      out[idx].count += 1;
    }
  }
  const lim = Number(dailyNewLimit) || 0;
  if (lim > 0 && newPool > lim) {
    let rem = newPool;
    for (let i = 0; i < 14 && rem > 0; i += 1) {
      const take = Math.min(lim, rem);
      out[i].newCount = i === 0 ? take : out[i].newCount + take;
      out[i].count = out[i].reviewCount + out[i].newCount;
      rem -= take;
    }
  }
  return out;
}

export function leechWords(items) {
  return (Array.isArray(items) ? items : [])
    .filter((x) => x && x.graduated !== true && Number(x.lapses || 0) >= 3)
    .sort((a, b) => Number(b.lapses || 0) - Number(a.lapses || 0) || Number(a.dueAt || 0) - Number(b.dueAt || 0));
}

export function ovTrendContentHtml(now) {
  const trend = weeklyTrend(S.list, 8, now);
  const none = S.list.length === 0 && trend.every((w) => !w.saved && !w.reviewed);
  if (none) return '<p class="ov-trend-none">还没有学习记录</p>';
  const max = Math.max(1, ...trend.map((w) => Math.max(w.saved, w.reviewed)));
  const fmtMD = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const cols = trend
    .map((w, i) => {
      const endD = new Date(w.start);
      endD.setDate(endD.getDate() + 6);
      const tip = `第 ${i + 1} 周（${fmtMD(w.start)}–${fmtMD(endD.getTime())}）：收藏 ${w.saved} · 复习 ${w.reviewed}`;
      const bar = (v, kind) => `<i class="ov-trend-bar ${kind}${v > 0 ? '' : ' zero'}" style="height:${v > 0 ? Math.max(8, Math.round((v / max) * 36)) : 3}px" data-count="${v}"></i>`;
      return `<div class="ov-trend-col" title="${escapeAttr(tip)}"><span class="ov-trend-bars">${bar(w.saved, 'saved')}${bar(w.reviewed, 'reviewed')}</span><span class="ov-trend-week">${fmtMD(w.start)}</span></div>`;
    })
    .join('');
  return `<div class="ov-trend-chart">${cols}</div><div class="ov-trend-legend"><span class="ov-trend-leg"><i class="ov-trend-dot saved"></i>收藏</span><span class="ov-trend-leg"><i class="ov-trend-dot reviewed"></i>复习</span></div>`;
}

export function ovTrendBlockHtml() {
  const open = !!$('overview')?.open;
  if (open && !S.ovTrendCache) S.ovTrendCache = ovTrendContentHtml(Date.now());
  const content = S.ovTrendCache || OV_TREND_PENDING;
  return `<div class="ov-trend" id="ov-trend"><p class="ov-trend-cap">📈 最近 8 周趋势</p>${content}</div>`;
}

/** SVG 1: FSRS-5 记忆保留率曲线 + 可点击稳定度分布柱状图。 */
function svgFsrsRetentionHtml(now) {
  const rs = retentionStats(S.list, now);
  const w = 300;
  const h = 76;
  const padL = 22;
  const padR = 8;
  const padT = 8;
  const padB = 16;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const pts = rs.curvePoints.map((p, idx) => {
    const x = padL + (idx / Math.max(1, rs.curvePoints.length - 1)) * pw;
    const y = padT + (1 - p.retention) * ph;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const areaPts = `${padL},${padT + ph} ${pts.join(' ')} ${(padL + pw).toFixed(1)},${padT + ph}`;
  const targetR = Number(S.settings && S.settings.desiredRetention) || 0.90;
  const targetY = (padT + (1 - targetR) * ph).toFixed(1);
  const labels = rs.curvePoints.map((p, idx) => {
    const x = padL + (idx / Math.max(1, rs.curvePoints.length - 1)) * pw;
    return `<text x="${x.toFixed(1)}" y="${h - 2}" text-anchor="middle" class="svg-ax">${p.day}d</text>`;
  }).join('');

  const bMax = Math.max(1, ...rs.stabilityBuckets.map((b) => b.count));
  const stabBars = rs.stabilityBuckets.map((b) => {
    const active = S.stabilityFilter === b.key;
    const pct = Math.round((b.count / bMax) * 100);
    return `<button type="button" class="ov-stab-btn${active ? ' active' : ''}" data-stab="${escapeAttr(b.key)}" title="点击筛选稳定度：${escapeAttr(b.label)}（${b.count} 词）">
      <span class="ov-stab-lbl">${escapeHtml(b.label)}</span>
      <span class="ov-stab-track"><i class="ov-stab-fill" style="width:${b.count ? Math.max(8, pct) : 0}%"></i></span>
      <span class="ov-stab-cnt">${b.count}</span>
    </button>`;
  }).join('');

  return `<div class="ov-svg-card">
    <div class="ov-svg-head">
      <span>🧠 FSRS-5 记忆保持率</span>
      <span class="ov-svg-kpi">平均稳定度 <b>${rs.avgStability}天</b> · 实测保留 <b>${Math.round(rs.trueRetention * 100)}%</b></span>
    </div>
    <svg viewBox="0 0 ${w} ${h}" class="ov-svg-chart" role="img" aria-label="FSRS-5 遗忘曲线">
      <line x1="${padL}" y1="${targetY}" x2="${w - padR}" y2="${targetY}" class="svg-target-line" />
      <text x="2" y="${Number(targetY) + 3}" class="svg-ax">${Math.round(targetR * 100)}%</text>
      <polygon points="${areaPts}" class="svg-area" />
      <polyline points="${pts.join(' ')}" class="svg-line" />
      ${labels}
    </svg>
    <div class="ov-stab-list">${stabBars}</div>
  </div>`;
}

/** SVG 2: 未来 14 天堆叠负荷预测（到期复习 + 预计新词）。 */
function svgForecast14Html(fc) {
  const w = 300;
  const h = 72;
  const padT = 8;
  const padB = 15;
  const ph = h - padT - padB;
  const max = Math.max(1, ...fc.map((d) => d.count));
  const colW = w / fc.length;
  const bars = fc.map((d, i) => {
    const revH = d.reviewCount > 0 ? Math.max(3, (d.reviewCount / max) * ph) : 0;
    const newH = d.newCount > 0 ? Math.max(3, (d.newCount / max) * ph) : 0;
    const totalH = revH + newH;
    const x = (i * colW + 2).toFixed(1);
    const bw = Math.max(4, colW - 4).toFixed(1);
    const revY = (padT + ph - revH).toFixed(1);
    const newY = (padT + ph - totalH).toFixed(1);
    const tip = `${i === 0 ? '今天(含逾期)' : d.label} · 复习 ${d.reviewCount} + 新词 ${d.newCount}`;
    return `<g>
      <title>${escapeHtml(tip)}</title>
      ${d.count === 0 ? `<rect x="${x}" y="${padT + ph - 2}" width="${bw}" height="2" rx="1" class="svg-bar-zero" />` : ''}
      ${revH > 0 ? `<rect x="${x}" y="${revY}" width="${bw}" height="${revH.toFixed(1)}" rx="2" class="svg-bar-rev" />` : ''}
      ${newH > 0 ? `<rect x="${x}" y="${newY}" width="${bw}" height="${newH.toFixed(1)}" rx="2" class="svg-bar-new" />` : ''}
      ${i % 3 === 0 ? `<text x="${(i * colW + colW / 2).toFixed(1)}" y="${h - 2}" text-anchor="middle" class="svg-ax">${i === 0 ? '今' : escapeHtml(d.label)}</text>` : ''}
    </g>`;
  }).join('');

  return `<div class="ov-svg-card" id="ov-forecast">
    <div class="ov-svg-head">
      <span>📅 14 天负荷预测</span>
      <span class="ov-svg-legend"><i class="dot-rev"></i>复习 <i class="dot-new"></i>新词</span>
    </div>
    <svg viewBox="0 0 ${w} ${h}" class="ov-svg-chart" role="img" aria-label="14天待复习负荷预测">${bars}</svg>
  </div>`;
}

/** SVG 3: 来源分布 × CEFR 词汇金字塔（可点击反向过滤列表）。 */
function svgSourceAndCefrHtml() {
  const srcs = sourceDistribution(S.list, S.encountersList).filter((s) => s.count > 0);
  const cefr = cefrDistribution(S.list);
  const totalSrc = Math.max(1, srcs.reduce((a, b) => a + b.count, 0));
  const w = 300;
  let offset = 0;
  const segs = srcs.map((s, idx) => {
    const sw = (s.count / totalSrc) * w;
    const x = offset;
    offset += sw;
    const active = S.sourceTypeFilter === s.sourceType;
    return `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(2, sw).toFixed(1)}" height="12" class="svg-src-seg src-c${idx % 6}${active ? ' active' : ''}" data-srctype="${escapeAttr(s.sourceType)}"><title>${escapeHtml(`${s.label}: ${s.count} 词（点击筛选）`)}</title></rect>`;
  }).join('');

  const srcPills = srcs.map((s, idx) => {
    const active = S.sourceTypeFilter === s.sourceType;
    return `<button type="button" class="ov-filter-pill${active ? ' active' : ''}" data-srctype="${escapeAttr(s.sourceType)}"><i class="src-dot src-c${idx % 6}"></i>${escapeHtml(s.label)} ${s.count}</button>`;
  }).join('');

  const cefrMax = Math.max(1, ...cefr.map((c) => c.count));
  const cefrRows = cefr.map((c) => {
    const active = S.cefrFilter === c.level;
    const pct = Math.round((c.count / cefrMax) * 100);
    const mastPct = c.count ? Math.round((c.mastered / c.count) * 100) : 0;
    return `<button type="button" class="ov-cefr-btn${active ? ' active' : ''}" data-cefr="${escapeAttr(c.level)}" title="${escapeAttr(`${c.label} · ${c.count} 词（已掌握 ${mastPct}%）`)}">
      <span class="ov-cefr-lvl">${escapeHtml(c.level)}</span>
      <span class="ov-stab-track"><i class="ov-cefr-fill" style="width:${c.count ? Math.max(8, pct) : 0}%"></i></span>
      <span class="ov-stab-cnt">${c.count}</span>
    </button>`;
  }).join('');

  return `<div class="ov-svg-card">
    <div class="ov-svg-head">
      <span>🌐 来源与 CEFR 金字塔</span>
      ${(S.sourceTypeFilter || S.cefrFilter || S.stabilityFilter) ? '<button type="button" class="btn-mini" id="btn-ov-clear-filter">清除筛选</button>' : ''}
    </div>
    ${srcs.length ? `<svg viewBox="0 0 ${w} 14" class="ov-svg-bar" role="img" aria-label="来源分布">${segs}</svg><div class="ov-pill-row">${srcPills}</div>` : '<p class="cmp-muted">暂无来源记录</p>'}
    <div class="ov-cefr-list">${cefrRows}</div>
  </div>`;
}

export function renderOverviewSummary(buildDueQueueFn) {
  try {
    const sub = $('ov-summary-sub');
    if (!sub) return;
    const now = Date.now();
    const dueQ = typeof buildDueQueueFn === 'function' ? buildDueQueueFn() : filterDue(S.list, now);
    const due = dueQ.length;
    const streak = streakDays(S.list, now);
    sub.textContent = ` · 共 ${S.list.length} 词 · 待复习 ${due} · 连续 ${streak} 天`;
  } catch (_) {}
}

export function renderOverview(buildDueQueueFn, opts = {}) {
  const ovEl = $('overview');
  const body = $('ov-body');
  if (!body) return;
  if (!opts.force && ovEl && !ovEl.open) {
    renderOverviewSummary(buildDueQueueFn);
    return;
  }
  try {
    const now = Date.now();
    const dueQ = typeof buildDueQueueFn === 'function' ? buildDueQueueFn() : filterDue(S.list, now);
    const due = dueQ.length;
    const longTailDue = S.list.filter((x) => x && x.graduated === true && isDue(x, now, { includeGraduated: true })).length;
    const limitOn = (Number(S.settings && S.settings.dailyNewLimit) || 0) > 0;
    const dueCardTitle = limitOn ? ' title="已按每日新词上限过滤"' : '';
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const today = S.list.filter((x) => Number(x.createdAt || 0) >= todayStart.getTime()).length;
    const graduatedN = S.list.filter((x) => x.graduated === true).length;
    const streak = streakDays(S.list, now);
    const counts = dailyCounts(S.list, 7, now);
    const max = Math.max(1, ...counts);
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);
    const bars = counts
      .map((n, i) => {
        const d = new Date(start);
        d.setDate(d.getDate() + i);
        const h = n > 0 ? Math.max(8, Math.round((n / max) * 38)) : 3;
        const tip = `${d.getMonth() + 1}月${d.getDate()}日 · 收藏 ${n} 个`;
        return `<div class="ov-bar-col"><div class="ov-bar${n === 0 ? ' zero' : ''}" style="height:${h}px" title="${escapeAttr(tip)}" data-count="${n}"></div><span class="ov-day">${OV_DAY_LABELS[d.getDay()]}</span></div>`;
      })
      .join('');
    const dist = stageDistribution(S.list);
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
    const planRows = dueQ
      .slice(0, 8)
      .map((x) => {
        const sent = isSentCard(x);
        const full = oneLine(sent ? x.sentence || x.word : x.word);
        const lapses = Number(x.lapses) || 0;
        return `<div class="ov-plan-row${sent ? ' sent' : ''}" role="button" tabindex="0" data-id="${escapeAttr(x.id)}" title="${escapeAttr(`进入复习：${trunc(full, 40)}`)}"><span class="ov-plan-word">${escapeHtml(sent ? trunc(full, 16) : full)}</span><span class="ov-plan-stage">${escapeHtml(stageLabel(x.stage, x.graduated))}</span>${lapses > 0 ? `<span class="ov-plan-lapse" title="曾忘了 ${lapses} 次">忘了 ${lapses} 次</span>` : ''}</div>`;
      })
      .join('');
    const planMore = dueQ.length > 8 ? `<div class="ov-plan-more">还有 ${dueQ.length - 8} 个…</div>` : '';
    const planHtml = dueQ.length
      ? `<p class="ov-plan-title">今日复习计划 · ${dueQ.length} 个待复习</p><div class="ov-plan-list">${planRows}${planMore}</div>`
      : `<p class="ov-plan-title">今日复习计划</p><p class="ov-plan-none">今天没有到期词 ✓</p>`;
    const longTailHtml = longTailDue > 0
      ? `<div class="ov-longtail"><span>🌱 已毕业长尾待巩固 <b>${longTailDue}</b> 词</span><button class="btn-mini" id="btn-review-longtail" type="button">长尾复习</button></div>`
      : '';
    const gd = gradeDistribution(S.list);
    const gdTotal = gd.reduce((s, b) => s + b.count, 0);
    const GD_LABELS = { again: '忘了', hard: '模糊', good: '记得', easy: '太简单' };
    const gdSegs = gd
      .map((b) => {
        if (!b.count) return '';
        const pct = gdTotal ? ((b.count / gdTotal) * 100).toFixed(2) : '0';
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
    const readMin = Math.floor(S.readStatsTodaySec / 60);
    const weekMin = S.readStatsWeek.week.map((s) => Math.floor(s / 60));
    const readSpark = weekMin
      .map((m, i) => {
        const lv = m >= 30 ? 3 : m >= 10 ? 2 : m >= 1 ? 1 : 0;
        const d = new Date(now);
        d.setDate(d.getDate() - (6 - i));
        return `<i class="rd-cell lv${lv}" title="${escapeAttr(`${d.getMonth() + 1}月${d.getDate()}日 · 阅读 ${m} 分钟`)}"></i>`;
      })
      .join('');
    const readWeekTotalMin = Math.floor(S.readStatsWeek.weekTotal / 60);
    const readTopSites = (hosts) => Object.entries(hosts || {})
      .sort((a, b) => (b[1] || 0) - (a[1] || 0) || String(a[0]).localeCompare(String(b[0])))
      .slice(0, 3)
      .map(([h, s]) => `${h} ${Math.floor((s || 0) / 60)} 分`)
      .join(' · ');
    const readTodayTop = readTopSites(S.readStatsWeek.todayHosts);
    const readWeekTop = readTopSites(S.readStatsWeek.weekHosts);
    const readTip = S.readStatsTodaySec > 0
      ? `今日已阅读 ${readMin} 分钟${readTodayTop ? ` · ${readTodayTop}` : ''}`
      : '今天还没有阅读记录';
    const readWeekTip = `最近 7 天合计 ${readWeekTotalMin} 分钟${readWeekTop ? ` · ${readWeekTop}` : ''}`;
    const fc = forecast14Days(S.list, now, Number(S.settings && S.settings.dailyNewLimit) || 0);
    const leeches = leechWords(S.list);
    const leechHtml = leeches.length
      ? `<div class="ov-leech" id="ov-leech"><span>⚠ 顽固词 <b>${leeches.length}</b> 个（遗忘 ≥ 3 次）</span><button class="btn-mini ov-leech-btn" id="btn-review-leeches" type="button">专项复习</button></div>`
      : '';

    body.innerHTML = `
      <div class="ov-cards">
        <div class="ov-card"><b>${S.list.length}</b><span>总词数</span></div>
        <div class="ov-card"${dueCardTitle}><b>${due}</b><span>待复习</span></div>
        <div class="ov-card"><b>${today}</b><span>今日新收</span><i class="ov-cal">（按收藏时间）</i></div>
        <div class="ov-card"><b>${streak}</b><span>连续天数</span></div>
        <div class="ov-card"><b>${graduatedN}</b><span>毕业词</span></div>
      </div>
      <div class="ov-chart">${bars}</div>
      <p class="ov-note">最近 7 天每日收藏（按收藏时间统计，悬停看数字）</p>
      <p class="ov-note ov-read" id="ov-read" title="${escapeAttr(readTip)}">📖 今日阅读 ${readMin} 分钟<span class="rd-spark" title="${escapeAttr(readWeekTip)}">${readSpark}</span><span class="rd-week">7 天 ${readWeekTotalMin} 分</span></p>
      ${svgFsrsRetentionHtml(now)}
      ${svgSourceAndCefrHtml()}
      ${svgForecast14Html(fc)}
      <p class="ov-cap">阶段分布</p>
      <div class="ov-dist"><div class="ov-dist-bar">${segs}</div><div class="ov-dist-legend">${legend}</div></div>
      <p class="ov-cap">复习结果分布（历史累计${gdTotal ? ` · 共 ${gdTotal} 次` : ''}）</p>
      ${gdHtml}
      <p class="ov-cap">最近 30 天收藏热力</p>
      <div class="ov-heat"><div class="hm-grid">${heatmapCellsHtml(now)}</div><div class="hm-legend">少<i class="hm-sw s0"></i><i class="hm-sw s1"></i><i class="hm-sw s2"></i><i class="hm-sw s3"></i>多</div></div>
      <p class="ov-cap">最近 7 天复习活动</p>
      <div class="rvh-grid">${reviewHeatCellsHtml(now)}</div>
      <div class="ov-plan" id="ov-plan">${planHtml}</div>
      ${longTailHtml}
      ${leechHtml}
      ${ovTrendBlockHtml()}`;
    const sub = $('ov-summary-sub');
    if (sub) sub.textContent = ` · 共 ${S.list.length} 词 · 待复习 ${due} · 连续 ${streak} 天`;
  } catch (_) {}
}
