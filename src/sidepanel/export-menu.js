// 导出菜单（Anki CSV / Anki+ TSV / Markdown / Obsidian / Quizlet / JSONL / 单词表 / JSON 备份导入与 Anki 整表推送）
import {
  getVocab,
  getSettings,
  saveSettings,
  withVocabLock,
  restoreEncounters,
  normalizeWord,
} from '../lib/storage.js';
import { hasIndexedDB, idbGetAll } from '../lib/idb.js';
import {
  toAnkiCsv,
  toAnkiTsvEnriched,
  toMarkdown,
  toObsidianMarkdown,
  toJsonBackup,
  parseJsonBackup,
  mergeJsonBackup,
  toAnkiPushItems,
  toQuizletTsv,
  toJsonl,
  parseJsonl,
  toWordList,
  downloadText,
  stamp,
} from '../lib/export.js';
import { $, S, saveVocab, ensureInflectionLoaded, allInflectionFormsFor, isSentCard } from './store.js';
import { filtered } from './list-view.js';
import { openAnkiPushConfirm, sendAnkiPushBatched } from './modals.js';
import { confirmDialog } from './dialog.js';
import { showToast } from './toast.js';

let _deps = {
  refresh: async () => {},
};

export function configureExportMenu(deps) {
  _deps = { ..._deps, ...(deps || {}) };
}

export function exportMenuOpen() {
  return !$('export-menu')?.classList.contains('hidden');
}

export function syncExportMenuAria() {
  const btn = $('btn-export-toggle');
  if (!btn) return;
  btn.setAttribute('aria-haspopup', 'true');
  btn.setAttribute('aria-controls', 'export-menu');
  btn.setAttribute('aria-expanded', String(exportMenuOpen()));
}

export function applyCsvTplChecks() {
  const cols = Array.isArray(S.settings && S.settings.csvColumns) ? S.settings.csvColumns : [];
  const set = new Set(cols);
  document.querySelectorAll('#csv-tpl-cols input[data-csv-col]').forEach((chk) => {
    const keys = String(chk.dataset.csvCol || '').split(',').map((s) => s.trim()).filter(Boolean);
    chk.checked = keys.length > 0 && keys.every((k) => set.has(k));
  });
}

function exportScope() {
  const useFiltered = !!($('exp-scope-filtered') && $('exp-scope-filtered').checked);
  return { rows: useFiltered ? filtered() : S.list, suffix: useFiltered ? '_筛选' : '' };
}

/** O(N+E) 单次读取全部 encounters 并在内存按 cardId 分组，避免大词本导出做 N 次串行 IDB 事务。 */
async function enrichRowsWithEncounters(rows) {
  const items = Array.isArray(rows) ? rows : [];
  const byCard = new Map();
  if (hasIndexedDB()) {
    try {
      const allEncs = await idbGetAll('encounters');
      for (const en of Array.isArray(allEncs) ? allEncs : []) {
        if (!en || !en.cardId) continue;
        if (!byCard.has(en.cardId)) byCard.set(en.cardId, []);
        byCard.get(en.cardId).push(en);
      }
      for (const list of byCard.values()) {
        list.sort((a, b) => (Number(b && b.capturedAt) || 0) - (Number(a && a.capturedAt) || 0));
      }
    } catch (_) {}
  }
  const out = [];
  for (const x of items) {
    if (!x) continue;
    const encs = (x.id && byCard.get(x.id)) || S.cardEncountersCache.get(x.id);
    if (encs && encs.length) {
      S.cardEncountersCache.set(x.id, encs);
      out.push({ ...x, encounters: encs });
    } else {
      out.push(x);
    }
  }
  return out;
}

async function importWordsList(words) {
  // 提取备份条目内嵌的 encounters 并剥离出 cards 表，避免卡片表体积膨胀同时完整恢复多源语境
  const encsByWord = new Map();
  const cleanIncoming = (Array.isArray(words) ? words : []).map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    if (Array.isArray(raw.encounters) && raw.encounters.length) {
      const key = normalizeWord(raw.word);
      if (key) {
        if (!encsByWord.has(key)) encsByWord.set(key, []);
        encsByWord.get(key).push(...raw.encounters);
      }
      const copy = { ...raw };
      delete copy.encounters;
      return copy;
    }
    return raw;
  });

  const r = await withVocabLock(async () => {
    const cur = await getVocab();
    const merged = mergeJsonBackup(cur, cleanIncoming);
    await saveVocab(merged.next);
    let restoredEncCount = 0;
    if (encsByWord.size > 0) {
      const idByWord = new Map();
      for (const card of merged.next) {
        const key = normalizeWord(card && card.word);
        if (key && card.id && !idByWord.has(key)) idByWord.set(key, card.id);
      }
      const toRestore = [];
      for (const [key, list] of encsByWord.entries()) {
        const cardId = idByWord.get(key);
        if (!cardId) continue;
        for (const en of list) {
          if (en && typeof en === 'object') toRestore.push({ ...en, cardId });
        }
      }
      if (toRestore.length) {
        restoredEncCount = await restoreEncounters(toRestore).catch(() => 0);
      }
    }
    return { ...merged, restoredEncCount };
  });
  S.encountersLoaded = false;
  await _deps.refresh();
  const encMsg = r.restoredEncCount > 0 ? `，恢复 ${r.restoredEncCount} 条上下文` : '';
  showToast(`导入 ${r.imported} 条，合并 ${r.merged} 条，跳过 ${r.skipped} 条${encMsg}`, { type: 'ok' });
}

/** 扫描并合并同词形重复项（如 running/ran → run），保留最高 FSRS 稳定度并无损合并例句/标签/遭遇。 */
async function mergeDuplicateLemmaCards() {
  await ensureInflectionLoaded();
  const list = S.list.slice();
  const byNorm = new Map();
  for (const c of list) {
    if (!c || isSentCard(c)) continue;
    const k = normalizeWord(c.word);
    if (k && !byNorm.has(k)) byNorm.set(k, c);
  }
  // 用并查集把同词族（inflection.json 互相关联）的词条聚成组
  const parent = new Map();
  const findRoot = (id) => {
    let cur = id;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    let p = id;
    while (parent.get(p) !== cur) {
      const nxt = parent.get(p);
      parent.set(p, cur);
      p = nxt;
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const c of list) {
    if (c && !isSentCard(c) && c.id) parent.set(c.id, c.id);
  }
  for (const c of list) {
    if (!c || isSentCard(c) || !c.id) continue;
    const forms = allInflectionFormsFor(c.word);
    for (const f of forms) {
      const other = byNorm.get(normalizeWord(f));
      if (other && other.id && other.id !== c.id) union(c.id, other.id);
    }
  }
  const groups = new Map();
  for (const c of list) {
    if (!c || isSentCard(c) || !c.id || !parent.has(c.id)) continue;
    const r = findRoot(c.id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(c);
  }
  const dupGroups = [...groups.values()].filter((g) => g.length > 1);
  if (!dupGroups.length) {
    showToast('当前生词本未发现同词形重复项 ✓', { type: 'info' });
    return;
  }
  const removeCount = dupGroups.reduce((sum, g) => sum + (g.length - 1), 0);
  const preview = dupGroups
    .slice(0, 4)
    .map((g) => g.map((x) => x.word).join(' / '))
    .join('；');
  const confirmed = await confirmDialog({
    title: '合并同词形重复项',
    message: `发现 ${dupGroups.length} 组同词形重复词（将合并精简 ${removeCount} 条，如：${preview}${dupGroups.length > 4 ? ' 等' : ''}）。合并后保留最高记忆进度与全部例句、标签、原句上下文。继续？`,
    confirmText: '确认合并',
  });
  if (!confirmed) return;

  await withVocabLock(async () => {
    const cur = await getVocab();
    const byId = new Map(cur.map((c) => [c.id, c]));
    const dropIds = new Set();
    const rebindMap = new Map(); // oldCardId -> winnerCardId
    const uniq = (arr, limit) => {
      const out = [];
      const seen = new Set();
      for (const v of arr) {
        const s = String(v || '').trim();
        if (s && !seen.has(s)) { seen.add(s); out.push(s); if (out.length >= limit) break; }
      }
      return out;
    };

    for (const grp of dupGroups) {
      const freshGrp = grp.map((x) => byId.get(x.id)).filter(Boolean);
      if (freshGrp.length < 2) continue;
      // 选定主词条：优先最短词形（通常为原形，如 run 优于 running），同长取更高 stability/reviews
      freshGrp.sort((a, b) =>
        String(a.word || '').length - String(b.word || '').length
        || (Number(b.stability) || 0) - (Number(a.stability) || 0)
        || (Number(b.reviews) || 0) - (Number(a.reviews) || 0));
      const base = freshGrp[0];
      const bestSrs = freshGrp.slice().sort((a, b) =>
        (Number(b.stability) || 0) - (Number(a.stability) || 0)
        || (Number(b.reviews) || 0) - (Number(a.reviews) || 0))[0];

      const mergedTags = uniq(freshGrp.flatMap((x) => (Array.isArray(x.tags) ? x.tags : [])), 30);
      const mergedSents = uniq(
        freshGrp.flatMap((x) => [x.sentence, ...(Array.isArray(x.sentences) ? x.sentences : [])]),
        8,
      );
      const mergedForms = uniq(
        freshGrp.flatMap((x) => [x.word, ...(Array.isArray(x.forms) ? x.forms : [])])
          .filter((w) => normalizeWord(w) !== normalizeWord(base.word)),
        16,
      );
      const ghMap = new Map();
      for (const x of freshGrp) {
        if (!Array.isArray(x.gradeHistory)) continue;
        for (const ev of x.gradeHistory) {
          if (ev && Number.isFinite(Number(ev.t)) && !ghMap.has(Number(ev.t))) {
            ghMap.set(Number(ev.t), { t: Number(ev.t), g: String(ev.g || 'good') });
          }
        }
      }
      const mergedGh = [...ghMap.values()].sort((a, b) => a.t - b.t).slice(-200);
      const merged = {
        ...base,
        meaning: freshGrp.map((x) => x.meaning).filter(Boolean).sort((a, b) => b.length - a.length)[0] || base.meaning || '',
        phonetic: base.phonetic || freshGrp.find((x) => x.phonetic)?.phonetic || '',
        pos: base.pos || freshGrp.find((x) => x.pos)?.pos || '',
        defEn: base.defEn || freshGrp.find((x) => x.defEn)?.defEn || '',
        sentence: mergedSents[0] || base.sentence || '',
        sentences: mergedSents,
        tags: mergedTags,
        forms: mergedForms,
        savedCount: freshGrp.reduce((s, x) => s + (Number(x.savedCount) || 1), 0),
        createdAt: Math.min(...freshGrp.map((x) => Number(x.createdAt) || Date.now())),
        updatedAt: Date.now(),
        stage: bestSrs.stage ?? base.stage ?? 0,
        reviews: Math.max(...freshGrp.map((x) => Number(x.reviews) || 0)),
        lapses: Math.max(...freshGrp.map((x) => Number(x.lapses) || 0)),
        graduated: freshGrp.some((x) => x.graduated === true),
        ease: bestSrs.ease ?? base.ease,
        stability: bestSrs.stability ?? base.stability,
        difficulty: bestSrs.difficulty ?? base.difficulty,
        fsrsState: bestSrs.fsrsState ?? base.fsrsState,
        dueAt: bestSrs.dueAt ?? base.dueAt,
        lastReviewAt: Math.max(...freshGrp.map((x) => Number(x.lastReviewAt) || 0)) || undefined,
        ...(mergedGh.length ? { gradeHistory: mergedGh } : {}),
      };
      byId.set(base.id, merged);
      for (let i = 1; i < freshGrp.length; i += 1) {
        dropIds.add(freshGrp[i].id);
        rebindMap.set(freshGrp[i].id, base.id);
      }
    }

    const next = cur.filter((x) => x && !dropIds.has(x.id)).map((x) => byId.get(x.id) || x);
    await saveVocab(next);

    if (hasIndexedDB() && rebindMap.size > 0) {
      try {
        const allEncs = await idbGetAll('encounters');
        const toRebind = [];
        for (const en of Array.isArray(allEncs) ? allEncs : []) {
          if (en && rebindMap.has(en.cardId)) {
            toRebind.push({ ...en, cardId: rebindMap.get(en.cardId) });
          }
        }
        if (toRebind.length) await restoreEncounters(toRebind);
      } catch (_) {}
    }
  });

  S.encountersLoaded = false;
  S.cardEncountersCache.clear();
  await _deps.refresh();
  showToast(`已合并 ${dupGroups.length} 组同词形，精简 ${removeCount} 条重复词卡`, { type: 'ok' });
}

let ankiPushing = false;

export function bindExportEvents() {
  syncExportMenuAria();

  $('btn-export-toggle')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    $('export-menu')?.classList.toggle('hidden');
    syncExportMenuAria();
  });
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.menu-wrap')) {
      $('export-menu')?.classList.add('hidden');
      syncExportMenuAria();
    }
  });
  $('export-menu')?.addEventListener('click', (ev) => {
    if (ev.target.closest('.menu-item') && !ev.target.closest('#exp-scope-wrap')) {
      $('export-menu')?.classList.add('hidden');
      syncExportMenuAria();
    }
  });
  $('export-menu')?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const lbl = ev.target && ev.target.closest ? ev.target.closest('label.menu-item[role="button"]') : null;
    if (!lbl) return;
    ev.preventDefault();
    const inp = lbl.querySelector('input[type="file"]');
    if (inp) inp.click();
  });

  $('btn-export-csv')?.addEventListener('click', () => {
    const sc = exportScope();
    const csvCols = Array.isArray(S.settings.csvColumns) ? S.settings.csvColumns : [];
    const csv = csvCols.length ? toAnkiCsv(sc.rows, { columns: csvCols }) : toAnkiCsv(sc.rows);
    // 下载层加 UTF-8 BOM 防止 Windows Excel 打开中文乱码（toAnkiCsv 纯函数保持原样兼容单测）
    downloadText(`生词本_Anki${sc.suffix}_${stamp()}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8');
  });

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
      S.settings = await saveSettings({ csvColumns: cols });
    } catch (_) {}
  });

  $('btn-export-anki-plus')?.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'EXPORT_ANKI_DATA' }).catch(() => null);
    if (!res || !res.ok) { showToast('导出失败：扩展刚重载？刷新侧栏后重试', { type: 'err' }); return; }
    const tsv = toAnkiTsvEnriched(res.rows);
    downloadText(`生词本_Anki全量_${stamp()}.txt`, tsv, 'text/tab-separated-values;charset=utf-8');
  });

  $('btn-export-md')?.addEventListener('click', async () => {
    const sc = exportScope();
    const enriched = await enrichRowsWithEncounters(sc.rows);
    downloadText(`生词本${sc.suffix}_${stamp()}.md`, toMarkdown(enriched), 'text/markdown;charset=utf-8');
  });

  $('btn-export-obsidian')?.addEventListener('click', async () => {
    const sc = exportScope();
    const enriched = await enrichRowsWithEncounters(sc.rows);
    downloadText(`生词本_Obsidian${sc.suffix}_${stamp()}.md`, toObsidianMarkdown(enriched), 'text/markdown;charset=utf-8');
  });

  $('btn-merge-lemmas')?.addEventListener('click', () => {
    mergeDuplicateLemmaCards().catch((e) => {
      showToast('合并失败：' + ((e && e.message) || e), { type: 'err' });
    });
  });

  $('btn-export-quizlet')?.addEventListener('click', () => {
    const sc = exportScope();
    downloadText(`生词本_Quizlet${sc.suffix}_${stamp()}.txt`, toQuizletTsv(sc.rows), 'text/tab-separated-values;charset=utf-8');
  });

  $('btn-export-jsonl')?.addEventListener('click', () => {
    const sc = exportScope();
    downloadText(`生词本${sc.suffix}_${stamp()}.jsonl`, toJsonl(sc.rows), 'application/x-ndjson;charset=utf-8');
  });

  $('btn-export-words')?.addEventListener('click', () => {
    const sc = exportScope();
    downloadText(`生词本_单词表${sc.suffix}_${stamp()}.txt`, toWordList(sc.rows, { unique: true }), 'text/plain;charset=utf-8');
  });

  $('btn-export-json')?.addEventListener('click', async () => {
    try {
      const sc = exportScope();
      const enriched = await enrichRowsWithEncounters(sc.rows);
      downloadText(`生词本_备份${sc.suffix}_${stamp()}.json`, toJsonBackup(enriched), 'application/json;charset=utf-8');
    } catch (e) {
      showToast('导出失败：' + ((e && e.message) || e), { type: 'err' });
    }
  });

  $('import-file')?.addEventListener('change', async (ev) => {
    const input = ev.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    let words = null;
    try {
      words = parseJsonBackup(await file.text());
    } catch (e) {
      showToast(`导入失败：${(e && e.message) || e}。未改动任何数据。`, { type: 'err' });
      return;
    }
    try {
      await importWordsList(words);
    } catch (e) {
      showToast(`导入失败：${(e && e.message) || e}。未改动任何数据。`, { type: 'err' });
    }
  });

  $('import-jsonl')?.addEventListener('change', async (ev) => {
    const input = ev.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    let words = null;
    try {
      words = parseJsonl(await file.text());
    } catch (e) {
      showToast(`导入失败：${(e && e.message) || e}。未改动任何数据。`, { type: 'err' });
      return;
    }
    words = words.filter((x) => x && typeof x === 'object' && x.word);
    if (!words.length) {
      showToast('导入失败：文件里没有有效词条（每行需为含 word 字段的 JSON 对象）。未改动任何数据。', { type: 'err' });
      return;
    }
    try {
      await importWordsList(words);
    } catch (e) {
      showToast(`导入失败：${(e && e.message) || e}。未改动任何数据。`, { type: 'err' });
    }
  });

  $('btn-anki-push')?.addEventListener('click', async () => {
    if (ankiPushing) return;
    const btn = $('btn-anki-push');
    let s;
    try { s = await getSettings(); } catch (_) { s = {}; }
    if (!s || !s.ankiEnabled) {
      showToast('尚未开启 Anki 推送：请点右上角 ⚙ 打开设置 →「Anki 本地推送」勾选启用', { type: 'warn' });
      return;
    }
    const deck = String(s.ankiDeck || '').trim() || '新闻取词生词本';
    const items = toAnkiPushItems(S.list);
    if (!items.length) {
      showToast('生词本为空，没有可推送的词条', { type: 'warn' });
      return;
    }
    const confirmed = await openAnkiPushConfirm({ deck, items, vocabList: S.list });
    if (!confirmed) return;
    ankiPushing = true;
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
      ankiPushing = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = origText;
      }
    }
  });
}
