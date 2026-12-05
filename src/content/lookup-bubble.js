import { S, settings, PREFETCH_MAX, ctxAlive, isInvalidContext, hintError } from './site-gate.js';
import { detectContentDomain, isTwitchSite, ensureSlangDict, lookupSlangSync, isXSite, ytIsWatch } from './adapters.js';
import { ensureHotDict, hasSyncLocalDict, localDictHit, lemmaCandidates } from './lemma.js';
import { escapeHtml, escapeAttr, ensureUi, applyFontSize, positionBubble, setStatus, hideBubble, renderBubble, updateDock } from './ui-shell.js';
import { shieldAbbreviations, unshieldAbbreviations } from './hit-test.js';

const FINANCE_CTX_RE = /\b(fed|fomc|rate|rates|yield|yields|bond|bonds|stock|stocks|market|markets|inflation|tariff|tariffs|gdp|bank|banks|treasury|earnings|revenue|fund|funds|debt|ipo|dividend|equity|hedge|rally|surge|plunge|oil|crude|dollar|cpi|etf|sec|ecb|boj|recession|liquidity|spread)\b/i;
const FINANCE_ZH_RE = /(金融|经济|市场|股|债|利率|收益|通胀|贸易|价格|资金|投资|涨幅|暴跌|央行|汇率|税|财|期货|对冲|做空|做多|流动性|基点)/;

/**
 * Zero-cost offline context sense ranker (0ms, no LLM needed):
 * Uses collocation match in sentence -> local syntactic POS cues -> domain/finance keywords
 * to pick and highlight the most relevant sense immediately for free users.
 */
function inferOfflineContextSense(head, sentence, result, domain) {
  try {
    if (!head || !sentence || !result) return null;
    const s = String(sentence).replace(/\s+/g, ' ').trim();
    const sLow = s.toLowerCase();
    // 1. Direct collocation hit inside the sentence (highest confidence)
    if (Array.isArray(result.colloc) && result.colloc.length) {
      for (let i = 0; i < result.colloc.length; i++) {
        const pair = result.colloc[i];
        if (!pair || !pair[0] || !pair[1]) continue;
        const colEn = String(pair[0]).trim();
        if (colEn.length >= 4 && sLow.includes(colEn.toLowerCase())) {
          return { meaning: `${colEn}：${String(pair[1]).trim()}`, offline: true, kind: '搭配' };
        }
      }
    }
    const senses = Array.isArray(result.senses) ? result.senses.filter(Boolean) : [];
    if (senses.length < 2) return null;
    // 2. Infer likely POS from surrounding words in the sentence
    const tokens = sLow.match(/[a-z][a-z'-]*/g) || [];
    const hLow = String(head).toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
    let idx = tokens.indexOf(hLow);
    if (idx < 0) {
      const cands = lemmaCandidates(hLow);
      for (let i = 0; i < tokens.length && idx < 0; i++) {
        if (cands.indexOf(tokens[i]) !== -1) idx = i;
      }
    }
    const prev = idx > 0 ? tokens[idx - 1] : '';
    const next = (idx >= 0 && idx + 1 < tokens.length) ? tokens[idx + 1] : '';
    let wantPos = '';
    if (prev === 'to' || /^(will|would|can|could|should|must|may|might|did|does|do|not|never|dont|don't|didn't|won't)$/.test(prev)) {
      wantPos = 'v';
    } else if (/^(a|an|the|this|that|these|those|my|your|his|her|its|our|their|every|each|some|any|no)$/.test(prev)) {
      wantPos = /^(of|in|on|at|to|for|with|by|from|that|which|who|and|or|is|are|was|were|has|have|had|will|would)$/.test(next) || !next ? 'n' : 'adj';
    } else if (/^(very|more|most|quite|rather|too|so|extremely|highly|fairly|pretty|somewhat|less|least|became|become|remain|remained|seem|seemed|feel|felt)$/.test(prev)) {
      wantPos = 'adj';
    } else if (/^(of|in|on|at|for|with|by|from|into|over|under|between|against|during)$/.test(prev)) {
      wantPos = 'n';
    } else if (/(?:ed|ing)$/.test(hLow) && /^(is|are|was|were|been|being|has|have|had)$/.test(prev)) {
      wantPos = 'v';
    }
    const isFinCtx = domain === 'news' || FINANCE_CTX_RE.test(s);
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < senses.length; i++) {
      const st = String(senses[i] || '').trim();
      if (!st) continue;
      let sc = 0;
      if (wantPos === 'v' && /^(?:v\.|vt\.|vi\.)/i.test(st)) sc += 3;
      else if (wantPos === 'n' && /^n\./i.test(st)) sc += 3;
      else if (wantPos === 'adj' && /^(?:adj\.|a\.)/i.test(st)) sc += 3;
      else if (wantPos === 'adv' && /^adv\./i.test(st)) sc += 3;
      if (isFinCtx && FINANCE_ZH_RE.test(st)) sc += 2;
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore >= 2) {
      return { meaning: String(senses[bestIdx]).trim(), offline: true, kind: '语境' };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function buildPhoneticRowHtml(phonetic, isWordMode) {
  const raw = String(phonetic || '').trim();
  if (!raw) return '';
  if (!isWordMode) return `<p class="rv-phonetic">${escapeHtml(raw)}</p>`;
  const ukM = /英\s*([^·]+)/.exec(raw);
  const usM = /美\s*([^·]+)/.exec(raw);
  const lemM = /原形\s*([^·]+)/.exec(raw);
  if (ukM || usM) {
    const parts = [];
    if (ukM) parts.push(`<button type="button" class="rv-ph-btn" id="rv-speak-uk" title="播放英式发音">英 ${escapeHtml(ukM[1].trim())} 🔊</button>`);
    if (usM) parts.push(`<button type="button" class="rv-ph-btn" id="rv-speak-us" title="播放美式发音">美 ${escapeHtml(usM[1].trim())} 🔊</button>`);
    if (lemM) parts.push(`<span>原形 ${escapeHtml(lemM[1].trim())}</span>`);
    return `<div class="rv-phonetic">${parts.join('')}</div>`;
  }
  const cleanPh = raw.replace(/\s*·\s*原形\s+.*$/, '').trim();
  return `<div class="rv-phonetic">` +
    (cleanPh ? `<button type="button" class="rv-ph-btn" id="rv-speak-us" title="播放美式发音">美 ${escapeHtml(cleanPh)} 🔊</button>` : '') +
    `<button type="button" class="rv-ph-btn" id="rv-speak-uk" title="播放英式发音">英 🔊</button>` +
    (lemM ? `<span>原形 ${escapeHtml(lemM[1].trim())}</span>` : '') +
    `</div>`;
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
  if (S.current) S.current.rect = payload.rect; // 义项展开/收起后需按原锚点重新定位

  // Extract finance.json plain-language callout + CEFR / Oxford level badges
  let finPlain = r.plain ? String(r.plain).trim() : '';
  const rawSenses = Array.isArray(r.senses) ? r.senses.slice() : [];
  const dispSenses = [];
  for (let si = 0; si < rawSenses.length; si++) {
    const st = String(rawSenses[si] || '').trim();
    if (!finPlain && /^白话[：:]/.test(st)) {
      finPlain = st.replace(/^白话[：:]\s*/, '').trim();
    } else if (st) {
      dispSenses.push(st);
    }
  }
  const freqStr = String(r.freq || '');
  let cefrTag = r.cefr || r.level || '';
  if (!cefrTag && freqStr) {
    const rm = /#(\d+)/.exec(freqStr);
    if (rm) {
      const rk = Number(rm[1]);
      cefrTag = rk <= 1000 ? 'CEFR A1-A2' : rk <= 3000 ? 'CEFR B1' : rk <= 7000 ? 'CEFR B2' : rk <= 15000 ? 'CEFR C1' : 'CEFR C2';
    }
  }
  const isOxford = !!(r.oxford || /牛津\s*3000/i.test(freqStr));
  const badgesHtml = (r.freq || cefrTag || isOxford)
    ? `<div class="rv-badges">${cefrTag ? `<span class="rv-cefr">${escapeHtml(String(cefrTag))}</span>` : ''}${isOxford ? '<span class="rv-ox">Oxford 3000</span>' : ''}${r.freq ? `<span class="rv-freq">${escapeHtml(r.freq)}</span>` : ''}</div>`
    : '';
  const finPlainHtml = finPlain
    ? `<p class="rv-fin-plain"><span class="rv-fin-tag">金融白话</span>${escapeHtml(finPlain)}</p>`
    : '';

  // 「本句义」与选义项只在单词模式生效；无 LLM 时用 0ms 本地语境消歧兜底
  const isWordMode = !isSel && (!payload.mode || payload.mode === 'word');
  let ctxDisplay = (isWordMode && S.current && S.current.ctxSense) ? { meaning: S.current.ctxSense, offline: false, kind: '本句' } : null;
  if (!ctxDisplay && isWordMode && payload.sentence && payload.sentence !== head) {
    if (S.current && S.current.offlineCtxSense === undefined) {
      S.current.offlineCtxSense = inferOfflineContextSense(head, payload.sentence, r, detectContentDomain());
    }
    if (S.current && S.current.offlineCtxSense) ctxDisplay = S.current.offlineCtxSense;
  }
  const ctxHtml = ctxDisplay
    ? `<p class="rv-ctx" id="rv-ctx-line"><span class="rv-ctx-t">${escapeHtml(ctxDisplay.kind || '本句')}</span>${escapeHtml(ctxDisplay.meaning)}${ctxDisplay.offline ? '<span class="rv-ctx-tag-off">· 离线消歧</span>' : ''}</p>`
    : '';
  const sensesHtml = (collapsed) => `
    <div class="rv-senses${collapsed ? ' rv-collapsed' : ''}" id="rv-senses">${dispSenses.map((s, i) => `<p class="rv-sense"><span class="rv-sense-no">${i + 1}</span>${escapeHtml(s)}</p>`).join('')}</div>`;
  const sensesBlock = dispSenses.length > 1
    ? (dispSenses.length > 3
      ? sensesHtml(true) + `<button class="rv-more" id="rv-expand">展开全部 ${dispSenses.length} 条义项</button>`
      : sensesHtml(false))
    : '';
  const hideSelLoadingMeaning = isSel && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.connect === 'function' && !r.meaning;
  const meaningBlock = !(dispSenses.length > 1) && !hideSelLoadingMeaning
    ? `<p class="rv-meaning" id="rv-meaning">${r.meaning ? escapeHtml(r.meaning) : '<span class="rv-loading">查询中</span>'}</p>`
    : '';
  const synParts = [];
  if (r.syn && r.syn.length) synParts.push('同义 ' + r.syn.map((s) => escapeHtml(s)).join('、'));
  if (r.ant && r.ant.length) synParts.push('反义 ' + r.ant.map((s) => escapeHtml(s)).join('、'));
  const synLine = synParts.length
    ? `<p class="rv-syn"><span class="rv-syn-t">同反</span>${synParts.join(' ｜ ')}</p>`
    : '';
  const srcBadge = sourceBadge(r.source);
  const srcLine = (r.source && r.meaning && r.meaning !== '查询中…')
    ? `<p class="rv-srcline">来源 ${escapeHtml(srcBadge)}${S.current && S.current.elapsedMs != null ? ' · ' + S.current.elapsedMs + 'ms' : ''}</p>`
    : '';

  // Progressive 2-tier details drawer: keeps first paint crisp (<=240px) while making all deep info 1-click / E-key accessible
  const detailTags = [];
  const inflectHtml = (r.inflect && r.inflect.length > 1)
    ? (detailTags.push('词形'), `<p class="rv-inflect"><span class="rv-inflect-t">词形</span>${r.inflect.map((f) => escapeHtml(f)).join(' · ')}</p>`)
    : '';
  const defEnHtml = r.defEn
    ? (detailTags.push('英释'), `<p class="rv-meta">${r.pos ? `<span class="rv-pos">${escapeHtml(r.pos)}</span>` : ''}${escapeHtml(r.defEn)}</p>`)
    : '';
  const entityHtml = r.entity
    ? (detailTags.push('专名'), `<p class="rv-entity">${escapeHtml(r.entity)}</p>`)
    : '';
  if (synLine) detailTags.push('同反');
  const collocHtml = (Array.isArray(r.colloc) && r.colloc.length)
    ? (detailTags.push(`搭配${r.colloc.length}`), `<div class="rv-colloc"><span class="rv-colloc-t">搭配</span>${r.colloc.filter((p) => p && p[0] != null).map((p) => `<span class="rv-colloc-p">${escapeHtml(p[0])}<i>${escapeHtml(p[1])}</i></span>`).join('')}</div>`)
    : '';
  const etymHtml = r.etym
    ? (detailTags.push('词源'), `<p class="rv-etym"><span class="rv-etym-t">词源</span>${escapeHtml(r.etym)}</p>`)
    : '';
  const exampleHtml = r.example
    ? (detailTags.push('例句'), `<div class="rv-example">
        <div class="rv-sentence-head">
          <p class="rv-example-en">${escapeHtml(r.example.s)}</p>
          <button type="button" class="rv-mini-speak" id="rv-speak-ex" title="朗读例句">🔊</button>
        </div>
        ${r.example.s2 ? `<p class="rv-example-en">${escapeHtml(r.example.s2)}</p>` : ''}
        ${r.example.zh ? `<p class="rv-example-zh">${escapeHtml(r.example.zh)}</p>` : ''}
        <p class="rv-example-src">${r.example.ym ? `你在 ${escapeHtml(r.example.ym)}《${escapeHtml(r.example.t)}》读过` : `常见用法${r.senses && r.senses.length > 1 ? ' · 第一义项' : ''}`}</p>
      </div>`)
    : '';
  const detailsInner = `${inflectHtml}${defEnHtml}${entityHtml}${synLine}${collocHtml}${etymHtml}${exampleHtml}`;
  const detailsOpen = !!S.detailsExpanded && !compact;
  const detailsBlock = detailsInner
    ? `<button type="button" class="rv-details-toggle" id="rv-details-toggle" aria-expanded="${detailsOpen ? 'true' : 'false'}"><span>${detailsOpen ? '▴ 收起详情' : '▾ 详情'} · ${escapeHtml(detailTags.slice(0, 4).join(' / '))}</span><span style="opacity:0.65">E</span></button>` +
      `<div class="rv-details-body" id="rv-details-body"${detailsOpen ? '' : ' hidden'}>${detailsInner}</div>`
    : '';

  // 视频学英语三件套按钮（1.6 R3）
  const ytActionsHtml = (isWordMode && S.current && S.current.fromCaption)
    ? '<button class="rv-btn" id="rv-replay" title="跳回本句字幕开头重播（起点 ' + escapeAttr((S.hooks.ytLineStartClock ? S.hooks.ytLineStartClock() : '')) + '）">↺ 本句重播</button>' +
      ((S.ytSub && S.ytSub.on && S.current.captionLine && S.ytSub && S.ytSub.cache.get(S.current.captionLine))
        ? '<button class="rv-btn" id="rv-save-sent" title="把本句英文+中文收进生词本（句子卡，起点 ' + escapeAttr((S.hooks.ytLineStartClock ? S.hooks.ytLineStartClock() : '')) + '）">★ 收句</button>'
        : '') +
      '<button class="rv-btn" id="rv-spoken-notes" title="AI 拆解口语连读/弱读/短语动词/俚语">口语拆解</button>'
    : '';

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
    ? `<button class="rv-btn" id="rv-ai"${S.current && S.current.aiBusy ? ' disabled' : ''} title="${escapeAttr(aiTitle)}">${S.current && S.current.aiBusy ? 'AI 补查中…' : 'AI 补查'}</button>`
    : '';

  S.bubble.innerHTML = `
    <div class="rv-word-row">
      <p class="${wordClass}">${escapeHtml(preview)}</p>
      <div class="rv-head-actions">
        <button class="rv-speak-btn${ttsActive() ? ' rv-speaking' : ''}" id="rv-speak" title="朗读 (A)" aria-label="朗读">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>
        </button>
        <button class="rv-icon-btn${S.bubblePinned ? ' rv-on' : ''}" id="rv-pin" title="${S.bubblePinned ? '取消固定 (Shift+P)' : '固定气泡（滚动/点击不自动关闭）'}" aria-label="固定气泡">📌</button>
        <button class="rv-icon-btn" id="rv-close" title="关闭气泡 (Esc)" aria-label="关闭气泡">×</button>
      </div>
    </div>
    ${badgesHtml}
    ${isSel ? `<p class="rv-status">已选 ${String(head).split(/\s+/).filter(Boolean).length} 词 · ${String(head).length} 字符</p>` : ''}
    ${buildPhoneticRowHtml(r.phonetic, isWordMode)}
    ${r.pos && !r.defEn ? `<p class="rv-meta"><span class="rv-pos">${escapeHtml(r.pos)}</span></p>` : ''}
    ${meaningBlock}
    ${finPlainHtml}
    ${ctxHtml}
    <div id="rv-phrase-snap-box">${(isWordMode && S.current && S.current.phraseSnap)
      ? `<div class="rv-phrase-snap"><span class="rv-phrase-snap-tag">短语匹配</span><span><b>${escapeHtml(S.current.phraseSnap.phrase)}</b>：${escapeHtml(S.current.phraseSnap.result.meaning || '')}</span><button type="button" class="rv-phrase-snap-btn" id="rv-phrase-snap-use">切换短语 (P)</button></div>`
      : ''}</div>
    ${sensesBlock}
    ${detailsBlock}
    ${payload.sentence && (payload.sentence !== head || payload.mode === 'selection') ? `
      <div class="rv-sentence-box">
        <div class="rv-sentence-head">
          <p class="rv-sentence-en" id="rv-sentence-en"${payload.mode === 'selection' && S.selEnHidden ? ' style="display:none"' : ''}>${escapeHtml(payload.sentence)}</p>
          <button type="button" class="rv-mini-speak" id="rv-speak-sent" title="朗读本句 (Shift+A)">🔊</button>
        </div>
        <p class="rv-sentence-zh" id="rv-sentence-zh"></p>
        ${payload.mode === 'selection' ? `<button class="rv-more" id="rv-toggle-en">${S.selEnHidden ? '显示原文' : '隐藏原文'}</button>` : ''}
      </div>` : ''}
    <div id="rv-syntax-box"></div>
    <div id="rv-picker"></div>
    <div class="rv-actions">
      <button class="rv-btn rv-star ${payload.alreadySaved ? 'rv-saved' : 'rv-primary'}" id="rv-save">★ ${payload.alreadySaved ? '已藏' : (isSel ? '收句' : '收藏')}</button>
      <button class="rv-btn" id="rv-copy">复制</button>
      ${aiBtnHtml}
      ${ytActionsHtml}
      ${payload.sentence && payload.sentence !== head ? '<button class="rv-btn" id="rv-sent">整句翻译</button>' : ''}
      ${(isSel || (payload.sentence && payload.sentence !== head)) ? '<button class="rv-btn" id="rv-syntax" title="AI 长难句句法结构拆解">句法</button>' : ''}
      ${r.source && r.meaning && r.meaning !== '查询中…' ? '<button class="rv-btn" id="rv-report" title="词典释义有误？点此反馈">报错</button>' : ''}
      ${settings.hotkeysHint ? '<span class="rv-hint">S藏 · A读 · T译 · E详 · Esc关</span>' : ''}
    </div>
    ${srcLine}
    <p class="rv-status" id="rv-status"></p>
  `;

  positionBubble(payload.rect);
  if (isSel && payload.sentence && (!S.current || !S.current.sentAutoStarted)) {
    if (S.current) S.current.sentAutoStarted = true;
    runSentenceTranslation(payload.sentence);
  }
  if (typeof S.hooks.syncDebug === 'function') S.hooks.syncDebug();
}

/** 从指针/点击事件里识别动作按钮（按钮随渲染重建，委托到气泡容器上永不丢监听） */
function actionFromEvent(e) {
  const path = e.composedPath ? e.composedPath() : [];
  for (let i = 0; i < path.length; i++) {
    const n = path[i];
    if (n && n.id && (
      n.id === 'rv-save' || n.id === 'rv-copy' || n.id === 'rv-sent' || n.id === 'rv-speak' ||
      n.id === 'rv-speak-uk' || n.id === 'rv-speak-us' || n.id === 'rv-speak-sent' || n.id === 'rv-speak-ex' ||
      n.id === 'rv-details-toggle' ||
      n.id === 'rv-pin' || n.id === 'rv-close' ||
      n.id === 'rv-report' || n.id === 'rv-expand' ||
      n.id === 'rv-replay' || n.id === 'rv-save-sent' || n.id === 'rv-spoken-notes' || // 视频三件套 + 口语拆解
      n.id === 'rv-ai' || n.id === 'rv-toggle-en' || n.id === 'rv-syntax' || // R10：AI 补查 / 选区原文显隐 / 句法拆解
      n.id === 'rv-phrase-snap-use' || // 上下文短语吸附切换
      n.id.indexOf('rv-pick') === 0
    )) return n.id;
  }
  return null;
}

// 来源徽章（④）：result.source → 可读标签
const SOURCE_LABEL = {
  'ecdict': '本地词典', 'ecdict-full': '本地词典·全量', 'personal': '个人词库',
  'vocab': '生词本', 'entity': '专名库', 'finance': '财经表', 'slang': '俚语/缩写',
  'google': '谷歌', 'clients5': '谷歌直连', 'edge': '微软翻译', 'chrome-ai': '本地神经译', 'mymemory': 'MyMemory', 'llm': 'AI模型',
};
function sourceBadge(src) {
  if (!src) return '';
  return String(src).split('+').map(function (s) {
    return Object.prototype.hasOwnProperty.call(SOURCE_LABEL, s) ? SOURCE_LABEL[s] : s;
  }).join('+');
}

/** 收藏选义项（③）：多义词点 ★ 先弹义项选择，选中即存（本句义优先推荐） */
function showSensePicker() {
  const r = (S.current && S.current.result) || {};
  const holder = S.shadow.getElementById('rv-picker');
  if (!holder || holder.childElementCount) return;
  const opts = [];
  if (S.current.ctxSense) opts.push({ id: 'rv-pick-ctx', label: '本句义：' + S.current.ctxSense, rec: true });
  else if (S.current.offlineCtxSense && S.current.offlineCtxSense.meaning) {
    opts.push({ id: 'rv-pick-ctx', label: '本句推测：' + S.current.offlineCtxSense.meaning, rec: true });
  }
  (r.senses || []).slice(0, 6).forEach(function (s, i) {
    opts.push({ id: 'rv-pick-' + i, label: s });
  });
  opts.push({ id: 'rv-pick-all', label: '全部义项（' + String(r.meaning || '').slice(0, 40) + '…）' });
  holder.innerHTML = '<div class="rv-picker">' +
    '<p class="rv-picker-t">收藏哪条释义？（按 1-' + Math.min(6, opts.length) + ' 或 Enter 快选）</p>' +
    opts.map(function (o, idx) {
      return `<button class="rv-btn rv-pick${o.rec ? ' rv-pick-rec' : ''}" id="${escapeAttr(o.id)}"><span style="opacity:0.55;margin-right:4px">${idx + 1}.</span>${escapeHtml(o.label)}</button>`;
    }).join('') +
    '</div>';
  // 选择列表把气泡撑高后按原锚点重定位（1.5.2）：朝单词方向长，不朝屏幕外长
  if (S.current && S.current.rect) positionBubble(S.current.rect);
}

/** 「本句义」异步拉取（②）：首答渲染后发 CONTEXT_SENSE，返回后插入高亮行。失败静默。 */
async function fetchContextSense(seq, head, sentence) {
  const r = S.current && S.current.result;
  if (!r || !r.senses || r.senses.length < 2 || !sentence || !settings.enableLLM) return;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'CONTEXT_SENSE',
      word: head,
      sentence: sentence,
      senses: r.senses,
      domain: detectContentDomain(),
    }).catch(() => null);
    if (seq !== S.lookupSeq || !res || !res.ok || !res.meaning) return;
    if (!S.current || S.current.head !== head) return;
    S.current.ctxSense = res.meaning;
    const existingCtx = S.shadow.getElementById('rv-ctx-line');
    if (existingCtx) {
      existingCtx.innerHTML = `<span class="rv-ctx-t">本句</span>${escapeHtml(res.meaning)}`;
      if (S.current.rect) positionBubble(S.current.rect);
    } else {
      const box = S.shadow.getElementById('rv-senses');
      if (box) {
        box.insertAdjacentHTML('beforebegin',
          `<p class="rv-ctx" id="rv-ctx-line"><span class="rv-ctx-t">本句</span>${escapeHtml(res.meaning)}</p>`);
        if (S.current.rect) positionBubble(S.current.rect);
      }
    }
  } catch (_) {}
}

function runAction(id) {
  if (!S.current || !S.bubble) return;
  if (id === 'rv-save') {
    // 选义项收藏（③）：多义词先弹选择器（本句义推荐置顶），单词/长选区直接存
    const r0 = S.current.result || {};
    const headText0 = String(S.current.head || '');
    const isLong0 = headText0.split(/\s+/).length > 6 || headText0.length > 60;
    if (!isLong0 && r0.senses && r0.senses.length > 1) {
      showSensePicker();
      setStatus('选择要收藏的义项');
    } else {
      saveCurrent(null, S.shadow.getElementById('rv-save'));
    }
  } else if (id === 'rv-copy') {
    const text = `${S.current.head} ${(S.current.result && S.current.result.meaning) || ''}`.trim();
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        () => setStatus('已复制'),
        () => setStatus('复制失败', true)
      );
    } else {
      let copied = false;
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch (_) {}
      setStatus(copied ? '已复制' : '当前页面不支持剪贴板复制', !copied);
    }
  } else if (id === 'rv-sent') {
    runSentenceTranslation(S.current.sentence, { context: getSurroundingSentenceContext(S.current.sentence) });
  } else if (id === 'rv-speak') {
    speakText(S.current.head);
  } else if (id === 'rv-speak-uk') {
    speakText(S.current.head, { accent: 'uk', forceRestart: true });
  } else if (id === 'rv-speak-us') {
    speakText(S.current.head, { accent: 'us', forceRestart: true });
  } else if (id === 'rv-speak-sent') {
    const sText = (S.current && S.current.sentence) || '';
    if (sText) speakText(sText, { forceRestart: true });
  } else if (id === 'rv-speak-ex') {
    const exText = (S.current && S.current.result && S.current.result.example && S.current.result.example.s) || '';
    if (exText) speakText(exText, { forceRestart: true });
  } else if (id === 'rv-details-toggle') {
    S.detailsExpanded = !S.detailsExpanded;
    const body = S.shadow.getElementById('rv-details-body');
    const tgl = S.shadow.getElementById('rv-details-toggle');
    if (body) body.hidden = !S.detailsExpanded;
    if (tgl) {
      tgl.setAttribute('aria-expanded', S.detailsExpanded ? 'true' : 'false');
      const sp = tgl.querySelector('span');
      if (sp) sp.textContent = S.detailsExpanded ? sp.textContent.replace(/^▾ 详情/, '▴ 收起详情') : sp.textContent.replace(/^▴ 收起详情/, '▾ 详情');
    }
    if (S.current.rect) positionBubble(S.current.rect);
  } else if (id === 'rv-pin') {
    S.bubblePinned = !S.bubblePinned;
    const pinBtn = S.shadow.getElementById('rv-pin');
    if (pinBtn) {
      pinBtn.classList.toggle('rv-on', S.bubblePinned);
      pinBtn.title = S.bubblePinned ? '取消固定' : '固定气泡（滚动/点击不自动关闭）';
    }
    setStatus(S.bubblePinned ? '气泡已固定（点 × 或 Esc 关闭）' : '已取消固定');
  } else if (id === 'rv-close') {
    S.bubblePinned = false;
    hideBubble();
  } else if (id === 'rv-expand') {
    // 义项折叠切换（1.4.34）：展开后按原锚点重新定位，避免气泡长高后盖住选区
    const box = S.shadow.getElementById('rv-senses');
    const btn = S.shadow.getElementById('rv-expand');
    if (box && btn) {
      const collapsed = box.classList.toggle('rv-collapsed');
      const total = (S.current.result && S.current.result.senses && S.current.result.senses.length) || 0;
      btn.textContent = collapsed ? `展开全部 ${total} 条义项` : '收起义项';
      if (S.current.rect) positionBubble(S.current.rect);
    }
  } else if (id === 'rv-report') {
    // 词典纠错反馈（任务7）：写入 SW 待审队列，后续走 overrides 批量修正
    const r2 = S.current.result || {};
    const report = () => {
      try {
        chrome.runtime.sendMessage({
          type: 'REPORT_DICT_ERROR',
          entry: {
            word: S.current.head,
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
    runAiExplain(S.shadow.getElementById('rv-ai'));
  } else if (id === 'rv-syntax') {
    runSyntaxBreakdown(S.shadow.getElementById('rv-syntax'));
  } else if (id === 'rv-toggle-en') {
    // R10 选区气泡对照：隐藏/显示英文原文（会话内记忆，不持久化）
    S.selEnHidden = !S.selEnHidden;
    const enBox = S.shadow.getElementById('rv-sentence-en');
    const tglBtn = S.shadow.getElementById('rv-toggle-en');
    if (enBox) enBox.style.display = S.selEnHidden ? 'none' : '';
    if (tglBtn) tglBtn.textContent = S.selEnHidden ? '显示原文' : '隐藏原文';
    if (S.current && S.current.rect) positionBubble(S.current.rect); // 高度变化后按锚点重定位
  } else if (id === 'rv-replay') {
    // 本句重播（1.6 R3）：跳回该行字幕的起始播放时刻重新播放
    S.hooks.ytReplayCurrent && S.hooks.ytReplayCurrent();
  } else if (id === 'rv-save-sent') {
    // 收句（1.6 R3）：整行英文字幕 + 中文译文存成句子卡
    S.hooks.ytSaveSentence && S.hooks.ytSaveSentence(S.shadow.getElementById('rv-save-sent'));
  } else if (id === 'rv-spoken-notes') {
    runSpokenNotes(S.shadow.getElementById('rv-spoken-notes'));
  } else if (id === 'rv-phrase-snap-use') {
    if (S.current && S.current.phraseSnap && S.current.phraseSnap.phrase && S.current.phraseSnap.result) {
      const snap = S.current.phraseSnap;
      S.current.head = snap.phrase;
      S.current.result = snap.result;
      S.current.phraseSnap = null;
      S.current.alreadySaved = !!snap.alreadySaved;
      renderBubble({
        head: S.current.head,
        sentence: S.current.sentence,
        result: S.current.result,
        rect: S.current.rect,
        alreadySaved: S.current.alreadySaved,
        mode: 'word',
      });
    }
  } else if (id.indexOf('rv-pick') === 0) {
    // 义项选择器（③）：ctx=本句义 / N=第N条义项 / all=全部
    const r2 = S.current.result || {};
    let meaning = r2.meaning || '';
    if (id === 'rv-pick-ctx' && (S.current.ctxSense || (S.current.offlineCtxSense && S.current.offlineCtxSense.meaning))) {
      meaning = S.current.ctxSense || S.current.offlineCtxSense.meaning;
    } else if (id === 'rv-pick-all') meaning = r2.meaning || '';
    else {
      const idx = parseInt(id.slice(8), 10);
      if (r2.senses && r2.senses[idx]) meaning = r2.senses[idx];
    }
    const picker = S.shadow.getElementById('rv-picker');
    if (picker) picker.innerHTML = '';
    saveCurrent({ meaning: meaning, forceMeaning: true }, S.shadow.getElementById('rv-save'));
  }
}

// R10 AI 补查：LOOKUP 最终释义为空时用户手动触发的 LLM 直查（SW 的 LLM_EXPLAIN，
// {word, sentence} → {ok, meaning, pos, defEn} | {ok:false, error}）。
// current.aiBusy 防重复点击（renderBubble 重建按钮时按该标志渲染禁用态）；
// 失败恢复可点允许重试；成功整体替换 current.result 并按原锚点重渲染——
// LLM_EXPLAIN 不带 senses 数组，meaning 单条显示，符合现状；source:'llm' 走来源徽章「AI模型」。
async function runAiExplain(btn) {
  if (!S.current || !S.current.head || S.current.aiBusy) return;
  const cur = S.current;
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
      domain: detectContentDomain(),
    });
    if (S.current !== cur) return; // 等待期间已换词/关气泡：回包丢弃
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
    if (S.current !== cur) return;
    setStatus('AI 补查失败：' + String((e && e.message) || e), true);
  }
  // 失败收尾：按钮恢复可点（重试由 cur.aiBusy=false 放行；气泡还在才动 DOM）
  cur.aiBusy = false;
  const b = S.shadow && S.shadow.getElementById('rv-ai');
  if (b) {
    b.disabled = false;
    b.textContent = 'AI 补查';
  }
}

async function runSyntaxBreakdown(btn) {
  if (!S.current || S.current.syntaxBusy) return;
  const cur = S.current;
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
    const res = await chrome.runtime.sendMessage({ type: 'LLM_SYNTAX_BREAKDOWN', text: text, domain: detectContentDomain() });
    if (S.current !== cur || S.bubbleHidden) return;
    const box = S.shadow && S.shadow.getElementById('rv-syntax-box');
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
    if (S.current !== cur) return;
    setStatus('句法拆解失败：' + String((e && e.message) || e), true);
  } finally {
    cur.syntaxBusy = false;
    const b = S.shadow && S.shadow.getElementById('rv-syntax');
    if (b) {
      b.disabled = false;
      b.textContent = '句法';
    }
  }
}

async function runSpokenNotes(btn) {
  if (!S.current || S.current.spokenBusy) return;
  const cur = S.current;
  const text = String(cur.captionLine || cur.sentence || cur.head || '').trim();
  if (!text) return;
  cur.spokenBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '解析中…';
  }
  setStatus('口语/连读拆解中…');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'LLM_SPOKEN_NOTES',
      text: text,
      word: cur.head || '',
      platform: isTwitchSite() ? 'twitch' : (ytIsWatch() ? 'youtube' : 'video'),
      context: cur.sentence || '',
    });
    if (S.current !== cur || S.bubbleHidden) return;
    const box = S.shadow && S.shadow.getElementById('rv-syntax-box');
    if (res && res.ok && box) {
      const notes = res.notes || res;
      const naturalZh = notes.naturalZh || notes.summary || notes.overview || res.text || '';
      const tone = notes.tone ? '语气：' + notes.tone : '';
      const reductions = Array.isArray(notes.reductions) ? notes.reductions : [];
      const slangList = Array.isArray(notes.slang) ? notes.slang : [];
      const items = Array.isArray(notes.items) ? notes.items : reductions.concat(slangList);
      const listHtml = items.length
        ? '<ul class="rv-syntax-clauses">' + items.map(function (it) {
            if (typeof it === 'string') return '<li>' + escapeHtml(it) + '</li>';
            if (it && typeof it === 'object') {
              const k = it.phrase || it.term || it.spoken || it.type || '';
              const v = it.note || it.explain || it.meaning || it.written || '';
              return '<li>' + (k ? '<b>' + escapeHtml(k) + '</b>: ' : '') + escapeHtml(v) + '</li>';
            }
            return '';
          }).join('') + '</ul>'
        : '';
      box.innerHTML =
        '<div class="rv-syntax">' +
          '<div class="rv-syntax-t">口语连读与地道表达</div>' +
          (naturalZh ? '<p class="rv-syntax-row"><b>地道中译：</b>' + escapeHtml(naturalZh) + '</p>' : '') +
          (tone ? '<p class="rv-syntax-row">' + escapeHtml(tone) + '</p>' : '') +
          listHtml +
        '</div>';
      if (cur.rect) positionBubble(cur.rect);
      setStatus('口语拆解完成');
    } else {
      setStatus('口语拆解失败：' + ((res && res.error) || '请先启用 LLM 模型'), true);
    }
  } catch (e) {
    if (S.current !== cur) return;
    setStatus('口语拆解失败：' + String((e && e.message) || e), true);
  } finally {
    cur.spokenBusy = false;
    const b = S.shadow && S.shadow.getElementById('rv-spoken-notes');
    if (b) {
      b.disabled = false;
      b.textContent = '口语拆解';
    }
  }
}

// 浏览器内置语音合成（TTS）：仅在点击「读音」时调用，不做自动朗读。
// 引擎由操作系统提供（零数据、零网络），首次点击有约 0.2~0.5s 冷启动属正常。
// macOS 自带一批恶搞嗓音（Albert/Bahh/Zarvox…），按字母序常排最前——「沙哑感」的元凶，
// 因此打分择优：高品质/增强 > Google > 公认自然的标准嗓音 > 系统默认，恶搞嗓音一票否决。
const TTS_BAD_VOICE = /albert|bad news|good news|bahh|bells|boing|bubbles|cellos|jester|junior|kathy|organ|superstar|trinoids|whisper|wobble|zarvox|fred|ralph|rocko|sandy|shelley|flo|grandma|grandpa|eddy/i;
function pickTtsVoice(accent) {
  try {
    const voices = speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
    if (!voices.length) return null;
    const score = (v) => {
      const n = (v.name || '').toLowerCase();
      const lang = (v.lang || '').toLowerCase();
      let s = 0;
      if (accent === 'uk' && /gb|uk/.test(lang)) s += 80;
      if (accent === 'us' && /us/.test(lang)) s += 80;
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
function syncSpeakBtnUi() {
  try {
    const btn = S.shadow && S.shadow.getElementById('rv-speak');
    if (btn) btn.classList.toggle('rv-speaking', ttsState === 'playing');
  } catch (_) {}
}
function ttsActive() {
  return ttsState !== 'idle';
}
let ttsVoice = null;
let ttsState = 'idle'; // idle | playing | paused（自维护状态：Chrome 的 paused/speaking 标志有已知 bug，不可信）
let ttsGen = 0;        // 朗读代次：每次停止/重开 +1，被取消的旧 utterance 事件不许改动状态
let lastSpoken = null;
let lastSpeakClick = 0;
let edgeAudio = null;
let edgeRaf = 0;
let bubbleKaraokeCursor = { pos: 0, target: null };

function findWordRangeInContainer(container, wordText, cursorObj) {
  if (!container || !wordText) return null;
  const clean = String(wordText).trim().replace(/^[^\w']+|[^\w']+$/g, '');
  if (!clean) return null;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  const segs = [];
  let full = '';
  let node;
  while ((node = walker.nextNode())) {
    const t = node.textContent || '';
    if (!t) continue;
    segs.push({ node, start: full.length, end: full.length + t.length });
    full += t;
  }
  if (!full) return null;
  const from = Math.max(0, Math.min(full.length, (cursorObj && cursorObj.pos) || 0));
  const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp('(?:^|[^A-Za-z0-9\'])(' + esc + ')(?=$|[^A-Za-z0-9\'])', 'i');
  let m = rx.exec(full.slice(from));
  let hitIdx = -1;
  if (m) {
    hitIdx = from + m.index + (m[0].length - m[1].length);
  } else {
    const rawIdx = full.toLowerCase().indexOf(clean.toLowerCase(), from);
    if (rawIdx >= 0) hitIdx = rawIdx;
  }
  if (hitIdx < 0) return null;
  const endPos = Math.min(full.length, hitIdx + clean.length);
  if (cursorObj) cursorObj.pos = endPos;
  let si = 0;
  while (si < segs.length && segs[si].end <= hitIdx) si++;
  let ei = si;
  while (ei < segs.length - 1 && segs[ei].end < endPos) ei++;
  if (!segs[si] || !segs[ei]) return null;
  const r = document.createRange();
  r.setStart(segs[si].node, Math.max(0, hitIdx - segs[si].start));
  r.setEnd(segs[ei].node, Math.min((segs[ei].node.textContent || '').length, Math.max(0, endPos - segs[ei].start)));
  return r;
}

function clearBubbleKaraoke() {
  bubbleKaraokeCursor = { pos: 0, target: null };
  try {
    if (!S.shadow) return;
    S.shadow.querySelectorAll('.rv-karaoke-word').forEach(function (sp) {
      const parent = sp.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(sp.textContent || ''), sp);
      parent.normalize();
    });
  } catch (_) {}
}

function highlightBubbleWord(wb) {
  try {
    if (!S.shadow || !wb || !wb.text) return;
    const sentEl = S.shadow.getElementById('rv-sentence-en');
    const wordEl = S.shadow.querySelector('.rv-word');
    const target = (sentEl && sentEl.style.display !== 'none' && sentEl.textContent && sentEl.textContent.trim().length > 1)
      ? sentEl
      : wordEl;
    if (!target) return;
    if (bubbleKaraokeCursor.target !== target) {
      clearBubbleKaraoke();
      bubbleKaraokeCursor = { pos: 0, target };
    } else {
      S.shadow.querySelectorAll('.rv-karaoke-word').forEach(function (sp) {
        const parent = sp.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(sp.textContent || ''), sp);
        parent.normalize();
      });
    }
    const r = findWordRangeInContainer(target, wb.text, bubbleKaraokeCursor);
    if (!r) return;
    const span = document.createElement('span');
    span.className = 'rv-karaoke-word';
    r.surroundContents(span);
  } catch (_) {}
}

function stopEdgePlayback() {
  if (edgeRaf) {
    try { cancelAnimationFrame(edgeRaf); } catch (_) {}
    edgeRaf = 0;
  }
  if (edgeAudio) {
    try {
      edgeAudio.onended = null;
      edgeAudio.onerror = null;
      edgeAudio.pause();
      edgeAudio.src = '';
    } catch (_) {}
    edgeAudio = null;
  }
  clearBubbleKaraoke();
}

const WORD_AUDIO_CACHE = new Map();
const WORD_AUDIO_CACHE_MAX = 80;
let lastAutoSeq = -1;
let lastAutoWord = '';
let lastAutoAt = 0;

function isShortWordText(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 3;
}

function setWordAudioCache(key, entry) {
  if (!key || !entry || !entry.dataUrl) return;
  if (WORD_AUDIO_CACHE.has(key)) WORD_AUDIO_CACHE.delete(key);
  while (WORD_AUDIO_CACHE.size >= WORD_AUDIO_CACHE_MAX) {
    WORD_AUDIO_CACHE.delete(WORD_AUDIO_CACHE.keys().next().value);
  }
  WORD_AUDIO_CACHE.set(key, entry);
}

function resolveEdgeVoice(voice, accent) {
  if (voice) return voice;
  if (accent === 'uk') return 'en-GB-SoniaNeural';
  if (accent === 'us') return 'en-US-JennyNeural';
  return (settings && settings.edgeTtsVoice) || 'en-US-AriaNeural';
}

function makeAudioCacheKey(text, voice, rate) {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean || !isShortWordText(clean)) return '';
  const r = Number.isFinite(Number(rate)) ? Number(rate).toFixed(2) : '1.00';
  return `${String(voice || '')}|${r}|${clean}`;
}

async function playEdgeTtsWithFallback({
  text,
  voice,
  accent,
  rate,
  isCancelled,
  onBoundary,
  onEnd,
  onFallback,
  fastTimeoutMs,
} = {}) {
  const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false;
  const wantEdge = (settings && settings.ttsEngine) !== 'system';
  const cleanText = String(text || '').trim();
  const chosenVoice = resolveEdgeVoice(voice, accent);
  const chosenRate = rate != null ? Number(rate) : ((settings && Number(settings.ttsRate)) || 1);
  const cacheKey = makeAudioCacheKey(cleanText, chosenVoice, chosenRate);

  if (wantEdge && typeof Audio !== 'undefined') {
    try {
      let res = null;
      if (cacheKey && WORD_AUDIO_CACHE.has(cacheKey)) {
        const hit = WORD_AUDIO_CACHE.get(cacheKey);
        WORD_AUDIO_CACHE.delete(cacheKey);
        WORD_AUDIO_CACHE.set(cacheKey, hit);
        res = { ok: true, dataUrl: hit.dataUrl, wordBoundaries: hit.wordBoundaries || [] };
      } else if (ctxAlive()) {
        const reqP = chrome.runtime.sendMessage({
          type: 'EDGE_TTS_SYNTH',
          text: cleanText,
          voice: chosenVoice,
          ...(accent ? { accent } : {}),
          rate: chosenRate,
        }).then((r) => {
          if (r && r.ok && r.dataUrl && cacheKey) {
            setWordAudioCache(cacheKey, {
              dataUrl: r.dataUrl,
              wordBoundaries: Array.isArray(r.wordBoundaries) ? r.wordBoundaries : [],
            });
          }
          return r;
        }).catch(() => null);
        if (fastTimeoutMs && fastTimeoutMs > 0) {
          let ft = null;
          res = await Promise.race([
            reqP,
            new Promise((resolve) => { ft = setTimeout(() => resolve({ ok: false, timeout: true }), fastTimeoutMs); }),
          ]).finally(() => { if (ft) clearTimeout(ft); });
        } else {
          res = await reqP;
        }
      }
      if (cancelled()) return { ok: false, cancelled: true };
      if (res && res.ok && res.dataUrl) {
        stopEdgePlayback();
        const audio = new Audio(res.dataUrl);
        edgeAudio = audio;
        const boundaries = Array.isArray(res.wordBoundaries) ? res.wordBoundaries : [];
        let lastIdx = -1;
        let finished = false;

        const tickKaraoke = function () {
          if (cancelled() || edgeAudio !== audio || finished) return;
          if (!audio.paused && boundaries.length && typeof onBoundary === 'function') {
            const ms = (Number(audio.currentTime) || 0) * 1000;
            let hit = -1;
            for (let i = 0; i < boundaries.length; i++) {
              const b = boundaries[i];
              const start = Number(b.offsetMs) || 0;
              const end = start + Math.max(80, Number(b.durationMs) || 120);
              if (ms >= start && ms <= end) { hit = i; break; }
              if (ms >= start) hit = i;
            }
            if (hit >= 0 && hit !== lastIdx) {
              lastIdx = hit;
              try { onBoundary(hit, boundaries[hit]); } catch (_) {}
            }
          }
          if (!audio.ended && edgeAudio === audio && !finished) {
            edgeRaf = requestAnimationFrame(tickKaraoke);
          }
        };

        return await new Promise((resolve) => {
          let fallbackFired = false;
          const fireFallback = () => {
            if (fallbackFired) return;
            fallbackFired = true;
            if (!cancelled() && typeof onFallback === 'function') {
              try { onFallback(); } catch (_) {}
            }
          };
          const cleanup = () => {
            finished = true;
            try { audio.onended = null; audio.onerror = null; } catch (_) {}
            if (edgeRaf) { try { cancelAnimationFrame(edgeRaf); } catch (_) {} edgeRaf = 0; }
            if (edgeAudio === audio) edgeAudio = null;
          };
          audio.onended = () => {
            cleanup();
            if (!cancelled() && typeof onEnd === 'function') {
              try { onEnd(); } catch (_) {}
            }
            resolve({ ok: true, engine: 'edge' });
          };
          audio.onerror = () => {
            cleanup();
            fireFallback();
            resolve({ ok: false, fallback: true });
          };
          try {
            const p = audio.play();
            if (boundaries.length && typeof requestAnimationFrame === 'function') {
              edgeRaf = requestAnimationFrame(tickKaraoke);
            }
            if (p && typeof p.catch === 'function') {
              p.catch(() => {
                if (edgeAudio === audio) stopEdgePlayback();
                cleanup();
                fireFallback();
                resolve({ ok: false, fallback: true });
              });
            }
          } catch (_) {
            cleanup();
            fireFallback();
            resolve({ ok: false, fallback: true });
          }
        });
      }
    } catch (_) {}
  }
  if (!cancelled() && typeof onFallback === 'function') {
    onFallback();
  }
  return { ok: false, fallback: true };
}

// 清空朗读队列，并解除 Chrome 的 paused 残留——暂停后直接 cancel() 的话 paused 标志
// 可能仍为 true，后续入队的语音会全部被扣在暂停队列里静音（「点很多次才响一次」的元凶）
function ttsStop() {
  ttsGen++;
  ttsState = 'idle';
  stopEdgePlayback();
  syncSpeakBtnUi();
  try {
    if (typeof speechSynthesis !== 'undefined') {
      if (speechSynthesis.paused) speechSynthesis.resume();
      speechSynthesis.cancel();
    }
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

function speakViaSystemChunks(text, gen, accent) {
  if (typeof speechSynthesis === 'undefined') {
    if (gen === ttsGen) { ttsState = 'idle'; syncSpeakBtnUi(); }
    return;
  }
  if (!ttsVoice) ttsVoice = pickTtsVoice();
  let voice = accent ? pickTtsVoice(accent) : ttsVoice;
  const pref = !accent && settings && settings.ttsVoiceName;
  if (pref) {
    const hit = speechSynthesis.getVoices().find((v) => v.name === pref);
    if (hit) voice = hit; // 用户在设置页指定的嗓音优先
  }
  const chunks = splitSpeechChunks(text);
  let remaining = chunks.length;
  const safetyTimer = setTimeout(function () {
    if (gen === ttsGen && ttsState === 'playing') { ttsState = 'idle'; syncSpeakBtnUi(); }
  }, Math.min(12000, Math.max(1500, chunks.length * 2500)));
  for (const chunk of chunks) {
    const u = new SpeechSynthesisUtterance(chunk);
    if (voice) u.voice = voice;
    u.lang = (voice && voice.lang) || (accent === 'uk' ? 'en-GB' : 'en-US');
    u.rate = 0.95 * ((settings && Number(settings.ttsRate)) || 1);
    u.onend = u.onerror = function () {
      if (gen !== ttsGen || u.__done) return;
      u.__done = true;
      if (--remaining === 0) {
        clearTimeout(safetyTimer);
        ttsState = 'idle'; // 全部播完自动回空闲
        syncSpeakBtnUi();
      }
    };
    speechSynthesis.speak(u);
  }
}

function maybeAutoPronounceWord(seq, head, mode) {
  try {
    if (settings.autoPronounceLookup === false) return;
    if (mode === 'selection') return;
    const clean = String(head || '').replace(/\s+/g, ' ').trim();
    if (!clean || !/[A-Za-z]/.test(clean) || !isShortWordText(clean)) return;
    const wLow = clean.toLowerCase();
    const now = Date.now();
    if (seq === lastAutoSeq) return;
    if (wLow === lastAutoWord && now - lastAutoAt < 350) return;
    lastAutoSeq = seq;
    lastAutoWord = wLow;
    lastAutoAt = now;

    ttsStop();
    const myGen = ttsGen;
    lastSpoken = clean;
    ttsState = 'playing';
    syncSpeakBtnUi();

    if (settings.ttsEngine !== 'system' && typeof Audio !== 'undefined') {
      // Give Edge neural voice a crisp 280ms fast window on first lookup; fall back immediately to system TTS on timeout/error
      // while late Edge responses still warm WORD_AUDIO_CACHE for instant replay.
      playEdgeTtsWithFallback({
        text: clean,
        voice: settings && settings.edgeTtsVoice,
        rate: (settings && Number(settings.ttsRate)) || 1,
        fastTimeoutMs: 280,
        isCancelled: () => myGen !== ttsGen,
        onBoundary: (_idx, wb) => highlightBubbleWord(wb),
        onEnd: () => {
          clearBubbleKaraoke();
          if (myGen === ttsGen) { ttsState = 'idle'; syncSpeakBtnUi(); }
        },
        onFallback: () => speakViaSystemChunks(clean, myGen),
      }).catch(() => {});
      return;
    }

    speakViaSystemChunks(clean, myGen);
  } catch (_) {}
}

function speakNow(text, opts) {
  const gen = ttsGen;
  const accent = opts && opts.accent;
  syncSpeakBtnUi();
  playEdgeTtsWithFallback({
    text,
    voice: accent ? undefined : (settings && settings.edgeTtsVoice),
    accent,
    rate: (settings && Number(settings.ttsRate)) || 1,
    isCancelled: () => gen !== ttsGen,
    onBoundary: (_idx, wb) => highlightBubbleWord(wb),
    onEnd: () => {
      clearBubbleKaraoke();
      if (gen === ttsGen) { ttsState = 'idle'; syncSpeakBtnUi(); }
    },
    onFallback: () => speakViaSystemChunks(text, gen, accent),
  }).catch(() => {});
}

function speakText(text, opts) {
  try {
    if (settings.ttsEngine === 'system' && typeof speechSynthesis === 'undefined') {
      setStatus('当前浏览器不支持发音', true);
      return;
    }
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!clean) return;
    const forceRestart = !!(opts && (opts.forceRestart || opts.accent));
    const isDouble = Date.now() - lastSpeakClick < 300;
    lastSpeakClick = Date.now();
    if (forceRestart || isDouble) {
      ttsStop();
      const target = forceRestart ? clean : (lastSpoken || clean);
      lastSpoken = target;
      ttsState = 'playing';
      speakNow(target, opts);
      return;
    }
    if (clean !== lastSpoken && ttsState !== 'idle') {
      ttsStop();
      lastSpoken = clean;
      ttsState = 'playing';
      speakNow(clean, opts);
      return;
    }
    if (ttsState === 'playing') {
      if (edgeAudio && !edgeAudio.paused) {
        try { edgeAudio.pause(); } catch (_) {}
      } else if (typeof speechSynthesis !== 'undefined') {
        try { speechSynthesis.pause(); } catch (_) {}
      }
      ttsState = 'paused';
      syncSpeakBtnUi();
      return;
    }
    if (ttsState === 'paused') {
      if (edgeAudio) {
        try {
          const p = edgeAudio.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
          ttsState = 'playing';
          syncSpeakBtnUi();
          return;
        } catch (_) {}
      }
      if (typeof speechSynthesis !== 'undefined') {
        if (!speechSynthesis.speaking && !speechSynthesis.pending && !speechSynthesis.paused) {
          lastSpoken = clean;
          ttsState = 'playing';
          speakNow(clean, opts);
          return;
        }
        try { speechSynthesis.resume(); } catch (_) {}
        ttsState = 'playing';
        syncSpeakBtnUi();
        return;
      }
    }
    lastSpoken = clean;
    ttsState = 'playing';
    speakNow(clean, opts);
  } catch (_) {
    // 发音失败静默，不打扰页面
  }
}

// 最近一次按下的动作（用于「页面吞掉 click」时的兜底执行）
let lastAction = null;

function wireActionDelegation() {
  if (!S.bubble) return;
  // ① 常规路径：click 冒泡到气泡容器。监听器挂在容器上，
  //    mousedown/mouseup 之间按钮被重新渲染也能命中（click 落在公共祖先=容器）
  S.bubble.addEventListener('click', (e) => {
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
  S.bubble.addEventListener(
    'pointerdown',
    (e) => {
      if (e.target === S.bubble) return;
      const id = actionFromEvent(e);
      lastAction = id ? { id, t: Date.now(), done: false } : null;
    },
    true
  );
  S.bubble.addEventListener(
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
  if (!S.bubble) return;
  let drag = null;
  S.bubble.addEventListener('pointerdown', function (e) {
    try {
      if (e.button !== 0) return;
      const row = e.target && e.target.closest ? e.target.closest('.rv-word-row') : null;
      if (!row) return;
      if (e.target.closest('button, .rv-freq')) return; // 朗读按钮/词频 chip 不是拖动手柄
      drag = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        left: parseFloat(S.bubble.style.left) || (S.bubble.getBoundingClientRect().left || 0),
        top: parseFloat(S.bubble.style.top) || (S.bubble.getBoundingClientRect().top || 0),
        moved: false,
      };
      if (e.cancelable !== false) e.preventDefault();
      try { S.bubble.setPointerCapture(e.pointerId); } catch (_) {}
    } catch (_) {
      drag = null;
    }
  });
  S.bubble.addEventListener('pointermove', function (e) {
    try {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) <= 3) return; // ≤3px 不算拖动（留给普通点击）
        drag.moved = true;
        S.bubble.classList.add('rv-dragging'); // cursor:move + user-select:none 只在拖动期间生效
      }
      if (e.cancelable !== false) e.preventDefault();
      const nl = Math.round(drag.left + dx);
      const nt = Math.round(drag.top + dy);
      S.bubble.style.left = nl + 'px';
      S.bubble.style.top = nt + 'px';
      S.bubbleDraggedPos = { left: nl, top: nt };
    } catch (_) {}
  });
  const endDrag = function (e) {
    try {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const moved = drag.moved;
      try { S.bubble.releasePointerCapture(e.pointerId); } catch (_) {}
      S.bubble.classList.remove('rv-dragging');
      drag = null;
      if (moved) {
        dragSuppressClickUntil = Date.now() + 100; // 拖动收尾的 click 不作数
        setStatus('已移动，Esc 关闭后下次查询恢复自动定位'); // 一次拖动只提示一次
      }
    } catch (_) {}
  };
  S.bubble.addEventListener('pointerup', endDrag);
  S.bubble.addEventListener('pointercancel', endDrag);
  // 拖动结束瞬间落在按钮上的 click 会误触发动作委托：捕获阶段抢先吞掉（仅拖动后 100ms 内）
  S.bubble.addEventListener('click', function (e) {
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
      if (S.shadow && S.shadow.getElementById('rv-status')) {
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
  S.bubbleHidden = false; // 新的一次取词：允许出气泡
  ensureUi();
  const seq = ++S.lookupSeq;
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
  S.current = {
    head,
    sentence: sentence || '',
    title: meta.title,
    url: meta.url,
    mode: mode || 'word',
    fromCaption: fromCap,
    fromLiveCap: !!(src && src.fromLiveCap),
    captionLine: capLine,
    result: (S.current && S.current.head === head && S.current.result) ? S.current.result : null,
  };

  // ★ 页内词表优先：无论扩展 context 是否有效，命中就秒出（完整透传 senses/cefr/oxford/lemma，首屏零缺失）
  const localT0 = Date.now();
  if (mode !== 'selection' && !hasSyncLocalDict()) {
      await ensureHotDict();
      if (seq !== S.lookupSeq || S.bubbleHidden) return;
    }
    const local = mode !== 'selection' ? localDictHit(head) : null;
  if (local) {
    const localResult = {
      word: head,
      lemma: local.lemma || '',
      phonetic: local.phonetic || '',
      pos: local.pos || '',
      meaning: local.meaning || '',
      defEn: local.defEn || '',
      ...(Array.isArray(local.senses) && local.senses.length ? { senses: local.senses } : {}),
      ...(local.cefr ? { cefr: local.cefr } : {}),
      ...(local.oxford ? { oxford: true } : {}),
      source: 'ecdict',
    };
    S.current = {
      head,
      sentence: sentence || '',
      title: meta.title,
      url: meta.url,
      mode: mode || 'word',
      fromCaption: fromCap,
      fromLiveCap: !!(src && src.fromLiveCap),
      captionLine: capLine,
      utteranceId: (src && src.utteranceId) || '',
      durationMs: (src && src.durationMs) || 0,
      videoTimeSec: (src && src.videoTimeSec != null) ? src.videoTimeSec : null,
      endTimeSec: (src && src.endTimeSec != null) ? src.endTimeSec : null,
      elapsedMs: Math.max(1, Date.now() - localT0),
      result: localResult,
    };
    renderBubble({
      head,
      sentence: S.current.sentence,
      result: localResult,
      rect,
      alreadySaved: false,
      mode: mode || 'word',
    });
    maybeAutoPronounceWord(seq, head, mode || 'word');
    if (ctxAlive() && settings.ttsEngine !== 'system' && S.current.sentence && S.current.sentence !== head && S.current.sentence.length <= 260) {
      try { chrome.runtime.sendMessage({ type: 'EDGE_TTS_PREFETCH', text: S.current.sentence }).catch(() => {}); } catch (_) {}
    }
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
        const bubbleStillOnWord = () => !S.bubbleHidden && !!S.current && S.current.head === head;
        chrome.runtime
          .sendMessage({ type: 'FIND_WORD', word: head })
          .then((res) => {
            if (res && res.found) findFound = true; // 先记账（气泡关没关都要记，供 LOOKUP 回包并入）
            if (seq === S.lookupSeq && res && res.found && bubbleStillOnWord()) {
              renderBubble({
                head,
                sentence: S.current.sentence,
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
          if (seq !== S.lookupSeq || !bubbleStillOnWord() || !ctxAlive()) return;
          enrichT0 = Date.now(); // R56-3：守卫通过、真正要发查询了才起表（失败/丢弃路径不记）
          chrome.runtime
            .sendMessage({ type: 'LOOKUP', word: head, sentence: S.current.sentence || '', domain: detectContentDomain() })
            .then((res) => {
              // 回包无损刷新守卫（全部满足才 re-render）：未换词 && 气泡仍开着且仍是同一 head
              // && 回包有效——「有效」= 带 senses 数组的完整词典结果（与 R49 修复草案口径一致）。
              // 失败/超时/纯翻译兜底/带 error 的回包都不满足 → 静默保留秒答轻气泡，绝不降级为
              // 错误气泡（词频/义项拿不到就算了，秒答释义本身已经可用）
              if (seq !== S.lookupSeq || !bubbleStillOnWord()) return;
              if (!res || res.error || !res.meaning || !Array.isArray(res.senses) || !res.senses.length) return;
              enrichResult = res;
              if (S.current) {
                S.current.result = res; // ★ 义项选择器/收藏/复制读 current.result：换完整结果
                // R56-3：秒答（local 命中）路径此前来源行恒无耗时段（elapsedMs 仅 SW 完整路径赋值），
                // 最高频取词面与 README「来源行回显查询耗时·性能可感知」承诺不符——补全回包有效时
                // 记录补全查询耗时，renderBubble srcLine 既有逻辑自动带上「· Xms」（首答轻气泡无
                // source 字段本就不出来源行，不受影响；失败/丢弃路径不写，无误导显示）
                S.current.elapsedMs = Date.now() - enrichT0;
              }
              renderBubble({
                head,
                sentence: S.current.sentence,
                result: res,
                rect,
                alreadySaved: findFound || !!(S.current && S.current.alreadySaved),
                mode: mode || 'word',
              });
              // 本句义伏笔兑现：senses 到位后与 SW 完整路径同款触发（enableLLM 未开时内部直接短路）
              if ((mode || 'word') === 'word' && S.current && S.current.sentence && S.current.sentence !== head) {
                fetchContextSense(seq, head, S.current.sentence);
              }
              probeContextPhrase(seq, head, S.current.sentence, rect, 0);
            })
            .catch(() => {});
        }, LOOKUP_ENRICH_DELAY_MS);
      } catch (_) {}
    }
    return;
  }

  // 俚语/缩写/Cashtag/Hashtag 命中（X/Twitch/社交阅读）
  if (mode !== 'selection') {
    await ensureSlangDict();
    if (seq !== S.lookupSeq || S.bubbleHidden) return;
    const slangHit = lookupSlangSync(head);
    if (slangHit) {
      S.current.result = slangHit;
      S.current.elapsedMs = 1;
      renderBubble({
        head,
        sentence: S.current.sentence,
        result: slangHit,
        rect,
        alreadySaved: false,
        mode: mode || 'word',
      });
      maybeAutoPronounceWord(seq, head, mode || 'word');
      if (ctxAlive()) {
        chrome.runtime.sendMessage({ type: 'FIND_WORD', word: head }).then((res) => {
          if (seq === S.lookupSeq && res && res.found && !S.bubbleHidden && S.current && S.current.head === head) {
            S.current.alreadySaved = true;
            renderBubble({
              head,
              sentence: S.current.sentence,
              result: slangHit,
              rect,
              alreadySaved: true,
              mode: mode || 'word',
            });
          }
        }).catch(() => {});
      }
      return;
    }
  }

  // ★ 长选区单通道快译：当运行环境支持 llm-stream Port 且无预载词条时，跳过重复 LOOKUP，
  // 直接渲染选区卡片并走单次 runSentenceTranslation（partial 初译 + done AI 精修）。
  // 无 Port 的纯 mock 页保留 LOOKUP 路径以兼容测试夹具。
  const hasStreamPort = typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.connect === 'function';
  if (mode === 'selection' && hasStreamPort) {
    S.current.result = { word: head, meaning: '' };
    S.current.sentAutoStarted = false;
    renderBubble({
      head,
      sentence: S.current.sentence || head,
      result: S.current.result,
      rect,
      alreadySaved: false,
      mode: 'selection',
    });
    return;
  }

  // 词表没有：需要 SW/网络
  if (!ctxAlive()) {
    S.current = {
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
  const pkey = prefetchKey(head, S.current.sentence || '', mode);
  const cached = S.prefetchCache.get(pkey);
  if (cached && cached.result && cached.result.meaning) {
    S.prefetchCache.delete(pkey);
    if (seq !== S.lookupSeq) return;
    S.current.result = cached.result;
    renderBubble({
      head,
      sentence: S.current.sentence,
      result: S.current.result,
      rect,
      alreadySaved: !!cached.found,
      mode: mode || 'word',
    });
    if (S.current.result && S.current.result.meaning) {
      maybeAutoPronounceWord(seq, head, mode || 'word');
    }
    return;
  }

  // ③ 显示「查询中」，并行 FIND_WORD ∥ LOOKUP
  const lookupT0 = Date.now(); // 1.7：耗时回显，让性能可感知
  renderBubble({
    head,
    sentence: S.current.sentence,
    result: { word: head, meaning: '查询中…' },
    rect,
    alreadySaved: false,
    mode: mode || 'word',
  });

  let lookErr = null;
  let tFind = null;
  let tLook = null;
  const sendFind = (function () {
    try {
      return Promise.resolve(chrome.runtime.sendMessage({ type: 'FIND_WORD', word: head })).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  })();
  const sendLook = (function () {
    try {
      return Promise.resolve(
        chrome.runtime.sendMessage({
          type: 'LOOKUP',
          word: head,
          sentence: S.current.sentence || '',
          domain: detectContentDomain(),
        })
      ).catch((err) => {
        lookErr = err;
        return null;
      });
    } catch (err) {
      lookErr = err;
      return Promise.resolve(null);
    }
  })();
  const pFind = Promise.race([
    sendFind,
    new Promise((resolve) => { tFind = setTimeout(() => resolve(null), 800); }),
  ]).finally(() => { if (tFind) clearTimeout(tFind); });

  const pLook = Promise.race([
    sendLook,
    new Promise((resolve) => { tLook = setTimeout(() => resolve(null), 12000); }),
  ]).finally(() => { if (tLook) clearTimeout(tLook); });

  const [findRes, lookRes] = await Promise.all([pFind, pLook]);
  if (seq !== S.lookupSeq) return;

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
        meaning: isInvalidContext(e2) || isInvalidContext(lookErr) || isInvalidContext(lookRes) || !ctxAlive()
          ? '扩展已更新，请刷新本页（Cmd+R）后再查词'
          : '查询失败，请检查网络后重试',
      };
    }
  }
  S.current.result = result;
  S.current.elapsedMs = Date.now() - lookupT0; // 1.7：来源行回显查询耗时
  S.current.alreadySaved = alreadySaved; // R10：AI 补查成功重渲染时保留已藏态
  renderBubble({
    head,
    sentence: S.current.sentence,
    result,
    rect,
    alreadySaved,
    mode: mode || 'word',
  });
  if (result && result.meaning && !/^查询失败/.test(String(result.meaning)) && !/^扩展已更新/.test(String(result.meaning))) {
    maybeAutoPronounceWord(seq, head, mode || 'word');
  }
  // 「本句义」：多义词 + 有句子上下文 + 已开 LLM 时异步触发（不阻塞首答，返回后插入高亮行）
  if ((mode || 'word') === 'word' && S.current.sentence && S.current.sentence !== head) {
    fetchContextSense(seq, head, S.current.sentence);
  }
  if ((mode || 'word') === 'word' && S.current.sentence && S.current.sentence !== head) {
    probeContextPhrase(seq, head, S.current.sentence, rect, 0);
  }
}

const SEPARABLE_OBJ_RE = /^(it|them|him|her|me|us|you|this|that|these|those|one|something|anything|everything|nothing)$/i;
const PHRASAL_PARTICLES = new Set([
  'up', 'down', 'out', 'in', 'off', 'on', 'over', 'back', 'away', 'through',
  'around', 'about', 'along', 'aside', 'apart', 'into', 'onto', 'for', 'to', 'by', 'with', 'from', 'at', 'of',
]);

function extractContextPhraseCandidates(sentence, head) {
  try {
    const s = String(sentence || '').replace(/\s+/g, ' ').trim();
    const h = String(head || '').trim();
    if (!s || !h || /\s/.test(h)) return [];
    const rawTokens = s.split(/\s+/);
    const clean = (t) => String(t || '').replace(/^[^A-Za-z0-9'-]+|[^A-Za-z0-9'-]+$/g, '');
    const hLow = clean(h).toLowerCase();
    if (!hLow) return [];
    let hitIdx = -1;
    for (let i = 0; i < rawTokens.length; i++) {
      if (clean(rawTokens[i]).toLowerCase() === hLow) { hitIdx = i; break; }
    }
    if (hitIdx < 0) return [];
    const out = [];
    const seen = new Set();
    const pushCand = (phrase) => {
      const low = phrase.toLowerCase();
      if (!low || low === hLow || seen.has(low) || out.length >= 10) return;
      seen.add(low);
      out.push(phrase);
    };
    // 1. Contiguous ±3 surrounding words, longest window first (4 -> 3 -> 2 words) + lemmatized first-word variants
    for (let len = 4; len >= 2; len--) {
      const minStart = Math.max(0, hitIdx - Math.min(3, len - 1));
      const maxStart = Math.min(rawTokens.length - len, hitIdx);
      for (let st = minStart; st <= maxStart; st++) {
        const slice = rawTokens.slice(st, st + len).map(clean);
        if (slice.some((w) => !w || !/^[A-Za-z]/.test(w))) continue;
        pushCand(slice.join(' '));
        // Lemmatize first word so "stepped down" -> "step down", "ramping up" -> "ramp up", "gave in" -> "give in"
        const firstLow = slice[0].toLowerCase();
        const lemmas = lemmaCandidates(firstLow);
        for (let li = 1; li < lemmas.length && li <= 2; li++) {
          if (lemmas[li] !== firstLow) {
            pushCand([lemmas[li]].concat(slice.slice(1)).join(' '));
          }
        }
      }
    }
    // 2. Separable phrasal verb patterns: V + pronoun/short-obj + particle (e.g. "turn it down" -> "turn down")
    if (hitIdx + 2 < rawTokens.length) {
      const w0 = clean(rawTokens[hitIdx]).toLowerCase();
      const mid = clean(rawTokens[hitIdx + 1]).toLowerCase();
      const p2 = clean(rawTokens[hitIdx + 2]).toLowerCase();
      if (SEPARABLE_OBJ_RE.test(mid) && PHRASAL_PARTICLES.has(p2)) {
        const l0 = lemmaCandidates(w0);
        for (let li = 0; li < l0.length && li < 2; li++) pushCand(l0[li] + ' ' + p2);
      }
    }
    if (hitIdx >= 2) {
      const w0 = clean(rawTokens[hitIdx - 2]).toLowerCase();
      const mid = clean(rawTokens[hitIdx - 1]).toLowerCase();
      const p2 = clean(rawTokens[hitIdx]).toLowerCase();
      if (SEPARABLE_OBJ_RE.test(mid) && PHRASAL_PARTICLES.has(p2)) {
        const l0 = lemmaCandidates(w0);
        for (let li = 0; li < l0.length && li < 2; li++) pushCand(l0[li] + ' ' + p2);
      }
    }
    return out;
  } catch (_) {
    return [];
  }
}

function probeContextPhrase(seq, head, sentence, rect, delayMs) {
  try {
    if (!sentence || !head || /\s/.test(head)) return;
    const cands = extractContextPhraseCandidates(sentence, head);
    if (!cands.length) return;
    // Immediate local slang multi-word check (zero IPC)
    for (let i = 0; i < cands.length; i++) {
      const sh = lookupSlangSync(cands[i]);
      if (sh && sh.meaning && S.current && S.current.head === head && !S.bubbleHidden) {
        S.current.phraseSnap = { phrase: cands[i], result: sh, alreadySaved: false };
        const snapBox = S.shadow && S.shadow.getElementById('rv-phrase-snap-box');
        if (snapBox && !snapBox.childElementCount) {
          snapBox.innerHTML = `<div class="rv-phrase-snap"><span class="rv-phrase-snap-tag">短语匹配</span><span><b>${escapeHtml(cands[i])}</b>：${escapeHtml(sh.meaning)}</span><button type="button" class="rv-phrase-snap-btn" id="rv-phrase-snap-use">切换短语 (P)</button></div>`;
          if (S.current.rect) positionBubble(S.current.rect);
        }
        return;
      }
    }
    if (!ctxAlive()) return;
    const runProbe = async () => {
      try {
        if (seq !== S.lookupSeq || S.bubbleHidden || !S.current || S.current.head !== head || !ctxAlive()) return;
        if (S.current.phraseSnap) return;
        const candList = cands.slice(0, 10);
        const batchRes = await chrome.runtime.sendMessage({
          type: 'LOOKUP_PHRASE_CANDIDATES',
          candidates: candList,
        }).catch(() => null);
        if (seq !== S.lookupSeq || S.bubbleHidden || !S.current || S.current.head !== head) return;
        const hitObj = batchRes && (batchRes.hit || batchRes.result || (batchRes.meaning ? batchRes : null));
        const phraseStr = (batchRes && (batchRes.phrase || batchRes.candidate)) || (hitObj && hitObj.word) || '';
        const isFound = !!(batchRes && batchRes.found) || !!(hitObj && hitObj.source === 'vocab');
        if (hitObj && phraseStr && (isFound || hitObj.meaning)) {
          const resObj = hitObj.meaning ? hitObj : { word: phraseStr, meaning: '已收藏短语', source: 'vocab' };
          S.current.phraseSnap = { phrase: phraseStr, result: resObj, alreadySaved: isFound };
          const snapBox = S.shadow && S.shadow.getElementById('rv-phrase-snap-box');
          if (snapBox) {
            snapBox.innerHTML = `<div class="rv-phrase-snap"><span class="rv-phrase-snap-tag">短语匹配</span><span><b>${escapeHtml(phraseStr)}</b>：${escapeHtml(resObj.meaning || '')}</span><button type="button" class="rv-phrase-snap-btn" id="rv-phrase-snap-use">切换短语 (P)</button></div>`;
            if (rect || S.current.rect) positionBubble(rect || S.current.rect);
          }
        }
      } catch (_) {}
    };
    const wait = typeof delayMs === 'number' ? delayMs : 0;
    if (wait > 0) setTimeout(runProbe, wait);
    else runProbe();
  } catch (_) {}
}

// (moved up)
function prefetchKey(head, sentence, mode) {
  return String(head) + '|' + (mode || '') + '|' + String(sentence || '').slice(0, 100);
}
function prefetchSet(key, val) {
  if (S.prefetchCache.size >= PREFETCH_MAX) {
    const k = S.prefetchCache.keys().next().value;
    S.prefetchCache.delete(k);
  }
  S.prefetchCache.set(key, val);
}

/** 划词过程中预取译文，mouseup 时直接用 */
async function prefetchSelection(head, sentence, mode) {
  if (!head || !ctxAlive()) return;
  if (mode === 'selection' && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.connect === 'function') return;
  const key = prefetchKey(head, sentence, mode);
  if (S.prefetchCache.has(key)) return;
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


let sentStreamSeq = 0;

function getSurroundingSentenceContext(sentence) {
  try {
    if (S.current && (S.current.fromCaption || S.current.fromLiveCap)) return '';
    const sClean = String(sentence || '').replace(/\s+/g, ' ').trim();
    const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    let node = sel && sel.anchorNode ? sel.anchorNode : null;
    if (node && node.nodeType === 3) node = node.parentElement;
    const block = node && node.closest ? node.closest('p, div[data-testid="tweetText"], li, blockquote, article') : null;
    if (!block) return '';
    const txt = String(block.innerText || block.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt === sClean) return '';
    return txt.slice(0, 420);
  } catch (_) {
    return '';
  }
}

async function runSentenceTranslation(sentence, opts) {
  const zh = S.shadow && S.shadow.getElementById('rv-sentence-zh');
  if (!zh) return;
  const seq = S.lookupSeq;
  const contextText = (opts && opts.context) ? String(opts.context).trim() : '';
  zh.classList.add('rv-loading');
  zh.textContent = '翻译中';

  const applyFinalZh = function (text) {
    if (seq !== S.lookupSeq || S.bubbleHidden) return;
    const el = S.shadow && S.shadow.getElementById('rv-sentence-zh');
    if (!el) return;
    el.classList.remove('rv-loading');
    el.textContent = text;
    setStatus('');
    if (S.current && S.current.rect) positionBubble(S.current.rect);
  };

  // Try fast-first MT + async LLM stream Port when available
  if (ctxAlive() && typeof chrome.runtime.connect === 'function') {
    const streamHandled = await new Promise((resolve) => {
      let settled = false;
      let hasPartial = false;
      let streamedBuf = '';
      let port = null;
      let guardTimer = null;
      const reqId = 'sent_' + (++sentStreamSeq);
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = null; }
        try { if (port) port.disconnect(); } catch (_) {}
        port = null;
        resolve(ok);
      };
      try {
        port = chrome.runtime.connect({ name: 'llm-stream' });
        if (!port || !port.onMessage || typeof port.postMessage !== 'function') {
          finish(false);
          return;
        }
        guardTimer = setTimeout(() => finish(hasPartial || !!streamedBuf), 25000);
        port.onMessage.addListener((msg) => {
          if (!msg || msg.id !== reqId) return;
          if (seq !== S.lookupSeq || S.bubbleHidden) { finish(true); return; }
          const el = S.shadow && S.shadow.getElementById('rv-sentence-zh');
          if (!el) { finish(true); return; }
          if (msg.event === 'partial' && msg.data && msg.data.text) {
            if (!streamedBuf) {
              hasPartial = true;
              el.classList.remove('rv-loading');
              el.innerHTML = `${escapeHtml(msg.data.text)}<span class="rv-sent-draft" style="margin-left:6px;font-size:11px;opacity:0.78">初译 · AI精修中…</span>`;
              setStatus('初译 · AI精修中…');
              if (S.current && S.current.rect) positionBubble(S.current.rect);
            }
            return;
          }
          if (msg.event === 'delta' && msg.delta) {
            streamedBuf += String(msg.delta);
            hasPartial = true;
            el.classList.remove('rv-loading');
            el.innerHTML = `${escapeHtml(streamedBuf)}<span class="rv-sent-draft" style="margin-left:6px;font-size:11px;opacity:0.78">AI精修中…</span>`;
            if (S.current && S.current.rect) positionBubble(S.current.rect);
            return;
          }
          if (msg.event === 'done' && msg.data && msg.data.text) {
            applyFinalZh(msg.data.text);
            finish(true);
            return;
          }
          if (msg.event === 'error') {
            finish(hasPartial || !!streamedBuf);
          }
        });
        port.onDisconnect.addListener(() => {
          finish(hasPartial);
        });
        port.postMessage({
          action: 'start',
          id: reqId,
          type: 'TRANSLATE_SENTENCE',
          payload: {
            text: sentence,
            domain: detectContentDomain(),
            context: contextText || undefined,
          },
        });
      } catch (_) {
        finish(hasPartial);
      }
    });
    if (streamHandled) return;
  }

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'TRANSLATE_SENTENCE',
      text: sentence,
      domain: detectContentDomain(),
      context: contextText || undefined,
    });
    if (res && res.text) {
      applyFinalZh(res.text);
      return;
    }
    throw new Error((res && res.error) || 'empty');
  } catch (e) {
    // 扩展上下文失效 / SW 挂了：页内直连翻译
    try {
      const text = await webTranslate(sentence);
      applyFinalZh(text || '（无译文）');
    } catch (e2) {
      const el = S.shadow && S.shadow.getElementById('rv-sentence-zh');
      if (el) {
        el.classList.remove('rv-loading');
        if (isInvalidContext(e) || isInvalidContext(e2)) {
          el.textContent = '扩展已更新，请刷新本页（Cmd+R）后再翻译';
        } else {
          el.textContent = '翻译失败，请检查网络';
        }
      }
    }
  }
}

function detectCurrentSourceType() {
  try {
    if (location.protocol === 'chrome-extension:') {
      if (/\/pdf\//i.test(location.pathname)) return 'pdf';
      if (/\/epub\//i.test(location.pathname)) return 'epub';
    }
    if (isTwitchSite()) return 'twitch';
    if (ytIsWatch()) return 'youtube';
    if (isXSite()) return 'x';
    if (S.ytSub && S.ytSub.site) return S.ytSub.site;
  } catch (_) {}
  return 'article';
}

function buildSaveSourceMeta(extra) {
  const ext = extra || {};
  const st = ext.sourceType || (S.current && S.current.fromLiveCap && !isTwitchSite() && !ytIsWatch() ? 'livecap' : detectCurrentSourceType());
  const meta = {};
  if (ext.videoTimeSec != null && isFinite(ext.videoTimeSec)) meta.videoTimeSec = Math.max(0, Math.floor(ext.videoTimeSec));
  else if (S.current && S.current.videoTimeSec != null) meta.videoTimeSec = S.current.videoTimeSec;
  else if (st === 'youtube' || st === 'twitch') {
    const v = S.hooks.findPlayableVideo();
    if (v && isFinite(v.currentTime)) meta.videoTimeSec = Math.max(0, Math.floor(v.currentTime));
  }
  if (ext.endTimeSec != null && isFinite(ext.endTimeSec)) meta.endTimeSec = Math.max(0, Math.floor(ext.endTimeSec));
  else if (S.current && S.current.endTimeSec != null) meta.endTimeSec = S.current.endTimeSec;
  if (ext.utteranceId || (S.current && S.current.utteranceId)) {
    meta.audioClipId = String(ext.utteranceId || S.current.utteranceId);
  }
  if (st === 'twitch') {
    const ch = location.pathname.split('/').filter(Boolean)[0] || '';
    if (ch && ch !== 'videos') meta.channel = ch;
    const gameEl = document.querySelector('[data-a-target="stream-game-link"]');
    if (gameEl && gameEl.textContent) meta.game = gameEl.textContent.trim().slice(0, 80);
  }
  if (st === 'x') {
    const m = /^\/([A-Za-z0-9_]+)/.exec(location.pathname || '');
    if (m) meta.tweetAuthor = '@' + m[1];
  }
  return { sourceType: st, meta: meta };
}

async function saveCurrent(override, btn) {
  if (!S.current || S.saving) return;
  S.saving = true;
  const headText = String(S.current.head || '');
  const isLong = headText.split(/\s+/).length > 6 || headText.length > 60;
  // 长选区：存为标准句子卡（原句+中文译文），不再强切前2个词污染单词本
  let longZh = '';
  if (isLong) {
    try {
      const zhEl = S.shadow && S.shadow.getElementById('rv-sentence-zh');
      if (zhEl && !zhEl.classList.contains('rv-loading')) {
        const rawZh = String(zhEl.textContent || '').replace(/(?:初译\s*·\s*)?AI精修中…$/, '').trim();
        if (rawZh && !/^翻译失败|^扩展已更新|^翻译中/.test(rawZh)) longZh = rawZh;
      }
    } catch (_) {}
  }
  const savedWord = isLong ? headText.slice(0, 140) : headText;
  const srcInfo = buildSaveSourceMeta();
  const payload = {
    word: savedWord,
    ...(isLong ? { type: 'sentence' } : {}),
    ...(!isLong && S.current.result && S.current.result.lemma ? { lemma: S.current.result.lemma } : {}),
    phonetic: (S.current.result && S.current.result.phonetic) || '',
    pos: isLong ? '句子' : ((S.current.result && S.current.result.pos) || ''),
    meaning: (override && override.meaning) || (isLong && longZh) || (S.current.result && S.current.result.meaning) || '',
    defEn: (S.current.result && S.current.result.defEn) || '',
    // 义项选择器挑中的释义必须无条件覆盖
    forceMeaning: !!(override && override.forceMeaning),
    sentence: isLong ? headText.slice(0, 1000) : (S.current.sentence || ''),
    title: S.current.title || '',
    url: (S.current.fromCaption ? (S.hooks.ytUrlWithTimestamp ? S.hooks.ytUrlWithTimestamp(srcInfo.meta.videoTimeSec) : location.href) : (S.current.url || '')),
    sourceType: srcInfo.sourceType,
    meta: srcInfo.meta,
  };
  if (srcInfo.meta.videoTimeSec != null) payload.videoTimeSec = srcInfo.meta.videoTimeSec;
  if (srcInfo.meta.endTimeSec != null) payload.endTimeSec = srcInfo.meta.endTimeSec;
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
      if (S.current && S.current.head === headText) S.current.alreadySaved = true;
      if (res.created) {
        S.todayCount += 1;
        updateDock();
      }
      // 1.7 收藏成功且荧光开着：立即对刚收藏的词做单词补标（不等 storage.onChanged 的 2s 防抖），
      // 用户「收藏完低头看正文」马上能看到这个词被标出。只补纯单词（与生词本归一化口径
      // 一致）；长选区短语/句子卡不在此标，等 resync 按词表统一处理。随后把词写进
      // hlState.words 并重建合并正则——2s 后 onChanged 触发的 resync diff 会跳过它（不双标），
      // observer 的增量扫描也能立刻认识新词
      try {
        if (settings.pageHighlight && S.hlState && S.hlState.enabled && S.hlState.words) {
          const lw = String(savedWord || '').toLowerCase().trim();
          if (/^[a-z]{3,}$/.test(lw)) {
            S.hooks.hlMarkWordIn && S.hooks.hlMarkWordIn(document.body, savedWord);
            if (S.hlState.baseWords && S.hlState.baseWords.indexOf(lw) === -1) S.hlState.baseWords.push(lw);
            const mn = String((payload && payload.meaning) || '').replace(/\s+/g, ' ').trim();
            if (mn && S.hlState.meanings && !S.hlState.meanings.has(lw)) {
              S.hlState.meanings.set(lw, mn.length > 40 ? mn.slice(0, 40) + '…' : mn);
            }
            if (S.hlState.wordMeta && !S.hlState.wordMeta.has(lw)) {
              S.hlState.wordMeta.set(lw, {
                word: lw,
                phonetic: String((payload && payload.phonetic) || '').trim(),
                meaning: mn,
              });
            }
            if (S.hlState.words.indexOf(lw) === -1) {
              S.hlState.words.push(lw);
              S.hooks.hlBuildRegexFromWords && S.hooks.hlBuildRegexFromWords(S.hlState.words);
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
    S.saving = false;
  }
}

/** Bubble-active keyboard navigation (zero mouse needed: S save, 1-6/Enter pick sense, A speak, T translate, E/Tab details, P phrase/pin, C copy, Esc close) */
function handleBubbleKeydown(e) {
  if (!S.bubble || !S.bubble.classList.contains('rv-show') || !S.current) return false;
  if (e.ctrlKey || e.metaKey) return false;
  const k = e.key;
  const picker = S.shadow && S.shadow.getElementById('rv-picker');
  const pickerOpen = !!(picker && picker.childElementCount > 0);
  if (pickerOpen) {
    if (k === 'Escape') {
      e.preventDefault();
      picker.innerHTML = '';
      if (S.current.rect) positionBubble(S.current.rect);
      return true;
    }
    if (k === 'Enter') {
      const first = picker.querySelector('.rv-pick');
      if (first && first.id) {
        e.preventDefault();
        runAction(first.id);
        return true;
      }
    }
    if (/^[1-9]$/.test(k)) {
      const picks = picker.querySelectorAll('.rv-pick');
      const idx = Number(k) - 1;
      if (picks[idx] && picks[idx].id) {
        e.preventDefault();
        runAction(picks[idx].id);
        return true;
      }
    }
    return false;
  }
  if (e.altKey) return false;
  const low = String(k || '').toLowerCase();
  if (low === 's') {
    e.preventDefault();
    runAction('rv-save');
    return true;
  }
  if (low === 'a') {
    e.preventDefault();
    runAction(e.shiftKey ? 'rv-speak-sent' : 'rv-speak');
    return true;
  }
  if (low === 't') {
    if (S.shadow && S.shadow.getElementById('rv-sent')) {
      e.preventDefault();
      runAction('rv-sent');
      return true;
    }
    return false;
  }
  if (low === 'e' || k === 'Tab') {
    if (S.shadow && S.shadow.getElementById('rv-details-toggle')) {
      e.preventDefault();
      runAction('rv-details-toggle');
      return true;
    }
    return false;
  }
  if (low === 'p') {
    e.preventDefault();
    if (!e.shiftKey && S.current.phraseSnap && S.shadow && S.shadow.getElementById('rv-phrase-snap-use')) {
      runAction('rv-phrase-snap-use');
    } else {
      runAction('rv-pin');
    }
    return true;
  }
  if (low === 'c') {
    e.preventDefault();
    runAction('rv-copy');
    return true;
  }
  return false;
}

export {
  renderBubble,
  renderBubbleInner,
  runAction,
  handleBubbleKeydown,
  inferOfflineContextSense,
  pickTtsVoice,
  ttsActive,
  ttsStop,
  speakText,
  playEdgeTtsWithFallback,
  findWordRangeInContainer,
  wireActionDelegation,
  wireBubbleDrag,
  lookupAndShow,
  lookupAndShowInner,
  prefetchSelection,
  webTranslate,
  runSentenceTranslation,
  detectCurrentSourceType,
  buildSaveSourceMeta,
  saveCurrent,
};
