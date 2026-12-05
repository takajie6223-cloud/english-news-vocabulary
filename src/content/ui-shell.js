import { S, settings, DOCK_HIDDEN_KEY, readIsTop } from './site-gate.js';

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
--rv-fs: 15px;
font-size: var(--rv-fs);
line-height: 1.45;
opacity: 0;
transition: opacity 0.08s ease;
/* 隐藏时必须放行点击：auto 会让气泡消失后继续拦截该区域的页面点击（表现为点了没反应） */
pointer-events: none;
box-sizing: border-box;
font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
}
.rv-bubble.rv-show { opacity: 1; pointer-events: auto; }
.rv-word.rv-sel { font-size: 0.94em; line-height: 1.45; max-height: 96px; overflow: auto; }
.rv-word {
font-family: Georgia, 'Times New Roman', serif;
font-size: 1.34em;
font-weight: 600;
color: #1a1a18;
margin: 0 0 2px;
word-break: break-word;
}
.rv-phonetic { color: #8a8a82; font-size: 0.82em; margin: 0 0 6px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.rv-ph-btn {
all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; gap: 3px;
padding: 1px 6px; border-radius: 5px; background: #f5f5f0; color: #5c5c56; font-size: 0.95em;
}
.rv-ph-btn:hover { background: #eaeae2; color: #1a1a18; }
.rv-dark .rv-ph-btn { background: #30302b; color: #b8b8ae; }
.rv-dark .rv-ph-btn:hover { background: #3d3d37; color: #f0f0ea; }
.rv-meta { color: #5c5c56; font-size: 0.88em; margin: 0 0 4px; }
.rv-pos {
display: inline-block; background: #f3f3ee; border-radius: 4px;
padding: 0 6px; margin-right: 6px; font-size: 0.86em; color: #5c5c56;
}
.rv-meaning { font-size: 1em; color: #1a1a18; margin: 0 0 4px; }
.rv-def { font-size: 0.82em; color: #8a8a82; margin: 0 0 8px; }
.rv-sentence-box {
background: #fafaf8; border-radius: 8px; padding: 8px 10px;
margin: 0 0 8px; max-height: 112px; overflow: auto;
}
.rv-sentence-head { display: flex; align-items: flex-start; gap: 6px; }
.rv-sentence-en {
font-family: Georgia, 'Times New Roman', serif;
font-size: 0.88em; color: #1a1a18; margin: 0 0 4px; flex: 1 1 auto;
}
.rv-sentence-zh { font-size: 0.9em; color: #4a4a44; margin: 0; line-height: 1.5; }
.rv-mini-speak {
all: unset; box-sizing: border-box; cursor: pointer; flex: none;
font-size: 12px; line-height: 1; padding: 3px 5px; border-radius: 5px; color: #7a7a72;
}
.rv-mini-speak:hover { background: #ecece4; color: #fa6400; }
.rv-dark .rv-mini-speak { color: #a5a59c; }
.rv-dark .rv-mini-speak:hover { background: #383832; color: #ff9a55; }
.rv-details-toggle {
all: unset; box-sizing: border-box; cursor: pointer; display: flex; align-items: center; justify-content: space-between;
width: 100%; padding: 5px 8px; margin: 4px 0 6px; border-radius: 7px;
background: #f6f6f2; color: #5c5c56; font-size: 0.82em;
}
.rv-details-toggle:hover { background: #ededE6; color: #1a1a18; }
.rv-dark .rv-details-toggle { background: #2d2d29; color: #a5a59c; }
.rv-dark .rv-details-toggle:hover { background: #383832; color: #e8e8e2; }
.rv-details-body[hidden] { display: none; }
.rv-speak-btn.rv-speaking { color: #fa6400; background: #fff4ec; }
.rv-dark .rv-speak-btn.rv-speaking { color: #ff9a55; background: #3a2c1e; }
.rv-ctx-tag-off { font-size: 0.82em; opacity: 0.72; margin-left: 4px; }
.rv-hl-tip-act {
all: unset; cursor: pointer; font-size: 11.5px; padding: 2px 5px; border-radius: 4px;
background: #f2f2ee; color: #4a4a44; white-space: nowrap;
}
.rv-hl-tip-act:hover { background: #fa6400; color: #fff; }
.rv-dark .rv-hl-tip-act { background: #33332e; color: #d6d6ce; }
.rv-dark .rv-hl-tip-act:hover { background: #fa6400; color: #fff; }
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
.rv-sense { font-size: 0.98em; line-height: 1.5; color: #1a1a18; margin: 0 0 3px; padding-left: 18px; position: relative; }
.rv-sense-no {
position: absolute; left: 0; top: 2px;
font-size: 0.74em; color: #a09f92; font-variant-numeric: tabular-nums;
}
/* 义项折叠：默认显示前 3 条，点「展开全部」看整卡 */
.rv-senses.rv-collapsed .rv-sense:nth-child(n+4) { display: none; }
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
/* —— 实时取词双语字幕黑框（方案 A：tabCapture + offscreen）—— */
.rv-livecap {
position: fixed;
left: 50%;
bottom: 28px;
transform: translateX(-50%);
width: min(640px, 92vw);
z-index: 2147482999;
display: flex;
flex-direction: column;
gap: 6px;
background: rgba(16, 16, 20, 0.90);
-webkit-backdrop-filter: blur(14px);
backdrop-filter: blur(14px);
color: #f5f5f7;
border: 1px solid rgba(255, 255, 255, 0.14);
border-radius: 12px;
box-shadow: 0 12px 36px rgba(0, 0, 0, 0.48);
padding: 8px 14px 10px;
box-sizing: border-box;
font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
pointer-events: auto;
}
.rv-livecap[hidden] { display: none; }
.rv-livecap.rv-lc-dragged { transform: none; }
.rv-lc-head {
display: flex;
align-items: center;
gap: 7px;
cursor: move;
user-select: none;
font-size: 11.5px;
color: rgba(245, 245, 247, 0.72);
}
.rv-lc-dot {
width: 7px;
height: 7px;
border-radius: 50%;
background: #8a8a8e;
flex: none;
}
.rv-lc-dot.listening { background: #30d158; box-shadow: 0 0 6px rgba(48, 209, 88, 0.7); }
.rv-lc-dot.frozen { background: #ff9f0a; box-shadow: 0 0 6px rgba(255, 159, 10, 0.7); }
.rv-lc-dot.error { background: #ff453a; }
.rv-lc-title { font-weight: 600; color: rgba(255, 255, 255, 0.9); }
.rv-lc-badge {
font-size: 10.5px;
padding: 1px 6px;
border-radius: 999px;
background: rgba(255, 255, 255, 0.1);
color: rgba(255, 255, 255, 0.78);
}
.rv-lc-freeze {
display: none;
font-size: 10.5px;
padding: 1px 6px;
border-radius: 999px;
background: rgba(255, 159, 10, 0.22);
color: #ffd60a;
}
.rv-livecap.rv-lc-frozen .rv-lc-freeze { display: inline-block; }
.rv-lc-actions {
margin-left: auto;
display: flex;
align-items: center;
gap: 5px;
}
.rv-lc-btn {
all: unset;
box-sizing: border-box;
cursor: pointer;
padding: 2px 7px;
border-radius: 6px;
font-size: 11px;
line-height: 1.4;
background: rgba(255, 255, 255, 0.1);
color: rgba(255, 255, 255, 0.85);
}
.rv-lc-btn:hover { background: rgba(255, 255, 255, 0.2); color: #fff; }
.rv-lc-btn.rv-on { background: #fa6400; color: #fff; }
.rv-lc-btn.rv-lc-close { font-size: 13px; padding: 1px 6px; }
.rv-lc-body {
display: flex;
flex-direction: column;
gap: 4px;
max-height: 78px;
overflow-y: auto;
}
.rv-livecap.rv-lc-tall .rv-lc-body { max-height: 168px; }
.rv-lc-en {
margin: 0;
font-size: 16px;
line-height: 1.5;
min-height: 24px;
font-variant-numeric: tabular-nums;
color: #ffffff;
word-break: break-word;
user-select: text;
}
.rv-lc-en.rv-lc-interim,
.rv-lc-interim-tail { color: rgba(255, 255, 255, 0.78); }
.rv-lc-en.rv-lc-placeholder { color: rgba(255, 255, 255, 0.55); font-size: 13.5px; }
.rv-lc-w {
cursor: pointer;
border-radius: 4px;
padding: 0 1px;
transition: background 0.1s ease;
}
.rv-lc-w:hover { background: rgba(250, 100, 0, 0.45); color: #fff; }
.rv-lc-zh {
margin: 0;
font-size: 14px;
line-height: 1.45;
color: #ffd8a8;
word-break: break-word;
}
.rv-lc-err {
margin: 0;
font-size: 12px;
line-height: 1.4;
color: #ff9f0a;
}
.rv-phrase-snap {
display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
margin: 4px 0 6px; padding: 6px 8px; border-radius: 7px;
background: #fff7ef; border: 1px solid #ffd8b8; font-size: 12.5px; color: #3a2614;
}
.rv-dark .rv-phrase-snap { background: #362a1d; border-color: #7c4f24; color: #f4dec6; }
.rv-phrase-snap-tag { font-weight: 700; color: #fa6400; font-size: 11px; }
.rv-phrase-snap-btn {
all: unset; cursor: pointer; padding: 2px 7px; border-radius: 5px;
background: #fa6400; color: #fff; font-size: 11.5px; margin-left: auto;
}
.rv-phrase-snap-btn:hover { background: #e05800; }
.rv-yt-shadow-sub {
position: fixed; left: 50%; transform: translateX(-50%);
z-index: 2147482997; max-width: min(820px, 86vw);
padding: 7px 14px; border-radius: 10px;
background: rgba(12, 12, 14, 0.78); color: #fff;
text-align: center; pointer-events: auto; user-select: text;
box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif;
}
.rv-yt-shadow-sub[hidden] { display: none; }
.rv-yt-shadow-en { margin: 0; font-size: 19px; line-height: 1.42; }
.rv-yt-shadow-zh { margin: 3px 0 0; font-size: 15px; line-height: 1.4; color: #ffd8a8; }
.rv-yt-sub-hl { text-decoration: underline rgba(250, 100, 0, 0.9) 2px; text-underline-offset: 3px; color: #ffcf9e; }
.rv-lc-history {
display: flex; flex-direction: column; gap: 4px;
max-height: 120px; overflow-y: auto; padding-bottom: 4px;
border-bottom: 1px solid rgba(255, 255, 255, 0.1); margin-bottom: 4px;
}
.rv-lc-history[hidden] { display: none; }
.rv-lc-hist-row { font-size: 12px; line-height: 1.4; min-height: 18px; font-variant-numeric: tabular-nums; color: rgba(255, 255, 255, 0.72); cursor: pointer; padding: 2px 4px; border-radius: 4px; }
.rv-karaoke-word { background: rgba(250, 100, 0, 0.28); border-radius: 3px; padding: 0 1px; }
.rv-lc-hist-row:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.rv-lc-hist-zh { display: block; font-size: 11px; color: rgba(255, 216, 168, 0.8); }
.rv-lc-w.rv-lc-sel { background: rgba(250, 100, 0, 0.65); color: #fff; }
.rv-livecap.rv-lc-passthrough { opacity: 0.48; }
.rv-livecap.rv-lc-passthrough .rv-lc-body { pointer-events: none; }
.rv-sublist-row.rv-sublist-ab { background: rgba(250, 100, 0, 0.12); border-left-color: #ff9a55; }
.rv-word-row { display: flex; align-items: flex-start; gap: 8px; margin: 0 0 4px; }
.rv-word-row .rv-word { min-width: 0; margin: 0; }
.rv-head-actions { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; flex: none; }
.rv-speak-btn, .rv-icon-btn {
all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex;
align-items: center; justify-content: center; flex: none;
padding: 4px 6px; border-radius: 7px; font-size: 13px; line-height: 1;
color: #5c5c56; background: transparent;
}
.rv-speak-btn:hover, .rv-icon-btn:hover { background: #f3f3ee; color: #1a1a18; }
.rv-icon-btn.rv-on { background: #fff4ec; color: #fa6400; box-shadow: inset 0 0 0 1px #ffd2b0; }
.rv-dark .rv-icon-btn { color: #a5a59c; }
.rv-dark .rv-icon-btn:hover { background: #33332e; color: #e8e8e2; }
.rv-dark .rv-icon-btn.rv-on { background: #3a2c1e; color: #ff9a55; box-shadow: inset 0 0 0 1px #8a5a2e; }
.rv-badges { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; margin: 0 0 5px; }
.rv-cefr {
font-size: 10.5px; font-weight: 700; padding: 1px 6px; border-radius: 999px;
background: #eaf3ff; color: #1f5fa8; border: 1px solid #c6defc;
}
.rv-ox {
font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 999px;
background: #edf7ed; color: #2b6e35; border: 1px solid #c5e3c8;
}
.rv-dark .rv-cefr { background: #233245; color: #8cbce8; border-color: #364e6b; }
.rv-dark .rv-ox { background: #243528; color: #8fc49a; border-color: #39553e; }
.rv-fin-plain {
font-size: 13px; line-height: 1.5; color: #3a2614;
background: #fff7ef; border-left: 3px solid #fa6400;
border-radius: 4px; padding: 5px 9px; margin: 3px 0 6px;
}
.rv-fin-tag { font-weight: 700; color: #fa6400; margin-right: 6px; font-size: 11.5px; }
.rv-dark .rv-fin-plain { background: #34291e; color: #f4dec6; }
.rv-dock-wrap { position: relative; }
.rv-dock-menu {
position: absolute; bottom: calc(100% + 8px); right: 0;
min-width: 152px; padding: 6px; border-radius: 10px;
background: #ffffff; color: #1a1a18; border: 1px solid #e6e6e0;
box-shadow: 0 8px 24px rgba(26, 26, 24, 0.16);
display: flex; flex-direction: column; gap: 4px; z-index: 2147483000;
}
.rv-dock-menu[hidden] { display: none; }
.rv-dark .rv-dock-menu { background: #242422; color: #e8e8e2; border-color: #3a3a36; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5); }
.rv-dock-menu-item {
all: unset; box-sizing: border-box; cursor: pointer; display: flex; align-items: center; justify-content: space-between;
padding: 5px 9px; border-radius: 6px; font-size: 12px; color: inherit;
}
.rv-dock-menu-item:hover { background: #f3f3ee; }
.rv-dark .rv-dock-menu-item:hover { background: #33332e; }
.rv-dock-menu-item.rv-on { color: #fa6400; font-weight: 600; }
.rv-livecap { background: rgba(16, 16, 20, var(--rv-lc-alpha, 0.90)); }
.rv-livecap.rv-lc-light {
background: rgba(255, 255, 252, var(--rv-lc-alpha, 0.94));
color: #1f1e1a; border-color: #d8d8d0;
}
.rv-livecap.rv-lc-light .rv-lc-head,
.rv-livecap.rv-lc-light .rv-lc-title,
.rv-livecap.rv-lc-light .rv-lc-en { color: #1f1e1a; }
.rv-livecap.rv-lc-light .rv-lc-zh { color: #b54700; }
.rv-livecap.rv-lc-light .rv-lc-btn { background: rgba(0,0,0,0.08); color: #1f1e1a; }
.rv-lc-en { font-size: var(--rv-lc-fs, 16px); }
.rv-lc-opacity { width: 52px; accent-color: #fa6400; cursor: pointer; vertical-align: middle; }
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
  if (!S.dock) return;
  const shouldHide = !!(S.dockHidden || isFullscreenActive());
  S.dock.hidden = shouldHide;
  S.dock.classList.toggle('rv-dock-hidden', shouldHide);
}

function setDockHidden(hidden, persist = true) {
  S.dockHidden = !!hidden;
  syncDockVisibility();
  if (persist) {
    try {
      Promise.resolve(chrome.storage.local.set({ [DOCK_HIDDEN_KEY]: S.dockHidden })).catch(() => {});
    } catch (_) {}
  }
}

function onFullscreenChange() {
  mountHost();
  syncDockVisibility();
}

function mountHost() {
  if (!S.host) return;
  const fse = getFullscreenElement();
  // <video>/<img> 等不能有子节点：无处可挂时退回 documentElement，别让 appendChild 抛错
  const canHost = !!(fse && fse.nodeType === 1 && fse !== document.documentElement &&
    !/^(VIDEO|AUDIO|IMG|IFRAME|CANVAS|OBJECT|EMBED)$/i.test(fse.tagName));
  const target = canHost ? fse : document.documentElement;
  if (target && S.host.parentNode !== target) {
    try {
      target.appendChild(S.host);
    } catch (_) {
      try { document.documentElement.appendChild(S.host); } catch (_) {}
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
    if (settings.themeMode === 'dark') return true;
    if (settings.themeMode === 'light') return false;
    if (!darkMq) darkMq = window.matchMedia('(prefers-color-scheme: dark)');
    return !!(darkMq && darkMq.matches);
  } catch (_) {
    return false;
  }
}

function applyThemeClass() {
  try {
    const dark = systemPrefersDark();
    const modeAttr = settings.themeMode === 'dark' ? 'dark' : (settings.themeMode === 'light' ? 'light' : (dark ? 'dark' : 'light'));
    if (S.bubble) { S.bubble.classList.toggle('rv-dark', dark); S.bubble.setAttribute('data-rv-theme', modeAttr); }
    if (S.dock) { S.dock.classList.toggle('rv-dark', dark); S.dock.setAttribute('data-rv-theme', modeAttr); }
    if (S.hlTip) S.hlTip.classList.toggle('rv-dark', dark);
    if (S.ytSub && S.ytSub.toggleEl) S.ytSub && S.ytSub.toggleEl.classList.toggle('rv-dark', dark);
    // R39 逐句列表浮层：已创建时随系统主题同步 .rv-dark（创建时也各带一次）
    if (S.rvSub && S.rvSub.panel) S.rvSub && S.rvSub.panel.classList.toggle('rv-dark', dark);
    if (typeof S.liveCap !== 'undefined' && S.liveCap && S.liveCap.box) {
      S.liveCap && S.liveCap.box.classList.toggle('rv-lc-light', !dark && settings.themeMode === 'light');
    }
    if (typeof S.rvReader !== 'undefined' && S.rvReader && S.rvReader.overlay && settings.themeMode !== 'auto') {
      if (S.rvReader) S.rvReader.theme = dark ? 'dark' : 'paper';
      S.hooks.rvReaderApplyStyle && S.hooks.rvReaderApplyStyle();
    }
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
  if (S.host && S.bubble) return;
  S.host = document.createElement('div');
  S.host.setAttribute('data-rv', '1');
  // 不要用 all:initial + 0 尺寸，避免 fixed 子元素被裁切/不可见
  // 钉在视口原点：子元素 absolute 的 left/top = 视口坐标
  // 禁止 transform/filter/contain（会把定位包含块改成文档）
  S.host.style.cssText =
    'position:fixed;top:0;left:0;width:0;height:0;' +
    'z-index:2147483000;overflow:visible;pointer-events:none;';

  S.shadow = S.host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = CSS;
  S.shadow.appendChild(style);

  S.bubble = document.createElement('div');
  S.bubble.className = 'rv-bubble';
  // R155（丙 R145 评估面④落实）：气泡对话语义——查词结果展示卡非交互对话，role=region
  // 非 dialog（R116 评估维持），零视觉零行为（纯属性追加；闭式 shadow 内 AT 经可访问性树可达）
  S.bubble.setAttribute('role', 'region');
  S.bubble.setAttribute('aria-label', '取词释义');
  S.shadow.appendChild(S.bubble);

    const dockBox = document.createElement('div');
    if (readIsTop()) {
      S.dock = dockBox;
      S.dock.className = 'rv-dock';
      updateDock();
    } else {
      S.dock = null;
    }
    if (S.dock) {
    let dockDragMoved = false;
    let dockMenuOpen = false;
    const DOCK_POS_KEY = 'rvDockPos';
    const applyDockPos = function (pos) {
      if (!S.dock || !pos) return;
      if (pos.side === 'left') {
        S.dock.style.left = '18px';
        S.dock.style.right = 'auto';
      } else {
        S.dock.style.right = '18px';
        S.dock.style.left = 'auto';
      }
      if (isFinite(pos.bottom)) {
        S.dock.style.bottom = Math.max(12, Math.min(window.innerHeight - 60, Number(pos.bottom))) + 'px';
      }
    };
    try {
      chrome.storage.local.get(DOCK_POS_KEY).then((d) => {
        if (d && d[DOCK_POS_KEY]) applyDockPos(d[DOCK_POS_KEY]);
      }).catch(() => {});
    } catch (_) {}
    S.dock.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dockDragMoved = false;
      const sx = e.clientX;
      const sy = e.clientY;
      const r0 = S.dock.getBoundingClientRect();
      let dragging = false;
      const onMove = (ev) => {
        const dx = ev.clientX - sx;
        const dy = ev.clientY - sy;
        if (!dragging && Math.hypot(dx, dy) > 6) {
          dragging = true;
          dockDragMoved = true;
        }
        if (!dragging) return;
        const nl = Math.max(8, Math.min(window.innerWidth - r0.width - 8, r0.left + dx));
        const nb = Math.max(12, Math.min(window.innerHeight - r0.height - 12, window.innerHeight - (r0.bottom + dy)));
        S.dock.style.left = Math.round(nl) + 'px';
        S.dock.style.right = 'auto';
        S.dock.style.bottom = Math.round(nb) + 'px';
      };
      const onUp = () => {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        if (!dragging) return;
        const rf = S.dock.getBoundingClientRect();
        const snapSide = (rf.left + rf.width / 2) < (window.innerWidth / 2) ? 'left' : 'right';
        const snapBottom = Math.max(12, Math.min(window.innerHeight - rf.height - 12, window.innerHeight - rf.bottom));
        const pos = { side: snapSide, bottom: Math.round(snapBottom) };
        applyDockPos(pos);
        try { Promise.resolve(chrome.storage.local.set({ [DOCK_POS_KEY]: pos })).catch(() => {}); } catch (_) {}
      };
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
    });
    S.dock.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (dockDragMoved) { dockDragMoved = false; return; }
      const t = e.target;
      if (t && t.closest && t.closest('#rv-dock-more')) {
        dockMenuOpen = !dockMenuOpen;
        const menu = S.dock.querySelector('#rv-dock-menu');
        if (menu) menu.hidden = !dockMenuOpen;
        return;
      }
      if (t && t.closest && t.closest('#rv-dock-close')) {
        try { setDockHidden(true); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('#rv-sub-list')) {
        dockMenuOpen = false;
        const menu = S.dock.querySelector('#rv-dock-menu');
        if (menu) menu.hidden = true;
        try { S.hooks.rvSubToggle && S.hooks.rvSubToggle(); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('#rv-reader-btn')) {
        try { S.hooks.rvReaderToggle && S.hooks.rvReaderToggle(); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('#rv-dock-livecap')) {
        try { S.hooks.liveCapToggleFromDock && S.hooks.liveCapToggleFromDock(); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('#rv-para-export')) {
        dockMenuOpen = false;
        const menu = S.dock.querySelector('#rv-dock-menu');
        if (menu) menu.hidden = true;
        try { S.hooks.paraExportZh && S.hooks.paraExportZh(); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('#rv-para-export-html')) {
        dockMenuOpen = false;
        const menu = S.dock.querySelector('#rv-dock-menu');
        if (menu) menu.hidden = true;
        try { S.hooks.paraExportZh && S.hooks.paraExportZh('html'); } catch (_) {}
        return;
      }
      if (t && t.closest && t.closest('.rv-dock-btn')) {
        try { S.hooks.paraToggle && S.hooks.paraToggle(); } catch (_) {}
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
      } catch (_) {}
    });
    S.shadow.appendChild(S.dock);
    }

  S.hlTip = document.createElement('div');
  S.hlTip.className = 'rv-hl-tip';
  S.hlTip.setAttribute('role', 'tooltip');
  S.hlTip.addEventListener('mouseenter', function () {
    if (S.hlTipTimer) { clearTimeout(S.hlTipTimer); S.hlTipTimer = null; }
  });
  S.hlTip.addEventListener('mouseleave', function () {
    S.hooks.hlTipHideSoon && S.hooks.hlTipHideSoon();
  });
  S.hlTip.addEventListener('click', function (e) {
    const sp = e.target && e.target.closest ? e.target.closest('.rv-hl-tip-speak') : null;
    if (sp) {
      e.preventDefault();
      e.stopPropagation();
      const w = sp.getAttribute('data-w') || '';
      if (w) S.hooks.speakText && S.hooks.speakText(w);
      return;
    }
    const openBtn = e.target && e.target.closest ? e.target.closest('.rv-hl-tip-open') : null;
    if (openBtn) {
      e.preventDefault();
      e.stopPropagation();
      const w = openBtn.getAttribute('data-w') || '';
      const rc = S.hlTip.getBoundingClientRect();
      S.hlTip.classList.remove('rv-show');
      if (w && S.hooks.lookupAndShow) S.hooks.lookupAndShow(w, '', rc, 'word').catch(function () {});
      return;
    }
    const mastBtn = e.target && e.target.closest ? e.target.closest('.rv-hl-tip-master') : null;
    if (mastBtn) {
      e.preventDefault();
      e.stopPropagation();
      const w = mastBtn.getAttribute('data-w') || '';
      if (!w) return;
      mastBtn.textContent = '✓ 已熟';
      try {
        chrome.runtime.sendMessage({ type: 'MARK_WORD_MASTERED', word: w }).catch(() => {});
      } catch (_) {}
      setTimeout(function () { if (S.hlTip) S.hlTip.classList.remove('rv-show'); }, 350);
    }
  });
  S.shadow.appendChild(S.hlTip);

  S.hooks.wireActionDelegation && S.hooks.wireActionDelegation();
  S.hooks.wireBubbleDrag && S.hooks.wireBubbleDrag(); // 1.7 气泡可拖动：按住标题行拖动整个气泡

  // 1.8 深色模式：初始化即按系统主题挂 .rv-dark，并监听系统切换实时跟随
  applyThemeClass();
  watchSystemTheme();

  // 全屏适配（mountHost 在模块作用域，见上方）：进全屏挂进 fullscreenElement，退出搬回；并同步隐藏/恢复底部悬浮栏
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  mountHost();
  syncDockVisibility();
  window.__rvHost = S.host;
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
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
  if (!S.bubble) return;
  const fs = Math.max(12, Math.min(22, Number(settings.fontSize) || 15));
  S.bubble.style.setProperty('--rv-fs', `${fs}px`);
  S.bubble.style.fontSize = `${fs}px`;
}

/**
 * 气泡是 position:fixed → 坐标必须用视口坐标（rect.left/top）
 * 不能加 scrollX/Y（加了会滚出屏幕，表现为「双击没反应」）
 */
function positionBubble(rect) {
  if (!S.bubble) return;
  // 全屏/被站点重渲染摘掉时先校正 host 挂载点，再量尺寸（挂载点不对量出来是 0×0）
  mountHost();
  // 防抖时间只在「真正弹出」时刷新：异步回填（FIND_WORD/句译/义项展开）会重定位，
  // 若每次都刷新 justShownAt，点空白隐藏会被 300ms 防抖无限续期——表现为点不掉。
  const wasShown = S.bubble.classList.contains('rv-show');
  if (!S.bubbleHidden) {
    S.bubble.classList.add('rv-show');
    if (!wasShown) S.justShownAt = Date.now();
  }
  S.bubble.style.visibility = 'hidden';
  const bw = S.bubble.offsetWidth || 240;
  const bh = S.bubble.offsetHeight || 120;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // Preserve user-dragged position across async re-renders (clamped to viewport)
  if (S.bubbleDraggedPos) {
    const dx = Math.min(Math.max(S.bubbleDraggedPos.left, 8), Math.max(8, vw - bw - 8));
    const dy = Math.min(Math.max(S.bubbleDraggedPos.top, 8), Math.max(8, vh - bh - 8));
    S.bubble.style.left = Math.round(dx) + 'px';
    S.bubble.style.top = Math.round(dy) + 'px';
    S.bubble.style.visibility = 'visible';
    return;
  }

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
  S.bubble.style.left = Math.round(x) + 'px';
  S.bubble.style.top = Math.round(y) + 'px';
  S.bubble.style.visibility = 'visible';
  if (typeof S.scrollHideTimer !== 'undefined' && S.scrollHideTimer) {
    clearTimeout(S.scrollHideTimer);
    S.scrollHideTimer = null;
  }
}

function hideBubble() {
  // 气泡隐藏 = 朗读终止（音频不脱离气泡成孤儿）
  if (S.hooks.ttsActive && S.hooks.ttsActive()) {
      S.hooks.ttsStop && S.hooks.ttsStop();
    }
  const resumeCap = !!(S.current && S.current.fromCaption && S.wasPlayingBeforeLookup && settings.autoResumeVideo !== false);
  S.wasPlayingBeforeLookup = false;
  if (!S.bubble) return;
  S.bubblePinned = false;
  S.bubbleDraggedPos = null;
  S.bubbleHidden = true;
  S.bubble.classList.remove('rv-show');
  S.current = null;
  if (resumeCap) {
    try {
      const v = (S.hooks.findPlayableVideo && S.hooks.findPlayableVideo());
      if (v && v.paused && typeof v.play === 'function') {
        const p = v.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (_) {}
  }
  try { S.hooks.liveCapOnBubbleHide && S.hooks.liveCapOnBubbleHide(); } catch (_) {}
  if (typeof S.hooks.syncDebug === 'function') S.hooks.syncDebug();
}

function updateDock() {
  if (!S.dock) return;
  S.dock.innerHTML =
    `<span class="rv-dock-star">★</span><span class="rv-dock-count">今日 ${S.todayCount}</span>` +
    `<span class="rv-dock-btn${S.paraState && S.paraState.on ? ' rv-on' : ''}" id="rv-para-btn" title="段落对照阅读：在每个可见段落下方显示中文翻译">段</span>` +
    `<span class="rv-dock-btn${S.rvReader && S.rvReader.open ? ' rv-on' : ''}" id="rv-reader-btn" title="纯净精读模式：提取文章正文，支持字号/主题/段落对照">精读</span>` +
    ((S.ytSub && S.ytSub.site || S.liveCap && S.liveCap.active || (typeof document !== 'undefined' && document.querySelector && document.querySelector('video')))
      ? `<span class="rv-dock-btn${S.liveCap && S.liveCap.active ? ' rv-on' : ''}" id="rv-dock-livecap" title="开/关实时语音双语字幕（Whisper / Deepgram）">词幕</span>`
      : '') +
    `<span class="rv-dock-btn" id="rv-dock-more" title="更多工具（导出 / 字幕列表 / 隐藏）">⋮</span>` +
    `<div class="rv-dock-menu" id="rv-dock-menu" hidden>` +
      `<button type="button" class="rv-dock-menu-item" id="rv-para-export" title="导出本页段落双语对照（Markdown，含缓存中的已译段）"><span>导出双语</span><span>MD</span></button>` +
      `<button type="button" class="rv-dock-menu-item" id="rv-para-export-html" title="导出本页段落双语对照（HTML，打印/分享友好，含缓存中的已译段）"><span>导出打印</span><span>HTML</span></button>` +
      `<button type="button" class="rv-dock-menu-item" id="rv-sub-list" title="字幕逐句列表：右侧浮层逐句列出当前字幕，点句跳转、★ 收句"><span>字幕逐句列表</span><span>列</span></button>` +
      `<button type="button" class="rv-dock-menu-item" id="rv-dock-close" aria-label="关闭底部悬浮栏" title="隐藏底部悬浮栏（可在扩展弹窗重新开启）"><span>隐藏底部悬浮栏</span><span>×</span></button>` +
    `</div>`;
  S.hooks.syncParaBtnState && S.hooks.syncParaBtnState();
  S.hooks.rvSubBtnState && S.hooks.rvSubBtnState();
  S.hooks.rvReaderBtnState && S.hooks.rvReaderBtnState();
  syncDockVisibility();
}

function setStatus(msg, isError = false) {
  const el = S.shadow && S.shadow.getElementById('rv-status');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'rv-status rv-error' : 'rv-status';
}

function renderBubble(payload) {
  try {
    S.hooks.renderBubbleInner && S.hooks.renderBubbleInner(payload);
  } catch (_) {
    // 气泡渲染失败不抛给全局
  }
}

export {
  CSS,
  getFullscreenElement,
  isFullscreenActive,
  syncDockVisibility,
  setDockHidden,
  mountHost,
  systemPrefersDark,
  applyThemeClass,
  watchSystemTheme,
  ensureUi,
  escapeHtml,
  escapeAttr,
  safeHandler,
  applyFontSize,
  positionBubble,
  hideBubble,
  updateDock,
  setStatus,
  renderBubble,
};
export function fromUi(target) {
  // 闭式 shadow root 下，文档层监听器拿到的事件 target 就是 host，
  // 但 composedPath() 会返回空数组（shadow 内部路径对外不可见），
  // 所以这里必须直接比较 target === host，不能用 path.indexOf(host)。
  return !!S.host && target === S.host;
}
