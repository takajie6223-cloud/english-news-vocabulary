// Reuters 取词气泡 content script
// 规则：选多少显示多少（不多不少）；双击按光标词边界取词
(() => {
  if (window.__rvHost || window.__rvLoaded) return;
  window.__rvLoaded = true; // 防双注入：内置清单与动态注册同时命中同一页面时只运行一份

  // —— 全网站开放门禁（1.5.0）——
  // 静态清单命中的站点（内置新闻站）同步放行、零开销；动态注入的站点（全站模式/扩展
  // 自有页面）异步问 SW 一次。门禁未放行时所有取词监听器直接空转，不弹任何 UI。
  let siteGatePending = false;
  let siteEnabled = true;
  let siteGatePromise = null;

  function matchPatternToRegExp(pattern) {
    try {
      const m = /^(\*|https?|file|ftp):\/\/(\*|(?:\*\.)?[^\s/*][^\s/]*)(\/.*)$/.exec(pattern);
      if (!m) return null;
      const esc = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      let rx = '^';
      rx += m[1] === '*' ? 'https?' : m[1];
      rx += ':\\/\\/';
      if (m[2] === '*') rx += '[^/]+?';
      else if (m[2].startsWith('*.')) rx += '(?:[^./]+\\.)*' + esc(m[2].slice(2)); // *.youtube.com = 本域+任意层级子域
      else rx += esc(m[2]); // 裸域名单精确匹配，不吃子域
      rx += esc(m[3]).replace(/\*/g, '.*');
      return new RegExp(rx + '$', 'i');
    } catch (_) {
      return null;
    }
  }

  (function resolveSiteGate() {
    try {
      if (location.protocol !== 'http:' && location.protocol !== 'https:') return; // 扩展自有页面：放行
      let matched = false;
      try {
        const csList = (chrome.runtime.getManifest().content_scripts || []);
        const href = location.href;
        outer: for (const cs of csList) {
          for (const p of cs.matches || []) {
            const re = matchPatternToRegExp(p);
            if (re && re.test(href)) { matched = true; break outer; }
          }
        }
      } catch (_) {}
      if (matched) return; // 内置白名单：常开
      siteGatePending = true;
      siteEnabled = false;
      siteGatePromise = chrome.runtime
        .sendMessage({ type: 'CHECK_SITE', url: location.href })
        .then(function (res) {
          siteEnabled = !!(res && res.enabled);
          siteGatePending = false;
        })
        .catch(function () { siteGatePending = false; });
    } catch (_) {}
  })();

  function siteBlocked() {
    return siteGatePending || !siteEnabled;
  }

  const settings = {
    fontSize: 15,
    bubbleDensity: 'full',
    sentenceDefault: false, // 句子模式改为选整句才用；默认「选啥查啥」
    enableSelection: true,
    hotkeysHint: true,
    translateSource: 'auto',
    enableLLM: false,
    ttsVoiceName: '',
    ttsRate: 1,
    // 1.6 新增（SW toContentSettings 会下发；此处为消息失败时的兜底默认值）
    pageHighlight: true, // 页内生词荧光标记：正文中标出已收藏生词
    ytPauseOnLookup: true, // 字幕区取词弹出气泡后自动暂停播放
    // R15 新增（SW toContentSettings 下发前，字段缺席时保持 true——向后兼容旧广播）
    readStatsEnabled: true, // 阅读时长统计（心跳测量，落 chrome.storage.local 键 rvReadStats）
    lookupTrigger: 'click', // 'click' | 'dblclick' | 'alt-click'
    autoPauseShadowing: false,
    highlightMode: 'all', // 'all' | 'learning'
  };

  // 1.10 审计：Object.assign 按 [[Set]] 语义拷贝——来源若带自有 __proto__ 键
  // （JSON.parse / 结构化克隆都可能造出这种自有数据属性），会触发
  // Object.prototype.__proto__ 访问器把 target 的原型整个换掉（实测确认）。
  // SETTINGS_UPDATED/GET_SETTINGS 当前来源虽是扩展自身（可接受），但统一走
  // 安全合并兜底：只拷贝 own 可枚举键，跳过 __proto__/constructor/prototype。
  function safeAssign(target, patch) {
    if (!patch || typeof patch !== 'object') return target;
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      target[k] = patch[k];
    }
    return target;
  }

  let host = null;
  let shadow = null;
  let bubble = null;
  let dock = null;
  let hlTip = null;
  let hlTipTimer = null;
  const DOCK_HIDDEN_KEY = 'rvDockHidden';
  let dockHidden = false;
  let current = null;
  let todayCount = 0;
  let lookupSeq = 0;
  let selectTimer = null;
  let ignoreSelectUntil = 0;
  let saving = false;
  let justShownAt = 0;
  // 气泡是否被用户关掉了：关掉后，延迟回来的异步渲染（本地词条命中后的 FIND_WORD
  // 回包、整句翻译回填、义项展开等）不许再把它弹出来，只有新的一次取词才重置。
  let bubbleHidden = false;
  // R10 选区气泡「隐藏原文」：会话内记忆（不持久化），页面刷新即复位
  let selEnHidden = false;
  let downX = 0;
  let downY = 0;
  let downAt = 0;
  let maxDrag = 0;
  let prefetchTimer = null;
  const prefetchCache = new Map();
  const PREFETCH_MAX = 20;
  let scrollHideTimer = null;

  // 字幕区按下状态：click 时拦截播放器的暂停/全屏反应，只出翻译气泡。
  // R14 起存的是命中的字幕容器元素（真值语义不变），供「找最近可播放 video」就近定位用
  let ytCaptionPress = null;
  // 最近一次字幕区按下命中的字幕元素（站点换字幕行后可能脱离文档，仅用于向上找 video 邻域）
  let ytCaptionCtxEl = null;

  // —— R14 通用 HTML5 视频字幕适配：按 host 的字幕选择器表 ——
  // 每行：re 按 location.hostname 命中真实站点；probe 是该站播放器容器级独有类，
  // 页面出现同类 DOM（第三方复刻播放器 DOM / 测试夹具）也按命中处理。
  // sel 供 closest 判「点的是字幕」；player 是播放器容器（译文浮层定位父级/「译」开关贴角）；
  // captionText 供双语字幕取整行；fontSizeSel 供译文浮层对齐原字幕字号。
  // 选择器宁可多候选（两代播放器 DOM 并列），最终靠 closest 命中，选错无害。
  const CAPTION_HOST_ROWS = [
    {
      key: 'bilibili',
      re: /(^|\.)bilibili\.com$/i,
      probe: '.bpx-player-container, .bpx-player-video-area, .bilibili-player-area',
      // bpx 新播放器与老版 bilibili-player 两代字幕 DOM 并列（AI 字幕同走 .bpx-player-captions）
      sel: '.bpx-player-captions, .bpx-player-captions-container, .bpx-player-subtitle-panel-wrap, .bpx-player-subtitle, .bilibili-player-video-subtitle, .bilibili-player-video-subtitle-text',
      player: '.bpx-player-container, .bpx-player-video-area, .bilibili-player-area',
      captionText: '.bpx-player-captions, .bilibili-player-video-subtitle',
      fontSizeSel: '.bpx-player-subtitle, .bpx-player-captions',
    },
    {
      key: 'ted',
      re: /(^|\.)ted\.com$/i,
      // R22 真站校准：新版 TED 播放器外壳实测类为 video-player-loader（hrt 系为旧版/懒渲染，
      // Transcript 打开后才出现在 DOM）——probe 以实测类为主、旧类留作多候选。
      // R48 真站复验：TED 播放器已再改版为 media-chrome（MEDIA-CONTROLLER 自定义元素，
      // hrt 系类整页消失=「逐句列表 rows=0」的根因；点 button[aria-label="Subtitles"] 开 CC
      // 后 `media-controller .whitespace-pre-line` 行文本非空实测 2/3 次成功）——增补新播放器
      // 候选（**必须**用 MEDIA-CONTROLLER 作用域限定：裸 .whitespace-pre-line 是 Tailwind 标准
      // 工具类，页面正文/描述也会命中，会把正文并进字幕行）；旧候选全部保留零回归。
      // 稳定率 2/3 未达硬断言门槛——verify-live-ted 维持软探针口径（R48 复验结论 §2/§3）。
      probe: '.video-player-loader, .hrt-player, .player__textbar',
      sel: 'media-controller .whitespace-pre-line, media-controller div[class*="bg-black"] .whitespace-pre-line, .hrt-player-textbar, .hrt-player-textbar-track, .hrt-translate-row, .hrt-source-row, .player__textbar-track, .player__segment, .transcript-mediasession__caption, .VideoPlayer__transcript [class*="caption"]',
      player: 'media-controller, .video-player-loader, .hrt-player, .player-container',
      captionText: 'media-controller .whitespace-pre-line, .hrt-player-textbar, .player__textbar, [class*="transcript"] [class*="caption"]',
      fontSizeSel: 'media-controller .whitespace-pre-line, .hrt-player-textbar',
    },
    {
      key: 'vimeo',
      re: /(^|\.)vimeo\.com$/i,
      probe: '.vp-player-ui, .vp-video-wrapper',
      sel: '.vp-captions, .vp-captions-window, .vp-player-captions',
      player: '.vp-player-ui, .vp-video-wrapper',
      captionText: '.vp-captions, .vp-captions-window',
      fontSizeSel: '.vp-captions',
    },
  ];
  // 任意站点基线：YouTube 自带字幕(.ytp-caption-segment) 与 Chrome 实时字幕(Live Caption, .a4cQT)
  // ——1.5~1.13 现行为原样保留，不做 host 门禁（YouTube 选择器在任何页面继续命中，回归零风险）
  const CAPTION_SEL_ALWAYS = '.ytp-caption-segment, .a4cQT';

  // 当前生效的字幕选择器全集：基线 + host 表命中行（hostname 或 probe 任一命中）
  function activeCaptionSel() {
    let sel = CAPTION_SEL_ALWAYS;
    try {
      const hn = String(location.hostname || '');
      for (const r of CAPTION_HOST_ROWS) {
        if (r.re.test(hn) || (r.probe && document.querySelector(r.probe))) sel += ', ' + r.sel;
      }
    } catch (_) {}
    return sel;
  }

  // 命中返回字幕容器元素（取词链路只用真值），未命中返回 null
  function ytCaptionHit(t) {
    try {
      if (!t || !t.closest) return null;
      return t.closest(activeCaptionSel()) || null;
    } catch (_) {
      return null;
    }
  }

  const CSS = `
.rv-bubble {
  position: absolute;
  z-index: 2147483000;
  min-width: 280px;
  /* 宽度按截图黑框（约 420px），高度仍随内容自适应 */
  width: min(420px, 90vw);
  max-width: 420px;
  /* 高度上限（1.5.2）：整卡再满也最多撑满一屏，超出部分内部滚动，
     收藏按钮/义项选择列表永远可达——定位兜底在 bh>vh 时会失效，必须从这里兜住 */
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  background: #ffffff;
  color: #1a1a18;
  border: 1px solid #e6e6e0;
  border-radius: 12px;
  box-shadow: 0 8px 28px rgba(26, 26, 24, 0.12);
  padding: 12px 14px;
  font-size: 14px;
  line-height: 1.45;
  opacity: 0;
  transition: opacity 0.08s ease;
  /* 隐藏时必须放行点击：auto 会让气泡消失后继续拦截该区域的页面点击（表现为点了没反应） */
  pointer-events: none;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
}
.rv-bubble.rv-show { opacity: 1; pointer-events: auto; }
.rv-word.rv-sel { font-size: 14px; line-height: 1.45; max-height: 96px; overflow: auto; }
.rv-word {
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 20px;
  font-weight: 600;
  color: #1a1a18;
  margin: 0 0 2px;
  word-break: break-word;
}
.rv-phonetic { color: #8a8a82; font-size: 12px; margin: 0 0 6px; }
.rv-meta { color: #5c5c56; font-size: 13px; margin: 0 0 4px; }
.rv-pos {
  display: inline-block; background: #f3f3ee; border-radius: 4px;
  padding: 0 6px; margin-right: 6px; font-size: 12px; color: #5c5c56;
}
.rv-meaning { font-size: 15px; color: #1a1a18; margin: 0 0 4px; }
.rv-def { font-size: 12px; color: #8a8a82; margin: 0 0 8px; }
.rv-sentence-box {
  background: #fafaf8; border-radius: 8px; padding: 8px 10px;
  margin: 0 0 8px; max-height: 96px; overflow: auto;
}
.rv-sentence-en {
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 13px; color: #1a1a18; margin: 0 0 4px;
}
.rv-sentence-zh { font-size: 13px; color: #5c5c56; margin: 0; }
.rv-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.rv-btn {
  all: unset; box-sizing: border-box; cursor: pointer; border-radius: 8px;
  padding: 6px 10px; font-size: 13px; background: #f3f3ee; color: #1a1a18;
}
.rv-btn:hover { background: #e8e8e0; }
.rv-btn.rv-primary { background: #fa6400; color: #fff; }
.rv-btn.rv-primary:hover { background: #e85a00; }
.rv-btn.rv-saved {
  background: #fff4ec; color: #fa6400; border: 1px solid #ffd2b0;
}
.rv-btn.rv-star { font-size: 16px; padding: 4px 10px; line-height: 1.2; }
.rv-btn.rv-star.rv-pop { animation: rv-pop 0.28s ease; }
@keyframes rv-pop {
  0% { transform: scale(1); }
  40% { transform: scale(1.18); }
  100% { transform: scale(1); }
}
.rv-hint { margin-left: auto; font-size: 11px; color: #b0b0a8; }
.rv-status { font-size: 12px; color: #8a8a82; margin: 6px 0 0; }
.rv-error { color: #c92a2a; }
.rv-dock {
  /* R9 修复：host 是 0×0 视口原点容器，absolute + right/bottom 会以 host 右/下边（=0）
     为基准 → 悬浮球渲染到视口外（左上角负坐标，「今日 n」胶囊一直不可见/不可点）。
     改 fixed 后 right/bottom 以视口为基准，与 content.css 里 .rv-dock 的既定写法一致 */
  position: fixed; right: 18px; bottom: 18px; z-index: 2147482999;
  display: flex; align-items: center; gap: 6px;
  background: #ffffff; border: 1px solid #e6e6e0; border-radius: 999px;
  box-shadow: 0 6px 20px rgba(26, 26, 24, 0.1); padding: 8px 12px;
  font-size: 13px; color: #1a1a18; cursor: pointer; user-select: none;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  pointer-events: auto;
}
.rv-dock[hidden], .rv-dock.rv-dock-hidden { display: none; }
.rv-dock-star { color: #fa6400; font-size: 14px; }
.rv-dock-count { font-variant-numeric: tabular-nums; }
/* R9 段译开关「段」：与今日胶囊同底色圆角的小按钮（dock 内 flex 排布），
   hover 提亮；开启时橙色描边。与 content.css 同步 */
.rv-dock-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 22px; height: 22px; padding: 0 7px; margin-left: 2px;
  background: #f3f3ee; border: 1px solid transparent; border-radius: 999px;
  font-size: 12px; line-height: 1; color: #5c5c56;
  cursor: pointer; user-select: none;
}
.rv-dock-btn:hover { background: #e8e8e0; color: #1a1a18; }
.rv-dock-btn.rv-on { background: #fff4ec; border-color: #fa6400; color: #fa6400; }
/* R10 段译进行中：队列消化期间「段」按钮轻微呼吸（opacity 0.6↔1，1.2s 循环），空闲移除 */
.rv-dock-btn.rv-working { animation: rv-breathe 1.2s ease-in-out infinite; }
.rv-dock-close {
  all: unset; box-sizing: border-box; cursor: pointer; flex: none;
  width: 20px; height: 20px; margin-left: 2px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; font-size: 13px; line-height: 1;
  color: #8a8a82;
}
.rv-dock-close:hover { background: #f3f3ee; color: #1a1a18; }
.rv-dock-close:focus-visible { outline: 2px solid #fa6400; outline-offset: 1px; }
@keyframes rv-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.6; }
}
/* YouTube 双语字幕开关（1.5.0）：悬浮在今日计数胶囊上方（R9 同 .rv-dock 改 fixed） */
.rv-yt-toggle {
  position: fixed; right: 18px; bottom: 58px; z-index: 2147482999;
  width: 34px; height: 34px; border-radius: 50%;
  background: #ffffff; border: 1px solid #e6e6e0;
  box-shadow: 0 4px 14px rgba(26, 26, 24, 0.12);
  display: flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 600; color: #5c5c56;
  cursor: pointer; user-select: none; pointer-events: auto;
}
.rv-yt-toggle.rv-on { background: #fa6400; border-color: #fa6400; color: #fff; }
.rv-loading::after { content: '…'; }
/* 以下样式与 content.css 同步——气泡在闭式 Shadow DOM 内，页面级 content.css 根本作用不到，
   此前 义项/搭配/词源/例句 块一直裸奔渲染，1.4.34 起以这里为准 */
.rv-freq {
  flex: none; align-self: center; margin-left: auto;
  font-size: 11px; line-height: 1.4; color: #8a6d1a;
  background: #f5ecd0; border: 1px solid #e3d5a8; border-radius: 6px;
  padding: 2px 7px; white-space: nowrap;
}
.rv-entity { font-size: 13px; color: #6b6b64; margin: 2px 0 4px; padding-left: 8px; border-left: 2px solid #cfcda4; }
.rv-senses { margin: 0 0 4px; }
.rv-sense { font-size: 15px; line-height: 1.5; color: #1a1a18; margin: 0 0 3px; padding-left: 18px; position: relative; }
.rv-sense-no {
  position: absolute; left: 0; top: 2px;
  font-size: 11px; color: #a09f92; font-variant-numeric: tabular-nums;
}
/* 义项折叠（1.4.34）：默认显示前 4 条，点「展开全部」看整卡 */
.rv-senses.rv-collapsed .rv-sense:nth-child(n+5) { display: none; }
.rv-more {
  all: unset; box-sizing: border-box; cursor: pointer; display: inline-block;
  color: #fa6400; font-size: 12px; padding: 1px 0 5px;
}
.rv-more:hover { text-decoration: underline; }
.rv-colloc {
  margin: 5px 0 7px; padding: 6px 9px; background: #eff3f6;
  border-left: 2px solid #a8bcc8; border-radius: 4px;
  font-size: 12px; line-height: 1.8;
}
.rv-colloc-t { font-weight: 600; color: #55677a; margin-right: 4px; }
.rv-colloc-p { display: inline-block; margin: 0 9px 0 0; color: #24343f; }
.rv-colloc-p i { font-style: normal; color: #8a99a5; margin-left: 3px; }
.rv-etym {
  font-size: 12px; line-height: 1.6; color: #4a4438; background: #f6f2e8;
  border-left: 2px solid #c9b98a; border-radius: 4px; padding: 5px 9px; margin: 5px 0 7px;
}
.rv-etym-t { font-weight: 600; color: #8a7a4a; margin-right: 4px; }
.rv-example {
  margin: 6px 0 8px; padding: 7px 9px; background: #f7f8f2;
  border-left: 2px solid #b8c4a8; border-radius: 4px;
}
.rv-example-en {
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 13px; line-height: 1.45; color: #1a1a18; margin: 0;
}
.rv-example-zh { font-size: 12px; color: #5c6b5e; margin: 3px 0 0; }
.rv-example-src { font-size: 12px; color: #8a8a7d; margin: 3px 0 0; }
.rv-inflect {
  font-size: 12px; line-height: 1.6; color: #4a5a68; background: #eef2f5;
  border-left: 2px solid #a8bcc8; border-radius: 4px; padding: 4px 9px; margin: 4px 0 6px;
}
.rv-inflect-t { font-weight: 600; color: #55677a; margin-right: 4px; }
/* 本句义（1.4.35）：语境消歧高亮行，置顶于义项列表 */
.rv-ctx {
  font-size: 14px; line-height: 1.5; color: #1a1a18;
  background: #fff4ec; border-left: 3px solid #fa6400;
  border-radius: 4px; padding: 5px 9px; margin: 2px 0 6px;
}
.rv-ctx-t { font-weight: 700; color: #fa6400; margin-right: 6px; }
/* 同反义行（1.4.35，WordNet 层） */
.rv-syn {
  font-size: 12px; line-height: 1.6; color: #3d5245; background: #eff5ef;
  border-left: 2px solid #a8c8a8; border-radius: 4px; padding: 4px 9px; margin: 4px 0 6px;
}
.rv-syn-t { font-weight: 600; color: #4a7a52; margin-right: 4px; }
/* 来源徽章（1.4.35）：右对齐小字，置于操作行下方 */
.rv-srcline { font-size: 11px; color: #b0b0a8; text-align: right; margin: 4px 0 0; }
/* 收藏选义项（1.4.35）：★ 后弹出的义项选择列表 */
.rv-picker { margin: 0 0 8px; border: 1px solid #f0d9c4; border-radius: 8px; padding: 8px; background: #fffaf5; }
.rv-picker-t { font-size: 12px; color: #8a6d3a; margin: 0 0 6px; font-weight: 600; }
.rv-pick { display: block; width: 100%; box-sizing: border-box; text-align: left; margin: 0 0 5px; font-size: 13px; }
.rv-pick:last-child { margin-bottom: 0; }
.rv-pick-rec { border: 1px solid #ffd2b0; background: #fff4ec; }
/* 页内生词荧光标记（1.6 R2）：低调琥珀下划线式，不用大面积底色。
   mark.rv-hl 是页面层元素，真实生效的样式在 content.css——这里同步一份保持两处模板一致 */
.rv-hl {
  background: linear-gradient(transparent 62%, rgba(250, 100, 0, 0.28) 62%);
  color: inherit;
  cursor: pointer;
}
/* 气泡拖动中（1.7）：按住标题行拖动整卡跟随；move 光标与禁文本选中只在拖动期间生效，
   平时标题行 cursor 保持默认（不暗示可拖，避免干扰正常取词点击） */
.rv-bubble.rv-dragging { cursor: move; user-select: none; }
/* —— 深色模式（1.8，跟随系统）：matchMedia 命中 dark 时给 bubble/dock/译开关挂 .rv-dark，
   覆盖全部写在 .rv-dark 作用域里；主按钮橙（#fa6400）保持不变。
   注意 .rv-dark .rv-btn 与 .rv-btn.rv-primary 同权重（0,2,0）且本块在后，
   所以主按钮/已藏态必须在通用 .rv-btn 深色规则之后按更高权重重申。
   本块与 content.css 末尾的深色块逐字同步 —— */
.rv-bubble.rv-dark {
  background: #242422;
  color: #e8e8e2;
  border-color: #3a3a36;
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.55);
}
.rv-dark .rv-word { color: #e8e8e2; }
.rv-dark .rv-phonetic { color: #a5a59c; }
.rv-dark .rv-meta { color: #a5a59c; }
.rv-dark .rv-pos { background: #33332e; color: #a5a59c; }
.rv-dark .rv-meaning { color: #e8e8e2; }
.rv-dark .rv-def { color: #a5a59c; }
.rv-dark .rv-sentence-box { background: #2c2c29; }
.rv-dark .rv-sentence-en { color: #e8e8e2; }
.rv-dark .rv-sentence-zh { color: #a5a59c; }
.rv-dark .rv-speak-btn { color: #a5a59c; }
.rv-dark .rv-speak-btn:hover { color: #e8e8e2; background: #33332e; }
.rv-dark .rv-btn { background: #33332e; color: #e8e8e2; }
.rv-dark .rv-btn:hover { background: #3e3e38; }
.rv-dark .rv-btn.rv-primary,
.rv-dark .rv-btn.rv-primary:hover { color: #fff; }
.rv-dark .rv-btn.rv-primary { background: #fa6400; }
.rv-dark .rv-btn.rv-primary:hover { background: #e85a00; }
.rv-dark .rv-btn.rv-saved { background: #3a2c1e; color: #ff9a55; border-color: #8a5a2e; }
.rv-dark .rv-hint { color: #7d7d75; }
.rv-dark .rv-status { color: #a5a59c; }
.rv-dark .rv-error { color: #ff7b6b; }
.rv-dock.rv-dark {
  background: #242422;
  color: #e8e8e2;
  border-color: #3a3a36;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
}
/* R9 段译按钮深色同套；rv-on 橙色描边压过深色底，置于其后 */
.rv-dark .rv-dock-btn { background: #33332e; color: #a5a59c; }
.rv-dark .rv-dock-btn:hover { background: #3e3e38; color: #e8e8e2; }
.rv-dark .rv-dock-btn.rv-on { background: #3a2c1e; border-color: #fa6400; color: #ff9a55; }
.rv-dark .rv-dock-close { color: #8a8a80; }
.rv-dark .rv-dock-close:hover { background: #33332e; color: #e8e8e2; }
/* 「译」开关深色同套；rv-on 橙色态要压过深色底，置于其后 */
.rv-yt-toggle.rv-dark {
  background: #242422;
  color: #a5a59c;
  border-color: #3a3a36;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
}
.rv-yt-toggle.rv-dark.rv-on { background: #fa6400; border-color: #fa6400; color: #fff; }
/* 词频 chip：深色底 + 提亮一档的暗金 */
.rv-dark .rv-freq { color: #d9c07a; background: #33301f; border-color: #55502e; }
.rv-dark .rv-entity { color: #a5a59c; border-left-color: #8a8862; }
/* 义项列表/编号/折叠按钮：正文提亮，不许深色底上黑字 */
.rv-dark .rv-sense { color: #e8e8e2; }
.rv-dark .rv-sense-no { color: #99988a; }
.rv-dark .rv-more { color: #fa6400; }
.rv-dark .rv-more:hover { color: #ff8a3d; }
/* 搭配块：深蓝灰底，左边框提亮一档 */
.rv-dark .rv-colloc { background: #2a3038; border-left-color: #7e9ab0; }
.rv-dark .rv-colloc-t { color: #9db3c4; }
.rv-dark .rv-colloc-p { color: #c5d2dc; }
.rv-dark .rv-colloc-p i { color: #8fa0ac; }
/* 词源块：深棕底 */
.rv-dark .rv-etym { color: #cfc4a8; background: #302c22; border-left-color: #a89468; }
.rv-dark .rv-etym-t { color: #c0a868; }
/* 例句块：深绿灰底 */
.rv-dark .rv-example { background: #2c2f28; border-left-color: #8fa07a; }
.rv-dark .rv-example-en { color: #e8e8e2; }
.rv-dark .rv-example-zh { color: #9db39f; }
.rv-dark .rv-example-src { color: #8f8f80; }
/* 词形块 */
.rv-dark .rv-inflect { color: #b4c6d4; background: #293036; border-left-color: #7e9ab0; }
.rv-dark .rv-inflect-t { color: #9db3c4; }
/* 本句义块：深橙底，橙色左边框不变 */
.rv-dark .rv-ctx { color: #e8e8e2; background: #342a1e; border-left-color: #fa6400; }
.rv-dark .rv-ctx-t { color: #fa6400; }
/* 同反义块 */
.rv-dark .rv-syn { color: #b0c8b4; background: #283228; border-left-color: #7ea87e; }
.rv-dark .rv-syn-t { color: #8fc49a; }
/* 来源行 */
.rv-dark .rv-srcline { color: #8a8a80; }
/* 收藏选义项 picker */
.rv-dark .rv-picker { background: #2e2a24; border-color: #6e5236; }
.rv-dark .rv-picker-t { color: #c9a45f; }
.rv-dark .rv-pick-rec { background: #3a2c1e; border-color: #9a6a3a; }
/* —— R39 字幕逐句列表浮层（精听列表）：dock「列」按钮开关的右侧 dialog。
   z-index 惯例（与本模板一致）：气泡 2147483000 > dock/译开关 2147482999 > 浮层
   2147482998——浮层展开时「列」按钮与气泡永远在其上层可点可关。
   浮层在闭式 Shadow DOM 内，页面级 content.css 作用不到；content.css 末尾同步一份
   保持两处模板一致（与 .rv-dock-btn 同款约定）。 —— */
.rv-sublist {
  position: fixed; top: 0; right: 0; bottom: 0;
  width: min(380px, 88vw);
  z-index: 2147482998;
  display: flex; flex-direction: column;
  background: #ffffff; color: #1a1a18;
  border-left: 1px solid #e6e6e0;
  box-shadow: -8px 0 24px rgba(26, 26, 24, 0.12);
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  pointer-events: auto;
}
.rv-sublist[hidden] { display: none; }
.rv-sublist-head {
  flex: none; display: flex; align-items: center; gap: 8px;
  padding: 10px 12px; border-bottom: 1px solid #ececea;
}
.rv-sublist-title { font-weight: 600; font-size: 13px; }
.rv-sublist-count {
  margin-left: auto; font-size: 11px; color: #8a8a82;
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
/* R40 采集态提示（独立 span #rv-sublist-live）：「· 采集中」/空——头部读作
   「12 句 · 采集中」/「12 句」，行数计数仍走既有 #rv-sublist-count 不动 */
.rv-sublist-live { flex: none; font-size: 11px; color: #fa6400; white-space: nowrap; }
.rv-sublist-close {
  all: unset; box-sizing: border-box; cursor: pointer; flex: none;
  width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; font-size: 12px; line-height: 1;
  background: #f3f3ee; color: #5c5c56;
}
.rv-sublist-close:hover { background: #e8e8e0; color: #1a1a18; }
/* 列表滚动：overscroll-behavior contain 防止滚到头链式带动页面滚动（不翻页）；
   内部滚动事件冒出 shadow 时 target=host，window scroll 关气泡链路按此放行（不关气泡） */
.rv-sublist-body {
  flex: 1 1 auto; overflow-y: auto; overscroll-behavior: contain;
  padding: 6px 0 12px;
}
.rv-sublist-row {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 7px 12px 7px 10px; cursor: pointer;
  border-left: 2px solid transparent;
}
.rv-sublist-row:hover { background: #f7f7f4; }
.rv-sublist-row.rv-sublist-cur { border-left-color: #fa6400; background: #fff4ec; }
.rv-sublist-time {
  flex: none; min-width: 38px; text-align: right;
  font-size: 11px; line-height: 1.9; color: #8a8a82;
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.rv-sublist-time.rv-sublist-no-t { color: #b0b0a8; }
.rv-sublist-main { flex: 1 1 auto; min-width: 0; }
.rv-sublist-en {
  margin: 0;
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 13px; line-height: 1.45; color: #1a1a18;
  word-break: break-word;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.rv-sublist-zh {
  margin: 2px 0 0; font-size: 12px; line-height: 1.4; color: #5c5c56;
  word-break: break-word;
  display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;
}
.rv-sublist-zh.rv-sublist-zh-empty { color: #b0b0a8; }
.rv-sublist-star {
  all: unset; box-sizing: border-box; cursor: pointer; flex: none;
  width: 24px; height: 24px; margin-top: 2px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; font-size: 14px; line-height: 1; color: #b0b0a8;
}
.rv-sublist-star:hover { background: #f3f3ee; color: #fa6400; }
.rv-sublist-star.rv-sublist-star-on { color: #fa6400; }
.rv-sublist-empty {
  margin: 0; padding: 28px 16px; text-align: center;
  font-size: 12px; line-height: 1.6; color: #8a8a82;
}
/* 逐句列表深色同套（.rv-dark 由 applyThemeClass/创建时按系统主题挂） */
.rv-sublist.rv-dark {
  background: #242422; color: #e8e8e2;
  border-left-color: #3a3a36;
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.5);
}
.rv-dark .rv-sublist-head { border-bottom-color: #3a3a36; }
.rv-dark .rv-sublist-count { color: #a5a59c; }
.rv-dark .rv-sublist-live { color: #ff9a55; }
.rv-dark .rv-sublist-close { background: #33332e; color: #a5a59c; }
.rv-dark .rv-sublist-close:hover { background: #3e3e38; color: #e8e8e2; }
.rv-dark .rv-sublist-row:hover { background: #2c2c29; }
.rv-dark .rv-sublist-row.rv-sublist-cur { background: #3a2c1e; border-left-color: #fa6400; }
.rv-dark .rv-sublist-time { color: #a5a59c; }
.rv-dark .rv-sublist-time.rv-sublist-no-t { color: #7d7d75; }
.rv-dark .rv-sublist-en { color: #e8e8e2; }
.rv-dark .rv-sublist-zh { color: #a5a59c; }
.rv-dark .rv-sublist-zh.rv-sublist-zh-empty { color: #7d7d75; }
.rv-dark .rv-sublist-star { color: #7d7d75; }
.rv-dark .rv-sublist-star:hover { background: #33332e; color: #ff9a55; }
.rv-dark .rv-sublist-star.rv-sublist-star-on { color: #ff9a55; }
.rv-dark .rv-sublist-empty { color: #a5a59c; }
.rv-syntax {
  margin: 6px 0 8px;
  padding: 8px 10px;
  background: #f4f7fb;
  border-left: 3px solid #3b6ea5;
  border-radius: 6px;
  font-size: 12.5px;
  line-height: 1.55;
  color: #1f2d3d;
}
.rv-syntax-t { font-weight: 700; color: #3b6ea5; margin-bottom: 4px; }
.rv-syntax-row { margin: 2px 0; }
.rv-syntax-clauses { margin: 4px 0 0; padding-left: 16px; }
.rv-syntax-clauses li { margin: 2px 0; }
.rv-dark .rv-syntax { background: #262e38; border-left-color: #6ea4dc; color: #dce6f0; }
.rv-dark .rv-syntax-t { color: #7db4ec; }
.rv-hl-tip {
  position: fixed;
  z-index: 2147483001;
  display: none;
  align-items: center;
  gap: 8px;
  max-width: 300px;
  padding: 6px 10px;
  border-radius: 8px;
  background: #ffffff;
  color: #1a1a18;
  border: 1px solid #e6e6e0;
  box-shadow: 0 6px 18px rgba(26, 26, 24, 0.14);
  font-size: 12.5px;
  line-height: 1.4;
  pointer-events: auto;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
}
.rv-hl-tip.rv-show { display: flex; }
.rv-hl-tip-w { font-weight: 600; font-family: Georgia, serif; }
.rv-hl-tip-ph { color: #8a8a82; font-size: 11.5px; }
.rv-hl-tip-m { color: #4a4a44; }
.rv-hl-tip-speak {
  all: unset; cursor: pointer; font-size: 13px; padding: 2px 4px; border-radius: 4px;
}
.rv-hl-tip-speak:hover { background: #f2f2ee; }
.rv-hl-tip.rv-dark { background: #242422; color: #e8e8e2; border-color: #3a3a36; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55); }
.rv-hl-tip.rv-dark .rv-hl-tip-ph { color: #a5a59c; }
.rv-hl-tip.rv-dark .rv-hl-tip-m { color: #d6d6ce; }
.rv-hl-tip.rv-dark .rv-hl-tip-speak:hover { background: #33332e; }
.rv-sublist-controls, .rv-sublist-tools {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 12px;
  border-bottom: 1px solid #ececea;
}
.rv-sublist-pill {
  all: unset;
  box-sizing: border-box;
  cursor: pointer;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  background: #f3f3ee;
  color: #5c5c56;
  border: 1px solid transparent;
}
.rv-sublist-pill:hover { background: #e8e8e0; color: #1a1a18; }
.rv-sublist-pill.rv-on { background: #fff4ec; border-color: #fa6400; color: #fa6400; }
.rv-sublist-search {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid #e0e0d8;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  background: #fafaf8;
  color: #1a1a18;
  outline: none;
}
.rv-sublist-search:focus { border-color: #fa6400; }
.rv-dark .rv-sublist-controls, .rv-dark .rv-sublist-tools { border-bottom-color: #3a3a36; }
.rv-dark .rv-sublist-pill { background: #33332e; color: #a5a59c; }
.rv-dark .rv-sublist-pill:hover { background: #3e3e38; color: #e8e8e2; }
.rv-dark .rv-sublist-pill.rv-on { background: #3a2c1e; border-color: #fa6400; color: #ff9a55; }
.rv-dark .rv-sublist-search { background: #2c2c29; border-color: #44443f; color: #e8e8e2; }
`;

  // 全屏适配：Twitch 全屏的是 div.root（含聊天区），YouTube 全屏的是播放器容器，
  // host 挂在 documentElement 时位于全屏元素之外，全屏期间浏览器只渲染 fullscreenElement
  // 子树——气泡/悬浮球照常创建却不上屏，表现为「全屏里点弹幕没反应」。
  // 全屏期间把 host 搬进 fullscreenElement、退出搬回；全屏元素无 transform，
  // position:fixed 仍按视口坐标定位，搬移不影响气泡位置。
  // 不只在 fullscreenchange 里搬：事件可能漏发（实测环境有），站点（Twitch 的 React）
  // 也可能把 host 从全屏子树里摘掉，所以每次出气泡前 positionBubble 还会再校正一次。
  function getFullscreenElement() {
    try {
      return document.fullscreenElement || document.webkitFullscreenElement || null;
    } catch (_) {
      return null;
    }
  }

  function isFullscreenActive() {
    return !!getFullscreenElement();
  }

  function syncDockVisibility() {
    if (!dock) return;
    const shouldHide = !!(dockHidden || isFullscreenActive());
    dock.hidden = shouldHide;
    dock.classList.toggle('rv-dock-hidden', shouldHide);
  }

  function setDockHidden(hidden, persist = true) {
    dockHidden = !!hidden;
    syncDockVisibility();
    if (persist) {
      try {
        Promise.resolve(chrome.storage.local.set({ [DOCK_HIDDEN_KEY]: dockHidden })).catch(() => {});
      } catch (_) {}
    }
  }

  function onFullscreenChange() {
    mountHost();
    syncDockVisibility();
  }

  function mountHost() {
    if (!host) return;
    const fse = getFullscreenElement();
    // <video>/<img> 等不能有子节点：无处可挂时退回 documentElement，别让 appendChild 抛错
    const canHost = !!(fse && fse.nodeType === 1 && fse !== document.documentElement &&
      !/^(VIDEO|AUDIO|IMG|IFRAME|CANVAS|OBJECT|EMBED)$/i.test(fse.tagName));
    const target = canHost ? fse : document.documentElement;
    if (target && host.parentNode !== target) {
      try {
        target.appendChild(host);
      } catch (_) {
        try { document.documentElement.appendChild(host); } catch (_) {}
      }
    }
    syncDockVisibility();
  }

  // —— 深色模式（1.8，跟随系统，无新设置键）——
  // 气泡/悬浮球/「译」开关都挂在闭式 Shadow DOM 里，页面暗不暗只能靠 matchMedia 判定；
  // 命中 prefers-color-scheme: dark 时给三者挂 .rv-dark（深色配色全部写在 CSS 的
  // .rv-dark 覆盖里，见下方 CSS 模板与 content.css 同步块），系统主题切换经
  // change 监听实时跟随。host 样式不动，任何一步失败都静默退回浅色。
  let darkMq = null;
  let themeWatched = false;

  function systemPrefersDark() {
    try {
      if (!darkMq) darkMq = window.matchMedia('(prefers-color-scheme: dark)');
      return !!(darkMq && darkMq.matches);
    } catch (_) {
      return false;
    }
  }

  function applyThemeClass() {
    try {
      const dark = systemPrefersDark();
      if (bubble) bubble.classList.toggle('rv-dark', dark);
      if (dock) dock.classList.toggle('rv-dark', dark);
      if (hlTip) hlTip.classList.toggle('rv-dark', dark);
      if (ytSub.toggleEl) ytSub.toggleEl.classList.toggle('rv-dark', dark);
      // R39 逐句列表浮层：已创建时随系统主题同步 .rv-dark（创建时也各带一次）
      if (rvSub.panel) rvSub.panel.classList.toggle('rv-dark', dark);
      // R9 段译译文块是亮 DOM 注入：系统主题切换时逐块同步 .rv-dark（创建时也会各带一次）
      document.querySelectorAll('.rv-para-zh').forEach(function (d) {
        d.classList.toggle('rv-dark', dark);
      });
    } catch (_) {}
  }

  function watchSystemTheme() {
    try {
      if (themeWatched) return;
      if (!darkMq) darkMq = window.matchMedia('(prefers-color-scheme: dark)');
      if (!darkMq || typeof darkMq.addEventListener !== 'function') return;
      themeWatched = true;
      darkMq.addEventListener('change', function () {
        applyThemeClass();
      });
    } catch (_) {}
  }

  function ensureUi() {
    if (host && bubble) return;
    host = document.createElement('div');
    host.setAttribute('data-rv', '1');
    // 不要用 all:initial + 0 尺寸，避免 fixed 子元素被裁切/不可见
    // 钉在视口原点：子元素 absolute 的 left/top = 视口坐标
    // 禁止 transform/filter/contain（会把定位包含块改成文档）
    host.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;' +
      'z-index:2147483000;overflow:visible;pointer-events:none;';

    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    bubble = document.createElement('div');
    bubble.className = 'rv-bubble';
    // R155（丙 R145 评估面④落实）：气泡对话语义——查词结果展示卡非交互对话，role=region
    // 非 dialog（R116 评估维持），零视觉零行为（纯属性追加；闭式 shadow 内 AT 经可访问性树可达）
    bubble.setAttribute('role', 'region');
    bubble.setAttribute('aria-label', '取词释义');
    shadow.appendChild(bubble);

    dock = document.createElement('div');
    dock.className = 'rv-dock';
    updateDock();
    dock.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const t = e.target;
      // 手动关闭悬浮栏按钮：优先拦截，避免穿透到 .rv-dock-btn 或打开侧栏
      if (t && t.closest && t.closest('#rv-dock-close')) {
        try { setDockHidden(true); } catch (_) {}
        return;
      }
      // R39「列」按钮（字幕逐句列表浮层开关）：同 R28 口径——新按钮命中分支必须放在
      // 下方 .rv-dock-btn 的泛命中之前（泛命中会把所有 dock 小按钮分发成 paraToggle）。
      if (t && t.closest && t.closest('#rv-sub-list')) {
        try { rvSubToggle(); } catch (_) {} // 列表开关分发抛错不冒泡到全局（与 paraToggle 同款兜底）
        return;
      }
      // 精读模式开关「精读」：放在 .rv-dock-btn 泛命中之前
      if (t && t.closest && t.closest('#rv-reader-btn')) {
        try { rvReaderToggle(); } catch (_) {}
        return;
      }
      // R28「导出」按钮：命中分支必须放在「段」按钮判断之前——下方 .rv-dock-btn 的泛命中
      // 会把所有 dock 小按钮都分发成 paraToggle（R2/R9 断言锁定的语义），新按钮先截获。
      // 既有「段」开关与「今日」胶囊（开侧栏）行为一律不动。
      if (t && t.closest && t.closest('#rv-para-export')) {
        try { paraExportZh(); } catch (_) {} // 导出分发抛错不冒泡到全局（与 paraToggle 同款兜底）
        return;
      }
      // R55「HTML」按钮：与「导出」同款手法——命中分支放在下方 .rv-dock-btn 的泛命中之前
      //（泛命中会把所有 dock 小按钮分发成 paraToggle），先截获；分发抛错不冒泡到全局。
      // 注意 id 不同名（rv-para-export-html），closest('#rv-para-export') 不会误吞本按钮。
      if (t && t.closest && t.closest('#rv-para-export-html')) {
        try { paraExportZh('html'); } catch (_) {} // HTML 形态导出：与 Markdown 共享收集/补译链路
        return;
      }
      // R9 段译开关：「段」小按钮的点击在这里拦截（不冒泡成「打开侧栏」）
      if (t && t.closest && t.closest('.rv-dock-btn')) {
        try { paraToggle(); } catch (_) {} // 1.10 审计：开关分发抛错不冒泡到全局
        return;
      }
      try {
        // R135（v1.135.0，R117 挂账收编）：同步 try 收不住 promise rejection——扩展重载窗
        // 点 dock 星标/今日胶囊冒 unhandled；补 .catch(() => {}) 同款网（storage.set 先例
        // :2798/:4445 同族），零行为变化（成功路径逐字节）。
        chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
      } catch (_) {}
    });
    shadow.appendChild(dock);

    hlTip = document.createElement('div');
    hlTip.className = 'rv-hl-tip';
    hlTip.setAttribute('role', 'tooltip');
    hlTip.addEventListener('mouseenter', function () {
      if (hlTipTimer) { clearTimeout(hlTipTimer); hlTipTimer = null; }
    });
    hlTip.addEventListener('mouseleave', function () {
      hlTipHideSoon();
    });
    hlTip.addEventListener('click', function (e) {
      const sp = e.target && e.target.closest ? e.target.closest('.rv-hl-tip-speak') : null;
      if (!sp) return;
      e.preventDefault();
      e.stopPropagation();
      const w = sp.getAttribute('data-w') || '';
      if (w) speakText(w);
    });
    shadow.appendChild(hlTip);

    wireActionDelegation();
    wireBubbleDrag(); // 1.7 气泡可拖动：按住标题行拖动整个气泡

    // 1.8 深色模式：初始化即按系统主题挂 .rv-dark，并监听系统切换实时跟随
    applyThemeClass();
    watchSystemTheme();

    // 全屏适配（mountHost 在模块作用域，见上方）：进全屏挂进 fullscreenElement，退出搬回；并同步隐藏/恢复底部悬浮栏
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    mountHost();
    syncDockVisibility();
    window.__rvHost = host;
  }

  function isWordChar(ch) {
    return /[A-Za-z'-]/.test(ch || '');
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

  /** 取光标下英文词：caret 词边界优先，其次链接短文本，再次按 x 估词；
   *  最后经 chrome.dom 穿透闭式 shadow（实时字幕层）。点在空白处一律返回空 */
  function headFromDblclick(clientX, clientY) {
    // 1) caret 词边界：取到的词矩形必须盖住/贴近点击点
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
          // caret 吸附到的词离点击点太远 = 点在空白处，直接放弃（不再往下兜底）
          if (!rectNearPoint(rr, clientX, clientY)) return '';
          const word = text.slice(start, end).replace(/^-+|-+$/g, '');
          if (word && /^[A-Za-z]/.test(word)) return word;
        }
        // 词形不合格（数字/符号）或矩形异常：继续走元素兜底
      }
      // caret 落在词间空白：继续走元素兜底
    }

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
    let root = el.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,dd,dt') ||
               el.closest('div,section,article') || document.body;
    let walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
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

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  // escapeHtml 连引号一起转义，同一函数即可覆盖「文本内容」与「双引号属性」两种上下文
  //（1.10 审计：属性插值点统一走它，不再单设 escapeAttr）
  function escapeAttr(s) {
    return escapeHtml(s);
  }

  // 1.10 审计：文档级手势/防抖定时器回调统一包一层 try/catch——站点 DOM 异常（如 closest
  // 被站点脚本改写后抛错）、扩展 API 异常等都不冒泡成全局 Uncaught Error。selectionchange/
  // copy 此前已各自带 try/catch，这里补齐 dblclick/click/mouseup/mousedown/keydown/scroll
  // 与 mouseup 防抖定时器回调、气泡动作分发等剩余入口。
  function safeHandler(fn) {
    return function (e) {
      try {
        return fn(e);
      } catch (_) {}
    };
  }

  function applyFontSize() {
    if (!bubble) return;
    bubble.style.fontSize = `${settings.fontSize || 15}px`;
  }

  /**
   * 气泡是 position:fixed → 坐标必须用视口坐标（rect.left/top）
   * 不能加 scrollX/Y（加了会滚出屏幕，表现为「双击没反应」）
   */
  function positionBubble(rect) {
    if (!bubble) return;
    // 全屏/被站点重渲染摘掉时先校正 host 挂载点，再量尺寸（挂载点不对量出来是 0×0）
    mountHost();
    // 防抖时间只在「真正弹出」时刷新：异步回填（FIND_WORD/句译/义项展开）会重定位，
    // 若每次都刷新 justShownAt，点空白隐藏会被 300ms 防抖无限续期——表现为点不掉。
    const wasShown = bubble.classList.contains('rv-show');
    if (!bubbleHidden) {
      bubble.classList.add('rv-show');
      if (!wasShown) justShownAt = Date.now();
    }
    bubble.style.visibility = 'hidden';
    const bw = bubble.offsetWidth || 240;
    const bh = bubble.offsetHeight || 120;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let ax = Number(rect.left) || 40;
    let ay = Number(rect.top) || 40;
    if (rect.width != null) ax = Number(rect.left) + Number(rect.width) / 2;
    ax = Math.min(Math.max(ax, 12), Math.max(12, vw - 12));
    ay = Math.min(Math.max(ay, 12), Math.max(12, vh - 12));

    let x = ax - 12;
    let y = ay - bh - 10;
    if (y < 8) y = (Number(rect.bottom) || ay + 24) + 10;

    x = Math.min(Math.max(x, 8), Math.max(8, vw - bw - 8));
    y = Math.min(Math.max(y, 8), Math.max(8, vh - bh - 8));
    bubble.style.left = Math.round(x) + 'px';
    bubble.style.top = Math.round(y) + 'px';
    bubble.style.visibility = 'visible';
    if (typeof scrollHideTimer !== 'undefined' && scrollHideTimer) {
      clearTimeout(scrollHideTimer);
      scrollHideTimer = null;
    }
  }

  function hideBubble() {
    // 气泡隐藏 = 朗读终止（音频不脱离气泡成孤儿）
    if (ttsActive()) {
      ttsStop();
      ttsState = 'idle';
    }
    if (!bubble) return;
    bubbleHidden = true;
    bubble.classList.remove('rv-show');
    current = null;
    if (typeof syncDebug === 'function') syncDebug();
  }

  function updateDock() {
    if (!dock) return;
    // R9 段译开关：胶囊右侧追加「段」小按钮（.rv-dock-btn，独立 class 与胶囊同底色圆角；
    // 开启时橙色描边 .rv-on）。dock 整体 innerHTML 重建，开关态由 paraState.on 决定；
    // 点击分发在 ensureUi 里对 dock 做事件委托（按钮命中 → paraToggle，否则开侧栏）。
    // R28：「段」旁追加「导出」小按钮（id=rv-para-export，复用 .rv-dock-btn 形制）——
    // 收集本页段译候选段的双语对照下载为 Markdown。始终显示、不依赖段译开关
    // （已译段在 DOM/内存缓存/持久缓存里就能导）。放在「段」之后：前面元素坐标不变，
    // 既有 dock 命中/矩形断言不受影响；点击分发见 ensureUi（导出分支在 paraToggle 之前）。
    // R39：再追加「列」小按钮（id=rv-sub-list，复用 .rv-dock-btn 形制，与「导出」同款
    // 始终显示、不依赖字幕开关）——开关右侧「字幕逐句列表」精听浮层。放在「导出」之后：
    // 前面元素（星/今日/段/导出）坐标零移动（verify-r2/r28 矩形断言不受影响）。
    // R55：再追加「HTML」小按钮（id=rv-para-export-html，复用 .rv-dock-btn 形制）——紧邻
    // 「导出」之后（「列」之前）：段译双语对照的 HTML 形态导出（打印/分享友好），与 Markdown
    // 「导出」并列共享同一收集/补译链路。既有 #rv-para-export 节点的文案/属性/位置一个字不动
    //（r28 对既有按钮有锁定断言）；「列」仅整体右移（r39 ①b 断言只锁 top 一致 + left 更大，仍成立）。
    dock.innerHTML =
      `<span class="rv-dock-star">★</span><span class="rv-dock-count">今日 ${todayCount}</span>` +
      `<span class="rv-dock-btn${paraState.on ? ' rv-on' : ''}" id="rv-para-btn" title="段落对照阅读：在每个可见段落下方显示中文翻译">段</span>` +
      `<span class="rv-dock-btn" id="rv-para-export" title="导出本页段落双语对照（Markdown，含缓存中的已译段）">导出</span>` +
      `<span class="rv-dock-btn" id="rv-para-export-html" title="导出本页段落双语对照（HTML，打印/分享友好，含缓存中的已译段）">HTML</span>` +
      `<span class="rv-dock-btn" id="rv-sub-list" title="字幕逐句列表：右侧浮层逐句列出当前字幕，点句跳转、★ 收句">列</span>` +
      `<span class="rv-dock-btn${rvReader.open ? ' rv-on' : ''}" id="rv-reader-btn" title="纯净精读模式：提取文章正文，支持字号/主题/段落对照">精读</span>` +
      `<button type="button" class="rv-dock-close" id="rv-dock-close" aria-label="关闭底部悬浮栏" title="隐藏底部悬浮栏（可在扩展弹窗重新开启）">×</button>`;
    syncParaBtnState(); // R10：dock 重建后补挂段译进行中呼吸态
    rvSubBtnState(); // R39：dock 重建后恢复「列」按钮开关描边
    rvReaderBtnState();
    syncDockVisibility();
  }

  function setStatus(msg, isError = false) {
    const el = shadow && shadow.getElementById('rv-status');
    if (!el) return;
    el.textContent = msg;
    el.className = isError ? 'rv-status rv-error' : 'rv-status';
  }

  function renderBubble(payload) {
    try {
      renderBubbleInner(payload);
    } catch (_) {
      // 气泡渲染失败不抛给全局
    }
  }

  function renderBubbleInner(payload) {
    ensureUi();
    applyFontSize();
    const r = payload.result || {};
    // head = 用户选中的原文（长文只作预览，避免气泡爆炸）
    const head = payload.head;
    const isSel = payload.mode === 'selection' || (head && head.split(/\s+/).length > 6);
    const preview = isSel ? (head.length > 160 ? head.slice(0, 160) + '…' : head) : head;
    const wordClass = isSel ? 'rv-word rv-sel' : 'rv-word';

    const compact = settings.bubbleDensity === 'compact';
    if (current) current.rect = payload.rect; // 义项展开/收起后需按原锚点重新定位

    // 「本句义」与选义项只在单词模式生效
    const isWordMode = !isSel && (!payload.mode || payload.mode === 'word');
    const ctxHtml = (isWordMode && current && current.ctxSense)
      ? `<p class="rv-ctx" id="rv-ctx-line"><span class="rv-ctx-t">本句</span>${escapeHtml(current.ctxSense)}</p>`
      : '';
    const sensesHtml = (collapsed) => `
      <div class="rv-senses${collapsed ? ' rv-collapsed' : ''}" id="rv-senses">${r.senses.map((s, i) => `<p class="rv-sense"><span class="rv-sense-no">${i + 1}</span>${escapeHtml(s)}</p>`).join('')}</div>`;
    const sensesBlock = r.senses && r.senses.length > 1
      ? (r.senses.length > 4
        ? sensesHtml(true) + `<button class="rv-more" id="rv-expand">展开全部 ${r.senses.length} 条义项</button>`
        : sensesHtml(false))
      : '';
    const meaningBlock = !(r.senses && r.senses.length > 1)
      ? `<p class="rv-meaning" id="rv-meaning">${r.meaning ? escapeHtml(r.meaning) : '<span class="rv-loading">查询中</span>'}</p>`
      : '';
    const synParts = [];
    if (r.syn && r.syn.length) synParts.push('同义 ' + r.syn.map((s) => escapeHtml(s)).join('、'));
    if (r.ant && r.ant.length) synParts.push('反义 ' + r.ant.map((s) => escapeHtml(s)).join('、'));
    const synLine = (!compact && synParts.length)
      ? `<p class="rv-syn"><span class="rv-syn-t">同反</span>${synParts.join(' ｜ ')}</p>`
      : '';
    const srcBadge = sourceBadge(r.source);
    const srcLine = (r.source && r.meaning && r.meaning !== '查询中…')
      ? `<p class="rv-srcline">来源 ${escapeHtml(srcBadge)}${current && current.elapsedMs != null ? ' · ' + current.elapsedMs + 'ms' : ''}</p>`
      : '';

    // 视频学英语三件套按钮（1.6 R3）：只在单词/短语模式且取词来自字幕区时出现，
    // 普通网页气泡一律不加（保持轻）。「收句」还需双语字幕开着且该行中文已在缓存。
    // 1.7：重播/收句按钮 title 带当前句起点（m:ss），鼠标悬停即知这句话是几点几分说的
    const ytActionsHtml = (isWordMode && current && current.fromCaption)
      ? '<button class="rv-btn" id="rv-replay" title="跳回本句字幕开头重播（起点 ' + escapeAttr(ytLineStartClock()) + '）">↺ 本句重播</button>' +
        ((ytSub.on && current.captionLine && ytSub.cache.get(current.captionLine))
          ? '<button class="rv-btn" id="rv-save-sent" title="把本句英文+中文收进生词本（句子卡，起点 ' + escapeAttr(ytLineStartClock()) + '）">★ 收句</button>'
          : '')
      : '';

    // R10 AI 补查：一次查询的最终释义为空（含「查询失败/扩展已更新」兜底文案）且 head
    // 是纯单词时，操作行给「AI 补查」——在线源全挂时用户手动点名本机模型解释。
    // 「查询中…」是过渡态不算最终空结果；用户已手动关气泡的场景由 bubbleHidden 拦截上屏，
    // 不必在此特判。enableLLM 未开也渲染（点击后由 SW 返回引导错误），仅换 title。
    const aiMeaningRaw = String(r.meaning || '');
    const aiEligible =
      isWordMode &&
      /^[A-Za-z][A-Za-z'’-]*$/.test(String(head || '')) &&
      aiMeaningRaw !== '查询中…' &&
      (!aiMeaningRaw || /^查询失败/.test(aiMeaningRaw) || /^扩展已更新/.test(aiMeaningRaw));
    const aiTitle = settings.enableLLM
      ? '用本机模型解释这个词（需在设置里启用）'
      : '在设置页启用本机模型后可用';
    const aiBtnHtml = aiEligible
      ? `<button class="rv-btn" id="rv-ai"${current && current.aiBusy ? ' disabled' : ''} title="${escapeAttr(aiTitle)}">${current && current.aiBusy ? 'AI 补查中…' : 'AI 补查'}</button>`
      : '';

    bubble.innerHTML = `
      <div class="rv-word-row" style="display:flex;align-items:flex-start;gap:14px;margin:0 0 2px;">
        <p class="${wordClass}" style="min-width:0;margin:0;">${escapeHtml(preview)}</p>
        ${r.freq ? `<span class="rv-freq">${escapeHtml(r.freq)}</span>` : ''}
        <button class="rv-speak-btn" id="rv-speak" title="朗读" aria-label="朗读" style="display:inline-flex;align-items:center;justify-content:center;flex:none;padding:4px 5px;margin-top:2px;border-radius:8px;cursor:pointer;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>
        </button>
      </div>
      ${isSel ? `<p class="rv-status">已选 ${String(head).split(/\s+/).filter(Boolean).length} 词 · ${String(head).length} 字符</p>` : ''}
      ${r.phonetic ? `<p class="rv-phonetic">${escapeHtml(r.phonetic)}</p>` : ''}
      ${meaningBlock}
      ${ctxHtml}
      ${sensesBlock}
      ${!compact && r.inflect && r.inflect.length > 1 ? `<p class="rv-inflect"><span class="rv-inflect-t">词形</span>${r.inflect.map((f) => escapeHtml(f)).join(' · ')}</p>` : ''}
      ${r.pos || (!compact && r.defEn) ? `<p class="rv-meta">${r.pos ? `<span class="rv-pos">${escapeHtml(r.pos)}</span>` : ''}${!compact && r.defEn ? escapeHtml(r.defEn) : ''}</p>` : ''}
      ${!compact && r.entity ? `<p class="rv-entity">${escapeHtml(r.entity)}</p>` : ''}
      ${synLine}
      ${!compact && r.colloc ? `
        <div class="rv-colloc">
          <span class="rv-colloc-t">搭配</span>${r.colloc.map((p) => `<span class="rv-colloc-p">${escapeHtml(p[0])}<i>${escapeHtml(p[1])}</i></span>`).join('')}
        </div>` : ''}
      ${!compact && r.etym ? `<p class="rv-etym"><span class="rv-etym-t">词源</span>${escapeHtml(r.etym)}</p>` : ''}
      ${payload.sentence && (payload.sentence !== head || payload.mode === 'selection') ? `
        <div class="rv-sentence-box">
          <p class="rv-sentence-en" id="rv-sentence-en"${payload.mode === 'selection' && selEnHidden ? ' style="display:none"' : ''}>${escapeHtml(payload.sentence)}</p>
          <p class="rv-sentence-zh" id="rv-sentence-zh"></p>
          ${payload.mode === 'selection' ? `<button class="rv-more" id="rv-toggle-en">${selEnHidden ? '显示原文' : '隐藏原文'}</button>` : ''}
        </div>` : ''}
      ${r.example ? `
        <div class="rv-example">
          <p class="rv-example-en">${escapeHtml(r.example.s)}</p>
          ${r.example.s2 ? `<p class="rv-example-en">${escapeHtml(r.example.s2)}</p>` : ''}
          ${r.example.zh ? `<p class="rv-example-zh">${escapeHtml(r.example.zh)}</p>` : ''}
          <p class="rv-example-src">${r.example.ym ? `你在 ${escapeHtml(r.example.ym)}《${escapeHtml(r.example.t)}》读过` : `常见用法${r.senses && r.senses.length > 1 ? ' · 第一义项' : ''}`}</p>
        </div>` : ''}
      <div id="rv-syntax-box"></div>
      <div id="rv-picker"></div>
      <div class="rv-actions">
        <button class="rv-btn rv-star ${payload.alreadySaved ? 'rv-saved' : 'rv-primary'}" id="rv-save">★ ${payload.alreadySaved ? '已藏' : '收藏'}</button>
        <button class="rv-btn" id="rv-copy">复制</button>
        ${aiBtnHtml}
        ${ytActionsHtml}
        ${payload.sentence && payload.sentence !== head ? '<button class="rv-btn" id="rv-sent">整句翻译</button>' : ''}
        ${(isSel || (payload.sentence && payload.sentence !== head)) ? '<button class="rv-btn" id="rv-syntax" title="AI 长难句句法结构拆解">句法</button>' : ''}
        ${r.source && r.meaning && r.meaning !== '查询中…' ? '<button class="rv-btn" id="rv-report" title="词典释义有误？点此反馈">报错</button>' : ''}
        ${settings.hotkeysHint ? '<span class="rv-hint">Alt+S 藏 · Esc 关</span>' : ''}
      </div>
      ${srcLine}
      <p class="rv-status" id="rv-status"></p>
    `;

    positionBubble(payload.rect);
    if (isSel && payload.sentence) {
      runSentenceTranslation(payload.sentence);
    }
    if (typeof syncDebug === 'function') syncDebug();
  }

  /** 从指针/点击事件里识别动作按钮（按钮随渲染重建，委托到气泡容器上永不丢监听） */
  function actionFromEvent(e) {
    const path = e.composedPath ? e.composedPath() : [];
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (n && n.id && (
        n.id === 'rv-save' || n.id === 'rv-copy' || n.id === 'rv-sent' || n.id === 'rv-speak' ||
        n.id === 'rv-report' || n.id === 'rv-expand' ||
        n.id === 'rv-replay' || n.id === 'rv-save-sent' || // 视频三件套（1.6）
        n.id === 'rv-ai' || n.id === 'rv-toggle-en' || n.id === 'rv-syntax' || // R10：AI 补查 / 选区原文显隐 / 句法拆解
        n.id.indexOf('rv-pick') === 0
      )) return n.id;
    }
    return null;
  }

  // 来源徽章（④）：result.source → 可读标签
  const SOURCE_LABEL = {
    'ecdict': '本地词典', 'ecdict-full': '本地词典·全量', 'personal': '个人词库',
    'vocab': '生词本', 'entity': '专名库', 'finance': '财经表',
    'google': '谷歌', 'clients5': '谷歌直连', 'mymemory': 'MyMemory', 'llm': 'AI模型',
  };
  function sourceBadge(src) {
    if (!src) return '';
    return String(src).split('+').map(function (s) { return SOURCE_LABEL[s] || s; }).join('+');
  }

  /** 收藏选义项（③）：多义词点 ★ 先弹义项选择，选中即存（本句义优先推荐） */
  function showSensePicker() {
    const r = (current && current.result) || {};
    const holder = shadow.getElementById('rv-picker');
    if (!holder || holder.childElementCount) return;
    const opts = [];
    if (current.ctxSense) opts.push({ id: 'rv-pick-ctx', label: '本句义：' + current.ctxSense, rec: true });
    (r.senses || []).slice(0, 6).forEach(function (s, i) {
      opts.push({ id: 'rv-pick-' + i, label: s });
    });
    opts.push({ id: 'rv-pick-all', label: '全部义项（' + String(r.meaning || '').slice(0, 40) + '…）' });
    holder.innerHTML = '<div class="rv-picker">' +
      '<p class="rv-picker-t">收藏哪条释义？</p>' +
      opts.map(function (o) {
        // 1.10 审计：o.id 虽为内部常量（rv-pick-ctx/N/all），属性插值统一过 escapeAttr
        return `<button class="rv-btn rv-pick${o.rec ? ' rv-pick-rec' : ''}" id="${escapeAttr(o.id)}">${escapeHtml(o.label)}</button>`;
      }).join('') +
      '</div>';
    // 选择列表把气泡撑高后按原锚点重定位（1.5.2）：朝单词方向长，不朝屏幕外长
    if (current && current.rect) positionBubble(current.rect);
  }

  /** 「本句义」异步拉取（②）：首答渲染后发 CONTEXT_SENSE，返回后插入高亮行。失败静默。 */
  async function fetchContextSense(seq, head, sentence) {
    const r = current && current.result;
    if (!r || !r.senses || r.senses.length < 2 || !sentence || !settings.enableLLM) return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'CONTEXT_SENSE',
        word: head,
        sentence: sentence,
        senses: r.senses,
      }).catch(() => null);
      if (seq !== lookupSeq || !res || !res.ok || !res.meaning) return;
      if (!current || current.head !== head) return;
      current.ctxSense = res.meaning;
      const box = shadow.getElementById('rv-senses');
      if (box && !shadow.getElementById('rv-ctx-line')) {
        box.insertAdjacentHTML('beforebegin',
          `<p class="rv-ctx" id="rv-ctx-line"><span class="rv-ctx-t">本句</span>${escapeHtml(res.meaning)}</p>`);
        if (current.rect) positionBubble(current.rect);
      }
    } catch (_) {}
  }

  function runAction(id) {
    if (!current || !bubble) return;
    if (id === 'rv-save') {
      // 选义项收藏（③）：多义词先弹选择器（本句义推荐置顶），单词/长选区直接存
      const r0 = current.result || {};
      const headText0 = String(current.head || '');
      const isLong0 = headText0.split(/\s+/).length > 6 || headText0.length > 60;
      if (!isLong0 && r0.senses && r0.senses.length > 1) {
        showSensePicker();
        setStatus('选择要收藏的义项');
      } else {
        saveCurrent(null, shadow.getElementById('rv-save'));
      }
    } else if (id === 'rv-copy') {
      const text = `${current.head} ${(current.result && current.result.meaning) || ''}`.trim();
      navigator.clipboard.writeText(text).then(
        () => setStatus('已复制'),
        () => setStatus('复制失败', true)
      );
    } else if (id === 'rv-sent') {
      runSentenceTranslation(current.sentence);
    } else if (id === 'rv-speak') {
      speakText(current.head);
    } else if (id === 'rv-expand') {
      // 义项折叠切换（1.4.34）：展开后按原锚点重新定位，避免气泡长高后盖住选区
      const box = shadow.getElementById('rv-senses');
      const btn = shadow.getElementById('rv-expand');
      if (box && btn) {
        const collapsed = box.classList.toggle('rv-collapsed');
        const total = (current.result && current.result.senses && current.result.senses.length) || 0;
        btn.textContent = collapsed ? `展开全部 ${total} 条义项` : '收起义项';
        if (current.rect) positionBubble(current.rect);
      }
    } else if (id === 'rv-report') {
      // 词典纠错反馈（任务7）：写入 SW 待审队列，后续走 overrides 批量修正
      const r2 = current.result || {};
      const report = () => {
        try {
          chrome.runtime.sendMessage({
            type: 'REPORT_DICT_ERROR',
            entry: {
              word: current.head,
              meaning: r2.meaning || '',
              source: r2.source || '',
              page: String(location.href).slice(0, 150),
            },
          }).then((res) => setStatus(res && res.ok ? '已记录，感谢反馈' : '记录失败', !(res && res.ok)))
            .catch(() => setStatus('记录失败', true));
        } catch (_) { setStatus('记录失败', true); }
      };
      report();
    } else if (id === 'rv-ai') {
      // R10 AI 补查：LLM_EXPLAIN 直查通道（在线源全挂后用户手动点名本机模型解释）
      runAiExplain(shadow.getElementById('rv-ai'));
    } else if (id === 'rv-syntax') {
      runSyntaxBreakdown(shadow.getElementById('rv-syntax'));
    } else if (id === 'rv-toggle-en') {
      // R10 选区气泡对照：隐藏/显示英文原文（会话内记忆，不持久化）
      selEnHidden = !selEnHidden;
      const enBox = shadow.getElementById('rv-sentence-en');
      const tglBtn = shadow.getElementById('rv-toggle-en');
      if (enBox) enBox.style.display = selEnHidden ? 'none' : '';
      if (tglBtn) tglBtn.textContent = selEnHidden ? '显示原文' : '隐藏原文';
      if (current && current.rect) positionBubble(current.rect); // 高度变化后按锚点重定位
    } else if (id === 'rv-replay') {
      // 本句重播（1.6 R3）：跳回该行字幕的起始播放时刻重新播放
      ytReplayCurrent();
    } else if (id === 'rv-save-sent') {
      // 收句（1.6 R3）：整行英文字幕 + 中文译文存成句子卡
      ytSaveSentence(shadow.getElementById('rv-save-sent'));
    } else if (id.indexOf('rv-pick') === 0) {
      // 义项选择器（③）：ctx=本句义 / N=第N条义项 / all=全部
      const r2 = current.result || {};
      let meaning = r2.meaning || '';
      if (id === 'rv-pick-ctx' && current.ctxSense) meaning = current.ctxSense;
      else if (id === 'rv-pick-all') meaning = r2.meaning || '';
      else {
        const idx = parseInt(id.slice(8), 10);
        if (r2.senses && r2.senses[idx]) meaning = r2.senses[idx];
      }
      const picker = shadow.getElementById('rv-picker');
      if (picker) picker.innerHTML = '';
      saveCurrent({ meaning: meaning, forceMeaning: true }, shadow.getElementById('rv-save'));
    }
  }

  // R10 AI 补查：LOOKUP 最终释义为空时用户手动触发的 LLM 直查（SW 的 LLM_EXPLAIN，
  // {word, sentence} → {ok, meaning, pos, defEn} | {ok:false, error}）。
  // current.aiBusy 防重复点击（renderBubble 重建按钮时按该标志渲染禁用态）；
  // 失败恢复可点允许重试；成功整体替换 current.result 并按原锚点重渲染——
  // LLM_EXPLAIN 不带 senses 数组，meaning 单条显示，符合现状；source:'llm' 走来源徽章「AI模型」。
  async function runAiExplain(btn) {
    if (!current || !current.head || current.aiBusy) return;
    const cur = current;
    const word = String(cur.head || '');
    cur.aiBusy = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'AI 补查中…';
    }
    setStatus('AI 补查中…');
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'LLM_EXPLAIN',
        word: word,
        sentence: String(cur.sentence || ''),
      });
      if (current !== cur) return; // 等待期间已换词/关气泡：回包丢弃
      if (res && res.ok && res.meaning) {
        cur.result = {
          word: word,
          meaning: res.meaning,
          pos: res.pos || '',
          defEn: res.defEn || '',
          source: 'llm',
        };
        cur.aiBusy = false;
        renderBubble({
          head: word,
          sentence: cur.sentence,
          result: cur.result,
          rect: cur.rect,
          alreadySaved: !!cur.alreadySaved,
          mode: cur.mode || 'word',
        });
        setStatus('AI 补查成功');
        return;
      }
      setStatus('AI 补查失败：' + ((res && res.error) || '模型未返回释义'), true);
    } catch (e) {
      if (current !== cur) return;
      setStatus('AI 补查失败：' + String((e && e.message) || e), true);
    }
    // 失败收尾：按钮恢复可点（重试由 cur.aiBusy=false 放行；气泡还在才动 DOM）
    cur.aiBusy = false;
    const b = shadow && shadow.getElementById('rv-ai');
    if (b) {
      b.disabled = false;
      b.textContent = 'AI 补查';
    }
  }

  async function runSyntaxBreakdown(btn) {
    if (!current || current.syntaxBusy) return;
    const cur = current;
    const isSel = cur.mode === 'selection' || (cur.head && cur.head.split(/\s+/).length > 6);
    const text = String((isSel ? cur.head : (cur.sentence || cur.head)) || '').trim();
    if (!text) return;
    cur.syntaxBusy = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '拆解中…';
    }
    setStatus('句法拆解中…');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'LLM_SYNTAX_BREAKDOWN', text: text });
      if (current !== cur || bubbleHidden) return;
      const box = shadow && shadow.getElementById('rv-syntax-box');
      if (res && res.ok && res.breakdown && box) {
        const bd = res.breakdown || {};
        const clauses = Array.isArray(bd.clauses) ? bd.clauses : [];
        const keywords = Array.isArray(bd.keywords) ? bd.keywords : [];
        const clausesHtml = clauses.length
          ? '<ul class="rv-syntax-clauses">' + clauses.map(function (c) {
              if (typeof c === 'string') return '<li>' + escapeHtml(c) + '</li>';
              if (c && typeof c === 'object') {
                const role = c.role || c.label || c.type || '';
                const part = c.text || c.part || c.clause || '';
                const exp = c.explain || c.meaning || c.note || '';
                return '<li>' + (role ? '<b>[' + escapeHtml(role) + ']</b> ' : '') + escapeHtml(part) + (exp ? ' — ' + escapeHtml(exp) : '') + '</li>';
              }
              return '';
            }).join('') + '</ul>'
          : '';
        const kwHtml = keywords.length
          ? '<p class="rv-syntax-row"><b>关键词：</b>' + keywords.map(function (k) {
              if (typeof k === 'string') return escapeHtml(k);
              if (k && typeof k === 'object') return escapeHtml((k.word || k.term || '') + (k.meaning ? '（' + k.meaning + '）' : ''));
              return '';
            }).filter(Boolean).join(' · ') + '</p>'
          : '';
        box.innerHTML =
          '<div class="rv-syntax">' +
            '<div class="rv-syntax-t">句法拆解</div>' +
            (bd.structure ? '<p class="rv-syntax-row"><b>结构：</b>' + escapeHtml(bd.structure) + '</p>' : '') +
            (bd.translation ? '<p class="rv-syntax-row"><b>译文：</b>' + escapeHtml(bd.translation) + '</p>' : '') +
            clausesHtml +
            kwHtml +
          '</div>';
        if (cur.rect) positionBubble(cur.rect);
        setStatus(res.cached ? '句法拆解完成（缓存）' : '句法拆解完成');
      } else {
        setStatus('句法拆解失败：' + ((res && res.error) || '模型未返回结果'), true);
      }
    } catch (e) {
      if (current !== cur) return;
      setStatus('句法拆解失败：' + String((e && e.message) || e), true);
    } finally {
      cur.syntaxBusy = false;
      const b = shadow && shadow.getElementById('rv-syntax');
      if (b) {
        b.disabled = false;
        b.textContent = '句法';
      }
    }
  }

  // 浏览器内置语音合成（TTS）：仅在点击「读音」时调用，不做自动朗读。
  // 引擎由操作系统提供（零数据、零网络），首次点击有约 0.2~0.5s 冷启动属正常。
  // macOS 自带一批恶搞嗓音（Albert/Bahh/Zarvox…），按字母序常排最前——「沙哑感」的元凶，
  // 因此打分择优：高品质/增强 > Google > 公认自然的标准嗓音 > 系统默认，恶搞嗓音一票否决。
  const TTS_BAD_VOICE = /albert|bad news|good news|bahh|bells|boing|bubbles|cellos|jester|junior|kathy|organ|superstar|trinoids|whisper|wobble|zarvox|fred|ralph|rocko|sandy|shelley|flo|grandma|grandpa|eddy/i;
  function pickTtsVoice() {
    try {
      const voices = speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
      if (!voices.length) return null;
      const score = (v) => {
        const n = (v.name || '').toLowerCase();
        let s = 0;
        if (/premium|enhanced/.test(n)) s += 100;
        if (/google/.test(n)) s += 90;
        if (/samantha|ava|zoe|allison|susan|tom|serena|alex|daniel|kate|stephanie/.test(n)) s += 60;
        if (v.default) s += 20;
        if (TTS_BAD_VOICE.test(n)) s -= 100;
        return s;
      };
      return voices.slice().sort((a, b) => score(b) - score(a))[0] || null;
    } catch (_) {
      return null;
    }
  }
  function ttsActive() {
    return ttsState !== 'idle';
  }
  let ttsVoice = null;
  let ttsState = 'idle'; // idle | playing | paused（自维护状态：Chrome 的 paused/speaking 标志有已知 bug，不可信）
  let ttsGen = 0;        // 朗读代次：每次停止/重开 +1，被取消的旧 utterance 事件不许改动状态
  let lastSpoken = null;
  let lastSpeakClick = 0;

  // 清空朗读队列，并解除 Chrome 的 paused 残留——暂停后直接 cancel() 的话 paused 标志
  // 可能仍为 true，后续入队的语音会全部被扣在暂停队列里静音（「点很多次才响一次」的元凶）
  function ttsStop() {
    ttsGen++;
    try {
      if (speechSynthesis.paused) speechSynthesis.resume();
      speechSynthesis.cancel();
    } catch (_) {}
  }
  // 页面加载即预热嗓音列表：getVoices 首次常返回空列表，要等 voiceschanged 才齐全；
  // 不预热的话，每个页面第一次点击会落到系统默认的怪嗓音上，第二次才正常。
  try {
    if (typeof speechSynthesis !== 'undefined') {
      pickTtsVoice();
      speechSynthesis.addEventListener('voiceschanged', function () {
        ttsVoice = pickTtsVoice();
      });
    }
  } catch (_) {}

  // 按句子切分（缩写点不切：Mr./Dr./U.S.…），超长句再按逗号/分号二次切分，
  // 规避浏览器对超长单条语音的中途掐断
  function splitSpeechChunks(text) {
    const shielded = shieldAbbreviations(text);
    const raw = shielded.match(/[^.!?。！？]+[.!?。！？]+["”’)\]]*\s*|[^.!?。！？]+$/g) || [shielded];
    const chunks = [];
    for (const part of raw) {
      const s = unshieldAbbreviations(part).trim();
      if (!s) continue;
      if (s.length <= 220) { chunks.push(s); continue; }
      let buf = '';
      for (const piece of s.split(/(?<=[,;，；])\s+/)) {
        buf = (buf + ' ' + piece).trim();
        if (buf.length > 220) { chunks.push(buf); buf = ''; }
      }
      if (buf) chunks.push(buf);
    }
    return chunks.length ? chunks : [text];
  }

  function speakNow(text) {
    if (!ttsVoice) ttsVoice = pickTtsVoice();
    let voice = ttsVoice;
    const pref = settings && settings.ttsVoiceName;
    if (pref) {
      const hit = speechSynthesis.getVoices().find((v) => v.name === pref);
      if (hit) voice = hit; // 用户在设置页指定的嗓音优先
    }
    const gen = ttsGen;
    const chunks = splitSpeechChunks(text);
    let remaining = chunks.length;
    for (const chunk of chunks) {
      const u = new SpeechSynthesisUtterance(chunk);
      if (voice) u.voice = voice;
      u.lang = (voice && voice.lang) || 'en-US';
      u.rate = 0.95 * ((settings && Number(settings.ttsRate)) || 1);
      u.onend = u.onerror = function () {
        if (gen !== ttsGen || u.__done) return;
        u.__done = true;
        if (--remaining === 0) ttsState = 'idle'; // 全部播完自动回空闲
      };
      speechSynthesis.speak(u);
    }
  }

  function speakText(text) {
    try {
      if (typeof speechSynthesis === 'undefined') {
        setStatus('当前浏览器不支持发音', true);
        return;
      }
      // 上限约 2000 字符，覆盖整段划选（防失控超长）
      const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
      if (!clean) return;
      const isDouble = Date.now() - lastSpeakClick < 300;
      lastSpeakClick = Date.now();
      // 双击：停止并从头重读
      if (isDouble) {
        ttsStop();
        const target = lastSpoken || clean;
        lastSpoken = target;
        ttsState = 'playing';
        speakNow(target);
        return;
      }
      // 划选了新内容：停掉旧的直接读新的
      if (clean !== lastSpoken && ttsState !== 'idle') {
        ttsStop();
        lastSpoken = clean;
        ttsState = 'playing';
        speakNow(clean);
        return;
      }
      // 朗读中 → 暂停（用自维护状态判断，不依赖 Chrome 的标志位）
      if (ttsState === 'playing') {
        try { speechSynthesis.pause(); } catch (_) {}
        ttsState = 'paused';
        return;
      }
      // 暂停中 → 续读；若浏览器悄悄丢掉了队列（Chrome 偶发），降级为重新开始
      if (ttsState === 'paused') {
        if (!speechSynthesis.speaking && !speechSynthesis.pending && !speechSynthesis.paused) {
          lastSpoken = clean;
          ttsState = 'playing';
          speakNow(clean);
          return;
        }
        try { speechSynthesis.resume(); } catch (_) {}
        ttsState = 'playing';
        return;
      }
      // 空闲 → 开始新朗读
      lastSpoken = clean;
      ttsState = 'playing';
      speakNow(clean);
    } catch (_) {
      // 发音失败静默，不打扰页面
    }
  }

  // 最近一次按下的动作（用于「页面吞掉 click」时的兜底执行）
  let lastAction = null;

  function wireActionDelegation() {
    if (!bubble) return;
    // ① 常规路径：click 冒泡到气泡容器。监听器挂在容器上，
    //    mousedown/mouseup 之间按钮被重新渲染也能命中（click 落在公共祖先=容器）
    bubble.addEventListener('click', (e) => {
      const id = actionFromEvent(e);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      if (lastAction && lastAction.id === id) lastAction.done = true;
      try { runAction(id); } catch (_) {} // 1.10 审计：动作分发抛错不冒泡到全局
    });
    // ② 兜底：个别站点会把气泡按钮的真实 click 吞在页面层。
    //    监听挂在气泡容器的捕获阶段（影子树内部，能识别具体按钮）：
    //    pointerdown+pointerup 都在同一按钮上、150ms 内没等到 click 就直接执行。
    bubble.addEventListener(
      'pointerdown',
      (e) => {
        if (e.target === bubble) return;
        const id = actionFromEvent(e);
        lastAction = id ? { id, t: Date.now(), done: false } : null;
      },
      true
    );
    bubble.addEventListener(
      'pointerup',
      (e) => {
        if (!lastAction || lastAction.done) return;
        const id = actionFromEvent(e);
        if (!id || id !== lastAction.id) {
          lastAction = null;
          return;
        }
        setTimeout(() => {
          if (!lastAction || lastAction.id !== id || lastAction.done) return;
          lastAction.done = true;
          try { runAction(id); } catch (_) {} // 1.10 审计：兜底分发抛错不冒泡到全局
        }, 150);
      },
      true
    );
  }

  // 1.7 气泡拖动：按住标题行（.rv-word-row）拖动整个气泡跟随。只认 button 0 且目标不是
  // 标题行内的按钮/词频 chip；移动 >3px 才算拖动；pointerdown 即 preventDefault（防拖动
  // 选中页面/气泡文本），move 期间继续 preventDefault；松开结束。
  // 拖动结束后 100ms 内吞掉 click（捕获阶段）——防止拖动收尾落在按钮上误触动作委托；
  // positionBubble 下次渲染仍会按锚点重新定位，属可接受行为（Esc 关闭后恢复自动定位）
  let dragSuppressClickUntil = 0;
  function wireBubbleDrag() {
    if (!bubble) return;
    let drag = null;
    bubble.addEventListener('pointerdown', function (e) {
      try {
        if (e.button !== 0) return;
        const row = e.target && e.target.closest ? e.target.closest('.rv-word-row') : null;
        if (!row) return;
        if (e.target.closest('button, .rv-freq')) return; // 朗读按钮/词频 chip 不是拖动手柄
        drag = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          left: parseFloat(bubble.style.left) || (bubble.getBoundingClientRect().left || 0),
          top: parseFloat(bubble.style.top) || (bubble.getBoundingClientRect().top || 0),
          moved: false,
        };
        if (e.cancelable !== false) e.preventDefault();
        try { bubble.setPointerCapture(e.pointerId); } catch (_) {}
      } catch (_) {
        drag = null;
      }
    });
    bubble.addEventListener('pointermove', function (e) {
      try {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (!drag.moved) {
          if (Math.hypot(dx, dy) <= 3) return; // ≤3px 不算拖动（留给普通点击）
          drag.moved = true;
          bubble.classList.add('rv-dragging'); // cursor:move + user-select:none 只在拖动期间生效
        }
        if (e.cancelable !== false) e.preventDefault();
        bubble.style.left = Math.round(drag.left + dx) + 'px';
        bubble.style.top = Math.round(drag.top + dy) + 'px';
      } catch (_) {}
    });
    const endDrag = function (e) {
      try {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const moved = drag.moved;
        try { bubble.releasePointerCapture(e.pointerId); } catch (_) {}
        bubble.classList.remove('rv-dragging');
        drag = null;
        if (moved) {
          dragSuppressClickUntil = Date.now() + 100; // 拖动收尾的 click 不作数
          setStatus('已移动，Esc 关闭后下次查询恢复自动定位'); // 一次拖动只提示一次
        }
      } catch (_) {}
    };
    bubble.addEventListener('pointerup', endDrag);
    bubble.addEventListener('pointercancel', endDrag);
    // 拖动结束瞬间落在按钮上的 click 会误触发动作委托：捕获阶段抢先吞掉（仅拖动后 100ms 内）
    bubble.addEventListener('click', function (e) {
      if (Date.now() < dragSuppressClickUntil) {
        try { e.preventDefault(); e.stopPropagation(); } catch (_) {}
      }
    }, true);
  }

  // src（1.6）：取词来源附注，目前只有字幕区取词会带 { fromCaption: true, captionLine: 行文本 }
  // R50 F1：秒答气泡的 LOOKUP 补发延迟（ms）。首答零阻塞照旧；补发等首答渲染/✓态回填稳态后
  // 再走（SW 词典缓存命中为主）。下限由 verify.mjs 秒答用例的 400ms 观测窗钉死——窗口内
  // 不允许出现 LOOKUP 消息（「词表秒回不出网络查询」断言），600ms 留 ~180ms 定时器余量。
  const LOOKUP_ENRICH_DELAY_MS = 600;
  async function lookupAndShow(head, sentence, rect, mode, src) {
    try {
      await lookupAndShowInner(head, sentence, rect, mode, src);
    } catch (e) {
      try {
        const msg = isInvalidContext(e)
          ? '扩展已更新，请刷新本页（Cmd+R）后再查词'
          : '查询失败，请重试';
        if (shadow && shadow.getElementById('rv-status')) {
          setStatus(msg, true);
        } else if (head && rect) {
          // 气泡还没渲染就出错了：弹最小错误气泡，避免失败无声无息
          renderBubble({
            head,
            sentence: '',
            result: { word: head, meaning: msg },
            rect,
            alreadySaved: false,
            mode: mode || 'word',
          });
          setStatus(msg, true);
        }
      } catch (_) {}
    }
  }

  async function lookupAndShowInner(head, sentence, rect, mode, src) {
    if (!head) return;
    bubbleHidden = false; // 新的一次取词：允许出气泡
    ensureUi();
    const seq = ++lookupSeq;
    // 来自字幕区的取词（1.6）：current 带上标记与该行字幕文本，「本句重播/收句」靠它工作
    const fromCap = !!(src && src.fromCaption);
    const capLine = fromCap ? String((src && src.captionLine) || '') : '';
    const meta = {
      // 1.10 审计：h1.innerText / document.title 是页面可控文本（可含 <img onerror> 等字面量），
      // 在 content 侧只作数据存储、绝不进任何 innerHTML；这里截 300 与 ytSaveSentence、
      // SW 落库上限对齐，防止巨型 h1 innerText 撑爆消息通道
      title: (document.querySelector('h1')?.innerText?.trim() || document.title || '').slice(0, 300),
      url: location.href,
    };

    // ★ 词表未命中时 current 可能为 null（mousedown 时 hideBubble 会清空它），
    //   后面 prefetchKey(head, current.sentence…) 会抛 TypeError，被 lookupAndShow
    //   的 try/catch 吞掉 → 气泡完全不出现且无报错。任何查询进来先确保 current 就绪。
    current = {
      head,
      sentence: sentence || '',
      title: meta.title,
      url: meta.url,
      mode: mode || 'word',
      fromCaption: fromCap,
      captionLine: capLine,
      result: (current && current.head === head && current.result) ? current.result : null,
    };

    // ★ 页内词表优先：无论扩展 context 是否有效，命中就秒出
    const local = mode !== 'selection' ? localDictHit(head) : null;
    if (local) {
      const localResult = {
        word: head,
        phonetic: local.phonetic || '',
        pos: local.pos || '',
        meaning: local.meaning || '',
        defEn: local.defEn || '',
      };
      current = {
        head,
        sentence: sentence || '',
        title: meta.title,
        url: meta.url,
        mode: mode || 'word',
        fromCaption: fromCap,
        captionLine: capLine,
        result: localResult,
      };
      renderBubble({
        head,
        sentence: current.sentence,
        result: localResult,
        rect,
        alreadySaved: false,
        mode: mode || 'word',
      });
      // R50 F1 秒答气泡补全：页内词表无义项数组（无 senses/词频徽章/报错按钮），首答轻气泡
      // 照旧立即上屏（性能卖点不动），随后**异步补发一次 LOOKUP**（消息形状与下方 SW 完整
      // 路径逐字一致），回包是带 senses 的完整词典结果时无损刷新气泡——义项列表/词频徽章/
      // 报错按钮随 renderBubble 既有逻辑自动补齐，★ 也从「直接落库整串释义」升级为多义项
      // 选择器（runAction 读 current.result.senses，既有逻辑自然生效）。
      // 补发在 FIND_WORD 之后延迟 LOOKUP_ENRICH_DELAY_MS：首答渲染/✓态回填先稳态，词典补全
      // 随后跟进（SW 词典缓存命中为主，~10-30ms）；延迟同时守住 verify.mjs 秒答用例
      // 「词表秒回（不出网络查询）」的 400ms 观测窗——窗口内 __lookups 必须仍为空。
      // 页内词表无义项数组，不走本句义；仅当 SW 结果带 senses 时由后续路径触发（fetchContextSense）
      if (ctxAlive()) {
        try {
          let findFound = false;   // FIND_WORD 已确认已收藏：LOOKUP 回包 re-render 时并入 alreadySaved
          let enrichResult = null; // LOOKUP 回包的完整结果：FIND_WORD 后到时用它 re-render，防「✓后缩水」
          let enrichT0 = 0; // R56-3：补全查询起点（口径=词典查询本身，不含 600ms 渐进上屏设计延迟——
                            // 与 SW 完整路径 elapsedMs「查询耗时」同义对齐，回显在补全后的来源行）
          // 气泡仍开着且仍是本次查询的 head：hideBubble 置 bubbleHidden=true + current=null，
          // 之后的异步回包一律丢弃（不复活气泡）；换词由 seq 守卫拦截（回包不污染新气泡）
          const bubbleStillOnWord = () => !bubbleHidden && !!current && current.head === head;
          chrome.runtime
            .sendMessage({ type: 'FIND_WORD', word: head })
            .then((res) => {
              if (res && res.found) findFound = true; // 先记账（气泡关没关都要记，供 LOOKUP 回包并入）
              if (seq === lookupSeq && res && res.found && bubbleStillOnWord()) {
                renderBubble({
                  head,
                  sentence: current.sentence,
                  result: enrichResult || localResult,
                  rect,
                  alreadySaved: true,
                  mode: mode || 'word',
                });
              }
            })
            .catch(() => {});
          setTimeout(() => {
            // 发送前再守卫一道：换词/气泡已关/ctx 失效 → 连发都不发（省一次 SW 往返；
            // 回包即便来了也会被下方守卫丢弃）
            if (seq !== lookupSeq || !bubbleStillOnWord() || !ctxAlive()) return;
            enrichT0 = Date.now(); // R56-3：守卫通过、真正要发查询了才起表（失败/丢弃路径不记）
            chrome.runtime
              .sendMessage({ type: 'LOOKUP', word: head, sentence: current.sentence || '' })
              .then((res) => {
                // 回包无损刷新守卫（全部满足才 re-render）：未换词 && 气泡仍开着且仍是同一 head
                // && 回包有效——「有效」= 带 senses 数组的完整词典结果（与 R49 修复草案口径一致）。
                // 失败/超时/纯翻译兜底/带 error 的回包都不满足 → 静默保留秒答轻气泡，绝不降级为
                // 错误气泡（词频/义项拿不到就算了，秒答释义本身已经可用）
                if (seq !== lookupSeq || !bubbleStillOnWord()) return;
                if (!res || res.error || !res.meaning || !Array.isArray(res.senses) || !res.senses.length) return;
                enrichResult = res;
                if (current) {
                  current.result = res; // ★ 义项选择器/收藏/复制读 current.result：换完整结果
                  // R56-3：秒答（local 命中）路径此前来源行恒无耗时段（elapsedMs 仅 SW 完整路径赋值），
                  // 最高频取词面与 README「来源行回显查询耗时·性能可感知」承诺不符——补全回包有效时
                  // 记录补全查询耗时，renderBubble srcLine 既有逻辑自动带上「· Xms」（首答轻气泡无
                  // source 字段本就不出来源行，不受影响；失败/丢弃路径不写，无误导显示）
                  current.elapsedMs = Date.now() - enrichT0;
                }
                renderBubble({
                  head,
                  sentence: current.sentence,
                  result: res,
                  rect,
                  alreadySaved: findFound || !!(current && current.alreadySaved),
                  mode: mode || 'word',
                });
                // 本句义伏笔兑现：senses 到位后与 SW 完整路径同款触发（enableLLM 未开时内部直接短路）
                if ((mode || 'word') === 'word' && current && current.sentence && current.sentence !== head) {
                  fetchContextSense(seq, head, current.sentence);
                }
              })
              .catch(() => {});
          }, LOOKUP_ENRICH_DELAY_MS);
        } catch (_) {}
      }
      return;
    }

    // 词表没有：需要 SW/网络
    if (!ctxAlive()) {
      current = {
        head,
        sentence: sentence || '',
        title: meta.title,
        url: meta.url,
        mode: mode || 'word',
        fromCaption: fromCap,
        captionLine: capLine,
        result: { word: head, meaning: '' },
      };
      renderBubble({
        head,
        sentence: sentence || '',
        result: { word: head, meaning: '' },
        rect,
        alreadySaved: false,
        mode: mode || 'word',
      });
      setStatus('扩展已更新或已重载，请刷新本页后再试', true);
      return;
    }
    // 词表未命中：先查预取缓存
    const pkey = prefetchKey(head, current.sentence || '', mode);
    const cached = prefetchCache.get(pkey);
    if (cached && cached.result && cached.result.meaning) {
      prefetchCache.delete(pkey);
      if (seq !== lookupSeq) return;
      current.result = cached.result;
      renderBubble({
        head,
        sentence: current.sentence,
        result: current.result,
        rect,
        alreadySaved: !!cached.found,
        mode: mode || 'word',
      });
      return;
    }

    // ③ 显示「查询中」，并行 FIND_WORD ∥ LOOKUP
    const lookupT0 = Date.now(); // 1.7：耗时回显，让性能可感知
    renderBubble({
      head,
      sentence: current.sentence,
      result: { word: head, meaning: '查询中…' },
      rect,
      alreadySaved: false,
      mode: mode || 'word',
    });

    const pFind = Promise.race([
      chrome.runtime.sendMessage({ type: 'FIND_WORD', word: head }),
      new Promise((resolve) => setTimeout(() => resolve(null), 800)),
    ]).catch(() => null);

    const pLook = Promise.race([
      chrome.runtime.sendMessage({
        type: 'LOOKUP',
        word: head,
        sentence: current.sentence || '',
      }),
      new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
    ]).catch(() => null);

    const [findRes, lookRes] = await Promise.all([pFind, pLook]);
    if (seq !== lookupSeq) return;

    const alreadySaved = !!(findRes && findRes.found);
    let result = lookRes;
    if (!result || !result.meaning) {
      // SW/扩展失效时，页内直接请求翻译
      try {
        const zh = await webTranslate(head);
        result = { word: head, meaning: zh || '' };
      } catch (e2) {
        result = {
          word: head,
          meaning: isInvalidContext(e2) || isInvalidContext(lookRes)
            ? '扩展已更新，请刷新本页（Cmd+R）后再查词'
            : '查询失败，请检查网络后重试',
        };
      }
    }
    current.result = result;
    current.elapsedMs = Date.now() - lookupT0; // 1.7：来源行回显查询耗时
    current.alreadySaved = alreadySaved; // R10：AI 补查成功重渲染时保留已藏态
    renderBubble({
      head,
      sentence: current.sentence,
      result,
      rect,
      alreadySaved,
      mode: mode || 'word',
    });
    // 「本句义」：多义词 + 有句子上下文 + 已开 LLM 时异步触发（不阻塞首答，返回后插入高亮行）
    if ((mode || 'word') === 'word' && current.sentence && current.sentence !== head) {
      fetchContextSense(seq, head, current.sentence);
    }
  }

  // (moved up)
  function prefetchKey(head, sentence, mode) {
    return String(head) + '|' + (mode || '') + '|' + String(sentence || '').slice(0, 100);
  }
  function prefetchSet(key, val) {
    if (prefetchCache.size >= PREFETCH_MAX) {
      const k = prefetchCache.keys().next().value;
      prefetchCache.delete(k);
    }
    prefetchCache.set(key, val);
  }

  /** 划词过程中预取译文，mouseup 时直接用 */
  async function prefetchSelection(head, sentence, mode) {
    if (!head || !ctxAlive()) return;
    const key = prefetchKey(head, sentence, mode);
    if (prefetchCache.has(key)) return;
    try {
      const pFind = chrome.runtime.sendMessage({ type: 'FIND_WORD', word: head }).catch(() => null);
      const pLook = chrome.runtime
        .sendMessage({ type: 'LOOKUP', word: head, sentence: sentence || '' })
        .catch(() => null);
      const [found, result] = await Promise.all([pFind, pLook]);
      prefetchSet(key, {
        found: !!(found && found.found),
        result: result || null,
      });
    } catch (_) {}
  }

  /** 扩展被重载后 content script 会失效，给明确提示 */
  /** 扩展 SW 不可用时，content 直接调翻译接口兜底 */
  async function webTranslate(text) {
    const q = String(text || '').trim();
    if (!q) return '';
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&dt=bd&dj=1&q=' +
      encodeURIComponent(q.slice(0, 1800));
    // 1.10 审计：兜底直连此前没有超时——网络挂起会让气泡永远停在「查询中…」
    //（SW 链路已有 12s 竞速，这里对齐补一层）。AbortController 8s 强制中断走
    // 「查询失败」文案；环境不支持时退回原无超时行为。定时器在 finally 必清。
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, 8000) : null;
    try {
      const res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      return (data.sentences || []).map((s) => s.trans || '').join('');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function isInvalidContext(e) {
    const msg = String((e && e.message) || e || e || '');
    return /Extension context invalidated|message port closed|Extension is reloading|Receiving end does not exist|The extensions gallery cannot be scripted/i.test(msg);
  }

  function hintError(e) {
    if (isInvalidContext(e)) {
      return '扩展已更新，请刷新本页（Cmd+R）后再查词';
    }
    const msg = String((e && e.message) || e || '');
    return '查询失败：' + msg;
  }

  async function runSentenceTranslation(sentence) {
    const zh = shadow && shadow.getElementById('rv-sentence-zh');
    if (!zh) return;
    zh.classList.add('rv-loading');
    zh.textContent = '翻译中';
    try {
      const res = await chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: sentence });
      if (res && res.text) {
        zh.classList.remove('rv-loading');
        zh.textContent = res.text;
        if (current && current.rect) positionBubble(current.rect); // 句译填入后重定位（1.5.2）
        return;
      }
      throw new Error((res && res.error) || 'empty');
    } catch (e) {
      // 扩展上下文失效 / SW 挂了：页内直连翻译
      try {
        const text = await webTranslate(sentence);
        zh.classList.remove('rv-loading');
        zh.textContent = text || '（无译文）';
        if (current && current.rect) positionBubble(current.rect); // 句译填入后重定位（1.5.2）
      } catch (e2) {
        zh.classList.remove('rv-loading');
        if (isInvalidContext(e) || isInvalidContext(e2)) {
          zh.textContent = '扩展已更新，请刷新本页（Cmd+R）后再翻译';
        } else {
          zh.textContent = '翻译失败，请检查网络';
        }
      }
    }
  }

  async function saveCurrent(override, btn) {
    if (!current || saving) return;
    saving = true;
    const headText = String(current.head || '');
    const isLong = headText.split(/\s+/).length > 6 || headText.length > 60;
    // 长选区：生词取前 2 个实词，例句放选中原文
    const words = headText.match(/[A-Za-z][A-Za-z'-]*/g) || [];
    const savedWord = isLong ? words.slice(0, 2).join(' ') : headText;
    const payload = {
      word: savedWord,
      phonetic: (current.result && current.result.phonetic) || '',
      pos: (current.result && current.result.pos) || '',
      meaning: (override && override.meaning) || (current.result && current.result.meaning) || '',
      defEn: (current.result && current.result.defEn) || '',
      // 义项选择器挑中的释义必须无条件覆盖（1.5.3 修复：此前 forceMeaning 丢了，
      // 选中的短义项会被库里更长的旧释义压掉，表现为「选了义项但收藏的还是旧的」）
      forceMeaning: !!(override && override.forceMeaning),
      sentence: isLong ? headText.slice(0, 1000) : (current.sentence || ''),
      title: current.title || '',
      url: current.url || '',
    };
    try {
      const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: payload });
      if (res && res.ok && res.item === null) {
        // R246（R187 发现⑤候选池②落实）：R123 空词守卫命中——normalizeWord 判空零落库，
        // 回包 {created:false,item:null} 与真「已更新」（item 实体）严格可辨（真 SW SAVE_WORD
        // 回包恒带 item 键；===null 严格判据不误触省略 item 的宽松桩）。守卫命中=零写入：
        // 不置 alreadySaved（R50 F1 记账不虚标，换词回包重渲诚实回落「收藏」态）、不动 btn
        //（保持可重试原态）、todayCount/荧光补标本就以 created/item 形态天然跳过——
        // 回执诚实化（修前误导「★ 已更新/已更新该词条」），纯 content 侧零 SW 改动。
        setStatus('未收藏：该词不支持收录', true);
        return; // try 块内 return——finally 仍释放 saving（r61 A3 同族形态，零死锁面）
      }
      if (res && res.ok) {
        // R50 F1：收藏成功即记入 current——秒答补全（LOOKUP 回包 re-render）晚于收藏落地时，
        // alreadySaved 由这里保住，避免 ✓ 态被回包渲染缩水回「收藏」。identity 校验防串词
        //（等待回包期间用户已换词时不动新词的记账）
        if (current && current.head === headText) current.alreadySaved = true;
        if (res.created) {
          todayCount += 1;
          updateDock();
        }
        // 1.7 收藏成功且荧光开着：立即对刚收藏的词做单词补标（不等 storage.onChanged 的 2s 防抖），
        // 用户「收藏完低头看正文」马上能看到这个词被标出。只补纯单词（与生词本归一化口径
        // 一致）；长选区短语/句子卡不在此标，等 resync 按词表统一处理。随后把词写进
        // hlState.words 并重建合并正则——2s 后 onChanged 触发的 resync diff 会跳过它（不双标），
        // observer 的增量扫描也能立刻认识新词
        try {
          if (settings.pageHighlight && hlState.enabled && hlState.words) {
            const lw = String(savedWord || '').toLowerCase().trim();
            if (/^[a-z]{3,}$/.test(lw)) {
              hlMarkWordIn(document.body, savedWord);
              if (hlState.words.indexOf(lw) === -1) {
                hlState.words.push(lw);
                hlApplyWords(hlState.words);
              }
            }
          }
        } catch (_) {}
        if (btn) {
          btn.classList.add('rv-saved', 'rv-pop');
          btn.classList.remove('rv-primary');
          btn.textContent = res.created ? '★ 已藏' : '★ 已更新';
          setTimeout(() => btn.classList.remove('rv-pop'), 300);
        }
        setStatus(res.created ? '已加入生词本' : '已更新该词条');
      } else {
        setStatus((res && res.error) || '收藏失败', true);
      }
    } catch (e) {
      setStatus(hintError(e).replace('查询失败', '收藏失败'), true);
    } finally {
      saving = false;
    }
  }

  /** 页内词表：命中直接用，不发消息 */
  function getLocalDict() {
    try {
      return (
        (typeof self !== 'undefined' && self.RV_LOCAL_DICT) ||
        (typeof window !== 'undefined' && window.RV_LOCAL_DICT) ||
        {}
      );
    } catch (_) {
      return {};
    }
  }

  /**
   * 词形还原候选：新闻里点到的多是变形词（says/warned/planning/officials），
   * 去词缀后重查原形。只处理规则屈折，不做语义猜测。
   */
  function lemmaCandidates(w) {
    const out = [];
    const push = (x) => {
      if (x && x.length > 2 && out.indexOf(x) === -1) out.push(x);
    };
    const deDouble = (x) =>
      x.length > 3 && x.charAt(x.length - 1) === x.charAt(x.length - 2)
        ? x.slice(0, -1)
        : '';
    const lower = w.toLowerCase();
    push(lower);
    if (lower.endsWith('ies') && lower.length > 4) push(lower.slice(0, -3) + 'y'); // studies→study
    if (lower.endsWith('ves') && lower.length > 4) {
      push(lower.slice(0, -3) + 'f'); // knives→knif → knife 走 fe 分支
      push(lower.slice(0, -3) + 'fe'); // knives→knife
    }
    if (lower.endsWith('es') && lower.length > 3) push(lower.slice(0, -2)); // watches→watch
    if (lower.endsWith('s') && lower.length > 3) push(lower.slice(0, -1)); // says→say, officials→official
    if (lower.endsWith('ied') && lower.length > 4) push(lower.slice(0, -3) + 'y'); // satisfied→satisfy
    if (lower.endsWith('ed')) {
      push(lower.slice(0, -2)); // warned→warn
      push(deDouble(lower.slice(0, -2))); // stopped→stopp→stop
    }
    if (lower.endsWith('ing')) {
      const stem = lower.slice(0, -3);
      push(stem); // speaking→speak, working→work
      push(stem + 'e'); // making→make
      push(deDouble(stem)); // planning→plann→plan
    }
    if (lower.endsWith('iest') && lower.length > 4) push(lower.slice(0, -4) + 'y'); // easiest→easy
    if (lower.endsWith('ier') && lower.length > 4) push(lower.slice(0, -3) + 'y'); // easier→easy, happier→happy
    if (lower.endsWith('est')) {
      push(lower.slice(0, -3)); // warmest→warm
      push(deDouble(lower.slice(0, -3))); // biggest→bigg→big
      push(lower.slice(0, -3) + 'e'); // largest→larg→large
    }
    if (lower.endsWith('er')) {
      push(lower.slice(0, -2)); // warmer→warm
      push(deDouble(lower.slice(0, -2))); // bigger→bigg→big
      push(lower.slice(0, -2) + 'e'); // nicer→nic→nice
    }
    return out;
  }

  function localDictHit(word) {
    const dict = getLocalDict();
    const w = String(word || '').trim();
    if (!w || /\s/.test(w)) return null;
    const cands = lemmaCandidates(w);
    for (let i = 0; i < cands.length; i++) {
      const hit = dict[cands[i]];
      if (hit) {
        // 命中的是原形时提示一下，避免用户疑惑词义对不上
        const lemma = cands[i] !== w.toLowerCase() ? cands[i] : '';
        const phonetic = [hit.phonetic || '', lemma ? '原形 ' + lemma : '']
          .filter(Boolean)
          .join(' · ');
        return Object.assign({}, hit, { phonetic });
      }
    }
    return null;
  }

  function ctxAlive() {
    try {
      return !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function fromUi(target) {
    // 闭式 shadow root 下，文档层监听器拿到的事件 target 就是 host，
    // 但 composedPath() 会返回空数组（shadow 内部路径对外不可见），
    // 所以这里必须直接比较 target === host，不能用 path.indexOf(host)。
    return !!host && target === host;
  }

  // 1.7 手势防误触：取词手势（dblclick/click/mouseup/selectionchange/copy）的事件源
  // 落在输入类控件（INPUT/TEXTAREA/SELECT）或可编辑区（contenteditable）时一律放行——
  // 在输入框里双击/划选是编辑操作，不该弹取词气泡。YouTube 字幕区不是可编辑元素，不受影响。
  function gestureInEditableTarget(e) {
    try {
      const shActive = shadow && shadow.activeElement;
      if (shActive && shActive.tagName) {
        const sTag = shActive.tagName.toUpperCase();
        if (sTag === 'INPUT' || sTag === 'TEXTAREA' || sTag === 'SELECT' || shActive.isContentEditable) return true;
      }
      const t = e && e.target;
      if (!t || !t.closest) return false;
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
      const sel = window.getSelection();
      if (!sel) return false;
      let node = sel.anchorNode;
      if ((!node || node.nodeType !== Node.TEXT_NODE) && sel.rangeCount) {
        node = sel.getRangeAt(0).startContainer;
      }
      const el = node ? (node.nodeType === Node.TEXT_NODE ? node.parentElement : node) : null;
      if (!el || !el.closest) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.isContentEditable) return true;
      return !!el.closest('[contenteditable]');
    } catch (_) {
      return false;
    }
  }

  // —— 双击：坐标取词 + 精确 head ——
  document.addEventListener(
    'dblclick',
    safeHandler((e) => { // 1.10 审计：入口抛错不冒泡到全局
      if (siteBlocked()) return;
      if (fromUi(e.target)) return;
      // 1.7 手势防误触：输入框/可编辑区内的双击不取词（双击在输入框里是选词编辑操作）
      if (gestureInEditableTarget(e)) return;
      if (settings.lookupTrigger === 'alt-click' && !e.altKey && !ytCaptionPress) return;
      // YouTube 字幕：双击取词时拦下播放器的全屏切换
      if (ytCaptionPress) {
        e.preventDefault();
        e.stopPropagation();
      }
      // 带链接的生词（如下划线的 propane）双击不要跳走
      if (e.target && e.target.closest && e.target.closest('a')) {
        e.preventDefault();
        e.stopPropagation();
      }
      ignoreSelectUntil = Date.now() + 280;
      if (selectTimer) {
        clearTimeout(selectTimer);
        selectTimer = null;
      }

      const head = headFromEvent(e);
      if (!head) return;
      // 与刚弹出的内容相同则不重复查询（字幕双击会先触发两次 click 再到 dblclick）
      if (current && current.head === head && Date.now() - justShownAt < 800) return;

      const rect = rectForDblclick(e.clientX, e.clientY);
      // 双击默认只查这个词；附带上下文句便于理解，但不改变 head
      const sentence = sentenceAroundPoint(e.clientX, e.clientY);
      if (ytCaptionPress) {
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
      if (ytCaptionPress && maxDrag < 3) {
        const word = headFromDblclick(e.clientX, e.clientY);
        if (word && /^[A-Za-z]/.test(word)) {
          e.preventDefault();
          e.stopPropagation();
          ignoreSelectUntil = Date.now() + 300;
          if (selectTimer) {
            clearTimeout(selectTimer);
            selectTimer = null;
          }
          const same = current && current.head === word && Date.now() - justShownAt < 800;
          if (!same) {
            const sentence = sentenceAroundPoint(e.clientX, e.clientY);
            // 字幕区单击取词（1.6 R3）：带 fromCaption 标记，气泡弹出后按设置自动暂停
            ytCaptionLookup(word, sentence && sentence !== word ? sentence : '', rectForDblclick(e.clientX, e.clientY));
          }
          return;
        }
        ytCaptionPress = null;
      }
      if (e.detail === 2) {
        if (settings.lookupTrigger === 'alt-click' && !e.altKey && !ytCaptionPress) return;
        // 双击兜底
        ignoreSelectUntil = Date.now() + 280;
        if (selectTimer) {
          clearTimeout(selectTimer);
          selectTimer = null;
        }
        const head = headFromEvent(e);
        if (!head) return;
        if (current && current.head === head && Date.now() - justShownAt < 800) return;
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
      if (selectTimer) clearTimeout(selectTimer);
      // 1.10 审计：防抖定时器回调是异步抛错口，单独兜一层
      selectTimer = setTimeout(safeHandler(() => {
        // 双击手势会让路
        if (Date.now() < ignoreSelectUntil) return;

        const dist = Math.max(maxDrag, Math.hypot(x - downX, y - downY));
        const selText = exactSelection();

        let head = '';
        let rect = null;
        let mode = 'word';

        // 单击：永远取点击处单词（不要用残留选区）
        // 划词：由 selectionchange 主通道负责；这里仅在拖拽>2px 时兜底
        const dragged = downAt > 0 && dist > 2;
        if (dragged && selText && selText.length >= 2) {
          head = selText;
          rect = rectFromSelection();
          const words = head.split(/\s+/).filter(Boolean).length;
          if (words > 6 || head.length > 60) mode = 'selection';
        } else {
          const trig = settings.lookupTrigger || 'click';
          if (trig === 'dblclick') return;
          if (trig === 'alt-click' && !altAtClick) return;
          head = headFromEvent({ target: evtTarget, clientX: x, clientY: y }) || headFromDblclick(x, y);
          const headWords = head ? head.split(/\s+/).filter(Boolean).length : 0;
          if (head && headWords <= 3 && /[A-Za-z]/.test(head)) {
            rect = rectForDblclick(x, y);
          } else {
            const m2 = String(head || '').match(/[A-Za-z][A-Za-z'-]*/g);
            if (m2 && m2.length) {
              head = m2[0];
              rect = rectForDblclick(x, y);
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
          const around = sentenceAroundSelection() || sentenceAroundPoint(x, y);
          if (around && around !== head && looksLikeSentence(around)) sentence = around;
        }

        // R96 content② 裁决（修）：拖选分支补 same-head 守卫，与 selectionchange 主通道
        // 「与刚弹出的内容相同则跳过」（同 head+justShownAt 800ms 窗）逐字对称——
        // 「拖完停顿 ≥40ms 再松开」时主通道 debounce（末次 selectionchange+140ms）先于
        // 本兜底（mouseup+100ms）完成并已对同一选区发出 LOOKUP；本兜底此前无守卫会对
        // 同一选区再发一次，第二次 ++lookupSeq 使首次回包作废：结果一致，多一套
        // FIND_WORD+LOOKUP SW 往返+一次「查询中」重渲。仅挡「同 head 且气泡刚弹出
        // <800ms」的兜底重复；mousedown→hideBubble 已置 current=null，重选同一词重查
        // 必过守卫；单击取词分支不带 dragged，行为零变化。
        if (dragged && current && current.head === head && Date.now() - justShownAt < 800) return;
        lookupAndShow(head, sentence, rect, mode).catch(function(){});
      }), 100);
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
      ytCaptionPress = capHit;
      if (capHit) ytCaptionCtxEl = capHit;
      downX = e.clientX;
      downY = e.clientY;
      downAt = Date.now();
      maxDrag = 0;
      if (e.detail >= 2) return;
      // 记录是否真的在拖选
      const onMove = (ev) => {
        const d = Math.hypot(ev.clientX - downX, ev.clientY - downY);
        if (d > maxDrag) maxDrag = d;
        // 拖选中预取：与用户选完重叠网络时间
        // 仅拖选且选区偏长才预取，避免刷请求拖慢单击
        if (d > 8) {
          clearTimeout(prefetchTimer);
          prefetchTimer = setTimeout(() => {
            const phrase = exactSelection();
            if (phrase && phrase.length >= 24 && phrase.length <= 800) {
              const words = phrase.split(/\s+/).filter(Boolean).length;
              const mode = words > 6 || phrase.length > 60 ? 'selection' : 'word';
              if (mode === 'selection') {
                prefetchSelection(phrase, phrase, mode);
              }
            }
          }, 180);
        }
      };
      document.addEventListener('mousemove', onMove, { capture: true, passive: true });
      const stopMove = function () {
        document.removeEventListener('mousemove', onMove, true);
      };
      document.addEventListener('mouseup', stopMove, { capture: true, once: true });
      setTimeout(stopMove, 4000);
      if (Date.now() - justShownAt < 300) return;
      hideBubble(); // 点页面其他位置：立即关闭气泡（hideBubble 会同步终止朗读）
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
          if (Date.now() < ignoreSelectUntil) return;
          // 1.7 手势防误触：选区落在输入框/可编辑区内不弹气泡（输入框里划选是编辑操作）
          if (selectionInEditable()) return;
          const text = exactSelection();
          if (!text || text.length < 2 || text.length > 2000) return;
          // 单击造成的空/极短选区不处理
          const words = text.split(/\s+/).filter(Boolean).length;
          if (words < 2 && text.length < 12) return;
          // 与刚弹出的内容相同则跳过
          if (current && current.head === text && Date.now() - justShownAt < 800) return;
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
    if (e.key === 'Escape') {
      const hadBubble = !!(bubble && bubble.classList.contains('rv-show'));
      const hadSub = !!rvSub.open;
      if (rvSub.open) rvSubClosePanel(); // R39：Esc 同时关闭字幕逐句列表浮层
      hideBubble();
      if (rvReader.open && !hadBubble && !hadSub) rvReaderClose();
    }
    if (e.altKey && (e.key === 's' || e.key === 'S')) {
      const btn = shadow && shadow.getElementById('rv-save');
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    }
    if (e.altKey && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      try {
        // R135（v1.135.0）：Alt+V 同 :708 收编——同步 try 外补 promise 网（扩展重载窗 unhandled 根治）
        chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
      } catch (_) {}
    }
    if (ytSub.site && !e.ctrlKey && !e.metaKey && !e.altKey && !gestureInEditableTarget(e)) {
      if (e.key === '[') {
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
      try { if (e && e.target === host) return; } catch (_) {}
      // 刚弹出时的微小滚动/scrollIntoView 不要立刻关掉
      if (Date.now() - justShownAt < 350) return;
      if (scrollHideTimer) clearTimeout(scrollHideTimer);
      scrollHideTimer = setTimeout(() => {
        // 滚动后 120ms 内用户又点了词（气泡刚弹出），别用滚动前遗留的定时器把它关掉
        if (Date.now() - justShownAt < 350) return;
        if (ttsActive()) return; // 朗读中滚动不藏气泡（气泡 fixed 原地不动，Esc 可关+停）
        hideBubble();
      }, 120);
    }),
    { passive: true }
  );

  // —— YouTube/通用 HTML5 视频站 双语字幕（1.5.0，R14 通用化）——
  // 播放器右下角「译」开关：开启后监测字幕变化，把当前字幕整行送 SW 翻译
  // （走 Google ∥ clients5 竞速链路），中译文显示在原字幕下方的独立浮层。
  // 浮层 pointer-events:none，不挡原字幕的单击取词；译文按行缓存防重复请求。
  // R14：YouTube 专属 DOM（.html5-video-player/.ytp-* 选择器）抽到 ytSub.site/ytSub.row
  // 可配置钩子——YouTube 走原路径一字不破，bilibili/TED/vimeo 等 host 表命中站同款体验。
  const YT_SUB_KEY = 'ytSubOn';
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
  };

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
    return findVideoNear(ytCaptionCtxEl || null);
  }

  function ytIsWatch() {
    return /(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname) &&
      /^\/(watch|shorts\/|live\/|embed\/)/i.test(location.pathname || '');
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
    if (!shadow || ytSub.toggleEl) return;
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
    shadow.appendChild(b);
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
        ytSub.mo.observe(document.body, { childList: true, subtree: true, characterData: true });
      }
      ytPlaceToggle();
      ytSchedule();
    } catch (_) {}
  }

  function ytStop() {
    if (ytSub.mo) { try { ytSub.mo.disconnect(); } catch (_) {} ytSub.mo = null; }
    if (ytSub.timer) { clearTimeout(ytSub.timer); ytSub.timer = null; }
    ytSubHintClear(); // R50 F4：关「译」→ 无字幕提示定时器一并清，不提示
    ytShowZh('');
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
    if (ytSub.timer) clearTimeout(ytSub.timer);
    ytSub.timer = setTimeout(function () {
      ytSub.timer = null;
      if (!ytSub.on) return;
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
        const res = await chrome.runtime.sendMessage({ type: 'TRANSLATE_SENTENCE', text: text }).catch(function () { return null; });
        zh = (res && res.text) || '';
        if (zh) {
          if (ytSub.cache.size >= 300) ytSub.cache.delete(ytSub.cache.keys().next().value);
          ytSub.cache.set(text, zh);
          rvSubRenderSoon(); // R56-2a：译文落缓存即排队重渲，列表开着则未就绪的「—」行自愈
        }
        // R97 content③：live 请求空回包（SW 失败/译文空）=失败——记 lastFail 供 ytSchedule
        // 过窗放行重查；成功即清（成功行回到既有永久短路，零重试零 churn）
        ytSub.lastFail = zh ? null : { text: text, at: Date.now() };
      }
      // 等待翻译期间字幕已翻页：丢弃旧译文，防止串句
      // R154（丙 R117 候选池 C1 1 词修法落实）：回包门禁加 ytSub.on——live 请求在途（SW 冷启动/
      // 网络延时）期间用户关「译」，ytStop 已隐藏浮层+断 mo，回包落地不得复活浮层（旧码无条件
      // ytShowZh → off 态残留到重开或换页）。缓存命中路径同步（ytSchedule 仅 on 时触发）不受影响；
      // :2996 pending 链已有 ytSub.on 同款先例。r82 对称重渲面（ytStop :2861/rvSubRenderSoon）零触碰。
      if (ytSub.on && ytCaptionText() === text) ytShowZh(zh);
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
      const line = (current && current.captionLine) || '';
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
      if (v && !v.paused && typeof v.pause === 'function') v.pause();
    } catch (_) {}
  }

  // 字幕区取词统一入口（1.6 R3）：带 fromCaption/该行文本查词，
  // 等气泡真正弹出（lookupAndShow 成功返回且 rv-show）才暂停播放
  function ytCaptionLookup(head, sentence, rect) {
    lookupAndShow(head, sentence, rect, 'word', { fromCaption: true, captionLine: ytCaptionText() })
      .then(function () {
        if (bubble && bubble.classList.contains('rv-show')) ytPauseForLookup();
      })
      .catch(function () {});
  }

  // ② 本句重播：跳回该行起始时刻；找不到记录（双语字幕没开过/刚翻页）就回退 6 秒
  function ytReplayCurrent() {
    try {
      const v = findPlayableVideo();
      if (!v) { setStatus('未找到视频播放器', true); return; }
      const line = (current && current.captionLine) || '';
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
  function ytUrlWithTimestamp() {
    try {
      const u = new URL(String(location.href || ''));
      if (!u.searchParams.has('t')) {
        const v = findPlayableVideo();
        const sec = Math.max(0, Math.floor((v && v.currentTime) || 0));
        u.searchParams.set('t', sec + 's');
      }
      return u.toString();
    } catch (_) {
      return String(location.href || '');
    }
  }

  // ③ 收句：英文字幕整行 + 中文译文（双语字幕行缓存）→ SAVE_WORD 句子卡
  let ytSentSaving = false;
  async function ytSaveSentence(btn) {
    if (!current || !current.fromCaption || ytSentSaving) return;
    const en = String(current.captionLine || current.head || '').replace(/\s+/g, ' ').trim();
    if (!en) { setStatus('没有可收录的字幕行', true); return; }
    const zh = (ytSub.on && ytSub.cache.get(en)) || '';
    ytSentSaving = true;
    const entry = {
      word: en.slice(0, 80), // 词位放整行（>80 截断可接受）
      meaning: zh,
      sentence: en.slice(0, 1000),
      title: String(document.title || '').slice(0, 300),
      url: ytUrlWithTimestamp(), // SW 落库前会自行清洗；1.7 起无 t 参数时自动带 &t=<秒>s
      pos: '句',
    };
    try {
      const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: entry });
      if (res && res.ok) {
        if (res.created) {
          todayCount += 1;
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
    shadowPause: false,   // 逐句停顿跟读
    shadowLastPaused: -1, // 已停顿过的句下标（防恢复播放瞬间再次暂停）
    speedIdx: 1,          // [0.75, 1, 1.25, 1.5]
    html5Overlay: null,   // 通用 <video><track> 字幕层
    collected: new Set(), // 会话内已收句（行文本为键）→ ★ 实心
    saving: false,
    lastSync: 0,          // timeupdate 高亮节流（500ms）
    video: null,          // 当前绑定 timeupdate 的 video
    onTU: null,
    seenVideo: null,      // R40：累计行缓存归属的 video（换 video 清缓存、关开列表保留）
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
      const bShadow = rvSub.panel.querySelector('#rv-sublist-shadow');
      const bFollow = rvSub.panel.querySelector('#rv-sublist-follow');
      const bSpeed = rvSub.panel.querySelector('#rv-sublist-speed');
      if (bLoop) bLoop.classList.toggle('rv-on', !!rvSub.loopCue);
      if (bShadow) bShadow.classList.toggle('rv-on', !!rvSub.shadowPause);
      if (bFollow) bFollow.classList.toggle('rv-on', !!rvSub.followPlay);
      if (bSpeed) bSpeed.textContent = RV_SUB_SPEEDS[rvSub.speedIdx] + 'x';
    } catch (_) {}
  }

  function rvSubBuild() {
    if (!shadow || rvSub.panel) return;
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
        '<button type="button" class="rv-sublist-pill" id="rv-sublist-loop" title="循环播放当前句（A-B 单句循环）">单句循环</button>' +
        '<button type="button" class="rv-sublist-pill" id="rv-sublist-shadow" title="每句结束自动暂停跟读">逐句停顿</button>' +
        '<button type="button" class="rv-sublist-pill" id="rv-sublist-speed" title="切换播放倍速">1x</button>' +
        '<button type="button" class="rv-sublist-pill rv-on" id="rv-sublist-follow" title="当前句自动滚动跟随">跟随</button>' +
        '<button type="button" class="rv-sublist-pill" id="rv-sublist-export-srt" title="导出 SRT 字幕">导出SRT</button>' +
        '<button type="button" class="rv-sublist-pill" id="rv-sublist-export-md" title="导出双语对照 Markdown">双语</button>' +
      '</div>' +
      '<div class="rv-sublist-tools">' +
        '<input type="search" class="rv-sublist-search" id="rv-sublist-search" placeholder="搜索字幕内容…" aria-label="搜索字幕" />' +
      '</div>' +
      '<div class="rv-sublist-body" id="rv-sublist-body"></div>';
    shadow.appendChild(p);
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
        if (rvSub.loopCue) rvSub.shadowPause = false;
        rvSubSyncControlBtns();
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
              lookupAndShow(word, row.text, rect, 'word', { fromCaption: true, captionLine: row.text })
                .then(function () {
                  if (bubble && bubble.classList.contains('rv-show')) ytPauseForLookup();
                })
                .catch(function () {});
              return;
            }
          }
          if (rowEl2) {
            e.preventDefault();
            const i2 = Number(rowEl2.getAttribute('data-i'));
            if (!isNaN(i2)) rvSubSeekRow(i2);
          }
        } catch (_) {}
      });
    }
    rvSubSyncControlBtns();
    p.classList.toggle('rv-dark', systemPrefersDark());
  }

  // R56-2a（旅程摩擦侦察复跑产出）：译文落缓存 → 列表开着则延时重渲一次。行渲染读缓存快照，
  // 此前重渲时机仅「打开列表」与「新行入库」两处（3313/3429）——翻译落地不触发 → 瞬窗（行入库早于
  // 译文回包）与暂停态的「—」永不自愈，此刻点 ★ 收句会落出空译文句子卡。节流防连发（连续行翻译
  // 各自落缓存只排一次重渲）；只重读缓存，不改任何行集/计数语义；未开「译」时本函数不会被调用
  // （ytSchedule 门禁），r39 ②e 未开译态「—」口径零影响。
  let rvSubRenderQueued = false;
  function rvSubRenderSoon() {
    if (rvSubRenderQueued) return;
    rvSubRenderQueued = true;
    setTimeout(function () {
      rvSubRenderQueued = false;
      if (rvSub.open && rvSub.body) rvSubRender();
    }, 400);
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
    if (!domRows.length || !v) {
      rvSub.rows = [];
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
      html +=
        '<div class="rv-sublist-row" data-i="' + i + '">' +
          '<span class="rv-sublist-time' + (row.start != null ? '' : ' rv-sublist-no-t') + '">' + escapeHtml(timeText) + '</span>' +
          '<div class="rv-sublist-main">' +
            '<p class="rv-sublist-en">' + escapeHtml(row.text) + '</p>' +
            (zh
              ? '<p class="rv-sublist-zh">' + escapeHtml(zh) + '</p>'
              : '<p class="rv-sublist-zh rv-sublist-zh-empty">—</p>') +
          '</div>' +
          '<button class="rv-sublist-star' + (collected ? ' rv-sublist-star-on' : '') + '" aria-label="' + (collected ? '已收句' : '收句') + '" title="收进生词本（句子卡，起点 ' + escapeAttr(timeText) + '）">' + (collected ? '★' : '☆') + '</button>' + // R182：aria 随 collected 三元化（R164 转交物修法①——AT 可辨已收态，纯属性零行为）
        '</div>';
    }
    if (!shown && q) {
      rvSub.body.innerHTML = '<p class="rv-sublist-empty">未找到匹配「' + escapeHtml(q) + '」的字幕</p>';
    } else {
      rvSub.body.innerHTML = html;
    }
    if (countEl) countEl.textContent = q ? (shown + '/' + rvSub.rows.length + ' 句') : (rvSub.rows.length + ' 句');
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
    rvSubUnbindVideo();
    rvSubBtnState();
  }

  function rvSubToggle() {
    if (rvSub.open) rvSubClosePanel(); else rvSubOpenPanel();
  }

  // dock「列」按钮开关描边（updateDock 重建 innerHTML 后也调，恢复 open 态）
  function rvSubBtnState() {
    try {
      if (!shadow) return;
      const b = shadow.getElementById('rv-sub-list');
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
      v.addEventListener('timeupdate', rvSub.onTU);
    } catch (_) {}
  }

  function rvSubUnbindVideo() {
    try {
      if (rvSub.video && rvSub.onTU) rvSub.video.removeEventListener('timeupdate', rvSub.onTU);
    } catch (_) {}
    rvSub.video = null;
    rvSub.onTU = null;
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
    let best = -1;
    let bestStart = -1;
    for (let i = 0; i < cues.length; i++) {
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
    if (!rvSub.loopCue && !rvSub.shadowPause) return;
    const cues = rvSubActiveCues();
    if (!cues.length) return;
    const tMs = (Number(v.currentTime) || 0) * 1000;
    const idx = rvSubFindCueIndexAt(cues, tMs);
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
      return true;
    } catch (_) {
      return false;
    }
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
      const title = paraExportSafeName(document.title || 'subtitles') || 'subtitles';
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
      const filename = title + '_字幕_' + paraExportStamp() + '.' + ext;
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
      const t = Number(rvSub.video.currentTime) || 0;
      let bestIdx = -1;
      let bestStart = -1;
      for (let i = 0; i < rvSub.rows.length; i++) {
        const s = rvSub.rows[i].start;
        if (s == null || isNaN(s)) continue; // 无时间戳数据：不参与高亮
        if (s <= t && s > bestStart) { bestStart = s; bestIdx = i; }
      }
      const rowEls = rvSub.body.querySelectorAll('.rv-sublist-row');
      let curEl = null;
      for (let j = 0; j < rowEls.length; j++) {
        const el = rowEls[j];
        const i = Number(el.getAttribute('data-i'));
        const isCur = i === bestIdx;
        el.classList.toggle('rv-sublist-cur', isCur);
        if (isCur) curEl = el;
      }
      if (curEl && rvSub.followPlay) {
        try { curEl.scrollIntoView({ block: 'nearest' }); } catch (_) {}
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
    try {
      const u = new URL(String(location.href || ''));
      if (!u.searchParams.has('t')) {
        let sec;
        if (startSec != null && !isNaN(Number(startSec))) {
          sec = Math.max(0, Math.floor(Number(startSec)));
        } else {
          const v = findPlayableVideo();
          sec = Math.max(0, Math.floor((v && v.currentTime) || 0));
        }
        u.searchParams.set('t', sec + 's');
      }
      return u.toString();
    } catch (_) {
      return ytUrlWithTimestamp();
    }
  }

  // 行内 ★ 收句：与气泡「收句」（ytSaveSentence）同一消息形状 SAVE_WORD
  async function rvSubSaveRow(i, btn) {
    try {
      const row = rvSub.rows[i];
      if (!row || rvSub.saving) return;
      const en = String(row.text || '').replace(/\s+/g, ' ').trim();
      if (!en) return;
      rvSub.saving = true;
      const zh = (ytSub.on && ytSub.cache.get(en)) || '';
      const entry = {
        word: en.slice(0, 80), // 与 ytSaveSentence 同口径：词位放整行（>80 截断可接受）
        meaning: zh,
        sentence: en.slice(0, 1000),
        title: String(document.title || '').slice(0, 300),
        url: rvSubRowUrl(rvSubRowStartAt(row)), // R40：累计行走采集 start（url 带 &t=start）
        pos: '句',
      };
      const res = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', entry: entry });
      if (res && res.ok) {
        if (res.created) {
          todayCount += 1;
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
    if (rvSub.open) rvSubRender();
  }

  function rvEnsureHtml5Overlay(v) {
    try {
      if (!v) return null;
      if (rvSub.html5Overlay && rvSub.html5Overlay.isConnected) return rvSub.html5Overlay;
      if (!document.getElementById('rv-html5-cap-style')) {
        const st = document.createElement('style');
        st.id = 'rv-html5-cap-style';
        st.textContent =
          '.rv-html5-caption{position:absolute;left:50%;transform:translateX(-50%);bottom:18%;max-width:82%;z-index:2999;' +
          'background:rgba(8,8,8,0.72);color:#fff;padding:5px 12px;border-radius:6px;font-size:18px;line-height:1.45;' +
          'text-align:center;cursor:pointer;user-select:text;}';
        (document.head || document.documentElement).appendChild(st);
      }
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
        for (let i = 0; i < rvSub.extractedCues.length; i++) {
          const c = rvSub.extractedCues[i];
          if (tMs >= c.startMs && tMs <= c.endMs) { text = c.text; break; }
        }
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
      return /^en/i.test(t.languageCode || '') && t.kind !== 'asr';
    });
    if (enManual) return enManual;
    const enAny = tracks.find(function (t) { return /^en/i.test(t.languageCode || ''); });
    return enAny || tracks[0];
  }

  async function ytExtractTracks() {
    try {
      let tracks = null;
      try {
        if (window.ytInitialPlayerResponse &&
            window.ytInitialPlayerResponse.captions &&
            window.ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer) {
          tracks = window.ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;
        }
      } catch (_) {}
      if (!tracks) {
        const scripts = document.querySelectorAll('script');
        for (let i = 0; i < scripts.length; i++) {
          const txt = scripts[i].textContent || '';
          if (txt.indexOf('"captionTracks":') !== -1) {
            tracks = rvParseYtTracksFromText(txt);
            if (tracks) break;
          }
        }
      }
      const best = rvPickBestTrack(tracks);
      if (!best || !best.baseUrl) return;
      const u = String(best.baseUrl) + (String(best.baseUrl).indexOf('?') === -1 ? '?' : '&') + 'fmt=json3';
      const res = await fetch(u).catch(function () { return null; });
      if (!res || !res.ok) return;
      const data = await res.json().catch(function () { return null; });
      if (!data || !Array.isArray(data.events)) return;
      const cues = [];
      for (let i = 0; i < data.events.length; i++) {
        const ev = data.events[i];
        if (!ev || ev.tStartMs == null || !Array.isArray(ev.segs)) continue;
        const text = ev.segs.map(function (s) { return (s && s.utf8) || ''; }).join('').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const startMs = Number(ev.tStartMs);
        const endMs = startMs + Math.max(400, Number(ev.dDurationMs) || 2500);
        cues.push({ startMs: startMs, endMs: endMs, text: text });
      }
      rvApplyExtractedCues(cues, location.href);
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
    if (v && ((v.textTracks && v.textTracks.length) || (v.querySelector && v.querySelector('track')))) {
      html5ExtractTracks(v);
    }
  }

  async function ytInit() {
    let site = ytSiteRow(); // R14：YouTube watch 或 host 表命中的通用视频站
    if (!site) {
      // host 正则命中但 <video> 尚未挂载（SPA 晚渲染/播放器迟建）：R153（乙 R133 定性落地）
      // 有界重探测（复用 R57/R108 轮询先例形态：≤30s 窗、逐 2s、命中即止、超时末次判定即放弃）——
      // 原一次性 4s 探测下慢水合页（>4s 迟建）永久无「译」开关。探测=querySelector('video') 纯读，
      // 无观察者无监听，「避免普通页面多留监听」纪律维持（仅 hostHit 页轮询；host 未命中照旧立即返回）。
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
    try {
      const d = await chrome.storage.local.get(YT_SUB_KEY);
      ytSub.on = !!d[YT_SUB_KEY];
    } catch (_) { ytSub.on = false; }
    ytBuildToggle();
    rvExtractSubtitles();
    if (ytSub.site === 'youtube') {
      try {
        window.addEventListener('yt-navigate-finish', function () {
          rvSub.extractedCues = [];
          rvSubSeenRows.clear();
          ytExtractTracks();
        });
      } catch (_) {}
    }
    if (ytSub.on) ytStart();
  }

  // —— 页内生词荧光标记（1.6 R2 pageHighlight）——
  // 打开文章时把生词本里已有的词在正文中低调标出（阅读时「原来这词我查过」的回顾感）。
  // 全链路静默降级：GET_VOCAB 失败/空列表 → 不标；超大页面 → 整页跳过；绝不影响正文渲染。
  // R66：增 .textLayer——PDF 阅读器正文容器（PDF.js 文本层全 span、无 p/li），不加的话
  // 收藏的生词在 PDF 正文里永不打荧光（ePub 正文是真实 p/li 不受影响）
  const HL_ROOT_SEL = 'p,li,h1,h2,h3,h4,blockquote,figcaption,td,th,.textLayer'; // 只在这些容器子树里找正文
  // R9：.rv-para-zh（段译译文块）也在跳过名单——译文块里会带原英文（【句译】+原文），
  // 不排除的话补标/重扫可能给译文里的生词再打一层荧光
  const HL_SKIP_SEL = 'script,style,noscript,textarea,code,pre,mark[data-rv-hl],[data-rv],.rv-para-zh';
  const HL_MAX_WORDS = 2000;        // 生词表上限
  const HL_MAX_NODES = 3000;        // 单次扫描处理节点上限
  const HL_MAX_PAGE_CHARS = 300000; // 整页总文本超限则整页跳过（防卡顿）
  const hlState = {
    enabled: false,
    rx: null,                 // 生词合并正则（\b 词边界、忽略大小写、词按长度降序）
    words: [],                // 1.7 当前生词表（小写归一化，storage.onChanged 重同步 diff 用）
    baseWords: [],            // 生词本原词表（未展开屈折）
    meanings: new Map(),      // 1.8 word→释义映射（荧光词 hover 原生 title 用，释义截 40 字符）
    wordMeta: new Map(),      // baseWord -> { word, phonetic, meaning }
    baseOf: new Map(),        // surfaceForm -> baseWord
    processed: new WeakSet(), // 已处理文本节点（含 mark 内文本），防重扫重复标记
    mo: null,
    timer: null,
    hoverWired: false,
  };

  function hlEscapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function hlBuildRegexFromWords(words) {
    if (!words.length) { hlState.rx = null; return; }
    const uniq = Array.from(new Set(words));
    uniq.sort(function (a, b) { return b.length - a.length; }); // 长词优先，避免短词吃掉长词前缀
    hlState.words = uniq;
    hlState.rx = new RegExp('\\b(' + uniq.map(hlEscapeRe).join('|') + ')\\b', 'gi');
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
  function hlMarkNode(node, rx) {
    const re = rx || hlState.rx;
    try {
      if (!re) return false;
      const text = node.nodeValue || '';
      const parent = node.parentNode;
      if (!parent) { hlState.processed.add(node); return false; }
      if (text.length > 20000) { hlState.processed.add(node); return false; } // 超长节点防御性跳过
      re.lastIndex = 0;
      if (!re.test(text)) { hlState.processed.add(node); return false; }
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = re.exec(text))) {
        if (!m[0]) { re.lastIndex++; continue; } // 零长匹配保险，防死循环
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement('mark');
        mark.className = 'rv-hl';
        mark.setAttribute('data-rv-hl', '1'); // 防重标记
        mark.textContent = m[0];
        // 1.8 hover 迷你释义：命中键在释义映射里时写原生 title（浏览器 tooltip，
        // 零依赖零自绘 UI）。正则只由生词本词表构成，m[0] 转小写即映射键——
        // 正文命中的是词形变化时，显示的也是生词本里那个词（键）的释义
        try {
          const key = String(m[0] || '').toLowerCase();
          const base = (hlState.baseOf && hlState.baseOf.get(key)) || key;
          const mn = hlState.meanings && (hlState.meanings.get(key) || hlState.meanings.get(base));
          if (mn) mark.title = base + '：' + mn;
          if (base !== key) mark.setAttribute('data-rv-lemma', base);
        } catch (_) {}
        frag.appendChild(mark);
        last = m.index + m[0].length;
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
    } catch (_) {}
    return touched;
  }

  // 扫一遍正文容器；重扫时靠 processed 跳过已处理节点（SPA 增量补标就靠这个）
  function hlScan() {
    if (!hlState.enabled || !hlState.rx) return 0;
    let touched = 0;
    try {
      if (!document.body) return 0;
      // 整页总文本超限则整页跳过。textContent 会把 <script>/<style> 源码也算进去
      // （测试页内联注入词典就有 ~60 万字符），先减掉这类非正文文本再比阈值
      let total = (document.body.textContent || '').length;
      document.querySelectorAll('script,style,noscript').forEach(function (s) {
        total -= (s.textContent || '').length;
      });
      if (total > HL_MAX_PAGE_CHARS) return 0;
      const roots = document.querySelectorAll(HL_ROOT_SEL);
      for (let i = 0; i < roots.length && touched < HL_MAX_NODES; i++) {
        const root = roots[i];
        if (root.closest && root.closest(HL_SKIP_SEL)) continue;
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
    } catch (_) {}
    return touched;
  }

  // SPA 防抖监听：body 子树有增删/改字 1.5s 后增量补标（重扫但跳过已处理节点）
  function hlObserve() {
    if (hlState.mo || !hlState.enabled) return;
    try {
      hlState.mo = new MutationObserver(function () {
        if (!hlState.enabled) return;
        if (hlState.timer) clearTimeout(hlState.timer);
        hlState.timer = setTimeout(function () {
          hlState.timer = null;
          hlScan();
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
        if (keepSet && keepSet.has(w)) return; // 词仍在生词本：标记保留
        const p = mk.parentNode;
        if (!p) return;
        parents.add(p);
        p.replaceChild(document.createTextNode(mk.textContent || ''), mk);
      });
      parents.forEach(function (p) { try { p.normalize(); } catch (_) {} });
    } catch (_) {}
  }

  function hlTipHideSoon() {
    if (hlTipTimer) clearTimeout(hlTipTimer);
    hlTipTimer = setTimeout(function () {
      hlTipTimer = null;
      if (hlTip) hlTip.classList.remove('rv-show');
    }, 180);
  }

  function hlTipShowForMark(mk) {
    try {
      if (!mk) return;
      ensureUi();
      if (!hlTip) return;
      if (hlTipTimer) { clearTimeout(hlTipTimer); hlTipTimer = null; }
      const raw = String(mk.textContent || '').toLowerCase().trim();
      const base = (mk.getAttribute('data-rv-lemma') || (hlState.baseOf && hlState.baseOf.get(raw)) || raw).toLowerCase();
      const meta = hlState.wordMeta && hlState.wordMeta.get(base);
      const mn = (meta && meta.meaning) || (hlState.meanings && (hlState.meanings.get(raw) || hlState.meanings.get(base))) || '';
      if (!mn) return;
      const ph = (meta && meta.phonetic) || '';
      hlTip.innerHTML =
        '<span class="rv-hl-tip-w">' + escapeHtml(base) + '</span>' +
        (ph ? '<span class="rv-hl-tip-ph">' + escapeHtml(ph) + '</span>' : '') +
        '<span class="rv-hl-tip-m">' + escapeHtml(mn.length > 48 ? mn.slice(0, 48) + '…' : mn) + '</span>' +
        '<button type="button" class="rv-hl-tip-speak" data-w="' + escapeAttr(base) + '" title="朗读">🔊</button>';
      hlTip.classList.toggle('rv-dark', systemPrefersDark());
      hlTip.classList.add('rv-show');
      const r = mk.getBoundingClientRect();
      const tw = hlTip.offsetWidth || 200;
      const th = hlTip.offsetHeight || 32;
      const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - tw - 8));
      let top = r.top - th - 6;
      if (top < 8) top = r.bottom + 6;
      hlTip.style.left = Math.round(left) + 'px';
      hlTip.style.top = Math.round(top) + 'px';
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
          if (mk) hlTipShowForMark(mk);
        } catch (_) {}
      }, true);
      document.addEventListener('mouseout', function (e) {
        try {
          const mk = e.target && e.target.closest ? e.target.closest('mark.rv-hl[data-rv-hl]') : null;
          if (mk) hlTipHideSoon();
        } catch (_) {}
      }, true);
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
    hlState.rx = null;
    hlState.meanings = new Map(); // 1.8 同步清空释义映射（重开时 hlFetchVocab 会重建）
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
  let hlResyncTimer = null;
  try {
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        try {
          if ((!area || area === 'local') && changes && DOCK_HIDDEN_KEY in changes) {
            dockHidden = !!(changes[DOCK_HIDDEN_KEY] && changes[DOCK_HIDDEN_KEY].newValue);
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

  // —— 段落对照阅读模式（R9 段译）——
  // dock「段」开关：开启后 IntersectionObserver（rootMargin 200px）观察候选段落
  // （p/li/blockquote/figcaption），进入视口即入队，队列串行发 TRANSLATE_SENTENCE
  // （段间 300ms、单页上限 40 段），译文以 .rv-para-zh 块追加在原段之后
  // （亮 DOM，样式在 content.css；深浅色复用 1.8 的 systemPrefersDark）。
  // 轻量可随时开关：关闭即拆块、断 observer、清队列，进行中的请求回来按代次丢弃。
  const PARA_KEY = 'rvParaOn';
  const PARA_MIN_CHARS = 40;      // 更短的「段落」多半是按钮/时间戳/残渣，不译
  const PARA_MAX_CHARS = 3000;    // 超长不译（防把树状容器整段误判）
  const PARA_PAGE_LIMIT = 40;     // 单页翻译请求上限：超出标记 done 不再译
  const PARA_GAP_MS = 300;        // 段间间隔（串行节流）
  const PARA_CACHE_MAX = 200;     // 段译文缓存上限（FIFO）
  // 候选段排除：脚本样式类（与荧光 HL_SKIP_SEL 同口径）+ 我们自己的节点/译文块 + 页头页脚侧栏
  const PARA_SKIP_SEL = 'script,style,noscript,textarea,code,pre,mark[data-rv-hl],[data-rv],.rv-para-zh,header,nav,footer,aside';

  const paraState = {
    on: false,
    io: null,
    seen: new WeakSet(),      // 已交给 observer 的段（防抖重扫不重复 observe）
    done: new WeakSet(),      // 入队即锁定：同段绝不二次请求（含超限跳过的段）
    queue: [],
    busy: false,              // 队列串行标志：一次只发一个 TRANSLATE_SENTENCE
    processed: 0,             // 本轮已发翻译请求数（上限 PARA_PAGE_LIMIT）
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
    hits: 0,         // 持久命中计数（诊断用，__rvDebug.paraPersist 暴露）
  };

  function paraArticleKey() {
    try { return location.origin + location.pathname; } catch (_) { return ''; }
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

  /** 候选段准入：黑名单子树、长度区间、嵌套容器（blockquote>li 等容器本身不译，交给内部元素） */
  function paraAccept(el) {
    try {
      if (!el || el.nodeType !== 1 || !el.closest) return false;
      if (el.closest(PARA_SKIP_SEL)) return false;
      if (el.querySelector('p, li, blockquote, figcaption')) return false; // 容器：内部段落各自处理
      const t = paraTextOf(el);
      if (t.length < PARA_MIN_CHARS || t.length > PARA_MAX_CHARS) return false;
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
      const scope = (typeof rvReader !== 'undefined' && rvReader.open && rvReader.overlay) ? rvReader.overlay : document;
      els = scope.querySelectorAll('p, li, blockquote, figcaption');
    } catch (_) { return; }
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (paraState.seen.has(el) || paraState.done.has(el)) continue;
      if (!paraAccept(el)) continue;
      paraState.seen.add(el);
      try { paraState.io.observe(el); } catch (_) {}
    }
  }

  function paraEnqueue(el) {
    if (!paraState.on || paraState.done.has(el)) return;
    paraState.done.add(el); // 入队即锁定（超出上限的段同样标记 done，不再译）
    if (paraState.processed >= PARA_PAGE_LIMIT) return;
    paraState.queue.push(el);
    paraPump();
    syncParaBtnState(); // R10：入队 → 「段」按钮进呼吸态（队列非空或请求中）
  }

  /** 队列串行泵：一次只发一个 TRANSLATE_SENTENCE，段间 PARA_GAP_MS；缓存命中不发请求 */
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
        if (el.isConnected) {
          // R18：先等持久桶装载（本地 get 毫秒级；无 storage/读失败立即放行）——
          // 装载完成前绝不放行到网络路径，否则重开页面首屏段会与装载赛跑白发请求
          await paraPersistEnsureLoaded();
          if (gen !== paraState.gen || !paraState.on || !el.isConnected) return; // 等待期间被关闭/摘除
          const text = paraTextOf(el);
          // R31 段译上下文：context = 文档序中「前一个已出队候选段」的原文（无论其翻译是否
          // 成功——上一段存在本身就是消歧上下文）。先取快照供本次消息使用；本次处理完成后
          // （下方 if (el.isConnected) 块尾）再把本段文本接力为「上一段」。缓存命中段同样
          // 接力：它也是文档序中的真实段落，跳过会让 context 链断档；段文本为空视同无前段
          // （不接力）。队首第一段无前段 → 消息不带 context 字段（与旧版消息形状一致）。
          // 仅段译泵携带 context：气泡整句译 / 字幕句子卡两处 TRANSLATE_SENTENCE 没有
          // 「前一段」语义，不加。SW 端仅 enableLLM 的兜底路径消费 context，在线源忽略。
          const prevPara = paraState.prevText;
          const key = paraCacheKey(text);
          const cached = text ? paraState.cache.get(key) : null;
          if (cached != null) {
            paraInsertZh(el, cached); // 内存缓存命中：免请求直插（重开段译秒回）
          } else {
            // R18：内存未命中 → 查持久桶（命中=回填内存+直插，零请求零额度）
            const persisted = text ? paraPersistLookup(paraPersistSegKey(text)) : null;
            if (persisted != null) {
              paraCacheSet(key, persisted); // 回填内存缓存：同段下次直接走内存
              paraPersist.hits++;
              paraPersistMarkDirty(); // 桶 ts=最后使用时刻刷新（防抖落盘，LRU 依据）
              paraInsertZh(el, persisted); // 持久命中与内存命中同待遇：零请求
            } else {
              const ph = paraInsertPlaceholder(el);
              let res = null;
              try {
                // R31：携带前一段原文作 context；无前段不带该字段（消息形状与旧版一致）
                const msg = { type: 'TRANSLATE_SENTENCE', text };
                if (prevPara) msg.context = prevPara;
                res = await chrome.runtime.sendMessage(msg);
              } catch (_) { res = null; }
              if (gen === paraState.gen && paraState.on) {
                paraState.processed++; // 网络请求才占上限额度（缓存命中/段已摘除不占）
                if (res && res.text) {
                  paraCacheSet(key, String(res.text));
                  paraPersistRemember(paraPersistSegKey(text), String(res.text)); // R18：成功才写持久（失败不缓存）
                  paraFillZh(ph, String(res.text));
                } else {
                  paraFailZh(ph); // 失败不重试（done 已锁定），也不写任何缓存
                }
              }
              // 已关闭：回包按代次直接丢弃，占位块随 paraStop 一并移除
            }
          }
          // R31：本次处理完成（无论缓存命中/网络成败）→ 本段接力为下一段的「上一段」。
          // 缓存命中段同样走到这里：它也是文档序中的真实段落，不接力会让 context 链断档
          if (text) paraState.prevText = text;
        }
      } catch (_) {
      } finally {
        paraState.busy = false;
        syncParaBtnState(); // R10：本段结束（空闲或队列还有下一段）→ 同步呼吸态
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

  /** 失败：占位替换为失败文案，10s 后淡出移除；同段不重试 */
  function paraFailZh(div) {
    try {
      if (!div || !div.isConnected) return;
      div.classList.remove('rv-para-zh-loading');
      div.classList.add('rv-para-zh-fail');
      div.textContent = '（本段翻译失败）';
      setTimeout(function () {
        try {
          if (!div.isConnected) return;
          div.classList.add('rv-para-zh-out'); // 淡出（CSS transition opacity）
          setTimeout(function () { try { div.remove(); } catch (_) {} }, 600);
        } catch (_) {}
      }, 10000);
    } catch (_) {}
  }

  function paraRemoveAll() {
    try {
      document.querySelectorAll('.rv-para-zh').forEach(function (d) {
        try { d.remove(); } catch (_) {}
      });
    } catch (_) {}
  }

  function paraStart() {
    if (paraState.io || !('IntersectionObserver' in window)) return;
    paraState.done = new WeakSet();
    paraState.seen = new WeakSet();
    paraState.queue = [];
    paraState.busy = false;
    paraState.processed = 0;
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
    }, { rootMargin: '200px' });
    // 防抖滚动重扫：SPA 懒加载正文滚出来后补 observe（seen/done 自动去重）
    paraState.onScroll = function () {
      if (paraState.scrollTimer) clearTimeout(paraState.scrollTimer);
      paraState.scrollTimer = setTimeout(function () {
        paraState.scrollTimer = null;
        if (paraState.on) paraCollect();
      }, 250);
    };
    window.addEventListener('scroll', paraState.onScroll, { passive: true });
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
    paraState.gen++; // 进行中的请求回来后直接丢弃
    if (paraState.io) { try { paraState.io.disconnect(); } catch (_) {} paraState.io = null; }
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
      if (!dock) return;
      const btn = shadow.getElementById('rv-para-btn');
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
    try { if (typeof rvReaderSyncParaBtn === 'function') rvReaderSyncParaBtn(); } catch (_) {}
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
      const paraScope = (typeof rvReader !== 'undefined' && rvReader.open && rvReader.overlay) ? rvReader.overlay : document;
      try {
        if (paraState.on === true) {
          const todo = [];
          const els = paraScope.querySelectorAll('p, li, blockquote, figcaption');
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
        const els = paraScope.querySelectorAll('p, li, blockquote, figcaption');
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

  // —— 纯净精读模式（Reader Mode）——
  const rvReader = {
    open: false,
    overlay: null,
    articleEl: null,
    fontSize: 18,
    widthIdx: 1, // 0=窄(600) 1=标准(700) 2=宽(840)
    theme: 'paper', // 'light' | 'paper' | 'dark'
    blocks: 0,
    title: '',
  };
  const RV_READER_WIDTHS = [600, 700, 840];
  const RV_READER_THEMES = ['paper', 'light', 'dark'];
  const RV_READER_THEME_LABELS = { paper: '羊皮纸', light: '日间', dark: '深色' };

  function rvReaderBtnState() {
    try {
      const b = shadow && shadow.getElementById('rv-reader-btn');
      if (b) b.classList.toggle('rv-on', !!rvReader.open);
    } catch (_) {}
  }

  function rvReaderSyncParaBtn() {
    try {
      if (!rvReader.overlay) return;
      const b = rvReader.overlay.querySelector('#rv-reader-para');
      if (b) b.classList.toggle('rv-on', !!paraState.on);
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

  function extractReadableArticle() {
    const titleEl = document.querySelector('article h1, main h1, h1');
    const title = ((titleEl && titleEl.textContent) || document.title || '').trim();
    const byEl = document.querySelector('[rel="author"], .byline, [itemprop="author"], time');
    const byline = byEl ? String(byEl.textContent || '').trim().slice(0, 120) : '';

    let root = document.querySelector(
      'article, [role="main"] article, main article, [itemprop="articleBody"], .article-body, .story-body, main, [role="main"]'
    );
    if (!root) {
      let best = document.body;
      let bestScore = 0;
      const cands = document.querySelectorAll('article, main, section, div');
      for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (!c || c.closest('[data-rv], .rv-reader-overlay, nav, header, footer, aside')) continue;
        const ps = c.querySelectorAll('p');
        let len = 0;
        for (let j = 0; j < ps.length; j++) len += (ps[j].textContent || '').trim().length;
        if (len > bestScore) { bestScore = len; best = c; }
      }
      root = best || document.body;
    }

    const blocks = [];
    const seen = new Set();
    const nodes = root ? root.querySelectorAll('h2, h3, p, blockquote, li') : [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.closest('[data-rv], .rv-reader-overlay, nav, footer, aside, form, .rv-para-zh')) continue;
      if (n.querySelector('p, blockquote, li')) continue;
      const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt.length < (n.tagName === 'H2' || n.tagName === 'H3' ? 4 : 20)) continue;
      if (seen.has(txt)) continue;
      seen.add(txt);
      blocks.push({ tag: n.tagName.toLowerCase(), text: txt });
    }
    return { title, byline, blocks };
  }

  function rvReaderOpen() {
    if (rvReader.open || !document.body) return;
    const data = extractReadableArticle();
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
        '<button type="button" class="rv-reader-tbtn" id="rv-reader-para" title="段落双语翻译">段译</button>' +
        '<button type="button" class="rv-reader-tbtn" id="rv-reader-close" title="退出精读 (Esc)">退出</button>' +
      '</div>' +
      '<div class="rv-reader-scroll">' +
        '<article class="rv-reader-article">' +
          '<h1>' + escapeHtml(data.title || 'Article') + '</h1>' +
          (data.byline ? '<div class="rv-reader-byline">' + escapeHtml(data.byline) + '</div>' : '') +
        '</article>' +
      '</div>';
    const art = ov.querySelector('.rv-reader-article');
    for (let i = 0; i < data.blocks.length; i++) {
      const b = data.blocks[i];
      const el = document.createElement(b.tag);
      el.textContent = b.text;
      art.appendChild(el);
    }
    ov.addEventListener('click', function (e) {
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
      } else if (btn.id === 'rv-reader-para') {
        paraToggle();
      }
    });
    document.body.appendChild(ov);
    rvReader.overlay = ov;
    rvReader.articleEl = art;
    rvReader.open = true;
    rvReader.blocks = data.blocks.length;
    rvReader.title = data.title;
    rvReaderApplyStyle();
    rvReaderBtnState();
    if (hlState.enabled) { try { hlScan(); } catch (_) {} }
    if (paraState.on) { try { paraCollect(); } catch (_) {} }
  }

  function rvReaderClose() {
    if (!rvReader.open) return;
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
  //   chrome.storage.local['rvReadStats'] = { 'YYYY-MM-DD': { [host]: 秒(数), ... }, ... }
  //   日期键为本地日期（补零，字典序=时间序）；写入时顺手清理，只保留最近 7 天（含今天）。
  const READ_KEY = 'rvReadStats';
  const READ_DAYS = 7;        // 只保留最近 7 天（含今天）
  const READ_TAIL_MIN = 5;    // hide/unload 尾段 ≥5 秒才入账（防抖噪声）
  const readState = {
    enabled: true,            // readStatsEnabled 的最新生效值
    on: false,                // 心跳是否在跑（防重入；探测用）
    timer: null,
    tickMs: 30000,            // 心跳间隔；测试钩子 window.__rvReadTickMs 可覆盖（生产零开销）
    tailMin: READ_TAIL_MIN,   // 尾段阈值；测试钩子 window.__rvReadTailMin 可覆盖（生产零开销）
    segStart: 0,              // 当前可见段起点（Date.now 毫秒）；0=无进行中段
  };
  try {
    if (typeof window.__rvReadTickMs === 'number' && window.__rvReadTickMs > 0) {
      readState.tickMs = window.__rvReadTickMs;
    }
    if (typeof window.__rvReadTailMin === 'number' && window.__rvReadTailMin >= 0) {
      readState.tailMin = window.__rvReadTailMin;
    }
  } catch (_) {}

  function readIsTop() {
    try { return window.top === window; } catch (_) { return false; }
  }

  function readHost() {
    try { return location.hostname || ''; } catch (_) { return ''; }
  }

  // 本地日期键 YYYY-MM-DD（补零；与侧栏/主控口径一致）
  function readYmd(d) {
    const x = d instanceof Date ? d : new Date();
    return (
      x.getFullYear() +
      '-' +
      String(x.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(x.getDate()).padStart(2, '0')
    );
  }

  // 最近 7 天的日期键集合（含今天）；写入时只保留这些键（旧日期顺手清理）
  function readKeepKeys() {
    const keep = new Set();
    const now = Date.now();
    for (let i = 0; i < READ_DAYS; i++) keep.add(readYmd(new Date(now - i * 86400000)));
    return keep;
  }

  function readVisible() {
    try { return document.visibilityState === 'visible'; } catch (_) { return false; }
  }

  // 结算当前段：secs=段时长；达到 thresholdSec 才入账（心跳结算传 0 照记，
  // hide/unload 尾段传 tailMin 过阈值）。无论是否入账都把段起点拨到当前时刻。
  function readSettle(thresholdSec) {
    if (!readState.segStart) return;
    let secs = 0;
    try { secs = (Date.now() - readState.segStart) / 1000; } catch (_) { return; }
    readState.segStart = Date.now();
    if (secs > 0 && secs >= thresholdSec) readAddSeconds(secs);
  }

  // 读-改-写：写前重读合并本 host 增量（同 host 多标签页并发容忍）；顺手清理旧日期。
  // 全链路 try/catch 静默降级（无 storage 的桩页/异常绝不影响页面与取词主链路）。
  async function readAddSeconds(secs) {
    try {
      const inc = Number(secs) || 0;
      if (!(inc > 0)) return;
      const d = await chrome.storage.local.get(READ_KEY);
      const prev = d ? d[READ_KEY] : null;
      const stats = (prev && typeof prev === 'object') ? prev : {};
      const ymd = readYmd();
      const prevDay = stats[ymd];
      const day = (prevDay && typeof prevDay === 'object') ? prevDay : {};
      // 1.10 审计同款防线：只拷贝 own 可枚举键，跳过 __proto__/constructor/prototype
      const keep = readKeepKeys();
      const out = {};
      const sk = Object.keys(stats);
      for (let i = 0; i < sk.length; i++) {
        const k = sk[i];
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (!keep.has(k)) continue; // 清理：只保留最近 7 天
        out[k] = stats[k];
      }
      const dk = Object.keys(day);
      const newDay = {};
      for (let i = 0; i < dk.length; i++) {
        const k = dk[i];
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        newDay[k] = Number(day[k]) || 0;
      }
      newDay[readHost()] = (Number(newDay[readHost()]) || 0) + inc;
      out[ymd] = newDay;
      await chrome.storage.local.set({ [READ_KEY]: out });
    } catch (_) {}
  }

  function readTick() {
    if (!readState.enabled || !readState.on) return;
    if (!readVisible()) return; // 不可见/最小化不累计（段起点由 hide 结算拨过，回来再起新段）
    if (!readState.segStart) { readState.segStart = Date.now(); return; } // 起跳时不可见的自愈
    readSettle(0); // 心跳结算无阈值：可见时长照记（正常 ≈ tickMs）
  }

  function readStart() {
    if (readState.on || !readState.enabled || !readIsTop()) return;
    readState.on = true;
    if (readVisible()) readState.segStart = Date.now();
    readState.timer = setInterval(readTick, readState.tickMs);
  }

  // 完全停用：清心跳 + 清掉本次会话未落盘尾段（segStart 归零，零头不写盘）
  function readStop() {
    readState.on = false;
    if (readState.timer) { try { clearInterval(readState.timer); } catch (_) {} readState.timer = null; }
    readState.segStart = 0;
  }

  // 设置开关同步（GET_SETTINGS 初值 + SETTINGS_UPDATED 广播 → 起/停）
  function readSync() {
    try {
      if (typeof location !== 'undefined' && location.protocol === 'chrome-extension:') {
        if (readState.on) readStop();
        return;
      }
      readState.enabled = settings.readStatsEnabled !== false;
      if (!readState.enabled) {
        if (readState.on) readStop();
        return;
      }
      if (siteBlocked() || !readIsTop()) return;
      if (!readState.on) readStart();
    } catch (_) {}
  }

  // init 末尾调用（站点门禁已放行、GET_SETTINGS 已回）：只挂顶层框架的事件监听
  function readInit() {
    try {
      if (typeof location !== 'undefined' && location.protocol === 'chrome-extension:') return;
      if (!readIsTop()) return; // iframe 多层注入不重复计时
      document.addEventListener('visibilitychange', function () {
        try {
          if (!readState.enabled || !readState.on) return;
          if (readVisible()) {
            readState.segStart = Date.now(); // 回到可见：新段起点（hidden 时段不计）
          } else {
            readSettle(readState.tailMin); // 切走：立即结算尾段（防丢秒；<tailMin 的零头丢弃）
          }
        } catch (_) {}
      });
      // 卸载前结算尾段（visibilitychange 已结算过的场景这里只剩 ~0 秒零头，
      // 过不了阈值不会重复入账）
      window.addEventListener('pagehide', function () {
        try {
          if (readState.enabled && readState.on) readSettle(readState.tailMin);
        } catch (_) {}
      });
      readSync();
    } catch (_) {}
  }

  async function init() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
      if (res && res.settings) safeAssign(settings, res.settings); // 1.10 审计：防 __proto__ 换原型
      const stat = await chrome.runtime.sendMessage({ type: 'GET_TODAY_COUNT' });
      todayCount = (stat && stat.count) || 0;
    } catch (_) {}
    // 全站模式门禁：动态注入的页面要等 SW 放行结果；未放行则不渲染任何 UI
    if (siteGatePromise) {
      try { await siteGatePromise; } catch (_) {}
    }
    if (!siteEnabled) { syncDebug(); return; }
    try {
      const dockRes = await Promise.resolve(chrome.storage.local.get(DOCK_HIDDEN_KEY));
      dockHidden = !!(dockRes && dockRes[DOCK_HIDDEN_KEY]);
    } catch (_) {
      dockHidden = false;
    }
    ensureUi();
    updateDock();
    applyFontSize();
    ytInit().catch(function () {});
    // R9 段译：读 rvParaOn 恢复开关态（开着则直接开始观察/翻译）
    paraInit().catch(function () {});
    // R15 阅读时长统计：仅顶层框架挂监听；readStatsEnabled 开才起心跳（同步、内部自兜底）
    readInit();
    // R2（1.6）：页内生词荧光标记（设置开启时拉生词本并标记正文；失败静默）
    if (settings.pageHighlight) {
      hlStart().catch(function () {});
    }
  }

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'SETTINGS_UPDATED' && msg.settings) {
        const prevHlMode = settings.highlightMode;
        safeAssign(settings, msg.settings); // 1.10 审计：防 __proto__ 换原型（来源虽为扩展自身）
        applyFontSize();
        rvSub.shadowPause = !!settings.autoPauseShadowing;
        rvSubSyncControlBtns();
        hlSync(); // R2（1.6）：pageHighlight 开关跟随最新设置（开→重新拉取并标记；关→拆 mark 断 observer）
        if (settings.pageHighlight && hlState.enabled && settings.highlightMode !== prevHlMode) {
          hlStop();
          hlStart().catch(function () {});
        }
        readSync(); // R15：阅读统计开关跟随最新设置（关→停心跳弃未落盘尾段；开→起心跳）
      }
      if (msg && msg.type === 'CMD_SAVE') {
        const btn = shadow && shadow.getElementById('rv-save');
        if (btn) btn.click();
      }
      if (msg && msg.type === 'CMD_PARA_TOGGLE') {
        // 1.9：Alt+T 快捷键切段译（与 dock「段」按钮同一入口）
        try { paraToggle(); } catch (_) {} // 1.10 审计：消息分发抛错不冒泡
      }
      if (msg && msg.type === 'DOCK_VISIBILITY') {
        setDockHidden(!!msg.hidden, false);
      }
    });
  }

  // 自动化验证钩子（不暴露密钥）；同步纯数据便于无头断言
  function syncDebug() {
    window.__rvState = {
      head: (current && current.head) || '',
      visible: !!(bubble && bubble.classList.contains('rv-show')),
      meaning: (current && current.result && current.result.meaning) || '',
      bubbleText: (bubble && bubble.textContent) || '',
    };
  }
  window.__rvDebug = {
    peek: function (x, y) {
      try { return headFromDblclick(x, y); } catch (e) { return 'ERR:' + e.message; }
    },
    lookupNow: function (x, y) {
      const h = headFromDblclick(x, y);
      if (h) lookupAndShow(h, '', { left: x, top: y, bottom: y + 24, right: x + 24, width: 24, height: 24 }).catch(function () {});
      return h;
    },
    head: () => (current && current.head) || '',
    visible: () => !!(bubble && bubble.classList.contains('rv-show')),
    meaning: () => (current && current.result && current.result.meaning) || '',
    bubbleText: () => (bubble && bubble.textContent) || '',
    bubbleRect: () => {
      if (!bubble) return null;
      const r = bubble.getBoundingClientRect();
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
      if (!shadow || !bubble) return null;
      const b = shadow.getElementById('rv-save');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        pe: getComputedStyle(b).pointerEvents,
        bubblePE: getComputedStyle(bubble).pointerEvents,
        shown: bubble.classList.contains('rv-show'),
      };
    },
    // 任意气泡按钮矩形（1.6：无头测试点「本句重播」等新按钮用）
    btnRectById: (id) => {
      if (!shadow || !bubble) return null;
      const b = shadow.getElementById(String(id || ''));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    // 1.7 收句函数探针：无头测试直接触达 ytSaveSentence（current 由真实字幕取词设置），
    // 断言 SAVE_WORD entry.url 的时间戳构造
    ytSaveSentenceProbe: function () { return ytSaveSentence(null); },
    // 1.8 深色模式探针：气泡是否挂着 .rv-dark（闭式 Shadow DOM 外部摸不到，供无头断言）
    theme: function () {
      try { return !!(bubble && bubble.classList.contains('rv-dark')); } catch (_) { return false; }
    },
    // R10 探针：AI 补查按钮状态（null=未渲染；闭式 Shadow DOM 外部摸不到）
    aiBtnState: function () {
      try {
        const b = shadow.getElementById('rv-ai');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { text: b.textContent, disabled: !!b.disabled, title: b.getAttribute('title') || '', w: r.width };
      } catch (_) { return null; }
    },
    // R10 探针：选区气泡英文原文块显隐（display 值 + 实占高度；null=无该块）
    sentEnState: function () {
      try {
        const el = shadow.getElementById('rv-sentence-en');
        if (!el) return null;
        return { display: el.style.display || '', h: el.getBoundingClientRect().height };
      } catch (_) { return null; }
    },
    // R10 探针：dock「段」按钮是否处于段译进行中呼吸态（.rv-working）
    paraBtnWorking: function () {
      try {
        const b = shadow.getElementById('rv-para-btn');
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
        const b = shadow && shadow.getElementById('rv-para-btn');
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
        const b = shadow && shadow.getElementById('rv-para-export');
        const hb = shadow && shadow.getElementById('rv-para-export-html');
        const pb = shadow && shadow.getElementById('rv-para-btn');
        const st = shadow && shadow.getElementById('rv-status');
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
        const b = shadow && shadow.getElementById('rv-sub-list');
        const panel = shadow && shadow.getElementById('rv-sublist-panel');
        const body = shadow && shadow.getElementById('rv-sublist-body');
        const closeBtn = shadow && shadow.getElementById('rv-sublist-close');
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
        return bubble ? { role: bubble.getAttribute('role'), label: bubble.getAttribute('aria-label') } : null;
      } catch (_) { return null; }
    },
    dockInfo: function () {
      try {
        const closeBtn = shadow && shadow.getElementById('rv-dock-close');
        const dr = dock ? dock.getBoundingClientRect() : null;
        const cr = closeBtn ? closeBtn.getBoundingClientRect() : null;
        return {
          exists: !!dock,
          hidden: !!dockHidden,
          fullscreen: isFullscreenActive(),
          visible: !!(dock && !dock.hidden && !dock.classList.contains('rv-dock-hidden') && dr && dr.width > 0 && dr.height > 0),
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
        const b = shadow && shadow.getElementById('rv-reader-btn');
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
          shown: !!(hlTip && hlTip.classList.contains('rv-show')),
          text: hlTip ? hlTip.textContent : '',
          marks: document.querySelectorAll('mark.rv-hl').length,
        };
      } catch (_) { return null; }
    },
  };

  // R135（v1.135.0）：init 链补网——init 体内 ensureUi()/updateDock()/applyFontSize() 在 try 外
  // （:4902-4904 段），链尾 rejection 直达顶层；.catch(() => {}) 同款网收编（GET_SETTINGS 段
  // 既有 try 与本网互补，成功路径 .then(syncDebug) 逐字节）。
  init().then(syncDebug).catch(() => {});
  ['dblclick', 'mouseup', 'click'].forEach((type) => {
    document.addEventListener(
      type,
      () => {
        setTimeout(syncDebug, 80);
      },
      true
    );
  });
  syncDebug();
})();
