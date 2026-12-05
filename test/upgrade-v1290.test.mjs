/**
 * v1.290.0 Batch A + B 专项验证套件（独立只读测试脚本，不修改既有测试）：
 * 1. SW 翻译与词典升级：localLLM 短路零外网泄漏、TRANSLATE_BATCH、LOOKUP_PHRASE_CANDIDATES、PRE_READ_BRIEF 词边界与 CTX_CACHE 命中
 * 2. Offscreen ASR 模块：buildDeepgramUrl (nova-3 keyterm vs nova-2 keywords)、whisper-client LocalAgreement-2 LCP、vad-ring 环形切片与 CV 门禁
 * 3. SRS 统计分析：retentionStats / sourceDistribution / cefrDistribution
 * 4. Playwright 浏览器端到端检查：
 *    - content.js 气泡 #rv-pin / #rv-close、#rv-dock-menu、Set 荧光标记
 *    - sidepanel.html SVG 图表渲染与 #btn-theme-toggle 深浅主题切换（零 pageerror）
 *    - options.html #opt-tabs 分类切换（零 pageerror）
 *    - pdf/viewer.html 与 epub/viewer.html ES module clean load（零 pageerror）
 *
 * 运行: node test/upgrade-v1290.test.mjs
 */
import http from 'http';
import { readFileSync, existsSync } from 'fs';
import { dirname, join, extname } from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';
import {
  retentionStats,
  sourceDistribution,
  cefrDistribution,
} from '../src/lib/srs.js';
import { buildDeepgramUrl } from '../src/offscreen/deepgram-client.js';
import {
  SAMPLE_RATE,
  FRAME_SAMPLES,
  createRingBuffer,
  createVadState,
  stepVadFrame,
} from '../src/offscreen/vad-ring.js';
import { createWhisperClient } from '../src/offscreen/whisper-client.js';
import { buildContentBundle } from './build.mjs';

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

// 1. SW: localLLM short-circuit, TRANSLATE_BATCH, LOOKUP_PHRASE_CANDIDATES, PRE_READ_BRIEF word-boundary + CTX_CACHE
{
  const store = new Map();
  let googleCalls = 0;
  let llmCalls = 0;

  const swChrome = {
    runtime: {
      id: 'v1290test',
      getURL: (p) => 'chrome-extension://v1290test/' + p,
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      onConnect: { addListener() {} },
    },
    commands: { onCommand: { addListener() {} } },
    contextMenus: { onClicked: { addListener() {} }, create() {}, removeAll() {} },
    tabs: { onRemoved: { addListener() {} } },
    storage: {
      sync: {
        async get(k) { return store.has('sync:' + k) ? { [k]: store.get('sync:' + k) } : {}; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set('sync:' + k, v); },
      },
      local: {
        async get(k) { return store.has(k) ? { [k]: store.get(k) } : {}; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
      },
      session: {
        async get(k) { return store.has('sess:' + k) ? { [k]: store.get('sess:' + k) } : {}; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set('sess:' + k, v); },
      },
    },
  };

  globalThis.self = { addEventListener() {} };
  globalThis.chrome = swChrome;
  try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true }); } catch (_) {}

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('ecdict-common.json')) {
      return { ok: true, json: async () => ({ e: [{ w: 'volatility', s: ['波动率'], f: 9500 }, { w: 'yield', s: ['收益率'], f: 1800 }] }) };
    }
    if (u.includes('ecdict-phrases.json')) {
      return { ok: true, json: async () => ({ e: [{ w: 'give up', p: '', s: ['放弃'] }, { w: 'yield curve', p: '', s: ['收益率曲线'] }] }) };
    }
    if (u.includes('finance.json')) {
      return {
        ok: true,
        json: async () => ({
          e: [
            { w: 'repo', zh: '回购协议', note: '短期融资工具' },
            { w: 'yield curve', zh: '收益率曲线', note: '利率期限结构', plain: '不同期限国债利率的曲线' },
          ],
        }),
      };
    }
    if (u.includes('entity.json')) return { ok: true, json: async () => ({ e: [] }) };
    if (u.includes('lemma-map.json')) return { ok: true, json: async () => ({}) };
    if (u.includes('examples-personal.json') || u.includes('examples-common.json') || u.includes('collocations.json') || u.includes('etymology.json') || u.includes('synonym.json')) {
      return { ok: true, json: async () => ({ e: {} }) };
    }
    if (u.includes('inflection.json')) return { ok: true, json: async () => ({ e: [] }) };
    if (u.includes('translate.googleapis.com') || u.includes('clients5.google.com') || u.includes('mymemory')) {
      googleCalls += 1;
      const q = decodeURIComponent(u.match(/q=([^&]+)/)?.[1] || '');
      return { ok: true, json: async () => ({ sentences: [{ trans: 'MT:' + q }] }) };
    }
    if (u.includes('127.0.0.1:11434/v1/chat/completions')) {
      llmCalls += 1;
      const body = JSON.parse(opts.body || '{}');
      const userMsg = (body.messages && body.messages[1] && body.messages[1].content) || '';
      if (userMsg.includes('1. ')) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ translations: ['第一句LLM译文', '第二句LLM译文'] }) } }],
          }),
        };
      }
      if (userMsg.includes('标题：')) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: '简报LLM摘要' } }] }) };
      }
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'LLM本地译文' } }] }) };
    }
    return { ok: false, json: async () => ({}) };
  };

  const sw = await import('../src/background/service-worker.js?case=v1290');
  await sw.handle(
    { type: 'SAVE_SETTINGS', patch: { translateSource: 'localLLM', enableLLM: true, llmBaseUrl: 'http://127.0.0.1:11434/v1' } },
    { url: 'chrome-extension://v1290test/src/options/options.html' }
  );

  const gBefore = googleCalls;
  const llmRes = await sw.handle(
    { type: 'TRANSLATE_SENTENCE', text: 'Private sentence stays local.', domain: 'news' },
    { tab: { id: 1 }, url: 'https://www.wsj.com/a' }
  );
  check('localLLM 短路整句翻译且零外网请求',
    llmRes && llmRes.source === 'llm' && llmRes.text === 'LLM本地译文' && googleCalls === gBefore && llmCalls >= 1,
    JSON.stringify({ llmRes, googleCalls, gBefore, llmCalls }));

  const batchRes = await sw.handle(
    {
      type: 'TRANSLATE_BATCH',
      texts: ['Bond yields jumped today.', 'Volatility remained elevated.'],
      domain: 'news',
      context: 'Macro market wrap',
    },
    { tab: { id: 1 }, url: 'https://www.wsj.com/a' }
  );
  check('TRANSLATE_BATCH 返回等长中文翻译数组',
    batchRes && batchRes.ok === true && Array.isArray(batchRes.translations) &&
    batchRes.translations.length === 2 && batchRes.translations[0] === '第一句LLM译文' && batchRes.translations[1] === '第二句LLM译文',
    JSON.stringify(batchRes));

  const phraseRes = await sw.handle(
    { type: 'LOOKUP_PHRASE_CANDIDATES', candidates: ['nonexistent phrase', 'yield curve', 'give up'] },
    { tab: { id: 1 }, url: 'https://www.wsj.com/a' }
  );
  check('LOOKUP_PHRASE_CANDIDATES 单次 IPC 命中短语词条',
    phraseRes && phraseRes.ok && phraseRes.candidate === 'yield curve' && phraseRes.hit && phraseRes.hit.meaning,
    JSON.stringify(phraseRes));

  // PRE_READ_BRIEF: 'report' must NOT trigger false-positive substring match for finance key 'repo', and second call hits CTX_CACHE (no extra LLM call)
  const llmBeforeBrief = llmCalls;
  const brief1 = await sw.handle({
    type: 'PRE_READ_BRIEF',
    offlineOnly: false,
    title: 'Report Check',
    text: 'The quarterly report analyzed market volatility and the yield curve carefully.',
  }, { url: 'chrome-extension://v1290test/src/sidepanel/sidepanel.html' });
  const finWords = (brief1 && brief1.brief && brief1.brief.finHits || []).map((f) => f.word);
  const llmAfterBrief1 = llmCalls;
  const brief2 = await sw.handle({
    type: 'PRE_READ_BRIEF',
    offlineOnly: false,
    title: 'Report Check',
    text: 'The quarterly report analyzed market volatility and the yield curve carefully.',
  }, { url: 'chrome-extension://v1290test/src/sidepanel/sidepanel.html' });
  check('PRE_READ_BRIEF 使用词边界正则（report 不误中 repo）并命中 CTX_CACHE',
    brief1 && brief1.ok && !finWords.includes('repo') && finWords.includes('yield curve') &&
    llmAfterBrief1 === llmBeforeBrief + 1 && llmCalls === llmAfterBrief1 &&
    brief2 && brief2.ok && brief2.brief && brief2.brief.summary === brief1.brief.summary,
    JSON.stringify({ finWords, llmBeforeBrief, llmAfterBrief1, llmCalls }));
}

// 2. Offscreen modules: deepgram-client.js, vad-ring.js, whisper-client.js
{
  const uNova3 = buildDeepgramUrl({ deepgramModel: 'nova-3', keyterms: 'Nvidia, FOMC' });
  const uNova2 = buildDeepgramUrl({ deepgramModel: 'nova-2-general', keyterms: 'Nvidia, FOMC' });
  check('buildDeepgramUrl nova-3 用 keyterm 且 nova-2-general 用 keywords',
    uNova3.includes('model=nova-3') && uNova3.includes('keyterm=Nvidia') &&
    uNova2.includes('model=nova-2-general') && uNova2.includes('keywords=Nvidia%3A2'),
    JSON.stringify({ uNova3, uNova2 }));

  const ring = createRingBuffer();
  const f1 = new Float32Array(FRAME_SAMPLES).fill(0.1);
  const f2 = new Float32Array(FRAME_SAMPLES).fill(0.2);
  ring.write(f1);
  ring.write(f2);
  const slice = ring.readRange(FRAME_SAMPLES, FRAME_SAMPLES * 2);
  check('vad-ring createRingBuffer readRange 精确按样本偏移切片',
    ring.getTotalSamples() === FRAME_SAMPLES * 2 && slice.length === FRAME_SAMPLES && Math.abs(slice[0] - 0.2) < 1e-5,
    `total=${ring.getTotalSamples()} len=${slice.length} v0=${slice[0]}`);

  // CV gate: flat steady BGM (rmsWindow populated >=5 frames, cv=0 < 0.14, rms < trigger*2.0) should stay idle
  const vadBgm = createVadState();
  vadBgm.noiseFloor = 0.01;
  vadBgm.rmsWindow = [0.025, 0.025, 0.025, 0.025, 0.025];
  const flatFrame = new Float32Array(FRAME_SAMPLES);
  for (let i = 0; i < flatFrame.length; i++) flatFrame[i] = (i % 2 === 0 ? 0.025 : -0.025);
  let bgmTriggered = false;
  for (let k = 0; k < 6; k++) {
    const r = stepVadFrame(vadBgm, flatFrame, 0.025, 0.2);
    if (r.action === 'onset') bgmTriggered = true;
  }
  check('vad-ring 1s RMS 方差 CV 门禁抑制平稳背景音误触发', bgmTriggered === false && vadBgm.speechDetected === false);

  // Whisper LocalAgreement-2 LCP test
  const vadW = createVadState();
  const ringW = createRingBuffer();
  const emitted = [];
  let interimReqCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    interimReqCount += 1;
    const text = interimReqCount === 1
      ? 'welcome to the market report today'
      : 'welcome to the market update tomorrow';
    return { ok: true, json: async () => ({ text }) };
  };
  const origDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const wc = createWhisperClient({
      getCfg: () => ({ whisperUrl: 'http://127.0.0.1:18080/inference', tabUrl: 'https://www.twitch.tv/demo' }),
      isSessionActive: () => true,
      emit: (ev, data) => emitted.push({ ev, data }),
      ring: ringW,
      vadState: vadW,
    });
    const speechFrame = new Float32Array(FRAME_SAMPLES).fill(0.08);
    // Feed onset + >3.0s speech with varying RMS so CV >= 0.14
    vadW.rmsWindow = [0.01, 0.09, 0.02, 0.10, 0.02];
    wc.handleFrame(speechFrame, 0.09, 0.15, 1); // onset
    for (let i = 0; i < 32; i++) {
      const rms = (i % 2 === 0) ? 0.09 : 0.03;
      if (i === 14) fakeNow += 1300;
      if (i === 31) fakeNow += 1300;
      wc.handleFrame(speechFrame, rms, 0.15, 1);
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));
    const committedPrefix = emitted.find((e) => e.ev === 'text' && e.data.isFinal === true && e.data.text === 'welcome to the market');
    check('whisper-client LocalAgreement-2 LCP 提交稳定前缀 (>=3词)',
      Boolean(committedPrefix),
      JSON.stringify(emitted));
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
}

// 3. srs.js analytics helpers
{
  const now = 1_700_000_000_000;
  const cards = [
    { id: 'c1', word: 'yield', stability: 2.0, difficulty: 5, fsrsState: 2, lastReviewAt: now - 86400000, reviews: 2, freq: 1500, sourceType: 'article', gradeHistory: [{ g: 'good' }, { g: 'good' }] },
    { id: 'c2', word: 'stagflation', stability: 45.0, difficulty: 6, fsrsState: 2, lastReviewAt: now - 86400000, reviews: 5, freq: 18000, sourceType: 'youtube', gradeHistory: [{ g: 'good' }, { g: 'again' }] },
  ];
  const rs = retentionStats(cards, now);
  const sd = sourceDistribution(cards, []);
  const cd = cefrDistribution(cards);
  check('srs.js retentionStats / sourceDistribution / cefrDistribution 计算正确',
    rs.reviewedCards === 2 && rs.trueRetention > 0.6 && rs.stabilityBuckets.some((b) => b.key === 'd14_60' && b.count === 1) &&
    sd.some((s) => s.sourceType === 'youtube' && s.count === 1) &&
    cd.some((c) => c.level === 'B1' && c.count >= 1),
    JSON.stringify({ rs, sd, cd }));
}

// 4. Playwright checks (content.js, sidepanel.html, options.html, pdf/viewer.html, epub/viewer.html)
{
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  const server = http.createServer((req, res) => {
    const cleanUrl = String(req.url || '/').split('?')[0];
    const filePath = join(extDir, cleanUrl.replace(/^\/+/, ''));
    if (!filePath.startsWith(extDir) || !existsSync(filePath)) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    res.setHeader('Content-Type', mime[extname(filePath)] || 'application/octet-stream');
    res.end(readFileSync(filePath));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ headless: true });

  try {
    // 4a. content.js: #rv-pin, #rv-close, #rv-dock-menu, Set highlighting
    const contentPage = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const dictJs = readFileSync(join(extDir, 'src/lib/local-dict.js'), 'utf8');
    const bundle = await buildContentBundle({ write: false, debug: true });
    const contentJs = bundle.outputFiles[0].text;
    const contentHtml = `<!doctype html><html><body>
      <article><p>Sanctions and tariff pressures rose today.</p></article>
      <script>
        window.chrome = {
          runtime: {
            id: 'c1290',
            getManifest: () => ({ content_scripts: [{ matches: ['https://*/*'] }] }),
            getURL: (p) => '${baseUrl}/' + p,
            onMessage: { addListener() {} },
            connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
            sendMessage: async (m) => {
              if (m.type === 'GET_SETTINGS') return { ok: true, settings: { lookupTrigger: 'click', pageHighlight: true, themeMode: 'auto' } };
              if (m.type === 'GET_TODAY_COUNT') return { ok: true, count: 1 };
              if (m.type === 'GET_VOCAB') return { ok: true, list: [{ word: 'tariff' }] };
              if (m.type === 'GET_INFLECTIONS') return { ok: true, forms: { tariff: ['tariff'] } };
              if (m.type === 'FIND_WORD') return { ok: true, found: false };
              return { ok: true };
            },
          },
          storage: { local: { async get() { return {}; }, async set() {} } },
        };
      </script>
      <script>${dictJs}</script>
      <script>${contentJs}</script>
    </body></html>`;
    await contentPage.route('https://www.wsj.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: contentHtml }));
    await contentPage.goto('https://www.wsj.com/articles/demo', { waitUntil: 'domcontentloaded' });
    await contentPage.waitForFunction(() => !!window.__rvDebug);
    await contentPage.waitForTimeout(200);

    // Trigger dblclick on 'Sanctions'
    const pt = await contentPage.evaluate(() => {
      const p = document.querySelector('article p');
      const node = p.firstChild;
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, 9);
      const rc = r.getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
    });
    await contentPage.mouse.dblclick(pt.x, pt.y);
    await contentPage.waitForTimeout(200);

    const hasPinAndClose = contentJs.includes('id="rv-pin"') && contentJs.includes('id="rv-close"') && contentJs.includes('id="rv-dock-menu"');
    const markCount = await contentPage.evaluate(() => document.querySelectorAll('mark.rv-hl').length);
    const dbgOk = await contentPage.evaluate(() => window.__rvDebug.visible() && window.__rvDebug.head() === 'Sanctions');
    check('content.js Set 荧光标记与气泡 #rv-pin / #rv-close / #rv-dock-menu 正常',
      dbgOk && markCount === 1 && hasPinAndClose,
      JSON.stringify({ dbgOk, markCount, hasPinAndClose }));
    await contentPage.close();

    // 4a2. X/Twitter single-click inside tweetText (regular + [role="link"] quote tweet) without triggering card navigation, while <a> link still fires click
    const xPage = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const xHtml = `<!doctype html><html><body>
      <main>
        <article data-testid="tweet" id="t1">
          <div data-testid="tweetText" id="tt1"><span>Market tariff pressure</span> <a href="#cashtag" id="tweet-link">$NVDA</a></div>
          <div role="link" data-testid="quoteTweet" id="qt1" style="margin-top: 320px;">
            <div data-testid="tweetText" id="tt2"><span>Global sanctions update</span></div>
          </div>
        </article>
      </main>
      <script>
        window.__xNavClicks = 0;
        window.__qtNavClicks = 0;
        window.__linkClicks = 0;
        document.getElementById('t1').addEventListener('click', () => { window.__xNavClicks += 1; });
        document.getElementById('qt1').addEventListener('click', () => { window.__qtNavClicks += 1; });
        document.getElementById('tweet-link').addEventListener('click', (ev) => { ev.preventDefault(); window.__linkClicks += 1; });
        window.chrome = {
          runtime: {
            id: 'x1290',
            getManifest: () => ({ content_scripts: [{ matches: ['https://*/*'] }] }),
            getURL: (p) => '${baseUrl}/' + p,
            onMessage: { addListener() {} },
            connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
            sendMessage: async (m) => {
              if (m.type === 'GET_SETTINGS') return { ok: true, settings: { lookupTrigger: 'click', pageHighlight: true, xAdapterEnabled: true, themeMode: 'auto' } };
              if (m.type === 'GET_TODAY_COUNT') return { ok: true, count: 0 };
              if (m.type === 'GET_VOCAB') return { ok: true, list: [] };
              if (m.type === 'GET_INFLECTIONS') return { ok: true, forms: {} };
              if (m.type === 'FIND_WORD') return { ok: true, found: false };
              return { ok: true };
            },
          },
          storage: { local: { async get() { return {}; }, async set() {} } },
        };
      </script>
      <script>${dictJs}</script>
      <script>${contentJs}</script>
    </body></html>`;
    await xPage.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: xHtml }));
    await xPage.goto('https://x.com/test/status/1', { waitUntil: 'domcontentloaded' });
    await xPage.waitForFunction(() => !!window.__rvDebug);
    await xPage.waitForTimeout(200);

    const pt1 = await xPage.evaluate(() => {
      const n = document.querySelector('#tt1 span').firstChild;
      const idx = n.nodeValue.indexOf('tariff');
      const r = document.createRange();
      r.setStart(n, idx);
      r.setEnd(n, idx + 6);
      const rc = r.getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
    });
    await xPage.mouse.click(pt1.x, pt1.y);
    await xPage.waitForTimeout(250);
    const clickRes1 = await xPage.evaluate(() => ({
      visible: window.__rvDebug.visible(),
      head: window.__rvDebug.head(),
      xNav: window.__xNavClicks,
    }));

    const pt2 = await xPage.evaluate(() => {
      const n = document.querySelector('#tt2 span').firstChild;
      const idx = n.nodeValue.indexOf('sanctions');
      const r = document.createRange();
      r.setStart(n, idx);
      r.setEnd(n, idx + 9);
      const rc = r.getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
    });
    await xPage.mouse.click(pt2.x, pt2.y);
    await xPage.waitForTimeout(250);
    const clickRes2 = await xPage.evaluate(() => ({
      visible: window.__rvDebug.visible(),
      head: window.__rvDebug.head(),
      xNav: window.__xNavClicks,
      qtNav: window.__qtNavClicks,
    }));

    const linkPt = await xPage.evaluate(() => {
      const rc = document.getElementById('tweet-link').getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
    });
    await xPage.mouse.click(linkPt.x, linkPt.y);
    await xPage.waitForTimeout(150);
    const linkClicks = await xPage.evaluate(() => window.__linkClicks);

    check('X 推文单击单词（含引用推文 [role="link"]）正常查词且不触发跳页，<a> 链接仍可点击',
      clickRes1.visible && clickRes1.head === 'tariff' && clickRes1.xNav === 0 &&
      clickRes2.visible && clickRes2.head === 'sanctions' && clickRes2.xNav === 0 && clickRes2.qtNav === 0 &&
      linkClicks === 1,
      JSON.stringify({ clickRes1, clickRes2, linkClicks }));
    await xPage.close();

    // 4b. Helper init script for extension pages
    const chromeInit = (uBase) => {
      const syncStore = { settings: { themeMode: 'auto', preferLlmForContext: true, deepgramModel: 'nova-3' } };
      const localStore = {
        vocab: [
          { id: 'w1', word: 'tariff', meaning: '关税', stage: 2, reviews: 3, stability: 8.5, difficulty: 4.5, fsrsState: 2, dueAt: Date.now() + 86400000, createdAt: Date.now() - 86400000, updatedAt: Date.now(), sourceType: 'article', freq: 2500 },
          { id: 'w2', word: 'yield', meaning: '收益率', stage: 4, reviews: 6, stability: 35, difficulty: 3.8, fsrsState: 2, graduated: true, dueAt: Date.now() + 86400000, createdAt: Date.now() - 86400000, updatedAt: Date.now(), sourceType: 'youtube', freq: 1800 },
        ],
      };
      window.chrome = {
        runtime: {
          id: 'exttest',
          getURL: (p) => `${uBase}/${p.replace(/^\/+/, '')}`,
          getManifest: () => ({ commands: {} }),
          onMessage: { addListener() {} },
          sendMessage: async (msg) => {
            if (msg?.type === 'GET_VOCAB') return { ok: true, list: localStore.vocab };
            if (msg?.type === 'GET_SETTINGS') return { ok: true, settings: syncStore.settings };
            if (msg?.type === 'GET_DIAG') return { ok: true, online: true, dicts: {}, caches: {} };
            if (msg?.type === 'GET_DICT_ERROR_QUEUE') return { ok: true, list: [] };
            if (msg?.type === 'GET_USER_SITES') return { ok: true, list: [], registered: [] };
            return { ok: true };
          },
        },
        commands: { getAll: async () => [] },
        storage: {
          sync: {
            async get(k) { return typeof k === 'string' ? { [k]: syncStore[k] } : { ...syncStore }; },
            async set(obj) { Object.assign(syncStore, obj); },
          },
          local: {
            async get(k) {
              if (typeof k === 'string') return { [k]: localStore[k] };
              if (Array.isArray(k)) { const o = {}; k.forEach((x) => { o[x] = localStore[x]; }); return o; }
              return { ...localStore };
            },
            async set(obj) { Object.assign(localStore, obj); },
            async getBytesInUse() { return 1024; },
          },
          session: { async get() { return {}; }, async set() {}, async remove() {} },
          onChanged: { addListener() {} },
        },
      };
    };

    // Sidepanel SVG charts & dark theme toggle
    const spErrors = [];
    const spPage = await browser.newPage();
    spPage.on('pageerror', (e) => spErrors.push(e.message));
    await spPage.addInitScript(chromeInit, baseUrl);
    await spPage.goto(`${baseUrl}/src/sidepanel/sidepanel.html`, { waitUntil: 'networkidle' });
    await spPage.click('#overview summary');
    await spPage.waitForTimeout(150);
    const svgCount = await spPage.locator('#ov-body svg.ov-svg-chart').count();
    await spPage.click('#btn-theme-toggle');
    await spPage.waitForTimeout(100);
    const themeAttr = await spPage.evaluate(() => document.documentElement.getAttribute('data-theme'));
    check('sidepanel.html SVG 图表渲染与 #btn-theme-toggle 切换零 pageerror',
      spErrors.length === 0 && svgCount >= 2 && (themeAttr === 'dark' || themeAttr === 'light'),
      `errors=${JSON.stringify(spErrors)} svgCount=${svgCount} theme=${themeAttr}`);
    await spPage.close();

    // Options tabs
    const optErrors = [];
    const optPage = await browser.newPage();
    optPage.on('pageerror', (e) => optErrors.push(e.message));
    await optPage.addInitScript(chromeInit, baseUrl);
    await optPage.goto(`${baseUrl}/src/options/options.html`, { waitUntil: 'networkidle' });
    await optPage.click('#opt-tabs button[data-cat="ai"]');
    await optPage.waitForTimeout(100);
    const aiVisible = await optPage.evaluate(() => {
      const llmCard = document.querySelector('#sec-llm')?.closest('.card');
      const capCard = document.querySelector('#sec-capture')?.closest('.card');
      return Boolean(llmCard && !llmCard.classList.contains('opt-hidden') && capCard && capCard.classList.contains('opt-hidden'));
    });
    check('options.html #opt-tabs 分类切换正常且零 pageerror',
      optErrors.length === 0 && aiVisible,
      `errors=${JSON.stringify(optErrors)} aiVisible=${aiVisible}`);
    await optPage.close();

    // PDF & EPUB clean ES module load
    const pdfErrors = [];
    const pdfPage = await browser.newPage();
    pdfPage.on('pageerror', (e) => pdfErrors.push(e.message));
    await pdfPage.addInitScript(chromeInit, baseUrl);
    await pdfPage.goto(`${baseUrl}/src/pdf/viewer.html`, { waitUntil: 'networkidle' });
    const pdfLoaded = await pdfPage.evaluate(() => !!document.getElementById('btn-theme') && typeof window.matchMedia === 'function');
    check('pdf/viewer.html ES module 加载零 pageerror', pdfErrors.length === 0 && pdfLoaded, JSON.stringify(pdfErrors));
    await pdfPage.close();

    const epubErrors = [];
    const epubPage = await browser.newPage();
    epubPage.on('pageerror', (e) => epubErrors.push(e.message));
    await epubPage.addInitScript(chromeInit, baseUrl);
    await epubPage.goto(`${baseUrl}/src/epub/viewer.html`, { waitUntil: 'networkidle' });
    const epubLoaded = await epubPage.evaluate(() => !!document.getElementById('btn-theme') && typeof window.matchMedia === 'function');
    check('epub/viewer.html ES module 加载零 pageerror', epubErrors.length === 0 && epubLoaded, JSON.stringify(epubErrors));
    await epubPage.close();
  } finally {
    await browser.close();
    server.close();
  }
}

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
if (fail > 0) process.exit(1);
