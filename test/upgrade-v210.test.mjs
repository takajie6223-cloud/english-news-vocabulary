/**
 * v2.1.0 全链路专项验收套件：
 * 1. 跨文件消息协议一致性静态校验（content/sidepanel/popup/options -> service-worker/livecap）
 * 2. Manifest v2.1.0 合规性（X/YouTube/Twitch 开箱覆盖、commands <= 4 suggested_key、无放宽 CSP）
 * 3. Edge TTS v2.1.0（美/英音解析、离线 0ms 快退、冷启动并发单连接复用防竞态、prefetch 限流）
 * 4. Lookup v2.1.0（不规则动词/所有格/英美拼写、Edge 免费翻译与哨兵批量合并防 429、词形归并 upsertWord）
 * 5. Vocab v2.1.0（FSRS 每日复习上限/保留率排序/今日毕业计入、mergeJsonBackup 无损合并、非 IDB Anki 推送无死锁）
 * 6. Video v2.1.0（Whisper 幻觉过滤、词级重叠去重、按需音频缓存、Twitch/X 适配器补齐）
 * 7. Playwright 真实浏览器零报错校验（popup.html / options.html 默认折叠与展开 / sidepanel.html 今日进度条）
 *
 * 运行: node test/upgrade-v210.test.mjs
 */
import http from 'http';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { dirname, join, extname } from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';

import {
  resolveEdgeVoice,
  synthesizeEdgeTts,
  prefetchEdgeTts,
  getEdgeTtsStats,
  resetEdgeTtsCircuit,
} from '../src/background/edge-tts.js';
import { lemmaCandidates } from '../src/content/lemma.js';
import {
  countLearnedNewToday,
  countReviewedToday,
  applyDailyReviewLimit,
  sortByRetentionUrgency,
  formatDueCountdown,
} from '../src/lib/srs.js';
import { mergeJsonBackup } from '../src/lib/export.js';
import { cleanTranscript, createRingBuffer } from '../src/offscreen/vad-ring.js';
import { dedupLeadingOverlap } from '../src/offscreen/whisper-client.js';
import { edgeFreeTranslate } from '../src/background/translate-llm.js';

const root = dirname(fileURLToPath(import.meta.url));
const extDir = join(root, '..');

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// 1. Cross-file message protocol consistency check
{
  const swSrc = readFileSync(join(extDir, 'src/background/service-worker.js'), 'utf8');
  const lcSrc = readFileSync(join(extDir, 'src/background/livecap-coordinator.js'), 'utf8');
  const handledTypes = new Set();
  for (const m of swSrc.matchAll(/case\s+['"]([A-Z][A-Z0-9_]+)['"]\s*:/g)) handledTypes.add(m[1]);
  for (const m of lcSrc.matchAll(/type\s*===?\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) handledTypes.add(m[1]);

  const dirs = ['src/content', 'src/sidepanel', 'src/popup', 'src/options'];
  const sentTypes = new Map();
  const NON_SW_TYPES = new Set([
    'OFFSCREEN_CAP_EVENT',
    'OFFSCREEN_CAP_PING',
    'OFFSCREEN_PERSIST_CLIP',
    'OFFSCREEN_START_CAP',
    'OFFSCREEN_STOP_CAP',
    'OFFSCREEN_UPDATE_KEYTERMS',
    'SEEK_VIDEO_TIME',
    'SITE_GATE_UPDATED',
    'SETTINGS_UPDATED',
    'CARD_UPDATED',
    'DOCK_VISIBILITY',
    'OPEN_COMPANION_TAB',
    'LIVE_CAP_STATE',
    'LIVE_CAP_UPDATE',
    'REVIEW_MODE',
  ]);
  for (const rel of dirs) {
    const dir = join(extDir, rel);
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.js')) continue;
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/chrome\.runtime\.sendMessage\(\s*\{[\s\S]{0,160}?type\s*:\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) {
        const t = m[1];
        if (NON_SW_TYPES.has(t) || t.startsWith('CMD_') || t.startsWith('RV_YT_')) continue;
        if (!sentTypes.has(t)) sentTypes.set(t, `${rel}/${f}`);
      }
    }
  }
  const missing = [];
  for (const [t, loc] of sentTypes.entries()) {
    if (!handledTypes.has(t)) missing.push(`${t} (${loc})`);
  }
  check(
    '跨文件消息协议一致：所有 sendMessage type 均在 SW/coordinator 有对应 handler',
    missing.length === 0 && sentTypes.size >= 15,
    missing.length ? `缺失: ${missing.join(', ')}` : `已校验 ${sentTypes.size} 种消息`
  );
}

// 2. Manifest v2.1.0 & MV3 compliance
{
  const mf = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
  const hp = Array.isArray(mf.host_permissions) ? mf.host_permissions : [];
  const csMatches = (mf.content_scripts || []).flatMap((c) => c.matches || []);
  const cmds = mf.commands || {};
  const suggestedCount = Object.values(cmds).filter((c) => c && c.suggested_key).length;
  const cspStr = JSON.stringify(mf.content_security_policy || {});

  check('manifest.json version === 2.1.0', mf.version === '2.1.0', `got=${mf.version}`);
  check(
    'manifest.json 默认覆盖 X / YouTube / Twitch 与免费 Edge 翻译域名',
    hp.includes('https://*.twitch.tv/*') &&
      hp.includes('https://*.youtube-nocookie.com/*') &&
      hp.includes('https://edge.microsoft.com/*') &&
      hp.includes('https://api-edge.cognitive.microsofttranslator.com/*') &&
      csMatches.includes('https://*.twitch.tv/*') &&
      csMatches.includes('https://*.youtube-nocookie.com/*')
  );
  check(
    'manifest.json commands 含 toggle-reader / speak-selection / toggle-livecap 且 suggested_key <= 4 且无放宽 CSP',
    Boolean(cmds['toggle-reader'] && cmds['speak-selection'] && cmds['toggle-livecap']) &&
      suggestedCount <= 4 &&
      !cspStr.includes('wasm-unsafe-eval'),
    `suggestedCount=${suggestedCount}`
  );
}

// 3. Edge TTS v2.1.0 (accent, offline fast-fail, cold pooled WS concurrency)
{
  check(
    'edge-tts resolveEdgeVoice 美/英音默认映射正确',
    resolveEdgeVoice('', 'us') === 'en-US-JennyNeural' &&
      resolveEdgeVoice('', 'uk') === 'en-GB-SoniaNeural' &&
      resolveEdgeVoice('en-GB-RyanNeural', 'uk') === 'en-GB-RyanNeural'
  );

  resetEdgeTtsCircuit();
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });
    const t0 = Date.now();
    const offRes = await synthesizeEdgeTts({ text: 'offline test', accent: 'us' });
    const elapsed = Date.now() - t0;
    check(
      'edge-tts 断网 0ms 快速返回 offline + fallback',
      offRes && offRes.ok === false && offRes.offline === true && offRes.fallback === true && elapsed < 100,
      `elapsed=${elapsed}ms res=${JSON.stringify(offRes)}`
    );
    const pfOff = await prefetchEdgeTts(['one', 'two']);
    check('edge-tts prefetch 断网静默跳过', pfOff && pfOff.ok === true && pfOff.queued === 0);
  } finally {
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete globalThis.navigator;
  }

  // Pooled WebSocket cold concurrency: 2 simultaneous calls must share 1 WS handshake
  resetEdgeTtsCircuit();
  const origWs = globalThis.WebSocket;
  let wsCreated = 0;
  class FakeEdgeWs {
    constructor() {
      wsCreated += 1;
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      setTimeout(() => {
        this.readyState = 1;
        if (this.onopen) this.onopen({});
      }, 15);
    }
    send(msg) {
      const m = /X-RequestId:([^\r\n]+)/i.exec(String(msg || ''));
      if (!m) return;
      const rid = m[1].trim();
      setTimeout(() => {
        const header = `X-RequestId:${rid}\r\nPath:audio\r\nContent-Type:audio/mpeg\r\n`;
        const hBytes = new TextEncoder().encode(header);
        const payload = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
        const frame = new Uint8Array(2 + hBytes.length + payload.length);
        frame[0] = (hBytes.length >> 8) & 0xff;
        frame[1] = hBytes.length & 0xff;
        frame.set(hBytes, 2);
        frame.set(payload, 2 + hBytes.length);
        if (this.onmessage) this.onmessage({ data: frame.buffer });
        if (this.onmessage) this.onmessage({ data: `X-RequestId:${rid}\r\nPath:turn.end\r\n\r\n` });
      }, 10);
    }
    close() {
      this.readyState = 3;
    }
  }
  try {
    globalThis.WebSocket = FakeEdgeWs;
    const [r1, r2] = await Promise.all([
      synthesizeEdgeTts({ text: 'alpha', accent: 'us' }),
      synthesizeEdgeTts({ text: 'beta', accent: 'uk' }),
    ]);
    const st = getEdgeTtsStats();
    check(
      'edge-tts 冷启动双并发复用单条 WebSocket 且零失败',
      r1.ok && r2.ok && wsCreated === 1 && st.consecutiveFailures === 0,
      `wsCreated=${wsCreated} r1=${r1.ok} r2=${r2.ok} fails=${st.consecutiveFailures}`
    );
  } finally {
    resetEdgeTtsCircuit();
    globalThis.WebSocket = origWs;
  }
}

// 4. Lookup v2.1.0 (irregular lemmas, Edge free MT, sentinel batch MT, lemma dedup)
{
  check(
    'lemma.js 不规则动词/复数/所有格/英美拼写还原命中',
    lemmaCandidates('went').includes('go') &&
      lemmaCandidates('sought').includes('seek') &&
      lemmaCandidates('withdrew').includes('withdraw') &&
      lemmaCandidates('children').includes('child') &&
      lemmaCandidates("Fed's").includes('fed') &&
      lemmaCandidates('colour').includes('color') &&
      lemmaCandidates('analyse').includes('analyze')
  );

  // Mock edgeFreeTranslate without API key
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('edge.microsoft.com/translate/auth')) {
        return { ok: true, status: 200, text: async () => 'aaa.bbb.ccc' };
      }
      if (String(url).includes('api-edge.cognitive.microsofttranslator.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ translations: [{ text: '美联储维持利率不变。' }] }],
        };
      }
      throw new Error('unexpected url: ' + url);
    };
    const out = await edgeFreeTranslate('The Federal Reserve held rates steady.');
    check('translate-llm edgeFreeTranslate 免费无 Key 翻译成功', out === '美联储维持利率不变。', out);
  } finally {
    globalThis.fetch = origFetch;
  }

  // SW integration: sentinel batching (3 texts -> 1 HTTP request) + lemma dedup upsertWord
  const store = new Map();
  let mtReqCount = 0;
  const swChrome = {
    runtime: {
      id: 'v210test',
      getURL: (p) => 'chrome-extension://v210test/' + p,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener() {} },
      onConnect: { addListener() {} },
      sendMessage: async () => ({ ok: true }),
      getManifest: () => JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8')),
    },
    storage: {
      sync: {
        get: async (k) => {
          if (typeof k === 'string') return { [k]: store.get('sync:' + k) };
          return { settings: store.get('sync:settings') };
        },
        set: async (o) => { for (const [k, v] of Object.entries(o)) store.set('sync:' + k, v); },
        remove: async () => {},
      },
      local: {
        get: async (k) => {
          if (typeof k === 'string') return { [k]: store.get('local:' + k) };
          if (Array.isArray(k)) {
            const out = {};
            for (const key of k) out[key] = store.get('local:' + key);
            return out;
          }
          return {};
        },
        set: async (o) => { for (const [k, v] of Object.entries(o)) store.set('local:' + k, v); },
        remove: async (k) => { store.delete('local:' + k); },
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create() {}, clear: async () => {}, onAlarm: { addListener() {} } },
    notifications: { create() {}, onClicked: { addListener() {} } },
    commands: { onCommand: { addListener() {} } },
    contextMenus: { removeAll(cb) { cb && cb(); }, create() {}, onClicked: { addListener() {} } },
    tabs: { query: async () => [], sendMessage: async () => ({}), onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {} },
  };
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  try {
    globalThis.chrome = swChrome;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith('chrome-extension://v210test/')) {
        const rel = u.slice('chrome-extension://v210test/'.length);
        const fp = join(extDir, rel);
        if (!existsSync(fp)) return { ok: false, status: 404, json: async () => ({}) };
        const txt = readFileSync(fp, 'utf8');
        return { ok: true, status: 200, json: async () => JSON.parse(txt), text: async () => txt };
      }
      if (u.includes('translate.googleapis.com')) {
        mtReqCount += 1;
        const parsed = new URL(u);
        const q = parsed.searchParams.get('q') || '';
        const parts = q.split('⟦RVSEG⟧').map((s, idx) => `第${idx + 1}句完整中文译文。`);
        return {
          ok: true,
          status: 200,
          json: async () => ({ sentences: [{ trans: parts.join('\n⟦RVSEG⟧\n') }] }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
    };
    const { handle } = await import('../src/background/service-worker.js');
    const adminSender = { url: 'chrome-extension://v210test/src/sidepanel/sidepanel.html' };
    const contentSender = { url: 'https://x.com/user/status/1', tab: { id: 1, url: 'https://x.com/user/status/1' } };

    // Sentinel batch MT
    const batchRes = await handle({
      type: 'TRANSLATE_BATCH',
      texts: ['First sentence here.', 'Second sentence here.', 'Third sentence here.'],
    }, contentSender);
    check(
      'TRANSLATE_BATCH 免费哨兵合并：3 句仅发 1 次 MT 请求并返回等长译文',
      batchRes && Array.isArray(batchRes.translations) && batchRes.translations.length === 3 &&
        batchRes.translations[0] === '第1句完整中文译文。' && batchRes.translations[2] === '第3句完整中文译文。' && mtReqCount === 1,
      `mtReqCount=${mtReqCount} res=${JSON.stringify(batchRes)}`
    );

    // Lemma dedup: save 'run' then 'running' (with lemma 'run') -> 1 card with forms: ['running']
    const s1 = await handle({
      type: 'SAVE_WORD',
      entry: { word: 'run', meaning: '跑；经营', sentence: 'They run a fund.' },
    }, contentSender);
    const s2 = await handle({
      type: 'SAVE_WORD',
      entry: { word: 'running', lemma: 'run', meaning: '正在运行', sentence: 'The service is running.' },
    }, contentSender);
    check(
      'SAVE_WORD 词形归并：先存 run 后存 running 自动合并并记录 forms=["running"]',
      s1.ok && s1.created === true && s2.ok && s2.created === false &&
        s2.item.id === s1.item.id && Array.isArray(s2.item.forms) && s2.item.forms.includes('running'),
      JSON.stringify({ s1Created: s1.created, s2Created: s2.created, forms: s2.item && s2.item.forms })
    );

    // MARK_WORD_MASTERED via inflected form 'running' finds card 'run' via forms[]
    const mk = await handle({ type: 'MARK_WORD_MASTERED', word: 'running' }, contentSender);
    check(
      'MARK_WORD_MASTERED 通过屈折词 running 命中原型卡 run 并标为已掌握',
      mk && mk.ok && mk.item && mk.item.id === s1.item.id && mk.item.graduated === true,
      JSON.stringify(mk)
    );

    // Non-IDB ANKI_PUSH with non-empty vocab must NOT deadlock on withVocabLock
    store.set('sync:settings', { ankiEnabled: true, ankiDeck: 'TestDeck' });
    let ankiBackSent = '';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:8765')) {
        const body = JSON.parse(init.body);
        if (body.action === 'deckNames') return { ok: true, json: async () => ({ result: ['TestDeck'], error: null }) };
        if (body.action === 'modelFieldNames') return { ok: true, json: async () => ({ result: ['Front', 'Back'], error: null }) };
        if (body.action === 'findNotes') return { ok: true, json: async () => ({ result: [], error: null }) };
        if (body.action === 'addNote') {
          ankiBackSent = body.params.note.fields.Back;
          return { ok: true, json: async () => ({ result: 123456, error: null }) };
        }
        if (body.action === 'addNotes') {
          ankiBackSent = body.params.notes[0].fields.Back;
          return { ok: true, json: async () => ({ result: [123456], error: null }) };
        }
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const ankiRes = await Promise.race([
      handle({
        type: 'ANKI_PUSH',
        deck: 'TestDeck',
        items: [{ word: 'run', meaning: '跑', url: 'https://www.youtube.com/watch?v=abc12345678', meta: { videoTimeSec: 42 } }],
      }, adminSender),
      new Promise((_, reject) => setTimeout(() => reject(new Error('ANKI_PUSH DEADLOCK')), 2500)),
    ]);
    const vocabAfter = store.get('local:vocab') || [];
    const runCard = vocabAfter.find((x) => x.word === 'run');
    check(
      '非 IDB ANKI_PUSH 推送不死锁、附带 ?t=42s 原文回跳链接且回填 ankiedAt',
      ankiRes && ankiRes.ok && ankiRes.pushed === 1 &&
        ankiBackSent.includes('t=42s') && runCard && Number(runCard.ankiedAt) > 0,
      `res=${JSON.stringify(ankiRes)} back=${ankiBackSent}`
    );
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
}

// 5. Vocab v2.1.0 pure functions (srs.js, export.js)
{
  const now = Date.now();
  const gradToday = { word: 'alpha', reviews: 1, graduated: true, gradeHistory: [{ t: now - 1000, g: 'good' }] };
  const newCard = { word: 'beta', reviews: 0, dueAt: now - 5000 };
  const oldRev1 = { word: 'gamma', reviews: 3, stability: 2, lastReviewAt: now - 5 * 86400000, dueAt: now - 1000 };
  const oldRev2 = { word: 'delta', reviews: 3, stability: 20, lastReviewAt: now - 1 * 86400000, dueAt: now - 2000 };

  check('countLearnedNewToday 计入当日已毕业词', countLearnedNewToday([gradToday], now) === 1);
  check('countReviewedToday 统计今日评分词数', countReviewedToday([gradToday, newCard], now) === 1);

  const limited = applyDailyReviewLimit([oldRev1, oldRev2, newCard], 1, 0);
  check(
    'applyDailyReviewLimit 限制旧词复习数但不截断新词',
    limited.length === 2 && limited.some((x) => x.word === 'beta'),
    `len=${limited.length}`
  );

  const sortedR = sortByRetentionUrgency([oldRev2, oldRev1], now);
  check(
    'sortByRetentionUrgency 将保留率更低的词排前',
    sortedR[0].word === 'gamma',
    `first=${sortedR[0] && sortedR[0].word}`
  );

  check(
    'formatDueCountdown 输出合理倒计时标签',
    formatDueCountdown(newCard, now) === '已到期' &&
      formatDueCountdown({ dueAt: now + 3 * 86400000 }, now).includes('天后复习')
  );

  const merged = mergeJsonBackup(
    [{ word: 'pivot', meaning: '转向', tags: ['macro'], sentence: 'Old sent.', forms: ['pivoted'], savedCount: 2, updatedAt: 1000, gradeHistory: [{ t: 100, g: 'good' }] }],
    [{ word: 'pivot', meaning: '转向；中枢', tags: ['fed'], sentence: 'New sent.', forms: ['pivoting'], savedCount: 3, updatedAt: 2000, gradeHistory: [{ t: 200, g: 'easy' }] }]
  );
  const p = merged.next.find((x) => x.word === 'pivot');
  check(
    'mergeJsonBackup 无损合并 tags / sentences / forms / gradeHistory / savedCount',
    p && p.tags.includes('macro') && p.tags.includes('fed') &&
      p.sentences.includes('Old sent.') && p.sentences.includes('New sent.') &&
      p.forms.includes('pivoted') && p.forms.includes('pivoting') &&
      p.gradeHistory.length === 2 && p.savedCount === 3,
    JSON.stringify(p)
  );
}

// 6. Video v2.1.0 (hallucination filter, overlap dedup, on-demand clip buffer, adapters)
{
  check(
    'vad-ring cleanTranscript 过滤 Whisper 静音幻觉与重复并保留正常语音',
    cleanTranscript('Thank you for watching.') === '' &&
      cleanTranscript('Please like and subscribe!') === '' &&
      cleanTranscript('the the the the the') === '' &&
      cleanTranscript('Federal Reserve signals pause.') === 'Federal Reserve signals pause.'
  );
  check(
    'whisper-client dedupLeadingOverlap 消除相邻片段首尾重叠词',
    dedupLeadingOverlap('the central bank raised rates today', 'raised rates today in response') === 'in response'
  );
  const ring = createRingBuffer(3);
  const clipRes = await ring.persistClip(new Float32Array([0.1, 0.2, 0.3]), 'hello world', 'https://www.twitch.tv/demo');
  check(
    'vad-ring persistClip 默认内存缓存不急写 IDB 且可按需读取',
    clipRes && clipRes.utteranceId && ring.getMemClip(clipRes.utteranceId)?.persisted === false
  );
  const adaptersSrc = readFileSync(join(extDir, 'src/content/adapters.js'), 'utf8');
  check(
    'adapters.js 补齐 Twitch 原生 CC 选择器与 X Articles 选择器',
    adaptersSrc.includes('player-overlay-caption-container') && adaptersSrc.includes('twitterArticleReadView')
  );
}

// 7. Playwright E2E: popup.html, options.html default-collapsed + toggle, sidepanel.html today-bar
{
  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  const srv = http.createServer((req, res) => {
    const cleanPath = String(req.url || '/').split('?')[0].replace(/^\/+/, '');
    const fp = join(extDir, cleanPath);
    if (!existsSync(fp)) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': mimeMap[extname(fp)] || 'application/octet-stream' });
    res.end(readFileSync(fp));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch({ headless: true });

  const mockChromeScript = () => {
    const mem = {};
    window.chrome = {
      runtime: {
        id: 'v210ui',
        getURL: (p) => location.origin + '/' + p.replace(/^\/+/, ''),
        getManifest: () => ({ version: '2.1.0', content_scripts: [] }),
        sendMessage: async (msg) => {
          if (msg?.type === 'GET_SITE_STATUS') {
            return { ok: true, supported: true, origin: 'https://example.com', host: 'example.com', mode: 'off', enabled: false };
          }
          if (msg?.type === 'GET_TODAY_COUNT' || msg?.type === 'GET_DUE_SUMMARY') {
            return { ok: true, count: 3, due: 5, dueQueueCount: 5, total: 12, reviewedToday: 4 };
          }
          if (msg?.type === 'GET_USER_SITES') return { ok: true, list: [], disabled: [], registered: [] };
          if (msg?.type === 'GET_EDGE_VOICES') return { ok: true, voices: [{ id: 'en-US-JennyNeural', label: 'Jenny (US)' }] };
          if (msg?.type === 'GET_DIAG') return { ok: true, caches: {}, tts: { cacheSize: 2, circuitOpen: false, pooled: false } };
          if (msg?.type === 'LIVE_CAP_STATUS') return { ok: true, session: { active: false } };
          return { ok: true };
        },
        onMessage: { addListener() {} },
      },
      storage: {
        sync: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        local: {
          get: async (k) => (typeof k === 'string' ? { [k]: mem[k] } : { vocab: mem.vocab || [] }),
          set: async (o) => Object.assign(mem, o),
          remove: async () => {},
        },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {} },
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://example.com/article' }],
        sendMessage: async () => ({}),
        create: async () => ({}),
      },
      commands: { getAll: async () => [] },
      permissions: { contains: async () => false, request: async () => true },
      sidePanel: { open: async () => {} },
    };
  };

  try {
    // Popup
    const pPop = await browser.newPage();
    const popErrs = [];
    pPop.on('pageerror', (e) => popErrs.push(String(e)));
    await pPop.addInitScript(mockChromeScript);
    await pPop.goto(`${baseUrl}/src/popup/popup.html`, { waitUntil: 'networkidle' });
    const siteBarVisible = await pPop.evaluate(() => {
      const bar = document.getElementById('site-bar');
      return !!(bar && !bar.classList.contains('hidden') && document.getElementById('btn-site-toggle')?.textContent?.includes('在本站启用'));
    });
    check('Playwright popup.html 零 pageerror 且显示「当前站点一键启用」条与双音标发音按钮', popErrs.length === 0 && siteBarVisible && Boolean(await pPop.$('#ql-speak-us')) && Boolean(await pPop.$('#ql-speak-uk')), popErrs.join('; '));
    await pPop.close();

    // Options
    const pOpt = await browser.newPage();
    const optErrs = [];
    pOpt.on('pageerror', (e) => optErrs.push(String(e)));
    await pOpt.addInitScript(mockChromeScript);
    await pOpt.goto(`${baseUrl}/src/options/options.html`, { waitUntil: 'networkidle' });
    const optCheck = await pOpt.evaluate(() => {
      const collapsedBefore = document.querySelectorAll('.card.rv-collapsed').length;
      const btn = document.getElementById('btn-toggle-advanced');
      if (btn) btn.click();
      const collapsedAfter = document.querySelectorAll('.card.rv-collapsed').length;
      return { collapsedBefore, collapsedAfter, hasUsBtn: !!document.getElementById('btn-test-voice-us') };
    });
    check(
      'Playwright options.html 零 pageerror、高级卡默认折叠且一键可展开',
      optErrs.length === 0 && optCheck.collapsedBefore >= 6 && optCheck.collapsedAfter === 0 && optCheck.hasUsBtn,
      JSON.stringify({ optErrs, optCheck })
    );
    await pOpt.close();

    // Sidepanel
    const pSp = await browser.newPage();
    const spErrs = [];
    pSp.on('pageerror', (e) => spErrs.push(String(e)));
    await pSp.addInitScript(mockChromeScript);
    await pSp.goto(`${baseUrl}/src/sidepanel/sidepanel.html`, { waitUntil: 'networkidle' });
    const spCheck = await pSp.evaluate(() => ({
      hasTodayBar: !!document.getElementById('today-bar'),
      hasUndoBtn: !!document.getElementById('btn-rv-undo'),
      hasAutoSpeakBtn: !!document.getElementById('btn-rv-auto-speak'),
      hasMergeDupBtn: !!document.getElementById('btn-merge-lemmas'),
    }));
    check(
      'Playwright sidepanel.html 零 pageerror 且 v2.1.0 核心控件完备',
      spErrs.length === 0 && spCheck.hasTodayBar && spCheck.hasUndoBtn && spCheck.hasAutoSpeakBtn && spCheck.hasMergeDupBtn,
      JSON.stringify({ spErrs, spCheck })
    );
    await pSp.close();
  } finally {
    await browser.close();
    srv.close();
  }
}

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
