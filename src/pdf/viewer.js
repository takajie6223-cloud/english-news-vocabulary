// PDF 阅读器（1.5.0）：PDF.js 渲染 + 懒加载可见页 + 文本层复用取词气泡
// 取词/收藏/朗读由 ../content/content.js 负责，这里只管把 PDF 画出来。
// 1.6：键盘翻页/缩放、按 URL 记忆阅读位置（localStorage）、适应宽度切换、
//      页码输入跳页、深色模式（跟随系统 + 手动切换）。
// R12：大 PDF 渲染内存与流畅度治理——已渲染页 canvas 按 LRU 上限卸载（默认 8 页，
//      远页释放位图、当前视口页/搜索命中页受保护）+ 渲染队列串行（视口页优先、
//      快速滚动滚出预取区的页跳过不渲染），详见中部「R12」注释块与 __pvTest.cacheInfo。
// R13：renderPage 代际令牌——resetDocument（换书）与 rebuildAll（缩放重建）都会清空
//      rendering/rendered 集合并 wipe 占位 DOM，而在途渲染的完成回调若不校验代次，
//      会把旧代次的页写进新代次的 rendered（新书画页假已渲染 → 空白页）、与新一代次
//      同页双渲染互踩 DOM。现在 renderPage 入口捕获 docGen，每个 await 边界后校验，
//      代次不符即整体作废；换书/重建同时统一 cancel 在途 PDF.js 渲染任务。
// R18：大纲目录面板——loadDocument 成功后 doc.getOutline() 取大纲树，有大纲才出现
//      工具栏「☰ 目录」入口；点开左侧滑入抽屉（对齐 ePub 目录抽屉交互），条目 dest
//      解析成页码后 jumpToPage 跳转（走 R12 渲染队列与 1.6 pendingJump 校正原链路），
//      开合状态存 localStorage（rv:pdf:toc），当前页对应条目高亮。见「R18」注释块。
import * as pdfjsLib from './vendor/pdf.min.mjs';
import {
  initViewerTheme,
  initTocResizer,
  createTocController,
  createSearchController,
  installKeyboardRouter,
} from '../lib/viewer-common.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('src/pdf/vendor/pdf.worker.min.mjs');

// —— R9：把取词气泡的深色跟随桥接到阅读器主题（共享 ../lib/viewer-common.js）——
window.__rvViewerTheme = initViewerTheme();

const $ = (id) => document.getElementById(id);
const pagesEl = $('pages');
const scrollEl = $('scroll');

// R12：渲染缓存与渲染队列参数
const RENDER_CACHE_MAX = 8; // 已渲染页 canvas 常驻上限（超出按 LRU+距离卸载，见 evictFarPages）
const PREFETCH_MARGIN = 700; // 预取区上下边距（px），与懒渲染观察器的 rootMargin 保持一致

const state = {
  doc: null,
  zoom: 1,
  fitWidth: true, // 1.6：适应宽度（默认开）；关闭后 zoom 为相对页面原始尺寸的绝对缩放
  pageEls: [],
  rendered: new Set(),
  rendering: new Set(),
  renderOrder: [], // R12：已渲染页的 LRU 顺序（旧→新），同距淘汰时最旧先走
  renderCount: 0, // R12：累计完成渲染次数（测试观察跳过/串行行为用）
  renderByPage: new Map(), // R13：本代次每页成功渲染次数（竞态断言用：同页应恰好 1 次）
  observer: null,
  currentPage: 0,
  name: '',
  sourceId: '', // 1.6：位置记忆键的种子（远程 URL 或 本地文件名+大小）
  firstBaseWidth: 0, // 1.6：第 1 页原始宽度，用于从适宽模式换算出当前实际缩放
};
let pendingJump = 0; // 1.6：待校正的跳页目标（占位高度不准，渲染出真实尺寸后再对一次）

// —— R13：renderPage 代际令牌 ——
// resetDocument（换书）与 rebuildAll（缩放重建）各自 docGen++；renderPage 入口捕获
// 本次渲染所属代次，之后每个 await 边界（getPage/render/getTextContent/textLayer）
// 后校验：代次不符即 return——不碰 DOM、不写 rendered/renderOrder/renderViewports/
// renderCount、不动 pendingJump/syncCurrentPage/evictFarPages，落账全部作废。
let docGen = 0;
// 在途 PDF.js 渲染任务：换书/重建时统一 cancel（省掉旧代次白画的位图渲染）。
// cancel 会让 task.promise reject → renderPage 的 catch 吞掉 → 代次校验兜底。
const activeRenderTasks = new Set();
function cancelActiveRenders() {
  activeRenderTasks.forEach(function (t) { try { t.cancel(); } catch (_) {} });
  activeRenderTasks.clear();
}
// R13 测试闸门：verify-r13-pdf.mjs 在 await 边界暂停渲染，确定性地构造「渲染中途
// 换书/缩放重建」竞态窗口。生产环境恒为 undefined，零开销。
async function renderGate(phase, pageNum) {
  const g = typeof window.__pvRenderGate === 'function' ? window.__pvRenderGate : null;
  if (g) await g(phase, pageNum);
}

// R41：文本层选区保真——textLayer.render() 完成后立刻做两件事（只动本代次已落账前的
// layer DOM，作废路径在上方 gen 校验就 return 了，零浪费）：
// ① 摘掉 PDF.js 在每个行 span 后插入的 <br>。br 是 textLayer 里唯一的 in-flow 盒
//    （行 span 全部 position:absolute 出流），会成排堆在层左上角形成幽灵行盒；拖选
//    终点只要落在行尾最后一个字形之外（划整句拖到行尾几乎必然）或行与行的空隙里，
//    Blink 的落点解析在该 y 上找不到任何 span 盒，就把选区终点吸到 br 行盒上——
//    实测（test/verify-r41-pdf.mjs）终点直接跳到视口外最后一行末尾（多选数行），
//    或整段拖选被清空。摘掉后落点吸附回最近的 span 文本，跨行拖选终点可靠。
// ② 给每个行 span 的末尾文本节点补一个空格。没有 br 之后，跨行 Selection.toString()
//    会把相邻两行文字直接粘连（"said that" + "inflation" → "said thatinflation"，
//    Range 序列化不在元素边界补分隔符），exactSelection（\s+→' '）无从复原词界；
//    尾空格把词间分隔补回，划词划句拿到的都是正确文本。注意必须改「span 自身的末尾
//    文本节点」而不是另插一个空白文本节点：content.js sentenceTextAround 的
//    TreeWalker 对 nodeValue.trim() 为空的节点直接 FILTER_REJECT，独立空白节点会被
//    跳过、拼句照样粘连——并进原文本节点才能同时喂饱 Selection 序列化与拼句。
//    空格在 transparent 文本层不可见、不产生新行盒（仍在 span 绝对定位盒内），
//    搜索高亮层用 item.transform 独立定位，不受影响。
function sanitizeTextLayer(layer) {
  try {
    for (let i = layer.children.length - 1; i >= 0; i--) {
      const el = layer.children[i];
      if (el.tagName === 'BR') { el.remove(); continue; }
      if (el.tagName !== 'SPAN') continue;
      let lastText = null;
      for (const n of el.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) lastText = n;
      }
      if (lastText) lastText.nodeValue += ' ';
      else el.appendChild(document.createTextNode(' '));
    }
  } catch (_) { /* 文本层保真失败不影响渲染本身 */ }
}

/** Persistent per-page paragraph store (survives LRU unloadPage eviction) */
const paraStore = new Map(); // pageNum -> { paras: string[], itemRanges: Array<{ lines: Array<{ x0, y0, x1, y1, h }> }>, trans: Map<number, string> }
let paraDrawerOpen = false;
let paraHoverPage = 0;

function clearPdfHoverHighlight(pageNum) {
  try {
    if (pageNum) {
      const h = state.pageEls[pageNum - 1];
      const hl = h && h.querySelector('.rv-pdf-hover-layer');
      if (hl) hl.remove();
      return;
    }
    document.querySelectorAll('.pdf-page .rv-pdf-hover-layer').forEach(function (el) { el.remove(); });
  } catch (_) {}
}

function paintPdfHoverHighlight(pageNum, paraIdx) {
  clearPdfHoverHighlight();
  paraHoverPage = pageNum;
  const entry = paraStore.get(pageNum);
  const holder = state.pageEls[pageNum - 1];
  const vp = renderViewports.get(pageNum);
  if (!entry || !holder || !vp) return;
  const rangeInfo = entry.itemRanges[paraIdx];
  if (!rangeInfo || !rangeInfo.lines || !rangeInfo.lines.length) return;

  const holderRect = holder.getBoundingClientRect();
  const spans = Array.from(holder.querySelectorAll('.textLayer > span'));
  const rects = [];

  for (let i = 0; i < rangeInfo.lines.length; i++) {
    const ln = rangeInfo.lines[i];
    const vRect = vp.convertToViewportRectangle([
      ln.x0, ln.y0 - ln.h * 0.25, ln.x1, ln.y0 + ln.h * 0.95,
    ]);
    const vx0 = Math.min(vRect[0], vRect[2]);
    const vy0 = Math.min(vRect[1], vRect[3]);
    const vx1 = Math.max(vRect[0], vRect[2]);
    const vy1 = Math.max(vRect[1], vRect[3]);

    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;

    if (spans.length && holderRect.width > 0) {
      for (let s = 0; s < spans.length; s++) {
        const sp = spans[s];
        if (!sp.textContent || !sp.textContent.trim()) continue;
        const sr = sp.getBoundingClientRect();
        if (sr.width <= 0 || sr.height <= 0) continue;
        const sl = sr.left - holderRect.left;
        const st = sr.top - holderRect.top;
        const srR = sl + sr.width;
        const sb = st + sr.height;
        const cx = (sl + srR) / 2;
        const cy = (st + sb) / 2;
        if (cx >= vx0 - 6 && cx <= vx1 + 6 && cy >= vy0 - 4 && cy <= vy1 + 4) {
          if (sl < minL) minL = sl;
          if (st < minT) minT = st;
          if (srR > maxR) maxR = srR;
          if (sb > maxB) maxB = sb;
        }
      }
    }

    if (isFinite(minL) && maxR > minL && maxB > minT) {
      rects.push({ left: minL, top: minT, width: maxR - minL, height: maxB - minT });
    } else if (vx1 > vx0 && vy1 > vy0) {
      rects.push({ left: vx0, top: vy0, width: vx1 - vx0, height: vy1 - vy0 });
    }
  }

  if (!rects.length) return;
  const layer = document.createElement('div');
  layer.className = 'rv-pdf-hover-layer';
  for (let i = 0; i < rects.length; i++) {
    const d = document.createElement('div');
    d.className = 'rv-pdf-hover-rect';
    d.style.left = Math.round(rects[i].left) + 'px';
    d.style.top = Math.round(rects[i].top) + 'px';
    d.style.width = Math.max(2, Math.round(rects[i].width)) + 'px';
    d.style.height = Math.max(4, Math.round(rects[i].height)) + 'px';
    layer.appendChild(d);
  }
  holder.appendChild(layer);
}

/** Group PDF textContent items by line y-gap & indentation into logical paragraphs + coordinate ranges */
function extractPdfParagraphData(textContent) {
  try {
    const items = (textContent && Array.isArray(textContent.items)) ? textContent.items : [];
    if (!items.length) return { paras: [], itemRanges: [] };
    const tokens = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.str) continue;
      const str = String(it.str).replace(/\s+/g, ' ');
      if (!str.trim()) continue;
      const tr = it.transform || [1, 0, 0, 1, 0, 0];
      const h = Math.hypot(tr[2] || 0, tr[3] || 0) || Number(it.height) || 11;
      tokens.push({
        str: str,
        x: Number(tr[4]) || 0,
        y: Number(tr[5]) || 0,
        w: Number(it.width) || 0,
        h: Math.max(6, Math.min(48, h)),
        hasEOL: !!it.hasEOL,
      });
    }
    if (!tokens.length) return { paras: [], itemRanges: [] };
    tokens.sort(function (a, b) {
      if (Math.abs(a.y - b.y) > Math.min(a.h, b.h) * 0.45) return b.y - a.y;
      return a.x - b.x;
    });
    const lines = [];
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      const prev = lines.length ? lines[lines.length - 1] : null;
      if (prev && Math.abs(tk.y - prev.y) <= Math.max(prev.h, tk.h) * 0.48) {
        const gap = tk.x - prev.right;
        const needSpace = gap > prev.h * 0.16 && !/\s$/.test(prev.text) && !/^\s/.test(tk.str);
        prev.text += (needSpace ? ' ' : '') + tk.str;
        prev.right = Math.max(prev.right, tk.x + tk.w);
        prev.h = Math.max(prev.h, tk.h);
      } else {
        lines.push({
          x: tk.x,
          y: tk.y,
          right: tk.x + tk.w,
          h: tk.h,
          text: tk.str.trimStart(),
        });
      }
    }
    const paras = [];
    const itemRanges = [];
    let buf = '';
    let curLines = [];
    let prevLine = null;
    const baseLeft = lines.reduce(function (m, l) { return Math.min(m, l.x); }, Infinity);
    const maxRight = lines.reduce(function (m, l) { return Math.max(m, l.right); }, 0);
    const colWidth = Math.max(120, maxRight - (isFinite(baseLeft) ? baseLeft : 0));
    const flush = function () {
      const clean = buf.replace(/\s+/g, ' ').trim();
      if (clean.length >= 25) {
        paras.push(clean);
        itemRanges.push({ lines: curLines.slice() });
      }
      buf = '';
      curLines = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const lText = ln.text.trim();
      if (!lText) continue;
      if (prevLine) {
        const dy = prevLine.y - ln.y;
        const lineH = Math.max(prevLine.h, ln.h);
        const bigGap = dy > lineH * 1.45 || dy < -lineH * 2;
        const indented = (ln.x - baseLeft) > lineH * 1.1 && /[.!?]["')\]]?$/.test(prevLine.text.trim());
        const shortEnd = /[.!?]["')\]]?$/.test(prevLine.text.trim()) &&
          (prevLine.right - prevLine.x) < colWidth * 0.72 && dy > lineH * 0.85;
        if (bigGap || indented || shortEnd) flush();
      }
      if (!buf) {
        buf = lText;
      } else if (/-\s*$/.test(buf) && /^[a-z]/.test(lText)) {
        buf = buf.replace(/-\s*$/, '') + lText;
      } else {
        buf += ' ' + lText;
      }
      curLines.push({ x0: ln.x, y0: ln.y, x1: ln.right, y1: ln.y, h: ln.h });
      prevLine = ln;
    }
    flush();
    return { paras: paras, itemRanges: itemRanges };
  } catch (_) {
    return { paras: [], itemRanges: [] };
  }
}

function groupPdfParagraphs(textContent) {
  return extractPdfParagraphData(textContent).paras;
}

function renderParaPageBox(pageNum, entry) {
  const drawerBody = $('para-drawer-body');
  if (!drawerBody || !entry || !entry.paras.length) return;
  const old = drawerBody.querySelector('.rv-pdf-paras[data-pdf-page="' + pageNum + '"]');
  if (old) old.remove();

  const box = document.createElement('div');
  box.className = 'rv-pdf-paras';
  box.setAttribute('data-pdf-page', String(pageNum));
  const hdr = document.createElement('div');
  hdr.className = 'rv-pdf-paras-hd';
  hdr.textContent = '第 ' + pageNum + ' 页 · 段落对照（' + entry.paras.length + ' 段）';
  box.appendChild(hdr);
  for (let i = 0; i < entry.paras.length; i++) {
    const p = document.createElement('p');
    p.className = 'rv-pdf-para';
    p.setAttribute('data-pdf-page', String(pageNum));
    p.setAttribute('data-para-idx', String(i));
    p.textContent = entry.paras[i];
    box.appendChild(p);
    const savedZh = entry.trans && entry.trans.get(i);
    if (savedZh) {
      const zhDiv = document.createElement('div');
      zhDiv.className = 'rv-para-zh' + (isDarkNow() ? ' rv-dark' : '');
      zhDiv.setAttribute('data-rv-para-zh', '1');
      zhDiv.textContent = savedZh;
      p.insertAdjacentElement('afterend', zhDiv);
    }
  }
  const existing = Array.from(drawerBody.querySelectorAll('.rv-pdf-paras'));
  const beforeEl = existing.find(function (el) { return Number(el.getAttribute('data-pdf-page')) > pageNum; });
  if (beforeEl) drawerBody.insertBefore(box, beforeEl);
  else drawerBody.appendChild(box);
}

function setParaDrawerOpen(open) {
  paraDrawerOpen = !!open;
  const drawer = $('para-drawer');
  const btn = $('btn-bilingual');
  if (drawer) {
    drawer.hidden = !paraDrawerOpen;
    drawer.classList.toggle('open', paraDrawerOpen);
  }
  if (btn) btn.classList.toggle('active', paraDrawerOpen);
  document.body.classList.toggle('para-drawer-open', paraDrawerOpen);
  if (paraDrawerOpen) {
    const activeBox = $('para-drawer-body')?.querySelector('.rv-pdf-paras[data-pdf-page="' + state.currentPage + '"]');
    if (activeBox) {
      try { activeBox.scrollIntoView({ block: 'start' }); } catch (_) {}
    }
    try { window.dispatchEvent(new CustomEvent('rv-pdf-paras-mounted')); } catch (_) {}
  } else {
    clearPdfHoverHighlight();
  }
}

(function wireParaDrawerEvents() {
  const btn = $('btn-bilingual');
  const closeBtn = $('para-drawer-close');
  const body = $('para-drawer-body');
  if (btn) btn.addEventListener('click', function () { setParaDrawerOpen(!paraDrawerOpen); });
  if (closeBtn) closeBtn.addEventListener('click', function () { setParaDrawerOpen(false); });
  if (body) {
    body.addEventListener('mouseover', function (e) {
      const pEl = e.target && e.target.closest ? e.target.closest('.rv-pdf-para') : null;
      if (!pEl) return;
      const pNum = Number(pEl.getAttribute('data-pdf-page'));
      const pIdx = Number(pEl.getAttribute('data-para-idx'));
      if (!pNum || !isFinite(pIdx)) return;
      body.querySelectorAll('.rv-pdf-para.rv-pdf-para-active').forEach(function (n) {
        if (n !== pEl) n.classList.remove('rv-pdf-para-active');
      });
      pEl.classList.add('rv-pdf-para-active');
      paintPdfHoverHighlight(pNum, pIdx);
    });
    body.addEventListener('mouseout', function (e) {
      const pEl = e.target && e.target.closest ? e.target.closest('.rv-pdf-para') : null;
      if (!pEl) return;
      if (e.relatedTarget && pEl.contains(e.relatedTarget)) return;
      pEl.classList.remove('rv-pdf-para-active');
      clearPdfHoverHighlight();
    });
    body.addEventListener('click', function (e) {
      const pEl = e.target && e.target.closest ? e.target.closest('.rv-pdf-para') : null;
      if (!pEl) return;
      const pNum = Number(pEl.getAttribute('data-pdf-page'));
      if (pNum && pNum !== state.currentPage) jumpToPage(pNum);
    });
    try {
      const mo = new MutationObserver(function () {
        const paras = body.querySelectorAll('.rv-pdf-para');
        for (let i = 0; i < paras.length; i++) {
          const pEl = paras[i];
          const next = pEl.nextElementSibling;
          if (!next || !next.classList.contains('rv-para-zh')) continue;
          const txt = (next.textContent || '').trim();
          if (!txt || /^翻译/.test(txt)) continue;
          const pNum = Number(pEl.getAttribute('data-pdf-page'));
          const pIdx = Number(pEl.getAttribute('data-para-idx'));
          const entry = paraStore.get(pNum);
          if (entry && entry.trans) entry.trans.set(pIdx, txt);
        }
      });
      mo.observe(body, { childList: true, subtree: true, characterData: true });
    } catch (_) {}
  }
  try {
    const bodyClassMo = new MutationObserver(function () {
      if (document.body.classList.contains('rv-para-active') && paraStore.size && !paraDrawerOpen) {
        setParaDrawerOpen(true);
      }
    });
    bodyClassMo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  } catch (_) {}
})();

function mountPdfParagraphs(holder, pageNum, textContent) {
  try {
    const parsed = extractPdfParagraphData(textContent);
    if (!parsed.paras.length || !holder || !holder.parentNode) return;
    const prev = paraStore.get(pageNum);
    const trans = (prev && prev.trans instanceof Map) ? prev.trans : new Map();
    const entry = {
      paras: parsed.paras,
      itemRanges: parsed.itemRanges,
      trans: trans,
    };
    paraStore.set(pageNum, entry);
    renderParaPageBox(pageNum, entry);
    const btn = $('btn-bilingual');
    if (btn) btn.hidden = false;
    try { window.dispatchEvent(new CustomEvent('rv-pdf-paras-mounted')); } catch (_) {}
  } catch (_) {}
}

function resetDocument() {
  docGen++; // R13：换书即换代，旧文档所有在途渲染作废
  cancelActiveRenders(); // R13：统一取消在途渲染任务（位图不再白画）
  if (state.observer) { state.observer.disconnect(); state.observer = null; }
  state.doc = null;
  state.pageEls = [];
  state.rendered.clear();
  state.rendering.clear();
  renderQueue.clear(); // R12：旧文档的待渲染队列作废
  state.renderOrder.length = 0; // R12：LRU 顺序表随文档清空
  state.renderByPage.clear(); // R13：每页渲染计数随代次清零
  state.currentPage = 0;
  state.firstBaseWidth = 0; // 1.6
  pendingJump = 0; // 1.6
  resetSearchForNewDoc(); // 1.7：换书清空搜索状态/页文本缓存/高亮层
  resetTocForNewDoc(); // R18：换书清空旧书大纲/抽屉/条目（只动目录自身 DOM 与状态，不碰渲染代次）
  paraStore.clear();
  clearPdfHoverHighlight();
  const drawerBody = $('para-drawer-body');
  if (drawerBody) drawerBody.innerHTML = '';
  const biBtn = $('btn-bilingual');
  if (biBtn) biBtn.hidden = true;
  setParaDrawerOpen(false);
  pagesEl.innerHTML = '';
  closeBubbleViaScroll(); // R9：换书关闭取词气泡（与网页端滚动关闭同链路）
}

// R9：阅读器的滚动发生在 #scroll 容器上，window 本身不滚——content.js 气泡的
// 「滚动隐藏/段译重扫」只听 window scroll（网页端正文随 window 滚），把容器滚动
// 转发一份，气泡行为与网页端一致（滚走即关，而不是悬在原地）。
function closeBubbleViaScroll() {
  try { window.dispatchEvent(new Event('scroll')); } catch (_) {}
}

function setLoadState(t) { $('load-state').textContent = t || ''; }
function setPageInfo() {
  // 1.6：页码输入框 + 总页数（替代旧「n / m 页」文本；输入框聚焦时不覆盖用户输入）
  const totalEl = $('page-total');
  const inp = $('page-input');
  if (!state.doc) { if (totalEl) totalEl.textContent = ''; return; }
  if (totalEl) totalEl.textContent = '/ ' + state.doc.numPages + ' 页';
  if (inp && document.activeElement !== inp) inp.value = String(state.currentPage || '');
}
function setZoomLabel() { $('zoom-val').textContent = zoomLabel(); }
function setTitle(t) {
  $('doc-title').textContent = t || 'PDF 阅读器';
  // R66：书名同步落 document.title——content 取词收藏的 title=(首个 h1 || document.title)，
  // PDF 页无 h1 且此前从不写 document.title，收藏词条 title 恒落静态页名，生词本无法按书溯源
  try { document.title = t || 'PDF 阅读器 · 新闻取词生词本'; } catch (_) {}
}

function hideWelcome() {
  $('drop-hint').hidden = true;
  $('err-card').hidden = true;
}

function showError(title, detail, retryUrl) {
  const card = $('err-card');
  card.innerHTML = '';
  const h = document.createElement('h3');
  h.textContent = title;
  const p = document.createElement('div');
  p.textContent = detail;
  card.appendChild(h);
  card.appendChild(p);
  if (retryUrl) {
    const b = document.createElement('button');
    b.className = 'tbtn';
    b.textContent = '授权访问该网站并重试';
    b.addEventListener('click', async () => {
      try {
        const origin = new URL(retryUrl).origin;
        const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
        if (granted) loadFromUrl(retryUrl);
        else p.textContent = '未授权，无法读取该网站的 PDF。';
      } catch (e) {
        p.textContent = '授权失败：' + e.message;
      }
    });
    card.appendChild(b);
  }
  card.hidden = false;
  $('drop-hint').hidden = true;
}

// —— 1.6 位置记忆（localStorage，按来源哈希分键；读写失败静默降级为不记忆）——
const POS_PREFIX = 'rv:pdf:pos:';
const THEME_KEY = 'rv:pdf:theme';

function hashSeed(s) {
  // djb2：把来源标识（URL / 文件名+大小）压成短 key，避免 localStorage 键里塞完整地址
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function posKey() { return POS_PREFIX + hashSeed(state.sourceId); }

function loadPos() {
  try {
    const raw = localStorage.getItem(posKey());
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    return {
      page: Math.max(1, Number(v.page) || 1),
      zoom: Math.min(3, Math.max(0.5, Number(v.zoom) || 1)),
      fitWidth: v.fitWidth !== false,
    };
  } catch (_) {
    return null;
  }
}

let saveTimer = null;
function savePosNow() {
  if (!state.doc || !state.sourceId) return;
  try {
    localStorage.setItem(posKey(), JSON.stringify({
      page: state.currentPage || 1,
      zoom: state.zoom,
      fitWidth: !!state.fitWidth,
    }));
  } catch (_) {}
}
function savePos() {
  if (!state.doc || !state.sourceId) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(savePosNow, 300);
}

// —— 1.6 页码 / 缩放 / 适宽 ——
function clampPage(n) {
  const max = state.doc ? state.doc.numPages : 1;
  return Math.min(max, Math.max(1, Math.round(Number(n) || 1)));
}

function zoomLabel() { return state.fitWidth ? '适宽' : Math.round(state.zoom * 100) + '%'; }

function currentBaseScale() {
  // 当前有效缩放：适宽 = 容器宽 / 第 1 页原始宽；手动 = zoom 本身
  if (state.fitWidth) {
    const bw = state.firstBaseWidth || 612; // A4 竖版宽度兜底
    return (scrollEl.clientWidth - 48) / bw;
  }
  return state.zoom;
}

function applyZoomView() {
  setZoomLabel();
  rebuildAll();
  savePos();
}

function setZoom(z, fit) {
  state.zoom = Math.min(3, Math.max(0.5, Number(z) || 1));
  state.fitWidth = fit !== false;
  $('btn-fit').classList.toggle('on', !!state.fitWidth); // 1.6：适宽按钮高亮当前态
  applyZoomView();
}

function zoomStep(dir) {
  // 1.6：+/- 以当前实际缩放为基准加减 15%，同时退出适宽模式
  const cur = state.fitWidth ? currentBaseScale() : state.zoom;
  setZoom(cur + dir * 0.15, false);
}

function toggleFitWidth() {
  // 1.6：w 键 / 适宽按钮 —— 适宽与手动缩放来回切
  setZoom(state.zoom, !state.fitWidth);
}

function jumpToPage(n) {
  if (!state.doc) return 0;
  const p = clampPage(n);
  const el = state.pageEls[p - 1];
  if (!el) return 0;
  state.currentPage = p;
  setPageInfo();
  updateTocHighlight(); // R18：跳页即同步目录高亮（jumpToPage 已把 currentPage 改到位，滚动事件的 syncCurrentPage 检测不到变化）
  // 已渲染的页 holder 已是真实高度，直接滚即可；未渲染的先粗定位，
  // 渲染出真实尺寸后由 renderPage 尾部校正一次（pendingJump）
  pendingJump = state.rendered.has(p) ? 0 : p;
  scrollEl.scrollTop = Math.max(0, el.offsetTop - 12);
  // R12：跳页目标走渲染队列（先定位再入队，泵的预取区判断才以新位置为准；
  // 泵按「离锚点最近优先」调度，跳转目标距离 0 必然最先渲染）
  enqueueRender(p);
  closeBubbleViaScroll(); // R9：翻页/跳页即关取词气泡（原页未动时 scrollTop 不变、无 scroll 事件，手动补发）
  savePos();
  return p;
}

async function loadDocument(source, name, sourceId) {
  resetDocument();
  hideWelcome();
  setTitle(name || 'PDF 阅读器');
  setLoadState('加载中…');
  state.sourceId = sourceId || ''; // 1.6：先定记忆键，加载成功后恢复位置
  try {
    const task = pdfjsLib.getDocument({
      ...source,
      isEvalSupported: false, // 扩展页 CSP 禁 eval，提前关掉免告警
    });
    task.onProgress = function (p) {
      if (p && p.total && p.loaded < p.total) {
        setLoadState(`下载中 ${Math.round((p.loaded / p.total) * 100)}%`);
      }
    };
    const doc = await task.promise;
    state.doc = doc;
    setLoadState('');
    buildPlaceholders();
    wireObserver();
    loadToc(); // R18：异步读大纲（getOutline），有大纲才出现目录入口；不阻塞正文渲染与位置恢复
    if (!state.currentPage) state.currentPage = 1; // 1.6：页码框开卷即显示 1，不等首次滚动
    // 1.6：恢复上次阅读位置与缩放（有记录才提示，避免开新书也被打扰）
    const pos = loadPos();
    if (pos) {
      state.zoom = pos.zoom;
      state.fitWidth = pos.fitWidth;
      $('btn-fit').classList.toggle('on', !!state.fitWidth);
      setZoomLabel();
      jumpToPage(pos.page);
      setLoadState('已回到上次位置');
      setTimeout(function () {
        if ($('load-state').textContent === '已回到上次位置') setLoadState('');
      }, 2500);
    } else {
      $('btn-fit').classList.toggle('on', !!state.fitWidth);
      setZoomLabel();
      setPageInfo();
    }
  } catch (e) {
    setLoadState('');
    if (source.url) {
      showError('无法读取该 PDF', String(e.message || e) + '。该网站可能未授权或需要登录，可先把 PDF 下载到本地再拖进来。', source.url);
    } else {
      showError('无法打开 PDF', String(e.message || e));
    }
  }
}

function buildPlaceholders() {
  // 先给每页一个占位高度，渲染到该页时替换为真实尺寸
  state.pageEls = [];
  for (let i = 1; i <= state.doc.numPages; i++) {
    const holder = document.createElement('div');
    holder.className = 'pdf-page';
    holder.dataset.page = String(i);
    holder.style.height = '400px'; // 观察前先给个高度，渲染时替换为真实值
    pagesEl.appendChild(holder);
    state.pageEls.push(holder);
  }
}

function wireObserver() {
  // 1.6 说明：观察器只负责「触发懒渲染」，不再反推当前页码——
  // 旧版在 700px 预载边距内半可见的页也会被当成当前页，页码框/记忆会乱跳。
  // 当前页统一由滚动同步（视口中线）与 jumpToPage 维护。
  state.observer = new IntersectionObserver(function (entries) {
    for (const en of entries) {
      // R12：观察器只入队，由串行泵按视口优先逐页渲染（不再直接 renderPage）
      if (en.isIntersecting) enqueueRender(Number(en.target.dataset.page));
    }
  }, { root: scrollEl, rootMargin: '700px 0px', threshold: [0, 0.25, 0.5] });
  state.pageEls.forEach(function (el) { state.observer.observe(el); });
}

async function renderPage(i) {
  if (!state.doc || state.rendered.has(i) || state.rendering.has(i)) return;
  const gen = docGen; // R13：本次渲染所属代次——换书/缩放重建后立即失配作废
  state.rendering.add(i);
  try {
    const page = await state.doc.getPage(i);
    await renderGate('page', i); // R13 测试闸门：可在此暂停构造竞态窗口
    if (gen !== docGen) return; // R13：期间换书/缩放重建，本次渲染整体作废（不落账不碰 DOM）
    const holder = state.pageEls[i - 1];
    if (!holder) return;
    const base = page.getViewport({ scale: 1 });
    if (i === 1) state.firstBaseWidth = base.width; // 1.6：供适宽↔手动缩放换算
    // 1.6：适宽 = 按容器宽自动算 scale；手动 = zoom 为绝对缩放（1 = 原始 100%）
    const scale = state.fitWidth ? (scrollEl.clientWidth - 48) / base.width : state.zoom;
    const viewport = page.getViewport({ scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    holder.innerHTML = '';
    holder.style.height = viewport.height + 'px';
    holder.style.width = viewport.width + 'px';

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = Math.floor(viewport.width) + 'px';
    canvas.style.height = Math.floor(viewport.height) + 'px';
    holder.appendChild(canvas);

    const task = page.render({
      canvasContext: canvas.getContext('2d', { alpha: false }),
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    activeRenderTasks.add(task); // R13：登记在途任务，换书/重建时统一 cancel
    // 预挂 no-op catch：任务被 cancel 后若我们尚未 await 到它（如正停在闸门），
    // 避免 unhandledrejection 冒成 pageerror；后续 await 仍会照常收到该 rejection。
    if (task.promise && typeof task.promise.catch === 'function') task.promise.catch(function () {});
    try {
      await renderGate('render', i); // R13 测试闸门：渲染中途暂停（任务已登记、可被 cancel）
      if (gen !== docGen) return; // R13：作废（已 cancel 的任务 rejection 也不再关心）
      await task.promise;
    } finally {
      activeRenderTasks.delete(task);
    }

    // 文本层：双击/划词取词就在这层真实文本上发生
    const textContent = await page.getTextContent();
    await renderGate('text', i);
    if (gen !== docGen) return; // R13：作废
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    holder.appendChild(layer);
    holder.style.setProperty('--scale-factor', String(scale));
    let textLayer;
    if (pdfjsLib.TextLayer) {
      textLayer = new pdfjsLib.TextLayer({ textContentSource: textContent, container: layer, viewport });
    } else {
      // 旧版 PDF.js 兼容
      textLayer = pdfjsLib.renderTextLayer({ textContentSource: textContent, container: layer, viewport });
    }
    await textLayer.render();
    await renderGate('layer', i);
    if (gen !== docGen) return; // R13：作废——旧代次的完成回调不许在新代次落账
    sanitizeTextLayer(layer); // R41：跨行划选保真（摘行间 br + span 补尾空格，见函数注释）
    mountPdfParagraphs(holder, i, textContent); // 段落分组容器：供段译（Alt+T）/精读/导出消费

    state.rendered.add(i);
    state.renderCount++; // R12：累计渲染次数（测试观察跳过/串行行为）
    state.renderByPage.set(i, (state.renderByPage.get(i) || 0) + 1); // R13：同代次每页应恰好 1 次
    touchRenderOrder(i); // R12：刷新 LRU 顺序（最近渲染的页最后被淘汰）
    // 1.7：渲染完成回调里重画该页搜索高亮——结果跨切页/缩放保留，位置按当前 scale 重算
    renderViewports.set(i, viewport);
    try { paintPageHighlights(i, viewport); } catch (_) {}
    // 1.6：跳页目标渲染完成后，用真实尺寸再校正一次滚动位置
    if (pendingJump === i) {
      pendingJump = 0;
      scrollEl.scrollTop = Math.max(0, holder.offsetTop - 12);
    }
    // 1.6：真实高度出来后重算当前页——占位期间滚动同步可能把页码判错并卡住
    syncCurrentPage();
    evictFarPages(); // R12：渲染完成后按 LRU 上限卸载远页 canvas（当前视口页/搜索命中页受保护）
  } catch (_) {
    // 单页渲染失败不拖垮整册（R13：被 cancel 的任务 rejection 也从这里走，代次校验兜底）
  } finally {
    // R13：只有代次仍匹配的渲染才有权删除 rendering 槽位——rebuildAll/resetDocument
    // 已把集合整体清空并可能已由新代次渲染占槽，旧代次的 finally 不得误删。
    if (gen === docGen) state.rendering.delete(i);
  }
}

function rebuildAll() {
  if (!state.doc) return;
  docGen++; // R13：缩放重建即换代——在途渲染完成回调校验代次不符即作废，不再与新代次互踩
  cancelActiveRenders(); // R13：统一取消在途渲染任务（旧 scale 的位图不再白画）
  state.rendered.clear();
  state.rendering.clear();
  renderQueue.clear(); // R12：缩放重建后旧队列作废（全部按新 scale 重排）
  state.renderOrder.length = 0; // R12：LRU 顺序表同步清空
  state.renderByPage.clear(); // R13：每页渲染计数随代次清零
  renderViewports.clear(); // 1.7：缩放变了，旧 viewport 全部作废（各页重渲染时按新 scale 重画高亮）
  clearPdfHoverHighlight();
  state.pageEls.forEach(function (h) { h.innerHTML = ''; h.style.height = '400px'; });
  // 1.6：缩放/适宽/窗口变化会反复触发重建，先断开旧观察器，避免观察器叠加重复渲染
  if (state.observer) { state.observer.disconnect(); state.observer = null; }
  wireObserver(); // 重新观察并渲染可见页
}

// ========================= R12：大 PDF 渲染内存与流畅度治理 =========================
// ① canvas LRU 卸载：懒渲染只保证「没翻到的页不渲染」，翻过的页 canvas 会全部常驻，
//    数百页大 PDF 翻到一半就可能吃掉数百 MB 位图内存。已渲染页超过 RENDER_CACHE_MAX 后，
//    按「离当前页最远优先、同距最旧优先」卸载：canvas width/height 归 0 释放 GPU 位图，
//    textLayer/searchLayer 随 holder 清空一起移除；holder 复用懒渲染的占位机制回到占位
//    状态，但保留已渲染出的真实高度（若退回 400px 会让滚动布局跳动、连锁触发邻页重渲染）。
//    硬保护（永不卸载）：当前视口页 + 搜索命中当前结果页；软保护（名额让完才让）：当前页 ±1。
// ② 渲染队列串行 + 视口页优先：观察器/跳页只入队，串行泵每次动态取「离当前锚点最近」的
//    一页渲染，避免一次快速滚动触发十几页并发渲染；取页时发现目标已滚出预取区（观察器
//    同款 700px 边距）直接丢弃——滚过的中间页不再白渲染；滚动停稳后的补扫（250ms 防抖）
//    兜底保证预取区内的页最终都被渲染。

function touchRenderOrder(p) {
  const i = state.renderOrder.indexOf(p);
  if (i >= 0) state.renderOrder.splice(i, 1);
  state.renderOrder.push(p);
}

// 当前视口内有实体高度的页（跨页边界时可能同时可见两页）。
// holder offsetTop 单调递增：二分找第一个与视口相交的 holder，向后扫到超出视口底为止。
function viewportPages() {
  const prot = new Set();
  const top = scrollEl.scrollTop;
  const bottom = top + scrollEl.clientHeight;
  let lo = 0, hi = state.pageEls.length - 1, start = state.pageEls.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = state.pageEls[mid];
    if (el.offsetTop + el.offsetHeight > top) { start = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  for (let i = start; i < state.pageEls.length; i++) {
    const el = state.pageEls[i];
    if (el.offsetTop >= bottom) break;
    prot.add(i + 1);
  }
  return prot;
}

// 预取区（视口上下各 PREFETCH_MARGIN，与观察器 rootMargin 一致）是否覆盖第 p 页
function inInterestZone(p) {
  const el = state.pageEls[p - 1];
  if (!el) return false;
  const top = scrollEl.scrollTop - PREFETCH_MARGIN;
  const bottom = scrollEl.scrollTop + scrollEl.clientHeight + PREFETCH_MARGIN;
  return el.offsetTop < bottom && el.offsetTop + el.offsetHeight > top;
}

function protectedPages() {
  const hard = viewportPages(); // 硬保护：当前视口页
  const cur = searchState.results[searchState.current];
  if (cur) hard.add(cur.page); // 硬保护：搜索命中当前结果页
  const soft = new Set(hard);
  for (let p = state.currentPage - 1; p <= state.currentPage + 1; p++) {
    if (p >= 1 && state.doc && p <= state.doc.numPages) soft.add(p); // 软保护：当前页 ±1
  }
  return { soft: soft, hard: hard };
}

function unloadPage(p) {
  // 卸载一页：位图归零释放 GPU 内存，canvas/textLayer/searchLayer 一起清，
  // holder 回到占位状态（保留真实高度，滚动布局不跳；重渲染时按当前 scale 重画）
  const holder = state.pageEls[p - 1];
  if (!holder) return;
  const canvas = holder.querySelector('canvas');
  if (canvas) { canvas.width = 0; canvas.height = 0; }
  holder.innerHTML = '';
  if (paraHoverPage === p) clearPdfHoverHighlight(p);
  state.rendered.delete(p);
  renderViewports.delete(p); // 该页高亮 viewport 已失效，重渲染完成回调会按新 scale 重画
  const i = state.renderOrder.indexOf(p);
  if (i >= 0) state.renderOrder.splice(i, 1);
}

function evictFarPages() {
  if (!state.doc || state.rendered.size <= RENDER_CACHE_MAX) return;
  let excess = state.rendered.size - RENDER_CACHE_MAX;
  const prot = protectedPages();
  // 挑下一个卸载页：离当前页最远优先；同距按 LRU 顺序最旧优先
  const pick = function (keep) {
    let best = 0, bestFar = -1, bestOld = Infinity;
    state.rendered.forEach(function (p) {
      if (keep.has(p) || state.rendering.has(p)) return;
      const far = Math.abs(p - state.currentPage);
      const oi = state.renderOrder.indexOf(p);
      const old = oi < 0 ? -1 : oi; // 不在顺序表视为最旧（防御）
      if (far > bestFar || (far === bestFar && old < bestOld)) { bestFar = far; bestOld = old; best = p; }
    });
    return best;
  };
  while (excess > 0) {
    let p = pick(prot.soft);
    if (!p) p = pick(prot.hard); // 兜底：软保护把名额占满时，硬保护之外的页也让位
    if (!p) break; // 只剩硬保护页（上限 8 > 视口可见页数，正常到不了这里）
    unloadPage(p);
    excess--;
  }
}

// —— R12 渲染队列：入队 + 串行泵 ——
const renderQueue = new Set(); // 待渲染页（Set 去重；观察器/跳页/停稳补扫共用一个队列）
let pumping = false; // 泵串行开关：同一时刻只渲染一页

function queueAnchor() {
  // 队列优先级锚点：跳页中途以跳转目标为准（pendingJump 未清即跳页未落定），否则当前页
  return pendingJump || state.currentPage || 1;
}

function enqueueRender(p) {
  p = Math.round(Number(p) || 0);
  if (!state.doc || p < 1 || p > state.doc.numPages) return;
  if (state.rendered.has(p) || state.rendering.has(p)) return;
  renderQueue.add(p);
  kickPump();
}

async function pumpRenderQueue() {
  if (pumping || !state.doc) return;
  pumping = true;
  try {
    while (renderQueue.size && state.doc) {
      // 视口页优先：每次动态取「离锚点最近」的一页（滚动过程中队列自动重排）
      let best = 0, bestD = Infinity;
      renderQueue.forEach(function (p) {
        const d = Math.abs(p - queueAnchor());
        if (d < bestD) { bestD = d; best = p; }
      });
      if (!best) break;
      renderQueue.delete(best);
      if (!inInterestZone(best)) continue; // 快速滚动：已滚出预取区的页跳过，不再白渲染
      await renderPage(best); // 串行：一次只渲染一页
    }
  } finally {
    pumping = false;
  }
}

function kickPump() { pumpRenderQueue().catch(function () {}); }

// 滚动停稳（250ms 无新滚动）补扫预取区：把漏掉/被跳过的页补回队列（兜底，
// 保证预取区内的页最终都被渲染；renderPage 内部有 rendered/rendering 去重）
let sweepTimer = null;
function sweepInterestZone() {
  if (!state.doc) return;
  for (let p = 1; p <= state.pageEls.length; p++) {
    if (state.rendered.has(p) || state.rendering.has(p) || renderQueue.has(p)) continue;
    if (inInterestZone(p)) renderQueue.add(p);
  }
  kickPump();
}
scrollEl.addEventListener('scroll', function () {
  clearTimeout(sweepTimer);
  sweepTimer = setTimeout(sweepInterestZone, 250);
}, { passive: true });

// ========================= R12 结束 =========================

$('zoom-in').addEventListener('click', function () { zoomStep(1); });
$('zoom-out').addEventListener('click', function () { zoomStep(-1); });
// 1.6：适宽切换按钮 + 深浅色切换按钮
$('btn-fit').addEventListener('click', function () { toggleFitWidth(); });
$('btn-theme').addEventListener('click', function () { toggleTheme(); });

// 1.6：页码输入框回车跳页
$('page-input').addEventListener('keydown', function (e) {
  if (e.key !== 'Enter') return;
  const p = parseInt(this.value, 10);
  if (p && state.doc) jumpToPage(p);
  else this.value = String(state.currentPage || '');
  e.preventDefault();
  this.blur();
});
$('page-input').addEventListener('blur', function () { this.value = String(state.currentPage || ''); });

$('btn-open').addEventListener('click', function () { $('file-input').click(); });
$('file-input').addEventListener('change', function () {
  const f = this.files && this.files[0];
  if (f) openLocalFile(f);
  this.value = '';
});

async function openLocalFile(file) {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    showError('不是 PDF 文件', '请选择 .pdf 文件（ePub 请用 ePub 阅读器）。');
    return;
  }
  const buf = await file.arrayBuffer();
  // 1.6：本地文件用「文件名+大小」做记忆键（同一路径重开同名文件即恢复）
  loadDocument({ data: buf }, file.name, file.name + ':' + file.size);
}

async function loadFromUrl(url) {
  try {
    setLoadState('下载中…');
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    let name = '';
    try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch (_) {}
    loadDocument({ data: buf }, name || url, url); // 1.6：远程 PDF 按 URL 记忆位置
  } catch (e) {
    setLoadState('');
    showError('无法读取该 PDF', String(e.message || e) + '。可能未授权访问该网站，或该文件需要登录。', url);
  }
}

// —— 拖拽打开 ——
let dragDepth = 0;
document.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragleave', function () { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
document.addEventListener('dragover', function (e) { e.preventDefault(); });
document.addEventListener('drop', function (e) {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) openLocalFile(f);
});

// —— Keyboard navigation, search shortcut, and TOC keys via viewer-common.js ——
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
      if (paraDrawerOpen) { setParaDrawerOpen(false); e.preventDefault(); return true; }
      return false;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft':
      case 'PageUp':
        jumpToPage(state.currentPage - 1);
        break;
      case 'ArrowRight':
      case 'PageDown':
        jumpToPage(state.currentPage + 1);
        break;
      case '+':
      case '=':
        zoomStep(1);
        break;
      case '-':
      case '_':
        zoomStep(-1);
        break;
      case '0':
        setZoom(1, false);
        break;
      case 'w':
      case 'W':
        toggleFitWidth();
        break;
      case 't':
      case 'T':
        if ($('toc-drawer').hidden) openToc();
        else closeToc();
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
    return handled;
  },
});

// —— 滚动同步页码（1.6：翻页即记忆位置；抽成函数供渲染完成后重算）——
function syncCurrentPage() {
  if (!state.doc) return;
  const mid = scrollEl.scrollTop + scrollEl.clientHeight / 2;
  for (let i = 0; i < state.pageEls.length; i++) {
    const el = state.pageEls[i];
    const top = el.offsetTop;
    if (mid >= top && mid < top + el.offsetHeight) {
      if (state.currentPage !== i + 1) { state.currentPage = i + 1; setPageInfo(); savePos(); updateTocHighlight(); } // R18：换页即同步目录高亮
      break;
    }
  }
}
scrollEl.addEventListener('scroll', syncCurrentPage, { passive: true });
// R9：容器滚动 → window scroll 转发（气泡滚动隐藏/段译重扫与网页端同链路）
scrollEl.addEventListener('scroll', closeBubbleViaScroll, { passive: true });

// —— 1.6 适宽模式：窗口尺寸变化后按新容器宽重排（防抖）——
let resizeTimer = null;
window.addEventListener('resize', function () {
  if (!state.doc || !state.fitWidth) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(rebuildAll, 200);
});

// —— 1.6 深色模式：默认跟随系统，右上角按钮手动切换（存 localStorage）——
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
  // R9：主题落定后广播给桥接层 → content.js 气泡 .rv-dark 实时跟随阅读器开关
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
applyTheme(getThemePref());
try {
  // 手动没选过颜色时，跟随系统深浅实时变化
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = function () { if (!getThemePref()) applyTheme(''); };
  if (mq.addEventListener) mq.addEventListener('change', onChange);
  else if (mq.addListener) mq.addListener(onChange);
} catch (_) {}

// ========================= R18：PDF 大纲目录面板 =========================
// loadDocument 成功后 doc.getOutline() 取大纲树（{title, dest, items[]}）：
// ① 有大纲 → 工具栏出现「☰ 目录」入口；无大纲（多数扫描版/简单 PDF）→ 按钮不出现不占位。
// ② 点「☰」左侧滑入抽屉（交互对齐 ePub 目录抽屉：backdrop 点击 / Esc / ✕ 关闭；
//    样式走 body 主题变量，深浅两套自动跟随）。
// ③ 点条目 → dest 解析成页码 → jumpToPage（目标页走 R12 渲染队列串行渲染，未渲染页
//    由 1.6 pendingJump 链路在真实尺寸出来后校正滚动）+ 关闭抽屉。
//    dest 解析：显式 dest（数组，首元素是页引用对象 {num,gen}）→ doc.getPageIndex(ref)+1；
//    命名 dest（字符串）→ doc.getDestination(name) 先还原成数组（本 PDF.js 4.10 的
//    getDestination 只收字符串，数组直接用）。任何一步失败 → 条目灰显不可点（防御式，
//    不抛错，不拖垮其他条目）。
// ④ 开合状态按全局布尔存 localStorage（rv:pdf:toc），重开文档恢复；当前可视页对应条目
//    高亮（挂进 syncCurrentPage 的换页分支：滚动翻页实时同步，跳页/目录跳转同样生效）。
// ⑤ 换书链路：resetDocument → resetTocForNewDoc 清旧书大纲与抽屉（不写开合记忆，不碰
//    R13 渲染代次/队列/落账）；新书 loadDocument → loadToc 重读大纲，pref 记忆为开则自动展开。
// R30：目录键盘导航——抽屉可见时 ↑/↓/Home/End 在「键盘候选」（.toc-kb 橙描边，与 R18 当前页
//      .active 底色高亮语义分立、互不挪用）间移动、跨过灰显条目、到边界循环，Enter 沿点击
//      同链路跳页+关抽屉；aria：抽屉 role=dialog、列表 role=listbox、条目 role=option，
//      当前页 aria-selected、键盘候选 aria-activedescendant（两组 aria 语义同样分立）。
//      抽屉关闭/输入框聚焦时这五个键零参与（与主 switch 同一口径守卫），←/→ 翻页、t 开合
//      等既有键位零回归。见「R30」注释块。

const TOC_OPEN_KEY = 'rv:pdf:toc'; // 开合记忆：全局布尔（不必按文档分键）
const TOC_INDENT = 16; // 树形层级每深一层缩进 px
const tocState = {
  entries: [], // 扁平化条目 [{title, depth, dest(原始), page(1 起，0=未解析出), disabled}]
  seq: 0, // 换书代币：旧书的 getOutline/页码解析还在路上时换了书，回来即作废
  outline: false, // 当前文档是否有大纲（决定入口显隐与 openToc 放行）
  kb: -1, // R30：键盘候选下标（-1=无候选；候选条目挂 .toc-kb 类，见「R30」注释块）
};

function tocPrefOpen() {
  try { return localStorage.getItem(TOC_OPEN_KEY) === '1'; } catch (_) { return false; }
}
function tocPrefSave(open) {
  try { localStorage.setItem(TOC_OPEN_KEY, open ? '1' : '0'); } catch (_) {}
}

// R18：换书清场——只动目录自己的 DOM/状态；开合记忆是用户偏好，这里不写（新书有大纲
// 且记忆为开时由 loadToc 自动展开）。与 resetSearchForNewDoc 同级调用，R13 代次链路零接触。
function resetTocForNewDoc() {
  tocState.seq++;
  tocState.entries = [];
  tocState.outline = false;
  tocState.kb = -1; // R30：换书清键盘候选（条目 DOM 随后整体重建，此处归位状态防残留）
  const btn = $('btn-toc');
  if (btn) btn.hidden = true;
  const list = $('toc-list');
  if (list) list.innerHTML = ''; // 旧书条目 DOM 一并清掉（新书无大纲时不得残留旧列表）
  closeToc(true, true);
}

// dest → 页码（1 起）；解析不出返回 0（条目灰显）。dest 可能是：
//   数组：显式 dest，首元素是页引用对象（PDF.js 返回 {num, gen} 引用代理）→ getPageIndex(ref)；
//   字符串：命名 dest → getDestination(name) 还原成数组再走上面分支（名字不存在返回 null → 0）。
async function resolveTocPage(dest) {
  if (!state.doc || dest == null) return 0;
  try {
    let arr = dest;
    if (typeof arr === 'string') arr = await state.doc.getDestination(arr);
    if (!Array.isArray(arr) || !arr.length) return 0;
    const ref = arr[0];
    if (typeof ref === 'number') return clampPage(ref + 1); // 防御：个别生成器直接给 0 起页码
    if (!ref || typeof ref !== 'object') return 0;
    const idx = await state.doc.getPageIndex(ref); // 引用损坏/指向非页对象时 reject → 0
    return clampPage(idx + 1);
  } catch (_) {
    return 0;
  }
}

// R18：读当前文档大纲并填充抽屉。任何失败静默降级为「无大纲」（入口不出现）。
async function loadToc() {
  const seq = ++tocState.seq;
  tocState.entries = [];
  tocState.outline = false;
  $('btn-toc').hidden = true;
  closeToc(true, true);
  if (!state.doc || !state.doc.getOutline) return;
  let outline = null;
  try { outline = await state.doc.getOutline(); } catch (_) { outline = null; }
  if (seq !== tocState.seq) return; // 期间又换了书，本次作废
  if (!outline || !outline.length) return; // 无大纲：按钮不出现、不占位
  // 树 → 扁平条目（depth 供缩进；dest 先存原样，页码异步补齐）
  const entries = [];
  (function walk(nodes, depth) {
    for (const n of nodes || []) {
      if (!n || typeof n.title !== 'string') continue; // 防御：脏条目跳过
      entries.push({ title: n.title, depth: depth, dest: n.dest, page: 0, disabled: false });
      if (n.items && n.items.length) walk(n.items, depth + 1);
    }
  })(outline, 0);
  if (!entries.length) return;
  // 逐条解析页码（并行；单条失败只影响该条灰显）
  await Promise.all(entries.map(async function (en) {
    const p = await resolveTocPage(en.dest);
    if (seq !== tocState.seq) return;
    if (p >= 1) en.page = p;
    else en.disabled = true;
  }));
  if (seq !== tocState.seq) return;
  tocState.entries = entries;
  tocState.outline = true;
  $('btn-toc').hidden = false;
  renderTocList();
  updateTocHighlight();
  if (tocPrefOpen()) openToc(); // 开合记忆为开：重开/换到有大纲的新书自动展开
}

// 目录标题来自 PDF 文件内容，innerHTML 前必须转义（title 悬停全文与按钮文案同源）
function escapeTocHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function renderTocList() {
  const list = $('toc-list');
  // R30：列表重建即清键盘候选与 aria-activedescendant（换书/重渲染不残留旧候选指针）
  tocState.kb = -1;
  list.removeAttribute('aria-activedescendant');
  // 按钮文案被 CSS 省略号截断（white-space:nowrap + text-overflow:ellipsis），
  // title 属性放全文供悬停查看；缩进 = 基础 10px + depth*16px。
  // R30 aria：条目 role=option + 稳定 id（toc-item-i，aria-activedescendant 指向用）；
  // aria-selected 初值 false，由 updateTocHighlight 与 .active 同源维护（当前页=选中项）。
  list.innerHTML = tocState.entries.map(function (en, i) {
    const pad = 10 + en.depth * TOC_INDENT;
    return '<button id="toc-item-' + i + '" role="option" aria-selected="false" class="toc-item' + (en.disabled ? ' disabled' : '') + '" data-idx="' + i + '" data-key="' + i + '"' +
      ' type="button" style="padding-left:' + pad + 'px" title="' + escapeTocHtml(en.title) + '">' +
      escapeTocHtml(en.title) + '</button>';
  }).join('');
}

function openToc() {
  if (!tocState.outline || !tocState.entries.length) return;
  $('toc-drawer').hidden = false;
  $('toc-backdrop').hidden = false;
  requestAnimationFrame(function () { $('toc-drawer').classList.add('open'); });
  tocPrefSave(true);
  updateTocHighlight();
  initTocKb(); // R30：开抽屉即初始化键盘候选（当前页条目优先，否则首个可跳条目）
}
function closeToc(instant, keepPref) {
  // instant：换书清场等场景立即藏起（不做 200ms 滑出动画）；keepPref：清场调用不覆盖用户开合记忆
  const d = $('toc-drawer');
  if (d.hidden && instant) return;
  clearTocKb(); // R30：关抽屉即清键盘候选（重开时由 initTocKb 重新按当前页落位，DOM 不残留旧候选）
  d.classList.remove('open');
  $('toc-backdrop').hidden = true;
  if (!keepPref) tocPrefSave(false);
  if (instant) { d.hidden = true; return; }
  setTimeout(function () { if (!d.classList.contains('open')) d.hidden = true; }, 200);
}

// 当前页对应的条目加 .active（多处在同一页时全部点亮）。挂点：
//   syncCurrentPage 换页分支（滚动翻页实时同步）+ openToc/loadToc 收尾（开抽屉即对准）。
function updateTocHighlight() {
  const list = $('toc-list');
  if (!tocState.entries.length || !list.children.length) return;
  const p = state.currentPage;
  for (let i = 0; i < tocState.entries.length; i++) {
    const btn = list.children[i];
    if (!btn) break;
    const en = tocState.entries[i];
    const on = !en.disabled && en.page === p;
    btn.classList.toggle('active', on);
    // R30：aria-selected 与 .active 同源同步——当前页条目即 listbox 语义上的「已选项」
    // （同一页多条目指向时全部点亮，与 .active 口径一致）；键盘候选用列表容器的
    // aria-activedescendant 单独表达，两组 aria 语义分立、互不混用。
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}

$('btn-toc').addEventListener('click', openToc);
$('toc-close').addEventListener('click', function () { closeToc(); });
$('toc-backdrop').addEventListener('click', function () { closeToc(); });
createTocController({
  tocEl: $('toc-list'),
  getEntries: function () {
    return Array.from($('toc-list').querySelectorAll('.toc-item:not(.disabled)'));
  },
  getCurrentKey: function () {
    const i = tocState.entries.findIndex(function (en) { return !en.disabled && en.page === state.currentPage; });
    return i >= 0 ? String(i) : null;
  },
  onActivate: function (key) {
    activateTocEntry(Number(key));
  },
});

// ========================= R30：目录抽屉键盘导航 =========================
// 作用域：仅目录抽屉可见时（主 keydown 前置分支调用，见该处注释）。键位：
//   ↑/↓ 移动键盘候选（跨过 disabled 灰显条目、到边界循环）、Home/End 跳首/末个可跳条目、
//   Enter 沿点击同链路跳页+关抽屉。设计要点：
// • 候选与 R18 当前页高亮语义分立：候选挂新类 .toc-kb（品牌橙描边），.active（当前页底色
//   高亮）不挪用；aria 上候选走 #toc-list 的 aria-activedescendant、当前页走条目
//   aria-selected（listbox 惯例：activedescendant=键盘焦点位，selected=已选项——目录的
//   「已选」即正在阅读的章节）。两者可落在同一条目（当前页条目也是候选），但表达互不混用。
// • ↑/↓ 只在可跳条目间移动（tocJumpables 清单天然滤掉 disabled）；边界选循环而非停住：
//   listbox 惯例 + 条目数不多时「末条 ↓ 回首条」比撞墙停住更好用（注释即选择依据）。
// • 开抽屉即初始化候选：当前页对应条目（.active 首个，与 updateTocHighlight 同源）优先，
//   当前页无对应条目（如停在无大纲覆盖的页）时退首个可跳条目；全 disabled 则不设候选。
//   候选变化 scrollIntoView({block:'nearest'}) 最小滚动保证可见。
// • 抽屉关闭时 handleTocKeys 直接返回 false、五键在主 switch 无绑定 → 零行为；输入框聚焦
//   时主监听顶部守卫先放行 → 不劫持输入。既有键位（←/→/t/Esc 等）全部原链路零回归。

function tocJumpables() {
  // 可跳条目下标清单（disabled / 无页码条目不在其中——候选永不落在灰显条目上）
  const out = [];
  for (let i = 0; i < tocState.entries.length; i++) {
    const en = tocState.entries[i];
    if (en && !en.disabled && en.page) out.push(i);
  }
  return out;
}

function clearTocKb() {
  // 清候选：摘 .toc-kb 类 + 摘 aria-activedescendant + 状态归位（幂等，可重复调用）
  tocState.kb = -1;
  const list = $('toc-list');
  const cur = list.querySelector('.toc-item.toc-kb');
  if (cur) cur.classList.remove('toc-kb');
  if (list.hasAttribute('aria-activedescendant')) list.removeAttribute('aria-activedescendant');
}

function tocSetKb(idx) {
  // 设置候选到第 idx 条；不可跳条目（disabled/无页码/越界）一律拒绝。
  // scrollIntoView({block:'nearest'})：候选不在可视区时最小滚动进可视区，已在则不动。
  const list = $('toc-list');
  const en = tocState.entries[idx];
  const btn = list.children[idx];
  if (!en || !btn || en.disabled || !en.page) return;
  const prev = list.querySelector('.toc-item.toc-kb');
  if (prev && prev !== btn) prev.classList.remove('toc-kb');
  btn.classList.add('toc-kb');
  tocState.kb = idx;
  list.setAttribute('aria-activedescendant', btn.id || ('toc-item-' + idx));
  try { btn.scrollIntoView({ block: 'nearest' }); } catch (_) {}
}

function initTocKb() {
  // 开抽屉初始化候选：当前页条目（.active 首个）优先，否则首个可跳条目（全 disabled 不设）
  const list = $('toc-list');
  if (!tocState.entries.length || !list.children.length) return;
  for (let i = 0; i < tocState.entries.length; i++) {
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
  let pos = js.indexOf(tocState.kb);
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

// 条目激活（跳页 + 关抽屉）：目录点击（R18 原链路）与键盘 Enter（R30）共用同一函数，
// 灰显/无页码条目直接忽略并返回 false（点击路径保持 R18 语义：不跳转、不关抽屉）。
function activateTocEntry(idx) {
  const en = tocState.entries[idx];
  if (!en || en.disabled || !en.page) return false;
  closeToc(); // 跳转即关抽屉（与 ePub 目录抽屉一致；开合记忆随之落盘为关）
  jumpToPage(en.page); // 未渲染目标页入 R12 渲染队列串行渲染；滚动校正走 1.6 pendingJump 原链路
  return true;
}

// 抽屉可见时的键位分派（主 keydown 前置分支调用；返回 true=已消费该键）。
// 只认 ↑/↓/Home/End/Enter 五键：←/→/PageUp/PageDown/t/+/−/0/w/Esc 等既有键全部直落原链路。
function handleTocKeys(e) {
  if ($('toc-drawer').hidden) return false; // 抽屉关着：零参与（二次守卫，防他处误调）
  switch (e.key) {
    case 'ArrowDown': return tocKbMove(1);
    case 'ArrowUp': return tocKbMove(-1);
    case 'Home': return tocKbEdge(false);
    case 'End': return tocKbEdge(true);
    case 'Enter': return activateTocEntry(tocState.kb); // 无候选（-1）时安全返回 false
    default: return false;
  }
}
// ========================= R30 结束 =========================

// —— R21：抽屉宽度拖拽记忆（Agent K/P 未尽事项补全）——
// 抽屉右缘 .toc-resizer 6px 把手：pointerdown+pointermove 实时调宽（min 180px、
// max 视口 50%），pointerup 落盘 localStorage rv:pdf:tocw（全局像素，不按书分），
// 重开恢复。全链路只用 pointer 事件不碰 keydown（t/←/→ 等快捷键零影响）。
// 把手 pointerdown 必须 stopPropagation + preventDefault：本页加载了 content.js，
// 拦掉 pointer 兼容手势链路，防止拖拽把手误触取词/气泡；拖拽中 body.toc-resizing
// 置 user-select:none，扫过目录条目/页面文本也不会划选出词。
const TOC_WIDTH_KEY = 'rv:pdf:tocw'; // 宽度记忆键（全局像素值）
const TOC_W_MIN = 180;              // 最窄 180px
const TOC_W_MAX_RATIO = 0.5;        // 最宽不超过视口 50%（窗口过窄时仍保底 min）

initTocResizer({
  resizerEl: $('toc-resizer'),
  drawerEl: $('toc-drawer'),
  storageKey: TOC_WIDTH_KEY,
  minW: TOC_W_MIN,
  maxW: Math.max(TOC_W_MIN, Math.floor(window.innerWidth * TOC_W_MAX_RATIO)),
});

// ========================= R18 结束 =========================

// —— 1.7 全文搜索：懒渲染下按需取页文本（getTextContent 结果按页缓存，上限=总页数），
//      命中页在 canvas 与 textLayer 之间叠一层 .searchLayer 行级高亮框；
//      输入防抖 300ms；结果跨切页/缩放保留，各页渲染完成回调里按当前 scale 重画。——
const SEARCH_MAX_RESULTS = 999; // 1.7：结果总数上限，超出提示「结果过多，仅显示前 999」
const searchState = {
  query: '',
  results: [], // [{page, items:[item…]}] 一个命中一条结果；跨 item 的命中把涉及的 item 都整块高亮（行级精度）
  pageHits: new Map(), // page → 结果下标数组（画高亮用）
  current: -1, // 当前结果下标（上一个/下一个循环）
  capped: false, // 是否触达 999 上限
  searching: false,
  seq: 0, // 代币：新搜索/清空/换书后，仍在路上的旧搜索直接作废
};
const searchTextCache = new Map(); // page → {text, items, offsets}；键就是页码，上限自然等于总页数
const renderViewports = new Map(); // page → 该页最近一次渲染用的 viewport（高亮定位与渲染 scale 挂钩）
let searchTimer = null;

function resetSearchForNewDoc() {
  // 1.7：换书时清场（resetDocument 调用；页 DOM 随后被整体重建，这里只管状态与代币）
  searchState.seq++;
  searchState.query = '';
  searchState.results = [];
  searchState.pageHits = new Map();
  searchState.current = -1;
  searchState.capped = false;
  searchState.searching = false;
  searchTextCache.clear();
  renderViewports.clear();
}

function resetSearch() {
  // 1.7：清空搜索（✕ 按钮 / Esc / 输入框清空）：状态、高亮层、计数全部还原
  searchState.seq++;
  searchState.query = '';
  searchState.results = [];
  searchState.pageHits = new Map();
  searchState.current = -1;
  searchState.capped = false;
  searchState.searching = false;
  removeAllSearchLayers();
  updateSearchCount();
}

function removeAllSearchLayers() {
  // 高亮层只是 .pdf-page 里的一个覆盖 div，直接摘掉即可，canvas/textLayer 不受影响
  try {
    document.querySelectorAll('.pdf-page .searchLayer').forEach(function (el) { el.remove(); });
  } catch (_) {}
}

// 取某页可搜索文本：拼接 getTextContent 各 item.str，并记录每个 item 在全文中的起点
// （offsets 供命中区间反向映射回 item；缓存上限=总页数，书不大）
async function getPageSearchData(page) {
  const cached = searchTextCache.get(page);
  if (cached) return cached;
  const p = await state.doc.getPage(page);
  const tc = await p.getTextContent();
  const items = [];
  const offsets = [];
  let text = '';
  let prevEOL = false; // 上一个 item 是否行尾（hasEOL=其后续有换行动作；流末 item 不置）
  for (const it of tc.items || []) {
    if (!it || typeof it.str !== 'string' || !it.str) continue; // 空/异常 item 不进索引
    // R66：上一 item 行尾且行尾无空白时补一个空格——跨行换行的多词短语此前被拼成
    // "monetarypolicy" 搜不到（与 R41 选区粘连同根，1.41 只修了 textLayer DOM 没修搜索
    // 索引）；判断依据是「上一个 item 的 hasEOL」而非当前 item——同一行被拆成多个 item
    // 的片段（无 hasEOL）不受影响，已有尾随空白/行首空白不重复补，单词命中计数不变
    if (prevEOL && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
    offsets.push(text.length);
    text += it.str;
    items.push(it);
    prevEOL = !!it.hasEOL;
  }
  const data = { text: text, items: items, offsets: offsets };
  try { searchTextCache.set(page, data); } catch (_) {}
  return data;
}

// 1.7：把一个文本 item 换算成当前 viewport 下的行级矩形。
// item.transform 是 PDF 用户空间的文字矩阵（[a,b,c,d,e,f]，e/f=基线起点，c/d 量出字号），
// item.width/height 是 PDF 单位的宽高；用 viewport.convertToViewportRectangle 转到屏幕坐标，
// 自动与渲染 scale（含适宽/手动缩放/页面旋转）挂钩。精度到行级：一个 item ≈ 一行或行内
// 连续一段，整块高亮，不做字符级切分。纵向以基线为锚：上取 0.95em（罩住大写/上伸部）、
// 下延 0.25em（罩住 g/y 的下伸部），与 TextLayer 的 span 实排框（顶 ≈ 基线−ascent×em）基本重合。
// item.width 缺失时按字数粗估兜底。
function itemRectInViewport(item, viewport) {
  try {
    const m = item.transform || [0, 0, 0, 0, 0, 0];
    const fontH = Math.hypot(m[2], m[3]) || Math.abs(Number(item.height)) || 10;
    let w = Number(item.width) || 0;
    if (w <= 0) w = String(item.str || '').length * fontH * 0.5;
    const rect = viewport.convertToViewportRectangle([
      m[4], m[5] - 0.25 * fontH, m[4] + w, m[5] + 0.95 * fontH,
    ]);
    return {
      left: Math.min(rect[0], rect[2]),
      top: Math.min(rect[1], rect[3]),
      width: Math.abs(rect[2] - rect[0]),
      height: Math.abs(rect[3] - rect[1]),
    };
  } catch (_) {
    return null;
  }
}

async function runSearch() {
  const q = searchState.query.trim().toLowerCase(); // 大小写不敏感
  if (!q || !state.doc) { resetSearch(); return; }
  const seq = ++searchState.seq;
  searchState.searching = true;
  updateSearchCount();
  const results = [];
  const pageHits = new Map();
  let capped = false;
  for (let p = 1; p <= state.doc.numPages; p++) {
    let data;
    try { data = await getPageSearchData(p); } catch (_) { continue; } // 单页取文本失败不拖垮全书
    if (seq !== searchState.seq) return; // 期间发起了新搜索/清空/换书，本次作废
    const lower = data.text.toLowerCase();
    let idx = lower.indexOf(q);
    while (idx >= 0) {
      if (results.length >= SEARCH_MAX_RESULTS) { capped = true; break; }
      const end = idx + q.length;
      const parts = [];
      for (let j = 0; j < data.items.length; j++) {
        const s0 = data.offsets[j];
        const s1 = s0 + data.items[j].str.length;
        if (s1 <= idx || s0 >= end) continue;
        parts.push(data.items[j]);
      }
      if (!pageHits.has(p)) pageHits.set(p, []);
      pageHits.get(p).push(results.length);
      results.push({ page: p, items: parts });
      idx = lower.indexOf(q, end);
    }
    if (capped) break;
  }
  if (seq !== searchState.seq) return;
  searchState.results = results;
  searchState.pageHits = pageHits;
  searchState.capped = capped;
  searchState.searching = false;
  if (typeof searchCtrl !== 'undefined' && searchCtrl) {
    searchCtrl.setState({ total: results.length, current: 0 });
  }
  updateSearchCount();
  if (capped) {
    setLoadState('结果过多，仅显示前 999');
    setTimeout(function () {
      if ($('load-state').textContent === '结果过多，仅显示前 999') setLoadState('');
    }, 3000);
  }
  // 已经渲染过的命中页立即补画（懒渲染下其余页等各自 renderPage 完成回调再画）
  repaintRenderedPages();
  if (results.length) goToResult(0); // 第一个结果自动跳过去
  else removeAllSearchLayers();
}

function paintPageHighlights(page, viewport) {
  // 1.7：在指定页叠/重画高亮层。viewport 缺省用该页最近一次渲染记录。
  const holder = state.pageEls[page - 1];
  if (!holder) return;
  const idxs = searchState.pageHits.get(page);
  if (!idxs || !idxs.length) {
    const old = holder.querySelector('.searchLayer');
    if (old) old.remove();
    return;
  }
  let layer = holder.querySelector('.searchLayer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'searchLayer';
    holder.appendChild(layer);
  }
  layer.innerHTML = '';
  if (!viewport) viewport = renderViewports.get(page);
  if (!viewport) return;
  for (const ri of idxs) {
    const r = searchState.results[ri];
    if (!r) continue;
    for (const item of r.items) {
      const rc = itemRectInViewport(item, viewport);
      if (!rc || rc.width <= 0 || rc.height <= 0) continue;
      const d = document.createElement('div');
      d.className = 'pv-hit' + (ri === searchState.current ? ' pv-hit-cur' : '');
      d.style.left = rc.left + 'px';
      d.style.top = rc.top + 'px';
      d.style.width = rc.width + 'px';
      d.style.height = rc.height + 'px';
      layer.appendChild(d);
    }
  }
}

function repaintRenderedPages() {
  // 1.7：搜索完成后给所有已渲染的命中页补高亮（Set.forEach 免拷贝）
  state.rendered.forEach(function (p) { paintPageHighlights(p, renderViewports.get(p)); });
}

function goToResult(idx) {
  // 1.7：跳到第 idx 个结果（循环：-1 → 最后一个，n → 第一个）
  const n = searchState.results.length;
  if (!n) return;
  searchState.current = ((idx % n) + n) % n;
  if (typeof searchCtrl !== 'undefined' && searchCtrl) {
    searchCtrl.setState({ total: n, current: searchState.current });
  }
  updateSearchCount();
  const r = searchState.results[searchState.current];
  if (!r) return;
  if (state.currentPage !== r.page) jumpToPage(r.page); // 未渲染的页由 renderPage 完成回调补画
  if (state.rendered.has(r.page)) paintPageHighlights(r.page, renderViewports.get(r.page));
}

function updateSearchCount() {
  // 1.7：n/m 计数；触上限时显示 999+ 并在 title 里带提示
  const el = $('search-count');
  if (!el) return;
  const s = searchState;
  if (!s.query) { el.textContent = ''; el.title = ''; return; }
  if (s.searching) { el.textContent = '…'; return; }
  if (!s.results.length) { el.textContent = '0/0'; el.title = ''; return; }
  el.textContent = (s.current + 1) + '/' + s.results.length + (s.capped ? '+' : '');
  el.title = s.capped ? '结果过多，仅显示前 999' : '';
}

const searchCtrl = createSearchController({
  inputEl: $('search-input'),
  countEl: $('search-count'),
  prevEl: $('search-prev'),
  nextEl: $('search-next'),
  delay: 300,
  onSearch: function (q) {
    searchState.query = q;
    if (!q.trim()) {
      resetSearch();
      return { total: 0, current: 0 };
    }
    runSearch().catch(function () {});
  },
  onJump: function (idx) {
    goToResult(idx);
  },
});
function clearSearchBox() {
  searchCtrl.clear();
}
$('search-close').addEventListener('click', clearSearchBox);

// —— 1.6 离开页面前兜底保存位置（防抖可能还没落盘）——
window.addEventListener('pagehide', function () { clearTimeout(saveTimer); savePosNow(); });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'hidden') { clearTimeout(saveTimer); savePosNow(); }
});

// —— 1.6 自动化测试钩子：verify-viewers.mjs 用；只暴露纯逻辑与状态快照 ——
window.__pvTest = {
  clampPage,
  hashSeed,
  posKeyFor: function (id) { return POS_PREFIX + hashSeed(id); },
  jumpToPage,
  zoomStep,
  setZoom,
  resetZoom: function () { setZoom(1, false); },
  toggleFitWidth,
  applyTheme,
  searchState: function () { // 1.7：搜索状态快照（纯数据，可被 JSON 序列化带回断言）
    const cur = searchState.results[searchState.current];
    return {
      query: searchState.query,
      total: searchState.results.length,
      current: searchState.current,
      curPage: cur ? cur.page : 0,
      capped: searchState.capped,
      searching: searchState.searching,
    };
  },
  searchHitsOnPage: function (p) { // 1.7：某页当前高亮框数量（DOM 口径）
    const h = state.pageEls[p - 1];
    if (!h) return 0;
    return h.querySelectorAll('.searchLayer .pv-hit').length;
  },
  searchTextOf: async function (p) { // R66 调试钩子：某页搜索索引原文（套件探针用，cacheInfo 先例）
    try { const d = await getPageSearchData(p); return d.text; } catch (_) { return ''; }
  },
  goToResult, // 1.7：受控导航（测试可直接调，等价点 ↑/↓）
  enqueueRender: enqueueRender, // R12：直接入队（验证远页跳过）
  sweepInterestZone: sweepInterestZone, // R12：手动触发停稳补扫（免等防抖）
  cacheInfo: function () { // R12：渲染缓存/队列快照（LRU 治理断言用）；R13 增补代际字段
    let live = 0;
    document.querySelectorAll('.pdf-page canvas').forEach(function (c) { if (c.width > 0) live++; });
    return {
      cap: RENDER_CACHE_MAX,
      rendered: state.rendered.size,
      renderedPages: Array.from(state.rendered).sort(function (a, b) { return a - b; }), // R13：页码清单（旧代次越界落账断言）
      liveCanvas: live,
      rendering: state.rendering.size,
      queued: renderQueue.size,
      busy: pumping || state.rendering.size > 0,
      renders: state.renderCount,
      renderByPage: (function () { // R13：本代次每页成功渲染次数
        const o = {};
        state.renderByPage.forEach(function (v, k) { o[k] = v; });
        return o;
      })(),
      tasks: activeRenderTasks.size, // R13：在途渲染任务数（cancel 断言）
      gen: docGen, // R13：当前代次
      order: state.renderOrder.slice(),
    };
  },
  loadFromUrl: function (u) { loadFromUrl(u); }, // R13：换书竞态测试入口（resetDocument 路径）
  // R18：目录抽屉状态快照（纯数据可 JSON 序列化；items 按扁平化顺序对齐 DOM #toc-list 子元素）。
  // R30 增补：kb（键盘候选下标）/ kbId（aria-activedescendant）与逐条目 kb 类、aria-selected 值。
  tocState: function () {
    const list = $('toc-list');
    return {
      outline: tocState.outline,
      btnHidden: $('btn-toc').hidden,
      drawerHidden: $('toc-drawer').hidden,
      drawerOpen: $('toc-drawer').classList.contains('open'),
      backdropHidden: $('toc-backdrop').hidden,
      prefOpen: tocPrefOpen(),
      count: tocState.entries.length,
      domCount: list.querySelectorAll('.toc-item').length,
      kb: tocState.kb, // R30：键盘候选下标（-1=无）
      kbId: list.getAttribute('aria-activedescendant') || '', // R30：候选 aria 指针
      items: tocState.entries.map(function (en, i) {
        const btn = list.children[i];
        return {
          title: en.title,
          depth: en.depth,
          page: en.page,
          disabled: en.disabled,
          active: !!(btn && btn.classList.contains('active')),
          kb: !!(btn && btn.classList.contains('toc-kb')), // R30：键盘候选类（与 active 分立）
          ariaSelected: btn ? btn.getAttribute('aria-selected') : '', // R30：当前页 aria 语义
          padLeft: btn ? btn.style.paddingLeft : '',
        };
      }),
    };
  },
  tocOpen: function () { openToc(); }, // R18：受控开抽屉（等价点「☰」）
  tocClose: function () { closeToc(); }, // R18：受控关抽屉（等价点 ✕ / backdrop / Esc）
  paraStoreSize: function () { return paraStore.size; },
  paraStoreGet: function (p) {
    const e = paraStore.get(p);
    return e ? { paras: e.paras.slice(), transSize: e.trans.size } : null;
  },
  paraDrawerOpen: function () { return paraDrawerOpen; },
  setParaDrawerOpen: function (v) { setParaDrawerOpen(v); },
  hoverRectCount: function (p) {
    const h = state.pageEls[p - 1];
    return h ? h.querySelectorAll('.rv-pdf-hover-layer .rv-pdf-hover-rect').length : 0;
  },
  state: function () {
    return {
      page: state.currentPage,
      zoom: state.zoom,
      fitWidth: state.fitWidth,
      numPages: state.doc ? state.doc.numPages : 0,
      zoomLabel: zoomLabel(),
      themePref: getThemePref(),
      bodyClass: document.body.className,
    };
  },
};

// —— 入口：?url=（右键菜单送来）或空态 ——
(function boot() {
  const q = new URLSearchParams(location.search);
  const url = q.get('url');
  if (url && /^https?:\/\//i.test(url)) {
    loadFromUrl(url);
  }
})();
