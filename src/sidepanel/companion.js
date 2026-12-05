// 当前内容 AI 伴读模块（Pre-Read CEFR 简报 · 句法/口语俚语解析 · 语音跟读对比 · SSE 流式）
import { showToast } from './toast.js';
import { normalizeWord, safeHttpUrl } from '../lib/storage.js';
import { putMediaClip, linkMediaToCard, hasIndexedDB } from '../lib/idb.js';
import { createLlmStreamClient } from './quiz-and-wrapup.js';
import { speakText } from './store.js';

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tokenizeWords(text) {
  const matches = String(text || '').toLowerCase().match(/[a-z][a-z'-]{1,30}/g);
  return matches || [];
}

function estimateLocalReadability(text, vocabList) {
  const tokens = tokenizeWords(text);
  const total = tokens.length;
  const unique = new Set(tokens);
  const knownSet = new Set(
    (Array.isArray(vocabList) ? vocabList : [])
      .filter((x) => x && x.pos !== '句')
      .map((x) => normalizeWord(x.word))
      .filter(Boolean)
  );
  let knownHits = 0;
  let unknownHits = 0;
  const unknownSamples = [];
  for (const w of unique) {
    if (knownSet.has(w)) knownHits += 1;
    else {
      unknownHits += 1;
      if (w.length >= 6 && unknownSamples.length < 12) unknownSamples.push(w);
    }
  }
  const avgLen = total ? tokens.reduce((s, w) => s + w.length, 0) / total : 0;
  let cefr = 'B1';
  if (avgLen >= 5.6 || unique.size > 160) cefr = 'C1';
  else if (avgLen >= 4.9 || unique.size > 90) cefr = 'B2';
  else if (avgLen < 4.2 && total < 60) cefr = 'A2';
  return {
    totalWords: total,
    uniqueWords: unique.size,
    knownInVocab: knownHits,
    unknownCount: unknownHits,
    cefr,
    keywords: unknownSamples.slice(0, 8),
  };
}

export function createCompanionController({ getVocabList, getSettings, onSavedWord }) {
  let ctx = {
    sourceType: 'article',
    url: '',
    title: '',
    text: '',
    meta: {},
  };
  let mediaRecorder = null;
  let recStream = null;
  let recChunks = [];
  let recUrl = '';
  let recBlob = null;
  let recording = false;
  const streamClient = createLlmStreamClient();

  const container = () => document.getElementById('companion');

  function stopStream() {
    streamClient.cancel();
    if (recStream) {
      try {
        recStream.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      recStream = null;
    }
  }

  function renderContextHeader() {
    const metaEl = document.getElementById('cmp-ctx-meta');
    const txtEl = document.getElementById('cmp-text');
    if (!metaEl || !txtEl) return;
    const badgeMap = {
      youtube: '🎬 YouTube',
      twitch: '🎮 Twitch',
      tweet: '𝕏 Thread/推文',
      article: '📰 文章',
      pdf: '📄 PDF',
      epub: '📖 ePub',
    };
    const badge = badgeMap[ctx.sourceType] || '📄 网页';
    const title = ctx.title || ctx.url || '未检测到正文，可手动粘贴英文段落';
    metaEl.innerHTML = `<span class="cmp-badge">${esc(badge)}</span><span class="cmp-title" title="${esc(ctx.url || title)}">${esc(title)}</span>`;
    if (ctx.text && !txtEl.dataset.userEdited) {
      txtEl.value = ctx.text;
    }
  }

  async function fetchActivePageContext() {
    const statusEl = document.getElementById('cmp-status');
    if (statusEl) statusEl.textContent = '正在读取当前标签页内容…';
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) {
        if (statusEl) statusEl.textContent = '未找到活动标签页，可手动粘贴文本分析';
        return;
      }
      let pageRes = null;
      try {
        pageRes = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_CONTEXT_FOR_COMPANION' });
      } catch (_) {
        pageRes = null;
      }
      if (pageRes && pageRes.ok) {
        ctx = {
          sourceType: String(pageRes.sourceType || 'article'),
          url: safeHttpUrl(pageRes.url || tab.url || ''),
          title: String(pageRes.title || tab.title || ''),
          text: String(pageRes.text || '').slice(0, 8000),
          meta: pageRes.meta && typeof pageRes.meta === 'object' ? pageRes.meta : {},
        };
      } else {
        ctx = {
          sourceType: /youtube\.com/i.test(tab.url || '') ? 'youtube'
            : /twitch\.tv/i.test(tab.url || '') ? 'twitch'
            : /(?:x|twitter)\.com/i.test(tab.url || '') ? 'tweet' : 'article',
          url: safeHttpUrl(tab.url || ''),
          title: String(tab.title || ''),
          text: ctx.text || '',
          meta: {},
        };
      }
      const txtEl = document.getElementById('cmp-text');
      if (txtEl && ctx.text) {
        delete txtEl.dataset.userEdited;
        txtEl.value = ctx.text;
      }
      renderContextHeader();
      if (statusEl) {
        statusEl.textContent = ctx.text
          ? `已捕获 ${ctx.text.length} 字符上下文`
          : '该页面未开启脚本或暂无正文，可直接粘贴英文段落';
      }
      const st = getSettings ? getSettings() : {};
      if (ctx.text && (!st || st.preReadBrief !== false)) {
        await runPreReadBrief();
      }
    } catch (e) {
      if (statusEl) statusEl.textContent = '读取失败：' + ((e && e.message) || e);
    }
  }

  function renderBriefView(out, res, localStats, streamText = '') {
    const brief = (res && res.brief && typeof res.brief === 'object') ? res.brief : (res && typeof res === 'object' ? res : {});
    const stats = (brief.stats && typeof brief.stats === 'object') ? brief.stats : {};
    const cefr = brief.level || res?.cefr || localStats.cefr;
    const summary = streamText || (brief.summary ? String(brief.summary) : (res?.summary ? String(res.summary) : ''));
    const rawTerms = Array.isArray(brief.keyTerms) && brief.keyTerms.length
      ? brief.keyTerms
      : (Array.isArray(res?.terms) && res.terms.length ? res.terms : localStats.keywords.map((w) => ({ word: w, meaning: '' })));
    const rawFin = Array.isArray(brief.finHits) ? brief.finHits : (Array.isArray(brief.financeTerms) ? brief.financeTerms : []);
    const totalWords = stats.totalTokens ?? brief.totalWords ?? localStats.totalWords;
    const uniqueWords = stats.uniqueWords ?? brief.uniqueWords ?? localStats.uniqueWords;
    const savedCount = stats.savedInText ?? brief.savedCount ?? localStats.knownInVocab;
    const chipsHtml = rawTerms.slice(0, 12).map((t) => {
      const w = typeof t === 'string' ? t : (t && t.word) || '';
      const m = typeof t === 'object' && t && t.meaning ? ` · ${t.meaning}` : '';
      return `<button type="button" class="cmp-term-chip" data-word="${esc(w)}" title="点击查词并收藏">${esc(w)}${esc(m)}</button>`;
    }).join('');
    const finHtml = rawFin.length
      ? `<div class="cmp-terms">${rawFin.slice(0, 6).map((f) => `<button type="button" class="cmp-term-chip" data-word="${esc(f.word)}" title="${esc(f.note || '')}">${esc(f.word)} · ${esc(f.zh || '')}</button>`).join('')}</div>`
      : '';
    out.innerHTML = `<div class="cmp-stat-row">
      <span>词数 <b>${totalWords}</b></span>
      <span>去重 <b>${uniqueWords}</b></span>
      <span>难度 <b>${esc(cefr)}</b></span>
      <span>已收藏命中 <b>${savedCount}</b></span>
    </div>
    ${summary ? `<p class="cmp-summary">${esc(summary)}</p>` : ''}
    ${chipsHtml ? `<div class="cmp-terms">${chipsHtml}</div>` : ''}
    ${finHtml}`;
  }

  async function runPreReadBrief() {
    const out = document.getElementById('cmp-brief-body');
    const txtEl = document.getElementById('cmp-text');
    const text = String((txtEl && txtEl.value) || ctx.text || '').trim();
    if (!out) return;
    if (!text) {
      out.innerHTML = '<p class="cmp-muted">暂无英文文本。打开文章/视频/推文后点击「读取当前页」，或在下方粘贴文本。</p>';
      return;
    }
    const localStats = estimateLocalReadability(text, getVocabList ? getVocabList() : []);
    out.innerHTML = `<div class="cmp-stat-row">
      <span>词数 <b>${localStats.totalWords}</b></span>
      <span>去重 <b>${localStats.uniqueWords}</b></span>
      <span>预估 <b>${esc(localStats.cefr)}</b></span>
      <span>生词本命中 <b>${localStats.knownInVocab}</b></span>
    </div><p class="cmp-muted">正在生成术语与重点摘要…</p>`;

    const payload = {
      text: text.slice(0, 6000),
      url: ctx.url,
      title: ctx.title,
      domain: ctx.sourceType,
    };

    const fallbackSend = async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'PRE_READ_BRIEF', ...payload }).catch(() => null);
        if (res && res.ok) renderBriefView(out, res, localStats);
      } catch (_) {}
    };

    let partialData = null;
    let streamBuf = '';
    const started = streamClient.start('PRE_READ_BRIEF', payload, {
      onPartial(data) {
        partialData = data || null;
        renderBriefView(out, partialData, localStats, streamBuf);
      },
      onDelta(chunk) {
        streamBuf += String(chunk || '');
        renderBriefView(out, partialData, localStats, streamBuf);
      },
      onDone(finalData) {
        if (finalData && finalData.ok !== false) renderBriefView(out, finalData, localStats);
        else fallbackSend();
      },
      onError() {
        fallbackSend();
      },
    });
    if (!started) await fallbackSend();
  }

  function renderBreakdownResult(out, kind, res) {
    if (kind === 'syntax') {
      if (!res || !res.ok) {
        out.innerHTML = `<p class="cmp-err">${esc((res && res.error) || '句法拆解失败，请在设置中启用本机/云端模型')}</p>`;
        return;
      }
      const b = res.breakdown || {};
      const clauses = Array.isArray(b.clauses) ? b.clauses : [];
      const keywords = Array.isArray(b.keywords) ? b.keywords : [];
      out.innerHTML = `
        ${b.translation ? `<p class="cmp-ai-block"><strong>整句理解</strong> ${esc(b.translation)}</p>` : ''}
        ${b.structure ? `<p class="cmp-ai-block"><strong>主干结构</strong> ${esc(b.structure)}</p>` : ''}
        ${clauses.length ? `<ul class="cmp-ai-list">${clauses.map((c) => `<li><b>${esc(c.role || '成分')}</b>: ${esc(c.text || '')}${c.explain || c.note ? ` — ${esc(c.explain || c.note)}` : ''}</li>`).join('')}</ul>` : ''}
        ${keywords.length ? `<div class="cmp-terms">${keywords.map((k) => `<button type="button" class="cmp-term-chip" data-word="${esc(k.word || k)}">${esc(k.word || k)}${k.meaning ? ` · ${esc(k.meaning)}` : ''}</button>`).join('')}</div>` : ''}
      `;
      return;
    }
    if (!res || !res.ok) {
      out.innerHTML = `<p class="cmp-err">${esc((res && res.error) || '口语解析失败，请在设置中启用模型或更新 SW')}</p>`;
      return;
    }
    const n = (res.notes && typeof res.notes === 'object' && !Array.isArray(res.notes)) ? res.notes : {};
    const reductions = Array.isArray(n.reductions) ? n.reductions : [];
    const slang = Array.isArray(n.slang) ? n.slang : [];
    const headHtml = (n.naturalZh || n.tone)
      ? `<p class="cmp-ai-block"><strong>地道意译${n.tone ? ` (${esc(n.tone)})` : ''}</strong> ${esc(n.naturalZh || '')}</p>`
      : '';
    const redHtml = reductions.length
      ? `<ul class="cmp-ai-list">${reductions.map((r) => `<li><b>${esc(r.spoken)}</b> → ${esc(r.standard)}${r.note ? `（${esc(r.note)}）` : ''}</li>`).join('')}</ul>`
      : '';
    const slangHtml = slang.length
      ? `<div class="cmp-terms">${slang.map((s) => `<button type="button" class="cmp-term-chip" data-word="${esc(s.term)}" title="${esc(s.meaning || '')}">${esc(s.term)} · ${esc(s.meaning || '')}</button>`).join('')}</div>`
      : '';
    out.innerHTML = (headHtml || redHtml || slangHtml)
      ? (headHtml + redHtml + slangHtml)
      : '<p class="cmp-muted">未检测到明显连读或俚语点。</p>';
  }

  async function runBreakdown(kind) {
    const out = document.getElementById('cmp-ai-out');
    const txtEl = document.getElementById('cmp-text');
    const text = String((txtEl && txtEl.value) || '').trim();
    if (!out) return;
    if (!text) {
      showToast('请先读取当前页或粘贴英文文本', { type: 'warn' });
      return;
    }
    out.innerHTML = '<p class="cmp-muted">AI 正在解析，请稍候…</p>';
    const msgType = kind === 'syntax' ? 'LLM_SYNTAX_BREAKDOWN' : 'LLM_SPOKEN_NOTES';
    const payload = kind === 'syntax'
      ? { text: text.slice(0, 1200), domain: ctx.sourceType }
      : { text: text.slice(0, 800), platform: ctx.sourceType, domain: ctx.sourceType, context: ctx.title || '' };

    const fallbackSend = async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: msgType, ...payload });
        renderBreakdownResult(out, kind, res);
      } catch (e) {
        out.innerHTML = `<p class="cmp-err">调用失败：${esc((e && e.message) || e)}</p>`;
      }
    };

    let streamBuf = '';
    const started = streamClient.start(msgType, payload, {
      onDelta(chunk) {
        streamBuf += String(chunk || '');
        out.innerHTML = `<p class="cmp-ai-block cmp-streaming">${esc(streamBuf)}</p>`;
      },
      onDone(finalData) {
        if (finalData && typeof finalData === 'object') renderBreakdownResult(out, kind, finalData);
        else fallbackSend();
      },
      onError() {
        fallbackSend();
      },
    });
    if (!started) await fallbackSend();
  }

  async function quickLookupAndSave(word) {
    const w = String(word || '').trim();
    if (!w) return;
    try {
      const txtEl = document.getElementById('cmp-text');
      const sentence = String((txtEl && txtEl.value) || '').slice(0, 400);
      const res = await chrome.runtime.sendMessage({ type: 'LOOKUP', word: w, sentence });
      if (!res || !res.meaning) {
        showToast(`未查到「${w}」`, { type: 'warn' });
        return;
      }
      const saveRes = await chrome.runtime.sendMessage({
        type: 'SAVE_WORD',
        entry: {
          word: res.word || w,
          phonetic: res.phonetic || '',
          pos: res.pos || '',
          meaning: res.meaning || '',
          defEn: res.defEn || '',
          sentence,
          title: ctx.title || '',
          url: ctx.url || '',
          sourceType: ctx.sourceType || 'article',
          meta: ctx.meta || {},
        },
      });
      if (saveRes && saveRes.ok) {
        showToast(`已收藏 ${res.word || w}：${res.meaning}`, { type: 'ok' });
        if (typeof onSavedWord === 'function') onSavedWord();
      } else {
        showToast('收藏失败', { type: 'err' });
      }
    } catch (e) {
      showToast('操作失败：' + ((e && e.message) || e), { type: 'err' });
    }
  }

  async function toggleRecording() {
    const btn = document.getElementById('btn-cmp-record');
    const audioEl = document.getElementById('cmp-shadow-audio');
    if (!btn) return;
    if (recording && mediaRecorder) {
      try { mediaRecorder.stop(); } catch (_) {}
      recording = false;
      btn.textContent = '🎙 开始跟读录音';
      btn.classList.remove('active');
      return;
    }
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast('当前环境不支持麦克风录音', { type: 'err' });
        return;
      }
      recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recChunks = [];
      mediaRecorder = new MediaRecorder(recStream);
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunks.push(ev.data);
      };
      mediaRecorder.onstop = () => {
        stopStream();
        if (recUrl) { try { URL.revokeObjectURL(recUrl); } catch (_) {} recUrl = ''; }
        recBlob = null;
        if (recChunks.length && audioEl) {
          recBlob = new Blob(recChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
          recUrl = URL.createObjectURL(recBlob);
          audioEl.src = recUrl;
          audioEl.classList.remove('hidden');
          document.getElementById('btn-cmp-save-shadow')?.classList.remove('hidden');
          audioEl.play().catch(() => {});
        }
      };
      mediaRecorder.start();
      recording = true;
      btn.textContent = '⏹ 停止并回放';
      btn.classList.add('active');
    } catch (e) {
      stopStream();
      recording = false;
      showToast('无法启用麦克风：' + ((e && e.message) || e), { type: 'err' });
    }
  }

  async function saveShadowingCard() {
    if (!recBlob) {
      showToast('请先录制一段跟读音频', { type: 'warn' });
      return;
    }
    const txtEl = document.getElementById('cmp-text');
    const sample = String((txtEl && txtEl.value) || ctx.text || '').trim().slice(0, 280);
    if (!sample) {
      showToast('请先输入或提取一段跟读文本', { type: 'warn' });
      return;
    }
    const btn = document.getElementById('btn-cmp-save-shadow');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      const utteranceId = `shadow_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      if (hasIndexedDB()) {
        await putMediaClip({
          utteranceId,
          sourceType: ctx.sourceType || 'manual',
          url: ctx.url || '',
          mimeType: recBlob.type || 'audio/webm',
          blob: recBlob,
          createdAt: Date.now(),
        });
      }
      const saveRes = await chrome.runtime.sendMessage({
        type: 'SAVE_WORD',
        entry: {
          word: sample.slice(0, 80),
          meaning: '跟读录音练习',
          pos: '句',
          sentence: sample,
          url: ctx.url || '',
          title: ctx.title || '伴读跟读',
          audioClipId: utteranceId,
          sourceType: ctx.sourceType || 'manual',
          meta: { ...(ctx.meta || {}), audioClipId: utteranceId, shadowing: true },
        },
      });
      if (saveRes && saveRes.ok) {
        if (hasIndexedDB() && saveRes.item && saveRes.item.id) {
          await linkMediaToCard(utteranceId, saveRes.item.id).catch(() => {});
        }
        showToast('已保存跟读录音到生词本', { type: 'ok' });
        if (typeof onSavedWord === 'function') onSavedWord();
      } else {
        showToast('保存跟读卡失败', { type: 'err' });
      }
    } catch (e) {
      showToast('保存失败：' + ((e && e.message) || e), { type: 'err' });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
    }
  }

  function bindEvents() {
    const root = container();
    if (!root || root.dataset.bound === '1') return;
    root.dataset.bound = '1';

    document.getElementById('btn-cmp-refresh')?.addEventListener('click', fetchActivePageContext);
    document.getElementById('btn-cmp-brief')?.addEventListener('click', runPreReadBrief);
    document.getElementById('btn-cmp-syntax')?.addEventListener('click', () => runBreakdown('syntax'));
    document.getElementById('btn-cmp-spoken')?.addEventListener('click', () => runBreakdown('spoken'));
    document.getElementById('btn-cmp-record')?.addEventListener('click', toggleRecording);
    document.getElementById('btn-cmp-save-shadow')?.addEventListener('click', saveShadowingCard);
    document.getElementById('btn-cmp-speak')?.addEventListener('click', () => {
      const txtEl = document.getElementById('cmp-text');
      const sample = String((txtEl && txtEl.value) || '').trim().slice(0, 500);
      if (!sample) { showToast('没有可朗读的文本', { type: 'warn' }); return; }
      speakText(sample);
    });
    document.getElementById('cmp-text')?.addEventListener('input', (ev) => {
      ev.target.dataset.userEdited = '1';
    });
    root.addEventListener('click', (ev) => {
      const chip = ev.target.closest('.cmp-term-chip');
      if (chip && chip.dataset.word) {
        quickLookupAndSave(chip.dataset.word);
      }
    });
  }

  function open() {
    bindEvents();
    fetchActivePageContext();
  }

  return { open, fetchActivePageContext, stopStream };
}
