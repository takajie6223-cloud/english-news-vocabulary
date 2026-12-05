import { S, settings, ctxAlive, hintError, siteBlocked } from './site-gate.js';
import { CAPTION_HOST_ROWS, activeCaptionSel, detectContentDomain, isTwitchSite, isXSite, ytIsWatch, ensureSlangDict, lookupSlangSync } from './adapters.js';
import { escapeHtml, escapeAttr, ensureUi, applyThemeClass, setStatus, updateDock, systemPrefersDark } from './ui-shell.js';
import { wordFromShadowRoot } from './hit-test.js';

// —— YouTube/通用 HTML5 视频站 双语字幕（1.5.0，R14 通用化）——
// 播放器右下角「译」开关：开启后监测字幕变化，把当前字幕整行送 SW 翻译
// （走 Google ∥ clients5 竞速链路），中译文显示在原字幕下方的独立浮层。
// 浮层 pointer-events:none，不挡原字幕的单击取词；译文按行缓存防重复请求。
// R14：YouTube 专属 DOM（.html5-video-player/.ytp-* 选择器）抽到 ytSub.site/ytSub.row
// 可配置钩子——YouTube 走原路径一字不破，bilibili/TED/vimeo 等 host 表命中站同款体验。
const YT_SUB_KEY = 'ytSubOn';
const YT_ZH_STORE_KEY = 'rvSubZhCacheV1';
const YT_SUB_UI_PREFS_KEY = 'rvYtSubUiPrefs';
const YT_CACHE_MAX = 1200;
const YT_ZH_STORE_MAX_VIDEOS = 15;
const YT_ZH_STORE_MAX_PAIRS = 600;
const ytTrackStore = new Map(); // videoId -> { tracks, activeTrackKey, cues }
const ytSubUiPrefs = { fontSize: 19, offsetBottom: 54 };
// site：站点键（'youtube' 或 CAPTION_HOST_ROWS 的 key）；row：对应行（YouTube 为 null，
// 字幕/播放器选择器走原 .ytp-*/.html5-video-player 路径）；playerEl：解析到的播放器容器
//（译文浮层定位父级，通用站「译」开关贴其右下角）
const ytSub = {
  on: false, overlay: null, lastKey: '',
  cache: new Map(), busy: false, pending: '', mo: null, timer: null,
  site: null, row: null, playerEl: null,
  // R50 F4 无字幕反馈：一次性定时器句柄 + 开启时刻的 video 基准（换 video 检测用）
  hintTimer: null, hintVideo: null,
  // R97 content③：最近一次字幕翻译失败记录（text+时刻）——失败行过 YT_FAIL_RETRY_MS 窗放行重查
  lastFail: null,
  prefetchGen: 0,
  prefetchRunning: false,
  zhFlushTimer: null,
  zhDirtyVid: '',
};

function ytCurrentVideoId() {
  try {
    const u = new URL(String(location.href || ''));
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = /^\/(?:shorts|live|embed)\/([^/?#]+)/i.exec(u.pathname || '');
    if (m) return m[1];
  } catch (_) {}
  return '';
}

function ytCacheVideoKey() {
  const vid = ytCurrentVideoId();
  if (vid) return 'yt:' + vid;
  try {
    const u = new URL(String(location.href || ''));
    return (u.hostname || '') + (u.pathname || '');
  } catch (_) {
    return '';
  }
}

function ytShadowActive() {
  return !!(ytIsWatch() && ytSub.on && settings.ytDualOverlay !== false && rvSub.extractedCues.length > 0);
}

function ytRestoreNativeCC() {
  try {
    const nativeCC = document.querySelector('.ytp-caption-window-container');
    if (nativeCC && nativeCC.style.opacity === '0') nativeCC.style.opacity = '';
  } catch (_) {}
}

function ytCacheSet(en, zh) {
  if (!en || !zh) return;
  if (ytSub.cache.size >= YT_CACHE_MAX && !ytSub.cache.has(en)) {
    ytSub.cache.delete(ytSub.cache.keys().next().value);
  }
  ytSub.cache.set(en, zh);
  const vk = ytCacheVideoKey();
  if (vk) {
    ytSub.zhDirtyVid = vk;
    ytScheduleZhFlush();
  }
}

function ytScheduleZhFlush() {
  if (ytSub.zhFlushTimer) return;
  ytSub.zhFlushTimer = setTimeout(function () {
    ytSub.zhFlushTimer = null;
    ytFlushVideoCacheNow();
  }, 1500);
}

async function ytFlushVideoCacheNow() {
  try {
    const vk = ytSub.zhDirtyVid || ytCacheVideoKey();
    if (!vk) return;
    const st = rvSubStorageLocal();
    if (!st || typeof st.get !== 'function' || typeof st.set !== 'function') return;
    const pairs = {};
    let count = 0;
    const cues = rvSub.extractedCues;
    if (cues && cues.length) {
      for (let i = 0; i < cues.length && count < YT_ZH_STORE_MAX_PAIRS; i++) {
        const en = cues[i] && cues[i].text;
        const zh = en && ytSub.cache.get(en);
        if (en && zh) { pairs[en] = zh; count++; }
      }
    } else {
      ytSub.cache.forEach(function (zh, en) {
        if (count < YT_ZH_STORE_MAX_PAIRS && en && zh) { pairs[en] = zh; count++; }
      });
    }
    if (!count) return;
    const raw = await st.get(YT_ZH_STORE_KEY).catch(function () { return null; });
    const store = (raw && raw[YT_ZH_STORE_KEY] && typeof raw[YT_ZH_STORE_KEY] === 'object')
      ? raw[YT_ZH_STORE_KEY]
      : { order: [], byVid: {} };
    const order = Array.isArray(store.order) ? store.order.filter(function (k) { return k !== vk; }) : [];
    const byVid = (store.byVid && typeof store.byVid === 'object') ? store.byVid : {};
    order.push(vk);
    byVid[vk] = { ts: Date.now(), pairs: pairs };
    while (order.length > YT_ZH_STORE_MAX_VIDEOS) {
      const oldest = order.shift();
      if (oldest) delete byVid[oldest];
    }
    await Promise.resolve(st.set({ [YT_ZH_STORE_KEY]: { order: order, byVid: byVid } })).catch(function () {});
  } catch (_) {}
}

async function ytHydrateVideoCache(vk) {
  try {
    const key = vk || ytCacheVideoKey();
    if (!key) return 0;
    const st = rvSubStorageLocal();
    if (!st || typeof st.get !== 'function') return 0;
    const raw = await st.get(YT_ZH_STORE_KEY).catch(function () { return null; });
    const store = raw && raw[YT_ZH_STORE_KEY];
    const rec = store && store.byVid && store.byVid[key];
    const pairs = rec && rec.pairs;
    if (!pairs || typeof pairs !== 'object') return 0;
    let loaded = 0;
    for (const en of Object.keys(pairs)) {
      const zh = pairs[en];
      if (en && typeof zh === 'string' && zh && !ytSub.cache.has(en)) {
        if (ytSub.cache.size >= YT_CACHE_MAX) ytSub.cache.delete(ytSub.cache.keys().next().value);
        ytSub.cache.set(en, zh);
        loaded++;
      }
    }
    if (loaded) {
      if (ytShadowActive()) ytSyncShadowSub();
      if (rvSub.open) rvSubPatchZhInDom();
    }
    return loaded;
  } catch (_) {
    return 0;
  }
}

async function ytPrefetchSubtitles(centerIdx) {
  try {
    if (!ytSub.on || !rvSub.extractedCues.length || !ctxAlive()) return;
    const cues = rvSub.extractedCues;
    const n = cues.length;
    let center = typeof centerIdx === 'number' && isFinite(centerIdx) ? Math.max(0, Math.min(n - 1, Math.floor(centerIdx))) : -1;
    if (center < 0) {
      const v = findPlayableVideo();
      const tMs = v ? (Number(v.currentTime) || 0) * 1000 : 0;
      const found = rvSubFindCueIndexAt(cues, tMs);
      center = found >= 0 ? found : 0;
    }
    const gen = ++ytSub.prefetchGen;
    ytSub.prefetchRunning = true;

    // Build priority order: immediate window [center-2 .. center+18], then forward to end, then earlier cues
    const seen = new Set();
    const queue = [];
    const enqueue = function (i) {
      if (i < 0 || i >= n) return;
      const t = cues[i] && cues[i].text;
      if (!t || seen.has(t) || ytSub.cache.has(t)) return;
      seen.add(t);
      queue.push(t);
    };
    for (let i = Math.max(0, center - 2); i <= Math.min(n - 1, center + 18); i++) enqueue(i);
    for (let i = center + 19; i < n; i++) enqueue(i);
    for (let i = Math.max(0, center - 3); i >= 0; i--) enqueue(i);

    if (!queue.length) {
      ytSub.prefetchRunning = false;
      return;
    }

    const BATCH_SIZE = 18;
    const domain = detectContentDomain();
    const context = String(document.title || '').slice(0, 120);
    let failStreak = 0;

    for (let offset = 0; offset < queue.length; offset += BATCH_SIZE) {
      if (gen !== ytSub.prefetchGen || !ytSub.on || !ctxAlive()) break;
      const batch = queue.slice(offset, offset + BATCH_SIZE).filter(function (t) { return !ytSub.cache.has(t); });
      if (!batch.length) continue;
      if (offset > 0) {
        await new Promise(function (r) { setTimeout(r, 320); });
        if (gen !== ytSub.prefetchGen || !ytSub.on || !ctxAlive()) break;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'TRANSLATE_BATCH',
        texts: batch,
        domain: domain,
        context: context,
      }).catch(function () { return null; });
      if (gen !== ytSub.prefetchGen || !ytSub.on) break;
      const arr = res && Array.isArray(res.translations) ? res.translations : null;
      if (!arr) {
        failStreak++;
        if (failStreak >= 2) break;
        continue;
      }
      let filled = 0;
      for (let k = 0; k < batch.length; k++) {
        const zh = typeof arr[k] === 'string' ? arr[k].trim() : '';
        if (zh) {
          ytCacheSet(batch[k], zh);
          filled++;
        }
      }
      if (!filled) {
        failStreak++;
        if (failStreak >= 2) break;
      } else {
        failStreak = 0;
        if (ytShadowActive()) ytSyncShadowSub();
        if (rvSub.open) rvSubPatchZhInDom();
      }
    }
    if (gen === ytSub.prefetchGen) ytSub.prefetchRunning = false;
  } catch (_) {
    ytSub.prefetchRunning = false;
  }
}

// —— R14：找「最近可播放」的 <video> ——
// 从上下文元素（最近点击的字幕容器）沿祖先向上找第一个包含 video 的容器
//（字幕与 video 同属播放器容器），退回页面第一个 video。与旧实现
// `document.querySelector('video.html5-video-player video, video')` 等价：
// YouTube 字幕段本就在 .html5-video-player 内，向上第一跳即命中同一 video；
// 无上下文时从 body 向下找 = 全文第一个 video，行为不变。
function findVideoNear(fromEl) {
  try {
    let a = fromEl || document.body;
    while (a && a !== document.documentElement) {
      if (a.querySelector) {
        const v = a.querySelector('video');
        if (v) return v;
      }
      a = a.parentElement;
    }
    const vs = document.querySelectorAll('video');
    return vs.length ? vs[0] : null;
  } catch (_) {
    return null;
  }
}

// 统一入口：优先用最近字幕点击的上下文；页面无字幕点击时 = 全文第一个 video
function findPlayableVideo() {
  return findVideoNear(S.ytCaptionCtxEl || null);
}


function videoHasTextTracks() {
  try {
    const vs = document.querySelectorAll('video');
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if ((v.textTracks && v.textTracks.length > 0) || v.querySelector('track')) return true;
    }
  } catch (_) {}
  return false;
}

const HTML5_TRACK_ROW = {
  key: 'html5-track',
  re: /$^/,
  probe: '',
  sel: '.rv-html5-caption',
  player: '',
  captionText: '.rv-html5-caption',
  fontSizeSel: '.rv-html5-caption',
};

// R14：判定当前页是否字幕站点。YouTube watch/shorts/live/embed 判定；通用站要求 host 表行命中
//（hostname 或 probe 播放器容器类）且页面确有 <video>；最后回退通用 HTML5 <video><track>。
function ytSiteRow() {
  try {
    if (ytIsWatch()) return { key: 'youtube', row: null };
    if (!document.querySelector('video')) return null;
    const hn = String(location.hostname || '');
    for (const r of CAPTION_HOST_ROWS) {
      if (r.re.test(hn) || (r.probe && document.querySelector(r.probe))) return { key: r.key, row: r };
    }
    if (videoHasTextTracks()) return { key: 'html5-track', row: HTML5_TRACK_ROW };
  } catch (_) {}
  return null;
}

// R14：解析播放器容器。YouTube 维持 .html5-video-player（回归不动）；通用站用 host 行
// 的 player 选择器，缺省回退 video 的父元素，再退 body（与旧兜底一致）。
function ytFindPlayerEl() {
  try {
    if (!ytSub.site || ytSub.site === 'youtube') {
      return document.querySelector('.html5-video-player') || document.body;
    }
    if (ytSub.row && ytSub.row.player) {
      const p = document.querySelector(ytSub.row.player);
      if (p) return p;
    }
    const v = findPlayableVideo();
    return (v && v.parentElement) || document.body;
  } catch (_) {
    return document.body;
  }
}

// R14：通用站把「译」开关贴到播放器容器右下角内侧（fixed 坐标按容器矩形换算）。
// YouTube（或解析不到容器）时清除内联偏移，回到 .rv-yt-toggle 默认视口右下固定位。
function ytPlaceToggle() {
  try {
    const b = ytSub.toggleEl;
    if (!b) return;
    if (!ytSub.site || ytSub.site === 'youtube') {
      b.style.right = '';
      b.style.bottom = '';
      return;
    }
    const p = ytSub.playerEl || ytFindPlayerEl();
    if (!p || p === document.body) {
      b.style.right = '';
      b.style.bottom = '';
      return;
    }
    const r = p.getBoundingClientRect();
    if (!r || (r.width <= 0 && r.height <= 0)) return;
    b.style.right = Math.max(10, window.innerWidth - r.right + 8) + 'px';
    b.style.bottom = Math.max(10, window.innerHeight - r.bottom + 8) + 'px';
  } catch (_) {}
}

function ytBuildToggle() {
  if (!S.shadow || ytSub.toggleEl) return;
  const b = document.createElement('div');
  b.className = 'rv-yt-toggle' + (ytSub.on ? ' rv-on' : '');
  b.textContent = '译';
  b.title = '双语字幕开关：在原字幕下方显示中文（单击原字幕取词不受影响）';
  b.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    ytSub.on = !ytSub.on;
    b.classList.toggle('rv-on', ytSub.on);
    // R18：set 的 rejection 补 catch（同 paraToggle 修法）——storage 故障时不冒 unhandledrejection
    try { Promise.resolve(chrome.storage.local.set({ [YT_SUB_KEY]: ytSub.on })).catch(function () {}); } catch (_) {}
    if (ytSub.on) {
      ytStart();
      ytSubHintArm(); // R50 F4：开启成功 → 起无字幕反馈的一次性定时器（ytInit 恢复态不提示）
      if (rvSub.open) rvSubRenderSoon(); // R82：对称重渲——缓存命中行走 ytTranslateNow 直显、不经落缓存触发点，重开「译」列表开着需对齐
    } else {
      ytStop();
    }
  });
  S.shadow.appendChild(b);
  ytSub.toggleEl = b;
  // R14：通用站开关贴播放器容器右下角；YouTube 维持视口右下固定位（ytPlaceToggle 内复位）。
  // 播放器随滚动/缩放移动时跟随（capture 捕获页内滚动容器的 scroll，事件不冒泡但会下探）
  ytPlaceToggle();
  try {
    window.addEventListener('resize', ytPlaceToggle, true);
    window.addEventListener('scroll', ytPlaceToggle, true);
  } catch (_) {}
  applyThemeClass(); // 1.8 译开关创建晚于气泡：这里补挂一次深色 class
}

function ytStart() {
  try {
    ytSub.playerEl = ytFindPlayerEl(); // R14：YouTube=.html5-video-player，通用站=host 行 player 容器
    const player = ytSub.playerEl;
    if (!ytSub.overlay || !ytSub.overlay.isConnected) {
      const o = document.createElement('div');
      // R14：通用站加 .rv-yt-zh-generic（content.css 抬高 z-index，压过播放器控件条）
      o.className = 'rv-yt-zh' + (ytSub.site && ytSub.site !== 'youtube' ? ' rv-yt-zh-generic' : '');
      player.appendChild(o);
      ytSub.overlay = o;
    }
    if (!ytSub.mo) {
      ytSub.mo = new MutationObserver(ytSchedule);
      const ytCapBox = (!ytSub.site || ytSub.site === 'youtube')
        ? document.querySelector('.ytp-caption-window-container')
        : null;
      const target = (ytCapBox && ytCapBox.isConnected)
        ? ytCapBox
        : ((player && player !== document.body && player.isConnected) ? player : document.body);
      ytSub.moTarget = target;
      ytSub.mo.observe(target, { childList: true, subtree: true, characterData: true });
    }
    ytPlaceToggle();
    if (ytShadowActive()) {
      ytShowZh('');
      ytSyncShadowSub();
      ytPrefetchSubtitles();
    } else {
      ytSchedule();
      if (rvSub.extractedCues.length) ytPrefetchSubtitles();
    }
  } catch (_) {}
}

function ytStop() {
  ytSub.prefetchGen++;
  ytSub.prefetchRunning = false;
  if (ytSub.mo) { try { ytSub.mo.disconnect(); } catch (_) {} ytSub.mo = null; }
  if (ytSub.timer) { clearTimeout(ytSub.timer); ytSub.timer = null; }
  ytSubHintClear(); // R50 F4：关「译」→ 无字幕提示定时器一并清，不提示
  ytShowZh('');
  ytHideShadowOverlay();
  ytRestoreNativeCC();
  ytSub.lastKey = '';
  ytSub.lastFail = null; // R97：关「译」清失败记录，重开从零起算
  ytSub.pending = '';
  if (rvSub.open) rvSubRenderSoon(); // R82：关「译」→ 列表开着则重渲一次（行译文读 ytSub.on 三元回「—」；缓存不清，重开译仍可复用）
}

// —— R50 F4 无字幕站「译」反馈 ——
// 痛点（R49 旅程摩擦 F4）：无 CC/未登录的播放器页点「译」，开关点亮但画面毫无变化，
// 解释文案藏在逐句列表空态里——第一次用会以为功能坏了。修复：开启成功后起一次性定时器
// （YT_SUB_HINT_MS=1500ms），到点按下方口径判「有字幕行」，全空才 setStatus 轻提示：
//   「未检测到字幕（该视频可能无 CC 或需登录）」——文案即口径说明：行文本全空大概率是
//   视频没挂 CC，或站点字幕需登录后才下发。
// 字幕行可见口径（ytSubHintHasRows，任一命中即算有字幕、不提示）：
//   ① activeCaptionSel() 命中的「行级」元素文本非空（与逐句列表 rvSubCollectDomRows 同款
//     行判定：不含其它命中元素的才是行，容器壳被滤掉）；
//   ② 行缓存 ytReplayMap 非空——「译」开着时每行字幕出现即记录起点（ytNoteLineStart）；
//   ③ 累计行缓存 rvSubSeenRows 非空——逐句列表采集器入库过行（列表关了缓存仍在）。
// 清理面（清定时器不提示，提示只发一次=每次开启至多一次）：期间关「译」（ytStop 清）/
// 检测到行（ytSchedule 捕获到行文本即清 + 到点复查双保险）/换 video（到点比对开启时刻
// 基准）/页面隐藏（到点 document.hidden）。R43 直播先例遵守：不新增 host 行、不改 live
// 行为——直播页有行照旧零打扰，真无 CC 才补这一条轻提示。定时器句柄挂 ytSub 模块级。
const YT_SUB_HINT_MS = 1500;

function ytSubHintArm() {
  try {
    ytSubHintClear();
    ytSub.hintTimer = setTimeout(ytSubHintFire, YT_SUB_HINT_MS);
    ytSub.hintVideo = findPlayableVideo(); // 换 video 检测基准（开启时刻的最近可播放 video）
  } catch (_) {}
}

function ytSubHintClear() {
  try {
    if (ytSub.hintTimer) { clearTimeout(ytSub.hintTimer); ytSub.hintTimer = null; }
  } catch (_) {}
}

function ytSubHintHasRows() {
  try {
    const rows = rvSubCollectDomRows(); // ① 当前可见行（行级判定同逐句列表）
    if (rows && rows.length) return true;
    if (ytReplayMap.size > 0) return true;    // ② 行缓存：出现过行即算有字幕
    if (rvSubSeenRows.size > 0) return true;  // ③ 累计行缓存
  } catch (_) {}
  return false;
}

function ytSubHintFire() {
  ytSub.hintTimer = null; // 一次性：到点即清，提示只发一次
  try {
    if (!ytSub.on) return; // 期间已关「译」（ytStop 已清，双保险）
    if (ytSubHintHasRows()) return; // 检测到字幕行：不提示
    const v = findPlayableVideo();
    if (!v || v !== ytSub.hintVideo) return; // 换 video / video 已消失：不提示
    if (document.hidden) return; // 页面隐藏（后台标签）：不提示
    setStatus('未检测到字幕（该视频可能无 CC 或需登录）');
  } catch (_) {}
}

function ytShowZh(zh) {
  if (!ytSub.overlay) return;
  ytSub.overlay.textContent = zh || '';
  ytSub.overlay.style.display = zh ? 'block' : 'none';
  if (!zh) return;
  // 字号对齐原字幕（略小一号），随播放器设置自动跟随；
  // R14：通用站按 host 行的 fontSizeSel 找原字幕元素，YouTube 仍用 .ytp-caption-segment
  try {
    const seg = document.querySelector((ytSub.row && ytSub.row.fontSizeSel) || '.ytp-caption-segment');
    if (seg) {
      const fs = parseFloat(getComputedStyle(seg).fontSize);
      if (fs > 0) ytSub.overlay.style.fontSize = Math.round(fs * 0.92) + 'px';
    }
  } catch (_) {}
}

function ytCaptionText() {
  let t = '';
  try {
    // R14：YouTube 用原选择器；通用站按 host 行的 captionText 取整行
    const sel = (ytSub.row && ytSub.row.captionText) || '.ytp-caption-window-container .ytp-caption-segment';
    const segs = document.querySelectorAll(sel);
    segs.forEach(function (s) { t += (s.textContent || '') + ' '; });
  } catch (_) {}
  return t.replace(/\s+/g, ' ').trim();
}

// R97 content③：翻译失败行重查节流窗（ms）——平衡重试延迟与失败风暴
//（YouTube 页 DOM 常变→MutationObserver ticks 持续，失败行重查上限 1 次/3s）
const YT_FAIL_RETRY_MS = 3000;

function ytSchedule() {
  try {
    if (ytSub.mo && (!ytSub.site || ytSub.site === 'youtube')) {
      const ytCapBox = document.querySelector('.ytp-caption-window-container');
      if (ytCapBox && ytCapBox.isConnected && ytSub.moTarget !== ytCapBox) {
        ytSub.mo.disconnect();
        ytSub.moTarget = ytCapBox;
        ytSub.mo.observe(ytCapBox, { childList: true, subtree: true, characterData: true });
      }
    }
  } catch (_) {}
  if (ytSub.timer) clearTimeout(ytSub.timer);
  ytSub.timer = setTimeout(function () {
    ytSub.timer = null;
    if (!ytSub.on) return;
    // Unified pipeline: when Shadow dual overlay owns rendering, suppress duplicate legacy DOM translation & overlay
    if (ytShadowActive()) {
      ytShowZh('');
      return;
    }
    const text = ytCaptionText();
    if (!text) { ytShowZh(''); ytSub.lastKey = ''; return; }
    if (text === ytSub.lastKey) {
      // R97 content③：失败行放行重查——同文本行停留期间原口径永久短路=翻译失败本会话内
      // 不自愈（R82 挂账 content③）；改判据：仅「未失败行」保持逐字节短路，失败行过
      // YT_FAIL_RETRY_MS 窗后放行走既有链路重查（重查成功=落缓存+rvSubRenderSoon 既有
      // 触发，列表开着则「—」行自愈）。节流窗防失败风暴；重查会重记 ytNoteLineStart
      //（本句重播锚点=重查时刻，语义可接受）。成功行 lastFail=null → 短路零变化零 churn。
      if (!ytSub.lastFail || ytSub.lastFail.text !== text || Date.now() - ytSub.lastFail.at < YT_FAIL_RETRY_MS) return;
    }
    ytNoteLineStart(text); // 1.6 R3：记录该行字幕的起始播放时刻（「本句重播」跳回用）
    ytSubHintClear(); // R50 F4：期间检测到字幕行 → 清无字幕提示定时器，不提示（到点还有复查兜底）
    ytTranslateNow(text);
  }, 150);
}

async function ytTranslateNow(text) {
  if (ytSub.busy) { ytSub.pending = text; return; }
  ytSub.busy = true;
  ytSub.lastKey = text;
  try {
    let zh = ytSub.cache.get(text);
    if (zh == null) {
      const res = await chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: text, domain: detectContentDomain() }).catch(function () { return null; });
      zh = (res && res.text) || '';
      if (zh) {
        ytCacheSet(text, zh);
        if (rvSub.open) rvSubPatchZhInDom(text, zh); // 增量回填译文，零闪烁零重置滚动
      }
      // R97 content③：live 请求空回包（SW 失败/译文空）=失败——记 lastFail 供 ytSchedule
      // 过窗放行重查；成功即清（成功行回到既有永久短路，零重试零 churn）
      ytSub.lastFail = zh ? null : { text: text, at: Date.now() };
    }
    if (ytSub.on) {
      if (ytShadowActive()) {
        ytShowZh('');
        if (ytShadowSubLastText === text) ytSyncShadowSub();
      } else if (ytCaptionText() === text) {
        ytShowZh(zh);
      }
    }
  } catch (_) {
  } finally {
    ytSub.busy = false;
    if (ytSub.pending && ytSub.pending !== ytSub.lastKey) {
      const next = ytSub.pending;
      ytSub.pending = '';
      ytSub.lastKey = '';
      setTimeout(function () { if (ytSub.on) ytTranslateNow(next); }, 0);
    } else {
      ytSub.pending = '';
    }
  }
}

// —— 视频学英语三件套（1.6 R3）——
// ① 取词自动暂停：字幕区取词成功弹出气泡后暂停播放，方便跟读/记词；
// ② 本句重播 ↺：跳回该行字幕的起始播放时刻；③ 收句 ★：整行英+中存成句子卡。
// 只服务「来自字幕区」的取词（fromCaption），普通正文取词绝不触碰播放器。

// 字幕行 → 起始播放时刻（ytSchedule 捕获到换行时记录；FIFO 上限 200 条）
const ytReplayMap = new Map();
const ytCueMap = new Map(); // text -> { startMs, endMs }
const YT_REPLAY_MAX = 200;

function ytNoteCueRange(text, startMs, endMs) {
  try {
    if (!text || startMs == null || isNaN(startMs)) return;
    if (ytReplayMap.size >= YT_REPLAY_MAX && !ytReplayMap.has(text)) {
      ytReplayMap.delete(ytReplayMap.keys().next().value);
    }
    if (!ytReplayMap.has(text)) ytReplayMap.set(text, startMs / 1000);
    if (ytCueMap.size >= 600 && !ytCueMap.has(text)) {
      ytCueMap.delete(ytCueMap.keys().next().value);
    }
    ytCueMap.set(text, { startMs: Number(startMs), endMs: Number(endMs || (startMs + 3000)) });
  } catch (_) {}
}

function ytNoteLineStart(text) {
  try {
    const v = findPlayableVideo();
    if (!v || !text || ytReplayMap.has(text)) return; // 已记录的行不刷新起点
    if (ytReplayMap.size >= YT_REPLAY_MAX) ytReplayMap.delete(ytReplayMap.keys().next().value);
    ytReplayMap.set(text, v.currentTime || 0);
  } catch (_) {}
}

// 1.7 秒 → m:ss（分不补零、秒补两位）：三件套按钮 title 显示当前句起点用
function ytFmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// 1.7 当前句起点（m:ss）：优先取字幕行在 ytReplayMap 里记录的起始播放时刻，
// 缺失（双语字幕没开过/刚翻页）时回退当前播放时刻。渲染「本句重播/收句」按钮 title 用
function ytLineStartClock() {
  try {
    const line = (S.current && S.current.captionLine) || '';
    let t = (line && ytReplayMap.has(line)) ? ytReplayMap.get(line) : null;
    if (t == null || isNaN(t)) {
      const v = findPlayableVideo();
      t = (v && v.currentTime) || 0;
    }
    return ytFmtClock(t);
  } catch (_) {
    return '0:00';
  }
}

// 取词自动暂停（1.6 R3）：仅当设置开着才动手；调用方已保证气泡弹出成功
function ytPauseForLookup() {
  if (!settings.ytPauseOnLookup) return;
  try {
    const v = findPlayableVideo();
    if (v && !v.paused && typeof v.pause === 'function') {
      S.wasPlayingBeforeLookup = true;
      v.pause();
    }
  } catch (_) {}
}

// 字幕区取词统一入口（1.6 R3）：带 fromCaption/该行文本查词，
// 等气泡真正弹出（lookupAndShow 成功返回且 rv-show）才暂停播放
function ytCaptionLookup(head, sentence, rect) {
  const line = ytCaptionText();
  const cueMeta = line ? ytCueMap.get(line) : null;
  const v = findPlayableVideo();
  const vSec = cueMeta && cueMeta.startMs != null ? Math.floor(cueMeta.startMs / 1000) : (v && isFinite(v.currentTime) ? Math.floor(v.currentTime) : null);
  const eSec = cueMeta && cueMeta.endMs != null ? Math.floor(cueMeta.endMs / 1000) : null;
  S.hooks.lookupAndShow(head, sentence, rect, 'word', {
    fromCaption: true,
    captionLine: line,
    videoTimeSec: vSec,
    endTimeSec: eSec,
  })
    .then(function () {
      if (S.bubble && S.bubble.classList.contains('rv-show')) ytPauseForLookup();
    })
    .catch(function () {});
}

// ② 本句重播：跳回该行起始时刻；找不到记录（双语字幕没开过/刚翻页）就回退 6 秒
function ytReplayCurrent() {
  try {
    const v = findPlayableVideo();
    if (!v) { setStatus('未找到视频播放器', true); return; }
    const line = (S.current && S.current.captionLine) || '';
    let start = (line && ytReplayMap.has(line)) ? ytReplayMap.get(line) : null;
    if (start == null || isNaN(start)) start = Math.max(0, (v.currentTime || 0) - 6);
    try { v.currentTime = start; } catch (_) {}
    try {
      const p = v.play(); // 自动播放策略可能拒绝，吞掉 rejection
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (_) {}
    setStatus('重播本句');
  } catch (_) {
    setStatus('重播失败', true);
  }
}

// 1.7 收句 URL 带时间戳：watch 页 href 无 t 参数时追加 &t=<当前播放秒>s（URL 对象操作，
// 保留原 query），句子卡从生词本打开就能跳回视频当时的位置。已带 t 的 href 保持原样；
// URL 解析失败等异常一律静默退回原始 href
function ytFmtTwitchVodTime(sec) {
  const tot = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(tot / 3600);
  const m = Math.floor((tot % 3600) / 60);
  const s = tot % 60;
  return String(h).padStart(2, '0') + 'h' + String(m).padStart(2, '0') + 'm' + String(s).padStart(2, '0') + 's';
}

function ytUrlWithTimestamp(overrideSec) {
  try {
    const u = new URL(String(location.href || ''));
    const v = findPlayableVideo();
    const sec = overrideSec != null && isFinite(overrideSec)
      ? Math.max(0, Math.floor(Number(overrideSec)))
      : Math.max(0, Math.floor((v && v.currentTime) || 0));
    if (isTwitchSite()) {
      // Twitch VOD (/videos/<id>) uses ?t=00h02m03s; live channel stream stays without t param
      if (/^\/videos\/\d+/i.test(u.pathname || '')) {
        u.searchParams.set('t', ytFmtTwitchVodTime(sec));
      }
      return u.toString();
    }
    u.searchParams.set('t', sec + 's');
    return u.toString();
  } catch (_) {
    return String(location.href || '');
  }
}

async function ytEnsureZhBeforeSave(en) {
  if (!en) return '';
  const cached = ytSub.cache.get(en) || (S.liveCap && S.liveCap.zhMap && S.liveCap.zhMap.get(en)) || '';
  if (cached) return cached;
  if (!ytSub.on || !ctxAlive()) return '';
  try {
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: en, domain: detectContentDomain() }).catch(function () { return null; }),
      new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 1200); }),
    ]);
    const zh = res && res.text ? String(res.text).trim() : '';
    if (zh) {
      ytCacheSet(en, zh);
      if (rvSub.open) rvSubPatchZhInDom(en, zh);
    }
    return zh;
  } catch (_) {
    return '';
  }
}

// ③ 收句：英文字幕整行 + 中文译文（双语字幕行缓存）→ SAVE_WORD 句子卡
let ytSentSaving = false;
async function ytSaveSentence(btn) {
  if (!S.current || !S.current.fromCaption || ytSentSaving) return;
  const en = String(S.current.captionLine || S.current.head || '').replace(/\s+/g, ' ').trim();
  if (!en) { setStatus('没有可收录的字幕行', true); return; }
  ytSentSaving = true;
  const zh = await ytEnsureZhBeforeSave(en);
  const cueMeta = ytCueMap.get(en);
  const v = findPlayableVideo();
  const vSec = cueMeta && cueMeta.startMs != null ? Math.floor(cueMeta.startMs / 1000) : (v && isFinite(v.currentTime) ? Math.floor(v.currentTime) : null);
  const eSec = cueMeta && cueMeta.endMs != null ? Math.floor(cueMeta.endMs / 1000) : null;
  const srcInfo = S.hooks.buildSaveSourceMeta({ videoTimeSec: vSec, endTimeSec: eSec });
  const entry = {
    word: en.slice(0, 80), // 词位放整行（>80 截断可接受）
    meaning: zh,
    sentence: en.slice(0, 1000),
    title: String(document.title || '').slice(0, 300),
    url: ytUrlWithTimestamp(vSec), // SW 落库前会自行清洗；1.7 起无 t 参数时自动带 &t=<秒>s
    pos: '句',
    sourceType: srcInfo.sourceType,
    meta: srcInfo.meta,
  };
  if (vSec != null) entry.videoTimeSec = vSec;
  if (eSec != null) entry.endTimeSec = eSec;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: entry });
    if (res && res.ok) {
      if (res.created) {
        S.todayCount += 1;
        updateDock();
      }
      if (btn) {
        btn.classList.add('rv-saved', 'rv-pop');
        btn.textContent = '★ 已收';
        setTimeout(function () { btn.classList.remove('rv-pop'); }, 300);
      }
      // 1.63：瞬窗空译文收句反馈——「译」开着但译文尚未落缓存（400ms 自愈窗内）点 ★，
      // 词条先以空译文入库；不拦保存（R51 补译文场景语义保持），仅在成功反馈补去向提示。
      // 「译」关收句=有意无译文（r39 ⑥ 口径）与译文已命中态均逐字节不变——r51 A1 锁面零影响。
      setStatus(!zh && ytSub.on ? '已收进生词本（句子卡，暂无译文，重收可补）' : '已收进生词本（句子卡）');
    } else {
      setStatus((res && res.error) || '收句失败', true);
    }
  } catch (e) {
    setStatus(hintError(e).replace('查询失败', '收句失败'), true);
  } finally {
    ytSentSaving = false;
  }
}

// —— R39 字幕逐句列表（精听列表浮层）——
// dock「列」按钮（#rv-sub-list）开关右侧 dialog 浮层：把 activeCaptionSel() 命中的
// 字幕容器行集逐句列出（时间戳 + 原文两行 + 译文小字 + ★ 收句），点行跳转、当前行
// 实时高亮——服务「看视频学英语」的跳听/挑句精听工作流。数据源与 R14「译」链路同源：
//   · 行集 = activeCaptionSel() 命中且「不含其它命中元素」的行（.bpx-player-captions
//     这类字幕容器壳被过滤，内部 .bpx-player-subtitle 才是行）；行文本取 textContent 归一
//   · 时间戳 = 行缓存 ytReplayMap（双语字幕开着时每行出现即记录的起点）优先，
//     回退行 data-start/data-begin/data-time/data-seek（秒或 mm:ss / hh:mm:ss）；
//     都没有 → 时间位按序号（#n）显示、点击不跳转、不参与当前行高亮
//   · 译文列 = ytSub.cache（「译」开关的行缓存）命中才显示；未开「译」/未命中显示「—」
//   · 收句 = 与气泡「收句」（ytSaveSentence）同一消息形状 SAVE_WORD（word/sentence/
//     title/pos='句'/url），url 带 &t=<行起点>s；会话内 Set 记录 → ★ 变实心
// 开关状态不持久化（会话内即可，v1 简化）；Esc / 再点「列」 / ✕ 均可关闭；
// 无字幕行（容器空/无 video）→ 空态「未发现字幕，先播放视频或开启字幕」+ 整层可关。
// —— R40 随播放累计行（精听 II）——
// 实时字幕容器（YouTube .ytp-caption-segment / bpx 当前行）只驻留 1-2 行，纯 DOM 行集
// 场景逐句列表几乎是空的。R40 在列表开启且 video 播放中，由 timeupdate 采集器
// （与高亮同步器同一 tick 驱动）把「当前可见字幕行」首次出现即入库会话缓存
// rvSubSeenRows（行归一文本 → {start, text}），start=采集时刻 video.currentTime 向下
// 取整秒（首现时刻即该行起点的近似口径）；FIFO 上限 500 条防御；关列表解绑停采（省电），
// 换 video（isConnected 自愈重绑时发现元素变了）/换页（新实例）清空缓存。
// 列表数据源改为「DOM 行集 ∪ 会话累计行」：归一文本去重（DOM 行优先，其 start/时间
// 口径更准；DOM 行无时间口径时回退采集 start——有比没有准）；排序口径锁定：有 start
// 的按 start 升序在前，无 start 的 DOM 行按 DOM 序在后。缓存为空时（R39 纯 DOM 行集
// 场景）渲染路径逐字节不变。累计行复用 R39 全链路：点击跳转（start 可用）、当前行
// 高亮、★ 收句（url 带 &t=start）。头部追加独立 span #rv-sublist-live 采集态提示
// （「· 采集中」/空，行数计数仍走既有 #rv-sublist-count），头部读作「12 句 · 采集中」。
const rvSub = {
  open: false,
  panel: null,
  body: null,
  rows: [],             // 渲染时的行快照 [{ text, el, start, startMs, endMs, idx }]
  extractedCues: [],    // 原生字幕轨/API 提取的完整句子 [{ startMs, endMs, text }]
  extractedKey: '',     // 提取归属的视频标识
  searchQuery: '',      // 字幕搜索词
  followPlay: true,     // 跟随播放自动滚动
  loopCue: false,       // 单句循环
  abStart: -1,          // A-B 多句循环起点下标 (-1=未设置)
  abEnd: -1,            // A-B 多句循环终点下标
  abSelecting: false,   // 正在点选 A/B 区间
  shadowPause: false,   // 逐句停顿跟读
  shadowLastPaused: -1, // 已停顿过的句下标（防恢复播放瞬间再次暂停）
  lastCueIdx: -1,
  lastCueTimeMs: -1,
  speedIdx: 1,          // [0.75, 1, 1.25, 1.5]
  html5Overlay: null,   // 通用 <video><track> 字幕层
  collected: new Set(), // 会话内已收句（行文本为键）→ ★ 实心
  saving: false,
  lastSync: 0,          // timeupdate 高亮节流（500ms）
  video: null,          // 当前绑定 timeupdate 的 video
  onTU: null,
  onSeeked: null,
  onRate: null,
  seenVideo: null,      // R40：累计行缓存归属的 video（换 video 清缓存、关开列表保留）
  rowEls: new Map(),    // idx -> DOM row element（增量更新译文/高亮，零重建）
  activeRowIdx: -1,     // 当前高亮行下标（O(1) 切换）
  tracks: [],           // YouTube 可切换字幕轨列表
  activeTrackKey: '',   // 当前选中轨 key (lang:kind)
  scrollPrefetchTimer: null,
};
const RV_SUB_SPEEDS = [0.75, 1, 1.25, 1.5];
const RV_SUB_SYNC_MS = 500;
// R40 会话累计行缓存：行归一文本 → { start, text }；首现即入库、重复出现不刷新 start；
// FIFO 上限 500 条（超出丢最旧，与 ytReplayMap 同款防御）；换页=content.js 新实例自然清空
const rvSubSeenRows = new Map();
const RV_SUB_SEEN_MAX = 500;

// R185 collected 跨会话回读缓存（chrome.storage.local 键 rvCollectedRows，行归一文本数组）：
// rvSub.collected 此前纯内存 Set（R182 观察项/R164 随案转交语义观察项）——刷新/换页/跨页签回读
// 时首帧 aria/星形回「收句/☆」与生词本真值持续不符。收句成功即落盘（FIFO 上限 500 与
// RV_SUB_SEEN_MAX 同款防御口径），开列表首帧渲染前先读缓存水合 Set——首帧即真值。
// 面内边界：storage.local 全局键（句子收句=生词本全局真值同口径）；页签 B 开列表后页签 A 新收
// 的行不活同步（重开列表自愈——storage.onChanged 常驻监听违反「避免普通页面多留监听」纪律）；
// 上限淘汰=假阴性可接受（与 R18 rvParaCache 持久缓存先例同方向）。SW 零涉（content 直读
// storage.local——paraStorageLocal R18 先例）。
const RV_COLLECTED_KEY = 'rvCollectedRows';
const RV_COLLECTED_MAX = 500;

function rvSubStorageLocal() {
  try {
    return (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) || null;
  } catch (_) { return null; }
}

// 水合：读 rvCollectedRows 并入 rvSub.collected（Set add 幂等，会话内已收行不冲掉）
async function rvSubHydrateCollected() {
  const st = rvSubStorageLocal();
  if (!st || typeof st.get !== 'function') return;
  try {
    const d = await st.get(RV_COLLECTED_KEY);
    const rows = d && d[RV_COLLECTED_KEY];
    if (Array.isArray(rows)) {
      for (let i = 0; i < rows.length; i++) {
        const t = String(rows[i] || '');
        if (t) rvSub.collected.add(t);
      }
    }
  } catch (_) {}
}

// 落盘：rvSub.collected 全量快照写回（超出上限丢最旧；写失败静默——缓存缺失只回退旧失忆态）
function rvSubPersistCollected() {
  const st = rvSubStorageLocal();
  if (!st || typeof st.set !== 'function') return;
  try {
    const rows = Array.from(rvSub.collected);
    const trimmed = rows.length > RV_COLLECTED_MAX ? rows.slice(rows.length - RV_COLLECTED_MAX) : rows;
    Promise.resolve(st.set({ [RV_COLLECTED_KEY]: trimmed })).catch(function () {});
  } catch (_) {}
}

// 行 data-* 链解析：秒（3 / 3.5）或 mm:ss / hh:mm:ss；解析不出返回 null
function rvSubStartFromData(el) {
  try {
    if (!el || !el.getAttribute) return null;
    const names = ['data-start', 'data-begin', 'data-time', 'data-seek'];
    for (let i = 0; i < names.length; i++) {
      const raw = el.getAttribute(names[i]);
      const s = raw == null ? '' : String(raw).trim();
      if (!s) continue;
      if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
      const m = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(s);
      if (m) {
        if (m[3] != null) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        return Number(m[1]) * 60 + Number(m[2]);
      }
    }
  } catch (_) {}
  return null;
}

// 行起始秒：行缓存 ytReplayMap 优先，回退 data-* 链；都没有 → null
function rvSubRowStart(text, el) {
  try {
    if (text && ytReplayMap.has(text)) {
      const t = ytReplayMap.get(text);
      if (t != null && !isNaN(Number(t))) return Number(t);
    }
  } catch (_) {}
  return rvSubStartFromData(el);
}

// 行集收集（DOM 层）：activeCaptionSel() 全部命中元素里，不含其它命中元素者才是行。
// R40 拆两层：rvSubCollectDomRows 只取「当前可见字幕行」的 DOM 行集（采集器用）；
// rvSubCollectRows = 列表数据源 = DOM 行集 ∪ 会话累计行（缓存空时原样返回 DOM 行集，
// R39 渲染路径逐字节不变）
function rvSubCollectDomRows() {
  const out = [];
  try {
    const sel = activeCaptionSel();
    let els = null;
    try { els = document.querySelectorAll(sel); } catch (_) { els = null; }
    if (els) {
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        let inner = null;
        try { inner = el.querySelector(sel); } catch (_) { inner = null; }
        if (inner) continue; // 容器壳：内部命中元素才是行
        const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        out.push({ el: el, text: text });
      }
    }
  } catch (_) {}
  return out;
}

// R40 合并口径：以归一文本去重，DOM 行优先（其 start/时间口径更准；DOM 行自己没有
// 时间口径时回退该文本的采集 start——有比没有准）；累计行取缓存中 DOM 未命中的剩余行
//（el 为空，start=采集时记录的首现时刻）；排序锁定：有 start 的按 start 升序在前，
// 无 start 的 DOM 行按 DOM 序在后（回退拿到 start 的行进入升序组）
function rvSubMergeRows(domRows) {
  const byText = new Map();
  const merged = [];
  for (let i = 0; i < rvSub.extractedCues.length; i++) {
    const c = rvSub.extractedCues[i];
    if (!c || !c.text) continue;
    if (byText.has(c.text)) continue;
    const row = {
      el: null,
      text: c.text,
      start: c.startMs / 1000,
      startMs: c.startMs,
      endMs: c.endMs,
    };
    merged.push(row);
    byText.set(c.text, row);
  }
  for (let i = 0; i < domRows.length; i++) {
    const dt = domRows[i].text;
    const existing = byText.get(dt);
    const st = rvSubRowStart(dt, domRows[i].el);
    if (existing) {
      existing.el = domRows[i].el;
      if (st != null && !isNaN(Number(st)) && existing.start == null) existing.start = st;
      continue;
    }
    const cueMeta = ytCueMap.get(dt);
    const row = {
      el: domRows[i].el,
      text: dt,
      start: st,
      startMs: cueMeta ? cueMeta.startMs : (st != null ? st * 1000 : null),
      endMs: cueMeta ? cueMeta.endMs : null,
    };
    merged.push(row);
    byText.set(dt, row);
  }
  try {
    rvSubSeenRows.forEach(function (seen) {
      const dom = byText.get(seen.text);
      if (dom) {
        if (dom.start == null || isNaN(Number(dom.start))) dom.start = seen.start; // 无口径回退采集 start
        if (dom.startMs == null && seen.startMs != null) dom.startMs = seen.startMs;
        if (dom.endMs == null && seen.endMs != null) dom.endMs = seen.endMs;
        return; // DOM/提取行优先
      }
      merged.push({
        el: null,
        text: seen.text,
        start: seen.start,
        startMs: seen.startMs != null ? seen.startMs : (seen.start != null ? seen.start * 1000 : null),
        endMs: seen.endMs != null ? seen.endMs : null,
      });
    });
  } catch (_) {}
  const withStart = [];
  const noStart = [];
  for (let i = 0; i < merged.length; i++) {
    const r = merged[i];
    if (r.start != null && !isNaN(Number(r.start))) withStart.push(r); else noStart.push(r);
  }
  withStart.sort(function (a, b) { return a.start - b.start; });
  return withStart.concat(noStart);
}

function rvSubCollectRows() {
  const dom = rvSubCollectDomRows();
  if (!rvSubSeenRows.size && !rvSub.extractedCues.length) return dom; // R39 原路径：纯 DOM 行集，序与形制零变化
  return rvSubMergeRows(dom);
}

function rvSubSyncControlBtns() {
  try {
    if (!rvSub.panel) return;
    const bLoop = rvSub.panel.querySelector('#rv-sublist-loop');
    const bAb = rvSub.panel.querySelector('#rv-sublist-ab');
    const bShadow = rvSub.panel.querySelector('#rv-sublist-shadow');
    const bFollow = rvSub.panel.querySelector('#rv-sublist-follow');
    const bSpeed = rvSub.panel.querySelector('#rv-sublist-speed');
    if (bLoop) bLoop.classList.toggle('rv-on', !!rvSub.loopCue);
    if (bAb) {
      const hasAb = rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart;
      bAb.classList.toggle('rv-on', !!(rvSub.abSelecting || hasAb));
      bAb.textContent = hasAb
        ? 'A-B(' + (rvSub.abStart + 1) + '-' + (rvSub.abEnd + 1) + ')'
        : (rvSub.abSelecting ? (rvSub.abStart >= 0 ? '点B句' : '点A句') : 'A-B区间');
    }
    if (bShadow) bShadow.classList.toggle('rv-on', !!rvSub.shadowPause);
    if (bFollow) bFollow.classList.toggle('rv-on', !!rvSub.followPlay);
    if (bSpeed) bSpeed.textContent = RV_SUB_SPEEDS[rvSub.speedIdx] + 'x';
  } catch (_) {}
}

function rvSubBuild() {
  if (!S.shadow || rvSub.panel) return;
  rvSub.shadowPause = !!settings.autoPauseShadowing;
  const p = document.createElement('div');
  p.className = 'rv-sublist';
  p.id = 'rv-sublist-panel';
  p.setAttribute('role', 'dialog');
  p.setAttribute('aria-label', '字幕逐句列表');
  p.hidden = true;
  p.innerHTML =
    '<div class="rv-sublist-head">' +
      '<span class="rv-sublist-title">字幕逐句</span>' +
      '<span class="rv-sublist-count" id="rv-sublist-count"></span>' +
      '<span class="rv-sublist-live" id="rv-sublist-live"></span>' +
      '<button class="rv-sublist-close" id="rv-sublist-close" aria-label="关闭" title="关闭（Esc）">✕</button>' +
    '</div>' +
    '<div class="rv-sublist-controls">' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-loop" title="循环播放当前句（单句循环）">单句循环</button>' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-ab" title="设置多句 A-B 区间循环（点按钮后依次点 A/B 两句，再点取消）">A-B区间</button>' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-shadow" title="每句结束自动暂停跟读">逐句停顿</button>' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-speed" title="切换播放倍速">1x</button>' +
      '<button type="button" class="rv-sublist-pill rv-on" id="rv-sublist-follow" title="当前句自动滚动跟随">跟随</button>' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-export-srt" title="导出 SRT 字幕">导出SRT</button>' +
      '<button type="button" class="rv-sublist-pill" id="rv-sublist-export-md" title="导出双语对照 Markdown">双语</button>' +
    '</div>' +
    '<div class="rv-sublist-tools">' +
      '<input type="search" class="rv-sublist-search" id="rv-sublist-search" placeholder="搜索字幕内容…" aria-label="搜索字幕" />' +
      '<select class="rv-sublist-track" id="rv-sublist-track" aria-label="切换字幕轨" title="切换字幕轨道" hidden style="margin-top:4px;width:100%;font-size:11.5px;padding:3px 6px;border-radius:6px;border:1px solid rgba(128,128,128,0.28);background:transparent;color:inherit;"></select>' +
      '<div class="rv-sublist-keys" style="margin-top:4px;font-size:10.5px;opacity:0.65;line-height:1.35;">快捷键：[ / ] 上下句 · R 重播 · A/B 区间 · L 循环 · S 收句</div>' +
    '</div>' +
    '<div class="rv-sublist-body" id="rv-sublist-body"></div>';
  S.shadow.appendChild(p);
  rvSub.panel = p;
  rvSub.body = p.querySelector('#rv-sublist-body');
  const closeBtn = p.querySelector('#rv-sublist-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSubClosePanel();
    });
  }
  const loopBtn = p.querySelector('#rv-sublist-loop');
  if (loopBtn) {
    loopBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSub.loopCue = !rvSub.loopCue;
      if (rvSub.loopCue) {
        rvSub.shadowPause = false;
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.abSelecting = false;
      }
      rvSubSyncControlBtns();
      ytUpdateShadowLoopBadge();
      rvSubBindVideo();
    });
  }
  const abBtn = p.querySelector('#rv-sublist-ab');
  if (abBtn) {
    abBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart) {
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.abSelecting = false;
        setStatus('已退出 A-B 区间循环');
      } else if (rvSub.abSelecting) {
        rvSub.abSelecting = false;
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
      } else {
        rvSub.abSelecting = true;
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.loopCue = false;
        rvSub.shadowPause = false;
        setStatus('请在字幕列表中先后点击 A 起点句与 B 终点句');
      }
      rvSubSyncControlBtns();
      ytUpdateShadowLoopBadge();
      rvSubRender();
      rvSubBindVideo();
    });
  }
  const shadowBtn = p.querySelector('#rv-sublist-shadow');
  if (shadowBtn) {
    shadowBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSub.shadowPause = !rvSub.shadowPause;
      if (rvSub.shadowPause) rvSub.loopCue = false;
      rvSub.shadowLastPaused = -1;
      rvSubSyncControlBtns();
      ytUpdateShadowLoopBadge();
      rvSubBindVideo();
    });
  }
  const followBtn = p.querySelector('#rv-sublist-follow');
  if (followBtn) {
    followBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSub.followPlay = !rvSub.followPlay;
      rvSubSyncControlBtns();
    });
  }
  const speedBtn = p.querySelector('#rv-sublist-speed');
  if (speedBtn) {
    speedBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSub.speedIdx = (rvSub.speedIdx + 1) % RV_SUB_SPEEDS.length;
      const rate = RV_SUB_SPEEDS[rvSub.speedIdx];
      const v = findPlayableVideo();
      if (v) { try { v.playbackRate = rate; } catch (_) {} }
      rvSubSyncControlBtns();
    });
  }
  const expSrtBtn = p.querySelector('#rv-sublist-export-srt');
  if (expSrtBtn) {
    expSrtBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSubExport('srt');
    });
  }
  const expMdBtn = p.querySelector('#rv-sublist-export-md');
  if (expMdBtn) {
    expMdBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      rvSubExport('md');
    });
  }
  const trackSel = p.querySelector('#rv-sublist-track');
  if (trackSel) {
    trackSel.addEventListener('change', function () {
      const idx = Number(this.value);
      const tr = !isNaN(idx) ? rvSub.tracks[idx] : null;
      if (tr && tr.baseUrl) ytLoadTrackObject(tr, ytCurrentVideoId());
    });
  }
  const searchInp = p.querySelector('#rv-sublist-search');
  if (searchInp) {
    searchInp.addEventListener('input', function () {
      rvSub.searchQuery = String(this.value || '').trim().toLowerCase();
      rvSubRender();
    });
    searchInp.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Escape' && this.value) {
        this.value = '';
        rvSub.searchQuery = '';
        rvSubRender();
      }
    });
  }
  // 行点击委托：★ 收句 / 行内英文单词点词查词+暂停 / 行主体跳转（列表保持开启）
  if (rvSub.body) {
    // 滚动到任意区间自动批量预翻当前可视区
    rvSub.body.addEventListener('scroll', function () {
      if (!ytSub.on || !rvSub.extractedCues.length) return;
      if (rvSub.scrollPrefetchTimer) clearTimeout(rvSub.scrollPrefetchTimer);
      rvSub.scrollPrefetchTimer = setTimeout(function () {
        rvSub.scrollPrefetchTimer = null;
        try {
          if (!rvSub.open || !rvSub.body || !rvSub.rows.length) return;
          const ratio = rvSub.body.scrollHeight > 0 ? (rvSub.body.scrollTop / rvSub.body.scrollHeight) : 0;
          const approxIdx = Math.max(0, Math.min(rvSub.rows.length - 1, Math.floor(ratio * rvSub.rows.length)));
          ytPrefetchSubtitles(approxIdx);
        } catch (_) {}
      }, 260);
    }, { passive: true });
    rvSub.body.addEventListener('click', function (e) {
      try {
        const star = e.target && e.target.closest ? e.target.closest('.rv-sublist-star') : null;
        if (star) {
          e.preventDefault();
          e.stopPropagation();
          const rowEl = star.closest('.rv-sublist-row');
          const i = rowEl ? Number(rowEl.getAttribute('data-i')) : NaN;
          if (!isNaN(i)) rvSubSaveRow(i, star);
          return;
        }
        const enEl = e.target && e.target.closest ? e.target.closest('.rv-sublist-en') : null;
        const rowEl2 = e.target && e.target.closest ? e.target.closest('.rv-sublist-row') : null;
        if (enEl && rowEl2) {
          const idx2 = Number(rowEl2.getAttribute('data-i'));
          const word = wordFromShadowRoot(enEl, e.clientX, e.clientY);
          const row = !isNaN(idx2) ? rvSub.rows[idx2] : null;
          if (word && /^[A-Za-z]/.test(word) && row) {
            e.preventDefault();
            e.stopPropagation();
            const rect = { left: e.clientX - 10, top: e.clientY - 12, right: e.clientX + 10, bottom: e.clientY + 12, width: 20, height: 24 };
            const rStart = rvSubRowStartAt(row);
            const vSec = rStart != null && isFinite(rStart) ? Math.max(0, Math.floor(rStart)) : null;
            const eSec = row.endMs != null && isFinite(row.endMs) ? Math.max(0, Math.floor(row.endMs / 1000)) : null;
            S.hooks.lookupAndShow(word, row.text, rect, 'word', {
              fromCaption: true,
              captionLine: row.text,
              videoTimeSec: vSec,
              endTimeSec: eSec,
            })
              .then(function () {
                if (S.bubble && S.bubble.classList.contains('rv-show')) ytPauseForLookup();
              })
              .catch(function () {});
            return;
          }
        }
        if (rowEl2) {
          e.preventDefault();
          const i2 = Number(rowEl2.getAttribute('data-i'));
          if (!isNaN(i2)) {
            if (rvSub.abSelecting) {
              if (rvSub.abStart < 0) {
                rvSub.abStart = i2;
                setStatus('已选 A 点（#' + (i2 + 1) + '），请再点击 B 终点句');
              } else {
                rvSub.abEnd = Math.max(rvSub.abStart, i2);
                rvSub.abStart = Math.min(rvSub.abStart, i2);
                rvSub.abSelecting = false;
                rvSubSeekRow(rvSub.abStart);
                setStatus('A-B 区间循环：#' + (rvSub.abStart + 1) + ' → #' + (rvSub.abEnd + 1));
              }
              rvSubSyncControlBtns();
              ytUpdateShadowLoopBadge();
              rvSubRender();
              return;
            }
            rvSubSeekRow(i2);
          }
        }
      } catch (_) {}
    });
  }
  rvSubSyncControlBtns();
  p.classList.toggle('rv-dark', systemPrefersDark());
}

function rvSubSyncTrackSelector() {
  try {
    if (!rvSub.panel) return;
    const sel = rvSub.panel.querySelector('#rv-sublist-track');
    if (!sel) return;
    const list = Array.isArray(rvSub.tracks) ? rvSub.tracks : [];
    if (list.length <= 1) {
      sel.hidden = true;
      return;
    }
    let html = '';
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const key = (t.languageCode || '') + ':' + (t.kind || '');
      const label = (t.name || t.languageCode || ('轨道 ' + (i + 1))) + (t.kind === 'asr' ? '（自动）' : '');
      html += '<option value="' + i + '"' + (key === rvSub.activeTrackKey ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
    }
    sel.innerHTML = html;
    sel.hidden = false;
  } catch (_) {}
}

// 增量原地刷新译文行，不重建 innerHTML，零闪烁零重置滚动位置
function rvSubPatchZhInDom(singleEn, singleZh) {
  try {
    if (!rvSub.open || !rvSub.body || !rvSub.rowEls.size) return;
    for (let i = 0; i < rvSub.rows.length; i++) {
      const row = rvSub.rows[i];
      if (!row) continue;
      if (singleEn && row.text !== singleEn) continue;
      const el = rvSub.rowEls.get(i);
      if (!el) continue;
      const zh = ytSub.on ? (singleEn ? (singleZh || ytSub.cache.get(row.text) || '') : (ytSub.cache.get(row.text) || '')) : '';
      const zhEl = el.querySelector('.rv-sublist-zh');
      if (!zhEl) continue;
      const nextTxt = zh || '—';
      if (zhEl.textContent !== nextTxt) zhEl.textContent = nextTxt;
      zhEl.classList.toggle('rv-sublist-zh-empty', !zh);
    }
  } catch (_) {}
}

function rvSubHighlightRowHtml(text) {
  const s = String(text || '');
  const hlSet = (S.hlState && S.hlState.wordSet && S.hlState.wordSet.size) ? S.hlState.wordSet : null;
  if (!hlSet) return escapeHtml(s);
  const re = /[A-Za-z][A-Za-z'\u2019-]*/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out += escapeHtml(s.slice(last, m.index));
    const tok = m[0];
    if (hlSet.has(tok.toLowerCase())) {
      out += '<span class="rv-yt-sub-hl">' + escapeHtml(tok) + '</span>';
    } else {
      out += escapeHtml(tok);
    }
    last = re.lastIndex;
  }
  if (last < s.length) out += escapeHtml(s.slice(last));
  return out;
}

let rvSubRenderQueued = false;
function rvSubRenderSoon() {
  if (rvSubRenderQueued) return;
  rvSubRenderQueued = true;
  setTimeout(function () {
    rvSubRenderQueued = false;
    if (!rvSub.open || !rvSub.body) return;
    // 若仅译文变更且行集未增删，走增量原地更新，不重置滚动位置
    const nextRows = rvSubCollectRows();
    if (rvSub.rowEls.size && !rvSub.searchQuery && nextRows.length === rvSub.rows.length) {
      rvSubPatchZhInDom();
      return;
    }
    rvSubRender();
  }, 300);
}

// 行渲染：时间戳（mm:ss）或序号、原文两行截断、译文小字（缓存命中）或「—」、★ 收句。
// R40：domRows 已是「DOM 行集 ∪ 会话累计行」合并结果（缓存空=纯 DOM 行集，序/形制不变）；
// 累计行（el 为空）start 由合并层带上，DOM 行仍按 R39 口径现算
function rvSubRender() {
  if (!rvSub.panel || !rvSub.body) return;
  const domRows = rvSubCollectRows();
  const v = findPlayableVideo();
  const countEl = rvSub.panel.querySelector('#rv-sublist-count');
  const liveEl = rvSub.panel.querySelector('#rv-sublist-live');
  if (!domRows.length || (!v && !rvSubSeenRows.size && !rvSub.extractedCues.length)) {
    rvSub.rows = [];
    rvSub.rowEls.clear();
    rvSub.activeRowIdx = -1;
    rvSub.body.innerHTML = '<p class="rv-sublist-empty">未发现字幕，先播放视频或开启字幕</p>';
    if (countEl) countEl.textContent = '';
    if (liveEl) liveEl.textContent = '';
    return;
  }
  rvSub.rows = domRows.map(function (r, i) {
    const st = r.start === undefined ? rvSubRowStart(r.text, r.el) : r.start;
    const cueMeta = ytCueMap.get(r.text);
    const startMs = r.startMs != null ? r.startMs : (cueMeta ? cueMeta.startMs : (st != null ? Math.round(st * 1000) : null));
    const endMs = r.endMs != null ? r.endMs : (cueMeta ? cueMeta.endMs : null);
    return { text: r.text, el: r.el, start: st, startMs: startMs, endMs: endMs, idx: i };
  });
  for (let i = 0; i < rvSub.rows.length; i++) {
    const row = rvSub.rows[i];
    if (row.startMs != null && row.endMs == null) {
      const next = rvSub.rows[i + 1];
      row.endMs = (next && next.startMs != null && next.startMs > row.startMs)
        ? next.startMs
        : row.startMs + 4000;
    }
  }
  const q = rvSub.searchQuery || '';
  let html = '';
  let shown = 0;
  for (let i = 0; i < rvSub.rows.length; i++) {
    const row = rvSub.rows[i];
    const collected = rvSub.collected.has(row.text);
    const timeText = row.start != null ? ytFmtClock(row.start) : '#' + (i + 1);
    const zh = ytSub.on ? (ytSub.cache.get(row.text) || '') : '';
    if (q && row.text.toLowerCase().indexOf(q) === -1 && (!zh || zh.toLowerCase().indexOf(q) === -1)) continue;
    shown++;
    const inAb = (rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart && i >= rvSub.abStart && i <= rvSub.abEnd) || (rvSub.abSelecting && i === rvSub.abStart);
    html +=
      '<div class="rv-sublist-row' + (inAb ? ' rv-sublist-ab' : '') + '" data-i="' + i + '">' +
        '<span class="rv-sublist-time' + (row.start != null ? '' : ' rv-sublist-no-t') + '">' + escapeHtml(timeText) + '</span>' +
        '<div class="rv-sublist-main">' +
          '<p class="rv-sublist-en">' + rvSubHighlightRowHtml(row.text) + '</p>' +
          (zh
            ? '<p class="rv-sublist-zh">' + escapeHtml(zh) + '</p>'
            : '<p class="rv-sublist-zh rv-sublist-zh-empty">—</p>') +
        '</div>' +
        '<button class="rv-sublist-star' + (collected ? ' rv-sublist-star-on' : '') + '" aria-label="' + (collected ? '已收句' : '收句') + '" title="收进生词本（句子卡，起点 ' + escapeAttr(timeText) + '）">' + (collected ? '★' : '☆') + '</button>' + // R182：aria 随 collected 三元化（R164 转交物修法①——AT 可辨已收态，纯属性零行为）
      '</div>';
  }
  const prevScroll = rvSub.body.scrollTop;
  if (!shown && q) {
    rvSub.body.innerHTML = '<p class="rv-sublist-empty">未找到匹配「' + escapeHtml(q) + '」的字幕</p>';
    rvSub.rowEls.clear();
  } else {
    rvSub.body.innerHTML = html;
    rvSub.rowEls.clear();
    const nodes = rvSub.body.querySelectorAll('.rv-sublist-row');
    for (let k = 0; k < nodes.length; k++) {
      const idxAttr = Number(nodes[k].getAttribute('data-i'));
      if (!isNaN(idxAttr)) rvSub.rowEls.set(idxAttr, nodes[k]);
    }
    if (prevScroll > 0 && !rvSub.followPlay) rvSub.body.scrollTop = prevScroll;
  }
  rvSub.activeRowIdx = -1;
  if (countEl) countEl.textContent = q ? (shown + '/' + rvSub.rows.length + ' 句') : (rvSub.rows.length + ' 句');
  rvSubSyncTrackSelector();
  rvSubUpdateLive(); // R40：采集态提示随渲染/播放态对齐
  rvSubSyncCurrent(true); // 打开/重渲染即对齐一次当前行（force 绕过节流）
}

// R185：改 async——首帧渲染前先读缓存水合 collected（面板显示延后至 storage.get 回包，ms 级）；
// 全 body try/catch（调用点 try/catch 同步兜底对 async 拒绝不生效——本函数自吞异常维持零冒泡口径）
async function rvSubOpenPanel() {
  try {
    if (siteBlocked()) return; // 门禁：被拦站点不做任何事（与段译开关/导出同口径）
    ensureUi();
    if (!rvSub.panel) rvSubBuild();
    if (!rvSub.panel) return;
    rvSub.open = true;
    await rvSubHydrateCollected(); // R185：首帧读缓存判 collected——跨会话/跨页签回读真值
    if (!rvSub.open) return; // await 窗口内被关闭（快速连点）——不复活面板（代际守卫，R57/R108 轮询先例形态）
    rvSub.panel.hidden = false;
    rvSubRender();
    rvSubBindVideo();
    rvSubBtnState();
  } catch (_) {}
}

function rvSubClosePanel() {
  rvSub.open = false;
  if (rvSub.panel) rvSub.panel.hidden = true;
  // 解耦：仅当没有任何活跃精听/双语覆盖层控制时才解绑 video，关闭列表不中断 A-B / 单句循环 / Shadow 字幕
  const hasAb = rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart;
  const keepCtrl = !!(rvSub.loopCue || rvSub.shadowPause || hasAb || ytShadowActive() || ytSub.site === 'html5-track');
  if (!keepCtrl) rvSubUnbindVideo();
  rvSubBtnState();
}

function rvSubToggle() {
  if (rvSub.open) rvSubClosePanel(); else rvSubOpenPanel();
}

// dock「列」按钮开关描边（updateDock 重建 innerHTML 后也调，恢复 open 态）
function rvSubBtnState() {
  try {
    if (!S.shadow) return;
    const b = S.shadow.getElementById('rv-sub-list');
    if (b) b.classList.toggle('rv-on', rvSub.open);
  } catch (_) {}
}

// —— 当前行实时高亮：video.timeupdate 节流 500ms，比对「start <= 当前时刻」的最近行。
// 无时间戳数据的行不参与高亮；列表关闭即解绑监听，零常驻开销 ——
// R40：同一 tick 追加「随播放累计行采集」（rvSubCollectTick）与采集态提示对齐
//（rvSubUpdateLive）；换 video 重绑（SPA 换视频/换页重建）清空会话累计行缓存，
// 同一 video 关列表再开（解绑后重绑同元素）不清，采集历史跨开关保留。
function rvSubBindVideo() {
  try {
    const v = findPlayableVideo();
    if (!v || v === rvSub.video) return;
    rvSubUnbindVideo();
    rvSub.video = v;
    if (rvSub.seenVideo !== v) {
      rvSub.seenVideo = v;
      rvSubSeenRows.clear(); // R40：换 video → 会话累计行缓存清空
      rvSub.shadowLastPaused = -1;
    }
    rvSub.onTU = function () {
      try { rvSubHandlePlaybackTick(); } catch (_) {}
      try { rvSubSyncCurrent(false); } catch (_) {}
      try { rvSubCollectTick(); } catch (_) {} // R40：同一 tick 采集当前可见行
      try { rvSubUpdateLive(); } catch (_) {} // R40：采集态提示跟随播放态
    };
    rvSub.onSeeked = function () {
      try {
        rvSub.shadowLastPaused = -1;
        rvSubHandlePlaybackTick();
        rvSubSyncCurrent(true);
        if (ytSub.on && rvSub.extractedCues.length) {
          const curIdx = rvSubFindCueIndexAt(rvSub.extractedCues, (Number(v.currentTime) || 0) * 1000);
          ytPrefetchSubtitles(curIdx >= 0 ? curIdx : 0);
        }
      } catch (_) {}
    };
    rvSub.onRate = function () {
      try {
        const rate = Number(v.playbackRate) || 1;
        const idx = RV_SUB_SPEEDS.indexOf(rate);
        if (idx >= 0) {
          rvSub.speedIdx = idx;
          rvSubSyncControlBtns();
        }
      } catch (_) {}
    };
    v.addEventListener('timeupdate', rvSub.onTU);
    v.addEventListener('seeked', rvSub.onSeeked);
    v.addEventListener('ratechange', rvSub.onRate);
  } catch (_) {}
}

function rvSubUnbindVideo() {
  try {
    if (rvSub.video && rvSub.onTU) rvSub.video.removeEventListener('timeupdate', rvSub.onTU);
    if (rvSub.video && rvSub.onSeeked) rvSub.video.removeEventListener('seeked', rvSub.onSeeked);
    if (rvSub.video && rvSub.onRate) rvSub.video.removeEventListener('ratechange', rvSub.onRate);
  } catch (_) {}
  rvSub.video = null;
  rvSub.onTU = null;
  rvSub.onSeeked = null;
  rvSub.onRate = null;
}

function rvSubActiveCues() {
  if (rvSub.rows && rvSub.rows.length) return rvSub.rows;
  if (rvSub.extractedCues && rvSub.extractedCues.length) {
    return rvSub.extractedCues.map(function (c, i) {
      return { text: c.text, start: c.startMs / 1000, startMs: c.startMs, endMs: c.endMs, idx: i };
    });
  }
  return [];
}

function rvSubFindCueIndexAt(cues, tMs) {
  const n = cues ? cues.length : 0;
  if (!n) return -1;
  // Fast O(log N) binary search for monotonically sorted cues (JSON3 / VTT / SRT)
  const c0 = cues[0];
  const cLast = cues[n - 1];
  const s0 = c0.startMs != null ? c0.startMs : (c0.start != null ? c0.start * 1000 : NaN);
  const sLast = cLast.startMs != null ? cLast.startMs : (cLast.start != null ? cLast.start * 1000 : NaN);
  if (!isNaN(s0) && !isNaN(sLast) && s0 <= sLast) {
    let lo = 0;
    let hi = n - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const sm = cues[mid].startMs != null ? cues[mid].startMs : (cues[mid].start != null ? cues[mid].start * 1000 : NaN);
      if (isNaN(sm)) { ans = -2; break; }
      if (sm <= tMs) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans !== -2) return ans;
  }
  let best = -1;
  let bestStart = -1;
  for (let i = 0; i < n; i++) {
    const sMs = cues[i].startMs != null ? cues[i].startMs : (cues[i].start != null ? cues[i].start * 1000 : null);
    if (sMs == null || isNaN(sMs)) continue;
    if (sMs <= tMs && sMs > bestStart) {
      bestStart = sMs;
      best = i;
    }
  }
  return best;
}

function rvSubHandlePlaybackTick() {
  const v = rvSub.video || findPlayableVideo();
  if (!v || !v.isConnected) return;
  if (ytSub.site === 'html5-track') rvUpdateHtml5Overlay(v);
  if (ytSub.site === 'youtube' && ytSub.on && settings.ytDualOverlay !== false) ytSyncShadowSub(v);
  const hasAb = rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart;
  if (!rvSub.loopCue && !rvSub.shadowPause && !hasAb) return;
  const cues = rvSubActiveCues();
  if (!cues.length) return;
  const tMs = (Number(v.currentTime) || 0) * 1000;
  if (hasAb && rvSub.abEnd < cues.length) {
    const aCue = cues[rvSub.abStart];
    const bCue = cues[rvSub.abEnd];
    const aStartMs = aCue && (aCue.startMs != null ? aCue.startMs : (aCue.start != null ? aCue.start * 1000 : null));
    const bStartMs = bCue && (bCue.startMs != null ? bCue.startMs : (bCue.start != null ? bCue.start * 1000 : null));
    const bEndMs = bCue && (bCue.endMs != null ? bCue.endMs : (bStartMs != null ? bStartMs + 4000 : null));
    if (aStartMs != null && bEndMs != null && (tMs >= bEndMs - 60 || tMs < aStartMs - 400)) {
      v.currentTime = Math.max(0, aStartMs / 1000);
      return;
    }
  }
  const idx = rvSubFindCueIndexAt(cues, tMs);
  const prevIdx = rvSub.lastCueIdx;
  const prevTimeMs = rvSub.lastCueTimeMs;
  rvSub.lastCueIdx = idx;
  rvSub.lastCueTimeMs = tMs;

  if (prevIdx >= 0 && prevIdx < cues.length && prevIdx !== idx && prevTimeMs >= 0) {
    const prevCue = cues[prevIdx];
    const pStartMs = prevCue.startMs != null ? prevCue.startMs : (prevCue.start * 1000);
    const pEndMs = prevCue.endMs != null ? prevCue.endMs : (pStartMs + 4000);
    const crossedEndNaturally = tMs >= pEndMs - 80 && Math.abs(tMs - pEndMs) < 800 && prevTimeMs <= pEndMs + 100;
    if (crossedEndNaturally) {
      if (rvSub.loopCue) {
        v.currentTime = Math.max(0, pStartMs / 1000);
        rvSub.lastCueIdx = prevIdx;
        rvSub.lastCueTimeMs = pStartMs;
        return;
      }
      if (rvSub.shadowPause && !v.paused && rvSub.shadowLastPaused !== prevIdx) {
        rvSub.shadowLastPaused = prevIdx;
        try { v.pause(); } catch (_) {}
        setStatus('逐句停顿：跟读后按播放继续');
        return;
      }
    }
  }

  if (idx < 0) return;
  const cue = cues[idx];
  const startMs = cue.startMs != null ? cue.startMs : (cue.start * 1000);
  const endMs = cue.endMs != null ? cue.endMs : (startMs + 4000);
  if (rvSub.loopCue) {
    if (tMs >= endMs - 80) {
      v.currentTime = Math.max(0, startMs / 1000);
    }
    return;
  }
  if (rvSub.shadowPause && !v.paused) {
    if (tMs >= endMs - 80 && rvSub.shadowLastPaused !== idx) {
      rvSub.shadowLastPaused = idx;
      try { v.pause(); } catch (_) {}
      setStatus('逐句停顿：跟读后按播放继续');
    }
  }
}

function rvSubStepCue(delta) {
  try {
    const v = findPlayableVideo();
    if (!v) return false;
    const cues = rvSubActiveCues().filter(function (c) { return c.start != null && !isNaN(c.start); });
    if (!cues.length) {
      if (delta === 0) { ytReplayCurrent(); return true; }
      return false;
    }
    const tMs = (Number(v.currentTime) || 0) * 1000;
    let cur = rvSubFindCueIndexAt(cues, tMs);
    if (cur < 0) cur = 0;
    const targetIdx = Math.min(cues.length - 1, Math.max(0, cur + delta));
    const target = cues[targetIdx];
    rvSub.shadowLastPaused = -1;
    v.currentTime = Math.max(0, (target.startMs != null ? target.startMs : target.start * 1000) / 1000);
    if (delta === 0 && v.paused) {
      try { const p = v.play(); if (p && p.catch) p.catch(function () {}); } catch (_) {}
    }
    rvSubSyncCurrent(true);
    if (ytShadowActive()) ytSyncShadowSub(v);
    const label = delta < 0 ? '上一句' : (delta > 0 ? '下一句' : '重播本句');
    setStatus(label + '（#' + (targetIdx + 1) + '/' + cues.length + '）');
    return true;
  } catch (_) {
    return false;
  }
}

async function rvSubSaveCurrentCue() {
  try {
    const v = findPlayableVideo();
    const cues = rvSubActiveCues();
    let en = '';
    let startSec = null;
    let endSec = null;
    if (cues.length && v) {
      const idx = rvSubFindCueIndexAt(cues, (Number(v.currentTime) || 0) * 1000);
      const cue = idx >= 0 ? cues[idx] : null;
      if (cue && cue.text) {
        en = cue.text;
        startSec = cue.startMs != null ? Math.floor(cue.startMs / 1000) : (cue.start != null ? Math.floor(cue.start) : null);
        endSec = cue.endMs != null ? Math.floor(cue.endMs / 1000) : null;
      }
    }
    if (!en) {
      en = ytShadowSubLastText || ytCaptionText();
      if (v && isFinite(v.currentTime)) startSec = Math.floor(v.currentTime);
    }
    en = String(en || '').replace(/\s+/g, ' ').trim();
    if (!en) { setStatus('当前没有可收录的字幕句', true); return false; }
    const zh = await ytEnsureZhBeforeSave(en);
    const srcInfo = S.hooks.buildSaveSourceMeta({ videoTimeSec: startSec, endTimeSec: endSec });
    const entry = {
      word: en.slice(0, 80),
      meaning: zh,
      sentence: en.slice(0, 1000),
      title: String(document.title || '').slice(0, 300),
      url: ytUrlWithTimestamp(startSec),
      pos: '句',
      sourceType: srcInfo.sourceType,
      meta: srcInfo.meta,
    };
    if (startSec != null) entry.videoTimeSec = startSec;
    if (endSec != null) entry.endTimeSec = endSec;
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: entry });
    if (res && res.ok) {
      if (res.created) { S.todayCount += 1; updateDock(); }
      rvSub.collected.add(en);
      rvSubPersistCollected();
      if (rvSub.open) rvSubRender();
      setStatus(res.created ? '已收进生词本（句子卡）' : '该句已收过（已更新）');
      return true;
    }
    setStatus((res && res.error) || '收句失败', true);
    return false;
  } catch (_) {
    setStatus('收句失败，请稍后重试', true);
    return false;
  }
}

function rvSubHandleHotkey(e) {
  try {
    if (!e || !ytSub.site) return false;
    const k = e.key;
    if (k === '[') {
      if (rvSubStepCue(-1)) { e.preventDefault(); return true; }
      return false;
    }
    if (k === ']') {
      if (rvSubStepCue(1)) { e.preventDefault(); return true; }
      return false;
    }
    if (k === 'r' || k === 'R') {
      if (rvSubStepCue(0)) { e.preventDefault(); return true; }
      return false;
    }
    if (k === 'l' || k === 'L') {
      const cues = rvSubActiveCues();
      if (!cues.length) return false;
      e.preventDefault();
      rvSub.loopCue = !rvSub.loopCue;
      if (rvSub.loopCue) {
        rvSub.shadowPause = false;
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.abSelecting = false;
      }
      rvSubBindVideo();
      rvSubSyncControlBtns();
      ytUpdateShadowLoopBadge();
      setStatus(rvSub.loopCue ? '已开启单句循环（按 L 关闭）' : '已关闭单句循环');
      return true;
    }
    if (k === 'a' || k === 'A') {
      const v = findPlayableVideo();
      const cues = rvSubActiveCues();
      if (!v || !cues.length) return false;
      e.preventDefault();
      if (rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart) {
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.abSelecting = false;
        rvSubSyncControlBtns();
        if (rvSub.open) rvSubRender();
        ytUpdateShadowLoopBadge();
        setStatus('已退出 A-B 区间循环');
        return true;
      }
      const idx = Math.max(0, rvSubFindCueIndexAt(cues, (Number(v.currentTime) || 0) * 1000));
      rvSub.abStart = idx;
      rvSub.abEnd = -1;
      rvSub.abSelecting = true;
      rvSub.loopCue = false;
      rvSub.shadowPause = false;
      rvSubBindVideo();
      rvSubSyncControlBtns();
      if (rvSub.open) rvSubRender();
      ytUpdateShadowLoopBadge();
      setStatus('已设 A 点（#' + (idx + 1) + '），播到目标句后按 B 设终点');
      return true;
    }
    if (k === 'b' || k === 'B') {
      const v = findPlayableVideo();
      const cues = rvSubActiveCues();
      if (!v || !cues.length) return false;
      e.preventDefault();
      const idx = Math.max(0, rvSubFindCueIndexAt(cues, (Number(v.currentTime) || 0) * 1000));
      const a = rvSub.abStart >= 0 ? rvSub.abStart : idx;
      rvSub.abStart = Math.min(a, idx);
      rvSub.abEnd = Math.max(a, idx);
      rvSub.abSelecting = false;
      rvSub.loopCue = false;
      rvSub.shadowPause = false;
      rvSubBindVideo();
      rvSubSyncControlBtns();
      if (rvSub.open) rvSubRender();
      ytUpdateShadowLoopBadge();
      const aCue = cues[rvSub.abStart];
      if (aCue && aCue.start != null) v.currentTime = Math.max(0, aCue.start);
      setStatus('A-B 区间循环：#' + (rvSub.abStart + 1) + ' → #' + (rvSub.abEnd + 1) + '（按 A 退出）');
      return true;
    }
    if (k === 's' || k === 'S') {
      if (!ytSub.on && !rvSub.open && !rvSub.extractedCues.length) return false;
      e.preventDefault();
      rvSubSaveCurrentCue();
      return true;
    }
  } catch (_) {}
  return false;
}

function rvFmtSrtTime(ms) {
  const tot = Math.max(0, Math.floor(Number(ms) || 0));
  const h = Math.floor(tot / 3600000);
  const m = Math.floor((tot % 3600000) / 60000);
  const s = Math.floor((tot % 60000) / 1000);
  const rem = tot % 1000;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + ',' + String(rem).padStart(3, '0');
}

function rvSubExport(fmt) {
  try {
    const cues = rvSubActiveCues();
    if (!cues.length) { setStatus('暂无可导出的字幕', true); return; }
    const title = S.hooks.paraExportSafeName(document.title || 'subtitles') || 'subtitles';
    let content = '';
    let ext = 'srt';
    let mime = 'text/plain;charset=utf-8';
    if (fmt === 'md') {
      ext = 'md';
      mime = 'text/markdown;charset=utf-8';
      content = '# ' + String(document.title || '视频字幕') + '（双语字幕）\n\n';
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        const ts = c.start != null ? ytFmtClock(c.start) : '#' + (i + 1);
        const zh = ytSub.cache.get(c.text) || '';
        content += '- **[' + ts + ']** ' + c.text + (zh ? '\n  ' + zh : '') + '\n';
      }
    } else {
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        const sMs = c.startMs != null ? c.startMs : (c.start != null ? Math.round(c.start * 1000) : i * 3000);
        const eMs = c.endMs != null ? c.endMs : (sMs + 3000);
        const zh = ytSub.on ? (ytSub.cache.get(c.text) || '') : '';
        content += (i + 1) + '\n' + rvFmtSrtTime(sMs) + ' --> ' + rvFmtSrtTime(eMs) + '\n' + c.text + (zh ? '\n' + zh : '') + '\n\n';
      }
    }
    const filename = title + '_字幕_' + S.hooks.paraExportStamp() + '.' + ext;
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 2000);
    } catch (_) {}
    window.__rvSubLastExport = { filename: filename, content: content, fmt: fmt };
    setStatus('已导出 ' + cues.length + ' 句字幕（' + ext.toUpperCase() + '）');
  } catch (_) {}
}

// —— R40 采集态判定：列表开启 + 已绑定 video 在连 + 未暂停（与采集器同一口径）——
function rvSubCollecting() {
  try {
    if (!rvSub.open) return false;
    const v = rvSub.video;
    if (!v || !v.isConnected) return false;
    return !v.paused;
  } catch (_) {
    return false;
  }
}

// R40 采集态提示：头部独立 span #rv-sublist-live，采集中「· 采集中」否则空；
// 值不变不动 DOM（timeupdate 高频调用）
function rvSubUpdateLive() {
  try {
    if (!rvSub.panel) return;
    const el = rvSub.panel.querySelector('#rv-sublist-live');
    if (!el) return;
    const txt = rvSubCollecting() ? '· 采集中' : '';
    if (el.textContent !== txt) el.textContent = txt;
  } catch (_) {}
}

// —— R40 随播放累计行采集器：与高亮同步器同一 timeupdate tick 驱动（timeupdate 本身
// 由浏览器节流 ~4-5Hz，逐 tick 扫当前可见行成本可忽略；逐 tick 也比墙钟节流更能逮住
// 短句）。列表开启 + video 播放中才采集（关列表已解绑=停采，此处再挡一道双保险）；
// 行归一文本首次出现即入库 start=floor(currentTime)（首现时刻即起点近似口径），
// 同文本重复出现不重复入库/不刷新 start；FIFO 上限 RV_SUB_SEEN_MAX 丢最旧；
// 有新行入库即重渲染（行集与头部计数随采集更新）——
function rvSubCollectTick() {
  try {
    if (!rvSub.open) return;
    if (!rvSub.video || !rvSub.video.isConnected) rvSubBindVideo(); // 换 video 自愈重绑（重绑即清缓存）
    const v = rvSub.video;
    if (!v || !v.isConnected || v.paused) return; // 播放中才采集
    const t = Math.max(0, Math.floor(Number(v.currentTime) || 0));
    const rows = rvSubCollectDomRows();
    let added = 0;
    for (let i = 0; i < rows.length; i++) {
      const text = rows[i].text;
      if (!text || rvSubSeenRows.has(text)) continue; // 首次出现即入库；重复出现不刷新 start
      if (rvSubSeenRows.size >= RV_SUB_SEEN_MAX) rvSubSeenRows.delete(rvSubSeenRows.keys().next().value); // FIFO 丢最旧
      rvSubSeenRows.set(text, { start: t, text: text });
      added++;
    }
    if (added && rvSub.body) rvSubRender(); // 新行入库即重渲染（计数/行集随采集更新）
  } catch (_) {}
}

function rvSubSyncCurrent(force) {
  try {
    if (!rvSub.open || !rvSub.body) return;
    const now = Date.now();
    if (!force && now - rvSub.lastSync < RV_SUB_SYNC_MS) return;
    rvSub.lastSync = now;
    if (!rvSub.video || !rvSub.video.isConnected) rvSubBindVideo();
    if (!rvSub.video) return;
    const tMs = (Number(rvSub.video.currentTime) || 0) * 1000;
    const bestIdx = rvSubFindCueIndexAt(rvSub.rows, tMs);
    if (!force && bestIdx === rvSub.activeRowIdx) return;
    if (rvSub.activeRowIdx >= 0) {
      const prevEl = rvSub.rowEls.get(rvSub.activeRowIdx);
      if (prevEl) prevEl.classList.remove('rv-sublist-cur');
    }
    rvSub.activeRowIdx = bestIdx;
    const curEl = bestIdx >= 0 ? rvSub.rowEls.get(bestIdx) : null;
    if (curEl) {
      curEl.classList.add('rv-sublist-cur');
      if (rvSub.followPlay) {
        try { curEl.scrollIntoView({ block: 'nearest' }); } catch (_) {}
      }
    }
  } catch (_) {}
}

// 行起点统一定位（R40）：DOM 行点击时现算（行缓存/属性可能晚于渲染到达）；累计行
//（el 为空）与 DOM 行现算失败时回退渲染时记录的 start——累计行 start=首现时刻近似
function rvSubRowStartAt(row) {
  try {
    const s = row && row.el ? rvSubRowStart(row.text, row.el) : null;
    if (s != null && !isNaN(Number(s))) return s;
    const st = row ? row.start : null;
    if (st != null && !isNaN(Number(st))) return st;
  } catch (_) {}
  return null;
}

// 点行跳转：只拨 currentTime——暂停态保持暂停（跳转待跟读），播放中继续播放；
// 无时间戳数据的行不跳转。列表保持开启（关闭只走 Esc/再点「列」/✕）
// R40：累计行（el 为空）用采集 start 跳转
function rvSubSeekRow(i) {
  try {
    const row = rvSub.rows[i];
    if (!row) return;
    const start = rvSubRowStartAt(row);
    if (start == null) return;
    const v = findPlayableVideo();
    if (!v) return;
    v.currentTime = start;
  } catch (_) {}
}

// 收句 URL 时间戳口径：url 已带 t 参数保持原样；否则行有起始秒 → &t=<行起点>s
// （句子卡从生词本打开就跳回该句），行无起点 → 与既有收句一致回退当前播放时刻
function rvSubRowUrl(startSec) {
  return ytUrlWithTimestamp(startSec);
}

// 行内 ★ 收句：与气泡「收句」（ytSaveSentence）同一消息形状 SAVE_WORD
async function rvSubSaveRow(i, btn) {
  try {
    const row = rvSub.rows[i];
    if (!row || rvSub.saving) return;
    const en = String(row.text || '').replace(/\s+/g, ' ').trim();
    if (!en) return;
    rvSub.saving = true;
    const zh = await ytEnsureZhBeforeSave(en);
    const rowStart = rvSubRowStartAt(row);
    const vSec = rowStart != null && isFinite(rowStart) ? Math.max(0, Math.floor(rowStart)) : null;
    const eSec = row.endMs != null && isFinite(row.endMs) ? Math.max(0, Math.floor(row.endMs / 1000)) : null;
    const srcInfo = S.hooks.buildSaveSourceMeta({ videoTimeSec: vSec, endTimeSec: eSec });
    const entry = {
      word: en.slice(0, 80), // 与 ytSaveSentence 同口径：词位放整行（>80 截断可接受）
      meaning: zh,
      sentence: en.slice(0, 1000),
      title: String(document.title || '').slice(0, 300),
      url: rvSubRowUrl(rowStart), // R40：累计行走采集 start（url 带 &t=start）
      pos: '句',
      sourceType: srcInfo.sourceType,
      meta: srcInfo.meta,
    };
    if (vSec != null) entry.videoTimeSec = vSec;
    if (eSec != null) entry.endTimeSec = eSec;
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: entry });
    if (res && res.ok) {
      if (res.created) {
        S.todayCount += 1;
        updateDock();
      }
      rvSub.collected.add(en); // 会话内 Set：★ 变实心，浮层重开/重渲染也不丢
      rvSubPersistCollected(); // R185：收句即落盘 rvCollectedRows——下次会话首帧回读真值（写失败静默回退旧失忆态）
      if (btn) {
        btn.textContent = '★';
        btn.classList.add('rv-sublist-star-on');
        btn.setAttribute('aria-label', '已收句'); // R182：原位更新补随态 aria（R164 转交物修法②——原位路径与重渲模板口径一致）
      }
      // R51 F5：收句结果轻反馈（此前成功/重复/失败全部零反馈——R49 旅程侦察 F5；
      // 重复点仍照旧发 SAVE_WORD 走「已更新」语义——补译文场景有用，只补提示不改行为，
      // 与气泡收句路径的 setStatus 口径一致）
      // 1.63：瞬窗空译文（译开+缓存 miss，zh 取自点击时刻）成功反馈补「暂无译文，重收可补」
      // （括号合并风格同 R55 合括号口径）；译关/有译文/created 语义逐字节不变——r51 A1/A2 零影响
      const rvNoZh = !zh && ytSub.on;
      setStatus(res.created
        ? (rvNoZh ? '已收进生词本（句子卡，暂无译文，重收可补）' : '已收进生词本（句子卡）')
        : (rvNoZh ? '该句已收过（已更新，暂无译文，重收可补）' : '该句已收过（已更新）'));
    } else {
      setStatus('收句失败，请稍后重试'); // SW 明确拒绝（ok:false）
    }
  } catch (_) {
    try { setStatus('收句失败，请稍后重试'); } catch (_) {} // 消息异常（SW 休眠/上下文失效）——不静默
  } finally {
    rvSub.saving = false;
  }
}

function rvParseClockMs(str) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(String(str || '').trim());
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const ms = Number(String(m[4] || '0').padEnd(3, '0'));
  return ((h * 3600 + min * 60 + sec) * 1000) + ms;
}

function rvParseVttOrSrt(raw) {
  const out = [];
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const arrow = line.indexOf('-->');
    if (arrow === -1) continue;
    const left = line.slice(0, arrow).trim().split(/\s+/)[0];
    const right = line.slice(arrow + 3).trim().split(/\s+/)[0];
    const startMs = rvParseClockMs(left);
    const endMs = rvParseClockMs(right);
    if (startMs == null || endMs == null) continue;
    const buf = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l2 = lines[j].trim();
      if (!l2) { i = j; break; }
      buf.push(l2.replace(/<[^>]+>/g, ''));
      if (j === lines.length - 1) i = j;
    }
    const text = buf.join(' ').replace(/\s+/g, ' ').trim();
    if (text) out.push({ startMs: startMs, endMs: Math.max(startMs + 500, endMs), text: text });
  }
  return out;
}

function rvApplyExtractedCues(cues, key) {
  if (!Array.isArray(cues) || !cues.length) return;
  rvSub.extractedCues = cues;
  rvSub.extractedKey = key || '';
  for (let i = 0; i < cues.length; i++) {
    ytNoteCueRange(cues[i].text, cues[i].startMs, cues[i].endMs);
  }
  rvSubBindVideo();
  if (rvSub.open) rvSubRender();
  ytHydrateVideoCache().then(function () {
    if (ytSub.on) {
      if (ytShadowActive()) {
        ytShowZh('');
        ytSyncShadowSub();
      }
      ytPrefetchSubtitles();
    }
  }).catch(function () {});
}

function rvEnsureHtml5Overlay(v) {
  try {
    if (!v) return null;
    if (rvSub.html5Overlay && rvSub.html5Overlay.isConnected) return rvSub.html5Overlay;
    const parent = ytFindPlayerEl() || v.parentElement || document.body;
    if (parent && parent !== document.body && getComputedStyle(parent).position === 'static') {
      parent.style.position = 'relative';
    }
    const div = document.createElement('div');
    div.className = 'rv-html5-caption';
    div.style.display = 'none';
    parent.appendChild(div);
    rvSub.html5Overlay = div;
    return div;
  } catch (_) {
    return null;
  }
}

function rvUpdateHtml5Overlay(v) {
  try {
    if (ytSub.site !== 'html5-track' || !v) return;
    const ov = rvEnsureHtml5Overlay(v);
    if (!ov) return;
    const tMs = (Number(v.currentTime) || 0) * 1000;
    let text = '';
    if (v.textTracks) {
      for (let i = 0; i < v.textTracks.length; i++) {
        const tr = v.textTracks[i];
        if (tr && tr.activeCues && tr.activeCues.length) {
          const parts = [];
          for (let j = 0; j < tr.activeCues.length; j++) {
            const ct = String(tr.activeCues[j].text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            if (ct) parts.push(ct);
          }
          text = parts.join(' ').trim();
          if (text) break;
        }
      }
    }
    if (!text && rvSub.extractedCues.length) {
      const idx = rvSubFindCueIndexAt(rvSub.extractedCues, tMs);
      const c = idx >= 0 ? rvSub.extractedCues[idx] : null;
      if (c && tMs >= c.startMs && tMs <= c.endMs + 120) text = c.text;
    }
    if (ov.textContent !== text) {
      ov.textContent = text;
      ov.style.display = text ? 'block' : 'none';
      if (text && ytSub.on) ytSchedule();
    }
  } catch (_) {}
}

function rvParseYtTracksFromText(raw) {
  try {
    const idx = raw.indexOf('"captionTracks":');
    if (idx === -1) return null;
    const arrStart = raw.indexOf('[', idx);
    if (arrStart === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = arrStart; i < raw.length && i < arrStart + 50000; i++) {
      const ch = raw[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\' && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) return JSON.parse(raw.slice(arrStart, i + 1));
      }
    }
  } catch (_) {}
  return null;
}

function rvPickBestTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const enManual = tracks.find(function (t) {
    return /^en(?:-|$)/i.test(t.languageCode || '') && t.kind !== 'asr';
  });
  if (enManual) return enManual;
  const enAny = tracks.find(function (t) { return /^en(?:-|$)/i.test(t.languageCode || ''); });
  return enAny || tracks[0];
}

function ytTrackKeyOf(t) {
  return t ? (String(t.languageCode || '') + ':' + String(t.kind || '')) : '';
}

function ytStoreTracks(videoId, tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return;
  const vid = String(videoId || ytCurrentVideoId() || '');
  if (!vid) return;
  if (ytTrackStore.size >= 12 && !ytTrackStore.has(vid)) {
    ytTrackStore.delete(ytTrackStore.keys().next().value);
  }
  const prev = ytTrackStore.get(vid) || {};
  ytTrackStore.set(vid, {
    tracks: tracks,
    activeTrackKey: prev.activeTrackKey || '',
    cues: prev.cues || null,
  });
  if (vid === ytCurrentVideoId()) {
    rvSub.tracks = tracks;
    rvSubSyncTrackSelector();
  }
}

async function ytLoadTrackObject(track, expectedVid) {
  try {
    if (!track || !track.baseUrl) return false;
    const vid = String(expectedVid || ytCurrentVideoId() || '');
    let trackUrl = '';
    try {
      const parsedU = new URL(String(track.baseUrl), location.href);
      if (parsedU.protocol !== 'https:' && parsedU.protocol !== 'http:') return false;
      parsedU.searchParams.set('fmt', 'json3');
      trackUrl = parsedU.href;
    } catch (_) { return false; }
    const res = await fetch(trackUrl, { credentials: 'same-origin' }).catch(function () { return null; });
    if (!res || !res.ok) return false;
    const data = await res.json().catch(function () { return null; });
    if (!data || !Array.isArray(data.events)) return false;
    if (vid && ytCurrentVideoId() && vid !== ytCurrentVideoId()) return false;
    const cues = ytNormalizeTimedtextEvents(data.events);
    if (!cues.length) return false;
    const tk = ytTrackKeyOf(track);
    rvSub.activeTrackKey = tk;
    if (vid) {
      const rec = ytTrackStore.get(vid) || { tracks: rvSub.tracks || [] };
      rec.activeTrackKey = tk;
      rec.cues = cues;
      ytTrackStore.set(vid, rec);
    }
    rvApplyExtractedCues(cues, vid || location.href);
    rvSubSyncTrackSelector();
    return true;
  } catch (_) {
    return false;
  }
}

function ytRequestMainHookPull() {
  try {
    window.postMessage({ __rvYtHookReq: 1, type: 'RV_YT_PULL_TRACKS', videoId: ytCurrentVideoId() }, location.origin);
  } catch (_) {}
}

async function ytExtractTracks(forceFetch) {
  try {
    const vid = ytCurrentVideoId();
    // 优先命中 MAIN hook 已缓存的同视频轨道/字幕，避免整页重抓 HTML
    if (vid && ytTrackStore.has(vid)) {
      const rec = ytTrackStore.get(vid);
      if (rec && Array.isArray(rec.tracks) && rec.tracks.length) {
        rvSub.tracks = rec.tracks;
        rvSubSyncTrackSelector();
      }
      if (!forceFetch && rec && Array.isArray(rec.cues) && rec.cues.length) {
        rvSub.activeTrackKey = rec.activeTrackKey || '';
        rvApplyExtractedCues(rec.cues, vid);
        return;
      }
      if (rec && Array.isArray(rec.tracks) && rec.tracks.length) {
        const bestCached = rvPickBestTrack(rec.tracks);
        if (bestCached && (await ytLoadTrackObject(bestCached, vid))) return;
      }
    }
    ytRequestMainHookPull();
    let tracks = null;
    if (!forceFetch) {
      try {
        if (window.ytInitialPlayerResponse &&
            window.ytInitialPlayerResponse.captions &&
            window.ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer) {
          const prVid = window.ytInitialPlayerResponse.videoDetails && window.ytInitialPlayerResponse.videoDetails.videoId;
          if (!vid || !prVid || prVid === vid) {
            tracks = window.ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;
          }
        }
      } catch (_) {}
      if (!tracks) {
        const scripts = document.querySelectorAll('script');
        for (let i = 0; i < scripts.length; i++) {
          const txt = scripts[i].textContent || '';
          if (txt.indexOf('"captionTracks":') !== -1 && (!vid || txt.indexOf(vid) !== -1)) {
            tracks = rvParseYtTracksFromText(txt);
            if (tracks) break;
          }
        }
      }
    }
    if (!tracks && ytIsWatch()) {
      try {
        const pageRes = await fetch(location.href, { credentials: 'same-origin' });
        if (pageRes && pageRes.ok) {
          const html = await pageRes.text();
          tracks = rvParseYtTracksFromText(html);
        }
      } catch (_) {}
    }
    if (!Array.isArray(tracks) || !tracks.length) return;
    ytStoreTracks(vid, tracks);
    const best = rvPickBestTrack(tracks);
    if (best) await ytLoadTrackObject(best, vid);
  } catch (_) {}
}

function ytCleanCueText(raw) {
  return String(raw || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\[(?:music|applause|laughter|cheering|silence|inaudible|sound)\]/gi, '')
    .replace(/[♪♫]+/g, '')
    .replace(/^\s*>>\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function ytNormalizeTimedtextEvents(events) {
  const raw = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || ev.tStartMs == null || !Array.isArray(ev.segs)) continue;
    const joined = ev.segs.map(function (s) { return (s && s.utf8) || ''; }).join('');
    const text = ytCleanCueText(joined);
    if (!text || text === '\n') continue;
    const startMs = Number(ev.tStartMs);
    const durMs = Math.max(300, Number(ev.dDurationMs) || 2500);
    raw.push({
      startMs: startMs,
      endMs: startMs + durMs,
      text: text,
      aAppend: !!ev.aAppend,
    });
  }
  // 1) Normalize YouTube rolling ASR cues & aAppend segments
  const baseCues = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    const prev = baseCues.length ? baseCues[baseCues.length - 1] : null;
    if (prev && cur.aAppend && cur.startMs - prev.endMs <= 300 && (prev.text.length + cur.text.length) <= 130) {
      prev.text = (prev.text + ' ' + cur.text).replace(/\s+/g, ' ').trim();
      prev.endMs = Math.max(prev.endMs, cur.endMs);
      continue;
    }
    if (prev && Math.abs(cur.startMs - prev.startMs) <= 250) {
      if (cur.text.length >= prev.text.length) {
        prev.text = cur.text;
        prev.endMs = Math.max(prev.endMs, cur.endMs);
      }
      continue;
    }
    if (prev && cur.text === prev.text && cur.startMs <= prev.endMs + 250) {
      prev.endMs = Math.max(prev.endMs, cur.endMs);
      continue;
    }
    if (prev && cur.text.indexOf(prev.text) === 0 && cur.startMs <= prev.endMs + 150) {
      prev.text = cur.text;
      prev.endMs = Math.max(prev.endMs, cur.endMs);
      continue;
    }
    if (prev && prev.endMs > cur.startMs) {
      prev.endMs = Math.max(prev.startMs + 300, cur.startMs);
    }
    baseCues.push({ startMs: cur.startMs, endMs: cur.endMs, text: cur.text });
  }
  // 2) Smart ASR sentence merging: combine short fragmented cues into natural readable sentences
  if (baseCues.length < 4) return baseCues;
  let totalLen = 0;
  let punctCount = 0;
  for (let i = 0; i < baseCues.length; i++) {
    totalLen += baseCues[i].text.length;
    if (/[.?!。？！]$/.test(baseCues[i].text)) punctCount++;
  }
  const avgLen = totalLen / baseCues.length;
  const punctRatio = punctCount / baseCues.length;
  if (avgLen >= 52 && punctRatio >= 0.45) return baseCues; // Already well-punctuated manual subtitles

  const merged = [];
  for (let i = 0; i < baseCues.length; i++) {
    const cur = baseCues[i];
    const prev = merged.length ? merged[merged.length - 1] : null;
    if (prev) {
      const gap = cur.startMs - prev.endMs;
      const endsPunct = /[.?!。？！]$/.test(prev.text);
      const combLen = prev.text.length + 1 + cur.text.length;
      const combDur = cur.endMs - prev.startMs;
      if (!endsPunct && gap <= 650 && combLen <= 115 && combDur <= 6500) {
        prev.text = (prev.text + ' ' + cur.text).replace(/\s+/g, ' ').trim();
        prev.endMs = Math.max(prev.endMs, cur.endMs);
        continue;
      }
    }
    merged.push({ startMs: cur.startMs, endMs: cur.endMs, text: cur.text });
  }
  return merged;
}

let ytShadowSubBox = null;
let ytFsSubBox = null;
let ytShadowSubLastText = '';
let ytShadowSubTimer = null;
let ytShadowSelecting = false;

function ytHydrateSubUiPrefs() {
  try {
    const st = rvSubStorageLocal();
    if (!st || typeof st.get !== 'function') return;
    st.get(YT_SUB_UI_PREFS_KEY).then(function (d) {
      const p = d && d[YT_SUB_UI_PREFS_KEY];
      if (!p || typeof p !== 'object') return;
      if (isFinite(p.fontSize) && p.fontSize >= 13 && p.fontSize <= 32) ytSubUiPrefs.fontSize = Math.round(p.fontSize);
      if (isFinite(p.offsetBottom) && p.offsetBottom >= 16 && p.offsetBottom <= 260) ytSubUiPrefs.offsetBottom = Math.round(p.offsetBottom);
      ytApplyShadowSubPrefs();
    }).catch(function () {});
  } catch (_) {}
}

function ytPersistSubUiPrefs() {
  try {
    const st = rvSubStorageLocal();
    if (st && typeof st.set === 'function') {
      Promise.resolve(st.set({ [YT_SUB_UI_PREFS_KEY]: { ...ytSubUiPrefs } })).catch(function () {});
    }
  } catch (_) {}
}

function ytApplyShadowSubPrefs() {
  try {
    const apply = function (box) {
      if (!box) return;
      const en = box.querySelector('.rv-yt-shadow-en');
      const zh = box.querySelector('.rv-yt-shadow-zh');
      if (en) en.style.fontSize = ytSubUiPrefs.fontSize + 'px';
      if (zh) zh.style.fontSize = Math.max(12, Math.round(ytSubUiPrefs.fontSize * 0.8)) + 'px';
    };
    apply(ytShadowSubBox);
    apply(ytFsSubBox);
    ytUpdatePlayerBottomCache();
    if (ytShadowSubBox) ytShadowSubBox.style.bottom = ytCachedBottom + 'px';
    if (ytFsSubBox) ytFsSubBox.style.bottom = ytSubUiPrefs.offsetBottom + 'px';
  } catch (_) {}
}

function ytUpdateShadowLoopBadge() {
  try {
    const hasAb = rvSub.abStart >= 0 && rvSub.abEnd >= rvSub.abStart;
    const text = hasAb
      ? 'A-B #' + (rvSub.abStart + 1) + '-' + (rvSub.abEnd + 1) + ' ✕'
      : (rvSub.loopCue ? '单句循环 ✕' : '');
    [ytShadowSubBox, ytFsSubBox].forEach(function (box) {
      if (!box) return;
      const b = box.querySelector('.rv-yt-loop-badge');
      if (!b) return;
      b.textContent = text;
      b.hidden = !text;
    });
  } catch (_) {}
}

function ytWireTokenDragLookup(container, rootForHit) {
  let dragStart = -1;
  let dragEnd = -1;
  const paintRange = function (a, b) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const spans = container.querySelectorAll('.rv-lc-w');
    for (let i = 0; i < spans.length; i++) {
      const idx = Number(spans[i].getAttribute('data-idx'));
      spans[i].classList.toggle('rv-lc-sel', a >= 0 && idx >= lo && idx <= hi);
    }
  };
  container.addEventListener('pointerdown', function (e) {
    const tok = e.target && e.target.closest ? e.target.closest('.rv-lc-w') : null;
    if (!tok) { dragStart = -1; dragEnd = -1; ytShadowSelecting = false; return; }
    e.stopPropagation();
    ytShadowSelecting = true;
    dragStart = Number(tok.getAttribute('data-idx'));
    dragEnd = dragStart;
    paintRange(dragStart, dragEnd);
  });
  container.addEventListener('pointermove', function (e) {
    if (dragStart < 0) return;
    const hit = (rootForHit && rootForHit.elementFromPoint) ? rootForHit.elementFromPoint(e.clientX, e.clientY) : e.target;
    const tok = hit && hit.closest ? hit.closest('.rv-lc-w') : null;
    if (!tok) return;
    const cur = Number(tok.getAttribute('data-idx'));
    if (!isNaN(cur) && cur !== dragEnd) {
      dragEnd = cur;
      paintRange(dragStart, dragEnd);
    }
  });
  const finish = function (e) {
    try {
      if (dragStart < 0) { paintRange(-1, -1); ytShadowSelecting = false; return; }
      e.preventDefault();
      e.stopPropagation();
      const lo = Math.min(dragStart, dragEnd >= 0 ? dragEnd : dragStart);
      const hi = Math.max(dragStart, dragEnd >= 0 ? dragEnd : dragStart);
      const spans = Array.prototype.slice.call(container.querySelectorAll('.rv-lc-w'));
      const picked = spans.filter(function (sp) {
        const idx = Number(sp.getAttribute('data-idx'));
        return idx >= lo && idx <= hi;
      });
      paintRange(-1, -1);
      dragStart = -1;
      dragEnd = -1;
      ytShadowSelecting = false;
      if (!picked.length) return;
      const phrase = picked.map(function (sp) { return sp.getAttribute('data-w') || sp.textContent || ''; }).join(' ').trim();
      const line = ytShadowSubLastText || '';
      if (!phrase || !/[A-Za-z]/.test(phrase)) return;
      const firstR = picked[0].getBoundingClientRect();
      const lastR = picked[picked.length - 1].getBoundingClientRect();
      const rect = {
        left: Math.min(firstR.left, lastR.left),
        top: Math.min(firstR.top, lastR.top),
        right: Math.max(firstR.right, lastR.right),
        bottom: Math.max(firstR.bottom, lastR.bottom),
        width: Math.max(20, Math.max(firstR.right, lastR.right) - Math.min(firstR.left, lastR.left)),
        height: Math.max(20, Math.max(firstR.bottom, lastR.bottom) - Math.min(firstR.top, lastR.top)),
      };
      const cueMeta = line ? ytCueMap.get(line) : null;
      const v = findPlayableVideo();
      const vSec = cueMeta && cueMeta.startMs != null ? Math.floor(cueMeta.startMs / 1000) : (v && isFinite(v.currentTime) ? Math.floor(v.currentTime) : null);
      const eSec = cueMeta && cueMeta.endMs != null ? Math.floor(cueMeta.endMs / 1000) : null;
      const mode = picked.length > 6 ? 'selection' : 'word';
      S.hooks.lookupAndShow(phrase, line, rect, mode, {
        fromCaption: true,
        captionLine: line,
        videoTimeSec: vSec,
        endTimeSec: eSec,
      }).then(function () {
        if (S.bubble && S.bubble.classList.contains('rv-show')) ytPauseForLookup();
      }).catch(function () {});
    } catch (_) {
      ytShadowSelecting = false;
    }
  };
  container.addEventListener('pointerup', finish);
  container.addEventListener('pointercancel', function () {
    paintRange(-1, -1);
    dragStart = -1;
    dragEnd = -1;
    ytShadowSelecting = false;
  });
}

function ytBuildOverlayInnerHtml() {
  const bSty = 'all:unset;cursor:pointer;padding:1px 6px;border-radius:5px;font-size:11px;background:rgba(255,255,255,0.14);color:rgba(255,255,255,0.92);line-height:1.4;';
  return (
    '<div class="rv-yt-shadow-bar" style="display:flex;justify-content:center;align-items:center;gap:4px;margin-bottom:3px;opacity:0;transition:opacity 0.15s ease;pointer-events:auto;">' +
      '<button type="button" data-yt-act="loop-clear" class="rv-yt-loop-badge" hidden style="all:unset;cursor:pointer;padding:1px 6px;border-radius:999px;font-size:10.5px;background:#fa6400;color:#fff;margin-right:2px;"></button>' +
      `<button type="button" data-yt-act="prev" title="上一句 ([)" style="${bSty}">‹</button>` +
      `<button type="button" data-yt-act="replay" title="重播本句 (R)" style="${bSty}">↺</button>` +
      `<button type="button" data-yt-act="next" title="下一句 (])" style="${bSty}">›</button>` +
      `<button type="button" data-yt-act="save" title="收藏本句 (S)" style="${bSty}">★</button>` +
      `<button type="button" data-yt-act="fdown" title="减小字号" style="${bSty}">A-</button>` +
      `<button type="button" data-yt-act="fup" title="增大字号" style="${bSty}">A+</button>` +
      `<button type="button" data-yt-act="up" title="字幕上移" style="${bSty}">▲</button>` +
      `<button type="button" data-yt-act="down" title="字幕下移" style="${bSty}">▼</button>` +
    '</div>' +
    '<p class="rv-yt-shadow-en"></p>' +
    '<p class="rv-yt-shadow-zh"></p>'
  );
}

function ytWireOverlayToolbar(box) {
  const bar = box.querySelector('.rv-yt-shadow-bar');
  box.addEventListener('pointerenter', function () {
    if (bar) bar.style.opacity = '1';
  });
  box.addEventListener('pointerleave', function () {
    if (bar) bar.style.opacity = '0';
  });
  if (bar) {
    bar.addEventListener('click', function (e) {
      const btn = e.target && e.target.closest ? e.target.closest('[data-yt-act]') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = btn.getAttribute('data-yt-act');
      if (act === 'prev') rvSubStepCue(-1);
      else if (act === 'replay') rvSubStepCue(0);
      else if (act === 'next') rvSubStepCue(1);
      else if (act === 'save') rvSubSaveCurrentCue();
      else if (act === 'fdown') {
        ytSubUiPrefs.fontSize = Math.max(13, ytSubUiPrefs.fontSize - 1);
        ytApplyShadowSubPrefs();
        ytPersistSubUiPrefs();
      } else if (act === 'fup') {
        ytSubUiPrefs.fontSize = Math.min(32, ytSubUiPrefs.fontSize + 1);
        ytApplyShadowSubPrefs();
        ytPersistSubUiPrefs();
      } else if (act === 'up') {
        ytSubUiPrefs.offsetBottom = Math.min(260, ytSubUiPrefs.offsetBottom + 14);
        ytApplyShadowSubPrefs();
        ytPersistSubUiPrefs();
      } else if (act === 'down') {
        ytSubUiPrefs.offsetBottom = Math.max(16, ytSubUiPrefs.offsetBottom - 14);
        ytApplyShadowSubPrefs();
        ytPersistSubUiPrefs();
      } else if (act === 'loop-clear') {
        rvSub.loopCue = false;
        rvSub.abStart = -1;
        rvSub.abEnd = -1;
        rvSub.abSelecting = false;
        rvSubSyncControlBtns();
        if (rvSub.open) rvSubRender();
        ytUpdateShadowLoopBadge();
        setStatus('已退出循环复读');
      }
    });
  }
}

function ytEnsureShadowSub() {
  if (!S.shadow) return null;
  if (ytShadowSubBox && ytShadowSubBox.isConnected) return ytShadowSubBox;
  const box = document.createElement('div');
  box.className = 'rv-yt-shadow-sub';
  box.hidden = true;
  box.innerHTML = ytBuildOverlayInnerHtml();
  ytWireOverlayToolbar(box);
  const enEl = box.querySelector('.rv-yt-shadow-en');
  if (enEl) ytWireTokenDragLookup(enEl, S.shadow);
  S.shadow.appendChild(box);
  ytShadowSubBox = box;
  ytApplyShadowSubPrefs();
  ytUpdateShadowLoopBadge();
  return box;
}

function ytNeedFsMirror() {
  try {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl) return null;
    if (S.host && fsEl.contains(S.host)) return null;
    return fsEl;
  } catch (_) {
    return null;
  }
}

function ytEnsureFsSub(fsEl) {
  if (!fsEl) return null;
  if (ytFsSubBox && ytFsSubBox.isConnected && ytFsSubBox.parentElement === fsEl) return ytFsSubBox;
  if (ytFsSubBox) { try { ytFsSubBox.remove(); } catch (_) {} ytFsSubBox = null; }
  const box = document.createElement('div');
  box.className = 'rv-yt-fs-sub';
  box.hidden = true;
  box.style.cssText =
    'position:fixed;left:50%;transform:translateX(-50%);bottom:' + ytSubUiPrefs.offsetBottom + 'px;' +
    'z-index:2147482997;max-width:min(860px,86vw);padding:7px 14px;border-radius:10px;' +
    'background:rgba(12,12,14,0.82);color:#fff;text-align:center;pointer-events:auto;user-select:none;' +
    'box-shadow:0 6px 20px rgba(0,0,0,0.45);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;';
  box.innerHTML = ytBuildOverlayInnerHtml();
  const en = box.querySelector('.rv-yt-shadow-en');
  const zh = box.querySelector('.rv-yt-shadow-zh');
  if (en) en.style.cssText = 'margin:0;line-height:1.42;font-size:' + ytSubUiPrefs.fontSize + 'px;';
  if (zh) zh.style.cssText = 'margin:3px 0 0;line-height:1.4;color:#ffd8a8;font-size:' + Math.max(12, Math.round(ytSubUiPrefs.fontSize * 0.8)) + 'px;';
  ytWireOverlayToolbar(box);
  if (en) ytWireTokenDragLookup(en, document);
  fsEl.appendChild(box);
  ytFsSubBox = box;
  ytUpdateShadowLoopBadge();
  return box;
}

function ytHideShadowOverlay() {
  if (ytShadowSubBox) ytShadowSubBox.hidden = true;
  if (ytFsSubBox) ytFsSubBox.hidden = true;
  ytShadowSubLastText = '';
}

let ytCachedBottom = 54;
let ytCachedLeft = null;
let ytCachedMaxWidth = 820;
let ytObservedPlayer = null;
let ytPlayerRo = null;
function ytUpdatePlayerBottomCache() {
  try {
    const p = ytObservedPlayer || ytFindPlayerEl();
    if (!p || p === document.body) {
      ytCachedBottom = ytSubUiPrefs.offsetBottom;
      ytCachedLeft = null;
      ytCachedMaxWidth = 820;
      return;
    }
    const pr = p.getBoundingClientRect();
    if (pr && pr.height > 80 && pr.width > 120) {
      ytCachedBottom = Math.max(24, Math.round(window.innerHeight - pr.bottom + ytSubUiPrefs.offsetBottom));
      ytCachedLeft = Math.round(pr.left + pr.width / 2);
      ytCachedMaxWidth = Math.min(820, Math.max(280, Math.round(pr.width * 0.88)));
    }
  } catch (_) {}
}
function ytEnsurePlayerRectObserver(player) {
  if (!player || player === document.body || player === ytObservedPlayer) return;
  ytObservedPlayer = player;
  ytUpdatePlayerBottomCache();
  try {
    if (typeof ResizeObserver !== 'undefined') {
      if (ytPlayerRo) ytPlayerRo.disconnect();
      ytPlayerRo = new ResizeObserver(ytUpdatePlayerBottomCache);
      ytPlayerRo.observe(player);
    }
    if (!ytEnsurePlayerRectObserver._wired) {
      ytEnsurePlayerRectObserver._wired = true;
      window.addEventListener('resize', ytUpdatePlayerBottomCache, { passive: true });
      window.addEventListener('scroll', ytUpdatePlayerBottomCache, { passive: true });
      document.addEventListener('fullscreenchange', function () {
        ytUpdatePlayerBottomCache();
        if (!ytNeedFsMirror() && ytFsSubBox) {
          try { ytFsSubBox.remove(); } catch (_) {}
          ytFsSubBox = null;
        }
        if (ytShadowActive()) ytSyncShadowSub();
      });
    }
  } catch (_) {}
}

function ytRenderShadowTokens(en) {
  const s = String(en || '');
  const re = /[A-Za-z][A-Za-z'\u2019-]*/g;
  const hlSet = (S.hlState && S.hlState.wordSet && S.hlState.wordSet.size) ? S.hlState.wordSet : null;
  let out = '';
  let last = 0;
  let idx = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out += escapeHtml(s.slice(last, m.index));
    const tok = m[0];
    const isHl = !!(hlSet && hlSet.has(tok.toLowerCase()));
    out += `<span class="rv-lc-w${isHl ? ' rv-yt-sub-hl' : ''}" data-idx="${idx}" data-w="${escapeAttr(tok)}">${escapeHtml(tok)}</span>`;
    idx++;
    last = re.lastIndex;
  }
  if (last < s.length) out += escapeHtml(s.slice(last));
  return out;
}

function ytSyncShadowSub(v) {
  try {
    if (!ytShadowActive()) {
      ytHideShadowOverlay();
      ytRestoreNativeCC();
      return;
    }
    if (ytShadowSelecting) return;
    const video = v || findPlayableVideo();
    if (!video) return;
    const tMs = (Number(video.currentTime) || 0) * 1000;
    const idx = rvSubFindCueIndexAt(rvSub.extractedCues, tMs);
    const cue = idx >= 0 ? rvSub.extractedCues[idx] : null;
    const active = cue && tMs >= cue.startMs && tMs <= cue.endMs + 150 ? cue : null;

    const fsEl = ytNeedFsMirror();
    const box = fsEl ? ytEnsureFsSub(fsEl) : ytEnsureShadowSub();
    if (fsEl && ytShadowSubBox) ytShadowSubBox.hidden = true;
    if (!fsEl && ytFsSubBox) ytFsSubBox.hidden = true;
    if (!box) return;

    if (!active || !active.text) {
      box.hidden = true;
      ytShadowSubLastText = '';
      return;
    }
    if (!fsEl) {
      const player = ytFindPlayerEl();
      ytEnsurePlayerRectObserver(player);
      const nextBottom = ytCachedBottom + 'px';
      if (box.style.bottom !== nextBottom) box.style.bottom = nextBottom;
      if (ytCachedLeft != null) {
        const nextLeft = ytCachedLeft + 'px';
        if (box.style.left !== nextLeft) box.style.left = nextLeft;
      }
      const nextMaxW = ytCachedMaxWidth + 'px';
      if (box.style.maxWidth !== nextMaxW) box.style.maxWidth = nextMaxW;
    }
    const enEl = box.querySelector('.rv-yt-shadow-en');
    const zhEl = box.querySelector('.rv-yt-shadow-zh');
    if (ytShadowSubLastText !== active.text || (enEl && !enEl.childNodes.length)) {
      ytShadowSubLastText = active.text;
      if (enEl) enEl.innerHTML = ytRenderShadowTokens(active.text);
      if (!ytSub.cache.has(active.text)) {
        ytTranslateNow(active.text);
        if (!ytSub.prefetchRunning) ytPrefetchSubtitles(idx);
      }
    }
    const zh = ytSub.cache.get(active.text) || '';
    if (zhEl) {
      zhEl.textContent = zh;
      zhEl.hidden = !zh;
    }
    box.hidden = false;
    // Suppress legacy .rv-yt-zh & native YouTube CC visually while Shadow overlay is active
    if (ytSub.overlay && ytSub.overlay.style.display !== 'none') ytShowZh('');
    const nativeCC = document.querySelector('.ytp-caption-window-container');
    if (nativeCC && nativeCC.style.opacity !== '0') nativeCC.style.opacity = '0';
  } catch (_) {}
}

let ytHookWired = false;
function ytWireMainHook() {
  if (ytHookWired || !ytIsWatch()) return;
  ytHookWired = true;
  try {
    if (ctxAlive()) {
      chrome.runtime.sendMessage({ type: 'INJECT_YT_MAIN_HOOK' }).then(function () {
        setTimeout(ytRequestMainHookPull, 60);
      }).catch(function () {});
    }
    window.addEventListener('message', function (e) {
      try {
        if (e.source !== window || e.origin !== location.origin) return;
        const d = e.data;
        if (!d || d.__rvYtHook !== 1) return;
        const curVid = ytCurrentVideoId();
        if (d.type === 'RV_YT_TRACKS' && Array.isArray(d.tracks) && d.tracks.length) {
          const msgVid = String(d.videoId || curVid || '');
          ytStoreTracks(msgVid, d.tracks);
          // 仅当匹配当前视频且当前视频尚未提取 cues 时拉取最佳轨（不因旧视频 cues 阻塞）
          if (msgVid && curVid && msgVid === curVid && rvSub.extractedKey !== curVid) {
            const best = rvPickBestTrack(d.tracks);
            if (best) ytLoadTrackObject(best, curVid);
          }
        } else if (d.type === 'RV_YT_TIMEDTEXT' && Array.isArray(d.events) && d.events.length) {
          const msgVid = String(d.videoId || '');
          // 严格校验 videoId，防止预览播放器/后台请求串台
          if (msgVid && curVid && msgVid !== curVid) return;
          const cues = ytNormalizeTimedtextEvents(d.events);
          if (cues.length) {
            const vidKey = msgVid || curVid || location.href;
            if (vidKey) {
              const rec = ytTrackStore.get(vidKey) || { tracks: rvSub.tracks || [] };
              rec.cues = cues;
              if (d.lang) rec.activeTrackKey = String(d.lang) + ':' + String(d.kind || '');
              ytTrackStore.set(vidKey, rec);
              if (rec.activeTrackKey) rvSub.activeTrackKey = rec.activeTrackKey;
            }
            rvApplyExtractedCues(cues, vidKey);
          }
        }
      } catch (_) {}
    });
  } catch (_) {}
}

let twitchChatWired = false;
function initTwitchChatGlossing() {
  if (twitchChatWired || !isTwitchSite() || settings.twitchEnabled === false) return;
  twitchChatWired = true;
  try {
    ensureSlangDict();
    const CHAT_LINE_SEL = '.chat-line__message, [data-a-target="chat-line-message"]';
    const CHAT_LOG_SEL = '.chat-scrollable-area__message-container, [data-a-target="chat-scrollable-area__message-container"]';
    const annotateMsg = function (msgEl) {
      try {
        if (!msgEl || msgEl.dataset.rvTwitchDone) return;
        msgEl.dataset.rvTwitchDone = '1';
        const emotes = msgEl.querySelectorAll('img[alt]');
        for (let i = 0; i < emotes.length; i++) {
          const img = emotes[i];
          const alt = String(img.getAttribute('alt') || '').trim();
          if (!alt) continue;
          const hit = lookupSlangSync(alt);
          if (hit && hit.meaning) img.title = alt + '：' + hit.meaning;
        }
        // Gloss up to 2 text slang/acronym tokens inline via .rv-twitch-chat-gloss pill
        const textFragSel = '[data-a-target="chat-message-text"], .text-fragment';
        const textEls = msgEl.querySelectorAll(textFragSel);
        let glossAdded = 0;
        const seenSlang = new Set();
        for (let ti = 0; ti < textEls.length && glossAdded < 2; ti++) {
          const rawTxt = String(textEls[ti].textContent || '');
          const toks = rawTxt.match(/[A-Za-z][A-Za-z0-9']{1,18}/g) || [];
          for (let wi = 0; wi < toks.length && glossAdded < 2; wi++) {
            const tok = toks[wi];
            const low = tok.toLowerCase();
            if (seenSlang.has(low) || low.length < 2) continue;
            const hit = lookupSlangSync(tok);
            if (!hit || !hit.meaning) continue;
            seenSlang.add(low);
            const badge = document.createElement('span');
            badge.className = 'rv-twitch-chat-gloss';
            badge.setAttribute('data-w', tok);
            badge.title = tok + '：' + hit.meaning;
            badge.textContent = tok + '·' + String(hit.meaning).split(/[；;（(]/)[0].slice(0, 8);
            msgEl.appendChild(badge);
            glossAdded++;
          }
        }
      } catch (_) {}
    };
    document.querySelectorAll(CHAT_LINE_SEL).forEach(annotateMsg);
    const pendingChat = [];
    let chatRaf = 0;
    const flushChatQueue = function () {
      chatRaf = 0;
      const slice = pendingChat.length > 40 ? pendingChat.splice(-40) : pendingChat.splice(0, pendingChat.length);
      pendingChat.length = 0;
      for (let i = 0; i < slice.length; i++) annotateMsg(slice[i]);
    };
    const queueNode = function (n) {
      if (!n || n.nodeType !== 1) return;
      if (n.matches && n.matches(CHAT_LINE_SEL)) pendingChat.push(n);
      else if (n.querySelectorAll) {
        const list = n.querySelectorAll(CHAT_LINE_SEL);
        for (let k = 0; k < list.length; k++) pendingChat.push(list[k]);
      }
    };
    let observedTarget = document.querySelector(CHAT_LOG_SEL) || document.body;
    const mo = new MutationObserver(function (muts) {
      if (observedTarget === document.body) {
        const chatLog = document.querySelector(CHAT_LOG_SEL);
        if (chatLog && chatLog.isConnected) {
          try { mo.disconnect(); mo.observe(chatLog, { childList: true, subtree: true }); observedTarget = chatLog; } catch (_) {}
        }
      }
      for (let i = 0; i < muts.length; i++) {
        const nodes = muts[i].addedNodes || [];
        for (let j = 0; j < nodes.length; j++) queueNode(nodes[j]);
      }
      if (pendingChat.length && !chatRaf) {
        chatRaf = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(flushChatQueue)
          : setTimeout(flushChatQueue, 16);
      }
    });
    if (observedTarget) mo.observe(observedTarget, { childList: true, subtree: true });
    // Clicking an emote or .rv-twitch-chat-gloss badge opens lookup bubble cleanly
    document.addEventListener('click', function (e) {
      try {
        const gloss = e.target && e.target.closest ? e.target.closest('.rv-twitch-chat-gloss') : null;
        const msgEl = e.target && e.target.closest ? e.target.closest(CHAT_LINE_SEL) : null;
        if (gloss) {
          e.preventDefault();
          e.stopPropagation();
          const w = String(gloss.getAttribute('data-w') || '').trim();
          if (w) {
            const line = msgEl ? String(msgEl.textContent || '').replace(/\s+/g, ' ').trim() : w;
            S.hooks.lookupAndShow(w, line, gloss.getBoundingClientRect(), 'word', { fromCaption: true, captionLine: line }).catch(function () {});
          }
          return;
        }
        if (!msgEl) return;
        const emoteImg = e.target && e.target.tagName === 'IMG' && e.target.alt ? e.target : null;
        if (emoteImg) {
          const alt = String(emoteImg.alt || '').trim();
          if (alt) {
            e.stopPropagation();
            const r = emoteImg.getBoundingClientRect();
            const line = String(msgEl.textContent || '').replace(/\s+/g, ' ').trim();
            S.hooks.lookupAndShow(alt, line, r, 'word', { fromCaption: true, captionLine: line }).catch(function () {});
          }
        }
      } catch (_) {}
    }, true);
  } catch (_) {}
}

async function html5ExtractTracks(v) {
  try {
    if (!v) return;
    const cues = [];
    let pickedTrack = null;
    if (v.textTracks && v.textTracks.length) {
      const list = Array.prototype.slice.call(v.textTracks);
      pickedTrack = list.find(function (t) {
        return (t.kind === 'subtitles' || t.kind === 'captions') && /^en/i.test(t.language || '');
      }) || list.find(function (t) {
        return t.kind === 'subtitles' || t.kind === 'captions';
      }) || list[0];
      if (pickedTrack) {
        if (pickedTrack.mode === 'disabled') {
          try { pickedTrack.mode = 'hidden'; } catch (_) {}
        }
        const readLiveCues = function () {
          if (!pickedTrack.cues || !pickedTrack.cues.length) return false;
          const out = [];
          for (let i = 0; i < pickedTrack.cues.length; i++) {
            const c = pickedTrack.cues[i];
            const text = String(c.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            out.push({ startMs: Math.round(c.startTime * 1000), endMs: Math.round(c.endTime * 1000), text: text });
          }
          if (out.length) rvApplyExtractedCues(out, v.currentSrc || location.href);
          return out.length > 0;
        };
        readLiveCues();
        try {
          pickedTrack.addEventListener('cuechange', function () {
            if (!rvSub.extractedCues.length) readLiveCues();
            rvUpdateHtml5Overlay(v);
          });
        } catch (_) {}
      }
    }
    if (!cues.length && !rvSub.extractedCues.length) {
      const trackEls = v.querySelectorAll ? Array.prototype.slice.call(v.querySelectorAll('track')) : [];
      const trEl = trackEls.find(function (t) { return /^en/i.test(t.srclang || ''); }) || trackEls[0];
      const src = trEl && trEl.getAttribute('src');
      if (src) {
        const url = new URL(src, location.href).href;
        const res = await fetch(url).catch(function () { return null; });
        if (res && res.ok) {
          const raw = await res.text();
          const parsed = rvParseVttOrSrt(raw);
          if (parsed.length) rvApplyExtractedCues(parsed, url);
        }
      }
    }
    if (ytSub.site === 'html5-track') {
      rvSubBindVideo();
      rvUpdateHtml5Overlay(v);
    }
  } catch (_) {}
}

function rvExtractSubtitles() {
  if (ytSub.site === 'youtube') ytExtractTracks();
  const v = findPlayableVideo();
  if (v) {
    if ((v.textTracks && v.textTracks.length) || (v.querySelector && v.querySelector('track'))) {
      html5ExtractTracks(v);
    }
    try {
      if (v.textTracks && typeof v.textTracks.addEventListener === 'function' && !v.__rvAddTrackWired) {
        v.__rvAddTrackWired = true;
        v.textTracks.addEventListener('addtrack', function () {
          html5ExtractTracks(v);
        });
      }
    } catch (_) {}
  }
}

let ytSeekWired = false;
function ytWireSeekMessage() {
  if (ytSeekWired) return;
  ytSeekWired = true;
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
        if (!msg || msg.type !== 'SEEK_VIDEO_TIME') return;
        try {
          const reqVid = msg.videoId ? String(msg.videoId).trim() : '';
          const curVid = ytCurrentVideoId();
          if (reqVid && curVid && reqVid !== curVid) {
            sendResponse({ ok: false, reason: 'video_mismatch' });
            return false;
          }
          const v = findPlayableVideo();
          if (!v) {
            sendResponse({ ok: false, reason: 'no_video' });
            return false;
          }
          const targetSec = Math.max(0, Number(msg.sec) || 0);
          v.currentTime = targetSec;
          rvSub.shadowLastPaused = -1;
          if (ytShadowActive()) ytSyncShadowSub(v);
          if (rvSub.open) rvSubSyncCurrent(true);
          setStatus('已跳转至 ' + ytFmtClock(targetSec));
          sendResponse({ ok: true, currentTime: v.currentTime });
        } catch (err) {
          try { sendResponse({ ok: false, error: String((err && err.message) || err) }); } catch (_) {}
        }
        return false;
      });
    }
  } catch (_) {}
}

let ytNavWired = false;
let genericSpaWired = false;
let genericLastUrl = '';
function rvResetVideoState() {
  ytSub.prefetchGen++;
  ytSub.prefetchRunning = false;
  rvSub.extractedCues = [];
  rvSub.extractedKey = '';
  rvSub.tracks = [];
  rvSub.activeTrackKey = '';
  rvSub.lastCueIdx = -1;
  rvSub.lastCueTimeMs = -1;
  rvSub.shadowLastPaused = -1;
  rvSub.abStart = -1;
  rvSub.abEnd = -1;
  rvSub.abSelecting = false;
  rvSub.rowEls.clear();
  rvSub.activeRowIdx = -1;
  rvSubSeenRows.clear();
  ytReplayMap.clear();
  ytCueMap.clear();
  ytSub.lastKey = '';
  ytSub.lastFail = null;
  ytSub.pending = '';
  ytShowZh('');
  ytHideShadowOverlay();
  ytRestoreNativeCC();
  ytUpdateShadowLoopBadge();
}

function ytWireSpaNav() {
  if (ytNavWired) return;
  if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname || '')) return;
  ytNavWired = true;
  try {
    window.addEventListener('yt-navigate-finish', function () {
      rvResetVideoState();
      if (ytIsWatch()) {
        if (!ytSub.site) {
          ytInit().catch(function () {});
        } else {
          ytHydrateVideoCache().catch(function () {});
          ytExtractTracks(false);
          rvSubBindVideo();
          if (ytSub.on) {
            ytStop();
            ytStart();
          }
        }
      } else if (ytSub.site === 'youtube') {
        ytStop();
      }
    });
  } catch (_) {}
}

function rvWireGenericSpaNav() {
  if (genericSpaWired) return;
  if (/(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname || '')) return;
  genericSpaWired = true;
  genericLastUrl = location.pathname + location.search;
  const check = function () {
    const cur = location.pathname + location.search;
    if (cur === genericLastUrl) return;
    genericLastUrl = cur;
    rvResetVideoState();
    setTimeout(function () {
      rvExtractSubtitles();
      if (ytSub.on) {
        ytStop();
        ytStart();
      }
    }, 600);
  };
  try {
    window.addEventListener('popstate', check);
    setInterval(check, 2500);
  } catch (_) {}
}

let xVideoProbeWired = false;
function rvWireXVideoProbe() {
  if (xVideoProbeWired || !isXSite()) return;
  xVideoProbeWired = true;
  let lastCheck = 0;
  const probe = function () {
    if (ytSub.site) return;
    const now = Date.now();
    if (now - lastCheck < 1200) return;
    lastCheck = now;
    if (videoHasTextTracks()) {
      ytInit().catch(function () {});
    }
  };
  try {
    window.addEventListener('scroll', probe, { passive: true });
    document.addEventListener('click', probe, { passive: true });
  } catch (_) {}
}

async function ytInit() {
  ytWireSeekMessage();
  ytWireSpaNav();
  ytWireMainHook();
  if (isTwitchSite()) initTwitchChatGlossing();
  let site = ytSiteRow(); // R14：YouTube watch 或 host 表命中的通用视频站
  if (!site) {
    if (isXSite()) {
      rvWireXVideoProbe();
      return;
    }
    // host 正则命中但 <video> 尚未挂载（SPA 晚渲染/播放器迟建）：R153 有界重探测
    const hn = String(location.hostname || '');
    const hostHit = CAPTION_HOST_ROWS.some((r) => r.re.test(hn));
    if (!hostHit) return;
    const deadline = Date.now() + 30000;
    while (!(site = ytSiteRow()) && Date.now() < deadline) {
      await new Promise(function (res) { setTimeout(res, 2000); });
    }
    if (!site) return;
  }
  ytSub.site = site.key;
  ytSub.row = site.row;
  rvWireGenericSpaNav();
  ytHydrateSubUiPrefs();
  try {
    const d = await chrome.storage.local.get(YT_SUB_KEY);
    ytSub.on = !!d[YT_SUB_KEY];
  } catch (_) { ytSub.on = false; }
  ytHydrateVideoCache().catch(function () {});
  ytBuildToggle();
  rvExtractSubtitles();
  rvSubBindVideo();
  if (ytSub.on) ytStart();
  if (ytSub.site === 'youtube' && !ytShadowSubTimer) {
    ytShadowSubTimer = setInterval(function () {
      if (ytShadowActive()) {
        ytSyncShadowSub();
      } else if ((ytShadowSubBox && !ytShadowSubBox.hidden) || (ytFsSubBox && !ytFsSubBox.hidden)) {
        ytHideShadowOverlay();
        ytRestoreNativeCC();
      }
    }, 220);
  }
}

// —— 页内生词荧光标记（1.6 R2 pageHighlight）——
// 打开文章时把生词本里已有的词在正文中低调标出（阅读时「原来这词我查过」的回顾感）。
// 全链路静默降级：GET_VOCAB 失败/空列表 → 不标；超大页面 → 整页跳过；绝不影响正文渲染。
// R66：增 .textLayer——PDF 阅读器正文容器（PDF.js 文本层全 span、无 p/li），不加的话

S.ytSub = ytSub;
S.rvSub = rvSub;
S.rvSubSeenRows = rvSubSeenRows;

export {
  YT_SUB_KEY,
  ytSub,
  rvSub,
  RV_SUB_SPEEDS,
  rvSubSeenRows,
  findVideoNear,
  findPlayableVideo,
  videoHasTextTracks,
  ytStart,
  ytStop,
  ytSubHintHasRows,
  ytSubHintClear,
  ytSubHintFire,
  ytSchedule,
  ytTranslateNow,
  ytLineStartClock,
  ytPauseForLookup,
  ytCaptionLookup,
  ytReplayCurrent,
  ytFmtTwitchVodTime,
  ytUrlWithTimestamp,
  ytSaveSentence,
  rvSubStorageLocal,
  rvSubSyncControlBtns,
  rvSubRenderSoon,
  rvSubClosePanel,
  rvSubToggle,
  rvSubBtnState,
  rvSubStepCue,
  rvSubHandleHotkey,
  rvSubCollectRows,
  ytNormalizeTimedtextEvents,
  ytInit,
};
