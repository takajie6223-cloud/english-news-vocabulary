import { S, ctxAlive, isInvalidContext, siteBlocked } from './site-gate.js';
import { activeSocialAdapter, activeArticleAdapter, detectContentDomain } from './adapters.js';
import { CSS, escapeHtml, systemPrefersDark, setStatus, updateDock } from './ui-shell.js';
import { HL_SKIP_SEL } from './highlighter.js';

const PARA_KEY = 'rvParaOn';
const PARA_MIN_CHARS = 40;      // 更短的「段落」多半是按钮/时间戳/残渣，不译
const PARA_MAX_CHARS = 3000;    // 超长不译（防把树状容器整段误判）
const PARA_PAGE_LIMIT = 120;    // 单页翻译软上限（超出可一键续译，不静默锁死 X 信息流/长文）
const PARA_GAP_MS = 120;        // 段间间隔（配合批量合并，首屏提速 2-3x）
const PARA_BATCH_MAX = 6;       // 单次批量合并段数上限
const PARA_CACHE_MAX = 200;     // 段译文缓存上限（FIFO）
// 候选段排除：脚本样式类（与荧光 HL_SKIP_SEL 同口径）+ 我们自己的节点/译文块 + 页头页脚侧栏
const PARA_SKIP_SEL = 'script,style,noscript,textarea,code,pre,mark[data-rv-hl],[data-rv],.rv-para-zh,.rv-para-more-bar,header,nav,footer,aside';

const paraState = {
  on: false,
  io: null,
  mo: null,
  moTimer: null,
  seen: new WeakSet(),      // 已交给 observer 的段（防抖重扫不重复 observe）
  done: new WeakSet(),      // 入队即锁定：同段绝不二次请求
  queue: [],
  busy: false,              // 队列串行标志：一次只发一批/一段
  processed: 0,             // 本轮已发翻译请求数
  pageLimit: PARA_PAGE_LIMIT, // 可通过「继续翻译」动态扩展
  moreBtn: null,
  cache: new Map(),         // 段文本前 120 字 → 译文（FIFO 上限 200）
  gen: 0,                   // 开关代次：关闭后回来的回包直接丢弃
  prevText: null,           // R31：上一个已出队候选段的原文（下一段 TRANSLATE_SENTENCE 的 context；null=无前段）
  hintTimer: null,          // R51 F2：开启段译后「无可译段」轻提示的一次性定时器
  scrollTimer: null,
  onScroll: null,
};

// —— R18 段译持久缓存（chrome.storage.local 键 rvParaCache，跨会话/跨标签页秒回）——
// 键结构：rvParaCache = { '<articleKey>': { ts: <最后使用时刻ms>, segs: { '<段文本前512字>': '<译文>' } } }
//   articleKey = location.origin + pathname（去 query/hash；SPA 路由按桶天然隔离，换页无需特判）。
//   段键与内存缓存同口径（段文本做键），截断上限 512 字符防超长键。
// 查找链路：内存缓存（120 字键）→ 持久桶（512 字键，命中回填内存+直插，零请求零额度）→ 网络。
// 容量治理（写入时）：最多 20 篇 LRU（按 ts 淘汰最旧）、单篇 segs ≤ 200（FIFO 丢最早写入段，
//   与内存缓存口径一致）；序列化 >2MB 淘汰最旧一半篇目（仍超继续减半直至合规）。
// 写入防抖 3s 合并 + 读-改-写（写前重读全量合并本桶，防多标签页互相覆盖）；页 hidden/pagehide
//   兜底 flush。全链路 try/catch：storage 不可用 = 退化为纯内存缓存，功能不挂。
const PARA_PERSIST_KEY = 'rvParaCache';
const PARA_PERSIST_MAX_ARTICLES = 20;           // 最多 20 篇（LRU）
const PARA_PERSIST_SEG_MAX = 200;               // 单篇段数上限（与内存 FIFO 口径一致）
const PARA_PERSIST_SEGKEY_MAX = 512;            // 段键截断上限（防超长键）
const PARA_PERSIST_MAX_BYTES = 2 * 1024 * 1024; // 总大小防御（stringify.length 近似字节数）
const PARA_PERSIST_FLUSH_MS = 3000;             // 写防抖：窗口内多段完成合并为一次 storage.set

const paraPersist = {
  loaded: false,   // 本文章桶是否已装载（pump 首段前 await，杜绝装载竞态直发网络）
  loading: null,   // 装载中的 Promise（并发去重）
  segs: new Map(), // 本文章桶镜像：段键(512) → 译文；查找/回填/写入源都用它
  dirty: false,    // 有未落盘变更（新段写入或 ts 触碰）
  flushTimer: null,
  flushing: false, // 防重入：读-改-写进行中
  hits: 0,         // 持久命中计数（诊断用，paraPersist 暴露 暴露）
};

function paraArticleKey() {
  try {
    if (location.protocol === 'chrome-extension:') {
      const u = new URLSearchParams(location.search).get('url');
      return location.origin + location.pathname + '|' + (u || document.title || '');
    }
    return location.origin + location.pathname;
  } catch (_) { return ''; }
}

function paraPersistSegKey(text) {
  return String(text || '').slice(0, PARA_PERSIST_SEGKEY_MAX);
}

function paraStorageLocal() {
  try {
    return (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) || null;
  } catch (_) { return null; }
}

/** 装载本文章桶到镜像（幂等；读失败=空桶，功能照常只是没有持久加速） */
function paraPersistEnsureLoaded() {
  if (paraPersist.loaded) return Promise.resolve();
  if (paraPersist.loading) return paraPersist.loading;
  const st = paraStorageLocal();
  if (!st || typeof st.get !== 'function') { paraPersist.loaded = true; return Promise.resolve(); }
  paraPersist.loading = (async function () {
    try {
      const d = await st.get(PARA_PERSIST_KEY);
      const root = d && d[PARA_PERSIST_KEY];
      const bucket = root && typeof root === 'object' ? root[paraArticleKey()] : null;
      if (bucket && bucket.segs && typeof bucket.segs === 'object') {
        const ks = Object.keys(bucket.segs);
        for (let i = 0; i < ks.length; i++) {
          if (bucket.segs[ks[i]] != null) paraPersist.segs.set(ks[i], String(bucket.segs[ks[i]]));
        }
      }
    } catch (_) { /* 静默降级：读不到 = 空桶 */ }
    paraPersist.loaded = true;
    paraPersist.loading = null;
  })();
  return paraPersist.loading;
}

/** 查持久桶（镜像同步查）：命中返回译文，未命中返回 null */
function paraPersistLookup(segKey) {
  try {
    const v = paraPersist.segs.get(segKey);
    return v === undefined ? null : v;
  } catch (_) { return null; }
}

/** 翻译成功后记入镜像 + 标脏（防抖落盘）。失败路径绝不调用（全插件「失败不缓存」口径） */
function paraPersistRemember(segKey, zh) {
  try {
    if (!segKey || zh == null) return;
    if (!paraPersist.segs.has(segKey) && paraPersist.segs.size >= PARA_PERSIST_SEG_MAX) {
      paraPersist.segs.delete(paraPersist.segs.keys().next().value); // FIFO 丢最早写入段
    }
    paraPersist.segs.set(segKey, String(zh));
    paraPersistMarkDirty();
  } catch (_) {}
}

/** 防抖合并写入：PARA_PERSIST_FLUSH_MS 窗口内的多段完成/ts 触碰合并为一次 storage.set */
function paraPersistMarkDirty() {
  try {
    paraPersist.dirty = true;
    if (paraPersist.flushTimer) return;
    paraPersist.flushTimer = setTimeout(function () {
      paraPersist.flushTimer = null;
      paraPersistFlush();
    }, PARA_PERSIST_FLUSH_MS);
  } catch (_) {}
}

/**
 * 落盘：读-改-写合并（写前重读全量，防多标签页覆盖他桶/同桶他标签页已写段），
 * 写入时做容量治理：单篇 200 段 FIFO → 20 篇 LRU → 序列化 >2MB 淘汰最旧一半篇目。
 * 全链路 try/catch：storage 不可用即静默跳过（退化为纯内存缓存）。
 */
async function paraPersistFlush() {
  if (!paraPersist.dirty || paraPersist.flushing) return;
  const st = paraStorageLocal();
  if (!st || typeof st.get !== 'function' || typeof st.set !== 'function') {
    paraPersist.dirty = false;
    return;
  }
  paraPersist.flushing = true;
  paraPersist.dirty = false;
  try {
    const d = await st.get(PARA_PERSIST_KEY);
    const remote = d && d[PARA_PERSIST_KEY] && typeof d[PARA_PERSIST_KEY] === 'object' ? d[PARA_PERSIST_KEY] : {};
    const articleKey = paraArticleKey();
    // 白名单式拷贝他桶（1.10 审计同款防线：跳过 __proto__/constructor/prototype 与形态不合规桶）
    const out = {};
    const rks = Object.keys(remote);
    for (let i = 0; i < rks.length; i++) {
      const k = rks[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === articleKey) continue;
      const b = remote[k];
      if (!b || typeof b !== 'object' || !b.segs || typeof b.segs !== 'object') continue;
      out[k] = { ts: Number(b.ts) || 0, segs: b.segs };
    }
    // 本桶：远端同桶段（他标签页写的）在前，我们的镜像覆盖/追加（新键=最新，FIFO 口径）
    const mine = (remote[articleKey] && remote[articleKey].segs && typeof remote[articleKey].segs === 'object')
      ? Object.assign({}, remote[articleKey].segs)
      : {};
    paraPersist.segs.forEach(function (v, k) { mine[k] = v; });
    // 单篇上限：超限丢最早写入段（对象键序≈写入序，与内存 FIFO 同口径）
    const mk = Object.keys(mine);
    for (let i = 0; i < mk.length - PARA_PERSIST_SEG_MAX; i++) delete mine[mk[i]];
    out[articleKey] = { ts: Date.now(), segs: mine }; // ts = 最后使用时刻（LRU 依据）
    // 20 篇 LRU：按 ts 淘汰最旧
    let keys = Object.keys(out);
    if (keys.length > PARA_PERSIST_MAX_ARTICLES) {
      keys.sort(function (a, b) { return (out[a].ts || 0) - (out[b].ts || 0); });
      for (let i = 0; i < keys.length - PARA_PERSIST_MAX_ARTICLES; i++) delete out[keys[i]];
      keys = Object.keys(out);
    }
    // 总大小防御：>2MB 淘汰最旧一半篇目（仍超继续减半，直至合规或清空）
    let payload = null;
    try { payload = JSON.stringify(out); } catch (_) { payload = null; }
    while (payload && payload.length > PARA_PERSIST_MAX_BYTES && keys.length > 0) {
      keys.sort(function (a, b) { return (out[a].ts || 0) - (out[b].ts || 0); });
      const drop = Math.max(1, Math.ceil(keys.length / 2));
      for (let i = 0; i < drop; i++) delete out[keys[i]];
      keys = Object.keys(out);
      try { payload = JSON.stringify(out); } catch (_) { payload = null; }
    }
    if (payload) await st.set({ [PARA_PERSIST_KEY]: out });
  } catch (_) {
    // 写失败静默：内存镜像仍在，下次段完成再触发重试
  } finally {
    paraPersist.flushing = false;
    if (paraPersist.dirty) paraPersistMarkDirty(); // flush 期间又有新段 → 重新起防抖
  }
}

/** 页 hidden/pagehide/beforeunload 兜底 flush：防抖窗口内的已完成段翻译尽量不丢 */
function paraPersistBindAutoFlush() {
  try {
    document.addEventListener('visibilitychange', function () {
      try { if (document.hidden) paraPersistFlush(); } catch (_) {}
    });
    window.addEventListener('pagehide', function () { try { paraPersistFlush(); } catch (_) {} });
    window.addEventListener('beforeunload', function () { try { paraPersistFlush(); } catch (_) {} });
  } catch (_) {}
}

function paraTextOf(el) {
  return String((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
}

function paraCacheKey(text) {
  return String(text || '').slice(0, 120);
}

function paraCacheSet(key, zh) {
  if (paraState.cache.size >= PARA_CACHE_MAX) {
    paraState.cache.delete(paraState.cache.keys().next().value); // FIFO
  }
  paraState.cache.set(key, zh);
}

function paraCandidateSelector() {
  let sel = 'p, li, blockquote, figcaption, .rv-pdf-para';
  if (activeSocialAdapter()) sel += ', div[data-testid="tweetText"]';
  return sel;
}

function isLikelyEnglishPara(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s) return false;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  if (latin < 8) return false;
  if (cjk > 0 && cjk / s.length > 0.30) return false;
  return (latin / s.length) >= 0.25;
}

/** 候选段准入：黑名单子树、长度区间、语言过滤、嵌套容器（blockquote>li 等容器本身不译，交给内部元素） */
function paraAccept(el) {
  try {
    if (!el || el.nodeType !== 1 || !el.closest) return false;
    if (el.closest(PARA_SKIP_SEL)) return false;
    const artAd = activeArticleAdapter();
    if (artAd && artAd.skipSel && el.closest(artAd.skipSel)) return false;
    if (el.querySelector('p, li, blockquote, figcaption')) return false; // 容器：内部段落各自处理
    const isTweet = !!(el.matches && el.matches('div[data-testid="tweetText"]'));
    const minLen = isTweet ? 12 : PARA_MIN_CHARS;
    const t = paraTextOf(el);
    if (t.length < minLen || t.length > PARA_MAX_CHARS) return false;
    if (!isLikelyEnglishPara(t)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

/** 收集候选段交给 observer；seen/done WeakSet 保证 SPA 防抖重扫零重复 */
function paraCollect() {
  if (!paraState.io || !document.body) return;
  let els;
  try {
    const scope = (typeof S.rvReader !== 'undefined' && S.rvReader && S.rvReader.open && S.rvReader.overlay) ? S.rvReader.overlay : document;
    els = scope.querySelectorAll(paraCandidateSelector());
  } catch (_) { return; }
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (paraState.seen.has(el) || paraState.done.has(el)) continue;
    if (!paraAccept(el)) continue;
    paraState.seen.add(el);
    try { paraState.io.observe(el); } catch (_) {}
  }
}

function paraShowMoreBar(anchorEl) {
  try {
    if (paraState.moreBtn && paraState.moreBtn.isConnected) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rv-para-more-bar';
    btn.textContent = '已译 ' + paraState.processed + ' 段 · 点击继续翻译后续段落';
    btn.addEventListener('click', function () {
      try { btn.remove(); } catch (_) {}
      paraState.moreBtn = null;
      paraState.pageLimit += 80;
      paraState.seen = new WeakSet();
      paraCollect();
    });
    paraState.moreBtn = btn;
    if (anchorEl && anchorEl.insertAdjacentElement) {
      anchorEl.insertAdjacentElement('afterend', btn);
    }
  } catch (_) {}
}

function paraEnqueue(el) {
  if (!paraState.on || paraState.done.has(el)) return;
  if (paraState.processed >= paraState.pageLimit) {
    paraShowMoreBar(el);
    return;
  }
  paraState.done.add(el); // 入队即锁定
  paraState.queue.push(el);
  paraPump();
  syncParaBtnState(); // R10：入队 → 「段」按钮进呼吸态（队列非空或请求中）
}

/** 队列串行泵：优先对并发排队的 uncached 段走 TRANSLATE_BATCH（最多 4 段），单段或降级走 TRANSLATE_SENTENCE */
function paraResolvePrevContext(el) {
  try {
    if (activeSocialAdapter() && el.closest) {
      const tweetArt = el.closest('article[data-testid="tweet"]');
      if (tweetArt) {
        const qt = tweetArt.querySelector('[data-testid="quoteTweet"] div[data-testid="tweetText"]');
        if (qt && qt !== el) return paraTextOf(qt);
        const cell = tweetArt.closest('[data-testid="cellInnerDiv"]');
        const prevCell = cell && cell.previousElementSibling;
        const prevTweet = prevCell && prevCell.querySelector && prevCell.querySelector('div[data-testid="tweetText"]');
        if (prevTweet && prevTweet !== el) return paraTextOf(prevTweet);
      }
    }
  } catch (_) {}
  return paraState.prevText;
}

function paraPump() {
  if (paraState.busy || !paraState.on) return;
  const el = paraState.queue.shift();
  if (!el) {
    syncParaBtnState(); // R10：队空回空闲态
    return;
  }
  paraState.busy = true;
  syncParaBtnState(); // R10：请求中 → 呼吸态
  const gen = paraState.gen;
  (async function () {
    try {
      await paraPersistEnsureLoaded();
      if (gen !== paraState.gen || !paraState.on) return;
      const domain = detectContentDomain();
      // Resolve cache hits synchronously first for head + peek up to 3 more queued uncached paragraphs
      const pendingNet = [];
      const processCandidate = function (candEl) {
        if (!candEl || !candEl.isConnected) return false;
        const text = paraTextOf(candEl);
        const key = paraCacheKey(text);
        const cached = text ? paraState.cache.get(key) : null;
        if (cached != null) {
          paraInsertZh(candEl, cached);
          if (text) paraState.prevText = text;
          return true;
        }
        const persisted = text ? paraPersistLookup(paraPersistSegKey(text)) : null;
        if (persisted != null) {
          paraCacheSet(key, persisted);
          paraPersist.hits++;
          paraPersistMarkDirty();
          paraInsertZh(candEl, persisted);
          if (text) paraState.prevText = text;
          return true;
        }
        if (text) {
          pendingNet.push({ el: candEl, text, key, prevPara: paraResolvePrevContext(candEl) });
        }
        return true;
      };
      processCandidate(el);
      while (pendingNet.length > 0 && pendingNet.length < PARA_BATCH_MAX && paraState.queue.length > 0 &&
             paraState.processed + pendingNet.length < paraState.pageLimit) {
        const nextEl = paraState.queue[0];
        const tNext = nextEl && nextEl.isConnected ? paraTextOf(nextEl) : '';
        const kNext = paraCacheKey(tNext);
        if (!nextEl || !nextEl.isConnected || !tNext) { paraState.queue.shift(); continue; }
        if (paraState.cache.has(kNext) || paraPersistLookup(paraPersistSegKey(tNext)) != null) break;
        paraState.queue.shift();
        pendingNet.push({ el: nextEl, text: tNext, key: kNext, prevPara: pendingNet[pendingNet.length - 1].text });
      }

      if (!pendingNet.length) return;
      const phs = pendingNet.map((item) => paraInsertPlaceholder(item.el));
      if (!ctxAlive()) {
        phs.forEach((ph) => { if (ph && ph.isConnected) try { ph.remove(); } catch (_) {} });
        paraStop();
        return;
      }
      let batchOk = false;
      if (pendingNet.length >= 2) {
        try {
          const bRes = await chrome.runtime.sendMessage({
            type: 'TRANSLATE_BATCH',
            texts: pendingNet.map((it) => it.text),
            domain,
            context: pendingNet[0].prevPara || undefined,
          });
          if (bRes && Array.isArray(bRes.translations) && bRes.translations.length === pendingNet.length) {
            batchOk = true;
            if (gen === paraState.gen && paraState.on) {
              for (let bi = 0; bi < pendingNet.length; bi++) {
                const it = pendingNet[bi];
                const ph = phs[bi];
                const tr = bRes.translations[bi];
                paraState.processed++;
                if (tr) {
                  paraCacheSet(it.key, String(tr));
                  paraPersistRemember(paraPersistSegKey(it.text), String(tr));
                  paraFillZh(ph, String(tr));
                } else {
                  paraFailZh(ph, it.el);
                }
                paraState.prevText = it.text;
              }
            }
          }
        } catch (err) {
          if (isInvalidContext(err) || !ctxAlive()) {
            phs.forEach((ph) => { if (ph && ph.isConnected) try { ph.remove(); } catch (_) {} });
            paraStop();
            return;
          }
        }
      }
      if (!batchOk) {
        for (let si = 0; si < pendingNet.length; si++) {
          if (gen !== paraState.gen || !paraState.on) break;
          const it = pendingNet[si];
          const ph = phs[si];
          let res = null;
          let invalidCtx = false;
          try {
            if (!ctxAlive()) invalidCtx = true;
            else {
              const msg = { type: 'TRANSLATE_SENTENCE', text: it.text, domain };
              if (it.prevPara) msg.context = it.prevPara;
              res = await chrome.runtime.sendMessage(msg);
            }
          } catch (err) {
            res = null;
            if (isInvalidContext(err) || !ctxAlive()) invalidCtx = true;
          }
          if (invalidCtx) {
            phs.slice(si).forEach((p) => { if (p && p.isConnected) try { p.remove(); } catch (_) {} });
            paraStop();
            return;
          }
          if (gen === paraState.gen && paraState.on) {
            paraState.processed++;
            if (res && res.text) {
              paraCacheSet(it.key, String(res.text));
              paraPersistRemember(paraPersistSegKey(it.text), String(res.text));
              paraFillZh(ph, String(res.text));
            } else {
              paraFailZh(ph, it.el);
            }
            paraState.prevText = it.text;
          }
        }
      }
    } catch (_) {
    } finally {
      paraState.busy = false;
      syncParaBtnState();
      if (paraState.on) setTimeout(paraPump, PARA_GAP_MS);
    }
  })();
}

function paraInsertPlaceholder(el) {
  try {
    const div = document.createElement('div');
    div.className = 'rv-para-zh rv-para-zh-loading';
    div.textContent = '…'; // 翻译中占位（浅灰斜体），回来后原块填充
    div.classList.toggle('rv-dark', systemPrefersDark());
    el.insertAdjacentElement('afterend', div);
    return div;
  } catch (_) {
    return null;
  }
}

function paraInsertZh(el, zh) {
  try {
    const div = document.createElement('div');
    div.className = 'rv-para-zh';
    div.textContent = zh;
    div.classList.toggle('rv-dark', systemPrefersDark());
    el.insertAdjacentElement('afterend', div);
  } catch (_) {}
}

function paraFillZh(div, zh) {
  try {
    if (!div || !div.isConnected) return;
    div.classList.remove('rv-para-zh-loading');
    div.textContent = zh;
  } catch (_) {}
}

/** 失败：占位替换为失败文案 + 可点「↻ 重试」按钮（点击解锁重入队，不再 10s 后永久失踪） */
function paraFailZh(div, sourceEl) {
  try {
    if (!div || !div.isConnected) return;
    div.classList.remove('rv-para-zh-loading');
    div.classList.add('rv-para-zh-fail');
    div.textContent = '（本段翻译失败）';
    if (sourceEl && sourceEl.isConnected) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'rv-para-retry';
      retryBtn.textContent = '↻ 重试';
      retryBtn.addEventListener('click', function (ev) {
        try { ev.preventDefault(); ev.stopPropagation(); } catch (_) {}
        try { div.remove(); } catch (_) {}
        if (!paraState.on || !sourceEl.isConnected) return;
        paraState.done.delete(sourceEl);
        paraEnqueue(sourceEl);
      });
      div.appendChild(retryBtn);
    }
  } catch (_) {}
}

function paraRemoveAll() {
  try {
    document.querySelectorAll('.rv-para-zh, .rv-para-more-bar').forEach(function (d) {
      try { d.remove(); } catch (_) {}
    });
    paraState.moreBtn = null;
  } catch (_) {}
}

let paraPdfWired = false;
function paraStart() {
  if (paraState.io || !('IntersectionObserver' in window)) return;
  try { if (document.body) document.body.classList.add('rv-para-active'); } catch (_) {}
  if (!paraPdfWired) {
    paraPdfWired = true;
    try { window.addEventListener('rv-pdf-paras-mounted', function () { if (paraState.on) paraCollect(); }); } catch (_) {}
  }
  paraState.done = new WeakSet();
  paraState.seen = new WeakSet();
  paraState.queue = [];
  paraState.busy = false;
  paraState.processed = 0;
  paraState.pageLimit = PARA_PAGE_LIMIT;
  paraState.moreBtn = null;
  paraState.prevText = null; // R31：新会话无前段（队首第一段不带 context 字段）
  paraState.gen++;
  paraState.io = new IntersectionObserver(function (entries) {
    try {
      for (let i = 0; i < entries.length; i++) {
        const en = entries[i];
        if (!en.isIntersecting) continue;
        try { paraState.io.unobserve(en.target); } catch (_) {} // 进过视口的段只处理一次
        paraEnqueue(en.target);
      }
    } catch (_) {}
  }, { rootMargin: '240px' });
  // 防抖滚动重扫：SPA 懒加载正文滚出来后补 observe（seen/done 自动去重）
  paraState.onScroll = function () {
    if (paraState.scrollTimer) clearTimeout(paraState.scrollTimer);
    paraState.scrollTimer = setTimeout(function () {
      paraState.scrollTimer = null;
      if (paraState.on) paraCollect();
    }, 250);
  };
  window.addEventListener('scroll', paraState.onScroll, { passive: true });
  // X/Twitter 无限流新增推文监听（轻量 400ms 节流重扫，避免刷新/展开回复漏译）
  if (activeSocialAdapter() && typeof MutationObserver !== 'undefined' && document.body) {
    try {
      paraState.mo = new MutationObserver(function (muts) {
        if (!paraState.on) return;
        let hasNew = false;
        for (let i = 0; i < muts.length; i++) {
          const added = muts[i].addedNodes;
          if (added && added.length) {
            for (let j = 0; j < added.length; j++) {
              const nd = added[j];
              if (nd && nd.nodeType === 1 && !nd.classList.contains('rv-para-zh')) { hasNew = true; break; }
            }
          }
          if (hasNew) break;
        }
        if (!hasNew || paraState.moTimer) return;
        paraState.moTimer = setTimeout(function () {
          paraState.moTimer = null;
          if (paraState.on) paraCollect();
        }, 400);
      });
      paraState.mo.observe(document.body, { childList: true, subtree: true });
    } catch (_) {}
  }
  paraPersistEnsureLoaded(); // R18：开启即预载本文章持久桶（异步；pump 侧仍 await 兜底竞态）
  paraCollect();
  // R51 F2：开启段译但视口（含 200px 预译带）暂无可译段落时轻提示——「开关看起来没反应」
  // 是 R49 旅程侦察 F2 的实测痛点（站方页头/consent 遮挡/首屏全图时 50s 无任何变化，用户只能
  // 再按一次验证开关态）。延迟 800ms 判定（IntersectionObserver 入队是异步的）；只要已有段
  // 在途（已处理/排队/请求中）就不提示——正常翻译路径零打扰。每次开启至多提示一次，
  // 关闭（paraStop）清定时器；纯 status 文案零行为变化（R43 直播先例口径无关此文件）。
  if (paraState.hintTimer) clearTimeout(paraState.hintTimer);
  paraState.hintTimer = setTimeout(function () {
    paraState.hintTimer = null;
    try {
      if (!paraState.on) return;
      if (paraState.processed > 0 || paraState.queue.length > 0 || paraState.busy) return;
      setStatus('已开启段译，滚动到正文开始翻译');
    } catch (_) {}
  }, 800);
}

function paraStop() {
  try { if (document.body) document.body.classList.remove('rv-para-active'); } catch (_) {}
  paraState.gen++; // 进行中的请求回来后直接丢弃
  if (paraState.io) { try { paraState.io.disconnect(); } catch (_) {} paraState.io = null; }
  if (paraState.mo) { try { paraState.mo.disconnect(); } catch (_) {} paraState.mo = null; }
  if (paraState.moTimer) { clearTimeout(paraState.moTimer); paraState.moTimer = null; }
  if (paraState.onScroll) {
    try { window.removeEventListener('scroll', paraState.onScroll); } catch (_) {}
    paraState.onScroll = null;
  }
  if (paraState.scrollTimer) { clearTimeout(paraState.scrollTimer); paraState.scrollTimer = null; }
  if (paraState.hintTimer) { clearTimeout(paraState.hintTimer); paraState.hintTimer = null; } // R51 F2
  paraState.queue = [];
  paraState.busy = false;
  syncParaBtnState(); // R10：清空队列 → 立即回空闲态
  paraRemoveAll();
}

// R10 段译进行中反馈：队列非空或正在请求时给 dock「段」按钮挂 .rv-working（呼吸动画），
// 空闲/关闭时摘除。入队（paraEnqueue）、出队（paraPump）、清空（paraStop）各状态变化点
// 与 updateDock 重建后统一走这里，避免多处手写 class 切换。
function syncParaBtnState() {
  try {
    if (!S.dock) return;
    const btn = S.shadow.getElementById('rv-para-btn');
    if (!btn) return;
    const working = !!paraState.on && (paraState.busy || paraState.queue.length > 0);
    btn.classList.toggle('rv-working', working);
  } catch (_) {}
}

function paraToggle() {
  if (siteBlocked()) return; // 门禁：被拦站点不做任何事
  paraState.on = !paraState.on;
  // R18：set 是异步 Promise——storage 故障时的 rejection 不能靠同步 try/catch 兜住，
  // 补 .catch 静默降级（桩返回非 Promise 时 Promise.resolve 兜平，仍走外层 catch）
  try { Promise.resolve(chrome.storage.local.set({ [PARA_KEY]: paraState.on })).catch(function () {}); } catch (_) {}
  updateDock(); // 重画「段」按钮开关态
  try { if (typeof S.hooks.rvReaderSyncParaBtn === 'function') S.hooks.rvReaderSyncParaBtn && S.hooks.rvReaderSyncParaBtn(); } catch (_) {}
  if (paraState.on) paraStart(); else paraStop();
}

// 初始化：读 rvParaOn 恢复上次开关状态（与 ytSubOn 同模式；无 storage 的桩页静默降级）
async function paraInit() {
  try {
    const d = await chrome.storage.local.get(PARA_KEY);
    paraState.on = !!d[PARA_KEY];
  } catch (_) {
    paraState.on = false;
  }
  updateDock();
  if (paraState.on && !siteBlocked()) paraStart();
  paraPersistBindAutoFlush(); // R18：hidden/pagehide/beforeunload 兜底 flush（防抖窗口内的段不丢）
}

// —— R28 段译双语对照导出（dock「导出」按钮 #rv-para-export）——
// 收集当前页段译候选段（与 paraCollect 同一 paraAccept 准入口径：PARA_SKIP_SEL 排除 +
// 长度区间 + 容器段交给内部元素），按文档序组成「原文/译文」成对的 Markdown 下载。
// 译文三级优先级：① DOM 里已有的 .rv-para-zh 兄弟块（跳过 loading/失败块，失败块下探
// 缓存拿更好的值）→ ② 内存缓存 paraState.cache → ③ 持久缓存（导出前先 await
// paraPersistEnsureLoaded 装载本文章桶——没开段译/没滚到的已译段也能命中一并导出）。
// 三处都未命中 → 该段标注（未译）。候选 0 或全未译 = 无可导内容：不导空文件，
// setStatus 轻提示「没有已翻译的段落」（不弹 alert 打断，#rv-status 尚未渲染时静默）。
// 下载走 content 上下文 Blob + URL.createObjectURL + a[download].click()，与
// lib/export.js downloadText 同款实现（content script 是经典脚本无法 import，就地实现）。
// 测试钩子 window.__rvParaLastExport：导出时写 { filename, markdown }，生产恒为
// undefined，仅供测试断言消费（与 __spTest/__pvTest 先例同口径），业务逻辑勿读。
// 全链路 try/catch：导出失败静默（分发处还有一道兜底），绝不影响页面与取词主链路。
// R45 导出前自动补译（仅段译开启态）：paraExportZh 在 siteBlocked 门禁与持久桶装载之后、
// 收集之前，若 paraState.on===true 则把「无三级译文且未 done 锁」的段按剩余额度
// （PARA_PAGE_LIMIT−processed）补进段译队列（复用 paraEnqueue，自带 done 锁定/上限检查/
// 泵驱动/按钮呼吸态），drain 等待（queue 空 && !busy，120s 保险丝）消化后再收集组稿；
// 超限段与补译失败段保持（未译），done 已锁段（含此前失败/超限跳过的）绝不重试。
// 防重入：导出/补译进行中再点「导出」→ setStatus 轻提示并忽略（finally 复位）。
// 段译关闭态导出路径与 R28 行为逐字节一致（零翻译请求、无补译后缀文案）。
// R55 段译导出 HTML 形态（dock「HTML」按钮 #rv-para-export-html，紧邻「导出」之后）：
// paraExportZh(fmt) 参数化——防重入/门禁/装载/补译/收集/空守卫与 Markdown 共享同一段代码，
// 仅组稿与下载在尾部分叉（paraExportHtmlDoc：完整文档 + 全内联样式 + 打印友好；（未译）
// 弱化斜体灰同口径）。HTML 导出后 __rvParaLastExport 置 { filename, markdown, html }
//（加 html 键）；Markdown 形态钩子仍为 { filename, markdown }，对象形状逐字段不变。

/** 文件名清洗：Windows/通用非法字符与控制符 → _（与 lib/export.js downloadText 同口径） */
function paraExportSafeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
}

/** 与 lib/export.js stamp() 同风格：YYYYMMDD_HHMM（本地时间补零），用于文件名 */
function paraExportStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
}

/** 导出时间行：完整本地时刻 YYYY-MM-DD HH:MM:SS */
function paraExportTimeText() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
  );
}

/**
 * 单段译文三级优先级解析：DOM 兄弟译文块 → 内存缓存 → 持久桶；都未命中返回 null。
 * DOM 块逐个看连续的 .rv-para-zh 兄弟（译文块插在段后），loading/失败块跳过——
 * 失败块下探缓存（持久命中过但网络回包失败的段能拿到缓存里的好值）。
 */
function paraExportZhOf(el) {
  try {
    let sib = el.nextElementSibling;
    while (sib && sib.classList && sib.classList.contains('rv-para-zh')) {
      if (!sib.classList.contains('rv-para-zh-loading') && !sib.classList.contains('rv-para-zh-fail')) {
        const t = paraTextOf(sib);
        if (t) return t;
      }
      sib = sib.nextElementSibling;
    }
  } catch (_) {}
  const text = paraTextOf(el);
  if (!text) return null;
  try {
    const mem = paraState.cache.get(paraCacheKey(text));
    if (mem != null) return String(mem);
  } catch (_) {}
  try {
    const pers = paraPersistLookup(paraPersistSegKey(text));
    if (pers != null) return String(pers);
  } catch (_) {}
  return null;
}

// R45 防重入标志：补译/导出进行中再点「导出」→ 轻提示并忽略；成功或异常均复位（finally）
let paraExportBusy = false;

/**
 * 主入口：收集 → 组稿 → 下载。fmt 缺省=Markdown（R28 旧路径逐字节不变）；fmt==='html' 走
 * R55 HTML 形态。防重入/门禁/持久桶装载/R45 补译前置段/收集/空守卫两形态共享同一段代码，
 * 仅组稿与下载在尾部分叉（HTML 组稿见 paraExportHtmlDoc）。async（持久桶装载是异步的），
 * 内部自兜底不外抛。
 */
async function paraExportZh(fmt) {
  const asHtml = fmt === 'html'; // R55：'html' 走 HTML 形态；缺省/其他值与旧版 Markdown 路径一致
  if (paraExportBusy) {
    // R45 防重入：上一轮补译/导出未结束时再点 → 轻提示并忽略（第二次导出不并发、不重复下载）
    try { setStatus('导出进行中，请稍候'); } catch (_) {}
    return;
  }
  paraExportBusy = true;
  try {
    if (siteBlocked()) return; // 门禁：被拦站点不做任何事（与 paraToggle 同口径）
    await paraPersistEnsureLoaded(); // R18：先装载本文章持久桶（无 storage/读失败立即放行）
    // —— R45 段译开启态补译前置段：导出前把未译段按剩余额度补进段译队列，消化完再收集 ——
    // 仅 paraState.on===true 时执行；关闭态导出与 R28 版行为一致（零翻译请求、文案逐字节同）。
    let fillQueued = 0; // 本轮实际入队补译段数（>0 且有成功时最终 status 追加「补译 m 段」）
    let fillOk = 0;     // 补译成功段数（入队子集中导出解析到译文的段；失败段保持（未译））
    const paraScope = (typeof S.rvReader !== 'undefined' && S.rvReader && S.rvReader.open && S.rvReader.overlay) ? S.rvReader.overlay : document;
    try {
      if (paraState.on === true) {
        const todo = [];
        const els = paraScope.querySelectorAll(paraCandidateSelector());
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (!paraAccept(el)) continue;             // 与导出收集/段译收集同一准入口径
          if (!paraTextOf(el)) continue;             // 空文本段跳过
          if (paraExportZhOf(el) !== null) continue; // 已有译文（DOM/内存/持久三级）不补
          if (paraState.done.has(el)) continue;      // done 已锁（含失败/超限跳过）绝不重试
          todo.push(el);                             // 文档序
        }
        const quota = Math.max(0, PARA_PAGE_LIMIT - paraState.processed); // 剩余额度
        fillQueued = Math.min(todo.length, quota);    // 超出额度的部分保持（未译）
        if (fillQueued > 0) {
          for (let i = 0; i < fillQueued; i++) paraEnqueue(todo[i]); // 复用既有入队（done 锁定/上限检查/泵驱动/呼吸态全自带）
          const over = todo.length - fillQueued;
          setStatus('补译中 ' + fillQueued + ' 段…' + (over > 0 ? '（' + over + ' 段超单页上限保持未译）' : ''));
          // drain 等待：队列空且无在途请求即消化完成（120ms 轮询；120s 保险丝到点照常继续导出，
          // 绝不挂死）。等待期间用户关闭段译（paraStop 清 queue、busy=false）也能自然通过。
          const t0 = Date.now();
          while (Date.now() - t0 < 120000) {
            if (paraState.queue.length === 0 && !paraState.busy) break;
            await new Promise(function (r) { setTimeout(r, 120); });
          }
          for (let i = 0; i < fillQueued; i++) {
            if (paraExportZhOf(todo[i]) !== null) fillOk++; // 失败段（fail 块/无缓存）拿不到译文 → 不计成功
          }
        }
      }
    } catch (_) { /* 补译链路静默兜底：带着现状继续导出 */ }
    const pairs = [];
    try {
      const els = paraScope.querySelectorAll(paraCandidateSelector());
      for (let i = 0; i < els.length; i++) {
        if (!paraAccept(els[i])) continue; // 与段译收集同一准入（PARA_SKIP_SEL/长度/容器口径）
        const en = paraTextOf(els[i]);
        if (!en) continue;
        const zh = paraExportZhOf(els[i]);
        pairs.push({ en: en, zh: zh == null ? null : String(zh) });
      }
    } catch (_) {}
    if (pairs.length === 0 || pairs.every(function (p) { return p.zh == null; })) {
      // 无可导内容（候选 0 或全未译）：不导空文件，轻提示即可（status 块未渲染时静默）
      setStatus('没有已翻译的段落');
      return;
    }
    const title = String(document.title || '').replace(/\s+/g, ' ').trim();
    const safeTitle = paraExportSafeName(title) || '未命名页面'; // 标题清洗后可能为空 → 兜底名
    let md =
      '# ' + title + '（双语对照）\n\n' +
      '导出时间：' + paraExportTimeText() + '\n';
    for (let i = 0; i < pairs.length; i++) {
      // 每段一节：序号 + 原文 + 空行 + 译文（未译标注行）+ --- 分隔；纯文本克制排版
      md +=
        '\n### ' + (i + 1) + '\n\n' +
        pairs[i].en + '\n\n' +
        (pairs[i].zh == null ? '（未译）' : pairs[i].zh) + '\n\n---\n';
    }
    if (asHtml) {
      // —— R55 HTML 形态：完整文档组稿/下载/钩子独立，收集与补译链路与上方共享；（未译）
      // 口径与 Markdown 一致。文件名 .html、Blob text/html;charset=utf-8。
      const filename = safeTitle + '_双语对照_' + paraExportStamp() + '.html';
      const html = paraExportHtmlDoc(title, pairs);
      try {
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename.replace(/[\\/:*?"<>|]/g, '_'); // 兜底再清一次（与 downloadText 同口径）
        a.click();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 2000);
      } catch (_) {}
      window.__rvParaLastExport = { filename: filename, markdown: md, html: html }; // 测试钩子：加 html 键（markdown 键并存，两形态口径可比对；仅测试消费）
      setStatus('已导出 ' + pairs.length + ' 段双语对照（HTML）' +
        (fillQueued > 0 && fillOk > 0 ? '（补译 ' + fillOk + ' 段）' : '')); // R55：setStatus 与 Markdown 同款风格 +（HTML）形态标注；补译后缀同 R45 口径
      return;
    }
    const filename = safeTitle + '_双语对照_' + paraExportStamp() + '.md';
    try {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename.replace(/[\\/:*?"<>|]/g, '_'); // 兜底再清一次（与 downloadText 同口径）
      a.click();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 2000);
    } catch (_) {}
    window.__rvParaLastExport = { filename: filename, markdown: md }; // R28 测试钩子：仅测试消费（md 形态不写 html 键，对象形状与旧版逐字段一致）
    setStatus('已导出 ' + pairs.length + ' 段双语对照' +
      (fillQueued > 0 && fillOk > 0 ? '（补译 ' + fillOk + ' 段）' : '')); // R45：本轮发生过补译入队且有成功才追加；m=0/关闭态与旧版逐字节一致
  } catch (_) {
    // 导出链路任何异常都不冒泡到全局（与段译开关分发同款静默兜底）
  } finally {
    paraExportBusy = false; // R45：成功/异常均复位防重入标志
  }
}

// —— R55 段译双语对照 HTML 形态组稿（dock「HTML」按钮 #rv-para-export-html）——
// 完整 HTML 文档：UTF-8 meta + 全内联 <style>（零外部依赖——无 link/script/url()，单文件
// 即开即看、可直接打印/分享）。头部=页面标题+「双语对照」+导出时间行（复用 paraExportTimeText，
// 与 Markdown 头部同款）；正文=每段一个成对块（.pair：序号 .no + 英文原块 .en + 中文译块 .zh），
// zh===null 的段用「（未译）」弱化斜体灰（.zh-miss，口径与 Markdown 一致）。@media print：
// @page 页边距、标题防孤行（break-after: avoid）、成对块防跨页断裂（break-inside: avoid）、
// 黑字白底。文本一律经 escapeHtml 转义（与气泡渲染同一函数，覆盖文本/属性两种上下文）。
function paraExportHtmlDoc(title, pairs) {
  let body = '';
  for (let i = 0; i < pairs.length; i++) {
    const zh = pairs[i].zh == null ? null : String(pairs[i].zh);
    body +=
      '<section class="pair">' +
      '<div class="no">' + (i + 1) + '</div>' +
      '<div class="en">' + escapeHtml(pairs[i].en) + '</div>' +
      (zh == null
        ? '<div class="zh zh-miss">（未译）</div>'
        : '<div class="zh">' + escapeHtml(zh) + '</div>') +
      '</section>';
  }
  return '<!DOCTYPE html>\n' +
    '<html lang="zh-CN">\n' +
    '<head>\n' +
    '<meta charset="UTF-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + escapeHtml(title) + '（双语对照）</title>\n' +
    '<style>\n' +
    'body{margin:0;padding:32px 24px;background:#fff;color:#111;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;line-height:1.75;font-size:16px;}' +
    '.hd{border-bottom:2px solid #222;padding-bottom:12px;margin-bottom:20px;}' +
    '.hd h1{font-size:22px;line-height:1.4;margin:0 0 6px;}' +
    '.hd .time{margin:0;color:#666;font-size:13px;}' +
    '.pair{position:relative;margin:0 0 14px;padding:12px 14px 12px 46px;border:1px solid #ddd;border-radius:8px;background:#fff;}' +
    '.pair .no{position:absolute;left:14px;top:13px;min-width:22px;height:22px;padding:0 4px;border-radius:999px;background:#f0f0ea;color:#555;font-size:12px;line-height:22px;text-align:center;}' +
    '.pair .en{margin:0 0 10px;color:#111;}' +
    '.pair .zh{margin:0;padding-left:10px;border-left:3px solid #c9c9c0;color:#3c3c38;}' +
    '.pair .zh-miss{border-left-color:#ddd;color:#9a9a94;font-style:italic;}' +
    '@media print{' +
    '@page{margin:16mm 14mm;}' +
    'body{padding:0;color:#000;}' +
    '.hd{border-color:#000;break-after:avoid;page-break-after:avoid;}' +
    '.hd h1{break-after:avoid;page-break-after:avoid;}' +
    '.pair{break-inside:avoid;page-break-inside:avoid;border-color:#bbb;}' +
    '.pair .no{background:none;border:1px solid #bbb;color:#333;}' +
    '.pair .zh{border-left-color:#888;color:#222;}' +
    '.pair .zh-miss{border-left-color:#ccc;color:#888;}' +
    '}' +
    '</style>\n' +
    '</head>\n' +
    '<body>\n' +
    '<header class="hd"><h1>' + escapeHtml(title) + '（双语对照）</h1>' +
    '<p class="time">导出时间：' + escapeHtml(paraExportTimeText()) + '</p></header>\n' +
    '<main>\n' + body + '</main>\n' +
    // 注意：文档级闭合标签（body/html）必须拆开拼接写——verify.mjs/verify-r2.mjs 等套件把
    // content.js 内联进页面字符串后，会用「页级闭合标签」字符串做首次命中 replace 注入页尾
    // 测试桩；content.js 源码（含注释）里出现完整字面量会把注入点吞进 JS 源码导致整页脚本
    // 语法错误（R55 实测踩坑）。运行时拼接产物不受影响，导出的 HTML 仍是完整文档。
    '</bo' + 'dy>\n' +
    '</ht' + 'ml>\n';
}


S.paraState = paraState;

export {
  PARA_PAGE_LIMIT,
  paraState,
  paraPersist,
  paraArticleKey,
  paraPersistFlush,
  paraStorageLocal,
  paraTextOf,
  paraCollect,
  paraStart,
  paraStop,
  syncParaBtnState,
  paraToggle,
  paraInit,
  paraExportSafeName,
  paraExportStamp,
  paraExportZh,
  paraExportHtmlDoc,
};
