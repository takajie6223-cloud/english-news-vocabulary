/* global __RV_DEBUG__ */
import {
  S,
  settings,
  DOCK_HIDDEN_KEY,
  safeAssign,
  resolveSiteGate,
  siteBlocked,
  isSiteEnabled,
  getSiteGatePromise,
  readIsTop,
  readInit,
  readSync,
} from './site-gate.js';
import { ytIsWatch, activeSocialAdapter, ytCaptionHit, ensureSlangDict } from './adapters.js';
import { ensureHotDict } from './lemma.js';
import {
  safeHandler,
  fromUi,
  ensureUi,
  updateDock,
  applyFontSize,
  applyThemeClass,
  setDockHidden,
  hideBubble,
} from './ui-shell.js';
import {
  gestureInEditableTarget,
  selectionInEditable,
  hitWordSnapshot,
  headFromEvent,
  headFromDblclick,
  rectForDblclick,
  sentenceTextAround,
  sentenceAroundPoint,
  exactSelection,
  rectFromSelection,
  looksLikeSentence,
  sentenceAroundSelection,
} from './hit-test.js';
import {
  renderBubbleInner,
  handleBubbleKeydown,
  ttsActive,
  ttsStop,
  speakText,
  playEdgeTtsWithFallback,
  findWordRangeInContainer,
  pickTtsVoice,
  wireActionDelegation,
  wireBubbleDrag,
  lookupAndShow,
  prefetchSelection,
  detectCurrentSourceType,
  buildSaveSourceMeta,
  saveCurrent,
} from './lookup-bubble.js';
import {
  hlState,
  hlBuildRegexFromWords,
  hlScan,
  hlMarkWordIn,
  hlTipHideSoon,
  hlStart,
  hlStop,
  hlSync,
  wireHighlighterStorageSync,
} from './highlighter.js';
import {
  paraTextOf,
  paraCollect,
  syncParaBtnState,
  paraToggle,
  paraInit,
  paraExportSafeName,
  paraExportStamp,
  paraExportZh,
  paraStorageLocal,
} from './para-bilingual.js';
import {
  rvReader,
  rvReaderBtnState,
  rvReaderSyncParaBtn,
  rvReaderApplyStyle,
  extractReadableArticle,
  initXTwitterAdapter,
  rvReaderClose,
  rvReaderToggle,
} from './pure-reader.js';
import {
  ytSub,
  rvSub,
  findPlayableVideo,
  ytLineStartClock,
  ytPauseForLookup,
  ytCaptionLookup,
  ytReplayCurrent,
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
  ytInit,
} from './video-subtitles.js';
import {
  liveCapOnBubbleHide,
  liveCapToggleFromDock,
  connectLiveCapPort,
  liveCapHandleState,
  liveCapHandleText,
  initTwitchKeytermSync,
} from './livecap.js';
import { syncDebug, installDebugProbe } from './debug-probe.js';

function wireHooks() {
  Object.assign(S.hooks, {
    renderBubbleInner,
    ttsActive,
    ttsStop,
    speakText,
    playEdgeTtsWithFallback,
    findWordRangeInContainer,
    pickTtsVoice,
    wireActionDelegation,
    wireBubbleDrag,
    lookupAndShow,
    buildSaveSourceMeta,
    saveCurrent,
    ensureUi,
    findPlayableVideo,
    ytLineStartClock,
    ytPauseForLookup,
    ytReplayCurrent,
    ytUrlWithTimestamp,
    ytSaveSentence,
    rvSubStorageLocal,
    rvSubRenderSoon,
    rvSubToggle,
    rvSubBtnState,
    hlBuildRegexFromWords,
    hlScan,
    hlMarkWordIn,
    hlTipHideSoon,
    paraTextOf,
    paraCollect,
    syncParaBtnState,
    paraToggle,
    paraExportSafeName,
    paraExportStamp,
    paraExportZh,
    paraStorageLocal,
    rvReaderBtnState,
    rvReaderSyncParaBtn,
    rvReaderApplyStyle,
    rvReaderToggle,
    liveCapOnBubbleHide,
    liveCapToggleFromDock,
  });
}

function bindDomEvents() {
  // —— 双击：坐标取词 + 精确 head ——
  document.addEventListener(
    'dblclick',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      if (siteBlocked()) return;
      if (fromUi(e.target)) return;
      // 1.7 手势防误触：输入框/可编辑区内的双击不取词（双击在输入框里是选词编辑操作）
      if (gestureInEditableTarget(e)) return;
      if (settings.lookupTrigger === 'alt-click' && !e.altKey && !S.ytCaptionPress) return;
      // YouTube 字幕：双击取词时拦下播放器的全屏切换
      if (S.ytCaptionPress) {
        e.preventDefault();
        e.stopPropagation();
      }
      // 带链接的生词（如下划线的 propane）双击不要跳走；X 推文内双击阻止跳入详情页
      if (e.target && e.target.closest && e.target.closest('a')) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (activeSocialAdapter() && e.target && e.target.closest && e.target.closest('article[data-testid="tweet"]')) {
        if (e.target.closest('div[data-testid="tweetText"]')) e.preventDefault();
        e.stopPropagation();
      }
      S.ignoreSelectUntil = Date.now() + 280;
      if (S.selectTimer) {
        clearTimeout(S.selectTimer);
        S.selectTimer = null;
      }
  
      const head = headFromEvent(e);
      if (!head) return;
      // 与刚弹出的内容相同则不重复查询（字幕双击会先触发两次 click 再到 dblclick）
      if (S.current && S.current.head === head && Date.now() - S.justShownAt < 800) return;
  
      const rect = rectForDblclick(e.clientX, e.clientY);
      // 双击默认只查这个词；附带上下文句便于理解，但不改变 head
      const sentence = sentenceAroundPoint(e.clientX, e.clientY);
      if (S.ytCaptionPress) {
        // 字幕区双击取词（1.6 R3）：带 fromCaption 标记，气泡弹出后按设置自动暂停
        ytCaptionLookup(head, sentence && sentence !== head ? sentence : '', rect);
        return;
      }
      lookupAndShow(head, sentence && sentence !== head ? sentence : '', rect).catch(function(){});
    }),
    true
  );
  
  // 部分站点吞掉 dblclick，用 detail===2 的 click 兜底
  document.addEventListener(
    'click',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      if (siteBlocked()) return;
      if (fromUi(e.target)) return;
      // 1.7 手势防误触：输入框/可编辑区内的单击不取词（含 detail===2 的双击兜底路径）
      if (gestureInEditableTarget(e)) return;
      // YouTube 字幕：单击取词并拦下播放器的暂停反应（没取到词则放行）
      if (S.ytCaptionPress && S.maxDrag < 3) {
        const word = headFromDblclick(e.clientX, e.clientY);
        if (word && /^[A-Za-z]/.test(word)) {
          e.preventDefault();
          e.stopPropagation();
          S.ignoreSelectUntil = Date.now() + 300;
          if (S.selectTimer) {
            clearTimeout(S.selectTimer);
            S.selectTimer = null;
          }
          const same = S.current && S.current.head === word && Date.now() - S.justShownAt < 800;
          if (!same) {
            const sentence = sentenceAroundPoint(e.clientX, e.clientY);
            // 字幕区单击取词（1.6 R3）：带 fromCaption 标记，气泡弹出后按设置自动暂停
            ytCaptionLookup(word, sentence && sentence !== word ? sentence : '', rectForDblclick(e.clientX, e.clientY));
          }
          return;
        }
        S.ytCaptionPress = null;
      }
      if (activeSocialAdapter() && e.detail === 1 && S.maxDrag <= 2 &&
          (settings.lookupTrigger || 'click') === 'click' && !e.altKey &&
          e.target && e.target.closest &&
          e.target.closest('div[data-testid="tweetText"]') &&
          !e.target.closest('a,button,label,summary,[role="button"],[role="tab"],[role="menuitem"],.rv-x-bar')) {
        const xWord = headFromDblclick(e.clientX, e.clientY);
        if (xWord && /[A-Za-z]/.test(xWord)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
      if (e.detail === 2) {
        if (settings.lookupTrigger === 'alt-click' && !e.altKey && !S.ytCaptionPress) return;
        // 双击兜底
        S.ignoreSelectUntil = Date.now() + 280;
        if (S.selectTimer) {
          clearTimeout(S.selectTimer);
          S.selectTimer = null;
        }
        const head = headFromEvent(e);
        if (!head) return;
        if (S.current && S.current.head === head && Date.now() - S.justShownAt < 800) return;
        const rect = rectForDblclick(e.clientX, e.clientY);
        const sentence = sentenceAroundPoint(e.clientX, e.clientY);
        lookupAndShow(head, sentence && sentence !== head ? sentence : '', rect).catch(function(){});
      }
    }),
    true
  );
  
  // —— 松开鼠标：有选区用选区；没选区则取光标下单词（解决点选/禁选站点） ——
  document.addEventListener(
    'mouseup',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      if (siteBlocked()) return;
      if (fromUi(e.target)) return;
      // 1.7 手势防误触：在输入框/可编辑区内松开不取词（mousedown 照常关气泡，语义保留）
      if (gestureInEditableTarget(e)) return;
      if (e.button !== 0) return;
      const x = e.clientX;
      const y = e.clientY;
      const evtTarget = e.target;
      const altAtClick = !!e.altKey;
      if (S.selectTimer) clearTimeout(S.selectTimer);
      const trigAtUp = settings.lookupTrigger || 'click';
      const delayMs = (trigAtUp === 'click' && S.maxDrag <= 2) ? 16 : 100;
      // 1.10 审计：防抖定时器回调是异步抛错口，单独兜一层
      S.selectTimer = setTimeout(safeHandler(() => {
        // 双击手势会让路
        if (Date.now() < S.ignoreSelectUntil) return;

        const dist = Math.max(S.maxDrag, Math.hypot(x - S.downX, y - S.downY));
        const selText = exactSelection();

        let head = '';
        let rect = null;
        let mode = 'word';
        let hitSnap = null;

        // 单击：永远取点击处单词（不要用残留选区）
        // 划词：由 selectionchange 主通道负责；这里仅在拖拽>2px 时兜底
        const dragged = S.downAt > 0 && dist > 2;
        if (dragged && selText && selText.length >= 2) {
          if (!settings.enableSelection) return;
          head = selText;
          rect = rectFromSelection();
          const words = head.split(/\s+/).filter(Boolean).length;
          if (words > 6 || head.length > 60) mode = 'selection';
        } else {
          const trig = settings.lookupTrigger || 'click';
          if (trig === 'dblclick') return;
          if (trig === 'alt-click' && !altAtClick) return;
          const inTweetText = !!(activeSocialAdapter() && evtTarget && evtTarget.closest && evtTarget.closest('div[data-testid="tweetText"]'));
          if (inTweetText) {
            if (!altAtClick && evtTarget.closest('a,button,label,summary,[role="button"],[role="tab"],[role="menuitem"],.rv-x-bar,video,audio')) {
              return;
            }
          } else if (!altAtClick && !ytCaptionHit(evtTarget) && evtTarget && evtTarget.closest &&
              evtTarget.closest('a,button,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],video,audio')) {
            return;
          }
          hitSnap = hitWordSnapshot(x, y);
          head = inTweetText
            ? headFromDblclick(x, y, hitSnap)
            : (hitSnap.word || headFromEvent({ target: evtTarget, clientX: x, clientY: y }) || headFromDblclick(x, y, hitSnap));
          const headWords = head ? head.split(/\s+/).filter(Boolean).length : 0;
          if (head && headWords <= 3 && /[A-Za-z]/.test(head)) {
            rect = (hitSnap && hitSnap.rect) || rectForDblclick(x, y);
          } else {
            const m2 = String(head || '').match(/[A-Za-z][A-Za-z'-]*/g);
            if (m2 && m2.length) {
              head = m2[0];
              rect = (hitSnap && hitSnap.rect) || rectForDblclick(x, y);
            } else {
              return;
            }
          }
        }

        if (!head) return;

        let sentence = '';
        if (mode === 'selection') {
          sentence = head;
        } else if (looksLikeSentence(head) && settings.sentenceDefault) {
          sentence = head;
        } else {
          const around = (hitSnap && hitSnap.node)
            ? sentenceTextAround(hitSnap.node, hitSnap.offset)
            : (sentenceAroundSelection() || sentenceAroundPoint(x, y));
          if (around && around !== head && looksLikeSentence(around)) sentence = around;
        }

        if (dragged && S.current && S.current.head === head && Date.now() - S.justShownAt < 800) return;
        lookupAndShow(head, sentence, rect, mode).catch(function(){});
      }), delayMs);
    }),
    true
  );
  
  document.addEventListener(
    'mousedown',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      if (siteBlocked()) return;
      if (fromUi(e.target)) return;
      // 字幕区按下（YouTube/通用视频站）：记录命中容器，click 时拦截播放器的暂停/全屏反应；
      // 命中时同时留档字幕元素，暂停/重播/收句据此就近找 video（R14）
      const capHit = ytCaptionHit(e.target);
      S.ytCaptionPress = capHit;
      if (capHit) S.ytCaptionCtxEl = capHit;
      S.downX = e.clientX;
      S.downY = e.clientY;
      S.downAt = Date.now();
      S.maxDrag = 0;
      if (e.detail >= 2) return;
      // 记录是否真的在拖选
      const onMove = (ev) => {
        const d = Math.hypot(ev.clientX - S.downX, ev.clientY - S.downY);
        if (d > S.maxDrag) S.maxDrag = d;
        // 拖选中对 2-5 词短语预取（短语走 LOOKUP 路径，可真实命中预取缓存，松手秒出）
        if (d > 8) {
          clearTimeout(S.prefetchTimer);
          S.prefetchTimer = setTimeout(() => {
            const phrase = exactSelection();
            if (phrase && phrase.length >= 4 && phrase.length <= 60) {
              const words = phrase.split(/\s+/).filter(Boolean).length;
              if (words >= 2 && words <= 5) {
                prefetchSelection(phrase, '', 'word');
              }
            }
          }, 160);
        }
      };
      document.addEventListener('mousemove', onMove, { capture: true, passive: true });
      let stopTimer = null;
      const stopMove = function () {
        if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
        document.removeEventListener('mousemove', onMove, true);
      };
      document.addEventListener('mouseup', stopMove, { capture: true, once: true });
      stopTimer = setTimeout(stopMove, 4000);
      if (Date.now() - S.justShownAt < 300) return;
      if (!S.bubblePinned) hideBubble(); // 点页面其他位置：立即关闭气泡（固定态保留）
    }),
    true
  );
  
  // —— 划词主通道：选区稳定后出窗（比只靠 mouseup 稳） ——
  let selDebounce = null;
  document.addEventListener(
    'selectionchange',
    () => {
      clearTimeout(selDebounce);
      selDebounce = setTimeout(() => {
        try {
          if (siteBlocked()) return;
          if (!settings.enableSelection) return;
          if (Date.now() < S.ignoreSelectUntil) return;
          // 1.7 手势防误触：选区落在输入框/可编辑区内不弹气泡（输入框里划选是编辑操作）
          if (selectionInEditable()) return;
          const text = exactSelection();
          if (!text || text.length < 2 || text.length > 2000) return;
          // 单击造成的空/极短选区不处理
          const words = text.split(/\s+/).filter(Boolean).length;
          if (words < 2 && text.length < 12) return;
          // 与刚弹出的内容相同则跳过
          if (S.current && S.current.head === text && Date.now() - S.justShownAt < 800) return;
          const rect = rectFromSelection();
          const mode = words > 6 || text.length > 60 ? 'selection' : 'word';
          const sentence = mode === 'selection' ? text : '';
          lookupAndShow(text, sentence, rect, mode).catch(function () {});
        } catch (_) {}
      }, 140);
    },
    true
  );
  
  // —— 复制触发整句翻译：Cmd+C 复制句子时自动弹出整句翻译气泡（不影响复制本身） ——
  let lastCopyText = '';
  let lastCopyAt = 0;
  document.addEventListener('copy', () => {
    try {
      if (siteBlocked()) return;
      if (!settings.enableSelection) return;
      // 1.7 手势防误触：输入框/可编辑区里复制不弹整句气泡
      if (selectionInEditable()) return;
      const text = exactSelection();
      if (!text || text.length < 8 || text.length > 2000) return;
      const now = Date.now();
      if (text === lastCopyText && now - lastCopyAt < 800) return;
      lastCopyText = text;
      lastCopyAt = now;
      lookupAndShow(text, text, rectFromSelection(), 'selection').catch(function () {});
    } catch (_) {}
  });
  
  document.addEventListener('keydown', safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
    if (siteBlocked()) return;
    const bubbleVisible = !!(S.bubble && S.bubble.classList.contains('rv-show'));
    if (bubbleVisible && !gestureInEditableTarget(e)) {
      if (handleBubbleKeydown(e)) return;
    }
    if (e.key === 'Escape') {
      const hadBubble = bubbleVisible;
      const hadSub = !!S.rvSub.open;
      if (S.rvSub.open) rvSubClosePanel(); // R39：Esc 同时关闭字幕逐句列表浮层
      hideBubble();
      if (S.rvReader.open && !hadBubble && !hadSub) rvReaderClose();
    }
    if (e.altKey && (e.key === 's' || e.key === 'S')) {
      const btn = S.shadow && S.shadow.getElementById('rv-save');
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    }
    if (e.altKey && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      try {
        chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
      } catch (_) {}
    }
    if (!bubbleVisible && S.ytSub && S.ytSub.site && !e.ctrlKey && !e.metaKey && !e.altKey && !gestureInEditableTarget(e)) {
      if (typeof rvSubHandleHotkey === 'function') {
        if (rvSubHandleHotkey(e)) return;
      } else if (e.key === '[') {
        if (rvSubStepCue(-1)) e.preventDefault();
      } else if (e.key === ']') {
        if (rvSubStepCue(1)) e.preventDefault();
      } else if (e.key === 'r' || e.key === 'R') {
        if (rvSubStepCue(0)) e.preventDefault();
      }
    }
  }));
  
  window.addEventListener(
    'scroll',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      // R39：扩展自身浮层（字幕逐句列表/气泡内容区）的内部滚动不关气泡——闭式 Shadow
      // 内元素滚动事件的 scroll 冒出 shadow 边界时 target 被重定向为 host，据此精确放行；
      // 页面滚动 target 为 document，关气泡行为不变。
      try { if (e && e.target === S.host) return; } catch (_) {}
      // 刚弹出时的微小滚动/scrollIntoView 不要立刻关掉
      if (Date.now() - S.justShownAt < 350) return;
      if (S.scrollHideTimer) clearTimeout(S.scrollHideTimer);
      S.scrollHideTimer = setTimeout(() => {
        // 滚动后 120ms 内用户又点了词（气泡刚弹出），别用滚动前遗留的定时器把它关掉
        if (Date.now() - S.justShownAt < 350) return;
        if (ttsActive() || S.bubblePinned) return; // 朗读或固定中滚动不藏气泡
        hideBubble();
      }, 120);
    }),
    { passive: true }
  );
}

async function init() {
  if (!readIsTop() && !ytIsWatch()) {
    if (S.hooks.syncDebug) S.hooks.syncDebug();
    return;
  }
  const siteGatePromise = getSiteGatePromise();
  if (siteGatePromise) {
    try { await siteGatePromise; } catch (_) {}
  }
  if (!isSiteEnabled()) {
    if (S.hooks.syncDebug) S.hooks.syncDebug();
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (res && res.settings) safeAssign(settings, res.settings);
    const stat = await chrome.runtime.sendMessage({ type: 'GET_TODAY_COUNT' });
    S.todayCount = (stat && stat.count) || 0;
  } catch (_) {}
  try {
    const dockRes = await Promise.resolve(chrome.storage.local.get(DOCK_HIDDEN_KEY));
    S.dockHidden = !!(dockRes && dockRes[DOCK_HIDDEN_KEY]);
  } catch (_) {
    S.dockHidden = false;
  }
  ensureUi();
  updateDock();
  applyFontSize();
  ytInit().catch(function () {});
  initXTwitterAdapter();
  connectLiveCapPort();
  initTwitchKeytermSync();
  if (readIsTop()) paraInit().catch(function () {});
  readInit();
  if (settings.pageHighlight) {
    hlStart().catch(function () {});
  }
  // Idle warmup: preload hot-dict-3500 + slang-acronyms so first lookup is <10ms zero-IPC
  const warmLocal = () => {
    try { ensureHotDict().catch(function () {}); } catch (_) {}
    try { ensureSlangDict().catch(function () {}); } catch (_) {}
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(warmLocal, { timeout: 600 });
  } else {
    setTimeout(warmLocal, 120);
  }
}

function bindRuntimeMessages() {
  if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'LIVE_CAP_STATE') {
        try { liveCapHandleState(msg); } catch (_) {}
        return;
      }
      if (msg && msg.type === 'LIVE_CAP_TEXT') {
        try { liveCapHandleText(msg); } catch (_) {}
        return;
      }
      if (msg && msg.type === 'GET_PAGE_CONTEXT_FOR_COMPANION') {
        try {
          const st = detectCurrentSourceType();
          const data = extractReadableArticle();
          const videoCues = (rvSub.extractedCues && rvSub.extractedCues.length)
            ? rvSub.extractedCues.slice(0, 300).map((c) => ({ startMs: c.startMs, endMs: c.endMs, text: c.text }))
            : rvSubCollectRows().slice(0, 300).map((r) => ({ startMs: r.startMs || (r.start != null ? r.start * 1000 : null), text: r.text }));
          const text = data.blocks && data.blocks.length
            ? data.blocks.map((b) => b.text || '').join('\n\n').slice(0, 20000)
            : (videoCues.length ? videoCues.map((c) => c.text).join('\n').slice(0, 20000) : '');
          sendResponse({
            ok: true,
            title: data.title || document.title || '',
            url: location.href,
            host: location.hostname || '',
            sourceType: st,
            text,
            blocks: (data.blocks || []).slice(0, 120),
            paywalled: !!data.paywalled,
            videoCues,
            meta: buildSaveSourceMeta({ sourceType: st }).meta,
          });
        } catch (err) {
          try { sendResponse({ ok: false, error: String((err && err.message) || err) }); } catch (_) {}
        }
        return true;
      }
      if (siteBlocked()) return;
      if (msg && msg.type === 'SETTINGS_UPDATED' && msg.settings) {
        const prevHlMode = settings.highlightMode;
        const prevThemeMode = settings.themeMode;
        safeAssign(settings, msg.settings);
        applyFontSize();
        if (settings.themeMode !== prevThemeMode) applyThemeClass();
        rvSub.shadowPause = !!settings.autoPauseShadowing;
        rvSubSyncControlBtns();
        hlSync();
        if (settings.pageHighlight && hlState.enabled && settings.highlightMode !== prevHlMode) {
          hlStop();
          hlStart().catch(function () {});
        }
        readSync();
      }
      if (msg && msg.type === 'CMD_SAVE') {
        const btn = S.shadow && S.shadow.getElementById('rv-save');
        if (btn) btn.click();
      }
      if (msg && msg.type === 'CMD_PARA_TOGGLE') {
        try { paraToggle(); } catch (_) {}
      }
      if (msg && msg.type === 'CMD_READER_TOGGLE') {
        try { rvReaderToggle(); } catch (_) {}
      }
      if (msg && msg.type === 'CMD_SPEAK_SELECTION') {
        try {
          const textToSpeak = String((msg.text || exactSelection() || (S.current && S.current.head) || '')).trim();
          if (textToSpeak) speakText(textToSpeak, { forceRestart: true });
        } catch (_) {}
      }
      if (msg && msg.type === 'DOCK_VISIBILITY') {
        setDockHidden(!!msg.hidden, false);
      }
    });
  }
}

function startContentScript() {
  if (typeof window === 'undefined' || window.__rvHost || window.__rvLoaded) return;
  window.__rvLoaded = true;
  resolveSiteGate();
  wireHooks();
  wireHighlighterStorageSync();
  bindDomEvents();
  bindRuntimeMessages();
  if (__RV_DEBUG__) {
    S.hooks.syncDebug = syncDebug;
    installDebugProbe();
  }
  const initPromise = init();
  if (__RV_DEBUG__) {
    initPromise.then(syncDebug).catch(() => {});
    syncDebug();
  } else {
    initPromise.catch(() => {});
  }
}

startContentScript();
