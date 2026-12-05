// 侧栏总编排入口：装配 store / overview / virtual-list / list-view / modals / review-session / export-menu / companion
import { getVocab, getLastVocabWriteError, getSettings, saveSettings } from '../lib/storage.js';
import { hasIndexedDB, idbGetAll } from '../lib/idb.js';
import { filterDue, weekMondayStart, countReviewedToday, streakDays } from '../lib/srs.js';
import {
  $,
  S,
  escapeHtml,
  ensureSearchBlob,
  upsertLocalCard,
  removeLocalCard,
  applyThemeMode,
  updateStorageWarn,
  ensureInflectionLoaded,
  formatVideoTime,
} from './store.js';
import { V, vBodyEl, vCalibrate, vPaint, vRelayout, getAnchorLog } from './virtual-list.js';
import {
  loadReadStats,
  forecast14Days,
  leechWords,
  ovTrendContentHtml,
  renderOverview,
} from './overview.js';
import {
  configureListView,
  matchArticle,
  filtered,
  wordFamilyMatches,
  renderList,
  toggleThisPage,
  toggleThisWeek,
  syncThisWeekBtn,
  weekArticleCount,
  renderDomainFilter,
  renderTagFilter,
  renderTagDatalist,
  setBatchMode,
  syncBatchChecks,
  updateBatchBar,
  batchMarkMastered,
  batchDelete,
  bindListEvents,
} from './list-view.js';
import {
  configureModals,
  tagOpsOpen,
  closeTagOps,
  ankiPushOpen,
  getAnkiPushPanel,
  cancelAnkiPush,
  batchPushAnki,
  bindModalEvents,
} from './modals.js';
import {
  configureReviewSession,
  isReviewOpen,
  isReviewFlipped,
  isReviewPendingNext,
  currentItemInputActive,
  buildDueQueue,
  clozeMatchFor,
  startReview,
  startMistakeDrill,
  flipReview,
  gradeReview,
  skipReviewCard,
  exitReview,
  srsLineText,
  refreshActiveCardSrs,
  speakCurrentCard,
  speakCurrentExample,
  undoLastGrade,
  spellEditDistance,
  bindReviewEvents,
} from './review-session.js';
import {
  configureExportMenu,
  exportMenuOpen,
  syncExportMenuAria,
  applyCsvTplChecks,
  bindExportEvents,
} from './export-menu.js';
import { createCompanionController } from './companion.js';

function renderStats() {
  const now = Date.now();
  const dueQ = buildDueQueue();
  const due = dueQ.length;
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todaySaved = S.list.filter((x) => Number(x && x.createdAt || 0) >= todayStart.getTime()).length;
  const todayReviewed = countReviewedToday(S.list, now);
  const el = $('stats');
  if (el) el.textContent = `共 ${S.list.length} · 待复习 ${due} · 今日收 ${todaySaved}`;

  const btnReview = $('btn-review');
  if (btnReview) btnReview.textContent = due > 0 ? `开始复习 (${due})` : '开始复习';

  const bar = $('today-bar');
  if (!bar) return;
  const goalRaw = S.settings && S.settings.dailyGoal !== undefined ? Number(S.settings.dailyGoal) : 20;
  const goal = Number.isFinite(goalRaw) ? Math.max(0, Math.floor(goalRaw)) : 20;
  const hideBar = goal <= 0 || S.list.length === 0 || S.workspaceTab !== 'vocab' || isReviewOpen();
  if (hideBar) {
    bar.classList.add('hidden');
    return;
  }
  const pct = Math.min(100, Math.round((todayReviewed / goal) * 100));
  const done = todayReviewed >= goal;
  const streak = streakDays(S.list, now);
  bar.classList.remove('hidden');
  bar.classList.toggle('goal-done', done);
  const txtEl = $('today-bar-text');
  if (txtEl) {
    txtEl.innerHTML = done
      ? `今日目标达成 ✓ · 已复习 <b>${todayReviewed}</b> 词`
      : `今日复习 <b>${todayReviewed}</b> / ${goal}${due > 0 ? ` · 待复习 ${due}` : ' · 待复习已清空 ✓'}`;
  }
  const strkEl = $('today-bar-streak');
  if (strkEl) strkEl.textContent = streak > 0 ? `🔥 连续 ${streak} 天` : `今日新收 ${todaySaved}`;
  const fillEl = $('today-bar-fill');
  if (fillEl) fillEl.style.width = `${pct}%`;
}

async function loadEncountersSummary() {
  if (!hasIndexedDB()) {
    S.encountersList = [];
    S.encountersLoaded = true;
    return;
  }
  try {
    S.encountersList = await idbGetAll('encounters');
    S.encountersLoaded = true;
  } catch (_) {
    S.encountersList = [];
    S.encountersLoaded = true;
  }
}

export async function refresh(opts = {}) {
  const t0 = performance.now();
  const ovOpen = !!$('overview')?.open;
  const [nextList, readWeek] = await Promise.all([
    getVocab(),
    loadReadStats(),
    ovOpen ? loadEncountersSummary() : Promise.resolve(),
  ]);
  S.list = nextList;
  for (const x of S.list) ensureSearchBlob(x);
  S.ovTrendCache = '';
  if (!ovOpen) S.encountersLoaded = false;
  S.readStatsTodaySec = readWeek.todaySec;
  S.readStatsWeek = readWeek;
  renderDomainFilter();
  renderTagFilter();
  renderTagDatalist();
  renderStats();
  renderOverview(buildDueQueue);
  renderList(opts);
  updateStorageWarn();
  V.lastRefreshMs = performance.now() - t0;
}

configureListView({
  refresh,
  renderStats,
  renderOverview: () => renderOverview(buildDueQueue),
  startReview,
});
configureModals({ refresh });
configureReviewSession({ refresh, renderStats });
configureExportMenu({ refresh });

// —— UI 绑定 ——
const companion = createCompanionController({
  getVocabList: () => S.list,
  getSettings: () => S.settings,
  onSavedWord: () => { refresh().catch(() => {}); },
});

function setWorkspaceTab(tab) {
  S.workspaceTab = tab === 'companion' ? 'companion' : 'vocab';
  const isCmp = S.workspaceTab === 'companion';
  $('tab-vocab')?.classList.toggle('active', !isCmp);
  $('tab-vocab')?.setAttribute('aria-selected', String(!isCmp));
  $('tab-companion')?.classList.toggle('active', isCmp);
  $('tab-companion')?.setAttribute('aria-selected', String(isCmp));

  $('companion')?.classList.toggle('hidden', !isCmp);
  $('overview')?.classList.toggle('hidden', isCmp);
  document.querySelector('.toolbar')?.classList.toggle('hidden', isCmp);
  $('list')?.classList.toggle('hidden', isCmp);
  document.querySelector('.about')?.classList.toggle('hidden', isCmp);
  if (isCmp) {
    $('today-bar')?.classList.add('hidden');
    $('review')?.classList.add('hidden');
    companion.open();
  } else {
    companion.stopStream();
    renderStats();
    if (V.on) { vCalibrate(vBodyEl() || $('list')); vRelayout(); }
  }
}

function bindToolbarAndFilters() {
  const SEARCH_DEBOUNCE_MS = 250;
  const SEARCH_DEBOUNCE_MIN_WORDS = 300;
  let searchTimer = 0;

  $('search')?.addEventListener('input', (e) => {
    S.query = e.target.value.trim();
    clearTimeout(searchTimer);
    if (!S.query || S.list.length <= SEARCH_DEBOUNCE_MIN_WORDS) {
      renderList();
      return;
    }
    searchTimer = setTimeout(renderList, SEARCH_DEBOUNCE_MS);
  });

  const chips = Array.from(document.querySelectorAll('.chip'));
  const chipTablist = document.querySelector('.filters');
  if (chipTablist) chipTablist.setAttribute('aria-label', '生词本筛选');
  chips.forEach((btn) => btn.setAttribute('role', 'tab'));
  function syncChipsAria() {
    chips.forEach((b) => {
      const active = b.classList.contains('active');
      b.setAttribute('aria-selected', String(active));
      b.tabIndex = active ? 0 : -1;
    });
  }
  syncChipsAria();
  chips.forEach((btn, i) => {
    btn.addEventListener('click', () => {
      chips.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      S.filter = btn.dataset.filter;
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
      chips[j].click();
    });
  });

  $('src-filter')?.addEventListener('change', (e) => {
    S.domainFilter = e.target.value || '';
    renderList();
  });
  $('tag-filter')?.addEventListener('change', (e) => {
    S.tagFilter = e.target.value || '';
    renderList();
  });

  function syncSortControls() {
    const btn = $('btn-sort-tag');
    if (btn) {
      btn.classList.toggle('active', S.sortMode === 'tag');
      btn.setAttribute('aria-pressed', S.sortMode === 'tag' ? 'true' : 'false');
    }
    const sel = $('sort-mode');
    if (sel && S.sortMode !== 'tag') sel.value = S.sortMode;
  }

  $('btn-sort-tag')?.addEventListener('click', () => {
    S.sortMode = S.sortMode === 'tag' ? 'group' : 'tag';
    syncSortControls();
    renderList();
  });
  $('sort-mode')?.addEventListener('change', (e) => {
    S.sortMode = e.target.value === 'alpha' || e.target.value === 'favtime' ? e.target.value : 'group';
    syncSortControls();
    renderList();
  });

  $('btn-this-page')?.addEventListener('click', () => toggleThisPage());
  $('btn-this-week')?.addEventListener('click', () => toggleThisWeek());
  $('btn-review-mistakes')?.addEventListener('click', () => startMistakeDrill());

  $('btn-batch')?.addEventListener('click', () => setBatchMode(!S.batchMode));
  $('batch-select-all')?.addEventListener('click', () => {
    S.selectedIds = new Set(filtered().map((x) => x.id));
    syncBatchChecks();
    updateBatchBar();
  });
  $('batch-clear')?.addEventListener('click', () => {
    S.selectedIds.clear();
    syncBatchChecks();
    updateBatchBar();
  });
  $('batch-master')?.addEventListener('click', batchMarkMastered);
  $('batch-anki')?.addEventListener('click', batchPushAnki);
  $('batch-delete')?.addEventListener('click', batchDelete);

  $('btn-settings')?.addEventListener('click', () => {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else window.open(chrome.runtime.getURL('src/options/options.html'));
  });

  $('btn-theme-toggle')?.addEventListener('click', async () => {
    const cur = S.settings && S.settings.themeMode;
    const next = cur === 'dark' ? 'light' : (cur === 'light' ? 'auto' : 'dark');
    applyThemeMode(next);
    try {
      S.settings = await saveSettings({ themeMode: next });
    } catch (_) {}
  });

  $('tab-vocab')?.addEventListener('click', () => setWorkspaceTab('vocab'));
  $('tab-companion')?.addEventListener('click', () => setWorkspaceTab('companion'));
}

function bindOverviewEvents() {
  $('overview')?.addEventListener('click', (ev) => {
    const longTailBtn = ev.target.closest('#btn-review-longtail');
    if (longTailBtn) {
      S.longTailMode = true;
      const ov = $('overview');
      if (ov) ov.open = false;
      startReview();
      return;
    }
    const leechBtn = ev.target.closest('#btn-review-leeches');
    if (leechBtn) {
      const ids = leechWords(S.list).map((x) => x.id);
      if (!ids.length) return;
      const ov = $('overview');
      if (ov) ov.open = false;
      S.reviewForceIds = ids;
      startReview();
      return;
    }
    const clearBtn = ev.target.closest('#btn-ov-clear-filter');
    if (clearBtn) {
      S.sourceTypeFilter = '';
      S.cefrFilter = '';
      S.stabilityFilter = '';
      renderOverview(buildDueQueue);
      renderList();
      return;
    }
    const srcEl = ev.target.closest('[data-srctype]');
    if (srcEl) {
      const val = srcEl.getAttribute('data-srctype') || '';
      S.sourceTypeFilter = S.sourceTypeFilter === val ? '' : val;
      renderOverview(buildDueQueue);
      renderList();
      return;
    }
    const cefrEl = ev.target.closest('[data-cefr]');
    if (cefrEl) {
      const val = cefrEl.getAttribute('data-cefr') || '';
      S.cefrFilter = S.cefrFilter === val ? '' : val;
      renderOverview(buildDueQueue);
      renderList();
      return;
    }
    const stabEl = ev.target.closest('[data-stab], [data-stability]');
    if (stabEl) {
      const val = stabEl.getAttribute('data-stab') || stabEl.getAttribute('data-stability') || '';
      S.stabilityFilter = S.stabilityFilter === val ? '' : val;
      renderOverview(buildDueQueue);
      renderList();
      return;
    }
    const row = ev.target.closest('.ov-plan-row');
    if (!row) return;
    const ov = $('overview');
    if (ov) ov.open = false;
    S.longTailMode = false;
    startReview();
  });

  $('overview')?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const row = ev.target && ev.target.closest ? ev.target.closest('.ov-plan-row') : null;
    if (!row) return;
    ev.preventDefault();
    row.click();
  });

  $('overview')?.addEventListener('toggle', () => {
    if (!$('overview')?.open) return;
    renderOverview(buildDueQueue, { force: true });
    if (!S.ovTrendCache) {
      const box = $('ov-trend');
      if (box) {
        S.ovTrendCache = ovTrendContentHtml(Date.now());
        box.innerHTML = `<p class="ov-trend-cap">📈 最近 8 周趋势</p>${S.ovTrendCache}`;
      }
    }
    if (!S.encountersLoaded) {
      loadEncountersSummary().then(() => {
        if ($('overview')?.open && S.encountersList.length) {
          renderOverview(buildDueQueue, { force: true });
        }
      }).catch(() => {});
    }
  });

  let aboutLoaded = false;
  $('about')?.addEventListener('toggle', async () => {
    if (!$('about')?.open || aboutLoaded) return;
    aboutLoaded = true;
    const body = $('about-body');
    try {
      const res = await fetch(chrome.runtime.getURL('src/data/_versions.json'));
      const v = await res.json();
      const rows = v.files.map((x) =>
        `<tr><td>${escapeHtml(x.f)}</td><td>${x.n ?? '—'}</td><td>${x.kb}KB</td><td>${escapeHtml(x.mtime)}</td></tr>`).join('');
      body.innerHTML = `<p class="about-ext">扩展 v${escapeHtml(v.ext)} · 数据戳 ${escapeHtml(v.generated)}</p>
        <table class="about-table"><tr><th>文件</th><th>条数</th><th>大小</th><th>更新</th></tr>${rows}</table>`;
    } catch (_) {
      if (body) body.textContent = '版本信息加载失败';
    }
  });
}

function bindGlobalKeyboard() {
  const GRADE_KEYS = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' };
  const isTypingTarget = (e) => {
    const t = e.target;
    if (!t) return false;
    const tag = String(t.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || !!t.isContentEditable;
  };

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const panel = ankiPushOpen() ? getAnkiPushPanel() : (tagOpsOpen() ? $('tag-ops') : null);
    if (!panel) return;
    const focusables = Array.from(panel.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])'))
      .filter((el) => !el.disabled && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (!panel.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ankiPushOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      cancelAnkiPush();
      return;
    }
    if (!isReviewOpen()) {
      if (e.key === 'Escape' && tagOpsOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        closeTagOps();
        return;
      }
      if (e.key === 'Escape' && exportMenuOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        $('export-menu')?.classList.add('hidden');
        syncExportMenuAria();
        return;
      }
      const onRowCheck = !!(e.target && e.target.classList && e.target.classList.contains('row-check'));
      if (e.key === 'Escape' && S.articleMode && !S.batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleThisPage();
        return;
      }
      if (e.key === 'Escape' && S.weekMode && !S.batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleThisWeek();
        return;
      }
      if (e.key === 'Escape' && S.batchMode && (!isTypingTarget(e) || onRowCheck) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setBatchMode(false);
      }
      return;
    }
    if (e.key === 'Escape' && !isTypingTarget(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      exitReview();
      return;
    }
    const interactiveEl = e.target && e.target.closest ? e.target.closest('button, a, summary, [role="button"], [role="tab"]') : null;
    const onInteractiveControl = !!(interactiveEl && interactiveEl.offsetParent !== null);
    if (e.key === ' ' && !isTypingTarget(e) && !onInteractiveControl) {
      e.preventDefault();
      if (!isReviewFlipped() && currentItemInputActive()) return;
      if (!isReviewFlipped() || isReviewPendingNext()) flipReview();
    }
    if (e.key === 'Enter' && isReviewFlipped() && !isReviewPendingNext() && !isTypingTarget(e) && !onInteractiveControl) {
      e.preventDefault();
      gradeReview('good');
    }
    const grade = GRADE_KEYS[e.key];
    if (grade && isReviewFlipped() && !isReviewPendingNext() && !isTypingTarget(e)) {
      e.preventDefault();
      gradeReview(grade);
    }
    if ((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
      e.preventDefault();
      skipReviewCard();
    }
    if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
      e.preventDefault();
      speakCurrentCard(0.75);
    }
    if ((e.key === 'a' || e.key === 'A') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
      e.preventDefault();
      speakCurrentCard();
    }
    if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e)) {
      e.preventDefault();
      speakCurrentExample();
    }
    if ((e.key === 'z' || e.key === 'Z') && !e.altKey && (!isTypingTarget(e) || e.ctrlKey || e.metaKey)) {
      if (!isTypingTarget(e)) {
        e.preventDefault();
        undoLastGrade();
      }
    }
  });
}

// —— 扩展消息与存储同步 ——
let rvReviewConsumedGen = 0;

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

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'REVIEW_MODE') {
    if (S.workspaceTab !== 'vocab') setWorkspaceTab('vocab');
    if (!(msg.gen != null && msg.gen === rvReviewConsumedGen)) startReview();
  } else if (msg?.type === 'OPEN_COMPANION_TAB') {
    setWorkspaceTab('companion');
  } else if (msg?.type === 'CARD_UPDATED') {
    S.lastLocalCardUpdateTs = Date.now();
    const delId = msg.deletedId || (msg.action === 'delete' ? msg.cardId : '');
    if (delId) removeLocalCard(delId);
    else if (msg.card) upsertLocalCard(msg.card);
    if (isReviewOpen()) {
      S.dirtyListAfterReview = true;
      renderStats();
    } else {
      renderDomainFilter();
      renderTagFilter();
      renderTagDatalist();
      renderStats();
      renderOverview(buildDueQueue);
      renderList({ keepLimit: true, keepScroll: true });
    }
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.vocab || changes.rvVocabRev)) {
    // 刚由 CARD_UPDATED 增量合并过，跳过紧随其后的 rvVocabRev 全量刷新（消除双次重绘）
    if (!changes.vocab && changes.rvVocabRev && (Date.now() - S.lastLocalCardUpdateTs) < 800) {
      return;
    }
    if (isReviewOpen()) S.dirtyListAfterReview = true;
    else refresh().catch(() => {});
  }
  if (area === 'sync' && changes.settings) {
    getSettings().then((s) => {
      S.settings = s;
      applyThemeMode(s && s.themeMode);
      applyCsvTplChecks();
      renderStats();
      renderOverview(buildDueQueue);
      if (isReviewOpen()) refreshActiveCardSrs();
    }).catch(() => {});
  }
});

let vScrollRaf = 0;
window.addEventListener('scroll', () => {
  if (!V.on || vScrollRaf) return;
  vScrollRaf = requestAnimationFrame(() => {
    vScrollRaf = 0;
    vPaint(false);
  });
}, { passive: true });
window.addEventListener('resize', () => { if (V.on) vPaint(true); }, { passive: true });

bindListEvents();
bindModalEvents();
bindReviewEvents();
bindExportEvents();
bindToolbarAndFilters();
bindOverviewEvents();
bindGlobalKeyboard();
syncThisWeekBtn();

getSettings()
  .then((s) => {
    S.settings = s;
    applyThemeMode(s && s.themeMode);
    applyCsvTplChecks();
    return refresh();
  })
  .then(() => rvConsumeReviewPending())
  .catch(() => refresh().catch(() => {}));
ensureInflectionLoaded();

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
  anchorInfo: () => {
    const log = getAnchorLog();
    return log ? JSON.parse(JSON.stringify(log)) : null;
  },
  slotRowIds: () => V.slots.filter((s) => s.t === 'r').map((s) => s.x.id),
  matchArticle: (entry, url, title) => matchArticle(entry, url, title),
  thisPageInfo: () => ({ mode: S.articleMode, filter: S.articleFilter ? { ...S.articleFilter } : null, tip: S.articleTip }),
  weekMondayStart: (now) => weekMondayStart(now),
  weekArticleCount: (rows) => weekArticleCount(rows),
  weekInfo: () => ({ mode: S.weekMode }),
  spellEditDistance: (a, b) => spellEditDistance(a, b),
  lastVocabWriteError: () => getLastVocabWriteError(),
  forecast14Days: (items, now) => forecast14Days(items, now),
  leechWords: (items) => leechWords(items),
  clozeMatchFor: (item) => clozeMatchFor(item),
  wordFamilyMatches: (item) => wordFamilyMatches(item),
  formatVideoTime: (u) => formatVideoTime(u),
  vHoverSize: () => V.hOver.size,
};
