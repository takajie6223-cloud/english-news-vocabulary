import { S, settings, DOCK_HIDDEN_KEY, ctxAlive, siteBlocked } from './site-gate.js';
import { activeSocialAdapter } from './adapters.js';
import { CSS, escapeHtml, escapeAttr, ensureUi, systemPrefersDark, syncDockVisibility } from './ui-shell.js';
import { rangeFromPoint, wordFromTextRange, rectNearPoint } from './hit-test.js';

const HL_ROOT_SEL = 'p,li,h1,h2,h3,h4,blockquote,figcaption,td,th,.textLayer,div[data-testid="tweetText"]'; // 只在这些容器子树里找正文
// R9：.rv-para-zh（段译译文块）也在跳过名单——译文块里会带原英文（【句译】+原文），
// 不排除的话补标/重扫可能给译文里的生词再打一层荧光
const HL_SKIP_SEL = 'script,style,noscript,textarea,input,select,svg,code,pre,[contenteditable],mark[data-rv-hl],[data-rv],.rv-para-zh,.rv-yt-zh,.rv-x-bar,.rv-pdf-paras';
const HL_MAX_WORDS = 2000;        // 生词表上限
const HL_MAX_NODES = 3000;        // 单次扫描处理节点上限
const HL_MAX_PAGE_CHARS = 300000; // 整页总文本超限则整页跳过（防卡顿）
const hlState = {
  enabled: false,
  rx: null,                 // truthy token-scan marker when wordSet non-empty
  words: [],                // 1.7 当前生词表（小写归一化，storage.onChanged 重同步 diff 用）
  wordSet: new Set(),       // O(1) lookup set replacing 2000-word alternation regex
  baseWords: [],            // 生词本原词表（未展开屈折）
  meanings: new Map(),      // 1.8 word→释义映射（荧光词 hover 原生 title 用，释义截 40 字符）
  wordMeta: new Map(),      // baseWord -> { word, phonetic, meaning }
  baseOf: new Map(),        // surfaceForm -> baseWord
  processed: new WeakSet(), // 已处理文本节点（含 mark 内文本），防重扫重复标记
  cssRanges: new Map(),     // TextNode -> Range[] (zero-DOM CSS.highlights mode on SPA/X)
  cssHighlightObj: null,    // Persistent Highlight instance mutated incrementally
  mo: null,
  timer: null,
  pendingRoots: new Set(),  // MutationObserver 收集的增量待扫子树
  pageCheckedOk: false,     // 整页字数阈值初检缓存，增量扫描免重复全页统计
  hoverWired: false,
};
const HL_TOKEN_SCAN_RX = /[A-Za-z]{3,}/g;
function hlCssObj() {
  return typeof globalThis !== 'undefined' ? globalThis.CSS : (typeof window !== 'undefined' ? window.CSS : null);
}
const HL_SPA_HOST_RE = /(^|\.)(x\.com|twitter\.com|reddit\.com|youtube\.com|twitch\.tv|threads\.net|bsky\.app|github\.com)$/i;
function hlUseCssApi() {
  try {
    const cssObj = hlCssObj();
    const host = (typeof location !== 'undefined' && location.hostname) ? location.hostname : '';
    const isSpa = !!(activeSocialAdapter() || HL_SPA_HOST_RE.test(host));
    return !!(isSpa && typeof Highlight !== 'undefined' && cssObj && cssObj.highlights);
  } catch (_) {
    return false;
  }
}
function hlEnsureCssHighlight() {
  const cssObj = hlCssObj();
  if (typeof Highlight === 'undefined' || !cssObj || !cssObj.highlights) return null;
  if (!hlState.cssHighlightObj) {
    hlState.cssHighlightObj = new Highlight();
    cssObj.highlights.set('rv-hl', hlState.cssHighlightObj);
  } else if (!cssObj.highlights.has('rv-hl')) {
    cssObj.highlights.set('rv-hl', hlState.cssHighlightObj);
  }
  return hlState.cssHighlightObj;
}
function hlRebuildCssHighlight(forcePrune) {
  try {
    const cssObj = hlCssObj();
    if (typeof Highlight === 'undefined' || !cssObj || !cssObj.highlights) return;
    const hl = hlEnsureCssHighlight();
    if (!hl) return;
    if (forcePrune || hlState.cssRanges.size > 250) {
      hlState.cssRanges.forEach(function (ranges, node) {
        if (!node || !node.isConnected) {
          hlState.cssRanges.delete(node);
          for (let i = 0; i < ranges.length; i++) {
            try { hl.delete(ranges[i]); } catch (_) {}
          }
        }
      });
    }
    if (!hlState.cssRanges.size || !hl.size) cssObj.highlights.delete('rv-hl');
    else if (!cssObj.highlights.has('rv-hl')) cssObj.highlights.set('rv-hl', hl);
  } catch (_) {}
}

function hlEscapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hlBuildRegexFromWords(words) {
  if (!words.length) {
    hlState.rx = null;
    hlState.wordSet = new Set();
    return;
  }
  const uniq = Array.from(new Set(words));
  uniq.sort(function (a, b) { return b.length - a.length; });
  hlState.words = uniq;
  hlState.wordSet = new Set(uniq);
  hlState.rx = HL_TOKEN_SCAN_RX;
}

// 1.7 词表归一化共用入口：list（entry 对象或字符串）→ 小写/trim/只留 ≥3 字符纯英文词
// → words 存档 + 合并成一个正则。1.8 起同时保留 word→释义 Map（hover 原生 title 用）。
// hlFetchVocab（GET_VOCAB）与 storage.onChanged 重同步（changes.vocab.newValue）
// 两条链路共用，保证口径一致
function hlApplyWords(list) {
  const src = Array.isArray(list) ? list : [];
  const words = [];
  const meanings = new Map(); // 1.8 小写词 → 释义（截 40 字符）
  const wordMeta = new Map();
  const learningOnly = settings.highlightMode === 'learning';
  for (let i = 0; i < src.length && words.length < HL_MAX_WORDS; i++) {
    const it = src[i];
    if (learningOnly && it && typeof it === 'object' && it.graduated === true) continue;
    const w = String((it && typeof it === 'object' ? it.word : it) || '').toLowerCase().trim();
    if (/^[a-z]{3,}$/.test(w)) {
      words.push(w);
      // 1.8 顺带记下释义：空白归一后截 40 字符（超出补省略号），同一词以先到者为准
      if (it && typeof it === 'object' && it.meaning != null) {
        const mn = String(it.meaning).replace(/\s+/g, ' ').trim();
        if (mn && !meanings.has(w)) meanings.set(w, mn.length > 40 ? mn.slice(0, 40) + '…' : mn);
        if (!wordMeta.has(w)) {
          wordMeta.set(w, {
            word: w,
            phonetic: String(it.phonetic || '').trim(),
            meaning: mn,
          });
        }
      }
    }
  }
  hlState.baseWords = words.slice();
  hlState.words = words;
  hlState.meanings = meanings;
  hlState.wordMeta = wordMeta;
  hlState.baseOf = new Map();
  hlBuildRegexFromWords(words);
}

async function hlExpandInflections() {
  try {
    if (!hlState.baseWords.length || !ctxAlive()) return;
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: 'GET_INFLECTIONS', words: hlState.baseWords }),
      new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 1500); }),
    ]).catch(function () { return null; });
    if (!res || !res.ok || !res.forms || typeof res.forms !== 'object') return;
    const expanded = hlState.baseWords.slice();
    const bases = Object.keys(res.forms);
    for (let i = 0; i < bases.length; i++) {
      const base = String(bases[i] || '').toLowerCase().trim();
      const forms = res.forms[bases[i]];
      if (!Array.isArray(forms)) continue;
      const baseMn = hlState.meanings.get(base);
      for (let j = 0; j < forms.length; j++) {
        const f = String(forms[j] || '').toLowerCase().trim();
        if (!/^[a-z]{3,}$/.test(f)) continue;
        expanded.push(f);
        if (!hlState.baseOf.has(f)) hlState.baseOf.set(f, base);
        if (baseMn && !hlState.meanings.has(f)) hlState.meanings.set(f, baseMn);
      }
    }
    hlBuildRegexFromWords(expanded);
  } catch (_) {}
}

// 拉生词本 → 归一化（小写、trim、只留 ≥3 字符纯英文词）→ 合并成一个正则。
// 1.7 返回是否成功：失败时调用方不动现有标记（防瞬时错误把荧光清光）
async function hlFetchVocab() {
  hlState.rx = null;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_VOCAB' });
    const list = res && res.ok && Array.isArray(res.list) ? res.list : [];
    hlApplyWords(list);
    await hlExpandInflections();
    return true;
  } catch (_) {
    hlState.rx = null; // 失败静默不标
    hlState.words = [];
    hlState.baseWords = [];
    hlState.meanings = new Map(); // 1.8 同步清空释义映射
    hlState.wordMeta = new Map();
    hlState.baseOf = new Map();
    return false;
  }
}

// 文本节点准入：跳过已处理、脚本样式类标签、我们的宿主与已打的 mark
function hlAcceptNode(n) {
  try {
    const v = n.nodeValue || '';
    if (v.trim().length < 3) return NodeFilter.FILTER_REJECT; // 最短词 3 字符，更短不可能命中
    if (hlState.processed.has(n)) return NodeFilter.FILTER_REJECT;
    const p = n.parentElement;
    if (!p || p.closest(HL_SKIP_SEL)) return NodeFilter.FILTER_REJECT;
    return NodeFilter.FILTER_ACCEPT;
  } catch (_) {
    return NodeFilter.FILTER_REJECT;
  }
}

// 单个文本节点：一次正则找全部命中区间，拆成 [text, mark, text…] 的 fragment 替换原节点。
// 1.7 抽出 rx 参数：全量扫描（hlScan）省略=用 hlState.rx；单词补标（hlMarkWordIn）
// 传单次构建的单词正则——单节点标记能力由此变为可复用
function hlFindMatches(text, customRx) {
  const hits = [];
  if (customRx) {
    customRx.lastIndex = 0;
    let m;
    while ((m = customRx.exec(text))) {
      if (!m[0]) { customRx.lastIndex++; continue; }
      hits.push({ index: m.index, text: m[0] });
    }
    return hits;
  }
  const set = hlState.wordSet;
  if (!set || !set.size) return hits;
  const scan = /[A-Za-z]{3,}/g;
  let m;
  while ((m = scan.exec(text))) {
    const w = m[0];
    if (!set.has(w.toLowerCase())) continue;
    hits.push({ index: m.index, text: w });
  }
  return hits;
}

function hlMarkNode(node, rx) {
  try {
    if (!rx && (!hlState.wordSet || !hlState.wordSet.size)) return false;
    const text = node.nodeValue || '';
    const parent = node.parentNode;
    if (!parent) { hlState.processed.add(node); return false; }
    if (text.length > 20000) { hlState.processed.add(node); return false; } // 超长节点防御性跳过
    const hits = hlFindMatches(text, rx || null);
    if (!hits.length) { hlState.processed.add(node); return false; }
    if (hlUseCssApi()) {
      const ranges = [];
      const hlObj = hlEnsureCssHighlight();
      for (let hi = 0; hi < hits.length; hi++) {
        const h = hits[hi];
        try {
          const rng = document.createRange();
          rng.setStart(node, h.index);
          rng.setEnd(node, h.index + h.text.length);
          ranges.push(rng);
          if (hlObj) hlObj.add(rng);
        } catch (_) {}
      }
      hlState.processed.add(node);
      if (ranges.length) {
        const prev = hlState.cssRanges.get(node);
        hlState.cssRanges.set(node, prev ? prev.concat(ranges) : ranges);
        return true;
      }
      return false;
    }
    const frag = document.createDocumentFragment();
    let last = 0;
    for (let hi = 0; hi < hits.length; hi++) {
      const h = hits[hi];
      if (h.index < last) continue;
      if (h.index > last) frag.appendChild(document.createTextNode(text.slice(last, h.index)));
      const mark = document.createElement('mark');
      mark.className = 'rv-hl';
      mark.setAttribute('data-rv-hl', '1'); // 防重标记
      mark.textContent = h.text;
      try {
        const key = String(h.text || '').toLowerCase();
        const base = (hlState.baseOf && hlState.baseOf.get(key)) || key;
        const mn = hlState.meanings && (hlState.meanings.get(key) || hlState.meanings.get(base));
        if (mn) mark.title = base + '：' + mn;
        if (base !== key) mark.setAttribute('data-rv-lemma', base);
      } catch (_) {}
      frag.appendChild(mark);
      last = h.index + h.text.length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    for (let i = 0; i < frag.childNodes.length; i++) hlState.processed.add(frag.childNodes[i]);
    hlState.processed.add(node);
    parent.replaceChild(frag, node);
    return true;
  } catch (_) {
    try { hlState.processed.add(node); } catch (_) {}
    return false;
  }
}

// 1.7 单词补标专用的文本节点准入：不查 processed（补标必须覆盖已扫过的文本），
// 但仍跳过脚本样式/我们的宿主/已打的 mark——mark 内部文本由 HL_SKIP_SEL 挡住，
// 这一条就是「用户收藏后 storage.onChanged 又触发重同步」不双重标记的防线之一
function hlAcceptNodeFresh(n) {
  try {
    const v = n.nodeValue || '';
    if (v.trim().length < 3) return NodeFilter.FILTER_REJECT;
    const p = n.parentElement;
    if (!p || p.closest(HL_SKIP_SEL)) return NodeFilter.FILTER_REJECT;
    return NodeFilter.FILTER_ACCEPT;
  } catch (_) {
    return NodeFilter.FILTER_REJECT;
  }
}

// 1.7 单词补标（荧光模块复用入口）：在 root 子树的受限容器（p,li,h1~h4,blockquote,
// figcaption,td,th）里标出 word。与全量扫描的差异：绕过 processed WeakSet（已扫过的
// 文本也要补新词）、单次调用无防抖、处理的文本节点上限仍为 HL_MAX_NODES。
// 防重标记三重保障：① HL_SKIP_SEL 挡住 mark 内部；② 拆分产物全部记入 processed，
// observer 触发的 hlScan 会跳过；③ 拆分本身按 \b 词边界整词替换，不会嵌套 mark
function hlMarkWordIn(root, word) {
  let touched = 0;
  try {
    if (!hlState.enabled || !root || !root.querySelectorAll) return 0;
    const w = String(word || '').toLowerCase().trim();
    if (!/^[a-z][a-z' -]{2,}$/.test(w)) return 0; // 只标像词/短语的，与生词本口径兼容
    const rx = new RegExp('\\b(' + hlEscapeRe(w) + ')\\b', 'gi');
    const roots = root.querySelectorAll(HL_ROOT_SEL);
    for (let i = 0; i < roots.length && touched < HL_MAX_NODES; i++) {
      const r = roots[i];
      if (r.closest && r.closest(HL_SKIP_SEL)) continue;
      let walker;
      try {
        walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, { acceptNode: hlAcceptNodeFresh });
      } catch (_) { continue; }
      const batch = [];
      let n;
      while ((n = walker.nextNode()) && batch.length < HL_MAX_NODES - touched) batch.push(n);
      for (let j = 0; j < batch.length && touched < HL_MAX_NODES; j++) {
        touched++;
        hlMarkNode(batch[j], rx);
      }
    }
    if (hlUseCssApi()) hlRebuildCssHighlight();
  } catch (_) {}
  return touched;
}

// 扫正文容器（传 rootsOverride 时仅增量扫受变动子树）；重扫时靠 processed 跳过已处理节点
function hlScan(rootsOverride) {
  if (!hlState.enabled || !hlState.rx) return 0;
  let touched = 0;
  try {
    if (!document.body) return 0;
    const isIncremental = Array.isArray(rootsOverride) && rootsOverride.length > 0;
    if (!isIncremental || !hlState.pageCheckedOk) {
      // 整页总文本超限则整页跳过。textContent 会把 <script>/<style> 源码也算进去
      // （测试页内联注入词典就有 ~60 万字符），先减掉这类非正文文本再比阈值
      let total = (document.body.textContent || '').length;
      document.querySelectorAll('script,style,noscript').forEach(function (s) {
        total -= (s.textContent || '').length;
      });
      if (total > HL_MAX_PAGE_CHARS) return 0;
      hlState.pageCheckedOk = true;
    }
    const rootSet = new Set();
    if (isIncremental) {
      for (let i = 0; i < rootsOverride.length; i++) {
        const node = rootsOverride[i];
        if (!node || !node.isConnected) continue;
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (!el) continue;
        if (el.closest && el.closest(HL_SKIP_SEL)) continue;
        const hostRoot = el.closest && el.closest(HL_ROOT_SEL);
        if (hostRoot) {
          rootSet.add(hostRoot);
        } else if (el.querySelectorAll) {
          const inner = el.querySelectorAll(HL_ROOT_SEL);
          for (let k = 0; k < inner.length; k++) rootSet.add(inner[k]);
        }
      }
    } else {
      const allRoots = document.querySelectorAll(HL_ROOT_SEL);
      for (let i = 0; i < allRoots.length; i++) rootSet.add(allRoots[i]);
    }
    const roots = Array.from(rootSet);
    for (let i = 0; i < roots.length && touched < HL_MAX_NODES; i++) {
      const root = roots[i];
      if (!root || !root.isConnected || (root.closest && root.closest(HL_SKIP_SEL))) continue;
      let walker;
      try {
        walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: hlAcceptNode });
      } catch (_) { continue; }
      const batch = [];
      let n;
      while ((n = walker.nextNode()) && batch.length < HL_MAX_NODES - touched) batch.push(n);
      for (let j = 0; j < batch.length && touched < HL_MAX_NODES; j++) {
        if (hlState.processed.has(batch[j])) continue;
        if (hlMarkNode(batch[j])) touched++;
      }
    }
    if (hlUseCssApi()) hlRebuildCssHighlight();
  } catch (_) {}
  return touched;
}

// SPA 防抖监听：只把变动子树记入 pendingRoots，1.5s 后增量补标
function hlObserve() {
  if (hlState.mo || !hlState.enabled) return;
  try {
    hlState.mo = new MutationObserver(function (mutations) {
      if (!hlState.enabled) return;
      let relevant = false;
      if (Array.isArray(mutations)) {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          const tgt = m && m.target;
          const el = tgt && tgt.nodeType === 1 ? tgt : (tgt && tgt.parentElement);
          if (!el || (el.closest && el.closest('[data-rv],mark[data-rv-hl],.rv-para-zh,.rv-yt-zh'))) continue;
          relevant = true;
          if (m.addedNodes && m.addedNodes.length) {
            for (let j = 0; j < m.addedNodes.length; j++) {
              const an = m.addedNodes[j];
              if (an && (an.nodeType === 1 || an.nodeType === 3)) hlState.pendingRoots.add(an);
            }
          } else {
            hlState.pendingRoots.add(el);
          }
        }
      } else {
        relevant = true;
      }
      if (!relevant) return;
      if (hlState.timer) clearTimeout(hlState.timer);
      hlState.timer = setTimeout(function () {
        hlState.timer = null;
        const batchRoots = Array.from(hlState.pendingRoots);
        hlState.pendingRoots.clear();
        hlScan(batchRoots.length ? batchRoots : null);
      }, 1500);
    });
    hlState.mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  } catch (_) {
    hlState.mo = null;
  }
}

function hlUnobserve() {
  if (hlState.mo) { try { hlState.mo.disconnect(); } catch (_) {} hlState.mo = null; }
  if (hlState.timer) { clearTimeout(hlState.timer); hlState.timer = null; }
  if (hlState.pendingRoots) hlState.pendingRoots.clear();
}

// 关闭设置：unwrap 所有 mark 保留原文本（只归一化受影响的父节点，不动全文档）
function hlRemoveMarks() {
  try {
    const marks = Array.prototype.slice.call(document.querySelectorAll('mark.rv-hl[data-rv-hl]'));
    if (!marks.length) return;
    const parents = new Set();
    marks.forEach(function (mk) {
      const p = mk.parentNode;
      if (!p) return;
      parents.add(p);
      p.replaceChild(document.createTextNode(mk.textContent || ''), mk);
    });
    parents.forEach(function (p) { try { p.normalize(); } catch (_) {} });
  } catch (_) {}
}

// 1.7 重同步的「删除词除标」：只拆词已不在 keepSet 里的 mark（保留原文 + 父节点 normalize）。
// 与 hlRemoveMarks（全拆，关设置用）的差异：保住仍在线词表的标记，避免整页闪烁
function hlRemoveMarksExcept(keepSet) {
  try {
    const marks = Array.prototype.slice.call(document.querySelectorAll('mark.rv-hl[data-rv-hl]'));
    if (!marks.length) return;
    const parents = new Set();
    marks.forEach(function (mk) {
      const w = String(mk.textContent || '').toLowerCase().trim();
      const base = (mk.getAttribute('data-rv-lemma') || (hlState.baseOf && hlState.baseOf.get(w)) || w).toLowerCase();
      if (keepSet && (keepSet.has(w) || keepSet.has(base))) return; // 词仍在生词本：标记保留
      const p = mk.parentNode;
      if (!p) return;
      parents.add(p);
      p.replaceChild(document.createTextNode(mk.textContent || ''), mk);
    });
    parents.forEach(function (p) { try { p.normalize(); } catch (_) {} });
  } catch (_) {}
}

function hlTipHideSoon() {
  if (S.hlTipTimer) clearTimeout(S.hlTipTimer);
  S.hlTipTimer = setTimeout(function () {
    S.hlTipTimer = null;
    if (S.hlTip) S.hlTip.classList.remove('rv-show');
  }, 180);
}

function hlTipShowForMark(mk) {
  try {
    if (!mk) return;
    ensureUi();
    if (!S.hlTip) return;
    if (S.hlTipTimer) { clearTimeout(S.hlTipTimer); S.hlTipTimer = null; }
    const raw = String(mk.textContent || '').toLowerCase().trim();
    const base = (mk.getAttribute('data-rv-lemma') || (hlState.baseOf && hlState.baseOf.get(raw)) || raw).toLowerCase();
    const meta = hlState.wordMeta && hlState.wordMeta.get(base);
    const mn = (meta && meta.meaning) || (hlState.meanings && (hlState.meanings.get(raw) || hlState.meanings.get(base))) || '';
    if (!mn) return;
    const ph = (meta && meta.phonetic) || '';
    S.hlTip.innerHTML =
      '<span class="rv-hl-tip-w">' + escapeHtml(base) + '</span>' +
      (ph ? '<span class="rv-hl-tip-ph">' + escapeHtml(ph) + '</span>' : '') +
      '<span class="rv-hl-tip-m">' + escapeHtml(mn.length > 48 ? mn.slice(0, 48) + '…' : mn) + '</span>' +
      '<button type="button" class="rv-hl-tip-speak" data-w="' + escapeAttr(base) + '" title="朗读">🔊</button>' +
      '<button type="button" class="rv-hl-tip-act rv-hl-tip-open" data-w="' + escapeAttr(base) + '" title="打开完整释义气泡">查</button>' +
      '<button type="button" class="rv-hl-tip-act rv-hl-tip-master" data-w="' + escapeAttr(base) + '" title="标为已掌握（毕业）">✓</button>';
    S.hlTip.classList.toggle('rv-dark', systemPrefersDark());
    S.hlTip.classList.add('rv-show');
    const r = mk.getBoundingClientRect();
    const tw = S.hlTip.offsetWidth || 200;
    const th = S.hlTip.offsetHeight || 32;
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - tw - 8));
    let top = r.top - th - 6;
    if (top < 8) top = r.bottom + 6;
    S.hlTip.style.left = Math.round(left) + 'px';
    S.hlTip.style.top = Math.round(top) + 'px';
  } catch (_) {}
}

function hlTipShowForWordRect(rawWord, rect) {
  try {
    if (!rawWord || !rect) return;
    ensureUi();
    if (!S.hlTip) return;
    if (S.hlTipTimer) { clearTimeout(S.hlTipTimer); S.hlTipTimer = null; }
    const raw = String(rawWord || '').toLowerCase().trim();
    const base = ((hlState.baseOf && hlState.baseOf.get(raw)) || raw).toLowerCase();
    const meta = hlState.wordMeta && hlState.wordMeta.get(base);
    const mn = (meta && meta.meaning) || (hlState.meanings && (hlState.meanings.get(raw) || hlState.meanings.get(base))) || '';
    if (!mn) return;
    const ph = (meta && meta.phonetic) || '';
    S.hlTip.innerHTML =
      '<span class="rv-hl-tip-w">' + escapeHtml(base) + '</span>' +
      (ph ? '<span class="rv-hl-tip-ph">' + escapeHtml(ph) + '</span>' : '') +
      '<span class="rv-hl-tip-m">' + escapeHtml(mn.length > 48 ? mn.slice(0, 48) + '…' : mn) + '</span>' +
      '<button type="button" class="rv-hl-tip-speak" data-w="' + escapeAttr(base) + '" title="朗读">🔊</button>' +
      '<button type="button" class="rv-hl-tip-act rv-hl-tip-open" data-w="' + escapeAttr(base) + '" title="打开完整释义气泡">查</button>' +
      '<button type="button" class="rv-hl-tip-act rv-hl-tip-master" data-w="' + escapeAttr(base) + '" title="标为已掌握（毕业）">✓</button>';
    S.hlTip.classList.toggle('rv-dark', systemPrefersDark());
    S.hlTip.classList.add('rv-show');
    const tw = S.hlTip.offsetWidth || 200;
    const th = S.hlTip.offsetHeight || 32;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - tw - 8));
    let top = rect.top - th - 6;
    if (top < 8) top = rect.bottom + 6;
    S.hlTip.style.left = Math.round(left) + 'px';
    S.hlTip.style.top = Math.round(top) + 'px';
  } catch (_) {}
}

function hlWireHover() {
  if (hlState.hoverWired) return;
  hlState.hoverWired = true;
  try {
    document.addEventListener('mouseover', function (e) {
      try {
        if (!hlState.enabled) return;
        const mk = e.target && e.target.closest ? e.target.closest('mark.rv-hl[data-rv-hl]') : null;
        if (mk) { hlTipShowForMark(mk); return; }
      } catch (_) {}
    }, true);
    document.addEventListener('mouseout', function (e) {
      try {
        const mk = e.target && e.target.closest ? e.target.closest('mark.rv-hl[data-rv-hl]') : null;
        if (mk) hlTipHideSoon();
      } catch (_) {}
    }, true);
    let cssHoverTimer = null;
    document.addEventListener('mousemove', function (e) {
      try {
        if (!hlState.enabled || !hlState.cssRanges || !hlState.cssRanges.size) return;
        const tgt = e.target;
        if (!tgt || !tgt.closest || !tgt.closest(HL_ROOT_SEL)) {
          if (S.hlTip && S.hlTip.classList.contains('rv-show')) hlTipHideSoon();
          return;
        }
        if (cssHoverTimer) return;
        cssHoverTimer = setTimeout(function () {
          cssHoverTimer = null;
          try {
            const rng = rangeFromPoint(e.clientX, e.clientY);
            const w = wordFromTextRange(rng);
            const lw = w ? w.toLowerCase() : '';
            if (lw && hlState.meanings && hlState.meanings.has(lw)) {
              const rc = rng && rng.getBoundingClientRect ? rng.getBoundingClientRect() : null;
              if (rc && rectNearPoint(rc, e.clientX, e.clientY)) {
                hlTipShowForWordRect(lw, rc);
                return;
              }
            }
            if (S.hlTip && S.hlTip.classList.contains('rv-show')) hlTipHideSoon();
          } catch (_) {}
        }, 90);
      } catch (_) {}
    }, { capture: true, passive: true });
  } catch (_) {}
}

async function hlStart() {
  if (hlState.enabled) return;
  hlState.enabled = true;
  hlState.processed = new WeakSet(); // 重新开启时清空，允许对拆回的文本重新标记
  hlWireHover();
  await hlFetchVocab();
  if (!hlState.enabled) return; // 拉取期间被关掉
  hlScan();
  hlObserve();
}

function hlStop() {
  hlState.enabled = false;
  hlUnobserve(); // 先断 observer 再拆 mark，避免拆除动作又触发一轮补标
  hlRemoveMarks();
  try {
    if (hlState.cssRanges) hlState.cssRanges.clear();
    if (hlState.cssHighlightObj) { try { hlState.cssHighlightObj.clear(); } catch (_) {} hlState.cssHighlightObj = null; }
    const cssObj = hlCssObj();
    if (cssObj && cssObj.highlights) cssObj.highlights.delete('rv-hl');
  } catch (_) {}
  hlState.rx = null;
  hlState.words = [];
  hlState.wordSet = new Set();
  hlState.baseWords = [];
  hlState.meanings = new Map(); // 1.8 同步清空释义映射（重开时 hlFetchVocab 会重建）
  hlState.wordMeta = new Map();
  hlState.baseOf = new Map();
  hlState.pageCheckedOk = false;
  if (S.hlTip) S.hlTip.classList.remove('rv-show');
}

// 设置开关同步（SETTINGS_UPDATED → 按最新值开/关）
function hlSync() {
  try {
    if (siteBlocked()) return;
    if (settings.pageHighlight) {
      if (!hlState.enabled) hlStart().catch(function () {});
    } else if (hlState.enabled) {
      hlStop();
    }
  } catch (_) {}
}

// 1.7 生词本变化全量重同步（storage.onChanged 防抖 2s 后调用）：
// 删除词 → 除标（hlRemoveMarksExcept）；新增词 → 逐个单词补标（hlMarkWordIn，绕过
// processed 才能覆盖已扫过的文本）。newWords 缺省/非数组时回退 GET_VOCAB 拉一次。
// 双重标记防护：本页收藏时 saveCurrent 已补标并把词写进 hlState.words，这里 diff
// （prevSet）会跳过它；mark 内部文本又被 HL_SKIP_SEL 挡住——两条防线互为备份
async function hlResync(newWords) {
  try {
    if (!hlState.enabled) return;
    const prev = hlState.words || [];
    let ok = false;
    if (Array.isArray(newWords)) {
      hlApplyWords(newWords);
      await hlExpandInflections();
      ok = true;
    } else {
      ok = await hlFetchVocab();
    }
    if (!ok || !hlState.enabled) return; // 拉取失败：不动现有标记（防瞬时错误清光荧光）
    const now = hlState.words || [];
    const nowSet = new Set(now);
    const prevSet = new Set(prev);
    hlRemoveMarksExcept(nowSet); // 除标：已删除词
    let touched = 0;
    for (let i = 0; i < now.length && touched < HL_MAX_NODES; i++) {
      if (prevSet.has(now[i])) continue; // 未变化的词不动（含本页刚补过标的词）
      touched += hlMarkWordIn(document.body, now[i]); // 补标：新增词
    }
  } catch (_) {}
}

// 1.7 生词本实时同步：任何页面/侧栏增删生词都会广播 storage 变化（area=local、key=vocab），
// 防抖 2s 后全量重同步。荧光关着（hlState.enabled=false，含 SETTINGS_UPDATED 关闭路径）
// 时不做任何事——现有关荧光行为不回归。桩页（无 chrome.storage）静默跳过注册

S.hlState = hlState;

export function wireHighlighterStorageSync() {
  let hlResyncTimer = null;
  try {
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        try {
          if ((!area || area === 'local') && changes && DOCK_HIDDEN_KEY in changes) {
            S.dockHidden = !!(changes[DOCK_HIDDEN_KEY] && changes[DOCK_HIDDEN_KEY].newValue);
            syncDockVisibility();
          }
          if (area !== 'local' || !changes || !changes.vocab) return;
          if (!hlState.enabled) return;
          const nv = changes.vocab.newValue;
          if (hlResyncTimer) clearTimeout(hlResyncTimer);
          hlResyncTimer = setTimeout(function () {
            hlResyncTimer = null;
            hlResync(Array.isArray(nv) ? nv : undefined);
          }, 2000);
        } catch (_) {}
      });
    }
  } catch (_) {}
}

export {
  HL_ROOT_SEL,
  HL_SKIP_SEL,
  hlState,
  hlBuildRegexFromWords,
  hlApplyWords,
  hlScan,
  hlMarkWordIn,
  hlTipHideSoon,
  hlStart,
  hlStop,
  hlSync,
  hlResync,
};
