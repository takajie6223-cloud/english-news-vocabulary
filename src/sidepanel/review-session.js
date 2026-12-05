// FSRS-5 复习会话引擎（支持翻面 / 拼写 / 填空 / 听写 / 搭配 / 长尾复习与原声回放）
import {
  getVocab,
  getSettings,
  saveSettings,
  putCard,
  safeHttpUrl,
  withVocabLock,
  getEncountersForCard,
  normalizeWord,
} from '../lib/storage.js';
import { toAnkiPushItems, downloadText, stamp } from '../lib/export.js';
import { idbGetAllByIndex, hasIndexedDB } from '../lib/idb.js';
import {
  filterDue,
  stageLabel,
  previewInterval,
  streakDays,
  easeOf,
  clampScale,
  countLearnedNewToday,
  countReviewedToday,
  applyDailyNewLimit,
  applyDailyReviewLimit,
  sortByRetentionUrgency,
  makeCloze,
  applyOverduePriority,
  backfillFsrs,
  computeRetrievability,
  clampRetention,
} from '../lib/srs.js';
import {
  $,
  S,
  escapeHtml,
  escapeAttr,
  oneLine,
  trunc,
  isSentCard,
  hostOf,
  formatVideoTime,
  formatSecClock,
  buildTimestampedUrl,
  openOrSeekUrl,
  upsertLocalCard,
  saveVocab,
  ensureInflectionLoaded,
  allInflectionFormsFor,
  spellVariantsFor,
  stopActiveClipAudio,
  stopActiveTtsAudio,
  playMediaClip,
  speakText,
  prefetchSpeakText,
  autoPronounce,
} from './store.js';
import { V, vBodyEl, vCalibrate, vRelayout } from './virtual-list.js';
import { setBatchMode } from './list-view.js';
import { sendAnkiPushBatched } from './modals.js';
import { generateLocalQuizFallback, exportSessionDailyMarkdown } from './quiz-and-wrapup.js';
import { showToast } from './toast.js';

let _deps = {
  refresh: async () => {},
  renderStats: () => {},
};

export function configureReviewSession(deps) {
  _deps = { ..._deps, ...(deps || {}) };
}

let reviewQueue = [];
let reviewIndex = 0;
let flipped = false;
let pendingNext = false;
let sessionCounts = { again: 0, hard: 0, good: 0, easy: 0 };
let reviewStartedAt = 0;
let spellMode = false;
let clozeMode = false;
let dictationMode = false;
let collocDrillMode = false;
let quizMode = false;
let requeueMode = false;
let currentClozeTarget = '';
let currentCollocPrompt = null;
let currentQuizItem = null;
let quizItemsMap = new Map();
let quizFetching = false;
let quizChoiceLocked = false;
let currentAudioClipId = '';
let sessionAgainIds = [];
let sessionReviewedIds = [];
let relearnBusy = false;
let spellHintRevealed = 0;
let grading = false;
let spellSubmitting = false;
let lastGradeSnapshot = null; // 单步撤销快照 { index, prevItem, grade, counted, againAdded, reviewedAdded, requeuedCard }

const RV_ENC_BADGES = {
  youtube: '🎬 YouTube',
  twitch: '🎮 Twitch',
  tweet: '𝕏 推文',
  article: '📰 新闻',
  pdf: '📄 PDF',
  epub: '📖 ePub',
  manual: '✍ 手动',
};

function syncUndoButton() {
  const btn = $('btn-rv-undo');
  if (btn) btn.classList.toggle('hidden', !lastGradeSnapshot);
}

function syncAutoSpeakButton() {
  const btn = $('btn-rv-auto-speak');
  if (!btn) return;
  const on = !!(S.settings && S.settings.autoPronounceReview);
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.textContent = on ? '🔊 自动发音:开' : '自动发音';
}

export function isReviewOpen() {
  return !$('review')?.classList.contains('hidden');
}

export function isReviewFlipped() {
  return flipped;
}

export function isReviewPendingNext() {
  return pendingNext;
}

export function buildDueQueue({ consumeFilter = false } = {}) {
  if (consumeFilter && Array.isArray(S.reviewForceIds) && S.reviewForceIds.length) {
    const forceSet = new Set(S.reviewForceIds);
    S.reviewForceIds = null;
    return S.list
      .filter((x) => x && x.graduated !== true && forceSet.has(x.id))
      .sort((a, b) => Number(b.lapses || 0) - Number(a.lapses || 0) || Number(a.dueAt || 0) - Number(b.dueAt || 0));
  }
  const now = Date.now();
  const base = filterDue(S.list, now, S.longTailMode ? { includeGraduated: true } : undefined).sort((a, b) => {
    const da = Number(a.dueAt || 0);
    const db = Number(b.dueAt || 0);
    if (da !== db) return da - db;
    return Number(a.stage || 0) - Number(b.stage || 0);
  });
  let q = (S.settings && S.settings.sortByRetrievability) ? sortByRetentionUrgency(base, now) : base;
  q = applyOverduePriority(q, !!(S.settings && S.settings.overduePriority));
  if (consumeFilter && Array.isArray(S.reviewFilterIds) && S.reviewFilterIds.length) {
    const set = new Set(S.reviewFilterIds);
    S.reviewFilterIds = null;
    q = q.filter((x) => set.has(x.id));
  }
  const limit = Number(S.settings && S.settings.dailyNewLimit) || 0;
  if (limit > 0) q = applyDailyNewLimit(q, limit, countLearnedNewToday(S.list, now), now);
  const revLimit = Number(S.settings && S.settings.dailyReviewLimit) || 0;
  if (revLimit > 0) q = applyDailyReviewLimit(q, revLimit, countReviewedToday(S.list, now));
  return q;
}

function spellActiveFor(item) {
  return !!spellMode && !!item && !isSentCard(item);
}

function spellHintText(word) {
  const w = String(word || '').trim();
  if (!w) return '';
  return /\s/.test(w) ? `含空格 · ${w.length} 个字符` : `${w.length} 个字母`;
}

function syncModeButton(id, active) {
  const btn = $(id);
  if (!btn) return;
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
}

function syncAllModeButtons() {
  syncModeButton('btn-spell', spellMode);
  syncModeButton('btn-cloze', clozeMode);
  syncModeButton('btn-dictation', dictationMode);
  syncModeButton('btn-colloc-drill', collocDrillMode);
  syncModeButton('btn-quiz', quizMode);
  syncModeButton('btn-requeue', requeueMode);
}

export function startMistakeDrill() {
  const candidates = S.list.filter((x) => {
    if (!x || x.graduated === true) return false;
    if (Number(x.lapses || 0) >= 2) return true;
    const key = normalizeWord(x.word);
    return key && S.cardCollocCache.has(key) && Number(x.lapses || 0) >= 1;
  });
  if (!candidates.length) {
    showToast('暂无高频遗忘（≥2次）或易混词条', { type: 'info' });
    return;
  }
  S.reviewForceIds = candidates.map((x) => x.id);
  startReview();
}

async function ensureQuizQueueLoaded() {
  if (!quizMode || quizFetching) return;
  const pendingCards = reviewQueue.slice(reviewIndex, reviewIndex + 8).filter((c) => c && !isSentCard(c) && !quizItemsMap.has(c.id));
  if (!pendingCards.length) return;
  quizFetching = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'QUIZ_GEN',
      cards: pendingCards.map((c) => ({
        id: c.id,
        word: c.word,
        meaning: c.meaning,
        sentence: c.sentence,
      })),
    }).catch(() => null);
    const serverItems = res && res.ok && Array.isArray(res.items) ? res.items : null;
    const chosen = (serverItems && serverItems.length)
      ? serverItems
      : generateLocalQuizFallback(pendingCards, makeCloze);
    for (const q of chosen) {
      if (q && q.cardId) quizItemsMap.set(q.cardId, q);
    }
  } finally {
    quizFetching = false;
    const cur = reviewQueue[reviewIndex];
    if (quizMode && cur && !flipped && isReviewOpen()) {
      applyFrontDisplayState(cur);
    }
  }
}

function getQuizItemFor(item) {
  if (!quizMode || !item || isSentCard(item)) return null;
  if (quizItemsMap.has(item.id)) return quizItemsMap.get(item.id);
  const local = generateLocalQuizFallback([item, ...S.list.slice(0, 8)], makeCloze).find((q) => q.cardId === item.id);
  if (local) quizItemsMap.set(item.id, local);
  return local || null;
}

export function clozeMatchFor(item) {
  if (!clozeMode || !item || isSentCard(item)) return null;
  const pool = [];
  const seen = new Set();
  const pushSent = (s) => {
    const t = String(s || '').trim();
    if (t && !seen.has(t)) { seen.add(t); pool.push(t); }
  };
  pushSent(item.sentence);
  if (Array.isArray(item.sentences)) {
    for (const s of item.sentences) pushSent(s);
  }
  const cachedEncs = S.cardEncountersCache.get(item.id);
  if (Array.isArray(cachedEncs)) {
    for (const en of cachedEncs) if (en && en.snippet) pushSent(en.snippet);
  }
  if (!pool.length) return null;

  const baseWord = String(item.word || '').trim();
  const forms = allInflectionFormsFor(item.word)
    .filter((f) => f !== baseWord.toLowerCase())
    .sort((a, b) => b.length - a.length);
  const startIdx = (Number(item.reviews) || 0) % pool.length;
  for (let offset = 0; offset < pool.length; offset += 1) {
    const sent = pool[(startIdx + offset) % pool.length];
    const exact = makeCloze(sent, item.word);
    if (exact !== null) return { text: exact, targetForm: baseWord };
    for (const form of forms) {
      const t = makeCloze(sent, form);
      if (t !== null) return { text: t, targetForm: form };
    }
  }
  return null;
}

function clozeTextFor(item) {
  const m = clozeMatchFor(item);
  return m ? m.text : null;
}

function collocDrillMatchFor(item) {
  if (!collocDrillMode || !item || isSentCard(item)) return null;
  const key = normalizeWord(item.word);
  const pairs = S.cardCollocCache.get(key);
  if (!Array.isArray(pairs) || !pairs.length) return null;
  const baseWord = String(item.word || '').trim();
  const forms = allInflectionFormsFor(item.word)
    .filter((f) => f !== baseWord.toLowerCase())
    .sort((a, b) => b.length - a.length);
  const startIdx = (Number(item.reviews) || 0) % pairs.length;
  for (let offset = 0; offset < pairs.length; offset += 1) {
    const p = pairs[(startIdx + offset) % pairs.length];
    if (!Array.isArray(p) || !p[0]) continue;
    const phrase = String(p[0]);
    const hint = String(p[1] || item.meaning || '');
    const exact = makeCloze(phrase, item.word);
    if (exact !== null) return { text: exact, hint, targetForm: baseWord };
    for (const form of forms) {
      const t = makeCloze(phrase, form);
      if (t !== null) return { text: t, hint, targetForm: form };
    }
  }
  return null;
}

function dictationActiveFor(item) {
  return !!dictationMode && !!item && !isSentCard(item);
}

export function currentItemInputActive() {
  const item = reviewQueue[reviewIndex];
  return !!item && inputActiveFor(item);
}

function inputActiveFor(item) {
  return spellActiveFor(item)
    || clozeTextFor(item) !== null
    || dictationActiveFor(item)
    || collocDrillMatchFor(item) !== null
    || getQuizItemFor(item) !== null;
}

function resetSpellHintBtn() {
  spellHintRevealed = 0;
  const btn = $('btn-spell-hint');
  if (!btn) return;
  btn.textContent = '提示';
  btn.disabled = false;
}

function onSpellHintClick(ev) {
  ev.stopPropagation();
  const item = reviewQueue[reviewIndex];
  const inp = $('spell-input');
  const btn = $('btn-spell-hint');
  if (!item || flipped || pendingNext || !inp || !btn) return;
  const w = String(currentClozeTarget || item.word || '').trim();
  if (!w) return;
  const maxReveal = Math.max(0, w.length - 1);
  if (spellHintRevealed >= maxReveal) return;
  spellHintRevealed += 1;
  inp.value = w.slice(0, spellHintRevealed);
  inp.focus();
  try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (_) {}
  btn.textContent = `提示(${spellHintRevealed})`;
  if (spellHintRevealed >= maxReveal) btn.disabled = true;
  updateSpellInputFeedback();
}

function resetSpellUi(item, spell, hintWord) {
  const wrap = $('rv-spell');
  const st = $('spell-status');
  const inp = $('spell-input');
  const hint = $('spell-hint');
  resetSpellHintBtn();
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

function focusSpellInput(item) {
  setTimeout(() => {
    const inp = $('spell-input');
    if (!inp || flipped) return;
    if ($('review')?.classList.contains('hidden')) return;
    if (reviewQueue[reviewIndex] !== item) return;
    inp.focus();
  }, 0);
}

export function updateNewQuota() {
  const el = $('new-quota');
  if (!el) return;
  const limit = Number(S.settings && S.settings.dailyNewLimit) || 0;
  if (!(limit > 0)) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  const learned = countLearnedNewToday(S.list);
  const full = learned >= limit;
  el.textContent = `今日新词 ${learned}/${limit}${full ? ' · 今日新词已满，明天再来' : ''}`;
  el.classList.remove('hidden');
}

export function updateGradePreviews(item) {
  const fmt = (t) => (t === '毕业' ? '毕业' : `${t}后再见`);
  const fsrsCtx = item ? { ...item, desiredRetention: clampRetention(S.settings && S.settings.desiredRetention) } : null;
  for (const g of ['again', 'hard', 'good', 'easy']) {
    const el = document.querySelector(`.grade [data-grade="${g}"] .grade-prev`);
    if (el) el.textContent = fmt(previewInterval(item && item.stage, g, item && item.ease, S.settings && S.settings.fsrsIntervalScale, fsrsCtx));
  }
}

export function srsLineText(item) {
  if (!item) return '';
  const num = (v) => String(parseFloat(Number(v).toFixed(2)));
  const head = item.graduated === true ? '已毕业' : `阶段 ${Math.max(0, Math.min(Number(item.stage) || 0, 4))}/4`;
  const bf = backfillFsrs(item);
  const ret = computeRetrievability(item);
  if (bf.stability > 0 && ret !== null) {
    const pct = Math.round(ret * 100);
    return `${head} · 稳定度 ${num(bf.stability)}天 · 难度 ${num(bf.difficulty)} · 保留率 ${pct}%`;
  }
  return `${head} · 记忆强度 ease ${num(easeOf(item))} · 节奏 ${num(clampScale(S.settings && S.settings.fsrsIntervalScale))}×`;
}

export function refreshActiveCardSrs() {
  updateNewQuota();
  const curItem = reviewQueue[reviewIndex];
  if (curItem) {
    updateGradePreviews(curItem);
    const srsEl = $('review-srs');
    if (srsEl) srsEl.textContent = srsLineText(curItem);
  }
}

export function startReview() {
  if (S.batchMode) setBatchMode(false);
  const btnBatch = $('btn-batch');
  if (btnBatch) btnBatch.disabled = true;
  spellMode = !!(S.settings && S.settings.spellingMode);
  clozeMode = !!(S.settings && S.settings.clozeMode);
  dictationMode = !!(S.settings && S.settings.dictationMode);
  collocDrillMode = !!(S.settings && S.settings.collocDrillMode);
  requeueMode = !!(S.settings && S.settings.requeueAgain);
  syncAllModeButtons();

  reviewQueue = buildDueQueue({ consumeFilter: true });
  const tagRow = $('review-tag');
  if (tagRow) tagRow.title = !!(S.settings && S.settings.overduePriority) ? '复习队列 · 复习优先' : '';
  if (!reviewQueue.length) {
    showToast(S.longTailMode ? '没有到期或低保留率的词条' : '当前没有到期待复习的词（可在概览开启长尾复习）', { type: 'info' });
    if (btnBatch) btnBatch.disabled = false;
    return;
  }
  reviewIndex = 0;
  flipped = false;
  quizChoiceLocked = false;
  sessionCounts = { again: 0, hard: 0, good: 0, easy: 0 };
  sessionAgainIds = [];
  sessionReviewedIds = [];
  lastGradeSnapshot = null;
  syncUndoButton();
  syncAutoSpeakButton();
  quizItemsMap.clear();
  reviewStartedAt = Date.now();
  $('review-session')?.classList.add('hidden');
  $('rv-again')?.classList.add('hidden');
  $('rv-today-line')?.classList.add('hidden');
  $('rv-wrapup')?.classList.add('hidden');
  $('today-bar')?.classList.add('hidden');
  const prog = $('review-progress');
  if (prog) prog.style.width = '0%';
  $('list')?.classList.add('hidden');
  $('detail')?.classList.add('hidden');
  document.querySelector('.toolbar')?.classList.add('hidden');
  document.querySelector('.about')?.classList.add('hidden');
  $('review')?.classList.remove('hidden');
  try {
    if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
  } catch (_) {}
  showReviewCard();
}

function applyFrontDisplayState(item) {
  const sent = isSentCard(item);
  const spell = spellActiveFor(item);
  const clozeMatch = spell ? null : clozeMatchFor(item);
  const clozeText = clozeMatch ? clozeMatch.text : null;
  const cloze = clozeText !== null;
  const dictation = (!spell && !cloze) ? dictationActiveFor(item) : false;
  const collocMatch = (!spell && !cloze && !dictation) ? collocDrillMatchFor(item) : null;
  const colloc = collocMatch !== null;
  const quizMatch = (!spell && !cloze && !dictation && !colloc) ? getQuizItemFor(item) : null;
  const quizChoice = !!(quizMatch && quizMatch.type === 'choice' && Array.isArray(quizMatch.options));
  const quizCloze = !!(quizMatch && !quizChoice);
  currentCollocPrompt = collocMatch;
  currentQuizItem = quizMatch;
  currentClozeTarget = clozeMatch
    ? clozeMatch.targetForm
    : (collocMatch ? collocMatch.targetForm : (quizCloze ? String(quizMatch.answer || item.word || '') : ''));
  const textInputActive = spell || cloze || dictation || colloc || quizCloze;
  const activeInput = textInputActive || quizChoice;
  quizChoiceLocked = false;

  const cardEl = $('review-card');
  if (cardEl) {
    cardEl.classList.toggle('sent', sent);
    cardEl.classList.toggle('spell', spell);
    cardEl.classList.toggle('cloze', cloze || quizCloze);
    cardEl.classList.toggle('dictation', dictation);
    cardEl.classList.toggle('colloc', colloc);
    cardEl.classList.toggle('quiz', quizChoice);
  }
  if (spell) $('review-word').textContent = item.meaning || '（未收录中文释义）';
  else if (cloze) $('review-word').textContent = clozeText;
  else if (dictation) $('review-word').textContent = '🎧 听音拼写';
  else if (colloc) $('review-word').textContent = collocMatch.text;
  else if (quizChoice) $('review-word').textContent = item.word;
  else if (quizCloze) $('review-word').textContent = quizMatch.prompt;
  else $('review-word').textContent = sent ? (item.meaning || '（未收录中文译文）') : item.word;

  $('review-phonetic').textContent = activeInput ? '' : (sent ? '' : (item.phonetic || ''));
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
  const clozeHint = $('rv-cloze-hint');
  if (clozeHint) {
    clozeHint.textContent = cloze ? (item.meaning || '（未收录中文释义）')
      : (colloc ? `搭配提示：${collocMatch.hint || item.meaning || ''}`
        : (quizMatch && quizMatch.hint ? quizMatch.hint : ''));
    clozeHint.classList.toggle('hidden', !(cloze || colloc || (quizMatch && quizMatch.hint)));
  }

  const quizBox = $('rv-quiz-choices');
  if (quizBox) {
    if (quizChoice && !flipped) {
      quizBox.innerHTML = quizMatch.options
        .map((opt, idx) => `<button type="button" class="rv-quiz-opt" data-opt-idx="${idx}">${idx + 1}. ${escapeHtml(opt)}</button>`)
        .join('');
      quizBox.classList.remove('hidden');
    } else {
      quizBox.innerHTML = '';
      quizBox.classList.add('hidden');
    }
  }

  resetSpellUi(item, textInputActive && !flipped, currentClozeTarget || item.word);
  $('btn-flip').classList.toggle('hidden', activeInput || flipped);
  const exAudioBtn = $('btn-rv-speak-ex');
  if (exAudioBtn) exAudioBtn.classList.toggle('hidden', sent || !item.sentence || (!flipped && activeInput));
  return { sent, dictation, activeInput };
}

function showReviewCard() {
  const prog = $('review-progress');
  if (prog) prog.style.width = `${Math.round((reviewIndex / Math.max(1, reviewQueue.length)) * 100)}%`;
  updateNewQuota();
  const item = reviewQueue[reviewIndex];
  if (!item) {
    currentClozeTarget = '';
    currentCollocPrompt = null;
    currentQuizItem = null;
    currentAudioClipId = '';
    stopActiveClipAudio();
    const cardEl = $('review-card');
    cardEl?.classList.remove('sent', 'spell', 'cloze', 'dictation', 'colloc', 'quiz');
    $('rv-audio-bar')?.classList.add('hidden');
    $('btn-rv-clip')?.classList.add('hidden');
    $('btn-rv-clip-slow')?.classList.add('hidden');
    $('rv-dictation-word')?.classList.add('hidden');
    $('rv-ctx-bar')?.classList.add('hidden');
    $('rv-enc-list')?.classList.add('hidden');
    $('rv-quiz-choices')?.classList.add('hidden');
    $('review-word').textContent = '本轮复习完成';
    $('review-phonetic').textContent = '';
    $('review-back')?.classList.add('hidden');
    $('review-tag').textContent = '全部搞定';
    $('btn-flip')?.classList.add('hidden');
    $('grade')?.classList.add('hidden');
    $('btn-skip')?.classList.add('hidden');
    resetSpellUi(item, false);
    const srsEl = $('review-srs');
    if (srsEl) srsEl.textContent = '';
    if (prog) prog.style.width = '100%';
    renderSessionStats();
    renderAgainSummary();
    renderTodayLine();
    const wrapEl = $('rv-wrapup');
    if (wrapEl) {
      wrapEl.classList.remove('hidden');
      const hrBtn = $('btn-wrap-highrisk');
      if (hrBtn) hrBtn.disabled = sessionAgainIds.length === 0;
    }
    return;
  }

  stopActiveClipAudio();
  stopActiveTtsAudio();
  currentAudioClipId = String((item.meta && item.meta.audioClipId) || item.audioClipId || '');
  flipped = false;
  pendingNext = false;
  syncUndoButton();
  syncAutoSpeakButton();
  $('btn-skip')?.classList.remove('hidden');
  $('review-card')?.classList.remove('again-flash');
  $('review-tag').textContent = `${reviewIndex + 1} / ${reviewQueue.length} · ${item._requeued ? '巩固重现 · ' : ''}${isSentCard(item) ? '句子卡 · ' : ''}${stageLabel(item.stage, item.graduated)}`;

  const { sent, dictation, activeInput } = applyFrontDisplayState(item);
  const audioBar = $('rv-audio-bar');
  if (audioBar) audioBar.classList.remove('hidden');
  const hasClip = !!currentAudioClipId;
  $('btn-rv-clip')?.classList.toggle('hidden', !hasClip);
  $('btn-rv-clip-slow')?.classList.toggle('hidden', !hasClip);
  if (activeInput) focusSpellInput(item);
  updateGradePreviews(item);

  const spokenText = sent ? (item.sentence || item.word) : item.word;
  if (dictation) {
    if (currentAudioClipId) {
      playMediaClip(currentAudioClipId, 1).then((ok) => { if (!ok) speakText(spokenText); });
    } else {
      speakText(spokenText);
    }
  } else {
    autoPronounce(spokenText);
  }
  // 静默预取下一张复习卡的 Edge 神经网络语音，翻卡瞬播
  const nextItem = reviewQueue[reviewIndex + 1];
  if (nextItem) {
    const nextText = isSentCard(nextItem) ? (nextItem.sentence || nextItem.word) : nextItem.word;
    prefetchSpeakText(nextText);
  }

  $('review-back')?.classList.add('hidden');
  $('grade')?.classList.add('hidden');
  if (!activeInput) $('btn-flip').textContent = '显示答案（空格）';
  $('review-meaning').textContent = sent ? oneLine(item.sentence || item.word) : (item.meaning || '');
  $('review-def').textContent = item.defEn || '';
  $('review-sentence').textContent = sent ? '' : (item.sentence || '');

  const ctxBar = $('rv-ctx-bar');
  if (ctxBar) {
    const secMeta = item.meta && Number(item.meta.videoTimeSec);
    const hasSecMeta = Number.isFinite(secMeta) && secMeta > 0;
    const safeUrl = buildTimestampedUrl(item.url, hasSecMeta ? secMeta : 0);
    const vTime = safeUrl ? formatVideoTime(safeUrl) : '';
    const host = safeUrl ? hostOf(safeUrl) : '';
    if (safeUrl) {
      const label = vTime
        ? `🎬 ${host || '视频'} · ${vTime}`
        : `📰 ${host || '原文'}${item.title ? ' · ' + trunc(item.title, 26) : ''}`;
      ctxBar.innerHTML = `<a class="rv-ctx-chip rv-seek-link" href="${escapeAttr(safeUrl)}" data-seek-url="${escapeAttr(safeUrl)}"${hasSecMeta ? ` data-seek-sec="${Math.floor(secMeta)}"` : ''} target="_blank" rel="noreferrer" title="${escapeAttr(item.title || safeUrl)}">${escapeHtml(label)}</a>`;
      ctxBar.classList.remove('hidden');
    } else if (item.title) {
      ctxBar.innerHTML = `<span class="rv-ctx-chip" title="${escapeAttr(item.title)}">📰 ${escapeHtml(trunc(item.title, 34))}</span>`;
      ctxBar.classList.remove('hidden');
    } else {
      ctxBar.innerHTML = '';
      ctxBar.classList.add('hidden');
    }
  }
  const encListEl = $('rv-enc-list');
  if (encListEl) {
    encListEl.innerHTML = '';
    encListEl.classList.add('hidden');
  }
  const srsEl = $('review-srs');
  if (srsEl) srsEl.textContent = srsLineText(item);

  const extrasEl = $('review-extras');
  extrasEl.classList.add('hidden');
  extrasEl.innerHTML = '';
  if (!sent) {
    const cardIdx = reviewIndex;
    Promise.all([
      getEncountersForCard(item.id).catch(() => []),
      hasIndexedDB() ? idbGetAllByIndex('media', 'cardId', String(item.id)).catch(() => []) : Promise.resolve([]),
    ]).then(([encs, clips]) => {
      if (cardIdx !== reviewIndex || reviewQueue[reviewIndex] !== item) return;
      if (Array.isArray(encs) && encs.length) {
        S.cardEncountersCache.set(item.id, encs);
        if (clozeMode && !flipped) applyFrontDisplayState(item);
        const encClip = encs.find((e) => e && e.meta && e.meta.audioClipId);
        if (encClip && !currentAudioClipId) currentAudioClipId = String(encClip.meta.audioClipId);
        if (encListEl) {
          const shown = encs.filter((e) => e && (e.snippet || e.url)).slice(0, 3);
          const hasExtra = shown.length > 1
            || (shown.length === 1 && (
              (shown[0].snippet && shown[0].snippet !== item.sentence)
              || (shown[0].meta && (shown[0].meta.videoTimeSec > 0 || shown[0].meta.tweetAuthor || shown[0].meta.channel))
            ));
          if (hasExtra) {
            encListEl.innerHTML = shown.map((en) => {
              const badge = RV_ENC_BADGES[en.sourceType] || '🌐 网页';
              const sec = en.meta && Number(en.meta.videoTimeSec);
              const hasSec = Number.isFinite(sec) && sec > 0;
              const link = buildTimestampedUrl(en.url || '', hasSec ? sec : 0);
              const author = en.meta && en.meta.tweetAuthor ? ` · ${en.meta.tweetAuthor}` : '';
              const ch = en.meta && en.meta.channel ? ` · ${en.meta.channel}` : '';
              const tText = hasSec ? formatSecClock(sec) : '';
              return `<div class="rv-enc-item">
                <div class="rv-enc-head">
                  <span>${escapeHtml(badge + author + ch)}</span>
                  ${link ? `<a class="rv-enc-link rv-seek-link" href="${escapeAttr(link)}" data-seek-url="${escapeAttr(link)}"${hasSec ? ` data-seek-sec="${Math.floor(sec)}"` : ''} target="_blank" rel="noreferrer">${tText ? `回跳 ${escapeHtml(tText)}` : '原文'}</a>` : ''}
                </div>
                ${en.snippet ? `<p class="rv-enc-snippet">${escapeHtml(trunc(en.snippet, 160))}</p>` : ''}
              </div>`;
            }).join('');
            encListEl.classList.remove('hidden');
          }
        }
      }
      if (!currentAudioClipId && Array.isArray(clips) && clips.length) {
        const latest = clips.slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0];
        if (latest && latest.utteranceId) currentAudioClipId = String(latest.utteranceId);
      }
      const clipOk = !!currentAudioClipId;
      $('btn-rv-clip')?.classList.toggle('hidden', !clipOk);
      $('btn-rv-clip-slow')?.classList.toggle('hidden', !clipOk);
    }).catch(() => {});

    chrome.runtime.sendMessage({ type: 'GET_WORD_EXTRAS', word: item.word }).then((res) => {
      if (cardIdx !== reviewIndex || reviewQueue[reviewIndex] !== item || !res || !res.ok) return;
      if (Array.isArray(res.colloc) && res.colloc.length) {
        S.cardCollocCache.set(normalizeWord(item.word), res.colloc);
        if (collocDrillMode && !flipped) applyFrontDisplayState(item);
      }
      const parts = [];
      if (res.example) {
        const src = res.example.ym ? ` <span class="x-src">你在 ${escapeHtml(res.example.ym)}《${escapeHtml(res.example.t)}》读过</span>` : '';
        parts.push(`<p class="x-line x-ex"><strong>例句</strong> ${escapeHtml(res.example.s)}${res.example.s2 ? '<br/>' + escapeHtml(res.example.s2) : ''}${src}</p>`);
      }
      if (res.colloc) parts.push(`<p class="x-line"><strong>搭配</strong> ${res.colloc.map((p) => `${escapeHtml(p[0])} ${escapeHtml(p[1])}`).join(' · ')}</p>`);
      if (res.etym) parts.push(`<p class="x-line x-etym"><strong>词源</strong> ${escapeHtml(res.etym)}</p>`);
      if (Array.isArray(res.syn) && res.syn.length) parts.push(`<p class="x-line"><strong>同义</strong> ${res.syn.map(escapeHtml).join(' · ')}</p>`);
      if (Array.isArray(res.ant) && res.ant.length) parts.push(`<p class="x-line"><strong>反义</strong> ${res.ant.map(escapeHtml).join(' · ')}</p>`);
      if (Array.isArray(res.conf) && res.conf.length) {
        const confChips = res.conf.slice(0, 4).map((c) => {
          const rel = c && c.rel ? `（${escapeHtml(c.rel)}）` : '';
          return `<span class="x-confuse-chip"><span class="x-confuse-word">${escapeHtml(c && c.word)}</span><span class="x-confuse-rel">${rel}</span><span class="x-confuse-mean">· ${escapeHtml(c && c.meaning)}</span></span>`;
        }).join('');
        parts.push(`<p class="x-line x-confuse"><strong>易混</strong><span class="x-confuse-chips">${confChips}</span></p>`);
      }
      if (parts.length) {
        extrasEl.innerHTML = parts.join('');
        if (pendingNext) extrasEl.querySelectorAll('.x-ex, .x-etym').forEach((el) => el.classList.add('hl'));
        extrasEl.classList.remove('hidden');
      }
    }).catch(() => {});
  }
}

export function flipReview() {
  if (reviewIndex >= reviewQueue.length) return;
  if (pendingNext) {
    pendingNext = false;
    $('review-card')?.classList.remove('again-flash');
    reviewIndex += 1;
    showReviewCard();
    return;
  }
  flipped = !flipped;
  $('review-back')?.classList.toggle('hidden', !flipped);
  $('grade')?.classList.toggle('hidden', !flipped);
  $('btn-flip')?.classList.toggle('hidden', flipped);
  const item = reviewQueue[reviewIndex];
  if (item && inputActiveFor(item)) {
    const isChoice = !!(currentQuizItem && currentQuizItem.type === 'choice');
    $('rv-spell')?.classList.toggle('hidden', flipped || isChoice);
    $('rv-quiz-choices')?.classList.toggle('hidden', flipped || !isChoice);
    if (!flipped && !isChoice) focusSpellInput(item);
  }
  const exAudioBtn = $('btn-rv-speak-ex');
  if (exAudioBtn && item) {
    const sent = isSentCard(item);
    const activeInput = inputActiveFor(item);
    exAudioBtn.classList.toggle('hidden', sent || !item.sentence || (!flipped && activeInput));
  }
}

export async function gradeReview(grade) {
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
  const prevCardRaw = S.list.find((x) => x && x.id === item.id) || item;
  const prevItemSnapshot = JSON.parse(JSON.stringify(prevCardRaw));
  delete prevItemSnapshot._requeued;
  const counted = sessionCounts[grade] !== undefined;
  const againNew = grade === 'again' && !sessionAgainIds.includes(item.id);
  const reviewedNew = !sessionReviewedIds.includes(item.id);
  if (counted) sessionCounts[grade] += 1;
  if (againNew) sessionAgainIds.push(item.id);
  if (reviewedNew) sessionReviewedIds.push(item.id);
  let gradeRes = null;
  try {
    gradeRes = await chrome.runtime.sendMessage({ type: 'REVIEW_GRADE', id: item.id, grade });
  } catch (_) {
    if (counted) sessionCounts[grade] -= 1;
    if (againNew) sessionAgainIds.pop();
    if (reviewedNew) sessionReviewedIds.pop();
    showToast('评分失败：扩展刚重载？刷新侧栏后重试', { type: 'err' });
    return;
  }
  if (!gradeRes || gradeRes.ok !== true) {
    if (counted) sessionCounts[grade] -= 1;
    if (againNew) sessionAgainIds.pop();
    if (reviewedNew) sessionReviewedIds.pop();
    showToast('评分失败：请刷新侧栏后重试', { type: 'err' });
    return;
  }

  // O(1) 局部状态合并，避免在复习翻卡途中重算全量列表与 DOM
  if (gradeRes.item && gradeRes.item.id) {
    upsertLocalCard(gradeRes.item);
    S.dirtyListAfterReview = true;
    _deps.renderStats();
  } else {
    try { await _deps.refresh(); } catch (_) {}
  }

  let requeuedCard = null;
  if (grade === 'again') {
    if (requeueMode && !item._requeued) {
      const freshItem = (gradeRes && gradeRes.item) || item;
      requeuedCard = { ...freshItem, _requeued: true };
      const insertAt = Math.min(reviewQueue.length, reviewIndex + 4);
      reviewQueue.splice(insertAt, 0, requeuedCard);
    }
    lastGradeSnapshot = {
      index: reviewIndex,
      prevItem: prevItemSnapshot,
      grade,
      counted,
      againAdded: againNew,
      reviewedAdded: reviewedNew,
      requeuedCard,
    };
    syncUndoButton();
    pendingNext = true;
    flipped = true;
    $('review-card')?.classList.add('again-flash');
    $('review-tag').textContent = isSentCard(item)
      ? '忘了 · 对照下方英文原句，把整句再记一遍'
      : `忘了 · 结合例句和词源再记一遍「${item.word}」`;
    $('grade')?.classList.add('hidden');
    $('review-back')?.classList.remove('hidden');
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
  lastGradeSnapshot = {
    index: reviewIndex,
    prevItem: prevItemSnapshot,
    grade,
    counted,
    againAdded: againNew,
    reviewedAdded: reviewedNew,
    requeuedCard: null,
  };
  syncUndoButton();
  reviewIndex += 1;
  showReviewCard();
}

/** 单步撤销上一张复习卡片的 FSRS 评分（快捷键 Z / Ctrl+Z）。 */
export async function undoLastGrade() {
  if (grading || !lastGradeSnapshot || !isReviewOpen()) return;
  const snap = lastGradeSnapshot;
  grading = true;
  try {
    await putCard(snap.prevItem);
    upsertLocalCard(snap.prevItem);
    S.dirtyListAfterReview = true;
    if (snap.counted && sessionCounts[snap.grade] > 0) sessionCounts[snap.grade] -= 1;
    if (snap.againAdded) {
      const idxA = sessionAgainIds.lastIndexOf(snap.prevItem.id);
      if (idxA >= 0) sessionAgainIds.splice(idxA, 1);
    }
    if (snap.reviewedAdded) {
      const idxR = sessionReviewedIds.lastIndexOf(snap.prevItem.id);
      if (idxR >= 0) sessionReviewedIds.splice(idxR, 1);
    }
    if (snap.requeuedCard) {
      const rqIdx = reviewQueue.indexOf(snap.requeuedCard);
      if (rqIdx >= 0) reviewQueue.splice(rqIdx, 1);
    }
    if (reviewQueue[snap.index]) {
      const wasRequeued = !!reviewQueue[snap.index]._requeued;
      reviewQueue[snap.index] = wasRequeued ? { ...snap.prevItem, _requeued: true } : { ...snap.prevItem };
    }
    lastGradeSnapshot = null;
    pendingNext = false;
    flipped = false;
    $('review-session')?.classList.add('hidden');
    $('rv-again')?.classList.add('hidden');
    $('rv-today-line')?.classList.add('hidden');
    $('rv-wrapup')?.classList.add('hidden');
    reviewIndex = snap.index;
    _deps.renderStats();
    showReviewCard();
    showToast(`已撤销「${oneLine(snap.prevItem.word || snap.prevItem.meaning || '')}」的评分`, { type: 'info' });
  } catch (e) {
    showToast('撤销失败：' + ((e && e.message) || e), { type: 'err' });
  } finally {
    grading = false;
    syncUndoButton();
  }
}

export function skipReviewCard() {
  if (reviewIndex >= reviewQueue.length) return;
  if (reviewQueue.length - reviewIndex <= 1) return;
  const [item] = reviewQueue.splice(reviewIndex, 1);
  reviewQueue.push(item);
  showReviewCard();
}

export function exitReview() {
  stopActiveClipAudio();
  stopActiveTtsAudio();
  try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); } catch (_) {}
  lastGradeSnapshot = null;
  syncUndoButton();
  $('review')?.classList.add('hidden');
  $('list')?.classList.remove('hidden');
  $('review-session')?.classList.add('hidden');
  $('rv-again')?.classList.add('hidden');
  $('rv-today-line')?.classList.add('hidden');
  $('rv-wrapup')?.classList.add('hidden');
  document.querySelector('.about')?.classList.remove('hidden');
  document.querySelector('.toolbar')?.classList.remove('hidden');
  _deps.renderStats();
  const btnBatch = $('btn-batch');
  if (btnBatch) btnBatch.disabled = false;
  if (S.dirtyListAfterReview) {
    S.dirtyListAfterReview = false;
    _deps.refresh({ keepScroll: true }).catch(() => {});
  } else if (V.on) {
    vCalibrate(vBodyEl() || $('list'));
    vRelayout();
  }
}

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

function renderAgainSummary() {
  const wrap = $('rv-again');
  if (!wrap) return;
  try {
    const seen = new Set();
    const items = [];
    for (const id of sessionAgainIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const x = S.list.find((w) => w && w.id === id);
      if (x) items.push(x);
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
        .map((x) => {
          const label = isSentCard(x) ? trunc(x.meaning, 12) : oneLine(x.word || '');
          const title = isSentCard(x) ? oneLine(x.meaning || '') : (x.word || '');
          return `<span class="rv-again-chip${isSentCard(x) ? ' sent' : ''}" data-id="${escapeAttr(x.id)}" title="${escapeAttr(title)}">${escapeHtml(label)}</span>`;
        }).join('');
      const more = items.length > 10 ? `<span class="rv-again-more">等 ${items.length} 个</span>` : '';
      listEl.innerHTML = chips + more;
    }
    if (btn) btn.textContent = `重学本轮答错 ${items.length} 词`;
    wrap.classList.remove('hidden');
  } catch (_) {
    wrap.classList.add('hidden');
  }
}

function renderTodayLine() {
  const el = $('rv-today-line');
  if (!el) return;
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const n = S.list.filter((x) => (x.updatedAt || x.createdAt) >= todayStart.getTime()).length;
    const m = S.list.filter((x) => Array.isArray(x.gradeHistory) && x.gradeHistory.some((g) => g && g.t >= todayStart.getTime())).length;
    const streak = streakDays(S.list, Date.now());
    el.innerHTML = `<b>今日战绩</b> · 今日 ${n} 词 · 今日复习 ${m} 词 · 连续学习 ${streak} 天`;
    el.classList.remove('hidden');
  } catch (_) {}
}

export function spellEditDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return 99;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 1) return 2;
  if (m === 0) return n;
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

function updateSpellInputFeedback() {
  const spellInputEl = $('spell-input');
  const item = reviewQueue[reviewIndex];
  if (!spellInputEl || !item || flipped) return;
  const target = String(item.word || '').toLowerCase();
  const clozeT = String(currentClozeTarget || '').toLowerCase();
  const members = spellVariantsFor(item.word);
  const accepted = members ? members.slice() : [target];
  if (clozeT && !accepted.includes(clozeT)) accepted.push(clozeT);
  const v = spellInputEl.value;
  const has = v.length > 0;
  const vl = v.toLowerCase();
  const ok = has && accepted.some((m) => m.startsWith(vl));
  spellInputEl.classList.toggle('spell-ok', ok);
  spellInputEl.classList.toggle('spell-bad', has && !ok);
}

export function speakCurrentCard(rate) {
  const item = reviewQueue[reviewIndex];
  if (!item) return;
  const text = isSentCard(item) ? (item.sentence || item.word) : item.word;
  speakText(text, typeof rate === 'number' ? { rate } : {});
}

export function speakCurrentExample() {
  const item = reviewQueue[reviewIndex];
  if (!item) return;
  if (item.sentence) speakText(item.sentence);
  else speakCurrentCard();
}

async function toggleInputMode(modeName) {
  const states = {
    spell: modeName === 'spell' ? !spellMode : false,
    cloze: modeName === 'cloze' ? !clozeMode : false,
    dictation: modeName === 'dictation' ? !dictationMode : false,
    colloc: modeName === 'colloc' ? !collocDrillMode : false,
    quiz: modeName === 'quiz' ? !quizMode : false,
  };
  spellMode = states.spell;
  clozeMode = states.cloze;
  dictationMode = states.dictation;
  collocDrillMode = states.colloc;
  quizMode = states.quiz;
  syncAllModeButtons();
  try {
    S.settings = await saveSettings({
      spellingMode: spellMode,
      clozeMode: clozeMode,
      dictationMode: dictationMode,
      collocDrillMode: collocDrillMode,
    });
  } catch (_) {}
  if (quizMode) ensureQuizQueueLoaded();
  const item = reviewQueue[reviewIndex];
  if (item && isReviewOpen()) {
    if (!flipped) showReviewCard();
    else applyFrontDisplayState(item);
  }
}

async function relearnIdsAndStart(ids) {
  if (relearnBusy || !Array.isArray(ids) || !ids.length) return;
  relearnBusy = true;
  try {
    await withVocabLock(async () => {
      const set = new Set(ids);
      const cur = await getVocab();
      const now = Date.now();
      let hit = false;
      const next = cur.map((x) => {
        if (!x || !set.has(x.id)) return x;
        hit = true;
        return { ...x, stage: 0, graduated: false, dueAt: now, updatedAt: now };
      });
      if (hit) await saveVocab(next);
    });
    await _deps.refresh();
    sessionAgainIds = [];
    S.reviewFilterIds = ids.slice();
    startReview();
  } catch (_) {
  } finally {
    relearnBusy = false;
  }
}

function showQuizFeedbackStatus(ok, expectedText, chosenText) {
  const st = $('spell-status');
  if (!st) return;
  st.textContent = ok
    ? '✓ 回答正确'
    : `✗ 正确答案：${expectedText}（你选了：${chosenText}）`;
  st.classList.remove('spell-ok', 'spell-bad');
  st.classList.add(ok ? 'spell-ok' : 'spell-bad');
  st.classList.remove('hidden');
}

export function bindReviewEvents() {
  $('btn-review')?.addEventListener('click', startReview);
  $('btn-exit-review')?.addEventListener('click', exitReview);
  $('btn-flip')?.addEventListener('click', flipReview);
  $('review-card')?.addEventListener('click', (ev) => {
    const seekLink = ev.target && ev.target.closest ? ev.target.closest('.rv-seek-link') : null;
    if (seekLink && seekLink.dataset.seekUrl) {
      ev.preventDefault();
      ev.stopPropagation();
      openOrSeekUrl(seekLink.dataset.seekUrl, Number(seekLink.dataset.seekSec || 0));
      return;
    }
    const item = reviewQueue[reviewIndex];
    if (!flipped && item && inputActiveFor(item)) return;
    flipReview();
  });
  $('btn-skip')?.addEventListener('click', skipReviewCard);
  $('btn-rv-undo')?.addEventListener('click', () => { undoLastGrade(); });
  document.querySelectorAll('[data-grade]').forEach((btn) => {
    btn.addEventListener('click', () => gradeReview(btn.dataset.grade));
  });

  $('btn-spell')?.addEventListener('click', () => toggleInputMode('spell'));
  $('btn-cloze')?.addEventListener('click', () => toggleInputMode('cloze'));
  $('btn-dictation')?.addEventListener('click', () => toggleInputMode('dictation'));
  $('btn-colloc-drill')?.addEventListener('click', () => toggleInputMode('colloc'));
  $('btn-quiz')?.addEventListener('click', () => toggleInputMode('quiz'));

  $('rv-quiz-choices')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (quizChoiceLocked || flipped || pendingNext) return;
    const btn = ev.target.closest('.rv-quiz-opt');
    const item = reviewQueue[reviewIndex];
    if (!btn || !item || !currentQuizItem) return;
    const idx = Number(btn.dataset.optIdx);
    const chosen = currentQuizItem.options && currentQuizItem.options[idx];
    if (!chosen) return;
    quizChoiceLocked = true;
    const ok = chosen.trim() === String(currentQuizItem.answer || '').trim();
    document.querySelectorAll('#rv-quiz-choices .rv-quiz-opt').forEach((b) => {
      b.disabled = true;
      const optText = currentQuizItem.options[Number(b.dataset.optIdx)];
      if (optText === currentQuizItem.answer) b.classList.add('ok');
      else if (b === btn && !ok) b.classList.add('bad');
    });
    flipReview();
    showQuizFeedbackStatus(ok, currentQuizItem.answer, chosen);
    if (ok) {
      setTimeout(() => { gradeReview('good'); }, 450);
    } else {
      gradeReview('again');
    }
  });

  $('btn-requeue')?.addEventListener('click', async () => {
    requeueMode = !requeueMode;
    syncModeButton('btn-requeue', requeueMode);
    try {
      S.settings = await saveSettings({ requeueAgain: requeueMode });
    } catch (_) {}
  });

  $('btn-rv-speak')?.addEventListener('click', (ev) => { ev.stopPropagation(); speakCurrentCard(); });
  $('btn-rv-slow')?.addEventListener('click', (ev) => { ev.stopPropagation(); speakCurrentCard(0.75); });
  $('btn-rv-speak-ex')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    speakCurrentExample();
  });
  $('btn-rv-auto-speak')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const next = !(S.settings && S.settings.autoPronounceReview);
    try {
      S.settings = await saveSettings({ autoPronounceReview: next });
    } catch (_) {
      S.settings = { ...(S.settings || {}), autoPronounceReview: next };
    }
    syncAutoSpeakButton();
    if (next) speakCurrentCard();
  });
  $('btn-rv-clip')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!currentAudioClipId) return;
    const ok = await playMediaClip(currentAudioClipId, 1);
    if (!ok) showToast('原声片段暂不可播，已改用语音朗读', { type: 'warn' });
  });
  $('btn-rv-clip-slow')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!currentAudioClipId) return;
    const ok = await playMediaClip(currentAudioClipId, 0.75);
    if (!ok) showToast('原声片段暂不可播', { type: 'warn' });
  });

  $('btn-relearn-again')?.addEventListener('click', () => {
    relearnIdsAndStart(sessionAgainIds.slice());
  });

  $('btn-wrap-anki')?.addEventListener('click', async () => {
    let s;
    try { s = await getSettings(); } catch (_) { s = {}; }
    if (!s || !s.ankiEnabled) {
      showToast('尚未开启 Anki 推送：请在设置页开启 AnkiConnect', { type: 'warn' });
      return;
    }
    const idSet = new Set(sessionReviewedIds);
    const reviewedCards = S.list.filter((x) => x && idSet.has(x.id));
    const items = toAnkiPushItems(reviewedCards.length ? reviewedCards : S.list);
    if (!items.length) {
      showToast('本轮没有可推送词条', { type: 'info' });
      return;
    }
    const btn = $('btn-wrap-anki');
    if (btn) btn.disabled = true;
    try {
      const res = await sendAnkiPushBatched(items, true);
      if (res && res.ok) showToast(`已增量推送 ${res.pushed} 条到 Anki`, { type: 'ok' });
      else showToast('推送失败：' + ((res && res.error) || 'Anki 未开启'), { type: 'err' });
    } catch (e) {
      showToast('推送失败：' + ((e && e.message) || e), { type: 'err' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('btn-wrap-obsidian')?.addEventListener('click', () => {
    const cardsById = new Map(S.list.map((c) => [c.id, c]));
    const confusablePairs = [];
    for (const id of sessionAgainIds) {
      const c = cardsById.get(id);
      if (!c) continue;
      const col = S.cardCollocCache.get(normalizeWord(c.word));
      if (Array.isArray(col) && col[0]) {
        confusablePairs.push({ word: c.word, colloc: `${col[0][0]} (${col[0][1] || ''})` });
      }
    }
    const d = new Date();
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const total = sessionCounts.again + sessionCounts.hard + sessionCounts.good + sessionCounts.easy;
    const md = exportSessionDailyMarkdown({
      dateStr,
      reviewedCount: total,
      againCount: sessionCounts.again,
      hardCount: sessionCounts.hard,
      goodCount: sessionCounts.good,
      easyCount: sessionCounts.easy,
      cardsById,
      againIds: sessionAgainIds,
      confusablePairs,
    });
    downloadText(`复习日报_${stamp()}.md`, md, 'text/markdown;charset=utf-8');
    showToast('已导出今日 Obsidian 复习日报', { type: 'ok' });
  });

  $('btn-wrap-highrisk')?.addEventListener('click', () => {
    const byId = new Map(S.list.map((c) => [c.id, c]));
    const highRisk = sessionAgainIds.filter((id) => {
      const c = byId.get(id);
      return c && Number(c.lapses || 0) >= 2;
    });
    const ids = highRisk.length ? highRisk : sessionAgainIds.slice();
    if (!ids.length) {
      showToast('本轮无高危错词', { type: 'info' });
      return;
    }
    relearnIdsAndStart(ids);
  });

  const spellInputEl = $('spell-input');
  spellInputEl?.addEventListener('input', updateSpellInputFeedback);
  spellInputEl?.addEventListener('click', (ev) => ev.stopPropagation());
  spellInputEl?.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    // 听写/拼写输入中支持 Ctrl+R / Alt+R 重播发音而不打出字符 r；Tab 听写重播或渐进提示；Esc 直接看答案
    if ((ev.ctrlKey || ev.altKey) && (ev.key === 'r' || ev.key === 'R')) {
      ev.preventDefault();
      ev.stopPropagation();
      speakCurrentCard(ev.shiftKey ? 0.75 : undefined);
      return;
    }
    if (ev.key === 'Escape' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!flipped && !pendingNext) flipReview();
      return;
    }
    if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      ev.stopPropagation();
      if (dictationMode) speakCurrentCard();
      else onSpellHintClick(ev);
      return;
    }
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    ev.stopPropagation();
    const item = reviewQueue[reviewIndex];
    if (!item || flipped || pendingNext || spellSubmitting) return;
    const target = String(item.word || '');
    const v = spellInputEl.value;
    if (!v.trim()) return;
    spellSubmitting = true;
    Promise.resolve(ensureInflectionLoaded()).then(() => {
      spellSubmitting = false;
      if (reviewQueue[reviewIndex] !== item || flipped || pendingNext) return;
      const base = target.trim().toLowerCase();
      const clozeBase = String(currentClozeTarget || '').trim().toLowerCase();
      const inL = v.trim().toLowerCase();
      const members = spellVariantsFor(target);
      const ok = (members ? members.includes(inL) : base === inL) || (!!clozeBase && clozeBase === inL);
      const variantHit = ok && inL !== base;
      const compareTarget = clozeBase || base;
      const displayTarget = (clozeBase && clozeBase !== base) ? `${currentClozeTarget}（原形 ${target}）` : target;
      const nearMiss = !ok && inL && (spellEditDistance(inL, compareTarget) === 1 || (clozeBase && spellEditDistance(inL, base) === 1));
      flipReview();
      const st = $('spell-status');
      if (st) {
        st.textContent = ok
          ? (variantHit ? `✓ 拼写正确（${v.trim()} → ${target.trim()}）` : '✓ 拼写正确')
          : (nearMiss
            ? `✗ 正确拼写：${displayTarget}（你的输入：${v}，很接近，差 1 个字母！）`
            : `✗ 正确拼写：${displayTarget}（你的输入：${v}）`);
        st.classList.remove('spell-ok', 'spell-bad');
        st.classList.add(ok ? 'spell-ok' : 'spell-bad');
        st.classList.remove('hidden');
      }
    }, () => { spellSubmitting = false; });
  });

  $('btn-spell-hint')?.addEventListener('click', onSpellHintClick);
}
