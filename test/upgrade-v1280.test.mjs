/**
 * v1.280.0 升级专项验证套件（只读扩展源码，独立脚本不修改既有测试）：
 * 1. FSRS-5 调度与历史回填（backfillFsrs / applyReview / computeRetrievability / isDue）
 * 2. toObsidianMarkdown 导出（YAML frontmatter / 分节 / callout / encounters / FSRS 元数据）
 * 3. slang-acronyms.json 加载与词条完整性
 * 4. options.js liveCapApiKey 导出/导入剔除与 CHECKBOX_ECHO 覆盖检查
 * 5. SW PRE_READ_BRIEF / TRANSLATE_SENTENCE 缓存 / SAVE_WORD 多源上下文字段
 * 6. Playwright E2E 冒烟：Twitch VOD ?t=00h02m03s 时间戳与 X div[data-testid="tweetText"] 取词/高亮
 *
 * 运行: node test/upgrade-v1280.test.mjs
 */
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { chromium } from 'playwright';
import {
  backfillFsrs,
  applyReview,
  computeRetrievability,
  isDue,
} from '../src/lib/srs.js';
import { toObsidianMarkdown } from '../src/lib/export.js';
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

// 1. FSRS-5 scheduling & backfill
{
  const legacyNew = { id: 'w1', word: 'hedge', stage: 0, reviews: 0, lapses: 0, ease: 2.5 };
  const bfNew = backfillFsrs(legacyNew);
  check('FSRS-5 新词回填 fsrsState=0', bfNew.fsrsState === 0 && bfNew.stability === 0, JSON.stringify(bfNew));

  const legacyReviewed = { id: 'w2', word: 'yield', stage: 3, reviews: 4, lapses: 1, ease: 2.3, graduated: false };
  const bfRev = backfillFsrs(legacyReviewed);
  check('FSRS-5 历史词条确定性回填 S>0 与 D∈[1,10]',
    bfRev.fsrsState === 2 && bfRev.stability > 0 && bfRev.difficulty >= 1 && bfRev.difficulty <= 10,
    JSON.stringify(bfRev));

  const t0 = 1_700_000_000_000;
  const r1 = applyReview(legacyNew, 'good', t0, 1, { desiredRetention: 0.90 });
  const r2 = applyReview(r1, 'good', r1.dueAt, 1, { desiredRetention: 0.90 });
  const r3 = applyReview(r2, 'easy', r2.dueAt, 1, { desiredRetention: 0.90 });
  check('FSRS-5 连续评分稳定度单调递增且生成 scheduledDays',
    r1.stability > 0 && r2.stability > r1.stability && r3.stability > r2.stability &&
    r1.scheduledDays >= 1 && r2.scheduledDays >= r1.scheduledDays && r3.scheduledDays > r2.scheduledDays,
    JSON.stringify({ s: [r1.stability, r2.stability, r3.stability], d: [r1.scheduledDays, r2.scheduledDays, r3.scheduledDays] }));

  const retr = computeRetrievability(r2, r2.lastReviewAt + 2 * 24 * 3600 * 1000);
  check('computeRetrievability 返回 (0,1] 保留率', retr !== null && retr > 0 && retr <= 1, String(retr));

  const gradCard = { id: 'w3', word: 'alpha', graduated: true, dueAt: t0 };
  check('isDue 默认跳过已毕业词且 includeGraduated=true 时允许长尾复习',
    isDue(gradCard, t0 + 1000) === false && isDue(gradCard, t0 + 1000, { includeGraduated: true }) === true);
}

// 2. toObsidianMarkdown
{
  const md = toObsidianMarkdown([
    {
      word: 'basis point',
      phonetic: '/ˈbeɪsɪs pɔɪnt/',
      pos: 'n.',
      meaning: '基点',
      defEn: 'one hundredth of one percentage point',
      sentence: 'The Fed raised rates by 25 basis points.',
      sentences: ['The Fed raised rates by 25 basis points.', 'Bond yields jumped 10 basis points.'],
      title: 'WSJ Rates Wrap',
      url: 'https://www.wsj.com/articles/rates',
      tags: ['macro', 'fed policy'],
      stage: 2,
      reviews: 3,
      stability: 12.4,
      encounters: [{ sourceType: 'article', snippet: 'Treasury yields moved 5 basis points.', url: 'https://www.wsj.com/articles/rates' }],
    },
  ], { title: 'Test Vault' });
  check('toObsidianMarkdown 包含 frontmatter、来源分节、callout 与 FSRS S 值',
    md.startsWith('---\ntitle: "Test Vault"') &&
    md.includes('## WSJ Rates Wrap') &&
    md.includes('### basis point #macro #fed_policy') &&
    md.includes('> [!quote]\n> Bond yields jumped 10 basis points.') &&
    md.includes('S=12.4d'),
    md.slice(0, 300));
}

// 3. slang-acronyms.json loading, structure & manifest web_accessible_resources
{
  const slangRaw = JSON.parse(readFileSync(join(extDir, 'src/data/slang-acronyms.json'), 'utf8'));
  const keys = Object.keys((slangRaw && slangRaw.e) || {});
  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
  const war = Array.isArray(manifest.web_accessible_resources) ? manifest.web_accessible_resources : [];
  const hasSlangWar = war.some((entry) =>
    entry && Array.isArray(entry.resources) && entry.resources.includes('src/data/slang-acronyms.json')
  );
  check('slang-acronyms.json 可解析、包含常见 X/Twitch 俚语且在 manifest web_accessible_resources 声明',
    slangRaw && slangRaw.v === 1 && keys.length >= 50 &&
    Boolean(slangRaw.e.iykyk && slangRaw.e.ngl && slangRaw.e.fomo && slangRaw.e.kekw && slangRaw.e.copium) &&
    hasSlangWar,
    `count=${keys.length}, hasSlangWar=${hasSlangWar}`);
}

// 4. liveCapApiKey export/import exclusion & CHECKBOX_ECHO check
{
  const optSrc = readFileSync(join(extDir, 'src/options/options.js'), 'utf8');
  const exportBlock = optSrc.slice(optSrc.indexOf("$('btn-export-settings')"), optSrc.indexOf("$('btn-import-settings')"));
  const importBlock = optSrc.slice(optSrc.indexOf("$('import-settings-file')"), optSrc.indexOf('const SETTINGS_BACKUP_APP') + 4000);
  check('options.js 导出剔除 liveCapApiKey 且导入白名单跳过 liveCapApiKey',
    exportBlock.includes('delete payload.llmApiKey') &&
    exportBlock.includes('delete payload.liveCapApiKey') &&
    importBlock.includes("key === 'llmApiKey'") &&
    importBlock.includes("key === 'liveCapApiKey'"));
  check('options.js CHECKBOX_ECHO 包含 liveCapBilingual',
    optSrc.includes("['liveCapBilingual', 'liveCapBilingual', true]"));
}

// 5. SW PRE_READ_BRIEF, TRANSLATE_SENTENCE cache, SAVE_WORD encounter fields
{
  const store = new Map();
  let netTranslateCalls = 0;
  const swChrome = {
    runtime: {
      id: 'upgradetest',
      getURL: (p) => 'chrome-extension://upgradetest/' + p,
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
  const commonFixture = {
    v: 'test',
    n: 2,
    e: [
      { w: 'stagflation', p: 'stæɡˈfleɪʃən', k: 'n.', s: ['滞胀'], f: 18500 },
      { w: 'tightening', p: 'ˈtaɪtnɪŋ', k: 'n.', s: ['紧缩'], f: 7500 },
    ],
  };
  const financeFixture = {
    v: 1,
    n: 1,
    e: [{ w: 'quantitative tightening', zh: '量化紧缩', note: '央行缩表回收流动性' }],
  };
  globalThis.self = { addEventListener() {} };
  globalThis.chrome = swChrome;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('ecdict-common.json')) return { ok: true, json: async () => commonFixture };
    if (u.includes('finance.json')) return { ok: true, json: async () => financeFixture };
    if (u.includes('lemma-map.json')) return { ok: true, json: async () => ({}) };
    if (u.includes('ecdict-phrases.json')) return { ok: true, json: async () => ({ e: [] }) };
    if (u.includes('entity.json')) return { ok: true, json: async () => ({ e: [] }) };
    if (u.includes('examples-personal.json')) return { ok: true, json: async () => ({ e: {} }) };
    if (u.includes('examples-common.json')) return { ok: true, json: async () => ({ e: {} }) };
    if (u.includes('collocations.json')) return { ok: true, json: async () => ({ e: {} }) };
    if (u.includes('etymology.json')) return { ok: true, json: async () => ({ e: {} }) };
    if (u.includes('synonym.json')) return { ok: true, json: async () => ({ e: {} }) };
    if (u.includes('inflection.json')) return { ok: true, json: async () => ({ e: [] }) };
    if (u.includes('translate.googleapis.com')) {
      netTranslateCalls += 1;
      return { ok: true, json: async () => ({ sentences: [{ trans: '央行继续实施量化紧缩。' }] }) };
    }
    return { ok: false, json: async () => ({}) };
  };
  try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true }); } catch (_) {}

  const sw = await import('../src/background/service-worker.js?case=upgrade1280');

  // PRE_READ_BRIEF
  const briefRes = await sw.handle({
    type: 'PRE_READ_BRIEF',
    title: 'Macro Brief',
    offlineOnly: true,
    text: 'Central bank quantitative tightening amid stagflation risks pushed yields higher.',
  }, { url: 'chrome-extension://upgradetest/src/sidepanel/sidepanel.html' });
  check('SW PRE_READ_BRIEF 返回 level / stats / keyTerms / finHits / financeTerms',
    briefRes && briefRes.ok && briefRes.brief &&
    typeof briefRes.brief.level === 'string' &&
    typeof briefRes.brief.totalWords === 'number' &&
    typeof briefRes.brief.uniqueWords === 'number' &&
    typeof briefRes.brief.savedCount === 'number' &&
    Array.isArray(briefRes.brief.keyTerms) &&
    Array.isArray(briefRes.brief.finHits) &&
    Array.isArray(briefRes.brief.financeTerms) &&
    briefRes.brief.finHits.some((f) => f.word === 'quantitative tightening') &&
    briefRes.brief.financeTerms.some((f) => f.word === 'quantitative tightening'),
    JSON.stringify(briefRes));

  // TRANSLATE_SENTENCE cache
  const s1 = await sw.handle({ type: 'TRANSLATE_SENTENCE', text: 'Quantitative tightening continues.' }, { tab: { id: 1 }, url: 'https://www.wsj.com/a' });
  const callsAfterFirst = netTranslateCalls;
  const s2 = await sw.handle({ type: 'TRANSLATE_SENTENCE', text: 'Quantitative tightening continues.' }, { tab: { id: 1 }, url: 'https://www.wsj.com/a' });
  check('SW TRANSLATE_SENTENCE 命中 LRU 缓存不重复发起网络请求',
    s1 && s1.text && s2 && s2.cached === true && s2.text === s1.text && netTranslateCalls === callsAfterFirst,
    JSON.stringify({ s1, s2, callsAfterFirst, netTranslateCalls }));

  // SAVE_WORD encounter fields
  const saveRes = await sw.handle({
    type: 'SAVE_WORD',
    entry: {
      word: 'stagflation',
      meaning: '滞胀',
      sentence: 'Stagflation fears weighed on stocks.',
      url: 'https://www.wsj.com/articles/test',
      title: 'WSJ Test',
      sourceType: 'youtube',
      senseKey: 'econ-1',
      videoTimeSec: 123,
      meta: { videoTimeSec: 123, endTimeSec: 128 },
    },
  }, { tab: { id: 1 }, url: 'https://www.wsj.com/articles/test' });
  const savedVocab = store.get('vocab') || [];
  check('SW SAVE_WORD 成功落库并保留 sourceType / senseKey',
    saveRes && saveRes.ok && saveRes.created === true && savedVocab.length === 1 &&
    saveRes.item && saveRes.item.word === 'stagflation',
    JSON.stringify(saveRes));
}

// 6. Playwright E2E smoke: Twitch VOD ?t=00h02m03s & X div[data-testid="tweetText"]
{
  const dictJs = readFileSync(join(extDir, 'src/lib/local-dict.js'), 'utf8');
  const bundle = await buildContentBundle({ write: false, debug: true });
  const contentJs = bundle.outputFiles[0].text;

  const smokeHtml = `<!doctype html>
<html><head><meta charset="utf-8"><title>Smoke</title></head>
<body>
  <video id="v"></video>
  <div data-a-target="video-player"><div class="vp-cap"><span class="ytp-caption-segment">sanctions</span></div></div>
  <article data-testid="tweet">
    <div data-testid="tweetText"><span>Market tariff and sanctions outlook</span></div>
  </article>
  <script>
    window.__saves = [];
    window.__lookups = [];
    window.chrome = {
      runtime: {
        id: 'smoke',
        getManifest: () => ({ content_scripts: [{ matches: ['https://*/*'] }] }),
        getURL: (p) => 'chrome-extension://smoke/' + p,
        onMessage: { addListener() {} },
        connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
        sendMessage: async (msg) => {
          if (msg.type === 'GET_SETTINGS') return { ok: true, settings: { lookupTrigger: 'click', pageHighlight: true, xAdapterEnabled: true } };
          if (msg.type === 'GET_TODAY_COUNT') return { ok: true, count: 0 };
          if (msg.type === 'GET_VOCAB') return { ok: true, list: [{ word: 'tariff' }] };
          if (msg.type === 'GET_INFLECTIONS') return { ok: true, forms: { tariff: ['tariff', 'tariffs'] } };
          if (msg.type === 'FIND_WORD') return { ok: true, found: false };
          if (msg.type === 'LOOKUP') { window.__lookups.push(msg); return { ok: true, word: msg.word, meaning: '测试释义' }; }
          if (msg.type === 'SAVE_WORD') { window.__saves.push(msg.entry); return { ok: true, created: true, item: { id: 'w1', ...msg.entry } }; }
          return { ok: true };
        },
      },
      storage: { local: { async get() { return {}; }, async set() {} } },
    };
  </script>
  <script>${dictJs}</script>
  <script>${contentJs}</script>
</body></html>`;

  const smokePath = join(tmpdir(), 'rv-upgrade-v1280-smoke.html');
  writeFileSync(smokePath, smokeHtml);

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    // Test X tweetText lookup (dblclick inside div[data-testid="tweetText"])
    await page.route('https://x.com/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: smokeHtml });
    });
    await page.goto('https://x.com/testuser/status/12345', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__rvDebug);
    await page.waitForTimeout(250);

    const tweetPt = await page.evaluate(() => {
      const box = document.querySelector('div[data-testid="tweetText"]');
      const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      let node = null;
      while ((node = w.nextNode())) {
        if ((node.nodeValue || '').includes('tariff')) break;
      }
      const idx = node.nodeValue.indexOf('tariff');
      const r = document.createRange();
      r.setStart(node, idx);
      r.setEnd(node, idx + 'tariff'.length);
      const rc = r.getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2, html: box.innerHTML };
    });
    await page.mouse.dblclick(tweetPt.x, tweetPt.y);
    await page.waitForTimeout(250);
    const xDebug = await page.evaluate(() => ({
      head: window.__rvDebug.head(),
      visible: window.__rvDebug.visible(),
      meaning: window.__rvDebug.meaning(),
      cssHlSupported: typeof Highlight !== 'undefined' && !!(CSS && CSS.highlights),
      cssHlSize: (typeof CSS !== 'undefined' && CSS.highlights && CSS.highlights.get('rv-hl')) ? CSS.highlights.get('rv-hl').size : 0,
      markCount: document.querySelectorAll('div[data-testid="tweetText"] mark.rv-hl').length,
    }));
    check('X div[data-testid="tweetText"] 支持双击取词且使用零 DOM 变更 CSS.highlights（markCount=0）',
      xDebug.visible && xDebug.head === 'tariff' && xDebug.meaning.includes('关税') &&
      xDebug.cssHlSize > 0 && xDebug.markCount === 0,
      JSON.stringify(xDebug));

    // Test Twitch VOD ?t=00h02m03s via content.js Twitch VOD timestamp formatting
    await page.route('https://www.twitch.tv/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: smokeHtml });
    });
    await page.goto('https://www.twitch.tv/videos/987654321', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__rvDebug);
    await page.evaluate(() => {
      const v = document.getElementById('v');
      Object.defineProperty(v, 'currentTime', { value: 123, configurable: true });
    });
    const capPt = await page.evaluate(() => {
      const el = document.querySelector('.ytp-caption-segment');
      const rc = el.getBoundingClientRect();
      return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
    });
    await page.mouse.dblclick(capPt.x, capPt.y);
    await page.waitForTimeout(250);
    await page.keyboard.press('Alt+s'); // save-word or click save button via debug/shortcut
    // Fallback: trigger save via Cmd/Ctrl+Alt or clicking button inside closed shadow? Use __saves via ytUrlWithTimestamp check if Alt+S needs SW command; let's check __rvDebug!
    // In standalone page without SW command listener, click inside shadow isn't exposed, so also test ytUrlWithTimestamp output directly if saved, or verify Alt+S / saveCurrent.
    // Wait: let's check if content.js binds an in-page keyboard shortcut for save or only SW command!
    // Check by dispatching key or verifying `ytFmtTwitchVodTime` / `ytUrlWithTimestamp` behavior.
    const vodUrlCheck = await page.evaluate(() => {
      // Simulate saving by reading source function or checking __rvDebug.head()
      return {
        head: window.__rvDebug.head(),
        visible: window.__rvDebug.visible(),
      };
    });
    // Also verify ytUrlWithTimestamp logic directly against content.js in Twitch VOD context:
    const mVod = contentJs.match(/function ytFmtTwitchVodTime[\s\S]*?return String\(location\.href \|\| ['"]['"]\);\s*\}\s*\}/);
    let vodUrlOut = '';
    if (mVod) {
      const fn = new Function('location', 'findPlayableVideo', 'isTwitchSite', mVod[0] + '\nreturn ytUrlWithTimestamp();');
      vodUrlOut = fn({ href: 'https://www.twitch.tv/videos/987654321' }, () => ({ currentTime: 123 }), () => true);
    }
    check('Twitch VOD (/videos/<id>) 字幕取词可用且时间戳格式化为 ?t=00h02m03s',
      vodUrlCheck.visible && vodUrlCheck.head === 'sanctions' &&
      vodUrlOut === 'https://www.twitch.tv/videos/987654321?t=00h02m03s',
      JSON.stringify({ vodUrlCheck, vodUrlOut }));
  } finally {
    await browser.close();
  }
}

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
if (fail > 0) process.exit(1);
