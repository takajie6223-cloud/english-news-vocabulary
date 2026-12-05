import { S, settings, ctxAlive, siteBlocked } from './site-gate.js';
import { activeSocialAdapter, activeArticleAdapter, detectContentDomain, ensureSlangDict } from './adapters.js';
import { escapeHtml, escapeAttr, systemPrefersDark } from './ui-shell.js';

const rvReader = {
  open: false,
  overlay: null,
  articleEl: null,
  fontSize: 18,
  widthIdx: 1, // 0=窄(600) 1=标准(700) 2=宽(840)
  theme: 'paper', // 'light' | 'paper' | 'dark'
  bionic: false,
  chunk: false,
  ttsAccent: '', // '' (follow settings) | 'us' | 'uk'
  blocks: 0,
  title: '',
  rawBlocks: [],
};
const RV_READER_ACCENTS = ['', 'us', 'uk'];
const RV_READER_ACCENT_LABELS = { '': '默认音', us: '美音', uk: '英音' };
const RV_READER_WIDTHS = [600, 700, 840];
const RV_READER_THEMES = ['paper', 'light', 'dark'];
const RV_READER_THEME_LABELS = { paper: '羊皮纸', light: '日间', dark: '深色' };

function rvReaderBtnState() {
  try {
    const b = S.shadow && S.shadow.getElementById('rv-reader-btn');
    if (b) b.classList.toggle('rv-on', !!rvReader.open);
  } catch (_) {}
}

function rvReaderSyncParaBtn() {
  try {
    if (!rvReader.overlay) return;
    const b = rvReader.overlay.querySelector('#rv-reader-para');
    if (b) b.classList.toggle('rv-on', !!S.paraState && S.paraState.on);
  } catch (_) {}
}

function rvReaderApplyStyle() {
  if (!rvReader.overlay || !rvReader.articleEl) return;
  rvReader.overlay.classList.remove('rv-reader-paper', 'rv-reader-dark');
  if (rvReader.theme === 'paper') rvReader.overlay.classList.add('rv-reader-paper');
  else if (rvReader.theme === 'dark') rvReader.overlay.classList.add('rv-reader-dark');
  const w = RV_READER_WIDTHS[rvReader.widthIdx] || 700;
  rvReader.articleEl.style.setProperty('--rv-reader-fs', rvReader.fontSize + 'px');
  rvReader.articleEl.style.setProperty('--rv-reader-w', w + 'px');
  const tbTheme = rvReader.overlay.querySelector('#rv-reader-theme');
  if (tbTheme) tbTheme.textContent = RV_READER_THEME_LABELS[rvReader.theme] || '主题';
  const tbWidth = rvReader.overlay.querySelector('#rv-reader-width');
  if (tbWidth) tbWidth.textContent = rvReader.widthIdx === 0 ? '窄栏' : rvReader.widthIdx === 2 ? '宽栏' : '标准';
  rvReaderSyncParaBtn();
}

function rvLinkDensity(el) {
  try {
    const tot = String(el.textContent || '').trim().length;
    if (!tot) return 0;
    let linkLen = 0;
    const links = el.querySelectorAll('a');
    for (let i = 0; i < links.length; i++) linkLen += String(links[i].textContent || '').trim().length;
    return linkLen / tot;
  } catch (_) { return 0; }
}

const xThreadCache = new Map();
let xLastPathname = '';
function xResetCacheOnRouteChange() {
  try {
    const p = String((typeof location !== 'undefined' && location.pathname) || '');
    if (p && xLastPathname && p !== xLastPathname) {
      xThreadCache.clear();
    }
    if (p) xLastPathname = p;
  } catch (_) {}
}

function extractXArticle(ad) {
  try {
    if (!ad || !ad.articleViewSel) return null;
    const view = document.querySelector(ad.articleViewSel);
    if (!view) return null;
    const titleEl = (ad.articleTitleSel && document.querySelector(ad.articleTitleSel)) || view.querySelector('h1');
    const title = String((titleEl && titleEl.textContent) || document.title || 'X Article').trim();
    const blocks = [];
    const seen = new Set();
    const nodes = view.querySelectorAll('h1, h2, h3, p, blockquote, li, [data-block="true"]');
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.closest('[data-rv], .rv-reader-overlay, nav, button')) continue;
      if (n.querySelector('p, blockquote, li, [data-block="true"]')) continue;
      const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt === title || seen.has(txt)) continue;
      const tagName = n.tagName;
      const isHead = tagName === 'H2' || tagName === 'H3';
      if (txt.length < (isHead ? 4 : 15)) continue;
      seen.add(txt);
      blocks.push({ tag: isHead ? tagName.toLowerCase() : (tagName === 'BLOCKQUOTE' ? 'blockquote' : 'p'), text: txt });
    }
    if (!blocks.length) return null;
    const mUrl = /^\/([A-Za-z0-9_]+)/.exec((typeof location !== 'undefined' && location.pathname) || '');
    const byline = mUrl && mUrl[1] !== 'home' ? ('@' + mUrl[1] + ' · X Article') : 'X Article';
    return { title, byline, blocks, isArticle: true };
  } catch (_) {
    return null;
  }
}
function xExtractTweetInfo(art, ad) {
  try {
    const links = art.querySelectorAll('a[href^="/"]');
    let handle = '';
    let statusId = '';
    for (let i = 0; i < links.length; i++) {
      const href = links[i].getAttribute('href') || '';
      const ms = /\/status\/(\d+)/.exec(href);
      if (ms && !statusId) statusId = ms[1];
      const m = /^\/([A-Za-z0-9_]{1,20})$/.exec(href);
      if (!handle && m && m[1] !== 'home' && m[1] !== 'explore' && m[1] !== 'notifications') handle = '@' + m[1];
    }
    const txtEl = art.querySelector(ad.textSel);
    const text = txtEl ? String(txtEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (!text) return null;
    const timeEl = art.querySelector('time');
    const timeText = timeEl ? String(timeEl.textContent || '').trim() : '';
    const qtEl = art.querySelector('[data-testid="quoteTweet"] div[data-testid="tweetText"]');
    const qtText = qtEl && qtEl !== txtEl ? String(qtEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    const key = statusId || ((handle || '') + '|' + text.slice(0, 80));
    return { key, id: statusId, author: handle, time: timeText, text, quote: qtText };
  } catch (_) { return null; }
}
function xRememberTweet(art, ad) {
  const info = xExtractTweetInfo(art, ad);
  if (!info || !info.text) return;
  if (xThreadCache.size >= 120 && !xThreadCache.has(info.key)) {
    xThreadCache.delete(xThreadCache.keys().next().value);
  }
  if (!xThreadCache.has(info.key)) xThreadCache.set(info.key, info);
}

function extractXThread(anchorTweetEl) {
  try {
    xResetCacheOnRouteChange();
    const ad = activeSocialAdapter();
    if (!ad) return null;
    const tweets = Array.prototype.slice.call(document.querySelectorAll(ad.tweetSel));
    if (!tweets.length && !xThreadCache.size) return null;
    const getHandle = function (art) {
      const links = art.querySelectorAll('a[href^="/"]');
      for (let i = 0; i < links.length; i++) {
        const href = links[i].getAttribute('href') || '';
        const m = /^\/([A-Za-z0-9_]{1,20})$/.exec(href);
        if (m && m[1] !== 'home' && m[1] !== 'explore' && m[1] !== 'notifications') return '@' + m[1];
      }
      return '';
    };
    let targetAuthor = anchorTweetEl ? getHandle(anchorTweetEl) : '';
    if (!targetAuthor) {
      const mUrl = /^\/([A-Za-z0-9_]+)/.exec(location.pathname || '');
      if (mUrl && mUrl[1] !== 'home') targetAuthor = '@' + mUrl[1];
      else if (tweets.length) targetAuthor = getHandle(tweets[0]);
    }
    const posts = [];
    const seen = new Set();
    // First emit accumulated virtual-scroll tweets matching author
    xThreadCache.forEach(function (cachedPost) {
      if (targetAuthor && cachedPost.author && cachedPost.author.toLowerCase() !== targetAuthor.toLowerCase()) return;
      if (!cachedPost.text || seen.has(cachedPost.text)) return;
      seen.add(cachedPost.text);
      posts.push({
        author: cachedPost.author || targetAuthor || 'Author',
        time: cachedPost.time || '',
        text: cachedPost.text,
        quote: cachedPost.quote || '',
      });
    });
    // Merge currently mounted DOM tweets
    for (let i = 0; i < tweets.length; i++) {
      const art = tweets[i];
      xRememberTweet(art, ad);
      const handle = getHandle(art);
      if (targetAuthor && handle && handle.toLowerCase() !== targetAuthor.toLowerCase()) continue;
      const txtEl = art.querySelector(ad.textSel);
      const text = txtEl ? String(txtEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const timeEl = art.querySelector('time');
      const timeText = timeEl ? String(timeEl.textContent || '').trim() : '';
      const qtEl = art.querySelector('[data-testid="quoteTweet"] div[data-testid="tweetText"]');
      const qtText = qtEl && qtEl !== txtEl ? String(qtEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      posts.push({ author: handle || targetAuthor || 'Author', time: timeText, text: text, quote: qtText });
    }
    if (!posts.length) return null;
    const title = (targetAuthor ? targetAuthor + ' Thread' : 'X Thread') + '（' + posts.length + ' 条）';
    const blocks = [];
    for (let i = 0; i < posts.length; i++) {
      blocks.push({ tag: 'p', text: posts[i].text, meta: posts[i].author + (posts[i].time ? ' · ' + posts[i].time : ''), quote: posts[i].quote });
    }
    return { title: title, byline: targetAuthor || 'X / Twitter', blocks: blocks, isThread: true, posts: posts };
  } catch (_) { return null; }
}

function extractReadableArticle() {
  const socialAd = activeSocialAdapter();
  if (socialAd) {
    const xArt = extractXArticle(socialAd);
    if (xArt && xArt.blocks && xArt.blocks.length) return xArt;
    const th = extractXThread(null);
    if (th && th.blocks && th.blocks.length) return th;
  }
  const pdfParas = document.querySelectorAll('.rv-pdf-paras .rv-pdf-para');
  if (pdfParas && pdfParas.length) {
    const title = (document.title || 'PDF 阅读').replace(/\s*·\s*新闻取词生词本$/, '').trim();
    const blocks = [];
    for (let i = 0; i < pdfParas.length; i++) {
      const txt = String(pdfParas[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (txt.length >= 25) blocks.push({ tag: 'p', text: txt });
    }
    return { title: title, byline: 'PDF 文档', blocks: blocks };
  }

  const artAd = activeArticleAdapter();
  const titleEl = document.querySelector('article h1, main h1, h1');
  const title = ((titleEl && titleEl.textContent) || document.title || '').trim();
  const byEl = document.querySelector('[rel="author"], .byline, [itemprop="author"], time');
  const byline = byEl ? String(byEl.textContent || '').trim().slice(0, 120) : '';
  const paywalled = !!(artAd && artAd.paywallSel && document.querySelector(artAd.paywallSel));

  let root = artAd && artAd.bodySel ? document.querySelector(artAd.bodySel) : null;
  if (!root) {
    root = document.querySelector(
      'article, [role="main"] article, main article, [itemprop="articleBody"], .article-body, .story-body, main, [role="main"]'
    );
  }
  if (!root) {
    let best = document.body;
    let bestScore = 0;
    const cands = document.querySelectorAll('article, main, section, div');
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      if (!c || c.closest('[data-rv], .rv-reader-overlay, nav, header, footer, aside')) continue;
      const ps = c.querySelectorAll('p');
      let len = 0;
      for (let j = 0; j < ps.length; j++) {
        const tLen = (ps[j].textContent || '').trim().length;
        if (tLen >= 30 && rvLinkDensity(ps[j]) <= 0.45) len += tLen;
      }
      const score = len * (1 - Math.min(0.8, rvLinkDensity(c)));
      if (score > bestScore) { bestScore = score; best = c; }
    }
    root = best || document.body;
  }

  const blocks = [];
  const seen = new Set();
  const skipSel = '[data-rv], .rv-reader-overlay, nav, footer, aside, form, .rv-para-zh' + (artAd && artAd.skipSel ? ', ' + artAd.skipSel : '');
  const nodes = root ? root.querySelectorAll('h2, h3, p, blockquote, li, figure, figcaption, table') : [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.closest(skipSel)) continue;
    if (n.tagName === 'FIGURE') {
      const img = n.querySelector('img');
      const capEl = n.querySelector('figcaption');
      const capTxt = capEl ? String(capEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      const rawSrc = img ? (img.currentSrc || img.getAttribute('src') || '') : '';
      const safeImg = /^(?:https?:|blob:|data:image\/)/i.test(rawSrc) ? rawSrc : '';
      const alt = img ? String(img.getAttribute('alt') || '').trim() : '';
      if (safeImg || capTxt.length >= 12) {
        const figKey = (safeImg || '') + '|' + capTxt;
        if (!seen.has(figKey)) {
          seen.add(figKey);
          if (capTxt) seen.add(capTxt);
          blocks.push({ tag: 'figure', imgSrc: safeImg, imgAlt: alt, text: capTxt });
        }
      }
      continue;
    }
    if (n.tagName === 'FIGCAPTION' && n.closest('figure')) continue;
    if (n.tagName === 'TABLE') {
      if (n.closest('table') !== n) continue;
      const tblTxt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
      if (tblTxt.length >= 12 && !seen.has(tblTxt)) {
        seen.add(tblTxt);
        const rows = Array.prototype.slice.call(n.querySelectorAll('tr')).slice(0, 30).map(function (tr) {
          return Array.prototype.slice.call(tr.querySelectorAll('th, td')).map(function (cell) {
            return { header: cell.tagName === 'TH', text: String(cell.textContent || '').replace(/\s+/g, ' ').trim() };
          });
        });
        if (rows.length) blocks.push({ tag: 'table', text: tblTxt, rows: rows });
      }
      continue;
    }
    if (n.tagName !== 'FIGCAPTION' && n.closest('table')) continue;
    if (n.querySelector('p, blockquote, li, table')) continue;
    const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
    const isHead = n.tagName === 'H2' || n.tagName === 'H3';
    if (txt.length < (isHead ? 4 : (n.tagName === 'FIGCAPTION' ? 12 : 20))) continue;
    if (!isHead && rvLinkDensity(n) > 0.48) continue;
    if (seen.has(txt)) continue;
    seen.add(txt);
    blocks.push({ tag: n.tagName.toLowerCase(), text: txt });
  }
  return { title, byline, blocks, paywalled };
}

const RV_BIONIC_STOP = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from',
  'had', 'has', 'have', 'he', 'her', 'his', 'in', 'into', 'is', 'it', 'its',
  'not', 'of', 'on', 'or', 'our', 'out', 'she', 'so', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'was',
  'we', 'were', 'what', 'when', 'which', 'who', 'will', 'with', 'you', 'your',
]);

function rvFormatReaderBlockHtml(rawText, useBionic, useChunk) {
  const s = String(rawText || '');
  if (!useBionic && !useChunk) return escapeHtml(s);
  const applyBionicToText = function (part) {
    if (!useBionic) return escapeHtml(part);
    return part.replace(/[A-Za-z][A-Za-z'\u2019-]*/g, function (w) {
      if (w.length <= 3 && RV_BIONIC_STOP.has(w.toLowerCase())) return escapeHtml(w);
      if (RV_BIONIC_STOP.has(w.toLowerCase())) return escapeHtml(w);
      if (w.length <= 2) return '<span class="rv-bionic-b">' + escapeHtml(w.slice(0, 1)) + '</span>' + escapeHtml(w.slice(1));
      const cut = Math.max(1, Math.ceil(w.length * 0.42));
      return '<span class="rv-bionic-b">' + escapeHtml(w.slice(0, cut)) + '</span>' + escapeHtml(w.slice(cut));
    });
  };
  if (!useChunk) return applyBionicToText(s);
  // Light syntactic chunking: highlight parentheticals, quotes, and leading clause/prep boundaries
  const tokenRe = /(\([^)]{3,160}\)|"[^"]{4,220}"|\u201c[^\u201d]{4,220}\u201d|\b(?:although|because|however|meanwhile|moreover|therefore|whereas|while|despite|since|unless|which|that|who|where|when)\b)/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRe.exec(s))) {
    if (m.index > last) out += applyBionicToText(s.slice(last, m.index));
    const tok = m[0];
    if (tok.charAt(0) === '(') out += '<span class="rv-chunk-paren">' + applyBionicToText(tok) + '</span>';
    else if (tok.charAt(0) === '"' || tok.charAt(0) === '\u201c') out += '<span class="rv-chunk-quote">' + applyBionicToText(tok) + '</span>';
    else out += '<span class="rv-chunk-prep">' + applyBionicToText(tok) + '</span>';
    last = tokenRe.lastIndex;
  }
  if (last < s.length) out += applyBionicToText(s.slice(last));
  return out;
}

function rvReaderApplyTextModes() {
  if (!rvReader.articleEl) return;
  const els = rvReader.articleEl.querySelectorAll('[data-rv-raw]');
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    const raw = el.getAttribute('data-rv-raw') || '';
    if (!rvReader.bionic && !rvReader.chunk) el.textContent = raw;
    else el.innerHTML = rvFormatReaderBlockHtml(raw, rvReader.bionic, rvReader.chunk);
  }
  const bb = rvReader.overlay && rvReader.overlay.querySelector('#rv-reader-bionic');
  const cb = rvReader.overlay && rvReader.overlay.querySelector('#rv-reader-chunk');
  if (bb) bb.classList.toggle('rv-on', !!rvReader.bionic);
  if (cb) cb.classList.toggle('rv-on', !!rvReader.chunk);
}

async function rvReaderLoadBrief(blocks, title) {
  try {
    if (!rvReader.overlay || !rvReader.articleEl || !ctxAlive()) return;
    let box = rvReader.articleEl.querySelector('#rv-reader-brief-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'rv-reader-brief-box';
      box.className = 'rv-reader-brief';
      const by = rvReader.articleEl.querySelector('.rv-reader-byline');
      const h1 = rvReader.articleEl.querySelector('h1');
      const anchor = by || h1;
      if (anchor) anchor.insertAdjacentElement('afterend', box);
      else rvReader.articleEl.prepend(box);
    }
    box.textContent = '正在生成阅读简报与生词密度…';
    const text = (blocks || []).map(function (b) { return b.text || ''; }).join('\n').slice(0, 12000);
    const res = await chrome.runtime.sendMessage({
      type: 'PRE_READ_BRIEF',
      title: title || rvReader.title || document.title || '',
      url: location.href,
      text: text,
      domain: detectContentDomain(),
    }).catch(function () { return null; });
    if (!rvReader.open || !box.isConnected) return;
    if (!res || !res.ok) {
      box.textContent = '暂未生成简报（可在设置页检查词典或启用 LLM）';
      return;
    }
    const br = res.brief || res;
    const stats = br.stats || {};
    const level = br.cefr || br.level || br.grade || 'B2-C1';
    const totalWords = stats.totalTokens != null ? stats.totalTokens : (br.totalWords != null ? br.totalWords : 0);
    const uniqueWords = stats.uniqueWords != null ? stats.uniqueWords : (br.uniqueWords != null ? br.uniqueWords : totalWords);
    const savedCount = stats.savedInText != null ? stats.savedInText : (br.savedCount != null ? br.savedCount : null);
    const density = br.unknownRate != null
      ? ('生词率 ' + Math.round(Number(br.unknownRate) * 100) + '%')
      : (totalWords ? (totalWords + ' 词 / ' + uniqueWords + ' 不重复' + (savedCount != null ? ' · 已藏 ' + savedCount : '')) : '');
    const summary = br.summary || br.overview || '';
    const rawTerms = Array.isArray(br.keyTerms) ? br.keyTerms : (Array.isArray(br.terms) ? br.terms : (Array.isArray(br.hardWords) ? br.hardWords : []));
    const finHits = Array.isArray(br.finHits) ? br.finHits : (Array.isArray(br.financeTerms) ? br.financeTerms : []);
    const terms = rawTerms.concat(finHits);
    box.innerHTML =
      '<div class="rv-reader-brief-hd">' +
        '<span>读前简报</span>' +
        '<span class="rv-reader-brief-badge">' + escapeHtml(String(level)) + '</span>' +
        (density ? '<span class="rv-reader-brief-badge">' + escapeHtml(String(density)) + '</span>' : '') +
      '</div>' +
      (summary ? '<div>' + escapeHtml(summary) + '</div>' : '') +
      (terms.length ? '<div class="rv-reader-brief-terms">' + terms.slice(0, 12).map(function (t) {
        const w = typeof t === 'string' ? t : (t.word || t.w || '');
        const m = typeof t === 'object' && t ? (t.meaning || t.zh || '') : '';
        return '<button type="button" class="rv-reader-brief-chip" data-w="' + escapeAttr(w) + '" title="' + escapeAttr(m) + '">' + escapeHtml(w) + (m ? ' · ' + escapeHtml(m.slice(0, 16)) : '') + '</button>';
      }).join('') + '</div>' : '');
  } catch (_) {}
}

function rvReaderOpen(customData) {
  if (rvReader.open) rvReaderClose();
  if (!document.body) return;
  const data = customData || extractReadableArticle();
  if (systemPrefersDark() && rvReader.theme === 'paper') rvReader.theme = 'dark';
  const ov = document.createElement('div');
  ov.className = 'rv-reader-overlay';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-label', '纯净精读模式');
  ov.innerHTML =
    '<div class="rv-reader-bar">' +
      '<span class="rv-reader-bar-title">' + escapeHtml(data.title || '纯净精读') + '</span>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-fdown" title="减小字号">A-</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-fup" title="增大字号">A+</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-width" title="切换栏宽">标准</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-theme" title="切换配色">羊皮纸</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-bionic" title="仿生阅读加粗（首音节聚焦）">仿生</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-chunk" title="句法意群微着色">句法</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-brief" title="生成读前词汇/难度简报">简报</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-para" title="段落双语翻译">段译</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-accent" title="切换朗读口音（默认/美音/英音）">' + escapeHtml(RV_READER_ACCENT_LABELS[rvReader.ttsAccent] || '默认音') + '</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-tts" title="逐段朗读全文（高亮进度）">🔊 朗读</button>' +
      '<button type="button" class="rv-reader-tbtn" id="rv-reader-close" title="退出精读 (Esc)">退出</button>' +
    '</div>' +
    '<div class="rv-reader-scroll">' +
      '<article class="rv-reader-article">' +
        '<h1>' + escapeHtml(data.title || 'Article') + '</h1>' +
        (data.byline ? '<div class="rv-reader-byline">' + escapeHtml(data.byline) + (data.paywalled ? ' · 检测到付费墙截断（仅显示当前可见正文）' : '') + '</div>' : (data.paywalled ? '<div class="rv-reader-byline">检测到付费墙截断（仅显示当前可见正文）</div>' : '')) +
      '</article>' +
    '</div>';
  const art = ov.querySelector('.rv-reader-article');
  for (let i = 0; i < data.blocks.length; i++) {
    const b = data.blocks[i];
    if (data.isThread) {
      const card = document.createElement('div');
      card.className = 'rv-thread-post';
      if (b.meta) {
        const metaEl = document.createElement('div');
        metaEl.className = 'rv-thread-meta';
        metaEl.textContent = b.meta;
        card.appendChild(metaEl);
      }
      const p = document.createElement('p');
      p.setAttribute('data-rv-raw', b.text);
      p.textContent = b.text;
      card.appendChild(p);
      if (b.quote) {
        const qt = document.createElement('blockquote');
        qt.className = 'rv-thread-qt';
        qt.setAttribute('data-rv-raw', b.quote);
        qt.textContent = b.quote;
        card.appendChild(qt);
      }
      art.appendChild(card);
    } else if (b.tag === 'table' && Array.isArray(b.rows)) {
      const tbl = document.createElement('table');
      for (let r = 0; r < b.rows.length; r++) {
        const tr = document.createElement('tr');
        for (let c = 0; c < b.rows[r].length; c++) {
          const cell = b.rows[r][c];
          const td = document.createElement(cell.header ? 'th' : 'td');
          td.textContent = cell.text;
          tr.appendChild(td);
        }
        tbl.appendChild(tr);
      }
      art.appendChild(tbl);
    } else if (b.tag === 'figure') {
      const fig = document.createElement('figure');
      if (b.imgSrc) {
        const im = document.createElement('img');
        im.src = b.imgSrc;
        im.alt = b.imgAlt || '';
        im.loading = 'lazy';
        fig.appendChild(im);
      }
      if (b.text) {
        const cap = document.createElement('figcaption');
        cap.setAttribute('data-rv-raw', b.text);
        cap.textContent = b.text;
        fig.appendChild(cap);
      }
      art.appendChild(fig);
    } else if (b.tag === 'figcaption') {
      const fig = document.createElement('figure');
      const cap = document.createElement('figcaption');
      cap.setAttribute('data-rv-raw', b.text);
      cap.textContent = b.text;
      fig.appendChild(cap);
      art.appendChild(fig);
    } else {
      const el = document.createElement(b.tag);
      el.setAttribute('data-rv-raw', b.text);
      el.textContent = b.text;
      art.appendChild(el);
    }
  }
  ov.addEventListener('click', function (e) {
    const chip = e.target && e.target.closest ? e.target.closest('.rv-reader-brief-chip') : null;
    if (chip) {
      e.stopPropagation();
      const w = chip.getAttribute('data-w') || '';
      if (w) S.hooks.lookupAndShow(w, '', chip.getBoundingClientRect(), 'word').catch(function () {});
      return;
    }
    const btn = e.target && e.target.closest ? e.target.closest('.rv-reader-tbtn') : null;
    if (!btn) return;
    e.stopPropagation();
    if (btn.id === 'rv-reader-close') rvReaderClose();
    else if (btn.id === 'rv-reader-fdown') { rvReader.fontSize = Math.max(14, rvReader.fontSize - 2); rvReaderApplyStyle(); }
    else if (btn.id === 'rv-reader-fup') { rvReader.fontSize = Math.min(28, rvReader.fontSize + 2); rvReaderApplyStyle(); }
    else if (btn.id === 'rv-reader-width') { rvReader.widthIdx = (rvReader.widthIdx + 1) % RV_READER_WIDTHS.length; rvReaderApplyStyle(); }
    else if (btn.id === 'rv-reader-theme') {
      const idx = (RV_READER_THEMES.indexOf(rvReader.theme) + 1) % RV_READER_THEMES.length;
      rvReader.theme = RV_READER_THEMES[idx];
      rvReaderApplyStyle();
    } else if (btn.id === 'rv-reader-bionic') {
      rvReader.bionic = !rvReader.bionic;
      rvReaderApplyTextModes();
    } else if (btn.id === 'rv-reader-chunk') {
      rvReader.chunk = !rvReader.chunk;
      rvReaderApplyTextModes();
    } else if (btn.id === 'rv-reader-brief') {
      rvReaderLoadBrief(data.blocks, data.title);
    } else if (btn.id === 'rv-reader-para') {
      S.hooks.paraToggle();
    } else if (btn.id === 'rv-reader-accent') {
      const idx = (RV_READER_ACCENTS.indexOf(rvReader.ttsAccent) + 1) % RV_READER_ACCENTS.length;
      rvReader.ttsAccent = RV_READER_ACCENTS[idx];
      btn.textContent = RV_READER_ACCENT_LABELS[rvReader.ttsAccent] || '默认音';
    } else if (btn.id === 'rv-reader-tts') {
      rvReaderTtsToggle();
    }
  });
  document.body.appendChild(ov);
  rvReader.overlay = ov;
  rvReader.articleEl = art;
  rvReader.open = true;
  rvReader.blocks = data.blocks.length;
  rvReader.title = data.title;
  rvReader.rawBlocks = data.blocks;
  rvReaderApplyStyle();
  rvReaderApplyTextModes();
  rvReaderBtnState();
  if (S.hlState && S.hlState.enabled) { try { S.hooks.hlScan(); } catch (_) {} }
  if (S.paraState && S.paraState.on) { try { S.hooks.paraCollect(); } catch (_) {} }
}

let rvReaderTtsRun = { active: false, gen: 0 };
function clearReaderKaraoke() {
  try {
    if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete('rv-tts-word');
  } catch (_) {}
  try {
    if (rvReader.articleEl) {
      rvReader.articleEl.querySelectorAll('.rv-karaoke-word').forEach((sp) => {
        const p = sp.parentNode;
        if (!p) return;
        p.replaceChild(document.createTextNode(sp.textContent || ''), sp);
        p.normalize();
      });
    }
  } catch (_) {}
}
function rvReaderTtsStop() {
  rvReaderTtsRun.active = false;
  rvReaderTtsRun.gen++;
  clearReaderKaraoke();
  try { S.hooks.ttsStop(); } catch (_) {}
  if (rvReader.articleEl) {
    rvReader.articleEl.querySelectorAll('.rv-reader-reading').forEach((el) => el.classList.remove('rv-reader-reading'));
  }
  const btn = rvReader.overlay && rvReader.overlay.querySelector('#rv-reader-tts');
  if (btn) { btn.classList.remove('rv-on'); btn.textContent = '🔊 朗读'; }
}
function rvReaderTtsToggle() {
  if (rvReaderTtsRun.active) { rvReaderTtsStop(); return; }
  if (!rvReader.open || !rvReader.articleEl) return;
  const paras = Array.prototype.slice.call(rvReader.articleEl.querySelectorAll('[data-rv-raw]'));
  if (!paras.length) return;
  rvReaderTtsRun.active = true;
  const gen = ++rvReaderTtsRun.gen;
  const btn = rvReader.overlay && rvReader.overlay.querySelector('#rv-reader-tts');
  if (btn) { btn.classList.add('rv-on'); btn.textContent = '⏹ 停止'; }
  const speakIdx = function (idx) {
    if (!rvReaderTtsRun.active || gen !== rvReaderTtsRun.gen || !rvReader.open) { rvReaderTtsStop(); return; }
    if (idx >= paras.length) { rvReaderTtsStop(); return; }
    const el = paras[idx];
    clearReaderKaraoke();
    rvReader.articleEl.querySelectorAll('.rv-reader-reading').forEach((n) => n.classList.remove('rv-reader-reading'));
    el.classList.add('rv-reader-reading');
    try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) {}
    const txt = String(el.getAttribute('data-rv-raw') || el.textContent || '').trim();
    if (!txt) { speakIdx(idx + 1); return; }

    const cursorObj = { pos: 0 };
    const rate = Math.min(2, Math.max(0.6, Number(settings.ttsRate) || 1));
    const accent = rvReader.ttsAccent || '';
    const effectiveVoice = accent === 'uk'
      ? 'en-GB-SoniaNeural'
      : (accent === 'us' ? 'en-US-JennyNeural' : (settings && settings.edgeTtsVoice));

    // Prefetch next paragraph audio so paragraph-to-paragraph playback has zero pause
    try {
      if (settings.ttsEngine !== 'system' && ctxAlive() && idx + 1 < paras.length) {
        const nextEl = paras[idx + 1];
        const nextTxt = String((nextEl && (nextEl.getAttribute('data-rv-raw') || nextEl.textContent)) || '').trim();
        if (nextTxt) {
          chrome.runtime.sendMessage({
            type: 'EDGE_TTS_PREFETCH',
            text: nextTxt,
            voice: effectiveVoice,
            accent: accent || undefined,
            rate,
          }).catch(function () {});
        }
      }
    } catch (_) {}

    const onWord = function (_wbIdx, wb) {
      if (!rvReaderTtsRun.active || gen !== rvReaderTtsRun.gen || !wb || !wb.text) return;
      try {
        const finder = S.hooks.findWordRangeInContainer;
        const range = typeof finder === 'function' ? finder(el, wb.text, cursorObj) : null;
        if (!range) return;
        if (typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && CSS.highlights) {
          CSS.highlights.set('rv-tts-word', new Highlight(range));
        } else {
          el.querySelectorAll('.rv-karaoke-word').forEach((sp) => {
            const p = sp.parentNode;
            if (!p) return;
            p.replaceChild(document.createTextNode(sp.textContent || ''), sp);
            p.normalize();
          });
          const mk = document.createElement('mark');
          mk.className = 'rv-karaoke-word';
          range.surroundContents(mk);
        }
      } catch (_) {}
    };

    const fallbackSpeech = function () {
      if (!rvReaderTtsRun.active || gen !== rvReaderTtsRun.gen || !rvReader.open) return;
      if (typeof speechSynthesis === 'undefined') { rvReaderTtsStop(); return; }
      const u = new SpeechSynthesisUtterance(txt);
      let v = S.hooks.pickTtsVoice();
      if (accent === 'uk' || accent === 'us') {
        const wantLang = accent === 'uk' ? /^en[-_]GB/i : /^en[-_]US/i;
        const matchV = speechSynthesis.getVoices().find((x) => x && wantLang.test(x.lang));
        if (matchV) v = matchV;
      }
      if (v) u.voice = v;
      u.lang = (v && v.lang) || (accent === 'uk' ? 'en-GB' : 'en-US');
      u.rate = rate;
      u.onend = function () { if (gen === rvReaderTtsRun.gen && rvReaderTtsRun.active) speakIdx(idx + 1); };
      u.onerror = function () { if (gen === rvReaderTtsRun.gen && rvReaderTtsRun.active) speakIdx(idx + 1); };
      try { speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (_) { rvReaderTtsStop(); }
    };

    if (typeof S.hooks.playEdgeTtsWithFallback === 'function') {
      S.hooks.playEdgeTtsWithFallback({
        text: txt,
        voice: effectiveVoice,
        accent: accent || undefined,
        rate,
        isCancelled: () => !rvReaderTtsRun.active || gen !== rvReaderTtsRun.gen || !rvReader.open,
        onBoundary: onWord,
        onEnd: () => {
          clearReaderKaraoke();
          if (gen === rvReaderTtsRun.gen && rvReaderTtsRun.active) speakIdx(idx + 1);
        },
        onFallback: fallbackSpeech,
      }).catch(fallbackSpeech);
    } else {
      fallbackSpeech();
    }
  };
  speakIdx(0);
}

let xAdapterWired = false;
function initXTwitterAdapter() {
  if (xAdapterWired || !activeSocialAdapter()) return;
  xAdapterWired = true;
  try {
    ensureSlangDict();
    const attachTweetBar = function (txtEl) {
      try {
        if (!txtEl || !txtEl.parentNode || txtEl.closest('[data-rv], .rv-reader-overlay')) return;
        const artParent = txtEl.closest('article[data-testid="tweet"]');
        const ad = activeSocialAdapter();
        if (artParent && ad) xRememberTweet(artParent, ad);
        if (txtEl.nextElementSibling && txtEl.nextElementSibling.classList && txtEl.nextElementSibling.classList.contains('rv-x-bar')) return;
        const t = S.hooks.paraTextOf(txtEl);
        if (!t || t.length < 10) return;
        const bar = document.createElement('div');
        bar.className = 'rv-x-bar';
        bar.setAttribute('data-rv-xbar', '1');
        bar.innerHTML =
          '<button type="button" class="rv-x-pill rv-x-gloss">译</button>' +
          '<button type="button" class="rv-x-pill rv-x-thread">精读 Thread</button>';
        bar.addEventListener('click', async function (e) {
          e.preventDefault();
          e.stopPropagation();
          const isThread = e.target && e.target.closest && e.target.closest('.rv-x-thread');
          if (isThread) {
            const tweetArt = txtEl.closest('article[data-testid="tweet"]');
            const th = extractXThread(tweetArt);
            if (th) rvReaderOpen(th);
            return;
          }
          const existZh = bar.nextElementSibling && bar.nextElementSibling.classList && bar.nextElementSibling.classList.contains('rv-para-zh')
            ? bar.nextElementSibling : null;
          if (existZh) { existZh.remove(); return; }
          const zhBox = document.createElement('div');
          zhBox.className = 'rv-para-zh rv-para-zh-loading';
          zhBox.classList.toggle('rv-dark', systemPrefersDark());
          zhBox.textContent = '翻译中…';
          bar.insertAdjacentElement('afterend', zhBox);
          let ctx = '';
          try {
            const art = txtEl.closest('article[data-testid="tweet"]');
            const qt = art && art.querySelector('[data-testid="quoteTweet"] div[data-testid="tweetText"]');
            if (qt && qt !== txtEl) ctx = S.hooks.paraTextOf(qt);
          } catch (_) {}
          const res = await chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: t, context: ctx || undefined, domain: 'social' }).catch(function () { return null; });
          if (res && res.text) {
            zhBox.classList.remove('rv-para-zh-loading');
            zhBox.textContent = res.text;
          } else {
            zhBox.classList.remove('rv-para-zh-loading');
            zhBox.classList.add('rv-para-zh-fail');
            zhBox.textContent = '（推文翻译失败）';
          }
        });
        txtEl.insertAdjacentElement('afterend', bar);
      } catch (_) {}
    };
    const scanTweetRoots = function (roots) {
      const ad = activeSocialAdapter();
      if (!ad) return;
      if (!roots || !roots.length) {
        document.querySelectorAll(ad.textSel).forEach(attachTweetBar);
        return;
      }
      for (let i = 0; i < roots.length; i++) {
        const r = roots[i];
        if (!r || !r.isConnected || r.nodeType !== 1) continue;
        if (r.matches && r.matches(ad.textSel)) attachTweetBar(r);
        else if (r.querySelectorAll) r.querySelectorAll(ad.textSel).forEach(attachTweetBar);
      }
    };
    scanTweetRoots(null);
    xResetCacheOnRouteChange();
    let xTimer = null;
    const pendingTweetRoots = new Set();
    let xObsTarget = document.querySelector('main') || document.body;
    const ensureXObserverBound = function () {
      const mEl = document.querySelector('main');
      const desired = (mEl && mEl.isConnected) ? mEl : document.body;
      if (!desired) return;
      if (!xObsTarget || !xObsTarget.isConnected || (xObsTarget === document.body && desired !== document.body)) {
        try { mo.disconnect(); mo.observe(desired, { childList: true, subtree: true }); xObsTarget = desired; } catch (_) {}
        scanTweetRoots(null);
      }
    };
    const mo = new MutationObserver(function (muts) {
      xResetCacheOnRouteChange();
      ensureXObserverBound();
      for (let i = 0; i < muts.length; i++) {
        const added = muts[i].addedNodes || [];
        for (let j = 0; j < added.length; j++) {
          if (added[j] && added[j].nodeType === 1) pendingTweetRoots.add(added[j]);
        }
      }
      if (!pendingTweetRoots.size || xTimer) return;
      xTimer = setTimeout(function () {
        xTimer = null;
        const batch = Array.from(pendingTweetRoots);
        pendingTweetRoots.clear();
        scanTweetRoots(batch);
      }, 280);
    });
    if (xObsTarget) mo.observe(xObsTarget, { childList: true, subtree: true });
    // Watch document.body root replacement & SPA navigation so detached <main> auto-rebinds
    const bodyMo = new MutationObserver(function () {
      xResetCacheOnRouteChange();
      if (!xObsTarget || !xObsTarget.isConnected) ensureXObserverBound();
    });
    if (document.body) bodyMo.observe(document.body, { childList: true });
    window.addEventListener('popstate', function () {
      xResetCacheOnRouteChange();
      setTimeout(ensureXObserverBound, 150);
    });
  } catch (_) {}
}

function rvReaderClose() {
  if (!rvReader.open) return;
  rvReaderTtsStop();
  try { if (rvReader.overlay && rvReader.overlay.parentNode) rvReader.overlay.parentNode.removeChild(rvReader.overlay); } catch (_) {}
  rvReader.overlay = null;
  rvReader.articleEl = null;
  rvReader.open = false;
  rvReaderBtnState();
}

function rvReaderToggle() {
  if (siteBlocked()) return;
  if (rvReader.open) rvReaderClose();
  else rvReaderOpen();
}

// —— R15 阅读时长统计（backlog #11，content 侧测量；backlog 方案 B：不经 SW）——
// 测量：心跳法。标签页可见（document.visibilityState==='visible'）且未最小化时累计停留
// 时长：每 tickMs（生产 30000）若仍可见则结算上一段记入当日该 host；visibilitychange→
// hidden 立即结算上一段（防切走丢秒，hidden 时段天然不入账）；pagehide 前把不足一个
// 心跳的尾段结算（尾段 ≥tailMin 秒才记，防抖噪声）。
// 边界：仅顶层框架计时（window.top===window，iframe 多层注入不重复计时）；同一 host
// 多标签页各自计时，storage 读-改-写（写前重读合并本 host 增量）天然合并。
// 设置：readStatsEnabled（默认 true）——GET_SETTINGS 初值 + SETTINGS_UPDATED 广播；
// false 时完全停用心跳并清掉本次会话未落盘尾段。
// 存储契约（侧栏「今日阅读分钟」由主控读同一键展示）：

S.rvReader = rvReader;

export {
  rvReader,
  RV_READER_WIDTHS,
  rvReaderBtnState,
  rvReaderSyncParaBtn,
  rvReaderApplyStyle,
  xThreadCache,
  extractXThread,
  extractReadableArticle,
  rvFormatReaderBlockHtml,
  rvReaderOpen,
  rvReaderTtsToggle,
  initXTwitterAdapter,
  rvReaderClose,
  rvReaderToggle,
};
