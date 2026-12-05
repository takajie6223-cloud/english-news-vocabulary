import { S, settings, readIsTop, readState, readHost, readYmd } from './site-gate.js';
import { isFullscreenActive } from './ui-shell.js';
import { headFromDblclick } from './hit-test.js';
import { lookupAndShow } from './lookup-bubble.js';
import {
  ytSaveSentence,
  ytSub,
  findPlayableVideo,
  rvSub,
  rvSubSeenRows,
  ytSubHintHasRows,
  ytSubHintClear,
  ytSubHintFire,
  RV_SUB_SPEEDS,
} from './video-subtitles.js';
import {
  paraPersist,
  paraArticleKey,
  paraPersistFlush,
  paraState,
  PARA_PAGE_LIMIT,
} from './para-bilingual.js';
import { rvReader, RV_READER_WIDTHS } from './pure-reader.js';
import { liveCap, liveCapIsFrozen } from './livecap.js';

// 自动化验证钩子（不暴露密钥）；同步纯数据便于无头断言
export function syncDebug() {
  window.__rvState = {
    head: (S.current && S.current.head) || '',
    visible: !!(S.bubble && S.bubble.classList.contains('rv-show')),
    meaning: (S.current && S.current.result && S.current.result.meaning) || '',
    bubbleText: (S.bubble && S.bubble.textContent) || '',
  };
}
export function installDebugProbe() {
  window.__rvDebug = {
  peek: function (x, y) {
    try { return headFromDblclick(x, y); } catch (e) { return 'ERR:' + e.message; }
  },
  lookupNow: function (x, y) {
    const h = headFromDblclick(x, y);
    if (h) lookupAndShow(h, '', { left: x, top: y, bottom: y + 24, right: x + 24, width: 24, height: 24 }).catch(function () {});
    return h;
  },
  head: () => (S.current && S.current.head) || '',
  visible: () => !!(S.bubble && S.bubble.classList.contains('rv-show')),
  meaning: () => (S.current && S.current.result && S.current.result.meaning) || '',
  bubbleText: () => (S.bubble && S.bubble.textContent) || '',
  bubbleRect: () => {
    if (!S.bubble) return null;
    const r = S.bubble.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      inViewport:
        r.width > 0 &&
        r.height > 0 &&
        r.top >= -2 &&
        r.left >= -2 &&
        r.bottom <= window.innerHeight + 2 &&
        r.right <= window.innerWidth + 2,
    };
  },
  saveBtnRect: () => {
    if (!S.shadow || !S.bubble) return null;
    const b = S.shadow.getElementById('rv-save');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      pe: getComputedStyle(b).pointerEvents,
      bubblePE: getComputedStyle(S.bubble).pointerEvents,
      shown: S.bubble.classList.contains('rv-show'),
    };
  },
  // 任意气泡按钮矩形（1.6：无头测试点「本句重播」等新按钮用）
  btnRectById: (id) => {
    if (!S.shadow || !S.bubble) return null;
    const b = S.shadow.getElementById(String(id || ''));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  },
  // 1.7 收句函数探针：无头测试直接触达 ytSaveSentence（current 由真实字幕取词设置），
  // 断言 SAVE_WORD entry.url 的时间戳构造
  ytSaveSentenceProbe: function () { return ytSaveSentence(null); },
  // 1.8 深色模式探针：气泡是否挂着 .rv-dark（闭式 Shadow DOM 外部摸不到，供无头断言）
  theme: function () {
    try { return !!(S.bubble && S.bubble.classList.contains('rv-dark')); } catch (_) { return false; }
  },
  // R10 探针：AI 补查按钮状态（null=未渲染；闭式 Shadow DOM 外部摸不到）
  aiBtnState: function () {
    try {
      const b = S.shadow.getElementById('rv-ai');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { text: b.textContent, disabled: !!b.disabled, title: b.getAttribute('title') || '', w: r.width };
    } catch (_) { return null; }
  },
  // R10 探针：选区气泡英文原文块显隐（display 值 + 实占高度；null=无该块）
  sentEnState: function () {
    try {
      const el = S.shadow.getElementById('rv-sentence-en');
      if (!el) return null;
      return { display: el.style.display || '', h: el.getBoundingClientRect().height };
    } catch (_) { return null; }
  },
  // R10 探针：dock「段」按钮是否处于段译进行中呼吸态（.rv-working）
  paraBtnWorking: function () {
    try {
      const b = S.shadow.getElementById('rv-para-btn');
      return !!(b && b.classList.contains('rv-working'));
    } catch (_) { return false; }
  },
  // R14 探针：「译」开关状态与矩形（闭式 Shadow DOM 外部摸不到）。rect 供「开关位于
  // 播放器容器右下角」断言；site 为站点判定结果；right/bottom 为通用站贴角内联偏移
  ytToggleState: function () {
    try {
      const b = ytSub.toggleEl;
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return {
        text: b.textContent,
        on: ytSub.on,
        site: ytSub.site || '',
        right: b.style.right || '',
        bottom: b.style.bottom || '',
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      };
    } catch (_) { return null; }
  },
  // R14 探针：当前按「最近字幕上下文」解析到的 video（findPlayableVideo 无头断言用）
  videoProbe: function () {
    try {
      const v = findPlayableVideo();
      return v ? { id: v.id || '' } : null;
    } catch (_) { return null; }
  },
  // 1.10 审计探针：settings 原型必须仍是 Object.prototype
  //（safeAssign 挡住 SETTINGS_UPDATED/GET_SETTINGS 里的自有 __proto__ 键换原型）
  settingsProtoOk: function () {
    try { return Object.getPrototypeOf(settings) === Object.prototype; } catch (_) { return false; }
  },
  // R15 探针：阅读时长统计状态（iframe 实例 isTop=false 且 on=false；无头断言用）
  readStats: function () {
    return {
      isTop: readIsTop(),
      enabled: readState.enabled,
      on: readState.on,
      timerActive: !!readState.timer,
      tickMs: readState.tickMs,
      tailMin: readState.tailMin,
      segActive: !!readState.segStart,
      segMs: readState.segStart ? Math.max(0, Date.now() - readState.segStart) : 0,
      host: readHost(),
      ymd: readYmd(),
    };
  },
  // R18 探针：段译持久缓存状态（装载/镜像条数/命中数/脏标记；null=模块异常）
  paraPersist: function () {
    try {
      return {
        loaded: paraPersist.loaded,
        articleKey: paraArticleKey(),
        mirrorSize: paraPersist.segs.size,
        dirty: paraPersist.dirty,
        flushing: paraPersist.flushing,
        hits: paraPersist.hits,
      };
    } catch (_) { return null; }
  },
  // R18 探针：强制立即落盘（跳过防抖等待；与 hide/pagehide 兜底同路径）。返回 Promise
  paraPersistFlush: function () {
    try { return paraPersistFlush(); } catch (_) { return Promise.resolve(); }
  },
  // R18 探针：dock「段」按钮完整状态（rv-on 开关描边 + working 呼吸态；闭式 Shadow DOM 外摸不到）
  paraBtnInfo: function () {
    try {
      const b = S.shadow && S.shadow.getElementById('rv-para-btn');
      if (!b) return null;
      return {
        on: !!paraState.on,
        working: !!b.classList.contains('rv-working'),
        rvOn: !!b.classList.contains('rv-on'),
      };
    } catch (_) { return null; }
  },
  // R28 探针：dock「导出」按钮（文案/title，null=未渲染）+ 「段」按钮不受影响 +
  // 气泡 status 行文本（null=气泡未渲染过）+ 最近一次导出内容（生产 undefined，仅测试消费）。
  // R55：加 htmlBtn 键（dock「HTML」按钮文案/title，null=未渲染；既有键一律不动）
  paraExportInfo: function () {
    try {
      const b = S.shadow && S.shadow.getElementById('rv-para-export');
      const hb = S.shadow && S.shadow.getElementById('rv-para-export-html');
      const pb = S.shadow && S.shadow.getElementById('rv-para-btn');
      const st = S.shadow && S.shadow.getElementById('rv-status');
      return {
        btn: b ? { text: b.textContent, title: b.getAttribute('title') || '' } : null,
        htmlBtn: hb ? { text: hb.textContent, title: hb.getAttribute('title') || '' } : null,
        paraBtn: pb ? { text: pb.textContent, rvOn: pb.classList.contains('rv-on') } : null,
        status: st ? st.textContent : null,
        lastExport: typeof window.__rvParaLastExport === 'undefined' ? undefined : window.__rvParaLastExport,
      };
    } catch (_) { return null; }
  },
  // R45 测试钩子（仅供测试，生产链路不调用）：读/直置段译额度计数 processed——导出补译的
  // 剩余额度 = PARA_PAGE_LIMIT − processed（额度不足场景用直置构造，如 paraQuota(38)）。
  // 顺带回 on/processed/limit/queue/busy 快照；不传参即纯读。null=模块异常。
  paraQuota: function (n) {
    try {
      if (typeof n === 'number' && isFinite(n) && n >= 0) paraState.processed = Math.floor(n);
      return {
        on: !!paraState.on,
        processed: paraState.processed,
        limit: PARA_PAGE_LIMIT,
        queue: paraState.queue.length,
        busy: !!paraState.busy,
      };
    } catch (_) { return null; }
  },
  // R39 探针：字幕逐句列表浮层状态（闭式 Shadow DOM 外部摸不到，供无头断言）。
  // rows 带每行 time/en/zh/star/cur 与行/★ 矩形（无头点击用）；empty 为空态文案
  subListInfo: function () {
    try {
      const b = S.shadow && S.shadow.getElementById('rv-sub-list');
      const panel = S.shadow && S.shadow.getElementById('rv-sublist-panel');
      const body = S.shadow && S.shadow.getElementById('rv-sublist-body');
      const closeBtn = S.shadow && S.shadow.getElementById('rv-sublist-close');
      const closeR = closeBtn ? closeBtn.getBoundingClientRect() : null;
      const btnR = b ? b.getBoundingClientRect() : null;
      if (!panel) {
        return {
          built: false, open: false, panelHidden: true, rows: [],
          btn: b ? { text: b.textContent, title: b.getAttribute('title') || '', on: b.classList.contains('rv-on') } : null,
          btnRect: btnR ? { left: btnR.left, top: btnR.top, width: btnR.width, height: btnR.height } : null,
          closeRect: closeR ? { left: closeR.left, top: closeR.top, width: closeR.width, height: closeR.height } : null,
        };
      }
      const pr = panel.getBoundingClientRect();
      const countEl = panel.querySelector('#rv-sublist-count');
      const liveEl = panel.querySelector('#rv-sublist-live');
      const rowEls = body ? Array.prototype.slice.call(body.querySelectorAll('.rv-sublist-row')) : [];
      return {
        built: true,
        open: !!rvSub.open,
        panelHidden: !!panel.hidden,
        role: panel.getAttribute('role') || '',
        aria: panel.getAttribute('aria-label') || '',
        dark: panel.classList.contains('rv-dark'),
        rect: { left: pr.left, top: pr.top, width: pr.width, height: pr.height },
        count: countEl ? countEl.textContent : '',
        live: liveEl ? liveEl.textContent : '', // R40：采集态提示（「· 采集中」/空）
        empty: body ? ((body.querySelector('.rv-sublist-empty') || {}).textContent || null) : null,
        btn: b ? { text: b.textContent, title: b.getAttribute('title') || '', on: b.classList.contains('rv-on') } : null,
        btnRect: btnR ? { left: btnR.left, top: btnR.top, width: btnR.width, height: btnR.height } : null,
        closeRect: closeR ? { left: closeR.left, top: closeR.top, width: closeR.width, height: closeR.height } : null,
        rows: rowEls.map(function (el) {
          const timeEl = el.querySelector('.rv-sublist-time');
          const enEl = el.querySelector('.rv-sublist-en');
          const zhEl = el.querySelector('.rv-sublist-zh');
          const star = el.querySelector('.rv-sublist-star');
          const rr = el.getBoundingClientRect();
          const sr = star ? star.getBoundingClientRect() : null;
          return {
            i: Number(el.getAttribute('data-i')),
            time: timeEl ? timeEl.textContent : '',
            en: enEl ? enEl.textContent : '',
            zh: zhEl ? zhEl.textContent : '',
            star: star ? star.textContent : '',
            starOn: !!(star && star.classList.contains('rv-sublist-star-on')),
            cur: el.classList.contains('rv-sublist-cur'),
            rect: { left: rr.left, top: rr.top, width: rr.width, height: rr.height },
            starRect: sr ? { left: sr.left, top: sr.top, width: sr.width, height: sr.height } : null,
          };
        }),
      };
    } catch (_) { return null; }
  },
  // R40 探针：会话累计行缓存（size + 明细快照，Map 插入序=入库序；无头断言用，生产不消费）
  subSeenInfo: function () {
    try {
      const rows = [];
      rvSubSeenRows.forEach(function (v) { rows.push({ start: v.start, text: v.text }); });
      return { size: rvSubSeenRows.size, rows: rows };
    } catch (_) { return null; }
  },
  // R50 F4 探针：无字幕提示定时器状态（pending=定时器在途 / on=译开关 / rows=行可见口径快照）
  ytSubHintInfo: function () {
    try {
      return { pending: !!ytSub.hintTimer, on: ytSub.on, rows: ytSubHintHasRows() };
    } catch (_) { return null; }
  },
  // R50 F4 测试钩子（仅供测试，生产链路不调用）：手动触发「到点检查」——清掉在途定时器
  // 并直接执行 ytSubHintFire，测试无需真等 1.5s
  ytSubHintFireNow: function () {
    try { ytSubHintClear(); ytSubHintFire(); return true; } catch (_) { return false; }
  },
  // R155 测试钩子（仅供测试，生产链路不调用）：气泡对话语义属性快照（闭式 shadow 外部摸不到）
  bubbleA11y: function () {
    try {
      return S.bubble ? { role: S.bubble.getAttribute('role'), label: S.bubble.getAttribute('aria-label') } : null;
    } catch (_) { return null; }
  },
  dockInfo: function () {
    try {
      const closeBtn = S.shadow && S.shadow.getElementById('rv-dock-close');
      const dr = S.dock ? S.dock.getBoundingClientRect() : null;
      const cr = closeBtn ? closeBtn.getBoundingClientRect() : null;
      return {
        exists: !!S.dock,
        hidden: !!S.dockHidden,
        fullscreen: isFullscreenActive(),
        visible: !!(S.dock && !S.dock.hidden && !S.dock.classList.contains('rv-dock-hidden') && dr && dr.width > 0 && dr.height > 0),
        rect: dr ? { left: dr.left, top: dr.top, width: dr.width, height: dr.height } : null,
        closeBtn: closeBtn ? {
          text: closeBtn.textContent,
          ariaLabel: closeBtn.getAttribute('aria-label') || '',
          title: closeBtn.getAttribute('title') || '',
          rect: cr ? { left: cr.left, top: cr.top, width: cr.width, height: cr.height } : null,
        } : null,
      };
    } catch (_) { return null; }
  },
  subControlsInfo: function () {
    try {
      const p = rvSub.panel;
      return {
        loopCue: !!rvSub.loopCue,
        shadowPause: !!rvSub.shadowPause,
        followPlay: !!rvSub.followPlay,
        speed: RV_SUB_SPEEDS[rvSub.speedIdx],
        extractedCount: rvSub.extractedCues.length,
        searchQuery: rvSub.searchQuery || '',
        html5Caption: rvSub.html5Overlay ? rvSub.html5Overlay.textContent : '',
        hasLoopBtn: !!(p && p.querySelector('#rv-sublist-loop')),
        hasShadowBtn: !!(p && p.querySelector('#rv-sublist-shadow')),
        hasExportSrt: !!(p && p.querySelector('#rv-sublist-export-srt')),
      };
    } catch (_) { return null; }
  },
  readerInfo: function () {
    try {
      const b = S.shadow && S.shadow.getElementById('rv-reader-btn');
      return {
        open: !!rvReader.open,
        blocks: rvReader.blocks,
        title: rvReader.title,
        fontSize: rvReader.fontSize,
        theme: rvReader.theme,
        width: RV_READER_WIDTHS[rvReader.widthIdx] || 700,
        btnOn: !!(b && b.classList.contains('rv-on')),
      };
    } catch (_) { return null; }
  },
  hlTipInfo: function () {
    try {
      return {
        shown: !!(S.hlTip && S.hlTip.classList.contains('rv-show')),
        text: S.hlTip ? S.hlTip.textContent : '',
        marks: document.querySelectorAll('mark.rv-hl').length,
      };
    } catch (_) { return null; }
  },
  liveCapInfo: function () {
    try {
      return {
        active: !!liveCap.active,
        status: liveCap.status,
        backend: liveCap.backend,
        frozen: liveCapIsFrozen(),
        text: liveCap.currentEn,
        zh: liveCap.zhMap.get(liveCap.currentEn) || '',
      };
    } catch (_) { return null; }
  },
};
}
