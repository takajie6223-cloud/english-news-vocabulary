// 复习微测验兜底生成、今日 Obsidian 日报导出与 SW SSE 流式端口客户端

function cleanStr(v) {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function pickDistractors(cards, targetCard, targetMeaning, count = 3) {
  const pool = [];
  const seen = new Set([targetMeaning]);
  for (const c of cards) {
    if (!c || c === targetCard || c.pos === '句') continue;
    const m = cleanStr(c.meaning);
    if (!m || seen.has(m)) continue;
    seen.add(m);
    pool.push(m);
    if (pool.length >= count * 2) break;
  }
  const fallbackPool = [
    'adj. 临时的；短暂的',
    'v. 缓解；减轻',
    'n. 波动；起伏',
    'v. 抑制；约束',
    'n. 共识；一致意见',
  ];
  for (const f of fallbackPool) {
    if (pool.length >= count) break;
    if (!seen.has(f)) {
      seen.add(f);
      pool.push(f);
    }
  }
  return pool.slice(0, count);
}

/**
 * 本地离线 5–8 题微测验兜底生成器（上下文完形填空 + 4 选 1 释义辨析混合）。
 * 保证与 SW `QUIZ_GEN` 输出同一结构：{ cardId, word, type: 'cloze'|'choice', prompt, options?, answer, hint }。
 */
export function generateLocalQuizFallback(cards, makeClozeFn) {
  const list = Array.isArray(cards) ? cards.filter((c) => c && c.pos !== '句' && cleanStr(c.word)) : [];
  if (!list.length) return [];
  const selected = list.slice(0, Math.min(8, Math.max(5, list.length)));
  const items = [];

  for (let i = 0; i < selected.length; i += 1) {
    const c = selected[i];
    const word = cleanStr(c.word);
    const meaning = cleanStr(c.meaning) || '（暂无释义）';
    const sentence = cleanStr(c.sentence);
    const clozePrompt = sentence && typeof makeClozeFn === 'function' ? makeClozeFn(sentence, word) : null;

    if (clozePrompt && i % 2 === 0) {
      items.push({
        cardId: c.id,
        word,
        type: 'cloze',
        prompt: clozePrompt,
        answer: word,
        hint: meaning,
      });
    } else {
      const distractors = pickDistractors(list, c, meaning, 3);
      const rawOpts = [meaning, ...distractors];
      // 确定性洗牌，避免每次正确答案固定在首位
      const rot = (word.charCodeAt(0) + i) % rawOpts.length;
      const options = rawOpts.slice(rot).concat(rawOpts.slice(0, rot));
      items.push({
        cardId: c.id,
        word,
        type: 'choice',
        prompt: sentence || `${word}${c.phonetic ? ` ${c.phonetic}` : ''}`,
        options,
        answer: meaning,
        hint: sentence ? `语境：${sentence}` : '',
      });
    }
  }
  return items;
}

/**
 * 生成今日 Obsidian 复习复盘日报 Markdown（YAML frontmatter + KPI + 错词复盘 + 易混/搭配表）。
 */
export function exportSessionDailyMarkdown({
  dateStr,
  reviewedCount = 0,
  againCount = 0,
  goodCount = 0,
  easyCount = 0,
  hardCount = 0,
  cardsById,
  againIds = [],
  confusablePairs = [],
} = {}) {
  const dStr = cleanStr(dateStr) || new Date().toISOString().slice(0, 10);
  const total = Number(reviewedCount) || (againCount + hardCount + goodCount + easyCount);
  const passCount = Math.max(0, total - againCount);
  const acc = total > 0 ? Math.round((passCount / total) * 100) : 100;

  const lines = [
    '---',
    `date: ${dStr}`,
    `reviewed: ${total}`,
    `accuracy: ${acc}%`,
    'tags:',
    '  - english',
    '  - daily-review',
    '---',
    '',
    `# ${dStr} 英语复习日报`,
    '',
    '> [!summary] 本轮战绩',
    `> - 复习词数：**${total}** · 记住率：**${acc}%**`,
    `> - 评分分布：太简单 ${easyCount} · 记得 ${goodCount} · 模糊 ${hardCount} · 忘了 ${againCount}`,
    '',
  ];

  const getCard = (id) => {
    if (!cardsById) return null;
    return typeof cardsById.get === 'function' ? cardsById.get(id) : cardsById[id];
  };

  const uniqueAgain = [...new Set(Array.isArray(againIds) ? againIds : [])];
  if (uniqueAgain.length) {
    lines.push('## 高危错词复盘', '', '| 单词 | 释义 | 原文语境 | 遗忘次数 |', '| --- | --- | --- | --- |');
    for (const id of uniqueAgain) {
      const c = getCard(id);
      if (!c) continue;
      const w = cleanStr(c.word).replace(/\|/g, '\\|');
      const m = cleanStr(c.meaning).replace(/\|/g, '\\|');
      const s = cleanStr(c.sentence).slice(0, 120).replace(/\|/g, '\\|');
      const lapses = Number(c.lapses) || 1;
      lines.push(`| [[${w}]] | ${m} | ${s || '—'} | ${lapses} |`);
    }
    lines.push('');
  } else {
    lines.push('> [!check] 本轮零遗忘，记忆保持稳固。', '');
  }

  if (Array.isArray(confusablePairs) && confusablePairs.length) {
    lines.push('## 易混词与常见搭配巩固', '');
    for (const pair of confusablePairs.slice(0, 12)) {
      if (typeof pair === 'string') {
        lines.push(`- ${pair}`);
      } else if (pair && pair.word) {
        const rhs = pair.partner || pair.colloc || pair.note || '';
        lines.push(`- **${cleanStr(pair.word)}**${rhs ? ` ↔ ${cleanStr(rhs)}` : ''}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * 封装 chrome.runtime.connect({ name: 'llm-stream' }) SSE 流式端口客户端。
 * 若运行时无 connect 接口或端口断开，自动通过 onError 回调通知调用方回退普通 sendMessage。
 */
export function createLlmStreamClient() {
  let port = null;
  let activeId = '';
  let reqSeq = 0;

  function disconnectPort() {
    if (port) {
      try { port.disconnect(); } catch (_) {}
      port = null;
    }
    activeId = '';
  }

  function start(type, payload = {}, handlers = {}) {
    disconnectPort();
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.connect !== 'function') {
      handlers.onError?.(new Error('stream unavailable'));
      return false;
    }
    const id = `llm_${++reqSeq}_${Date.now()}`;
    activeId = id;
    let settled = false;

    try {
      port = chrome.runtime.connect({ name: 'llm-stream' });
    } catch (err) {
      activeId = '';
      handlers.onError?.(err);
      return false;
    }

    const onMsg = (msg) => {
      if (!msg || (msg.id && msg.id !== id)) return;
      if (msg.event === 'partial') {
        handlers.onPartial?.(msg.data);
      } else if (msg.event === 'delta') {
        handlers.onDelta?.(msg.delta ?? msg.text ?? msg.data);
      } else if (msg.event === 'done') {
        settled = true;
        disconnectPort();
        handlers.onDone?.(msg.data);
      } else if (msg.event === 'error') {
        settled = true;
        disconnectPort();
        const errMsg = msg.error ?? (msg.data && msg.data.error) ?? msg.data ?? 'stream error';
        handlers.onError?.(new Error(String(errMsg)));
      }
    };

    const onDisconnect = () => {
      port = null;
      if (!settled && activeId === id) {
        activeId = '';
        handlers.onError?.(new Error('stream disconnected'));
      }
    };

    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(onDisconnect);

    try {
      port.postMessage({ action: 'start', id, type, payload });
      return true;
    } catch (err) {
      disconnectPort();
      handlers.onError?.(err);
      return false;
    }
  }

  function cancel() {
    if (port && activeId) {
      try { port.postMessage({ action: 'cancel', id: activeId }); } catch (_) {}
    }
    disconnectPort();
  }

  return { start, cancel };
}
