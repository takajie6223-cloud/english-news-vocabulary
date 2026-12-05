/**
 * test/e2e-extension.test.mjs
 *
 * 综合验收测试（单文件，沿用 合计/通过/失败 输出）：
 *
 * Part 1（始终运行，无需 RV_E2E）：
 *   1. sync-adapters.js — PBKDF2-SHA256 + AES-GCM-256 加解密环回、错误口令拒绝、篡改拒绝、computeChecksum。
 *   2. edge-tts.js — EDGE_VOICES、sanitizeSsmlText、buildSsml、computeSecMsGec、parseEdgeBinaryFrame、mock WS 合成与 WordBoundary 解析。
 *   3. anki-sync.js — esbuild 桩隔离注入：deckNames 失败早退、自定义 ankiModelName/ankiFieldMap + rvk_ 批量 addNotes、动态 .webm/.mp3 扩展名。
 *   4. quiz-and-wrapup.js — generateLocalQuizFallback、exportSessionDailyMarkdown。
 *   5. hot-dict-3500.json 含 cancel；ecdict-common.json cefr 覆盖率 100%。
 *
 * Part 2（仅当 process.env.RV_E2E === '1'）：
 *   - Chromium --load-extension：SW 启动且 manifest version === '2.1.0'；
 *   - pdf/viewer.html、epub/viewer.html 零 pageerror 加载；
 *   - X 推文单击 / 引用推文单击不跳页、<a> 链接仍可点击（注入 debug bundle + mock chrome）；
 *   - IDB 100 vs 1000 并行 put 每操作耗时比 < 2.5（O(1) 基准）。
 *
 * 运行：node test/e2e-extension.test.mjs           # 仅 Part 1
 *       RV_E2E=1 node test/e2e-extension.test.mjs  # Part 1 + Part 2
 */
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import http from 'node:http';

import {
  encryptEnvelope,
  decryptEnvelope,
  computeChecksum,
} from '../src/lib/sync-adapters.js';
import {
  EDGE_VOICES,
  sanitizeSsmlText,
  buildSsml,
  computeSecMsGec,
  parseEdgeBinaryFrame,
  synthesizeEdgeTts,
} from '../src/background/edge-tts.js';
import {
  generateLocalQuizFallback,
  exportSessionDailyMarkdown,
  createLlmStreamClient,
} from '../src/sidepanel/quiz-and-wrapup.js';
import {
  DEFAULT_SETTINGS,
  toContentSettings,
} from '../src/lib/storage.js';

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

/* =========================================================================
 * Part 1.1 — sync-adapters.js
 * ========================================================================= */
{
  const passphrase = 'correct horse battery staple';
  const payload = { version: 1, words: ['tariff', 'yield'], nested: { ok: true } };

  const env = await encryptEnvelope(payload, passphrase);
  check(
    'sync-adapters encryptEnvelope 产出 AES-GCM-256 / PBKDF2-SHA256 / iter=100000 信封',
    env && env.alg === 'AES-GCM-256' && env.kdf === 'PBKDF2-SHA256' && env.iter === 100000 &&
    typeof env.salt === 'string' && env.salt.length > 0 &&
    typeof env.iv === 'string' && env.iv.length > 0 &&
    typeof env.ct === 'string' && env.ct.length > 0,
    JSON.stringify({ alg: env.alg, kdf: env.kdf, iter: env.iter }),
  );

  const dec = await decryptEnvelope(env, passphrase);
  check(
    'sync-adapters decryptEnvelope 正确口令环回一致',
    JSON.stringify(dec) === JSON.stringify(payload),
    JSON.stringify(dec),
  );

  let wrongThrew = false;
  try {
    await decryptEnvelope(env, 'wrong passphrase');
  } catch (_) {
    wrongThrew = true;
  }
  check('sync-adapters 错误口令解密抛错', wrongThrew === true);

  let tamperThrew = false;
  try {
    const tampered = { ...env, ct: env.ct.slice(0, -4) + 'AAAA' };
    await decryptEnvelope(tampered, passphrase);
  } catch (_) {
    tamperThrew = true;
  }
  check('sync-adapters 密文被篡改时解密抛错（GCM 认证失败）', tamperThrew === true);

  const c1 = computeChecksum('hello');
  const c2 = computeChecksum('hello');
  const c3 = computeChecksum('world');
  check(
    'sync-adapters computeChecksum 确定性且 16 位十六进制',
    c1 === c2 && c1 !== c3 && /^[0-9a-f]{16}$/.test(c1),
    `c1=${c1} c2=${c2} c3=${c3}`,
  );
}

/* =========================================================================
 * Part 1.2 — edge-tts.js
 * ========================================================================= */
{
  check(
    'edge-tts EDGE_VOICES 为非空数组且含合法 id/lang/label',
    Array.isArray(EDGE_VOICES) && EDGE_VOICES.length > 0 &&
    EDGE_VOICES.every((v) => v && typeof v.id === 'string' && typeof v.lang === 'string' && typeof v.label === 'string') &&
    EDGE_VOICES.some((v) => v.id === 'en-US-AriaNeural'),
    `len=${EDGE_VOICES.length}`,
  );

  const cleaned = sanitizeSsmlText('  A & B < C > "D" \'E\'  \x07\x01 ');
  check(
    'edge-tts sanitizeSsmlText 去除控制字符并转义 XML 特殊字符',
    cleaned.includes('&amp;') && cleaned.includes('&lt;') && cleaned.includes('&gt;') &&
    cleaned.includes('&quot;') && cleaned.includes('&apos;') &&
    !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(cleaned) && !/\s{2,}/.test(cleaned) &&
    sanitizeSsmlText('   ') === '',
    cleaned,
  );

  const ssml = buildSsml({ text: 'Hello world', voice: 'en-US-AriaNeural', rate: 1.2, pitch: '+2Hz' });
  check(
    'edge-tts buildSsml 生成含 speak/voice/prosody 的合法 SSML',
    ssml.startsWith('<speak') && ssml.includes("name='en-US-AriaNeural'") &&
    ssml.includes("rate='+20%'") && ssml.includes("pitch='+2Hz'") &&
    ssml.endsWith('</speak>') && buildSsml({ text: '' }) === '',
    ssml,
  );

  const nowMs = 1_700_000_000_000;
  const gecA = await computeSecMsGec(nowMs);
  const gecB = await computeSecMsGec(nowMs);
  check(
    'edge-tts computeSecMsGec 固定时刻确定性且为 64 位大写 hex',
    gecA === gecB && /^[0-9A-F]{64}$/.test(gecA),
    gecA,
  );

  // parseEdgeBinaryFrame：2 字节大端头长 + header 文本 + payload
  function buildEdgeFrame(path, payload) {
    const headerText = `X-RequestId:test\r\nContent-Type:audio/mpeg\r\nPath:${path}\r\n`;
    const headerBytes = new TextEncoder().encode(headerText);
    const buf = new Uint8Array(2 + headerBytes.length + payload.length);
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, headerBytes.length, false);
    buf.set(headerBytes, 2);
    buf.set(payload, 2 + headerBytes.length);
    return buf;
  }

  const frame = buildEdgeFrame('audio', new Uint8Array([9, 8, 7]));
  const parsed = parseEdgeBinaryFrame(frame);
  const parsedFromBuffer = parseEdgeBinaryFrame(frame.buffer);
  check(
    'edge-tts parseEdgeBinaryFrame 正确解析 path/headers/payload（Uint8Array 与 ArrayBuffer）',
    parsed.path === 'audio' && parsed.headers['content-type'] === 'audio/mpeg' &&
    parsed.payload.length === 3 && parsed.payload[0] === 9 && parsed.payload[1] === 8 && parsed.payload[2] === 7 &&
    parsedFromBuffer.path === 'audio' && parsedFromBuffer.payload.length === 3,
    `path=${parsed.path} len=${parsed.payload.length}`,
  );

  // mock WebSocket 合成：模拟 audio.metadata(WordBoundary) + audio 二进制帧 + turn.end
  function makeMockWS({ audioChunks, boundaries }) {
    return class MockWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.binaryType = 'arraybuffer';
        this.sent = [];
        setTimeout(() => {
          this.readyState = 1;
          if (this.onopen) this.onopen();
        }, 0);
      }
      send(msg) {
        this.sent.push(msg);
        if (typeof msg === 'string' && msg.includes('Path:ssml')) {
          setTimeout(() => this._emit(), 5);
        }
      }
      _emit() {
        const meta = {
          Metadata: boundaries.map((b) => ({
            Type: 'WordBoundary',
            Data: {
              text: { Text: b.text },
              Offset: b.offsetMs * 10000,
              Duration: b.durationMs * 10000,
            },
          })),
        };
        if (this.onmessage) {
          this.onmessage({
            data: `X-RequestId:t\r\nContent-Type:application/json\r\nPath:audio.metadata\r\n\r\n${JSON.stringify(meta)}`,
          });
        }
        for (const chunk of audioChunks) {
          if (this.onmessage) this.onmessage({ data: buildEdgeFrame('audio', chunk) });
        }
        if (this.onmessage) {
          this.onmessage({ data: `X-RequestId:t\r\nPath:turn.end\r\n\r\n` });
        }
      }
      close() {
        this.readyState = 3;
      }
    };
  }

  const MockWS = makeMockWS({
    audioChunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])],
    boundaries: [
      { text: 'hello', offsetMs: 1000, durationMs: 500 },
      { text: 'world', offsetMs: 2000, durationMs: 400 },
    ],
  });
  const tts = await synthesizeEdgeTts({
    text: 'Hello world.',
    voice: 'en-US-AriaNeural',
    rate: 1,
    pitch: '+0Hz',
    timeoutMs: 4000,
    createWebSocket: (url) => new MockWS(url),
  });
  check(
    'edge-tts synthesizeEdgeTts mock WS 合成音频并解析 WordBoundary',
    tts && tts.ok === true && tts.mimeType === 'audio/mpeg' &&
    typeof tts.dataUrl === 'string' && tts.dataUrl.startsWith('data:audio/mpeg;base64,') &&
    Array.isArray(tts.wordBoundaries) && tts.wordBoundaries.length === 2 &&
    tts.wordBoundaries[0].text === 'hello' && tts.wordBoundaries[0].offsetMs === 1000 && tts.wordBoundaries[0].durationMs === 500 &&
    tts.wordBoundaries[1].text === 'world' && tts.wordBoundaries[1].offsetMs === 2000,
    JSON.stringify({ ok: tts.ok, wb: tts.wordBoundaries, err: tts.error }),
  );

  const emptyTts = await synthesizeEdgeTts({ text: '   ', createWebSocket: (url) => new MockWS(url) });
  check('edge-tts 空文本快速失败返回 { ok:false }', emptyTts && emptyTts.ok === false);
}

/* =========================================================================
 * Part 1.3 — anki-sync.js（esbuild 桩隔离注入）
 * ========================================================================= */
let _ankiMod = null;
async function loadAnkiModule() {
  if (_ankiMod) return _ankiMod;
  const { build } = await import('esbuild');

  const STUBS = {
    'storage.js': [
      "export function normalizeWord(w){ return String(w==null?'':w).trim().toLowerCase(); }",
      "export async function getSettings(){ const t=globalThis.__ANKI_TEST__; return (t&&t.settings)||{}; }",
      "export async function getVocab(){ const t=globalThis.__ANKI_TEST__; return (t&&t.vocab)||[]; }",
      "export async function saveVocab(v){ const t=globalThis.__ANKI_TEST__; if(t) t.savedVocab=v; }",
      "export async function withVocabLock(fn){ return fn(); }",
    ].join('\n'),
    'idb.js': [
      "export async function getMediaClip(id){ const t=globalThis.__ANKI_TEST__; const m=(t&&t.media)||{}; return m[id]||null; }",
    ].join('\n'),
    'translate-llm.js': [
      'export function capped(fn){ return fn(undefined); }',
    ].join('\n'),
    'livecap-coordinator.js': [
      "export async function blobToBase64DataUrl(blob,mime){ const buf=Buffer.from(await blob.arrayBuffer()); return 'data:'+(mime||'application/octet-stream')+';base64,'+buf.toString('base64'); }",
    ].join('\n'),
    'site-injection.js': [
      "export function isOurExtensionPage(){ const t=globalThis.__ANKI_TEST__; return !t||t.isOurPage!==false; }",
    ].join('\n'),
  };

  const plugin = {
    name: 'anki-stub-plugin',
    setup(ctx) {
      ctx.onResolve(
        { filter: /(?:^|\/)(storage|idb|translate-llm|livecap-coordinator|site-injection)\.js$/ },
        (args) => {
          const base = args.path.split('/').pop();
          if (STUBS[base]) return { path: base, namespace: 'anki-stub' };
          return null;
        },
      );
      ctx.onLoad({ filter: /.*/, namespace: 'anki-stub' }, (args) => ({
        contents: STUBS[args.path],
        loader: 'js',
      }));
    },
  };

  const result = await build({
    entryPoints: [join(extDir, 'src/background/anki-sync.js')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [plugin],
    logLevel: 'silent',
  });

  const code = result.outputFiles[0].text;
  const tmp = join(tmpdir(), `rv-anki-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(tmp, code, 'utf8');
  try {
    _ankiMod = await import(pathToFileURL(tmp).href);
  } finally {
    try { unlinkSync(tmp); } catch (_) {}
  }
  return _ankiMod;
}

{
  const realFetch = globalThis.fetch;
  const sender = { url: 'chrome-extension://test/src/sidepanel/sidepanel.html' };
  try {
    const anki = await loadAnkiModule();

    // (a) sender 守卫：非扩展页 forbidden
    globalThis.__ANKI_TEST__ = { isOurPage: false };
    const forbidden = await anki.handleAnkiTest(sender);
    check('anki-sync 非扩展页来源被拒绝（forbidden）', forbidden && forbidden.ok === false && forbidden.error === 'forbidden', JSON.stringify(forbidden));

    // (b) deckNames 失败早退
    globalThis.__ANKI_TEST__ = {
      settings: { ankiEnabled: true, ankiDeck: 'Deck', ankiModelName: 'Basic', ankiFieldMap: { front: 'Front', back: 'Back' } },
      vocab: [],
      isOurPage: true,
    };
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const down = await anki.handleAnkiPush(
      { items: [{ word: 'alpha', pos: 'n.', meaning: '甲', stage: 1 }] },
      sender,
    );
    check(
      'anki-sync deckNames 连接失败早退并标记 allConnectFail',
      down && down.ok === false && down.allConnectFail === true && /AnkiConnect 无法访问/.test(String(down.error)),
      JSON.stringify(down),
    );

    // (c) 自定义 model + fieldMap + rvk_ tag 批量 addNotes
    globalThis.__ANKI_TEST__ = {
      settings: { ankiEnabled: true, ankiDeck: 'TestDeck', ankiModelName: 'CustomModel', ankiFieldMap: { front: 'Word', back: 'Definition' } },
      vocab: [],
      isOurPage: true,
    };
    const calls = [];
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      const a = body.action;
      if (a === 'deckNames') return { ok: true, json: async () => ({ result: ['TestDeck'] }) };
      if (a === 'modelFieldNames') return { ok: true, json: async () => ({ result: ['Word', 'Definition'] }) };
      if (a === 'addNotes') return { ok: true, json: async () => ({ result: body.params.notes.map((_, i) => 100 + i) }) };
      return { ok: true, json: async () => ({ result: null }) };
    };
    const pushed = await anki.handleAnkiPush(
      {
        items: [
          { word: 'tariff', pos: 'n.', meaning: '关税', phonetic: '/ˈtærɪf/', defEn: 'tax', sentence: 'A tariff was imposed.', stage: 2 },
          { word: 'yield', pos: 'n.', meaning: '收益率', phonetic: '/jiːld/', defEn: 'return', sentence: 'Yields rose.', stage: 3 },
        ],
      },
      sender,
    );
    const addCall = calls.find((c) => c.action === 'addNotes');
    const notes = addCall ? addCall.params.notes : [];
    check(
      'anki-sync 自定义 model/fieldMap + rvk_ tag 批量 addNotes 推送成功',
      pushed && pushed.ok === true && pushed.pushed === 2 &&
      notes.length === 2 &&
      notes.every((n) => n.deckName === 'TestDeck' && n.modelName === 'CustomModel' &&
        Object.prototype.hasOwnProperty.call(n.fields, 'Word') &&
        Object.prototype.hasOwnProperty.call(n.fields, 'Definition')) &&
      notes[0].fields.Word === 'tariff' && String(notes[0].fields.Definition).includes('关税') &&
      notes.every((n) => Array.isArray(n.tags) && n.tags.some((t) => /^rvk_[0-9a-f]{12}$/.test(t)) &&
        n.tags.includes('news-vocab') && n.tags.some((t) => /^stage\d$/.test(t))),
      JSON.stringify({ pushed, note0: notes[0] }),
    );

    // (d) 动态音频扩展名 .webm / .mp3
    const fakeBlob = (type) => ({ type, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
    globalThis.__ANKI_TEST__ = {
      settings: { ankiEnabled: true, ankiDeck: 'D', ankiModelName: 'Basic', ankiFieldMap: { front: 'Front', back: 'Back' } },
      vocab: [],
      isOurPage: true,
      media: {
        clip_webm: { mimeType: 'audio/webm', blob: fakeBlob('audio/webm') },
        clip_mp3: { mimeType: 'audio/mpeg', blob: fakeBlob('audio/mpeg') },
      },
    };
    const mediaCalls = [];
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      mediaCalls.push(body);
      const a = body.action;
      if (a === 'deckNames') return { ok: true, json: async () => ({ result: ['D'] }) };
      if (a === 'modelFieldNames') return { ok: true, json: async () => ({ result: ['Front', 'Back'] }) };
      if (a === 'storeMediaFile') return { ok: true, json: async () => ({ result: 'OK' }) };
      if (a === 'addNotes') return { ok: true, json: async () => ({ result: body.params.notes.map((_, i) => 200 + i) }) };
      return { ok: true, json: async () => ({ result: null }) };
    };
    const mediaRes = await anki.handleAnkiPush(
      {
        items: [
          { word: 'alpha', pos: 'n.', meaning: '甲', audioClipId: 'clip_webm', stage: 1 },
          { word: 'beta', pos: 'n.', meaning: '乙', audioClipId: 'clip_mp3', stage: 1 },
        ],
      },
      sender,
    );
    const storeNames = mediaCalls.filter((c) => c.action === 'storeMediaFile').map((c) => c.params.filename);
    check(
      'anki-sync 按 MIME 动态选择 .webm / .mp3 并去重上传媒体',
      mediaRes && mediaRes.ok === true && mediaRes.pushed === 2 && mediaRes.mediaUploaded === 2 &&
      storeNames.some((f) => f.endsWith('.webm')) && storeNames.some((f) => f.endsWith('.mp3')),
      JSON.stringify({ mediaRes, storeNames }),
    );
  } catch (err) {
    check('anki-sync 桩隔离模块加载与用例执行', false, String((err && err.message) || err));
  } finally {
    globalThis.fetch = realFetch;
    try { delete globalThis.__ANKI_TEST__; } catch (_) {}
  }
}

/* =========================================================================
 * Part 1.4 — quiz-and-wrapup.js
 * ========================================================================= */
{
  const cards = [
    { id: 'c1', word: 'tariff', meaning: '关税', sentence: 'A new tariff was imposed on imports.', pos: 'n.' },
    { id: 'c2', word: 'yield', meaning: '收益率', sentence: 'Bond yields rose sharply.', pos: 'n.' },
    { id: 'c3', word: 'volatility', meaning: '波动率', sentence: 'Market volatility increased.', pos: 'n.' },
  ];
  const makeCloze = (s, w) => s.replace(new RegExp(w, 'i'), '____');
  const quiz = generateLocalQuizFallback(cards, makeCloze);
  check(
    'quiz generateLocalQuizFallback 生成 cloze/choice 混合且选项含正确答案',
    Array.isArray(quiz) && quiz.length === 3 &&
    quiz[0].type === 'cloze' && quiz[0].answer === 'tariff' && String(quiz[0].prompt).includes('____') &&
    quiz[1].type === 'choice' && quiz[1].answer === '收益率' &&
    Array.isArray(quiz[1].options) && quiz[1].options.length === 4 && quiz[1].options.includes('收益率') &&
    generateLocalQuizFallback([], makeCloze).length === 0,
    JSON.stringify(quiz),
  );

  const cardsById = new Map([['c1', { word: 'tariff', meaning: '关税', sentence: 'A tariff was imposed.', lapses: 3 }]]);
  const md = exportSessionDailyMarkdown({
    dateStr: '2026-12-04',
    reviewedCount: 10,
    againCount: 2,
    goodCount: 6,
    hardCount: 1,
    easyCount: 1,
    cardsById,
    againIds: ['c1'],
    confusablePairs: [{ word: 'tariff', partner: 'duty' }],
  });
  check(
    'wrapup exportSessionDailyMarkdown 输出含 frontmatter/KPI/错词表/易混表',
    typeof md === 'string' &&
    md.includes('---') && md.includes('date: 2026-12-04') &&
    md.includes('reviewed: 10') && md.includes('accuracy: 80%') &&
    md.includes('## 高危错词复盘') && md.includes('[[tariff]]') &&
    md.includes('**tariff**') && md.includes('duty'),
    md.slice(0, 160),
  );
}

/* =========================================================================
 * Part 1.4b — llm-stream 端口契约（translate-llm ↔ service-worker ↔ quiz-and-wrapup）
 * ========================================================================= */
{
  const realChrome = globalThis.chrome;
  const realFetch = globalThis.fetch;
  try {
    const stubDict = {
      async loadLocalDictCore() {},
      async loadFinanceDict() {},
      async loadPhraseDict() {},
      getLocalLemmaMap() { return new Map(); },
      getFinanceDict() {
        return new Map([
          ['treasury bond', { zh: '国债', note: '政府债券' }],
          ['repo', { zh: '回购协议', note: '短期抵押融资' }],
        ]);
      },
      getEntityDict() {
        return new Map([['federal reserve', { en: 'Federal Reserve', zh: '美联储', note: '美国央行' }]]);
      },
      getPhraseDict() { return new Map(); },
      getLocalBigDict() { return new Map([['yield', { f: 3200, s: ['收益率'] }]]); },
      async findExact() { return null; },
      async lookupFin() { return null; },
      async lookupPhraseCandidates() { return []; },
    };
    globalThis.chrome = {
      storage: {
        sync: { async get() { return {}; }, async set() {} },
        local: { async get() { return {}; }, async set() {} },
        session: { async get() { return {}; }, async set() {} },
      },
      runtime: { id: 'stream-test', connect: null },
    };
    const { createTranslateEngine } = await import('../src/background/translate-llm.js');
    const engine = createTranslateEngine({ dict: stubDict });
    const llmSettings = {
      enableLLM: true,
      llmBaseUrl: 'https://api.example.com/v1',
      llmModel: 'test-model',
      llmApiKey: 'sk-test',
    };

    const sseBodyFor = (chunks) => {
      const enc = new TextEncoder();
      return new ReadableStream({
        start(ctrl) {
          for (const c of chunks) {
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
          }
          ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
          ctrl.close();
        },
      });
    };

    let fetchMode = 'brief';
    globalThis.fetch = async () => {
      const payloadMap = {
        brief: ['Bond yields ', 'rose sharply.'],
        syntax: ['{"translation":"收益率飙升","structure":"S+V","clauses":[],"keywords":[]}'],
        spoken: ['{"naturalZh":"真夸张","tone":"casual","reductions":[],"slang":[]}'],
      };
      return new Response(sseBodyFor(payloadMap[fetchMode] || ['ok']), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    // 模拟 service-worker.js wireLlmStreamPortListener 消息协议连接 createLlmStreamClient
    const makePortBridge = (handler) => ({
      connect({ name }) {
        if (name !== 'llm-stream') throw new Error('unexpected port ' + name);
        const listeners = [];
        const dcListeners = [];
        const postToClient = (m) => listeners.forEach((fn) => fn(m));
        return {
          onMessage: { addListener(fn) { listeners.push(fn); } },
          onDisconnect: { addListener(fn) { dcListeners.push(fn); } },
          disconnect() {},
          postMessage(msg) {
            if (msg && msg.action === 'start') {
              Promise.resolve(handler(msg, postToClient)).catch((e) => {
                postToClient({ id: msg.id, event: 'error', error: String((e && e.message) || e) });
              });
            }
          },
        };
      },
    });

    const runStreamViaClient = (type, payload, handler) => new Promise((resolve) => {
      globalThis.chrome.runtime.connect = makePortBridge(handler).connect;
      const client = createLlmStreamClient();
      const got = { partials: [], deltas: [], done: null, error: null };
      client.start(type, payload, {
        onPartial: (p) => got.partials.push(p),
        onDelta: (d) => got.deltas.push(d),
        onDone: (d) => { got.done = d; resolve(got); },
        onError: (e) => { got.error = e; resolve(got); },
      });
    });

    // (1) PRE_READ_BRIEF: partial + delta + done.ok === true
    fetchMode = 'brief';
    const briefRes = await runStreamViaClient('PRE_READ_BRIEF', { text: 'Treasury bond yields jumped after inflation data.' }, async (msg, post) => {
      await engine.streamPreReadBrief(msg.payload.text, 'Markets', llmSettings, false, {
        onPartial: (brief) => post({ id: msg.id, event: 'partial', data: brief }),
        onDelta: (delta) => post({ id: msg.id, event: 'delta', delta }),
        onDone: (data) => post({ id: msg.id, event: 'done', data }),
      });
    });

    // (2) LLM_SYNTAX_BREAKDOWN: delta + done.ok === true
    fetchMode = 'syntax';
    const synRes = await runStreamViaClient('LLM_SYNTAX_BREAKDOWN', { text: 'Bond yields jumped.' }, async (msg, post) => {
      await engine.streamSyntaxBreakdown(msg.payload.text, llmSettings, 'news', {
        onDelta: (delta) => post({ id: msg.id, event: 'delta', delta }),
        onDone: (data) => post({ id: msg.id, event: 'done', data }),
      });
    });

    // (3) LLM_SPOKEN_NOTES: delta + done.ok === true
    fetchMode = 'spoken';
    const spkRes = await runStreamViaClient('LLM_SPOKEN_NOTES', { text: 'No way, that is wild!' }, async (msg, post) => {
      await engine.streamSpokenNotes(msg.payload.text, 'youtube', '', llmSettings, {
        onDelta: (delta) => post({ id: msg.id, event: 'delta', delta }),
        onDone: (data) => post({ id: msg.id, event: 'done', data }),
      });
    });

    // (4) error event 透传 msg.error 字段
    const errRes = await runStreamViaClient('LLM_SYNTAX_BREAKDOWN', { text: 'fail' }, async () => {
      throw new Error('rate limited upstream');
    });

    const contractOk = Boolean(
      briefRes.partials.length >= 1 &&
      briefRes.deltas.join('') === 'Bond yields rose sharply.' &&
      briefRes.done && briefRes.done.ok === true && briefRes.done.brief &&
      synRes.deltas.length >= 1 &&
      synRes.done && synRes.done.ok === true && synRes.done.breakdown && synRes.done.breakdown.translation === '收益率飙升' &&
      spkRes.deltas.length >= 1 &&
      spkRes.done && spkRes.done.ok === true && spkRes.done.notes && spkRes.done.notes.naturalZh === '真夸张' &&
      errRes.error && errRes.error.message === 'rate limited upstream'
    );
    check(
      'llm-stream 端口契约：partial + delta + done(ok:true) + error 完整透传',
      contractOk,
      JSON.stringify({
        briefOk: briefRes.done && briefRes.done.ok,
        briefDeltas: briefRes.deltas,
        synOk: synRes.done && synRes.done.ok,
        spkOk: spkRes.done && spkRes.done.ok,
        errMsg: errRes.error && errRes.error.message,
      }),
    );

    // ---- v2.1 (a) O(tokens) glossary index + (b) fastSentenceFirst stream + localLLM zero-leak ----
    const fetchLog = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      fetchLog.push(u);
      if (u.includes('translate.googleapis.com')) {
        return new Response(JSON.stringify({ sentences: [{ trans: '国债报告推动美联储关注' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('clients5.google.com') || u.includes('mymemory.translated.net')) {
        return new Response(JSON.stringify([[['国债报告推动美联储关注', 'src', null, null]]]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/chat/completions')) {
        await new Promise((r) => setTimeout(r, 40));
        const body = init && init.body ? JSON.parse(init.body) : {};
        const userText = body.messages && body.messages[1] ? String(body.messages[1].content) : '';
        const text = userText.includes('Confidential internal memo')
          ? '内部机密备忘录'
          : '【AI精修】美债季度报告引发美联储关注';
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('unexpected url ' + u);
    };

    const fastEvents = [];
    const fastDone = await engine.streamTranslateSentence(
      'Treasury bond quarterly report drew Federal Reserve scrutiny.',
      { ...llmSettings, translateSource: 'auto', fastSentenceFirst: true },
      {
        tabId: 42,
        onPartial: (p) => fastEvents.push({ event: 'partial', data: p }),
        onDone: (d) => fastEvents.push({ event: 'done', data: d }),
      },
    );
    const tabTerms = engine.getTabGlossary(42).map((x) => x.term.toLowerCase());
    const fastPartial = fastEvents.find((e) => e.event === 'partial');
    const fastFinal = fastEvents.find((e) => e.event === 'done');
    check(
      'v2.1 O(tokens) 术语词边界索引命中（treasury bond/federal reserve 命中，report 不误中 repo）',
      tabTerms.includes('treasury bond') && tabTerms.includes('federal reserve') && !tabTerms.includes('repo'),
      JSON.stringify(tabTerms),
    );
    check(
      'v2.1 fastSentenceFirst 流式：先推 partial MT 初译，再推 done AI 精修',
      Boolean(
        fastPartial && fastPartial.data.ok === true && fastPartial.data.draft === true && fastPartial.data.text &&
        fastFinal && fastFinal.data.ok === true && fastFinal.data.refined === true && fastFinal.data.source === 'llm' &&
        fastDone && fastDone.refined === true
      ),
      JSON.stringify(fastEvents),
    );

    fetchLog.length = 0;
    const localOnlyOut = await engine.streamTranslateSentence(
      'Confidential internal memo for local model.',
      { translateSource: 'localLLM', enableLLM: true, llmBaseUrl: 'http://127.0.0.1:11434/v1', llmModel: 'qwen3.5:9b' },
      { tabId: 43 },
    );
    const mtLeaked = fetchLog.some((u) => u.includes('googleapis.com') || u.includes('clients5') || u.includes('mymemory'));
    check(
      'v2.1 localLLM 隐私零泄漏（仅请求本机 LLM，零公网 MT 请求）',
      localOnlyOut && localOnlyOut.ok === true && localOnlyOut.text === '内部机密备忘录' && !mtLeaked && fetchLog.every((u) => u.startsWith('http://127.0.0.1:11434/')),
      JSON.stringify({ localOnlyOut, fetchLog }),
    );
  } finally {
    globalThis.chrome = realChrome;
    globalThis.fetch = realFetch;
  }
}

/* =========================================================================
 * Part 1.4c — storage.js v2.1 默认设置与 toContentSettings 透传
 * ========================================================================= */
{
  const defContent = toContentSettings(DEFAULT_SETTINGS);
  const offContent = toContentSettings({ ...DEFAULT_SETTINGS, autoPronounceLookup: false, fastSentenceFirst: false });
  check(
    'storage.js v2.1 默认开启 autoPronounceLookup / fastSentenceFirst 并精确透传至 toContentSettings',
    DEFAULT_SETTINGS.autoPronounceLookup === true &&
    DEFAULT_SETTINGS.fastSentenceFirst === true &&
    defContent.autoPronounceLookup === true &&
    defContent.fastSentenceFirst === true &&
    offContent.autoPronounceLookup === false &&
    offContent.fastSentenceFirst === false,
    JSON.stringify({ defContent: { autoPronounceLookup: defContent.autoPronounceLookup, fastSentenceFirst: defContent.fastSentenceFirst }, offContent: { autoPronounceLookup: offContent.autoPronounceLookup, fastSentenceFirst: offContent.fastSentenceFirst } }),
  );
}

/* =========================================================================
 * Part 1.5 — 数据文件完整性
 * ========================================================================= */
{
  const hot = JSON.parse(readFileSync(join(extDir, 'src/data/hot-dict-3500.json'), 'utf8'));
  const hotEntries = (hot && hot.e && typeof hot.e === 'object') ? hot.e : {};
  check(
    'hot-dict-3500.json 含 cancel 词条（3500 条）',
    Object.keys(hotEntries).length === 3500 && Boolean(hotEntries.cancel && Array.isArray(hotEntries.cancel.s)),
    `entries=${Object.keys(hotEntries).length}`,
  );

  const ecdict = JSON.parse(readFileSync(join(extDir, 'src/data/ecdict-common.json'), 'utf8'));
  const entries = Array.isArray(ecdict) ? ecdict : (Array.isArray(ecdict.e) ? ecdict.e : []);
  const hasCefrKey = entries.some((e) => e && Object.prototype.hasOwnProperty.call(e, 'cefr'));
  const key = hasCefrKey ? 'cefr' : (entries.some((e) => e && 'level' in e) ? 'level' : 'c');
  const covered = entries.filter((e) => e && e[key] != null && e[key] !== '').length;
  check(
    'ecdict-common.json cefr 覆盖率 100%',
    entries.length > 0 && covered === entries.length,
    `key=${key} total=${entries.length} covered=${covered}`,
  );
}

/* =========================================================================
 * Part 2 — 真实 Chromium --load-extension 矩阵（仅 RV_E2E=1）
 * ========================================================================= */
async function runPart2() {
  const { chromium } = await import('playwright');
  const { buildContentBundle } = await import('./build.mjs');

  const userDataDir = mkdtempSync(join(tmpdir(), 'rv-e2e-'));
  let context;
  let server;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        '--headless=new',
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
        '--no-sandbox',
      ],
    });
    const webErrors = [];
    context.on('weberror', (err) => webErrors.push(String(err.error())));

    // ---- (1) Service Worker 启动 + manifest version + 消息路由就绪 ----
    let extId = '';
    try {
      let sw = context.serviceWorkers()[0];
      if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
      const swUrl = sw.url();
      extId = new URL(swUrl).host;
      const probePage = await context.newPage();
      let probe = null;
      try {
        await probePage.goto(`chrome-extension://${extId}/src/pdf/viewer.html`, { waitUntil: 'domcontentloaded' });
        probe = await probePage.evaluate(async () => {
          const m = chrome.runtime.getManifest();
          const msgResp = await chrome.runtime.sendMessage({ type: 'PING_E2E_CHECK' }).catch((e) => ({ error: String(e) }));
          return { version: m && m.version, sw: m && m.background && m.background.service_worker, msgResp };
        });
      } finally {
        await probePage.close();
      }
      const swResponsive = probe && probe.msgResp && probe.msgResp.ok === false && String(probe.msgResp.error || '').includes('PING_E2E_CHECK');
      check(
        'E2E Service Worker 启动且 manifest version === 2.1.0',
        probe && probe.version === '2.1.0' && swUrl.endsWith('/src/background/service-worker.js') && swResponsive && webErrors.length === 0,
        JSON.stringify({ extId, swUrl, probe, webErrors }),
      );
    } catch (err) {
      check('E2E Service Worker 启动且 manifest version === 2.1.0', false, String((err && err.message) || err));
    }

    // ---- (2) PDF / EPUB viewer 零 pageerror 加载 ----
    for (const [label, path] of [
      ['pdf/viewer.html', 'src/pdf/viewer.html'],
      ['epub/viewer.html', 'src/epub/viewer.html'],
    ]) {
      const errs = [];
      const page = await context.newPage();
      page.on('pageerror', (e) => errs.push(e.message));
      try {
        await page.goto(`chrome-extension://${extId}/${path}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#btn-theme', { timeout: 8000 }).catch(() => {});
        const loaded = await page.evaluate(() => !!document.getElementById('btn-theme') && typeof window.matchMedia === 'function');
        check(`E2E ${label} 零 pageerror 加载`, errs.length === 0 && loaded, `errors=${JSON.stringify(errs)} loaded=${loaded}`);
      } catch (err) {
        check(`E2E ${label} 零 pageerror 加载`, false, String((err && err.message) || err));
      } finally {
        await page.close();
      }
    }

    // ---- (3) X 推文单击（注入 debug bundle + mock chrome，复用本地 http 服务）----
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
    };
    server = http.createServer((req, res) => {
      const cleanUrl = String(req.url || '/').split('?')[0];
      const filePath = join(extDir, cleanUrl.replace(/^\/+/, ''));
      try {
        if (!filePath.startsWith(extDir)) throw new Error('out of root');
        const data = readFileSync(filePath);
        res.setHeader('Content-Type', mime[filePath.slice(filePath.lastIndexOf('.'))] || 'application/octet-stream');
        res.end(data);
      } catch (_) {
        res.statusCode = 404;
        res.end('Not found');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const dictJs = readFileSync(join(extDir, 'src/lib/local-dict.js'), 'utf8');
      const bundle = await buildContentBundle({ write: false, debug: true });
      const contentJs = bundle.outputFiles[0].text;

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
          window.__xNavClicks = 0; window.__qtNavClicks = 0; window.__linkClicks = 0;
          document.getElementById('t1').addEventListener('click', () => { window.__xNavClicks += 1; });
          document.getElementById('qt1').addEventListener('click', () => { window.__qtNavClicks += 1; });
          document.getElementById('tweet-link').addEventListener('click', (ev) => { ev.preventDefault(); window.__linkClicks += 1; });
          window.chrome = {
            runtime: {
              id: 'xE2E',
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

      const xPage = await context.newPage();
      await xPage.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: xHtml }));
      await xPage.goto('https://x.com/test/status/1', { waitUntil: 'domcontentloaded' });
      await xPage.waitForFunction(() => !!window.__rvDebug);
      await xPage.waitForTimeout(200);

      const pt1 = await xPage.evaluate(() => {
        const n = document.querySelector('#tt1 span').firstChild;
        const idx = n.nodeValue.indexOf('tariff');
        const r = document.createRange();
        r.setStart(n, idx); r.setEnd(n, idx + 6);
        const rc = r.getBoundingClientRect();
        return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
      });
      await xPage.mouse.click(pt1.x, pt1.y);
      await xPage.waitForTimeout(250);
      const res1 = await xPage.evaluate(() => ({ visible: window.__rvDebug.visible(), head: window.__rvDebug.head(), xNav: window.__xNavClicks }));

      const pt2 = await xPage.evaluate(() => {
        const n = document.querySelector('#tt2 span').firstChild;
        const idx = n.nodeValue.indexOf('sanctions');
        const r = document.createRange();
        r.setStart(n, idx); r.setEnd(n, idx + 9);
        const rc = r.getBoundingClientRect();
        return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
      });
      await xPage.mouse.click(pt2.x, pt2.y);
      await xPage.waitForTimeout(250);
      const res2 = await xPage.evaluate(() => ({ visible: window.__rvDebug.visible(), head: window.__rvDebug.head(), xNav: window.__xNavClicks, qtNav: window.__qtNavClicks }));

      const linkPt = await xPage.evaluate(() => {
        const rc = document.getElementById('tweet-link').getBoundingClientRect();
        return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
      });
      await xPage.mouse.click(linkPt.x, linkPt.y);
      await xPage.waitForTimeout(150);
      const linkClicks = await xPage.evaluate(() => window.__linkClicks);

      check(
        'E2E X 推文单击（含引用推文 [role="link"]）正常查词不跳页，<a> 仍可点击',
        res1.visible && res1.head === 'tariff' && res1.xNav === 0 &&
        res2.visible && res2.head === 'sanctions' && res2.xNav === 0 && res2.qtNav === 0 &&
        linkClicks === 1,
        JSON.stringify({ res1, res2, linkClicks }),
      );
      await xPage.close();

      // ---- (3b) v2.1 单击单词防重入自动发音 + 长选区单通道 llm-stream 翻译 ----
      const v21Html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-size:18px;line-height:1.8;">
        <p id="p-word">Market <span id="w-sanctions">sanctions</span> tightened quickly.</p>
        <p id="p-long"><span id="s-long">The central bank kept benchmark interest rates unchanged today amid persistent inflation concerns.</span></p>
        <script>
          window.__spokenWords = [];
          window.__lookupCalls = [];
          window.__streamStarts = [];
          window.__edgePrefetchCalls = 0;
          const origSpeak = window.speechSynthesis && window.speechSynthesis.speak ? window.speechSynthesis.speak.bind(window.speechSynthesis) : null;
          window.speechSynthesis = window.speechSynthesis || {};
          window.speechSynthesis.cancel = () => {};
          window.speechSynthesis.getVoices = () => [];
          window.speechSynthesis.speak = (u) => {
            window.__spokenWords.push(String((u && u.text) || ''));
            if (u && typeof u.onend === 'function') setTimeout(() => u.onend(), 10);
          };
          window.chrome = {
            runtime: {
              id: 'v21E2E',
              getManifest: () => ({ content_scripts: [{ matches: ['https://*/*'] }] }),
              getURL: (p) => '${baseUrl}/' + p,
              onMessage: { addListener() {} },
              connect: ({ name }) => {
                const listeners = [];
                const dcListeners = [];
                return {
                  onMessage: { addListener(fn) { listeners.push(fn); } },
                  onDisconnect: { addListener(fn) { dcListeners.push(fn); } },
                  disconnect() {},
                  postMessage(msg) {
                    if (name === 'llm-stream' && msg && msg.action === 'start') {
                      window.__streamStarts.push({ type: msg.type, text: msg.payload && msg.payload.text });
                      setTimeout(() => {
                        listeners.forEach((fn) => fn({ id: msg.id, event: 'partial', data: { ok: true, text: '央行今天维持基准利率不变', source: 'google', draft: true } }));
                      }, 15);
                      setTimeout(() => {
                        listeners.forEach((fn) => fn({ id: msg.id, event: 'done', data: { ok: true, text: '【AI精修】鉴于通胀压力持续，央行今日维持基准利率不变。', source: 'llm', refined: true } }));
                      }, 160);
                    }
                  },
                };
              },
              sendMessage: async (m) => {
                if (m.type === 'GET_SETTINGS') return { ok: true, settings: { lookupTrigger: 'click', autoPronounceLookup: true, fastSentenceFirst: true, ttsEngine: 'edge', pageHighlight: false, themeMode: 'auto' } };
                if (m.type === 'GET_TODAY_COUNT') return { ok: true, count: 0 };
                if (m.type === 'GET_VOCAB') return { ok: true, list: [] };
                if (m.type === 'GET_INFLECTIONS') return { ok: true, forms: {} };
                if (m.type === 'FIND_WORD') return { ok: true, found: false };
                if (m.type === 'EDGE_TTS_SYNTH') { window.__edgePrefetchCalls += 1; return { ok: true, dataUrl: 'data:audio/mpeg;base64,SUQz', wordBoundaries: [] }; }
                if (m.type === 'LOOKUP') {
                  window.__lookupCalls.push(m.word);
                  await new Promise((r) => setTimeout(r, 90));
                  return { ok: true, word: m.word, result: { word: m.word, phonetic: '/ˈsæŋkʃənz/', meaning: 'n. 制裁（服务端补全）' } };
                }
                return { ok: true };
              },
            },
            storage: { local: { async get() { return {}; }, async set() {} } },
          };
        </script>
        <script>${dictJs}</script>
        <script>${contentJs}</script>
      </body></html>`;

      const v21Page = await context.newPage();
      await v21Page.route('https://news.example.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: v21Html }));
      await v21Page.goto('https://news.example.test/article/1', { waitUntil: 'domcontentloaded' });
      await v21Page.waitForFunction(() => !!window.__rvDebug);
      await v21Page.waitForTimeout(150);

      const wPt = await v21Page.evaluate(() => {
        const rc = document.getElementById('w-sanctions').getBoundingClientRect();
        return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2 };
      });
      // 快速连续点击两次（< 350ms），并等待 90ms LOOKUP 延迟补全重渲染
      await v21Page.mouse.click(wPt.x, wPt.y);
      await v21Page.waitForTimeout(40);
      await v21Page.mouse.click(wPt.x, wPt.y);
      await v21Page.waitForTimeout(220);
      const wordRes = await v21Page.evaluate(() => ({
        head: window.__rvDebug.head(),
        spoken: window.__spokenWords.slice(),
        edgePrefetch: window.__edgePrefetchCalls,
        lookupCalls: window.__lookupCalls.slice(),
      }));

      // 拖选 >6 词长句，校验单通道 llm-stream partial 初译 -> done AI 精修，且不触发 LOOKUP
      await v21Page.evaluate(() => { window.__lookupCalls = []; window.__streamStarts = []; });
      const dragPts = await v21Page.evaluate(() => {
        const rc = document.getElementById('s-long').getBoundingClientRect();
        return { startX: rc.left + 4, startY: rc.top + rc.height / 2, endX: rc.right - 4, endY: rc.top + rc.height / 2 };
      });
      await v21Page.mouse.move(dragPts.startX, dragPts.startY);
      await v21Page.mouse.down();
      await v21Page.mouse.move(dragPts.endX, dragPts.endY, { steps: 10 });
      await v21Page.mouse.up();
      await v21Page.waitForFunction(() => {
        const t = (window.__rvDebug && window.__rvDebug.bubbleText()) || '';
        return t.includes('初译 · AI精修中…');
      }, { timeout: 5000 });
      const draftState = await v21Page.evaluate(() => (window.__rvDebug && window.__rvDebug.bubbleText()) || '');
      await v21Page.waitForFunction(() => {
        const t = (window.__rvDebug && window.__rvDebug.bubbleText()) || '';
        return t.includes('【AI精修】');
      }, { timeout: 5000 });
      const finalState = await v21Page.evaluate(() => ({
        text: (window.__rvDebug && window.__rvDebug.bubbleText()) || '',
        lookups: window.__lookupCalls.slice(),
        streams: window.__streamStarts.slice(),
      }));

      check(
        'v2.1 E2E 单击单词自动发音去重（连击+延迟补全只播 1 次）+ 选区单通道 llm-stream 初译到精修',
        wordRes.head === 'sanctions' &&
        wordRes.spoken.length === 1 && wordRes.spoken[0] === 'sanctions' &&
        wordRes.edgePrefetch === 1 &&
        draftState.includes('央行今天维持基准利率不变') &&
        draftState.includes('初译 · AI精修中…') &&
        finalState.text.includes('【AI精修】鉴于通胀压力持续，央行今日维持基准利率不变。') &&
        finalState.lookups.length === 0 &&
        finalState.streams.length === 1 && finalState.streams[0].type === 'TRANSLATE_SENTENCE',
        JSON.stringify({ wordRes, draftState, finalState }),
      );
      await v21Page.close();
    } catch (err) {
      check('E2E X 推文单击矩阵', false, String((err && err.message) || err));
    }

    // ---- (4) IDB 100 vs 1000 并行 put 每操作耗时比 < 2.5（O(1) 基准）----
    try {
      const benchPage = await context.newPage();
      await benchPage.goto(`chrome-extension://${extId}/src/pdf/viewer.html`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      const bench = await benchPage.evaluate(async () => {
        function openBench() {
          return new Promise((resolve, reject) => {
            const req = indexedDB.open('rv_vocab_bench_db', 1);
            req.onupgradeneeded = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains('bench')) db.createObjectStore('bench', { keyPath: 'id' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
        }
        function run(db, count) {
          return new Promise((resolve, reject) => {
            const tx = db.transaction('bench', 'readwrite');
            const store = tx.objectStore('bench');
            const t0 = performance.now();
            for (let i = 0; i < count; i += 1) store.put({ id: i, v: 'x'.repeat(32) });
            tx.oncomplete = () => resolve(performance.now() - t0);
            tx.onerror = () => reject(tx.error);
          });
        }
        const db = await openBench();
        await run(db, 50); // warmup
        const t100 = await run(db, 100);
        const t1000 = await run(db, 1000);
        db.close();
        const perOp100 = t100 / 100;
        const perOp1000 = t1000 / 1000;
        return { t100, t1000, perOp100, perOp1000, ratio: perOp100 > 0 ? perOp1000 / perOp100 : 0 };
      });
      check(
        'E2E IDB 100 vs 1000 并行 put 每操作耗时比 < 2.5（O(1) 基准）',
        bench && Number.isFinite(bench.ratio) && bench.ratio > 0 && bench.ratio < 2.5,
        JSON.stringify(bench),
      );
      await benchPage.close();
    } catch (err) {
      check('E2E IDB 100 vs 1000 并行 put 耗时比', false, String((err && err.message) || err));
    }
  } catch (err) {
    check('E2E Chromium --load-extension 启动', false, String((err && err.message) || err));
  } finally {
    if (server) {
      try { server.close(); } catch (_) {}
    }
    if (context) {
      try { await context.close(); } catch (_) {}
    }
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

if (process.env.RV_E2E === '1') {
  await runPart2();
} else {
  console.log('SKIP  Part 2（设置 RV_E2E=1 以运行真实 Chromium 扩展矩阵）');
}

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);
