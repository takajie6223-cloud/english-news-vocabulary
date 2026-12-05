import { S, settings } from './site-gate.js';

export function ytIsWatch() {
  try {
    return /(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname || '') &&
      /^\/(watch|shorts\/|live\/|embed\/)/i.test(location.pathname || '');
  } catch (_) { return false; }
}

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
    sel: '.bpx-player-captions, .bpx-player-captions-container, .bpx-player-subtitle-panel-wrap, .bpx-player-subtitle-panel-text, .bpx-player-subtitle, .bilibili-player-video-subtitle, .bilibili-player-video-subtitle-text',
    player: '.bpx-player-container, .bpx-player-video-area, .bilibili-player-area',
    captionText: '.bpx-player-captions, .bpx-player-subtitle-panel-wrap, .bpx-player-subtitle-panel-text, .bilibili-player-video-subtitle',
    fontSizeSel: '.bpx-player-subtitle, .bpx-player-subtitle-panel-text, .bpx-player-captions',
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
  {
    key: 'twitch',
    re: /(^|\.)twitch\.tv$/i,
    probe: '[data-a-target="video-player"], .video-player__container',
    sel: '.chat-line__message, [data-a-target="chat-line-message"], [data-a-target="player-overlay-caption-container"], .player-captions-container, .player-captions-container__caption-window, .player-captions-container__caption-line',
    player: '[data-a-target="video-player"], .video-player__container, .video-player',
    captionText: '[data-a-target="player-overlay-caption-container"], .player-captions-container__caption-line, .player-captions-container',
    fontSizeSel: '.player-captions-container__caption-line, [data-a-target="player-overlay-caption-container"]',
  },
];

// —— Site Adapter Registry (News / Long-form & X/Twitter Social) ——
const ARTICLE_ADAPTERS = [
  { key: 'wsj', re: /(^|\.)wsj\.com$/i, bodySel: 'article [data-testid="article-body"], article section[name="articleBody"], article', skipSel: '[data-testid="paywall"], [class*="paywall"], [class*="snippet-promotion"], [class*="newsletter"]', paywallSel: '[data-testid="paywall"], .wsj-snippet-login' },
  { key: 'nytimes', re: /(^|\.)nytimes\.com$/i, bodySel: 'section[name="articleBody"], article#story, article', skipSel: '#gateway-content, [data-testid="inline-message"], [data-testid="photoviewer-children"] button, .css-1fanzo5', paywallSel: '#gateway-content, [data-testid="paywall-container"]' },
  { key: 'ft', re: /(^|\.)ft\.com$/i, bodySel: '.article__content-body, .n-content-body, article', skipSel: '.barrier-container, .o-banner, .n-content-recommended', paywallSel: '.barrier-container, [data-barrier]' },
  { key: 'economist', re: /(^|\.)economist\.com$/i, bodySel: '[data-testid="article-text"], .article__body-text, main article', skipSel: '.paywall, [data-testid="regwall"], [class*="newsletter"]', paywallSel: '.paywall, [data-testid="regwall"]' },
  { key: 'bloomberg', re: /(^|\.)bloomberg\.com$/i, bodySel: '[data-component="article-body"], .body-content, article', skipSel: '#graphics-paywall-overlay, [class*="paywall"], [class*="reg-gate"]', paywallSel: '#graphics-paywall-overlay, [class*="paywall"]' },
  { key: 'reuters', re: /(^|\.)reuters\.com$/i, bodySel: '[data-testid="ArticleBody"], article', skipSel: '[data-testid="RegistrationWall"], [data-testid="PromoCard"], [data-testid="RecommendedStories"]', paywallSel: '[data-testid="RegistrationWall"]' },
  { key: 'guardian', re: /(^|\.)theguardian\.com$/i, bodySel: '[data-gu-name="body"], .article-body-commercial-selector, article', skipSel: '.contributions__epic, .submeta, aside', paywallSel: '' },
  { key: 'bbc', re: /(^|\.)bbc\.(?:com|co\.uk)$/i, bodySel: 'article, [data-component="text-block"]', skipSel: '[data-component="links-block"], [data-component="topic-list"]', paywallSel: '' },
  { key: 'reddit', re: /(^|\.)reddit\.com$/i, bodySel: 'shreddit-post [slot="text-body"], [data-testid="post-rtjson-content"], main', skipSel: 'shreddit-ad-post, aside', paywallSel: '' },
];

const SOCIAL_ADAPTERS = [
  {
    key: 'x',
    re: /(^|\.)(?:x|twitter)\.com$/i,
    tweetSel: 'article[data-testid="tweet"]',
    textSel: 'div[data-testid="tweetText"]',
    quoteSel: '[data-testid="quoteTweet"], div[role="link"] div[data-testid="tweetText"]',
    cellSel: '[data-testid="cellInnerDiv"]',
    articleViewSel: '[data-testid="twitterArticleReadView"], [data-testid="longformRichTextComponent"]',
    articleTitleSel: '[data-testid="twitter-article-title"], [data-testid="twitterArticleReadView"] h1',
  },
];

function isXSite() {
  try { return /(^|\.)(?:x|twitter)\.com$/i.test(location.hostname || ''); } catch (_) { return false; }
}
function isTwitchSite() {
  try { return /(^|\.)twitch\.tv$/i.test(location.hostname || ''); } catch (_) { return false; }
}
function detectContentDomain() {
  try {
    if (isXSite()) return 'social';
    if (isTwitchSite()) return 'twitch';
    if (ytIsWatch() || (typeof S.ytSub !== 'undefined' && S.ytSub && S.ytSub.site)) return 'youtube';
  } catch (_) {}
  return 'news';
}
function activeArticleAdapter() {
  try {
    const hn = String(location.hostname || '');
    for (let i = 0; i < ARTICLE_ADAPTERS.length; i++) {
      if (ARTICLE_ADAPTERS[i].re.test(hn)) return ARTICLE_ADAPTERS[i];
    }
  } catch (_) {}
  return null;
}
function activeSocialAdapter() {
  try {
    if (settings.xAdapterEnabled === false) return null;
    const hn = String(location.hostname || '');
    for (let i = 0; i < SOCIAL_ADAPTERS.length; i++) {
      if (SOCIAL_ADAPTERS[i].re.test(hn)) return SOCIAL_ADAPTERS[i];
    }
  } catch (_) {}
  return null;
}

// Lightweight slang & acronyms dictionary (loaded lazily from src/data/slang-acronyms.json)
let slangDict = null;
let slangLoading = null;
const SLANG_FALLBACK = {
  ngl: { w: 'NGL', zh: '说实话；不骗你（not gonna lie）', en: 'not gonna lie', pos: 'slang' },
  iykyk: { w: 'IYKYK', zh: '懂的都懂（if you know, you know）', en: 'if you know, you know', pos: 'slang' },
  fomo: { w: 'FOMO', zh: '错失恐惧症（fear of missing out）', en: 'fear of missing out', pos: 'abbr.' },
  imo: { w: 'IMO', zh: '依我看（in my opinion）', en: 'in my opinion', pos: 'abbr.' },
  tldr: { w: 'TL;DR', zh: '长话短说总结', en: "too long; didn't read", pos: 'abbr.' },
  lgtm: { w: 'LGTM', zh: '我看行（looks good to me）', en: 'looks good to me', pos: 'abbr.' },
  kekw: { w: 'KEKW', zh: '狂笑不止（Twitch 表情）', en: 'hysterical laughter (Twitch emote)', pos: 'emote' },
  copium: { w: 'copium', zh: '精神胜利药；自我安慰', en: 'rationalization to cope with loss', pos: 'slang' },
  ratio: { w: 'ratio', zh: '被喷惨了（回复/点赞压过原帖）', en: 'critical replies outnumbering likes', pos: 'slang' },
  based: { w: 'based', zh: '有主见；硬气；说得好', en: 'unapologetically authentic', pos: 'slang' },
};
function ensureSlangDict() {
  if (slangDict) return Promise.resolve(slangDict);
  if (slangLoading) return slangLoading;
  slangLoading = (async () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
        const url = chrome.runtime.getURL('src/data/slang-acronyms.json');
        const res = await fetch(url);
        if (res && res.ok) {
          const data = await res.json();
          if (data && data.e && typeof data.e === 'object') {
            slangDict = data.e;
            return slangDict;
          }
        }
      }
    } catch (_) {}
    slangDict = SLANG_FALLBACK;
    return slangDict;
  })();
  return slangLoading;
}
function lookupSlangSync(term) {
  const map = slangDict || SLANG_FALLBACK;
  const raw = String(term || '').trim();
  if (!raw) return null;
  const clean = raw.replace(/^[#@$]+|[.,!?;:'"()[\]]+$/g, '').toLowerCase();
  if (!clean) return null;
  const hit = Object.prototype.hasOwnProperty.call(map, clean) ? map[clean] : null;
  if (hit) {
    return {
      word: raw,
      phonetic: '',
      pos: hit.pos || 'slang',
      meaning: hit.zh || '',
      defEn: hit.en || '',
      source: 'slang',
    };
  }
  if (/^\$[A-Za-z]{1,6}$/.test(raw)) {
    return {
      word: raw.toUpperCase(),
      phonetic: '',
      pos: '股票/代码',
      meaning: '美股/加密货币代码（Cashtag）：' + raw.slice(1).toUpperCase(),
      defEn: 'Financial cashtag ticker symbol',
      source: 'slang',
    };
  }
  if (/^#[A-Za-z][A-Za-z0-9_]{1,40}$/.test(raw)) {
    const words = raw.slice(1).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
    return {
      word: raw,
      phonetic: '',
      pos: '话题标签',
      meaning: '社交话题标签（Hashtag）：' + words,
      defEn: 'Topic hashtag: ' + words,
      source: 'slang',
    };
  }
  return null;
}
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

export {
  CAPTION_HOST_ROWS,
  ARTICLE_ADAPTERS,
  SOCIAL_ADAPTERS,
  isXSite,
  isTwitchSite,
  detectContentDomain,
  activeArticleAdapter,
  activeSocialAdapter,
  ensureSlangDict,
  lookupSlangSync,
  CAPTION_SEL_ALWAYS,
  activeCaptionSel,
  ytCaptionHit,
};
