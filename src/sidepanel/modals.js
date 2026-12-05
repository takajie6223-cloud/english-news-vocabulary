// 标签管理浮层（#tag-ops）与 Anki 推送确认浮层（#anki-push）
import { getVocab, getSettings, withVocabLock, normalizeWord } from '../lib/storage.js';
import { toAnkiPushItems } from '../lib/export.js';
import { $, S, userTags, saveVocab } from './store.js';
import { tagUsageList, updateBatchBar } from './list-view.js';
import { confirmDialog } from './dialog.js';
import { showToast } from './toast.js';

let _deps = {
  refresh: async () => {},
};

export function configureModals(deps) {
  _deps = { ..._deps, ...(deps || {}) };
}

// =====================================================================================
// —— 标签管理面板 ——
// =====================================================================================
let tagOpsEditing = '';

export function tagOpsOpen() {
  const el = $('tag-ops');
  return !!el && !el.classList.contains('hidden');
}

export function openTagOps() {
  tagOpsEditing = '';
  renderTagOpsList();
  $('tag-ops-backdrop')?.classList.remove('hidden');
  $('tag-ops')?.classList.remove('hidden');
  $('btn-tag-ops-close')?.focus();
}

export function closeTagOps() {
  $('tag-ops-backdrop')?.classList.add('hidden');
  $('tag-ops')?.classList.add('hidden');
  tagOpsEditing = '';
  $('btn-tag-manage')?.focus();
}

export function renderTagOpsList() {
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
        inp.value = tag;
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
  } catch (_) {}
}

function restoreTagOpsFocus(preferredTag) {
  try {
    if (!tagOpsOpen()) return;
    if (preferredTag) {
      const renBtn = Array.from($('tag-ops-list')?.querySelectorAll('.tag-ops-rename') || [])
        .find((b) => b.dataset.tag === preferredTag);
      if (renBtn) { renBtn.focus(); return; }
    }
    $('btn-tag-ops-close')?.focus();
  } catch (_) {}
}

async function submitTagRename(from, raw) {
  const to = String(raw ?? '').trim();
  const fromT = String(from || '').trim();
  if (!fromT || !to || to === fromT) {
    tagOpsEditing = '';
    renderTagOpsList();
    restoreTagOpsFocus(fromT);
    return;
  }
  const ok = await renameTag(fromT, to);
  tagOpsEditing = '';
  renderTagOpsList();
  restoreTagOpsFocus(ok ? to : fromT);
}

async function renameTag(from, to) {
  const fromT = String(from || '').trim();
  const toT = String(to || '').trim();
  if (!fromT || !toT || fromT === toT) return false;
  try {
    const changed = await withVocabLock(async () => {
      const cur = await getVocab();
      const now = Date.now();
      let dirty = false;
      const next = cur.map((x) => {
        const tags = userTags(x);
        if (!tags.includes(fromT)) return x;
        dirty = true;
        const merged = [];
        for (const t of tags) {
          const nt = t === fromT ? toT : t;
          if (!merged.includes(nt)) merged.push(nt);
        }
        return { ...x, tags: merged, updatedAt: now };
      });
      if (!dirty) return false;
      await saveVocab(next);
      return true;
    });
    if (!changed) return false;
    await _deps.refresh();
    return true;
  } catch (_) {
    return false;
  }
}

async function deleteTag(tag) {
  const t = String(tag || '').trim();
  if (!t) return false;
  const n = (S.list || []).filter((x) => userTags(x).includes(t)).length;
  const confirmed = await confirmDialog({
    title: '删除标签',
    message: `将从 ${n} 个词条移除标签「${t}」（只移除标签，不删除词条）。继续？`,
    confirmText: '移除标签',
    danger: true,
  });
  if (!confirmed) return false;
  try {
    const changed = await withVocabLock(async () => {
      const cur = await getVocab();
      const now = Date.now();
      let dirty = false;
      const next = cur.map((x) => {
        const tags = userTags(x);
        if (!tags.includes(t)) return x;
        dirty = true;
        return { ...x, tags: tags.filter((y) => y !== t), updatedAt: now };
      });
      if (!dirty) return false;
      await saveVocab(next);
      return true;
    });
    if (!changed) return false;
    await _deps.refresh();
    return true;
  } catch (_) {
    return false;
  }
}

// =====================================================================================
// —— Anki 推送确认弹窗 ——
// =====================================================================================
function cleanAnkiTagPreview(t) {
  return String(t || '').trim().replace(/\s+/g, '_').slice(0, 40);
}

let ankiPushDom = null;
let ankiPushState = null;
let ankiPushPrevFocus = null;

export function ankiPushOpen() {
  return !!ankiPushDom && !ankiPushDom.box.classList.contains('hidden');
}

export function getAnkiPushPanel() {
  return ankiPushDom ? ankiPushDom.box : null;
}

function restoreAnkiPushFocus() {
  try {
    const prev = ankiPushPrevFocus;
    ankiPushPrevFocus = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus();
  } catch (_) {}
}

export function cancelAnkiPush() {
  if (ankiPushState) {
    const r = ankiPushState.resolve;
    ankiPushState = null;
    if (r) r(null);
  }
  if (ankiPushDom) {
    ankiPushDom.box.classList.add('hidden');
    ankiPushDom.backdrop.classList.add('hidden');
  }
  restoreAnkiPushFocus();
}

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

  closeBtn.addEventListener('click', cancelAnkiPush);
  cancelBtn.addEventListener('click', cancelAnkiPush);
  backdrop.addEventListener('click', cancelAnkiPush);
  confirmBtn.addEventListener('click', () => {
    if (!ankiPushState) return;
    const st = ankiPushState;
    ankiPushState = null;
    box.classList.add('hidden');
    backdrop.classList.add('hidden');
    restoreAnkiPushFocus();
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
      st.tagSel = [];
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

export function openAnkiPushConfirm({ deck, items, vocabList }) {
  const dom = buildAnkiPushDom();
  if (ankiPushOpen()) return Promise.resolve(null);
  const safeItems = Array.isArray(items) ? items : [];
  const total = safeItems.length;
  const ankied = new Set();
  for (const e of Array.isArray(vocabList) ? vocabList : []) {
    if (e && e.ankiedAt) {
      const w = normalizeWord(e.word);
      if (w) ankied.add(w);
    }
  }
  const skippedCount = safeItems.reduce((s, it) => s + (ankied.has(normalizeWord(it && it.word)) ? 1 : 0), 0);

  const tagsByWord = new Map();
  for (const e of Array.isArray(vocabList) ? vocabList : []) {
    const w = normalizeWord(e && e.word);
    if (w && Array.isArray(e.tags) && e.tags.length && !tagsByWord.has(w)) tagsByWord.set(w, e.tags);
  }

  const tagCounts = new Map();
  for (const it of safeItems) {
    const seen = new Set();
    for (const t of tagsByWord.get(normalizeWord(it && it.word)) || []) {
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

  const itemHitsTagSel = (it, sel) => {
    const tags = tagsByWord.get(normalizeWord(it && it.word)) || [];
    for (const t of tags) {
      if (sel.indexOf(cleanAnkiTagPreview(t)) >= 0) return true;
    }
    return false;
  };

  const syncTagChips = () => {
    const st = ankiPushState;
    const sel = st && Array.isArray(st.tagSel) ? st.tagSel : [];
    for (const b of dom.tfChips.children) {
      const on = b.classList.contains('anki-push-tf-all') ? sel.length === 0 : sel.indexOf(b.getAttribute('data-tag')) >= 0;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };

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
    const skippedM = matchedItems.reduce((s, it) => s + (ankied.has(normalizeWord(it && it.word)) ? 1 : 0), 0);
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

  const ANKI_PREVIEW_MAX = 80;
  dom.tagList.innerHTML = '';
  const frag = document.createDocumentFragment();
  const shownItems = safeItems.slice(0, ANKI_PREVIEW_MAX);
  for (const it of shownItems) {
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
    for (const t of tagsByWord.get(normalizeWord(it && it.word)) || []) {
      const c = cleanAnkiTagPreview(t);
      if (c && tags.indexOf(c) < 0) tags.push(c);
    }
    line.textContent = tags.join(' · ');
    line.title = line.textContent;
    row.append(word, arrow, line);
    frag.appendChild(row);
  }
  if (safeItems.length > ANKI_PREVIEW_MAX) {
    const more = document.createElement('div');
    more.className = 'anki-push-more';
    more.textContent = `… 及其他 ${safeItems.length - ANKI_PREVIEW_MAX} 条（全部都会按上方筛选规则推送）`;
    frag.appendChild(more);
  }
  dom.tagList.appendChild(frag);

  dom.deckName.textContent = String(deck || '');

  return new Promise((resolve) => {
    ankiPushPrevFocus = document.activeElement;
    ankiPushState = { items: safeItems, resolve, renderCount, itemHitsTagSel, tagSel: [] };
    dom.onlyBox.checked = true;
    renderCount();
    dom.backdrop.classList.remove('hidden');
    dom.box.classList.remove('hidden');
    try { (dom.confirmBtn && !dom.confirmBtn.disabled ? dom.confirmBtn : dom.onlyBox)?.focus(); } catch (_) {}
  });
}

export async function sendAnkiPushBatched(items, onlyUnpushed) {
  const CHUNK = 500;
  let totalPushed = 0;
  const allSkipped = [];
  let totalFiltered = 0;
  let allConnectFail = true;
  let anyBatch = false;
  for (let i = 0; i < items.length; i += CHUNK) {
    anyBatch = true;
    const batch = items.slice(i, i + CHUNK);
    const res = await chrome.runtime.sendMessage({ type: 'ANKI_PUSH', items: batch, onlyUnpushed });
    if (!res || !res.ok) return res;
    totalPushed += Number(res.pushed) || 0;
    if (Array.isArray(res.skipped)) allSkipped.push(...res.skipped);
    const uf = Number(res.unpushedFiltered);
    if (Number.isFinite(uf) && uf > 0) totalFiltered += uf;
    if (!res.allConnectFail) allConnectFail = false;
  }
  return {
    ok: true,
    pushed: totalPushed,
    skipped: allSkipped,
    unpushedFiltered: onlyUnpushed ? totalFiltered : undefined,
    allConnectFail: anyBatch && totalPushed === 0 && allConnectFail,
  };
}

let batchAnkiPushing = false;
export async function batchPushAnki() {
  if (batchAnkiPushing) return;
  const ids = [...S.selectedIds];
  if (!ids.length) return;
  const btn = $('batch-anki');
  let s;
  try { s = await getSettings(); } catch (_) { s = {}; }
  if (!s || !s.ankiEnabled) {
    showToast('尚未开启 Anki 推送：请点右上角 ⚙ 打开设置 →「Anki 本地推送」勾选启用', { type: 'warn' });
    return;
  }
  const deck = String(s.ankiDeck || '').trim() || '新闻取词生词本';
  const idSet = new Set(ids);
  const items = toAnkiPushItems(S.list.filter((x) => idSet.has(x.id)));
  if (!items.length) {
    showToast('没有可推送的词条', { type: 'warn' });
    return;
  }
  const confirmed = await openAnkiPushConfirm({ deck, items, vocabList: S.list });
  if (!confirmed) return;
  batchAnkiPushing = true;
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '推送中…';
  }
  try {
    const res = await sendAnkiPushBatched(confirmed.items, confirmed.onlyUnpushed);
    if (!res || !res.ok) {
      showToast('推送失败：' + ((res && res.error) || '扩展刚重载？刷新侧栏后重试'), { type: 'err' });
      return;
    }
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    let text = `已推送 ${res.pushed} 条，跳过 ${skipped.length} 条`;
    if (res && res.pushed === 0 && res.allConnectFail) text += ' · 连接失败：Anki 可能没开';
    const uf = Number(res.unpushedFiltered);
    if (Number.isFinite(uf) && uf > 0) text += `（未推过滤 ${uf} 条）`;
    if (skipped.length > 5) text += ` · 跳过前 5：${skipped.slice(0, 5).join('、')}`;
    showToast(text, { type: res.pushed > 0 ? 'ok' : 'warn', duration: 4200 });
  } catch (e) {
    showToast('推送失败：' + ((e && e.message) || e), { type: 'err' });
  } finally {
    batchAnkiPushing = false;
    if (btn) btn.textContent = origText;
    updateBatchBar();
  }
}

export function bindModalEvents() {
  $('btn-tag-manage')?.addEventListener('click', openTagOps);
  $('btn-tag-ops-close')?.addEventListener('click', closeTagOps);
  $('tag-ops-backdrop')?.addEventListener('click', closeTagOps);
  $('tag-ops-list')?.addEventListener('click', (ev) => {
    const ren = ev.target.closest('.tag-ops-rename');
    if (ren) {
      tagOpsEditing = ren.dataset.tag || '';
      renderTagOpsList();
      const inp = $('tag-ops-list')?.querySelector('.tag-ops-input');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
      return;
    }
    const cancel = ev.target.closest('.tag-ops-cancel');
    if (cancel) {
      const prevTag = tagOpsEditing;
      tagOpsEditing = '';
      renderTagOpsList();
      restoreTagOpsFocus(prevTag);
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
      deleteTag(del.dataset.tag).then((ok) => {
        if (ok) {
          tagOpsEditing = '';
          renderTagOpsList();
        }
      }).catch(() => {});
    }
  });

  $('tag-ops-list')?.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const inp = ev.target && ev.target.classList && ev.target.classList.contains('tag-ops-input') ? ev.target : null;
    if (!inp) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitTagRename(inp.dataset.orig, inp.value);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      const prevTag = inp.dataset.orig || tagOpsEditing;
      tagOpsEditing = '';
      renderTagOpsList();
      restoreTagOpsFocus(prevTag);
    }
  });
}
