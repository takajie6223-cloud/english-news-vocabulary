// 生词本列表渲染、多维筛选、行内详情编辑与批量操作
import {
  getVocab,
  patchCard,
  patchCards,
  deleteCard,
  safeHttpUrl,
  withVocabLock,
  getEncountersForCard,
} from '../lib/storage.js';
import {
  isDue,
  nextDue,
  stageLabel,
  easeOf,
  weekMondayStart,
  inferSourceType,
  cefrLevelOf,
  stabilityBucketOf,
  formatDueCountdown,
  computeRetrievability,
  backfillFsrs,
} from '../lib/srs.js';
import {
  $,
  S,
  escapeHtml,
  escapeAttr,
  fmtDay,
  oneLine,
  trunc,
  isSentCard,
  hostOf,
  userTags,
  allTags,
  formatVideoTime,
  formatSecClock,
  buildTimestampedUrl,
  openOrSeekUrl,
  ensureSearchBlob,
  upsertLocalCard,
  removeLocalCard,
  saveVocab,
  allInflectionFormsFor,
  playMediaClip,
  speakText,
} from './store.js';
import {
  V,
  VIRTUAL_THRESHOLD,
  configureVirtualList,
  vDeactivate,
  vRender,
  vDetail,
  vScheduleMeasure,
} from './virtual-list.js';
import { confirmDialog } from './dialog.js';
import { showToast } from './toast.js';

const PAGE_SIZE = 200;
const TAG_UNGROUPED = '未分组';
let renderLimit = PAGE_SIZE;

let _deps = {
  refresh: async () => {},
  renderStats: () => {},
  renderOverview: () => {},
  startReview: () => {},
};

export function configureListView(deps) {
  _deps = { ..._deps, ...(deps || {}) };
}

export function articleUrlKey(u) {
  if (!u || typeof u !== 'string') return null;
  try {
    const p = new URL(String(u));
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return null;
    return p.origin + p.pathname;
  } catch (_) {
    return null;
  }
}

export function matchArticle(entry, url, title) {
  try {
    if (!entry || typeof entry !== 'object') return false;
    const eUrl = String(entry.url || '').trim();
    const curKey = articleUrlKey(url);
    if (curKey && eUrl) {
      const eKey = articleUrlKey(eUrl);
      return !!eKey && eKey === curKey;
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

function encounterSourceMap() {
  const map = new Map();
  for (const en of S.encountersList || []) {
    if (en && en.cardId && en.sourceType && !map.has(en.cardId)) {
      map.set(en.cardId, String(en.sourceType).toLowerCase());
    }
  }
  return map;
}

export function filtered() {
  let out = S.list.slice();
  if (S.filter === 'due') out = out.filter((x) => isDue(x));
  if (S.filter === 'mastered') out = out.filter((x) => Boolean(x.graduated));
  if (S.filter === 'sent') out = out.filter((x) => isSentCard(x));
  if (S.filter === 'recent') {
    out.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  }
  if (S.domainFilter) out = out.filter((x) => hostOf(x && x.url) === S.domainFilter);
  if (S.tagFilter) out = out.filter((x) => userTags(x).includes(S.tagFilter));
  if (S.sourceTypeFilter) {
    const encMap = encounterSourceMap();
    out = out.filter((x) => inferSourceType(x, encMap) === S.sourceTypeFilter);
  }
  if (S.cefrFilter) out = out.filter((x) => cefrLevelOf(x) === S.cefrFilter);
  if (S.stabilityFilter) out = out.filter((x) => stabilityBucketOf(x) === S.stabilityFilter);
  if (S.articleMode) {
    out = S.articleFilter ? out.filter((x) => matchArticle(x, S.articleFilter.url, S.articleFilter.title)) : [];
  }
  if (S.weekMode) out = out.filter((x) => Number(x.createdAt || 0) >= weekMondayStart());
  if (S.query) {
    const q = S.query.toLowerCase();
    out = out.filter((x) => ensureSearchBlob(x).includes(q));
  }
  if (S.sortMode === 'alpha') out.sort((a, b) => String(a.word || '').localeCompare(String(b.word || '')));
  else if (S.sortMode === 'favtime') out.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return out;
}

function rowMeta(x) {
  if (x.graduated === true) return '<span class="row-ok" title="已掌握">✓</span>';
  if (x.lapses > 0) return `<span class="row-lapse" title="曾忘了 ${x.lapses} 次">⟳${x.lapses}</span>`;
  if (isDue(x)) return '<span class="row-due" title="待复习"></span>';
  return '';
}

export function wordFamilyMatches(x) {
  if (!x || isSentCard(x)) return [];
  const members = allInflectionFormsFor(x.word);
  if (!members || !members.length) return [];
  const famSet = new Set(members);
  const out = [];
  for (const other of S.list) {
    if (!other || other.id === x.id || isSentCard(other)) continue;
    const ow = String(other.word || '').trim().toLowerCase();
    if (ow && famSet.has(ow)) out.push(other);
    if (out.length >= 8) break;
  }
  return out;
}

const ENC_SOURCE_BADGES = {
  youtube: '🎬 YouTube',
  twitch: '🎮 Twitch',
  tweet: '𝕏 推文',
  article: '📰 新闻',
  pdf: '📄 PDF',
  epub: '📖 ePub',
  manual: '✍ 手动',
};

function renderEncountersHtml(encounters) {
  if (!Array.isArray(encounters) || !encounters.length) return '';
  return encounters.slice(0, 5).map((en) => {
    const badge = ENC_SOURCE_BADGES[en.sourceType] || '🌐 网页';
    const tsSec = en.meta && Number(en.meta.videoTimeSec);
    const hasSec = Number.isFinite(tsSec) && tsSec > 0;
    const tLabel = hasSec ? ` · ${formatSecClock(tsSec)}` : '';
    const author = en.meta && en.meta.tweetAuthor ? ` · ${en.meta.tweetAuthor}` : '';
    const channel = en.meta && en.meta.channel ? ` · ${en.meta.channel}` : '';
    const safeUrl = buildTimestampedUrl(en.url || '', hasSec ? tsSec : 0);
    const clipId = en.meta && en.meta.audioClipId ? String(en.meta.audioClipId) : '';
    return `<div class="rd-enc-item">
      <div class="rd-enc-meta">
        <span class="rd-enc-src">${escapeHtml(badge)}${escapeHtml(tLabel + author + channel)}</span>
        ${en.title ? `<span>${escapeHtml(trunc(en.title, 28))}</span>` : ''}
        ${safeUrl ? `<a class="d-seek-link" href="${escapeAttr(safeUrl)}" data-seek-url="${escapeAttr(safeUrl)}"${hasSec ? ` data-seek-sec="${Math.floor(tsSec)}"` : ''} target="_blank" rel="noreferrer">${hasSec ? `跳转 ${escapeHtml(formatSecClock(tsSec))}` : '原文'}</a>` : ''}
        ${clipId ? `<button type="button" class="btn-mini d-play-clip" data-clip="${escapeAttr(clipId)}">▶ 原声</button>` : ''}
      </div>
      ${en.snippet ? `<p class="rd-enc-snippet">${escapeHtml(trunc(en.snippet, 180))}</p>` : ''}
    </div>`;
  }).join('');
}

export async function hydrateCardEncounters(item) {
  if (!item || !item.id) return;
  try {
    let encs = await getEncountersForCard(item.id);
    if (encs && encs.length) S.cardEncountersCache.set(item.id, encs);
    if ((!encs || !encs.length) && Array.isArray(item.sentences) && item.sentences.length > 1) {
      encs = item.sentences.slice(0, 5).map((s, idx) => ({
        encounterId: `legacy_${idx}`,
        sourceType: 'article',
        url: idx === 0 ? (item.url || '') : '',
        title: idx === 0 ? (item.title || '') : '历史上下文',
        snippet: s,
        meta: {},
      }));
    }
    const box = document.getElementById(`rd-enc-${item.id}`);
    if (!box || !encs || !encs.length) return;
    box.innerHTML = renderEncountersHtml(encs);
    box.classList.remove('hidden');
    if (V.on) vScheduleMeasure();
  } catch (_) {}
}

export function detailHtml(x) {
  const secMeta = x && x.meta && Number(x.meta.videoTimeSec);
  const safeUrl = buildTimestampedUrl(x.url, Number.isFinite(secMeta) && secMeta > 0 ? secMeta : 0);
  const vTime = safeUrl ? formatVideoTime(safeUrl) : '';
  const actions = `
      ${safeUrl ? `<a class="btn primary d-seek-link" href="${escapeAttr(safeUrl)}" data-seek-url="${escapeAttr(safeUrl)}"${Number.isFinite(secMeta) && secMeta > 0 ? ` data-seek-sec="${Math.floor(secMeta)}"` : ''} target="_blank" rel="noreferrer">${vTime ? `回原文 ${escapeHtml(vTime)}` : '回原文'}</a>` : ''}
      <button class="btn d-speak" data-id="${escapeAttr(x.id)}" title="朗读">🔊 朗读</button>
      ${!isSentCard(x) && x.sentence ? `<button class="btn d-speak-ex" data-id="${escapeAttr(x.id)}" title="朗读例句">🔊 例句</button>` : ''}
      ${x.graduated === true ? '' : `<button class="btn d-master" data-id="${escapeAttr(x.id)}" title="直接置为毕业阶，15 天后再复习">标为已掌握</button>`}
      ${(x.graduated === true || (x.stage || 0) >= 4) ? `<button class="btn d-relearn" data-id="${escapeAttr(x.id)}" title="重置为第 0 阶并立即进入待复习；复习/忘记次数保留">回炉重学</button>` : ''}
      <button class="btn d-del" data-id="${escapeAttr(x.id)}">删除</button>
      <button class="btn ghost d-fold" data-id="${escapeAttr(x.id)}">收起</button>`;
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
  const formsBlock = Array.isArray(x.forms) && x.forms.length
    ? `<p class="kv"><strong>词形</strong> ${escapeHtml(x.forms.slice(0, 8).join(' · '))}</p>`
    : '';
  const revN = Number(x.reviews) || 0;
  const lapN = Number(x.lapses) || 0;
  const bf = backfillFsrs(x);
  const ret = computeRetrievability(x);
  const dueCountdown = formatDueCountdown(x);
  const fsrsSuffix = bf.stability > 0 && ret !== null
    ? ` <span class="rd-fsrs-meta">· ${escapeHtml(dueCountdown)} · 稳定度 ${Number(bf.stability.toFixed(1))}天 · 保留率 ${Math.round(ret * 100)}%</span>`
    : (dueCountdown ? ` <span class="rd-fsrs-meta">· ${escapeHtml(dueCountdown)}</span>` : '');
  if (isSentCard(x)) {
    return `
    <p class="rd-sent-badge">📃 句子卡</p>
    <h3 class="rd-word rd-sent-en">${escapeHtml(oneLine(x.sentence || x.word))}</h3>
    <p class="kv kv-sent-zh"><strong>中文译文</strong> ${escapeHtml(x.meaning || '')}</p>
    ${x.title ? `<p class="kv"><strong>来源</strong> ${escapeHtml(x.title)}</p>` : ''}
    ${tagsBlock}
    <p class="kv"><strong>复习</strong> ${escapeHtml(stageLabel(x.stage, x.graduated))} · ${revN} 次 · 忘了 ${lapN} 次${fsrsSuffix}</p>
    <div class="rd-encounters hidden" id="rd-enc-${escapeAttr(x.id)}"></div>
    <div class="detail-actions">${actions}</div>`;
  }
  return `
    <h3 class="rd-word">${escapeHtml(x.word)}</h3>
    <p class="kv">${escapeHtml(x.phonetic || '')} ${escapeHtml(x.pos || '')}</p>
    <p class="kv kv-meaning"><strong>释义</strong> <span class="meaning-text">${escapeHtml(x.meaning || '')}</span><button class="btn-mini d-edit" data-id="${escapeAttr(x.id)}" title="行内编辑释义">编辑</button></p>
    ${x.defEn ? `<p class="kv"><strong>英文</strong> ${escapeHtml(x.defEn)}</p>` : ''}
    ${x.sentence ? `<p class="kv"><strong>例句</strong> ${escapeHtml(x.sentence)}</p>` : ''}
    ${x.title ? `<p class="kv"><strong>来源</strong> ${escapeHtml(x.title)}</p>` : ''}
    ${formsBlock}
    ${famBlock}
    ${tagsBlock}
    <p class="kv"><strong>复习</strong> ${escapeHtml(stageLabel(x.stage, x.graduated))} · ${revN} 次 · 忘了 ${lapN} 次${fsrsSuffix}</p>
    <div class="rd-encounters hidden" id="rd-enc-${escapeAttr(x.id)}"></div>
    <div class="detail-actions">${actions}</div>`;
}

function rowTagsHtml(x) {
  const tags = userTags(x);
  if (!tags.length) return '';
  const shown = tags.slice(0, 2);
  const more = tags.length - shown.length;
  const chips = shown.map((t) => `<span class="row-tag" title="${escapeAttr(t)}">${escapeHtml(t)}</span>`).join('');
  return `<span class="row-tags">${chips}${more > 0 ? `<span class="row-tag more" title="${escapeAttr(tags.join('、'))}">+${more}</span>` : ''}</span>`;
}

export function rowHtml(x) {
  const open = S.expandedRows.has(x.id);
  const sent = isSentCard(x);
  const enFull = oneLine(sent ? (x.sentence || x.word) : x.word);
  const ankiChip = x.ankiedAt
    ? `<span class="row-anki" title="${escapeAttr(`已推送 Anki · ${fmtDay(x.ankiedAt)}`)}">已推</span>`
    : '';
  return `
      <div class="row${sent ? ' sent' : ''}${open ? ' open' : ''}${S.batchMode ? ' batchable' : ''}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}" data-id="${escapeAttr(x.id)}">
        ${S.batchMode ? `<input type="checkbox" class="row-check" data-id="${escapeAttr(x.id)}" aria-label="选择 ${escapeAttr(sent ? oneLine(x.meaning || '') : x.word || '')}"${S.selectedIds.has(x.id) ? ' checked' : ''} />` : ''}
        ${sent ? '<span class="row-sent-ico" title="句子卡">📃</span>' : ''}
        <span class="row-word"${sent ? ` title="${escapeAttr(enFull)}"` : ''}>${escapeHtml(sent ? trunc(enFull, 32) : x.word)}</span>
        <span class="row-meaning">${escapeHtml(sent ? trunc(x.meaning, 24) : oneLine(x.meaning))}</span>
        ${rowTagsHtml(x)}
        ${ankiChip}
        <span class="row-meta">${rowMeta(x)}</span>
      </div>${open ? `<div class="row-detail" data-for="${escapeAttr(x.id)}">${detailHtml(x)}</div>` : ''}`;
}

export function maxTs(items) {
  let m = 0;
  for (const x of items) {
    const t = Number((x && (x.updatedAt || x.createdAt)) || 0);
    if (t > m) m = t;
  }
  return m;
}

export function buildGroups(rows, mode) {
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
  if (S.filter !== 'recent') {
    const newestOf = (k, items) => (mode === 'tag' && k === TAG_UNGROUPED ? -Infinity : maxTs(items));
    const arr = [...groups.entries()].sort((a, b) => newestOf(b[0], b[1]) - newestOf(a[0], a[1]));
    groups.clear();
    for (const [k, v] of arr) groups.set(k, v);
    for (const v of groups.values()) v.sort((a, b) => String(a.word).localeCompare(String(b.word)));
  }
  return groups;
}

function renderSectionsHtml(rows) {
  const parts = [];
  let budget = renderLimit;
  let rendered = 0;
  const pushRows = (items) => {
    const take = Math.max(0, Math.min(budget, items.length));
    const shown = items.slice(0, take);
    for (let i = take; i < items.length; i += 1) {
      if (S.expandedRows.has(items[i].id)) shown.push(items[i]);
    }
    budget -= take;
    rendered += shown.length;
    if (shown.length) parts.push(shown.map(rowHtml).join(''));
    return shown.length > 0;
  };
  const pushGroups = (groups, isTag) => {
    const headHtml = (k, items, arrow) => {
      const cnt = isTag ? `（${items.length}词）` : `${items.length}词 · ${fmtDay(maxTs(items))}`;
      return `<div class="grp-head" role="button" tabindex="0" aria-expanded="${arrow === '▾' ? 'true' : 'false'}" data-g="${escapeAttr(k)}"><span class="grp-arrow">${arrow}</span><span class="grp-title">${escapeHtml(k)}</span><span class="grp-n">${cnt}</span></div>`;
    };
    for (const [k, items] of groups) {
      if (S.collapsedGroups.has(k)) {
        rendered += items.length;
        parts.push(headHtml(k, items, '▸'));
        continue;
      }
      const before = parts.length;
      const visible = pushRows(items);
      if (!visible && parts.length === before) continue;
      parts.splice(before, 0, headHtml(k, items, '▾'));
    }
  };
  if (S.sortMode === 'tag') {
    pushGroups(buildGroups(rows, 'tag'), true);
  } else if (S.sortMode !== 'group') {
    pushRows(rows);
  } else {
    pushGroups(buildGroups(rows, 'group'), false);
  }
  const remaining = rows.length - rendered;
  if (remaining > 0) {
    parts.push(`<button class="btn list-more" id="list-more" type="button">显示更多（剩余 ${remaining} 条）</button>`);
  }
  return parts.join('');
}

export function syncThisPageBtn() {
  const btn = $('btn-this-page');
  if (!btn) return;
  btn.classList.toggle('active', S.articleMode);
  btn.setAttribute('aria-pressed', S.articleMode ? 'true' : 'false');
}

export function syncThisWeekBtn() {
  const btn = $('btn-this-week');
  if (!btn) return;
  btn.classList.toggle('active', S.weekMode);
  btn.setAttribute('aria-pressed', S.weekMode ? 'true' : 'false');
}

export function weekArticleCount(rows) {
  const keys = new Set();
  const titleToKey = new Map();
  for (const x of Array.isArray(rows) ? rows : []) {
    const key = articleUrlKey(x && x.url);
    if (!key) continue;
    keys.add(key);
    const t = String((x && x.title) || '').trim();
    if (t && !titleToKey.has(t)) titleToKey.set(t, key);
  }
  const loneTitles = new Set();
  for (const x of Array.isArray(rows) ? rows : []) {
    if (articleUrlKey(x && x.url)) continue;
    const t = String((x && x.title) || '').trim();
    if (!t) continue;
    if (!titleToKey.has(t)) loneTitles.add(t);
  }
  return keys.size + loneTitles.size;
}

function renderThisPageBars(rows) {
  const tip = $('rv-thispage-tip');
  const sum = $('rv-page-summary');
  if (!tip || !sum) return;
  if (!S.articleMode) {
    tip.textContent = '';
    tip.classList.add('hidden');
    sum.innerHTML = '';
    sum.classList.add('hidden');
    return;
  }
  if (S.articleTip) {
    tip.textContent = `无法识别当前文章：${S.articleTip}`;
    tip.classList.remove('hidden');
    sum.innerHTML = '';
    sum.classList.add('hidden');
    return;
  }
  tip.textContent = '';
  tip.classList.add('hidden');
  sum.classList.remove('hidden');
  const n = rows.length;
  const m = rows.reduce((acc, x) => acc + (isDue(x) ? 1 : 0), 0);
  sum.innerHTML = `<span class="rv-page-sum-text">本篇 <b>${n}</b> 词 · 待复习 <b>${m}</b></span>`
    + `<button class="btn-mini rv-page-review-btn" id="btn-review-this-page" type="button" title="只考本篇到期的词：先按本篇过滤、再按每日新词限额放行新词（超限新词不出现在队列）">复习本篇</button>`;
  const rbtn = document.getElementById('btn-review-this-page');
  if (rbtn) rbtn.addEventListener('click', startThisPageReview);
}

function renderWeekBar(rows) {
  const el = $('rv-week-summary');
  if (!el) return;
  if (!S.weekMode) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  const monday = weekMondayStart();
  const weekRows = S.list.filter((x) => Number(x.createdAt || 0) >= monday);
  const n = weekArticleCount(weekRows);
  const m = rows.length;
  const k = rows.reduce((acc, x) => acc + (isDue(x) ? 1 : 0), 0);
  el.classList.remove('hidden');
  el.innerHTML = `<span class="rv-week-sum-text">本周 <b>${n}</b> 篇 · <b>${m}</b> 词 · 待复习 <b>${k}</b></span>`
    + `<button class="btn-mini rv-week-review-btn" id="btn-review-week" type="button" title="只考本周到期的词：先按本周范围过滤、再按每日新词限额放行新词（超限新词不出现在队列）">复习本周</button>`;
  const rbtn = document.getElementById('btn-review-week');
  if (rbtn) {
    rbtn.disabled = m === 0;
    rbtn.addEventListener('click', startThisWeekReview);
  }
}

function renderChartFilterBar() {
  let bar = $('rv-chart-filter-bar');
  const hasFilter = !!(S.sourceTypeFilter || S.cefrFilter || S.stabilityFilter);
  if (!bar && !hasFilter) return;
  if (!bar) {
    const toolbar = document.querySelector('.toolbar');
    if (!toolbar) return;
    bar = document.createElement('div');
    bar.id = 'rv-chart-filter-bar';
    bar.className = 'rv-thispage-tip';
    toolbar.appendChild(bar);
  }
  if (!hasFilter) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    return;
  }
  const parts = [];
  if (S.sourceTypeFilter) parts.push(`来源:${S.sourceTypeFilter}`);
  if (S.cefrFilter) parts.push(`CEFR:${S.cefrFilter}`);
  if (S.stabilityFilter) parts.push(`稳定度:${S.stabilityFilter}`);
  bar.classList.remove('hidden');
  bar.innerHTML = `<span>图表筛选：${parts.map(escapeHtml).join(' · ')}</span> <button type="button" class="btn-mini" id="btn-clear-chart-filter">清除</button>`;
  document.getElementById('btn-clear-chart-filter')?.addEventListener('click', () => {
    S.sourceTypeFilter = '';
    S.cefrFilter = '';
    S.stabilityFilter = '';
    _deps.renderOverview();
    renderList();
  });
}

export function renderList(opts = {}) {
  const t0 = performance.now();
  const el = $('list');
  if (!el) return;
  const rows = filtered();
  renderThisPageBars(rows);
  renderWeekBar(rows);
  renderChartFilterBar();
  if (!opts.keepLimit) renderLimit = PAGE_SIZE;
  const ids = new Set(rows.map((x) => x.id));
  for (const id of [...S.expandedRows]) if (!ids.has(id)) S.expandedRows.delete(id);
  if (!rows.length) {
    vDeactivate(el);
    el.innerHTML = '<div class="empty">暂无词条<br/>在新闻、𝕏、YouTube、Twitch 或 PDF 中查词并点 ★ 收藏</div>';
    V.lastRenderMs = performance.now() - t0;
    return;
  }
  if (rows.length > VIRTUAL_THRESHOLD) {
    vRender(el, rows, opts);
  } else {
    vDeactivate(el);
    el.innerHTML = renderSectionsHtml(rows);
    for (const id of S.expandedRows) {
      const item = rows.find((x) => x.id === id);
      if (item) hydrateCardEncounters(item);
    }
  }
  V.lastRenderMs = performance.now() - t0;
}

export async function toggleThisPage() {
  if (!S.articleMode) {
    if (S.weekMode) {
      S.weekMode = false;
      syncThisWeekBtn();
    }
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_ARTICLE' });
    } catch (_) {
      res = null;
    }
    S.articleMode = true;
    if (res && res.ok) {
      S.articleFilter = { url: String(res.url || ''), title: String(res.title || ''), host: String(res.host || '') };
      S.articleTip = '';
    } else {
      S.articleFilter = null;
      S.articleTip = String((res && res.error) || '读取活动标签页失败');
    }
  } else {
    S.articleMode = false;
    S.articleFilter = null;
    S.articleTip = '';
  }
  syncThisPageBtn();
  renderList();
}

export function toggleThisWeek() {
  if (!S.weekMode) {
    S.weekMode = true;
    if (S.articleMode) {
      S.articleMode = false;
      S.articleFilter = null;
      S.articleTip = '';
      syncThisPageBtn();
    }
  } else {
    S.weekMode = false;
  }
  syncThisWeekBtn();
  renderList();
}

function startThisPageReview() {
  if (!S.articleMode || !S.articleFilter) return;
  const ids = filtered().map((x) => x.id);
  if (!ids.length) return;
  S.reviewFilterIds = ids.slice();
  _deps.startReview();
}

function startThisWeekReview() {
  if (!S.weekMode) return;
  const ids = filtered().map((x) => x.id);
  if (!ids.length) return;
  S.reviewFilterIds = ids.slice();
  _deps.startReview();
}

export function toggleRow(rowEl) {
  const id = rowEl.dataset.id;
  const item = S.list.find((x) => x.id === id);
  if (!item) return;
  if (S.expandedRows.has(id)) {
    S.expandedRows.delete(id);
    if (V.on) { vDetail(id, false); return; }
    rowEl.classList.remove('open');
    rowEl.setAttribute('aria-expanded', 'false');
    const nxt = rowEl.nextElementSibling;
    if (nxt && nxt.classList.contains('row-detail')) nxt.remove();
  } else {
    S.expandedRows.add(id);
    if (V.on) { vDetail(id, true, item); return; }
    rowEl.classList.add('open');
    rowEl.setAttribute('aria-expanded', 'true');
    const det = document.createElement('div');
    det.className = 'row-detail';
    det.dataset.for = id;
    det.innerHTML = detailHtml(item);
    rowEl.after(det);
    hydrateCardEncounters(item);
  }
}

export function closeExpanded(id) {
  S.expandedRows.delete(id);
  if (V.on) { vDetail(id, false); return; }
  const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  row.classList.remove('open');
  row.setAttribute('aria-expanded', 'false');
  const nxt = row.nextElementSibling;
  if (nxt && nxt.classList.contains('row-detail')) nxt.remove();
}

export function renderDomainFilter() {
  const sel = $('src-filter');
  if (!sel) return;
  try {
    const hostCounts = new Map();
    for (const x of S.list) {
      const h = hostOf(x && x.url);
      if (h) hostCounts.set(h, (hostCounts.get(h) || 0) + 1);
    }
    const hosts = [...hostCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20)
      .map((en) => en[0]);
    const cur = S.domainFilter && hosts.includes(S.domainFilter) ? S.domainFilter : '';
    S.domainFilter = cur;
    sel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = '全部来源';
    sel.appendChild(optAll);
    for (const h of hosts) {
      const o = document.createElement('option');
      o.value = h;
      o.textContent = h;
      sel.appendChild(o);
    }
    sel.value = cur;
  } catch (_) {}
}

export function tagUsageMap() {
  const counts = new Map();
  for (const x of S.list || []) for (const t of userTags(x)) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

export function tagUsageList() {
  return [...tagUsageMap().entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function renderTagFilter() {
  const sel = $('tag-filter');
  if (!sel) return;
  try {
    const tags = allTags(S.list);
    const counts = tagUsageMap();
    const cur = S.tagFilter && tags.includes(S.tagFilter) ? S.tagFilter : '';
    S.tagFilter = cur;
    sel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = '全部标签';
    sel.appendChild(optAll);
    for (const t of tags) {
      const o = document.createElement('option');
      o.value = t;
      const n = counts.get(t) || 0;
      o.textContent = n > 0 ? `${t}（${n}）` : t;
      sel.appendChild(o);
    }
    sel.value = cur;
  } catch (_) {}
}

export function renderTagDatalist() {
  const dl = $('tag-suggest');
  if (!dl) return;
  try {
    dl.innerHTML = '';
    for (const t of allTags(S.list)) {
      const o = document.createElement('option');
      o.value = t;
      dl.appendChild(o);
    }
  } catch (_) {}
}

function detailElFor(id) {
  return document.querySelector(`.row-detail[data-for="${CSS.escape(id)}"]`);
}

function refreshAfterLocalMutation({ keepScroll = true } = {}) {
  renderDomainFilter();
  renderTagFilter();
  renderTagDatalist();
  _deps.renderStats();
  _deps.renderOverview();
  renderList({ keepLimit: true, keepScroll });
}

function startEditMeaning(id) {
  const item = S.list.find((x) => x.id === id);
  const kv = detailElFor(id)?.querySelector('.kv-meaning');
  if (!item || !kv || kv.querySelector('textarea')) return;
  try {
    kv.classList.add('editing');
    kv.innerHTML = '';
    const strong = document.createElement('strong');
    strong.textContent = '释义';
    const box = document.createElement('span');
    box.className = 'edit-meaning-box';
    const ta = document.createElement('textarea');
    ta.className = 'edit-meaning-input';
    ta.rows = 2;
    ta.placeholder = '编辑释义（Enter 保存，Esc 取消）';
    ta.value = String(item.meaning || '');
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
    ta.setSelectionRange(ta.value.length, ta.value.length);
    btnSave.addEventListener('click', () => saveMeaningEdit(id, ta.value));
    btnCancel.addEventListener('click', () => cancelEditMeaning(id));
    ta.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); saveMeaningEdit(id, ta.value); }
      else if (ev.key === 'Escape') { ev.preventDefault(); cancelEditMeaning(id); }
    });
  } catch (_) {}
}

function cancelEditMeaning(id) {
  const item = S.list.find((x) => x.id === id);
  const det = detailElFor(id);
  if (det && item) det.innerHTML = detailHtml(item);
}

async function patchAndSyncCard(id, buildPatch) {
  const existing = S.list.find((x) => x && x.id === id);
  if (!existing) return null;
  const patch = typeof buildPatch === 'function' ? buildPatch(existing) : buildPatch;
  if (!patch) return null;
  const updated = await patchCard(id, patch);
  if (!updated) return null;
  upsertLocalCard(updated);
  return updated;
}

async function saveMeaningEdit(id, raw) {
  const meaning = String(raw ?? '').trim();
  try {
    const updated = await patchAndSyncCard(id, { meaning, updatedAt: Date.now() });
    if (!updated) return;
    refreshAfterLocalMutation();
  } catch (_) {
    cancelEditMeaning(id);
  }
}

async function addTag(id, raw) {
  const tag = String(raw ?? '').trim();
  if (!tag || !id) return;
  try {
    const updated = await patchAndSyncCard(id, (item) => {
      const tags = userTags(item);
      if (!tags.includes(tag)) tags.push(tag);
      return { tags, updatedAt: Date.now() };
    });
    if (updated) refreshAfterLocalMutation();
  } catch (_) {}
}

async function removeTag(id, rawTag) {
  const tag = String(rawTag ?? '');
  if (!tag || !id) return;
  try {
    const updated = await patchAndSyncCard(id, (item) => ({
      tags: userTags(item).filter((y) => y !== tag),
      updatedAt: Date.now(),
    }));
    if (updated) refreshAfterLocalMutation();
  } catch (_) {}
}

export async function markMastered(id) {
  try {
    const scale = S.settings && S.settings.fsrsIntervalScale;
    const now = Date.now();
    const updated = await patchAndSyncCard(id, (item) => ({
      stage: 4,
      graduated: true,
      graduatedAt: now,
      dueAt: nextDue(4, now, easeOf(item), scale),
      updatedAt: now,
    }));
    if (!updated) return;
    closeExpanded(id);
    refreshAfterLocalMutation();
  } catch (_) {}
}

export async function relearnWord(id) {
  try {
    const now = Date.now();
    const updated = await patchAndSyncCard(id, {
      stage: 0,
      graduated: false,
      dueAt: now,
      updatedAt: now,
    });
    if (!updated) return;
    closeExpanded(id);
    refreshAfterLocalMutation();
  } catch (_) {}
}

export function setBatchMode(on) {
  if (on && !$('review')?.classList.contains('hidden')) return;
  S.batchMode = on;
  if (!on) S.selectedIds.clear();
  const btn = $('btn-batch');
  if (btn) {
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.textContent = on ? '退出批量' : '批量';
  }
  $('batch-bar')?.classList.toggle('hidden', !on);
  document.body.classList.toggle('batch-mode', on);
  renderList({ keepLimit: true });
  updateBatchBar();
}

export function updateBatchBar() {
  const cnt = $('batch-count');
  if (cnt) cnt.textContent = `已选 ${S.selectedIds.size} 项`;
  for (const id of ['batch-clear', 'batch-master', 'batch-anki', 'batch-delete']) {
    const b = $(id);
    if (b) b.disabled = S.selectedIds.size === 0;
  }
}

export function syncBatchChecks() {
  document.querySelectorAll('#list .row-check').forEach((chk) => {
    chk.checked = S.selectedIds.has(chk.dataset.id);
  });
}

export async function batchDelete() {
  const ids = [...S.selectedIds];
  if (!ids.length) return;
  const items = S.list.filter((x) => ids.includes(x.id));
  const preview = items.map((x) => oneLine(x.word || x.meaning || '')).filter(Boolean).slice(0, 5).join('、');
  const confirmed = await confirmDialog({
    title: '批量删除词条',
    message: `将永久删除 ${ids.length} 项${preview ? `（${preview}${items.length > 5 ? ' 等' : ''}）` : ''}，删除后不可恢复。`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    if (ids.length <= 40) {
      for (const id of ids) {
        await deleteCard(id);
        removeLocalCard(id);
      }
      refreshAfterLocalMutation();
    } else {
      await withVocabLock(async () => {
        const cur = await getVocab();
        const idSet = new Set(ids);
        await saveVocab(cur.filter((x) => !idSet.has(x.id)));
      });
      S.selectedIds.clear();
      await _deps.refresh();
    }
    showToast(`已删除 ${ids.length} 项`, { type: 'ok' });
  } catch (_) {}
}

export async function batchMarkMastered() {
  const ids = [...S.selectedIds];
  if (!ids.length) return;
  try {
    const now = Date.now();
    const scale = S.settings && S.settings.fsrsIntervalScale;
    const idSet = new Set(ids);
    const updatedCards = [];
    for (const x of S.list) {
      if (!x || !idSet.has(x.id)) continue;
      updatedCards.push({
        ...x,
        stage: 4,
        graduated: true,
        graduatedAt: now,
        dueAt: nextDue(4, now, easeOf(x), scale),
        updatedAt: now,
      });
    }
    if (updatedCards.length) {
      await patchCards(updatedCards);
      for (const c of updatedCards) upsertLocalCard(c);
      refreshAfterLocalMutation();
    }
    showToast(`已将 ${ids.length} 项标为已掌握`, { type: 'ok' });
  } catch (_) {}
}

export function bindListEvents() {
  configureVirtualList({
    rowHtml,
    detailHtml,
    buildGroups,
    maxTs,
    hydrateCardEncounters,
  });

  const listEl = $('list');
  if (!listEl || listEl.dataset.bound === '1') return;
  listEl.dataset.bound = '1';

  listEl.addEventListener('click', (ev) => {
    const chk = ev.target.closest('.row-check');
    if (chk) return;
    const head = ev.target.closest('.grp-head');
    if (head) {
      const g = head.dataset.g;
      if (S.collapsedGroups.has(g)) S.collapsedGroups.delete(g);
      else S.collapsedGroups.add(g);
      renderList({ keepLimit: true });
      return;
    }
    const del = ev.target.closest('.d-del');
    if (del) {
      const id = del.dataset.id;
      const item = S.list.find((x) => x.id === id);
      if (!item) return;
      confirmDialog({
        title: '删除词条',
        message: `确认删除「${oneLine(item.word || item.meaning || '')}」？`,
        confirmText: '删除',
        danger: true,
      }).then((ok) => {
        if (!ok) return;
        return deleteCard(id).then(() => {
          removeLocalCard(id);
          closeExpanded(id);
          refreshAfterLocalMutation();
        });
      }).catch(() => {});
      return;
    }
    const fold = ev.target.closest('.d-fold');
    if (fold) { closeExpanded(fold.dataset.id); return; }
    const speakBtn = ev.target.closest('.d-speak');
    if (speakBtn) {
      const item = S.list.find((x) => x.id === speakBtn.dataset.id);
      if (item) speakText(isSentCard(item) ? (item.sentence || item.word) : item.word);
      return;
    }
    const speakExBtn = ev.target.closest('.d-speak-ex');
    if (speakExBtn) {
      const item = S.list.find((x) => x.id === speakExBtn.dataset.id);
      if (item && item.sentence) speakText(item.sentence);
      return;
    }
    const seekLink = ev.target.closest('.d-seek-link');
    if (seekLink && seekLink.dataset.seekUrl) {
      ev.preventDefault();
      openOrSeekUrl(seekLink.dataset.seekUrl, Number(seekLink.dataset.seekSec || 0));
      return;
    }
    const clipBtn = ev.target.closest('.d-play-clip');
    if (clipBtn && clipBtn.dataset.clip) {
      playMediaClip(clipBtn.dataset.clip, 1).then((ok) => {
        if (!ok) showToast('原声片段不存在或已过期清理', { type: 'warn' });
      });
      return;
    }
    const famChip = ev.target.closest('.family-chip');
    if (famChip) {
      const targetId = famChip.dataset.id;
      if (targetId) {
        S.expandedRows.add(targetId);
        renderList({ keepLimit: true });
        const row = document.querySelector(`#list .row[data-id="${CSS.escape(targetId)}"]`);
        if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      return;
    }
    const master = ev.target.closest('.d-master');
    if (master) { markMastered(master.dataset.id); return; }
    const relearn = ev.target.closest('.d-relearn');
    if (relearn) { relearnWord(relearn.dataset.id); return; }
    const edit = ev.target.closest('.d-edit');
    if (edit) { startEditMeaning(edit.dataset.id); return; }
    const tagDel = ev.target.closest('.tag-del');
    if (tagDel) { removeTag(tagDel.dataset.id, tagDel.dataset.tag); return; }
    const more = ev.target.closest('.list-more');
    if (more) { renderLimit += PAGE_SIZE; renderList({ keepLimit: true }); return; }
    const row = ev.target.closest('.row');
    if (row) toggleRow(row);
  });

  listEl.addEventListener('change', (ev) => {
    const chk = ev.target;
    if (!chk || !chk.classList || !chk.classList.contains('row-check') || !S.batchMode) return;
    if (chk.checked) S.selectedIds.add(chk.dataset.id);
    else S.selectedIds.delete(chk.dataset.id);
    updateBatchBar();
  });

  listEl.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const inp = ev.target && ev.target.classList && ev.target.classList.contains('tag-add-input') ? ev.target : null;
    if (inp) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addTag(inp.dataset.id, inp.value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        inp.value = '';
      }
      return;
    }
    if (ev.key === 'Enter' || ev.key === ' ') {
      const head = ev.target && ev.target.classList && ev.target.classList.contains('grp-head') ? ev.target : null;
      if (head) { ev.preventDefault(); head.click(); return; }
      const row = ev.target && ev.target.classList && ev.target.classList.contains('row') ? ev.target : null;
      if (row) { ev.preventDefault(); row.click(); }
    }
  });
}
