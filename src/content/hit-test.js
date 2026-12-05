import { S } from './site-gate.js';
import { isXSite } from './adapters.js';

function isWordChar(ch) {
  return /[A-Za-z'\u2019-]/.test(ch || '');
}

// 取词命中判定：取到的词矩形必须盖住/贴近点击点（±10px），
// 否则视为点在空白处（caretRangeFromPoint 会把空白处的点击吸附到附近的文字上）
const CLICK_HIT_TOL = 10;

function rectNearPoint(rect, x, y) {
  return (
    !!rect &&
    x >= rect.left - CLICK_HIT_TOL &&
    x <= rect.right + CLICK_HIT_TOL &&
    y >= rect.top - CLICK_HIT_TOL &&
    y <= rect.bottom + CLICK_HIT_TOL
  );
}

/** 取出文本节点 range 覆盖/插入点所在的完整英文词 */
function wordFromTextRange(range) {
  if (!range) return '';
  const node = range.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE) return '';
  const text = node.textContent || '';
  let start = range.startOffset;
  let end = range.endOffset;
  if (start > end) {
    const t = start;
    start = end;
    end = t;
  }
  if (range.collapsed) {
    start = range.startOffset;
    end = range.startOffset;
  }
  while (start > 0 && isWordChar(text.charAt(start - 1))) start--;
  while (end < text.length && isWordChar(text.charAt(end))) end++;
  return text.slice(start, end).replace(/^-+|-+$/g, '');
}

function rangeFromPoint(x, y) {
  if (document.caretRangeFromPoint) {
    return document.caretRangeFromPoint(x, y);
  }
  if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode) {
      const r = document.createRange();
      const off = Math.min(pos.offset, (pos.offsetNode.textContent || '').length);
      r.setStart(pos.offsetNode, off);
      r.setEnd(pos.offsetNode, off);
      return r;
    }
  }
  return null;
}

/** 从事件目标直接取英文词（链接/按钮最准），再退回坐标取词 */
function headFromEvent(e) {
  const el = e.target;
  // 链接/按钮/短 span 优先（X、HF 上生词常是这种）
  if (el && el.closest) {
    const hit = el.closest('a,button,[role="link"],[role="button"]');
    if (hit && hit.textContent) {
      const own = String(hit.textContent).replace(/\s+/g, ' ').trim();
      if (/^[A-Za-z][A-Za-z' -]{0,40}$/.test(own) && own.split(/\s+/).length <= 3) {
        return own;
      }
    }
  }
  return headFromDblclick(e.clientX, e.clientY);
}

/** 提取像英文的 head，丢掉中文长句误判 */
function cleanEnglishHead(s) {
  const raw = String(s || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  // 只允许 1–3 个英文词当 head，长文本必须再拆
  if (raw.split(/\s+/).length <= 3 && /^[A-Za-z]/.test(raw)) return raw;
  const m = raw.match(/[A-Za-z][A-Za-z'-]*/g);
  return m && m.length ? m.slice(0, 2).join(' ') : '';
}

/** 穿透 open shadow root 的 elementFromPoint：新版 Reddit 等站点正文在 shadow 里，
    文档层的 elementFromPoint 只会返回组件宿主（其 textContent 不含影子树内容） */
function deepElementFromPoint(x, y) {
  let el = document.elementFromPoint(x, y);
  for (let i = 0; i < 6 && el && el.shadowRoot; i++) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

/** 闭式 Shadow DOM 取词（1.5.1）：Chrome 实时字幕(Live Caption)等浏览器注入层把文本藏在
 *  closed shadow root 里，caretRangeFromPoint / elementFromPoint / textContent 全都看不到，
 *  表现为「点了没反应」。用 chrome.dom.openOrClosedShadowRoot（内容脚本专属）拿到 root 后，
 *  在影子树里按点击坐标定位文本节点、二分找字符偏移再扩词。不依赖任何混淆类名，
 *  Chrome 换内部 class 也不受影响。失败一律返回 ''。 */
function shadowWordFromPoint(x, y) {
  try {
    if (!chrome.dom || !chrome.dom.openOrClosedShadowRoot) return '';
    let el = document.elementFromPoint(x, y);
    for (let i = 0; i < 6 && el; i++) {
      let root = null;
      try { root = chrome.dom.openOrClosedShadowRoot(el); } catch (_) {}
      if (root) {
        const hit = wordFromShadowRoot(root, x, y);
        if (hit) return hit;
        break; // 命中宿主但坐标没落在文字上：点到面板空白，不往下猜
      }
      // 该层没有影子树：可能藏在嵌套 open shadow 里，逐层下钻
      el = el.shadowRoot ? el.shadowRoot.elementFromPoint(x, y) : null;
    }
  } catch (_) {}
  return '';
}

function wordFromShadowRoot(root, x, y) {
  try {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const v = node.nodeValue;
      const full = document.createRange();
      full.selectNodeContents(node);
      const fr = full.getBoundingClientRect();
      if (!fr || !fr.width || x < fr.left - 3 || x > fr.right + 3 || y < fr.top - 3 || y > fr.bottom + 3) continue;
      // 二分找 x 所在的字符偏移（矩形右边缘 ≥ x 的最小偏移）
      let lo = 0, hi = v.length, offset = v.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r2 = document.createRange();
        r2.setStart(node, 0);
        r2.setEnd(node, mid);
        const b = r2.getBoundingClientRect();
        if (x <= (b.right || fr.left) + 1) { offset = mid; hi = mid - 1; }
        else lo = mid + 1;
      }
      // 点击点压在词边界/空格上时，邻近偏移兜底
      for (const off of [offset, offset - 1, offset + 1]) {
        if (off < 0 || off > v.length) continue;
        let s = Math.min(off, v.length), e = s;
        while (s > 0 && isWordChar(v.charAt(s - 1))) s--;
        while (e < v.length && isWordChar(v.charAt(e))) e++;
        const w = v.slice(s, e).replace(/^-+|-+$/g, '');
        if (w && /^[A-Za-z]/.test(w)) return w;
      }
    }
  } catch (_) {}
  return '';
}

const INLINE_SPLIT_TAGS = new Set(['SPAN', 'B', 'STRONG', 'EM', 'I', 'MARK', 'U', 'SMALL', 'FONT', 'SUB', 'SUP']);

function sameInlineBlock(a, b) {
  if (!a || !b) return false;
  const ba = a.closest ? a.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,div[data-testid="tweetText"],div,section,article') : null;
  const bb = b.closest ? b.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,div[data-testid="tweetText"],div,section,article') : null;
  return !!ba && ba === bb;
}

/** Stitch word fragments split across adjacent inline spans (e.g. X search highlight / mark / styled partial words). */
function stitchInlineWord(node, start, end) {
  const text = node.textContent || '';
  let word = text.slice(start, end);
  let prefix = start > 0 ? text.charAt(start - 1) : '';
  const el = node.parentElement;
  if (!el || !INLINE_SPLIT_TAGS.has((el.tagName || '').toUpperCase())) {
    return { word, prefix };
  }
  const block = el.closest('div[data-testid="tweetText"],p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,div,section,article');
  if (!block) return { word, prefix };

  // Walk backward if word starts at index 0 of this text node
  if (start === 0) {
    try {
      const tw = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      tw.currentNode = node;
      let prev;
      let steps = 0;
      while ((prev = tw.previousNode()) && steps++ < 4) {
        const pe = prev.parentElement;
        if (!pe || !sameInlineBlock(el, pe)) break;
        const pv = prev.nodeValue || '';
        if (!pv) continue;
        let idx = pv.length;
        while (idx > 0 && isWordChar(pv.charAt(idx - 1))) idx--;
        if (idx < pv.length) {
          word = pv.slice(idx) + word;
          if (idx > 0) {
            prefix = pv.charAt(idx - 1);
            break;
          }
          // Hit start of previous text node, check one more step for $/# prefix
        } else {
          prefix = pv.charAt(pv.length - 1);
          break;
        }
      }
    } catch (_) {}
  }

  // Walk forward if word ends at text.length of this text node
  if (end === text.length) {
    try {
      const tw = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      tw.currentNode = node;
      let next;
      let steps = 0;
      while ((next = tw.nextNode()) && steps++ < 4) {
        const ne = next.parentElement;
        if (!ne || !sameInlineBlock(el, ne)) break;
        const nv = next.nodeValue || '';
        if (!nv) continue;
        let idx = 0;
        while (idx < nv.length && isWordChar(nv.charAt(idx))) idx++;
        if (idx > 0) {
          word += nv.slice(0, idx);
          if (idx < nv.length) break;
        } else {
          break;
        }
      }
    } catch (_) {}
  }
  return { word, prefix };
}

/** Single-pass point hit snapshot: avoids 3-4x redundant caretRangeFromPoint calls per click. */
function hitWordSnapshot(clientX, clientY) {
  const range = rangeFromPoint(clientX, clientY);
  if (range && range.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    const node = range.startContainer;
    const text = node.textContent || '';
    let start = range.startOffset;
    let end = range.startOffset;
    while (start > 0 && isWordChar(text.charAt(start - 1))) start--;
    while (end < text.length && isWordChar(text.charAt(end))) end++;
    if (end > start) {
      const wr = document.createRange();
      wr.setStart(node, start);
      wr.setEnd(node, end);
      const rr = wr.getBoundingClientRect();
      if (rr && (rr.width || rr.height)) {
        if (!rectNearPoint(rr, clientX, clientY)) {
          return { word: '', rect: null, node: null, offset: 0, missedBlank: true };
        }
        const stitched = stitchInlineWord(node, start, end);
        const word = stitched.word.replace(/^-+|-+$/g, '');
        if (word && /^[A-Za-z]/.test(word)) {
          const finalWord = ((stitched.prefix === '$' || stitched.prefix === '#') && isXSite())
            ? (stitched.prefix + word)
            : word;
          return { word: finalWord, rect: rr, node, offset: range.startOffset, missedBlank: false };
        }
      }
    }
    return { word: '', rect: null, node, offset: range.startOffset, missedBlank: false };
  }
  return { word: '', rect: null, node: null, offset: 0, missedBlank: false };
}

/** 取光标下英文词：caret 词边界优先，其次链接短文本，再次按 x 估词；
 *  最后经 chrome.dom 穿透闭式 shadow（实时字幕层）。点在空白处一律返回空 */
function headFromDblclick(clientX, clientY, preSnap) {
  // 1) caret 词边界：取到的词矩形必须盖住/贴近点击点
  const snap = preSnap || hitWordSnapshot(clientX, clientY);
  if (snap.missedBlank) return '';
  if (snap.word) return snap.word;

  const el = deepElementFromPoint(clientX, clientY);
  if (el && el.closest) {
    // 链接等短节点（元素就在点击点下方，文字即所见）
    const link = el.closest('a,button,[role="link"],[role="button"]');
    if (link && link.textContent) {
      const own = String(link.textContent).replace(/\s+/g, ' ').trim();
      if (own && own.length <= 48 && own.split(/\s+/).length <= 3 && /^[A-Za-z]/.test(own)) {
        return own;
      }
    }
    // 只有「本节点文本很短且节点本身是文字大小」才整体当词：
    // 宽大的布局容器（如标题行、flex 行）即使文本短，点击其空白处也不该出词
    const ownText = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (ownText && ownText.length <= 48 && ownText.split(/\s+/).length <= 3 && /^[A-Za-z]/.test(ownText)) {
      const box = el.getBoundingClientRect();
      if (box && box.width <= 260 && box.height <= 90) return ownText;
    }
    // 长文本：按点击 x 估最近的词（元素就在点击点下方，如 user-select:none 的段落）
    if (ownText && ownText.length <= 800 && /[A-Za-z]/.test(ownText)) {
      const word = wordNearXInText(el, ownText, clientX, clientY);
      if (word) return word;
    }
  }

  // 浏览器注入层（Chrome 实时字幕等）藏在闭式 shadow root：chrome.dom 穿透取词（1.5.1）
  const shadowWord = shadowWordFromPoint(clientX, clientY);
  if (shadowWord) return shadowWord;

  const sel = window.getSelection();
  const s = sel && !sel.isCollapsed ? String(sel.toString() || '').replace(/\s+/g, ' ').trim() : '';
  return s;
}

/** 在元素文本中按点击位置估最近的英文词（行矩形也必须贴近点击点） */
function wordNearXInText(el, text, clientX, clientY) {
  try {
    const r = document.createRange();
    r.selectNodeContents(el);
    const rects = r.getClientRects();
    if (!rects.length) {
      const words = text.match(/[A-Za-z][A-Za-z'-]*/g);
      return words && words[0] ? words[0] : '';
    }
    // 找离点击点最近的行（同时考虑水平和垂直距离，多行段落才不会挑错行）
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < rects.length; i++) {
      const rc = rects[i];
      if (!rc.width && !rc.height) continue;
      const dx = Math.max(rc.left - clientX, 0, clientX - rc.right);
      const dy = Math.max(rc.top - clientY, 0, clientY - rc.bottom);
      const d = Math.hypot(dx, dy);
      if (d < bestD) {
        bestD = d;
        best = rc;
      }
    }
    if (!best) best = rects[0];
    // 选中的行必须贴近点击点，否则点的是行间/容器空白
    if (!rectNearPoint(best, clientX, clientY)) return '';
    // 按行内比例估词序
    const ratio = Math.min(0.999, Math.max(0, (clientX - best.left) / Math.max(1, best.width)));
    const words = text.match(/[A-Za-z][A-Za-z'-]*/g);
    if (!words || !words.length) return '';
    const idx = Math.min(words.length - 1, Math.floor(ratio * words.length));
    return words[idx];
  } catch (_) {
    const words = text.match(/[A-Za-z][A-Za-z'-]*/g);
    return words && words[0] ? words[0] : '';
  }
}

/** 划词：选了多少就显示多少（只压空白，不砍词） */
function exactSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
  return String(sel.toString() || '').replace(/\s+/g, ' ').trim();
}

const ABBREV_RE = /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Mt|vs|etc|Inc|Corp|Ltd|Co|Dept|Sen|Rep|Gov|Gen|Col|Capt|Lt|Sgt|U\.S\.A|U\.S|U\.K|U\.N|E\.U|e\.g|i\.e|Ph\.D|a\.m|p\.m|Jan|Feb|Mar|Apr|Aug|Sept|Oct|Nov|Dec)\./gi;

function shieldAbbreviations(text) {
  return String(text || '').replace(ABBREV_RE, function (m) {
    return m.replace(/\./g, '\u0001');
  });
}

function unshieldAbbreviations(text) {
  return String(text || '').replace(/\u0001/g, '.');
}

/** 跨节点取句（1.4.35）：以 (node, offset) 为锚，在块级容器内用 TreeWalker 拼接
 *  全部文本节点后按句边界扩展——句中含 <a>/<b>/<em> 等行内元素不再截断。
 *  边界锚定到最近的块级祖先（p、li、标题、blockquote、td、div…），防止跨段落漫延。 */
function sentenceTextAround(node, offset) {
  if (!node || node.nodeType !== Node.TEXT_NODE) return '';
  const el = node.parentElement;
  if (!el) return '';
  let root = el.closest('div[data-testid="tweetText"],p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,dd,dt') ||
             el.closest('div,section,article') || document.body;
  let walker;
  try {
    walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const pe = n.parentElement;
        if (pe && pe.closest && pe.closest('.rv-para-zh,.rv-x-bar,.rv-yt-zh,[data-rv]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
  } catch (_) {
    return '';
  }
  let full = '';
  const segs = [];
  let cur;
  while ((cur = walker.nextNode())) {
    const v = cur.nodeValue || '';
    segs.push({ node: cur, start: full.length, end: full.length + v.length });
    full += v;
    if (full.length > 20000) break; // 超长容器保险丝
  }
  const seg = segs.find(function (m) { return m.node === node; });
  if (!seg) return '';
  const pos = seg.start + Math.min(Math.max(offset || 0, 0), (node.nodeValue || '').length);
  const shielded = shieldAbbreviations(full).replace(/(\d)\.(\d)/g, '$1\u0001$2');
  let s = pos;
  let e = pos;
  while (s > 0 && !/[.!?。！？]/.test(shielded[s - 1])) s--;
  while (e < shielded.length && !/[.!?。！？]/.test(shielded[e])) e++;
  if (e < shielded.length) e++;
  return unshieldAbbreviations(shielded.slice(s, e)).replace(/\s+/g, ' ').trim();
}

function sentenceAroundPoint(clientX, clientY) {
  const range = rangeFromPoint(clientX, clientY);
  const node = range && range.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE) return '';
  return sentenceTextAround(node, range.startOffset);
}

function sentenceAroundSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return '';
  const node = sel.anchorNode;
  if (node.nodeType !== Node.TEXT_NODE) return '';
  const mid = Math.floor(((sel.anchorOffset || 0) + (sel.focusOffset || 0)) / 2);
  return sentenceTextAround(node, mid);
}

/** 是否像完整句子（用于决定要不要附带句译，不改变 head） */
function looksLikeSentence(s) {
  if (!s) return false;
  const words = s.split(/\s+/).filter(Boolean);
  return words.length >= 8 && /[.!?]["')\]]?$/.test(s);
}

/** 双击定位：用「点击处那个词」的矩形，绝不用旧选区（滚动后旧选区会飘出视口） */
function rectForDblclick(x, y) {
  const range = rangeFromPoint(x, y);
  if (range && range.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    const node = range.startContainer;
    const text = node.textContent || '';
    let start = range.startOffset;
    let end = range.startOffset;
    while (start > 0 && isWordChar(text.charAt(start - 1))) start--;
    while (end < text.length && isWordChar(text.charAt(end))) end++;
    if (end > start) {
      const wr = document.createRange();
      wr.setStart(node, start);
      wr.setEnd(node, end);
      const r = wr.getBoundingClientRect();
      if (r && (r.width || r.height)) return r;
    }
  }
  return { left: x, top: y, bottom: y + 24, right: x + 40, width: 40, height: 24 };
}

function rectFromSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) {
    return { left: 120, top: 120, bottom: 150, right: 220, width: 100, height: 30 };
  }
  let rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    rect = sel.getRangeAt(0).startContainer?.parentElement?.getBoundingClientRect?.();
  }
  return rect || { left: 120, top: 120, bottom: 150, right: 220, width: 100, height: 30 };
}

// 1.7 手势防误触：取词手势（dblclick/click/mouseup/selectionchange/copy）的事件源
// 落在输入类控件（INPUT/TEXTAREA/SELECT）或可编辑区（contenteditable）时一律放行——
// 在输入框里双击/划选是编辑操作，不该弹取词气泡。YouTube 字幕区不是可编辑元素，不受影响。
function gestureInEditableTarget(e) {
  try {
    const shActive = S.shadow && S.shadow.activeElement;
    if (shActive && shActive.tagName) {
      const sTag = shActive.tagName.toUpperCase();
      if (sTag === 'INPUT' || sTag === 'TEXTAREA' || sTag === 'SELECT' || shActive.isContentEditable) return true;
    }
    const t = e && e.target;
    if (!t || !t.closest) return false;
    if (t.closest('.rv-reader-bar')) return true;
    const tag = (t.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (t.isContentEditable) return true;
    return !!t.closest('[contenteditable]');
  } catch (_) {
    return false;
  }
}

// 1.7 selectionchange/copy 是文档级事件、没有元素级 target：改查当前选区锚点
// 是否落在输入控件/可编辑区里（INPUT 的选区锚点就是 input 元素本身）
function selectionInEditable() {
  try {
    let act = document.activeElement;
    while (act && act.shadowRoot && act.shadowRoot.activeElement) {
      act = act.shadowRoot.activeElement;
    }
    if (act && act.tagName) {
      const aTag = act.tagName.toUpperCase();
      if (aTag === 'INPUT' || aTag === 'TEXTAREA' || aTag === 'SELECT' || act.isContentEditable) return true;
    }
    const sel = window.getSelection();
    if (!sel) return false;
    let node = sel.anchorNode;
    if ((!node || node.nodeType !== Node.TEXT_NODE) && sel.rangeCount) {
      node = sel.getRangeAt(0).startContainer;
    }
    const el = node ? (node.nodeType === Node.TEXT_NODE ? node.parentElement : node) : null;
    if (!el || !el.closest) return false;
    if (el.closest('.rv-reader-bar')) return true;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    return !!el.closest('[contenteditable]');
  } catch (_) {
    return false;
  }
}

export {
  isWordChar,
  CLICK_HIT_TOL,
  rectNearPoint,
  wordFromTextRange,
  rangeFromPoint,
  headFromEvent,
  cleanEnglishHead,
  deepElementFromPoint,
  shadowWordFromPoint,
  wordFromShadowRoot,
  hitWordSnapshot,
  headFromDblclick,
  wordNearXInText,
  exactSelection,
  ABBREV_RE,
  shieldAbbreviations,
  unshieldAbbreviations,
  sentenceTextAround,
  sentenceAroundPoint,
  sentenceAroundSelection,
  looksLikeSentence,
  rectForDblclick,
  rectFromSelection,
  gestureInEditableTarget,
  selectionInEditable,
};
