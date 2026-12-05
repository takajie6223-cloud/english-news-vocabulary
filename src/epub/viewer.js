// ePub 阅读器（1.5.0）：JSZip 解包 → 抽出 spine 各章正文渲染为普通 DOM。
// 不用 iframe（取词气泡无法进入 iframe），正文就是本页真实文本节点，
// 双击/划词/收藏/朗读由 ../content/content.js 直接接管，与新闻站同一套逻辑。
// 支持：EPUB3 nav 目录 / EPUB2 NCX 目录、章节图片（blob URL）、无 DRM epub。
// 1.6：字号记忆（localStorage）、行距 1.6、阅读进度（章节 x/y + 百分比）、
//      按书名记忆上次位置（重开自动恢复 + 状态条提示）、目录抽屉。
// R29：深色模式（跟随系统 + 手动切换，存 localStorage rv:epub:theme）——机制与
//      PDF 阅读器同口径：body.theme-dark/theme-light + CSS 变量深色套，取词气泡
//      深色经 matchMedia 桥接层（__rvViewerTheme）跟随阅读器手动主题。
// R37：目录抽屉键盘导航（抽屉可见时 ↑/↓/Home/End/Enter 移动键盘候选/跳章，与 PDF R30
//      全口径同构）：候选 .toc-kb 橙描边与当前章 .active 语义分立、aria listbox 双口径
//      （aria-selected=当前章 / aria-activedescendant=键盘候选）；目录解析对齐 PDF 的
//      disabled 防御降级（无 href / 解析不到 spine 的条目灰显不可点，键盘候选跨过）。

// —— R29：把取词气泡的深色跟随桥接到阅读器主题（共享 ../lib/viewer-common.js）——
import {
  initViewerTheme,
  initTocResizer,
  createTocController,
  createSearchController,
  installKeyboardRouter,
} from '../lib/viewer-common.js';
window.__rvViewerTheme = initViewerTheme();

const $ = (id) => document.getElementById(id);
const readerEl = $('reader');
const scrollEl = $('scroll');

const EPUB_BLOB_LRU_MAX = 40;
const blobLru = new Map(); // url -> { page, last }
const pathToBlobUrl = new Map(); // zipPath -> blobUrl
let blobTick = 0;

const state = {
  zip: null,
  sections: [], // { el, path, baseDir, loaded, promise }
  observer: null,
  pathToIndex: new Map(),
  blobUrls: [],
  bookKey: '', // 1.6：位置记忆键的种子（zip 内书名，取不到用文件名）
  currentSection: 0, // 1.6：视口中线所在章节下标
  tocEntries: [], // 1.6：目录抽屉条目 {label, secIdx, frag}
};
let epubBookGen = 0;
let pendingSecJump = null; // { secIdx, frag }

// —— 1.6：动态 HTML 一律先转义，防止书名/目录标签里的内容变成标签——
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function setLoadState(t) { $('load-state').textContent = t || ''; }
function setTitle(t) {
  $('doc-title').textContent = t || 'ePub 阅读器';
  // R66：同 PDF 侧——书名落 document.title，兜住无 dc:title 元数据的书（不注入 h1，content
  // 采集 title 依 document.title）；有书名时 h1.epub-book-title 优先，二者同值语义一致
  try { document.title = t || 'ePub 阅读器 · 新闻取词生词本'; } catch (_) {}
}

function hideWelcome() {
  $('drop-hint').hidden = true;
  $('err-card').hidden = true;
}

function showError(title, detail) {
  const card = $('err-card');
  card.innerHTML = '<h3></h3><div></div>';
  card.querySelector('h3').textContent = title;
  card.querySelector('div').textContent = detail;
  card.hidden = false;
  $('drop-hint').hidden = true;
}

function resetBook() {
  epubBookGen++;
  pendingSecJump = null;
  if (state.observer) {
    try { state.observer.disconnect(); } catch (_) {}
    state.observer = null;
  }
  state.sections = [];
  blobLru.forEach(function (_meta, u) { try { URL.revokeObjectURL(u); } catch (_) {} });
  blobLru.clear();
  pathToBlobUrl.clear();
  state.blobUrls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (_) {} });
  state.blobUrls = [];
  state.bookKey = ''; // 1.6
  state.currentSection = 0; // 1.6
  state.tocEntries = []; // 1.6
  tocKb = -1; // R37：换书清键盘候选（条目 DOM 随后整体重建，此处归位状态防残留）
  readerEl.innerHTML = '';
  $('toc-btn').hidden = true; // 1.6：换书先藏目录入口，解析出新目录再放行
  closeToc(true);
  resetSearchState(); // 1.7：换书清空搜索（输入框/结果抽屉/章节文本 LRU 缓存）
  const prog = $('progress-info');
  if (prog) prog.textContent = '';
  closeBubbleViaScroll(); // R9：换书关闭取词气泡（与网页端滚动关闭同链路）
}

// R9：阅读器的滚动发生在 #scroll 容器上，window 本身不滚——content.js 气泡（本页加载的
// ../content/content.js，与新闻站同一份）的「滚动隐藏/段译重扫」只听 window scroll。
// 把容器滚动转发一份，气泡行为与网页端一致：滚走/跳章/换书即关，不悬在原地。
function closeBubbleViaScroll() {
  try { window.dispatchEvent(new Event('scroll')); } catch (_) {}
}

// —— 1.6 位置/字号记忆（localStorage，失败静默降级为不记忆）——
const EPUB_POS_PREFIX = 'rv:epub:pos:';
const EPUB_FS_KEY = 'rv:epub:fs';

function hashSeed(s) {
  // djb2：书名/文件名压成短 key，避免 localStorage 键过长
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function posKey() { return EPUB_POS_PREFIX + hashSeed(state.bookKey); }

function loadSavedPos() {
  try {
    const raw = localStorage.getItem(posKey());
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    return { sec: Math.max(0, Number(v.sec) || 0), ratio: Math.min(1, Math.max(0, Number(v.ratio) || 0)) };
  } catch (_) {
    return null;
  }
}

let posTimer = null;
function scrollMax() { return Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight); }
function savePosNow() {
  if (!state.bookKey || !state.sections.length) return;
  try {
    localStorage.setItem(posKey(), JSON.stringify({
      sec: state.currentSection,
      ratio: Number((scrollEl.scrollTop / scrollMax()).toFixed(4)),
      at: Date.now(),
    }));
  } catch (_) {}
}
function scheduleSavePos() {
  clearTimeout(posTimer);
  posTimer = setTimeout(savePosNow, 400);
}

// —— 1.6 阅读进度：章节 x/y + 全书滚动百分比 ——
function updateProgress() {
  if (!state.sections.length) return;
  const mid = scrollEl.scrollTop + scrollEl.clientHeight / 2;
  let sec = 0;
  for (let i = 0; i < state.sections.length; i++) {
    if (mid >= state.sections[i].el.offsetTop) sec = i;
    else break;
  }
  // R37：章节变化才落 state 并同步目录高亮（.active/aria-selected 与当前章同源），
  // 与 PDF syncCurrentPage 换页即 updateTocHighlight 同口径；同章滚动不重复写。
  if (sec !== state.currentSection) {
    state.currentSection = sec;
    updateTocHighlight();
  }
  const pct = Math.min(100, Math.max(0, Math.round((scrollEl.scrollTop / scrollMax()) * 100)));
  const el = $('progress-info');
  if (el) el.textContent = '章节 ' + (sec + 1) + '/' + state.sections.length + ' · ' + pct + '%';
}

// zip 内路径解析：相对 OPF 目录，处理 ./ ../ 与 URL 编码
function resolvePath(baseDir, href) {
  let h = String(href || '').split('#')[0];
  try { h = decodeURIComponent(h); } catch (_) {}
  const parts = (baseDir + h).split('/');
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

async function zipText(path) {
  const f = state.zip.file(path);
  if (!f) throw new Error('缺少文件 ' + path);
  return f.async('string');
}

async function zipImageToBlobUrl(path, pageIdx) {
  const existing = pathToBlobUrl.get(path);
  if (existing && blobLru.has(existing)) {
    blobLru.set(existing, { page: pageIdx || 0, last: ++blobTick });
    return existing;
  }
  const f = state.zip.file(path);
  if (!f) return '';
  const blob = await f.async('blob');
  const url = URL.createObjectURL(blob);
  pathToBlobUrl.set(path, url);
  blobLru.set(url, { page: pageIdx || 0, last: ++blobTick });
  while (blobLru.size > EPUB_BLOB_LRU_MAX) {
    let oldestUrl = null;
    let oldestTick = Infinity;
    blobLru.forEach(function (meta, u) {
      if (meta.last < oldestTick) { oldestTick = meta.last; oldestUrl = u; }
    });
    if (!oldestUrl) break;
    blobLru.delete(oldestUrl);
    pathToBlobUrl.forEach(function (u, p) { if (u === oldestUrl) pathToBlobUrl.delete(p); });
    try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
  }
  return url;
}

const DROP_TAGS = 'script,style,link,iframe,object,embed,video,audio,form,base,meta';

function sanitizeDoc(doc) {
  doc.querySelectorAll(DROP_TAGS).forEach(function (n) { n.remove(); });
  doc.querySelectorAll('*').forEach(function (el) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = String(attr.value || '').trim();
      if (name.indexOf('on') === 0 || /^javascript:/i.test(val)) el.removeAttribute(attr.name);
    }
  });
}

async function rewriteAssets(doc, baseDir, secIdx) {
  // 图片：img[src] 与 svg image[href|xlink:href] → zip 内文件 blob URL
  const imgs = doc.querySelectorAll('img');
  for (const img of imgs) {
    const src = img.getAttribute('src');
    if (!src || /^data:/i.test(src)) continue;
    if (/^https?:/i.test(src)) { img.removeAttribute('src'); continue; } // 外链图直接丢弃，防止混合加载
    try {
      const url = await zipImageToBlobUrl(resolvePath(baseDir, src), secIdx);
      if (url) img.setAttribute('src', url);
      else img.remove();
    } catch (_) { img.remove(); }
  }
  doc.querySelectorAll('image').forEach(function (im) {
    const href = im.getAttribute('href') || im.getAttribute('xlink:href') || '';
    if (!href || /^data:/i.test(href)) return;
    im.remove(); // svg 内嵌图简化处理
  });
  // 内部章节链接 → 页内锚点；外部链接新窗口
  doc.querySelectorAll('a[href]').forEach(function (a) {
    const href = a.getAttribute('href') || '';
    if (/^https?:/i.test(href)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      return;
    }
    const target = resolvePath(baseDir, href);
    const frag = String(href).split('#')[1] || '';
    const idx = state.pathToIndex.get(target);
    if (idx != null) {
      a.setAttribute('href', frag ? '#epub-ch-' + idx + '::*' + frag : '#epub-ch-' + idx);
      a.dataset.frag = frag;
    } else {
      a.removeAttribute('href');
    }
  });
}

// —— 1.6：章节跳转（目录抽屉与书内锚点共用，懒加载对齐）——
async function jumpToSection(secIdx, frag) {
  const sec = state.sections[secIdx];
  if (!sec || !sec.el) return;
  pendingSecJump = { secIdx: secIdx, frag: frag || '' };
  closeBubbleViaScroll();
  sec.el.scrollIntoView({ behavior: 'auto', block: 'start' });
  await loadChapter(secIdx);
  if (pendingSecJump && pendingSecJump.secIdx === secIdx) {
    let target = sec.el;
    if (pendingSecJump.frag) {
      try {
        const inner = sec.el.querySelector('[id="' + CSS.escape(pendingSecJump.frag) + '"]');
        if (inner) target = inner;
      } catch (_) {}
    }
    pendingSecJump = null;
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    updateProgress();
  }
}

// —— 目录抽屉（1.6：替代 1.5 的下拉框；解析不出目录时入口保持隐藏）——
let tocKb = -1; // R37：键盘候选下标（-1=无候选；候选条目挂 .toc-kb 类，见「R37」注释块）
function openToc() {
  if (!state.tocEntries.length) return;
  $('toc-drawer').hidden = false;
  $('toc-backdrop').hidden = false;
  requestAnimationFrame(function () { $('toc-drawer').classList.add('open'); });
  updateTocHighlight(); // R37：开抽屉即对准当前章（.active/aria-selected 同源刷新）
  initTocKb(); // R37：开抽屉即初始化键盘候选（当前章条目优先，否则首个可跳条目）
}
function closeToc(instant) {
  const d = $('toc-drawer');
  if (d.hidden && instant) return;
  clearTocKb(); // R37：关抽屉即清键盘候选（重开时由 initTocKb 重新按当前章落位，DOM 不残留旧候选）
  d.classList.remove('open');
  $('toc-backdrop').hidden = true;
  if (instant) { d.hidden = true; return; }
  setTimeout(function () { if (!d.classList.contains('open')) d.hidden = true; }, 200);
}
function renderTocList() {
  const list = $('toc-list');
  // R37：列表重建即清键盘候选与 aria-activedescendant（换书/重渲染不残留旧候选指针）
  tocKb = -1;
  list.removeAttribute('aria-activedescendant');
  // 条目文案来自书籍内文，innerHTML 前必须 escapeHtml（title 悬停全文与按钮文案同源）；
  // idx 是数字，可安全拼接。
  // R37 aria：条目 role=option + 稳定 id（toc-item-i，aria-activedescendant 指向用）；
  // aria-selected 初值 false，由 updateTocHighlight 与当前章同源维护（当前章=选中项）；
  // disabled（无 href/解析不到 spine）条目灰显不可点，对齐 PDF 大纲条目防御式降级。
  list.innerHTML = state.tocEntries.map(function (en, i) {
    return '<button id="toc-item-' + i + '" role="option" aria-selected="false" class="toc-item' + (en.disabled ? ' disabled' : '') + '" data-idx="' + i + '" data-key="' + i + '" type="button" title="' + escapeHtml(en.label) + '">' + escapeHtml(en.label.slice(0, 80)) + '</button>';
  }).join('');
  updateTocHighlight(); // R37：aria-selected/.active 与当前章同源刷新
}
$('toc-btn').addEventListener('click', openToc);
$('toc-close').addEventListener('click', function () { closeToc(); });
$('toc-backdrop').addEventListener('click', function () { closeToc(); });
createTocController({
  tocEl: $('toc-list'),
  getEntries: function () {
    return Array.from($('toc-list').querySelectorAll('.toc-item:not(.disabled)'));
  },
  getCurrentKey: function () {
    const i = state.tocEntries.findIndex(function (en) { return !en.disabled && en.secIdx === state.currentSection; });
    return i >= 0 ? String(i) : null;
  },
  onActivate: function (key) {
    activateTocEntry(Number(key));
  },
});

installKeyboardRouter({
  isTocFocused: function () {
    const d = $('toc-drawer');
    return !!(d && !d.hidden);
  },
  onTocKey: function (e) {
    if (e.key === 'Escape') {
      closeToc();
      e.preventDefault();
      return true;
    }
    if (handleTocKeys(e)) {
      e.preventDefault();
      return true;
    }
    return false;
  },
  onSearchShortcut: function () {
    const inp = $('search-input');
    if (!inp) return;
    inp.focus();
    try { inp.select(); } catch (_) {}
  },
  onPageKey: function (e) {
    if (e.key === 'Escape') {
      if (!$('search-drawer').hidden) { closeSearchDrawer(); e.preventDefault(); return true; }
      return false;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key === 'ArrowLeft') {
      if (state.sections.length && state.currentSection > 0) {
        jumpToSection(state.currentSection - 1);
        e.preventDefault();
      }
      return true;
    }
    if (e.key === 'ArrowRight') {
      if (state.sections.length && state.currentSection + 1 < state.sections.length) {
        jumpToSection(state.currentSection + 1);
        e.preventDefault();
      }
      return true;
    }
    if (e.key === 't' || e.key === 'T') {
      if ($('toc-drawer').hidden) openToc();
      else closeToc();
      e.preventDefault();
      return true;
    }
    return false;
  },
});

// ========================= R37：目录抽屉键盘导航（对齐 PDF R30） =========================
// 作用域：仅目录抽屉可见时（主 keydown 前置分支调用，见该处注释）。键位：
//   ↑/↓ 移动键盘候选（跨过 disabled 灰显条目、到边界循环）、Home/End 跳首/末个可跳条目、
//   Enter 沿点击同链路跳章+关抽屉。设计要点：
// • 候选与「当前章」语义分立：候选挂新类 .toc-kb（品牌橙描边）；当前章走 .active（R37 新增
//   的当前章高亮，由 updateProgress 的既有章节追踪驱动，aria-selected 与之同源）不挪用；
//   aria 上候选走 #toc-list 的 aria-activedescendant、当前章走条目 aria-selected（listbox
//   惯例：activedescendant=键盘焦点位，selected=已选项——目录的「已选」即正在阅读的章节）。
//   两者可落在同一条目（当前章条目也是候选），但表达互不混用；与 PDF R30 结构完全同构。
// • ↑/↓ 只在可跳条目间移动（tocJumpables 清单天然滤掉 disabled）；边界选循环而非停住：
//   listbox 惯例 + 条目数不多时「末条 ↓ 回首条」比撞墙停住更好用（同 PDF R30 的选择依据）。
// • 开抽屉即初始化候选：当前章条目（.active/aria-selected 首个，与 updateTocHighlight
//   同源）优先——ePub 无页码概念，当前章判定用既有进度数据 state.currentSection（1.6
//   阅读进度链路维护）；无当前章对应条目时退首个可跳条目；全 disabled 则不设候选。
//   候选变化 scrollIntoView({block:'nearest'}) 最小滚动保证可见。
// • 抽屉关闭时 handleTocKeys 直接返回 false、五键此前无绑定 → 零行为；输入框聚焦时主监听
//   顶部守卫先放行 → 不劫持输入。既有键位（t/T/Esc 等）全部原链路零回归。

function tocJumpables() {
  // 可跳条目下标清单（disabled 条目不在其中——候选永不落在灰显条目上）
  const out = [];
  for (let i = 0; i < state.tocEntries.length; i++) {
    const en = state.tocEntries[i];
    if (en && !en.disabled && en.secIdx >= 0) out.push(i);
  }
  return out;
}

function clearTocKb() {
  // 清候选：摘 .toc-kb 类 + 摘 aria-activedescendant + 状态归位（幂等，可重复调用）
  tocKb = -1;
  const list = $('toc-list');
  const cur = list.querySelector('.toc-item.toc-kb');
  if (cur) cur.classList.remove('toc-kb');
  if (list.hasAttribute('aria-activedescendant')) list.removeAttribute('aria-activedescendant');
}

function tocSetKb(idx) {
  // 设置候选到第 idx 条；不可跳条目（disabled/越界）一律拒绝。
  // scrollIntoView({block:'nearest'})：候选不在可视区时最小滚动进可视区，已在则不动。
  const list = $('toc-list');
  const en = state.tocEntries[idx];
  const btn = list.children[idx];
  if (!en || !btn || en.disabled || en.secIdx < 0) return;
  const prev = list.querySelector('.toc-item.toc-kb');
  if (prev && prev !== btn) prev.classList.remove('toc-kb');
  btn.classList.add('toc-kb');
  tocKb = idx;
  list.setAttribute('aria-activedescendant', btn.id || ('toc-item-' + idx));
  try { btn.scrollIntoView({ block: 'nearest' }); } catch (_) {}
}

function initTocKb() {
  // 开抽屉初始化候选：当前章条目（.active/aria-selected 首个）优先，否则首个可跳条目
  // （全 disabled 不设候选）。当前章判定与 updateTocHighlight 同源。
  const list = $('toc-list');
  if (!state.tocEntries.length || !list.children.length) return;
  for (let i = 0; i < state.tocEntries.length; i++) {
    if (list.children[i].classList.contains('active')) { tocSetKb(i); return; }
  }
  const js = tocJumpables();
  if (js.length) tocSetKb(js[0]);
}

function tocKbMove(dir) {
  // ↑/↓ 移动候选（dir=1 下一可跳 / -1 上一可跳）：清单里没有 disabled，天然跨过；
  // 边界循环（末条 ↓ 回首条、首条 ↑ 到末条）。无可跳条目时不动。
  const js = tocJumpables();
  if (!js.length) return false;
  let pos = js.indexOf(tocKb);
  if (pos < 0) pos = dir > 0 ? -1 : 0; // 无候选：↓ 从首个开始、↑ 从末个开始（循环语义）
  pos = (pos + dir + js.length) % js.length;
  tocSetKb(js[pos]);
  return true;
}

function tocKbEdge(toEnd) {
  // Home/End：首/末个「可跳」条目（不是 DOM 第 0/最后一条——灰显条目不可落候选）
  const js = tocJumpables();
  if (!js.length) return false;
  tocSetKb(toEnd ? js[js.length - 1] : js[0]);
  return true;
}

// 条目激活（跳章 + 关抽屉）：目录点击（1.6 原链路）与键盘 Enter（R37）共用同一函数，
// 灰显条目直接忽略并返回 false（点击路径保持 1.6 语义：不跳转、不关抽屉）。
function activateTocEntry(idx) {
  const en = state.tocEntries[idx];
  if (!en || en.disabled || en.secIdx < 0) return false;
  closeToc(); // 跳章即关抽屉（与点击链路一致）
  jumpToSection(en.secIdx, en.frag);
  return true;
}

// 抽屉可见时的键位分派（主 keydown 前置分支调用；返回 true=已消费该键）。
// 只认 ↑/↓/Home/End/Enter 五键：t/T/Esc 等既有键全部直落原链路。
function handleTocKeys(e) {
  if ($('toc-drawer').hidden) return false; // 抽屉关着：零参与（二次守卫，防他处误调）
  switch (e.key) {
    case 'ArrowDown': return tocKbMove(1);
    case 'ArrowUp': return tocKbMove(-1);
    case 'Home': return tocKbEdge(false);
    case 'End': return tocKbEdge(true);
    case 'Enter': return activateTocEntry(tocKb); // 无候选（-1）时安全返回 false
    default: return false;
  }
}

// 当前章条目加 .active（多处指向同一章时全部点亮）+ aria-selected 同源同步。挂点：
//   renderTocList（列表重建）/ openToc（开抽屉对准）/ updateProgress（章节切换，R37 起
//   章节变化才调用）。当前章判定用既有进度数据 state.currentSection。
function updateTocHighlight() {
  const list = $('toc-list');
  if (!state.tocEntries.length || !list.children.length) return;
  for (let i = 0; i < state.tocEntries.length; i++) {
    const btn = list.children[i];
    if (!btn) break;
    const en = state.tocEntries[i];
    const on = !!en && !en.disabled && en.secIdx === state.currentSection;
    btn.classList.toggle('active', on);
    // R37：aria-selected 与 .active 同源——当前章条目即 listbox 语义上的「已选项」；
    // 键盘候选用列表容器的 aria-activedescendant 单独表达，两组语义分立、互不混用。
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}
// ========================= R37 结束 =========================

// —— R21：抽屉宽度拖拽记忆（Agent K/P 未尽事项补全，与 PDF 阅读器同口径）——
// 抽屉右缘 .toc-resizer 6px 把手：pointerdown+pointermove 实时调宽（min 180px、
// max 视口 50%），pointerup 落盘 localStorage rv:epub:tocw（全局像素，不按书分），
// 重开恢复。全链路只用 pointer 事件不碰 keydown（t 开合等快捷键零影响）。
// 把手 pointerdown 必须 stopPropagation + preventDefault：本页加载了 content.js，
// 拦掉 pointer 兼容手势链路，防止拖拽把手误触取词/气泡；拖拽中 body.toc-resizing
// 置 user-select:none，扫过目录条目/章节文本也不会划选出词。
const TOC_WIDTH_KEY = 'rv:epub:tocw'; // 宽度记忆键（全局像素值）
const TOC_W_MIN = 180;               // 最窄 180px
const TOC_W_MAX_RATIO = 0.5;         // 最宽不超过视口 50%（窗口过窄时仍保底 min）

initTocResizer({
  resizerEl: $('toc-resizer'),
  drawerEl: $('toc-drawer'),
  storageKey: TOC_WIDTH_KEY,
  minW: TOC_W_MIN,
  maxW: Math.max(TOC_W_MIN, Math.floor(window.innerWidth * TOC_W_MAX_RATIO)),
});

// —— 目录解析：EPUB3 nav / EPUB2 NCX → 抽屉条目 ——
function buildToc(opf, manifest, baseDir) {
  const entries = [];
  // EPUB3：manifest 中 properties 含 nav 的 XHTML
  const navItem = Object.values(manifest).find(function (it) {
    return (it.props || '').split(/\s+/).indexOf('nav') >= 0;
  });
  // EPUB2：NCX
  const ncxItem = Object.values(manifest).find(function (it) {
    return it.type === 'application/x-dtbncx+xml';
  }) || (opf.querySelector('spine') && manifest[opf.querySelector('spine').getAttribute('toc')]);

  return (async function () {
    try {
      if (navItem) {
        const navPath = resolvePath(baseDir, navItem.href);
        const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/') + 1) : '';
        const html = await zipText(navPath);
        const doc = new DOMParser().parseFromString(html, 'text/html');
        // R37：nav 内 a 一律收编——无 href 的分组标题/占位条目也保留（EPUB3 nav 常见形态），
        // 与解析不到 spine 的条目一样走 disabled 灰显（对齐 PDF 大纲 disabled 防御式降级），
        // 键盘候选导航与点击都跳过它们。
        doc.querySelectorAll('a').forEach(function (a) {
          const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
          const href = a.getAttribute('href') || '';
          if (!label) return;
          entries.push({ label: label, path: href ? resolvePath(navDir, href) : '', frag: String(href).split('#')[1] || '' });
        });
      } else if (ncxItem) {
        const ncxPath = resolvePath(baseDir, ncxItem.href);
        const xml = await zipText(ncxPath);
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        doc.querySelectorAll('navPoint').forEach(function (np) {
          const labelEl = np.querySelector('text');
          const contentEl = np.querySelector('content');
          const label = labelEl ? labelEl.textContent || '' : '';
          const src = contentEl ? contentEl.getAttribute('src') || '' : '';
          if (!label.trim()) return; // R37：无 src 的 navPoint 保留为灰显条目（同 nav 无 href 口径）
          entries.push({ label: label.replace(/\s+/g, ' ').trim(), path: src ? resolvePath(baseDir, src) : '', frag: String(src).split('#')[1] || '' });
        });
      }
    } catch (_) {}
    if (!entries.length) return; // 1.6：解析不出目录，入口保持隐藏
    const seen = new Set();
    entries.forEach(function (en) {
      // R37：解析不到 spine（或无 href/src）的条目保留为灰显不可点（disabled，secIdx=-1，
      // 对齐 PDF 大纲 disabled 防御式降级）；可跳条目维持 1.6 的 idx+frag 去重口径，
      // 灰显条目不去重（各自独立可见）。
      const idx = en.path ? state.pathToIndex.get(en.path) : null;
      if (idx == null) {
        state.tocEntries.push({ label: en.label, secIdx: -1, frag: '', disabled: true });
        return;
      }
      const dedup = idx + '#' + en.frag;
      if (seen.has(dedup)) return;
      seen.add(dedup);
      state.tocEntries.push({ label: en.label, secIdx: idx, frag: en.frag, disabled: false });
    });
    if (!state.tocEntries.length) return;
    renderTocList();
    $('toc-btn').hidden = false;
  })();
}

async function loadChapter(i) {
  const gen = epubBookGen;
  const secObj = state.sections[i];
  if (!secObj || secObj.loaded) return secObj;
  if (secObj.promise) return secObj.promise;

  secObj.promise = (async function () {
    try {
      let html = '';
      try { html = await zipText(secObj.path); } catch (_) { return secObj; }
      if (gen !== epubBookGen) return secObj;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      sanitizeDoc(doc);
      await rewriteAssets(doc, secObj.baseDir, i);
      if (gen !== epubBookGen) return secObj;
      const sec = secObj.el;
      sec.innerHTML = doc.body ? doc.body.innerHTML : '';
      sec.classList.remove('epub-ch-placeholder');
      sec.addEventListener('click', function (e) {
        const a = e.target.closest && e.target.closest('a[data-frag]');
        if (!a) return;
        e.preventDefault();
        const frag = a.dataset.frag || '';
        const m = (a.getAttribute('href') || '').match(/^#epub-ch-(\d+)/);
        const targetIdx = m ? Number(m[1]) : i;
        jumpToSection(targetIdx, frag);
      });
      secObj.loaded = true;
      if (pendingSecJump && pendingSecJump.secIdx === i) {
        let target = sec;
        if (pendingSecJump.frag) {
          try {
            const inner = sec.querySelector('[id="' + CSS.escape(pendingSecJump.frag) + '"]');
            if (inner) target = inner;
          } catch (_) {}
        }
        pendingSecJump = null;
        try { target.scrollIntoView({ behavior: 'auto', block: 'start' }); } catch (_) {}
      }
    } catch (_) {
    } finally {
      secObj.promise = null;
    }
    return secObj;
  })();

  return secObj.promise;
}

function buildPlaceholders(chapterPaths) {
  for (let i = 0; i < chapterPaths.length; i++) {
    const p = chapterPaths[i];
    const baseDir = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
    const sec = document.createElement('section');
    sec.className = 'epub-ch epub-ch-placeholder';
    sec.id = 'epub-ch-' + i;
    sec.setAttribute('data-sec', String(i));
    readerEl.appendChild(sec);
    state.sections.push({ el: sec, path: p, baseDir: baseDir, loaded: false, promise: null });
  }
  if (typeof IntersectionObserver !== 'undefined') {
    state.observer = new IntersectionObserver(function (entries) {
      for (let i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        const idx = Number(entries[i].target.getAttribute('data-sec'));
        if (isFinite(idx)) loadChapter(idx).catch(function () {});
      }
    }, { root: scrollEl, rootMargin: '800px 0px' });
    state.sections.forEach(function (s) { state.observer.observe(s.el); });
  }
}

async function openEpubBuffer(buf, displayName, bookKeySeed) {
  resetBook();
  const gen = epubBookGen;
  hideWelcome();
  setLoadState('解析中…');
  try {
    const JSZipCtor = window.JSZip;
    if (!JSZipCtor) throw new Error('JSZip 未加载');
    state.zip = await JSZipCtor.loadAsync(buf);
    if (gen !== epubBookGen) return;

    const containerXml = await zipText('META-INF/container.xml');
    if (gen !== epubBookGen) return;
    const container = new DOMParser().parseFromString(containerXml, 'application/xml');
    const rootfile = container.querySelector('rootfile');
    const opfPathRaw = rootfile ? rootfile.getAttribute('full-path') || '' : '';
    if (!opfPathRaw) throw new Error('container.xml 缺少 rootfile（不是标准 epub？）');
    const opfPath = resolvePath('', opfPathRaw);
    const opfXml = await zipText(opfPath);
    if (gen !== epubBookGen) return;
    const opf = new DOMParser().parseFromString(opfXml, 'application/xml');
    const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

    // manifest
    const manifest = {};
    opf.querySelectorAll('manifest > item').forEach(function (it) {
      const id = it.getAttribute('id');
      if (!id) return;
      manifest[id] = {
        href: it.getAttribute('href') || '',
        type: it.getAttribute('media-type') || '',
        props: it.getAttribute('properties') || '',
      };
    });
    // spine 顺序
    const spineRefs = Array.from(opf.querySelectorAll('spine > itemref')).map(function (r) {
      return r.getAttribute('idref');
    });

    const fallbackName = String(displayName || 'ePub').replace(/\.epub$/i, '');
    const title = opf.getElementsByTagName('dc:title')[0] || opf.querySelector('title');
    const author = opf.getElementsByTagName('dc:creator')[0] || opf.querySelector('creator');
    const bookTitle = (title && title.textContent || fallbackName).trim();
    setTitle(bookTitle);
    // 1.6：记忆键用 zip 内书名（取不到回退文件名/URL），同一本书换文件名也能续上
    state.bookKey = bookTitle || String(bookKeySeed || displayName || '');

    if (title || author) {
      const t = document.createElement('h1');
      t.className = 'epub-book-title';
      t.textContent = bookTitle;
      readerEl.appendChild(t);
      if (author && author.textContent) {
        const a = document.createElement('p');
        a.className = 'epub-book-author';
        a.textContent = author.textContent.trim();
        readerEl.appendChild(a);
      }
    }

    state.pathToIndex = new Map();
    const chapterPaths = [];
    for (const idref of spineRefs) {
      const item = manifest[idref];
      if (!item || !/xhtml|html/i.test(item.type)) continue;
      const path = resolvePath(baseDir, item.href);
      if (state.pathToIndex.has(path)) continue;
      state.pathToIndex.set(path, chapterPaths.length);
      chapterPaths.push(path);
    }
    if (!chapterPaths.length) throw new Error('没有可显示的章节（epub 内容缺失？）');

    buildPlaceholders(chapterPaths);
    buildToc(opf, manifest, baseDir);

    const saved = loadSavedPos();
    const initialSec = saved ? Math.min(state.sections.length - 1, saved.sec) : 0;
    await loadChapter(initialSec);
    if (gen !== epubBookGen) return;
    setLoadState('');

    if (saved) {
      requestAnimationFrame(function () {
        scrollEl.scrollTop = Math.min(scrollMax(), Math.max(0, saved.ratio * scrollMax()));
        updateProgress();
        setLoadState('已回到上次位置');
        setTimeout(function () {
          if ($('load-state').textContent === '已回到上次位置') setLoadState('');
        }, 2600);
      });
    } else {
      updateProgress();
    }
  } catch (e) {
    setLoadState('');
    showError('无法打开这本 ePub', String((e && e.message) || e) + '。注意：带版权加密（DRM）的书无法解析，请使用无 DRM 的 epub 文件。');
  }
}

async function openEpub(file) {
  const buf = await file.arrayBuffer();
  return openEpubBuffer(buf, file.name, file.name);
}

async function loadFromUrl(url) {
  try {
    setLoadState('下载中…');
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    let name = '';
    try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch (_) {}
    await openEpubBuffer(buf, name || url, url);
  } catch (e) {
    setLoadState('');
    showError('无法读取该 ePub', String((e && e.message) || e) + '。可能未授权访问该网站，或该文件需要登录。');
  }
}

// —— 字号（1.6：A-/A+ 档位记忆到 localStorage，重开保持）——
let epubFs = 17;
try {
  const savedFs = parseInt(localStorage.getItem(EPUB_FS_KEY), 10);
  if (savedFs >= 13 && savedFs <= 26) epubFs = savedFs;
} catch (_) {}
function applyFs() { readerEl.style.setProperty('--epub-fs', epubFs + 'px'); }
function changeFs(d) {
  epubFs = Math.min(26, Math.max(13, epubFs + d));
  applyFs();
  try { localStorage.setItem(EPUB_FS_KEY, String(epubFs)); } catch (_) {}
}
$('font-plus').addEventListener('click', function () { changeFs(1); });
$('font-minus').addEventListener('click', function () { changeFs(-1); });
applyFs();

// —— R29 深色模式（与 PDF 阅读器 1.6 同口径）：默认跟随系统，工具栏 🌙/☀️ 手动切换。
//      手动选择存 localStorage rv:epub:theme（'dark'/'light'）；空 = 未手动选择，跟随
//      prefers-color-scheme（CSS 变量深色套由 viewer.css 的 body.theme-dark 作用域与
//      @media 覆盖承担），系统主题变化实时跟随（仅未手动选择时）。——
const THEME_KEY = 'rv:epub:theme';
function systemDark() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function isDarkNow() {
  const b = document.body.classList;
  return b.contains('theme-dark') || (!b.contains('theme-light') && systemDark());
}
function applyTheme(pref) {
  // pref：'dark' | 'light' | ''（空 = 跟随系统）
  document.body.classList.toggle('theme-dark', pref === 'dark');
  document.body.classList.toggle('theme-light', pref === 'light');
  const dark = isDarkNow();
  $('btn-theme').textContent = dark ? '☀️' : '🌙';
  $('btn-theme').title = dark ? '切回浅色' : '切到深色';
  // R29：主题落定后广播给桥接层 → content.js 气泡 .rv-dark 实时跟随阅读器开关（对齐 PDF）
  if (window.__rvViewerTheme) window.__rvViewerTheme.refresh();
}
function getThemePref() {
  try { return localStorage.getItem(THEME_KEY) || ''; } catch (_) { return ''; }
}
function toggleTheme() {
  const next = isDarkNow() ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
  applyTheme(next);
}
$('btn-theme').addEventListener('click', toggleTheme);
applyTheme(getThemePref());
try {
  // 手动没选过颜色时，跟随系统深浅实时变化
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = function () { if (!getThemePref()) applyTheme(''); };
  if (mq.addEventListener) mq.addEventListener('change', onChange);
  else if (mq.addListener) mq.addListener(onChange);
} catch (_) {}

// —— 1.7 全文搜索：逐章取 zip 内 xhtml 文本（DOMParser 取 textContent，LRU 缓存 20 章），
//      命中列进右侧抽屉（章节名 + 前后 30 字符片段，渲染前逐段 escapeHtml、命中词 <mark>）；
//      点击结果跳章并尽量滚到命中词（找不到词只跳章）；章节搜索上限 200 章。——
const EPUB_SEARCH_CH_LIMIT = 200; // 章节搜索上限（超出的章不搜，状态条提示）
const EPUB_SEARCH_TEXT_LRU = 20; // 章节文本 LRU 缓存条数
const EPUB_SEARCH_PER_CH = 30; // 单章最多列出的命中数（防御式上限）
const EPUB_SEARCH_MAX_TOTAL = 300; // 结果总数上限

const epubSearch = {
  query: '',
  results: [], // {secIdx, label, before, hit, after} 原文片段，渲染时统一转义
  seq: 0, // 代币：新搜索/清空/换书后，仍在路上的旧搜索作废
  chCapped: false, // 章节数超 200 上限
  hitCapped: false, // 命中数超总量上限
};
const searchTextLru = new Map(); // path → 归一化正文（LRU：命中即提队尾，超容量删队头）

function lruGet(key) {
  if (!searchTextLru.has(key)) return null;
  const v = searchTextLru.get(key);
  searchTextLru.delete(key);
  searchTextLru.set(key, v);
  return v;
}
function lruSet(key, val) {
  if (searchTextLru.has(key)) searchTextLru.delete(key);
  searchTextLru.set(key, val);
  while (searchTextLru.size > EPUB_SEARCH_TEXT_LRU) {
    searchTextLru.delete(searchTextLru.keys().next().value);
  }
}

function resetSearchState() {
  epubSearch.seq++;
  epubSearch.query = '';
  epubSearch.results = [];
  epubSearch.chCapped = false;
  epubSearch.hitCapped = false;
  searchTextLru.clear();
  try { $('search-input').value = ''; } catch (_) {}
  closeSearchDrawer(true);
  updateSearchMeta();
}

// 章节搜索文本：zip 内原始 xhtml → DOMParser → 去 script/style → 块级元素间补空格 → 压空白
async function chapterSearchText(i) {
  const sec = state.sections[i];
  if (!sec) return '';
  const cached = lruGet(sec.path);
  if (cached != null) return cached;
  let html = '';
  try { html = await zipText(sec.path); } catch (_) { return ''; }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style').forEach(function (n) { n.remove(); }); // 免得脚本正文混进索引
  // 块级元素后补一个空格：否则相邻块 textContent 直接连成一个词（「TwoThe」）
  doc.querySelectorAll('p,div,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,tr,section,article').forEach(function (el) {
    try { el.after(' '); } catch (_) {}
  });
  const text = ((doc.body && doc.body.textContent) || '').replace(/\s+/g, ' ');
  lruSet(sec.path, text);
  return text;
}

function chapterLabel(i) {
  // 章节名优先用目录里的标题（tocEntries 已按 secIdx 对上），没有目录就报序号
  for (const en of state.tocEntries) {
    if (en.secIdx === i) return en.label;
  }
  return '第 ' + (i + 1) + ' 章';
}

async function runEpubSearch() {
  const q = epubSearch.query.trim().toLowerCase(); // 大小写不敏感
  epubSearch.seq++;
  const seq = epubSearch.seq;
  epubSearch.results = [];
  epubSearch.chCapped = false;
  epubSearch.hitCapped = false;
  updateSearchMeta();
  if (!q || q.length < 2 || !state.sections.length) {
    closeSearchDrawer();
    return;
  }
  openSearchDrawer();
  const total = state.sections.length;
  const limit = Math.min(total, EPUB_SEARCH_CH_LIMIT);
  epubSearch.chCapped = total > EPUB_SEARCH_CH_LIMIT;
  let hitStop = false;
  for (let i = 0; i < limit; i++) {
    let text = '';
    try { text = await chapterSearchText(i); } catch (_) {} // 单章失败不拖垮全书
    if (seq !== epubSearch.seq) return; // 期间有新搜索/清空/换书，本次作废
    if (!text) continue;
    const lower = text.toLowerCase();
    let idx = lower.indexOf(q);
    let perCh = 0;
    while (idx >= 0) {
      perCh++;
      epubSearch.results.push({
        secIdx: i,
        occurrence: perCh, // R66：本章第几次命中——点击跳转定位到第 N 次出现（此前恒滚首现）
        label: chapterLabel(i),
        before: text.slice(Math.max(0, idx - 30), idx), // 命中词前后各 30 字符
        hit: text.slice(idx, idx + q.length),
        after: text.slice(idx + q.length, idx + q.length + 30),
      });
      if (perCh >= EPUB_SEARCH_PER_CH || epubSearch.results.length >= EPUB_SEARCH_MAX_TOTAL) {
        hitStop = true;
        break;
      }
      idx = lower.indexOf(q, idx + q.length);
    }
    if (hitStop) break;
  }
  if (seq !== epubSearch.seq) return;
  epubSearch.hitCapped = hitStop;
  epubSearch.current = 0;
  if (typeof epubSearchCtrl !== 'undefined' && epubSearchCtrl) {
    epubSearchCtrl.setState({ total: epubSearch.results.length, current: 0 });
  }
  renderSearchResults();
  updateSearchMeta();
}

function renderSearchResults() {
  // 片段全部来自书内文本，innerHTML 前逐段 escapeHtml；命中词转义后再包 <mark>
  const list = $('search-list');
  if (!list) return;
  try {
    list.innerHTML = epubSearch.results.map(function (r, i) {
      return '<button class="search-item" data-i="' + i + '" type="button">' +
        '<span class="search-sec">' + escapeHtml(r.label) + '</span>' +
        '<span class="search-ctx">' + escapeHtml(r.before) + '<mark>' + escapeHtml(r.hit) + '</mark>' + escapeHtml(r.after) + '</span>' +
        '</button>';
    }).join('');
  } catch (_) {
    list.innerHTML = '';
  }
}

function updateSearchMeta() {
  const count = $('search-count');
  const hint = $('search-hint');
  if (count) {
    count.textContent = epubSearch.query && epubSearch.query.trim().length >= 2
      ? epubSearch.results.length + ' 处'
      : '';
  }
  if (hint) {
    hint.textContent = epubSearch.chCapped
      ? '章节过多，仅搜索前 ' + EPUB_SEARCH_CH_LIMIT + ' 章'
      : (epubSearch.hitCapped ? '命中过多，仅显示前 ' + EPUB_SEARCH_MAX_TOTAL + ' 处' : '');
  }
}

function openSearchDrawer() {
  $('search-drawer').hidden = false;
  $('search-backdrop').hidden = false;
  requestAnimationFrame(function () { $('search-drawer').classList.add('open'); });
}
function closeSearchDrawer(instant) {
  const d = $('search-drawer');
  if (!d || (d.hidden && instant)) return;
  d.classList.remove('open');
  $('search-backdrop').hidden = true;
  if (instant) { d.hidden = true; return; }
  setTimeout(function () { if (!d.classList.contains('open')) d.hidden = true; }, 200);
}

// 1.7：在已渲染的章节 DOM 里跨行内文本节点拼接检索目标词/短语，用 Range 取坐标直接落位
function scrollToWord(secIdx, word, occ) {
  try {
    const sec = state.sections[secIdx] && state.sections[secIdx].el;
    const w = String(word || '').trim();
    const want = Math.max(1, Number(occ) || 1); // R66：第 N 次出现（缺省 1=首现，旧口径）
    if (!sec || w.length < 2) return false;
    const wl = w.toLowerCase();
    const walker = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT, null);
    let full = '';
    const segs = [];
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent || '';
      if (!t) continue;
      segs.push({ node: node, start: full.length, end: full.length + t.length });
      full += t;
    }
    if (!full) return false;
    const lower = full.toLowerCase();
    let seen = 0;
    let idx = lower.indexOf(wl);
    while (idx >= 0) {
      seen++;
      if (seen === want) {
        const endPos = Math.min(full.length, idx + wl.length);
        let lo = 0;
        let hi = segs.length - 1;
        let si = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (segs[mid].end <= idx) lo = mid + 1;
          else if (segs[mid].start > idx) hi = mid - 1;
          else { si = mid; break; }
        }
        let ei = si;
        while (ei < segs.length - 1 && segs[ei].end < endPos) ei++;
        const sSeg = segs[si];
        const eSeg = segs[ei];
        if (!sSeg || !eSeg) return false;
        const r = document.createRange();
        r.setStart(sSeg.node, Math.max(0, idx - sSeg.start));
        r.setEnd(eSeg.node, Math.min((eSeg.node.textContent || '').length, Math.max(0, endPos - eSeg.start)));
        const rect = r.getBoundingClientRect();
        const sc = scrollEl.getBoundingClientRect();
        // 内容坐标 =（词相对容器可视顶的偏移）+ 当前滚动量，与计算时刻的滚动位置无关
        const absTop = (rect.top - sc.top) + scrollEl.scrollTop;
        scrollEl.scrollTop = Math.max(0, absTop - 80);
        return true;
      }
      idx = lower.indexOf(wl, idx + wl.length);
    }
  } catch (_) {}
  return false;
}

// 1.7：搜索框与 prev/next 交互（via createSearchController）
async function goToEpubResult(idx) {
  const n = epubSearch.results.length;
  if (!n) return;
  const targetIdx = ((idx % n) + n) % n;
  const r = epubSearch.results[targetIdx];
  if (!r) return;
  epubSearch.current = targetIdx;
  if (typeof epubSearchCtrl !== 'undefined' && epubSearchCtrl) {
    epubSearchCtrl.setState({ total: n, current: targetIdx });
  }
  updateSearchMeta();
  await loadChapter(r.secIdx);
  if (!scrollToWord(r.secIdx, epubSearch.query.trim(), r.occurrence)) jumpToSection(r.secIdx);
}

const epubSearchCtrl = createSearchController({
  inputEl: $('search-input'),
  prevEl: $('search-prev'),
  nextEl: $('search-next'),
  delay: 400,
  onSearch: function (q) {
    epubSearch.query = q;
    if (q.trim().length < 2) {
      epubSearch.seq++;
      epubSearch.results = [];
      epubSearch.current = 0;
      epubSearch.chCapped = false;
      epubSearch.hitCapped = false;
      renderSearchResults();
      updateSearchMeta();
      closeSearchDrawer();
      return { total: 0, current: 0 };
    }
    runEpubSearch().catch(function () {});
  },
  onJump: function (idx) {
    goToEpubResult(idx).catch(function () {});
  },
});

$('search-close').addEventListener('click', function () {
  epubSearchCtrl.clear();
});
$('search-backdrop').addEventListener('click', function () { closeSearchDrawer(); });
$('search-list').addEventListener('click', function (e) {
  const b = e.target.closest && e.target.closest('.search-item');
  if (!b) return;
  const idx = Number(b.dataset.i);
  const r = epubSearch.results[idx];
  if (!r) return;
  closeSearchDrawer();
  goToEpubResult(idx).catch(function () {});
});

// —— 打开入口 ——
$('btn-open').addEventListener('click', function () { $('file-input').click(); });
$('file-input').addEventListener('change', function () {
  const f = this.files && this.files[0];
  if (f) openEpub(f);
  this.value = '';
});

let dragDepth = 0;
document.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragleave', function () { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
document.addEventListener('dragover', function (e) { e.preventDefault(); });
document.addEventListener('drop', function (e) {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) openEpub(f);
});

// —— 1.6：滚动即更新进度并记忆位置；离开页面前兜底落盘 ——
scrollEl.addEventListener('scroll', function () {
  if (!state.sections.length) return;
  updateProgress();
  scheduleSavePos();
}, { passive: true });
// R9：容器滚动 → window scroll 转发（取词气泡滚动隐藏/段译重扫与网页端同链路）
scrollEl.addEventListener('scroll', closeBubbleViaScroll, { passive: true });
window.addEventListener('pagehide', function () { clearTimeout(posTimer); savePosNow(); });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'hidden') { clearTimeout(posTimer); savePosNow(); }
});

// —— 1.6 自动化测试钩子：verify-viewers.mjs 用；只暴露状态快照与受控动作 ——
window.__evTest = {
  state: function () {
    return {
      sections: state.sections.length,
      sec: state.currentSection,
      fs: epubFs,
      toc: state.tocEntries.length,
      tocBtnHidden: $('toc-btn').hidden,
      progress: ($('progress-info') || {}).textContent || '',
      loadState: $('load-state').textContent,
      bookKey: state.bookKey,
      scrollTop: scrollEl.scrollTop,
      scrollMax: scrollMax(),
    };
  },
  jumpToSection,
  changeFs,
  tocState: function () { // R37：目录抽屉 + 键盘候选快照（纯数据，可 JSON 序列化带回断言）
    const list = $('toc-list');
    const items = [];
    for (let i = 0; i < state.tocEntries.length; i++) {
      const btn = list.children[i];
      items.push({
        label: state.tocEntries[i].label,
        secIdx: state.tocEntries[i].secIdx,
        disabled: !!state.tocEntries[i].disabled,
        kb: !!(btn && btn.classList.contains('toc-kb')), // R37：键盘候选类（与 active 分立）
        active: !!(btn && btn.classList.contains('active')), // R37：当前章类
        ariaSelected: btn ? btn.getAttribute('aria-selected') : '', // R37：当前章 aria 语义
      });
    }
    return {
      count: state.tocEntries.length,
      domCount: list.children.length,
      btnHidden: $('toc-btn').hidden,
      drawerHidden: $('toc-drawer').hidden,
      drawerOpen: $('toc-drawer').classList.contains('open'),
      kb: tocKb, // R37：键盘候选下标（-1=无）
      kbId: list.getAttribute('aria-activedescendant') || '', // R37：候选 aria 指针
      curSec: state.currentSection,
      items: items,
    };
  },
  searchState: function () { // 1.7：搜索快照（纯数据，可 JSON 序列化带回断言）
    return {
      query: epubSearch.query,
      total: epubSearch.results.length,
      drawerHidden: $('search-drawer').hidden,
      count: ($('search-count') || {}).textContent || '',
      hint: ($('search-hint') || {}).textContent || '',
    };
  },
  loadedChapters: function () { return state.sections.filter(function (s) { return s.loaded; }).length; },
  blobCacheSize: function () { return blobLru.size; },
  loadChapter,
  loadFromUrl,
  scrollToWord, // 1.7：受控定位（词找不到返回 false）
};

(function boot() {
  const q = new URLSearchParams(location.search);
  const url = q.get('url');
  if (url && /^https?:\/\//i.test(url)) {
    loadFromUrl(url);
  }
})();
