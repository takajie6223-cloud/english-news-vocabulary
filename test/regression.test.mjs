/**
 * 回归测试：覆盖原型键安全、SRS 阶梯/毕业判定、备份 XSS 净化、
 * 本地词表质量、-ed 还原、Anki HTML 转义与分批/URL 校验。
 * 运行: node test/regression.test.mjs
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';
import { stageLabel, applyReview } from '../src/lib/srs.js';
import { mergeJsonBackup, toAnkiTsvEnriched } from '../src/lib/export.js';
import { normalizeWord, isValidLlmBaseUrl, toContentSettings, DEFAULT_SETTINGS } from '../src/lib/storage.js';

const root = dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); }
  else { fail += 1; console.log(`FAIL  ${name} — ${detail || ''}`); }
}

// 1. SRS stageLabel & applyReview 毕业/防原型键回归
check('stageLabel(4, false) 返回 15天（非已掌握）', stageLabel(4, false) === '15天', stageLabel(4, false));
check('stageLabel(4, true) 返回 已掌握', stageLabel(4, true) === '已掌握', stageLabel(4, true));
check('stageLabel(0, undefined) 返回 1天', stageLabel(0) === '1天', stageLabel(0));
const revProto = applyReview({ id: '1', word: 'test', stage: 'bad', ease: 2.5 }, 'constructor', 1000);
check('applyReview 非法 stage/grade 防护不 NaN', Number.isFinite(revProto.ease) && revProto.stage === 0 && revProto.gradeHistory[0].g === 'good', JSON.stringify(revProto));

// 2. storage normalizeWord & isValidLlmBaseUrl
check('normalizeWord 弯引号归一化', normalizeWord(" Don\u2019t! ") === "don't", normalizeWord(" Don\u2019t! "));
check('isValidLlmBaseUrl 允许本机 [::1]', isValidLlmBaseUrl('http://[::1]:11434/v1') === true);
check('isValidLlmBaseUrl 拒绝公网明文 http', isValidLlmBaseUrl('http://example.com/v1') === false);
check('isValidLlmBaseUrl 拒绝 file://', isValidLlmBaseUrl('file:///etc/passwd') === false);

// 3. export.js mergeJsonBackup 原型键与 URL XSS 净化 & Anki 制表符转义
const merged = mergeJsonBackup([], [
  JSON.parse('{"word":"sanctions","meaning":"制裁","url":"javascript:alert(1)","__proto__":{"polluted":1},"stage":3}'),
  { word: 'tariff', meaning: '关税', url: 'https://www.wsj.com/articles/x', stage: 'bad' },
]);
check('mergeJsonBackup 剔除 javascript: URL 并清洗原型键',
  merged.next.length === 2 &&
  merged.next[0].url === '' &&
  !Object.prototype.hasOwnProperty.call(merged.next[0], '__proto__') &&
  ({}).polluted === undefined &&
  merged.next[1].url === 'https://www.wsj.com/articles/x' &&
  merged.next[1].stage === undefined,
  JSON.stringify(merged.next));

const tsv = toAnkiTsvEnriched([{
  word: 'foo\tbar',
  phonetic: '/f/',
  pos: 'n.',
  meaning: '测\n试',
  defEn: '',
  sentence: '',
  title: '',
  url: '',
  stage: 0,
}]);
const dataRow = tsv.split('\n')[2] || '';
check('toAnkiTsvEnriched 转义字段内制表符与换行',
  tsv.split('\n').length === 3 && dataRow.includes('<br>') && dataRow.startsWith('foo bar\t'),
  JSON.stringify(tsv));

// 4. local-dict.js 数据质量 + -ed 去尾 e 还原
const dictCode = readFileSync(join(root, '../src/lib/local-dict.js'), 'utf8');
const dictSandbox = { self: {} };
vm.createContext(dictSandbox);
vm.runInContext(dictCode, dictSandbox);
const localDict = dictSandbox.self.RV_LOCAL_DICT || {};
const dictKeys = Object.keys(localDict);
check('local-dict 无下划线不可达键', dictKeys.every((k) => !k.includes('_')));
check('local-dict 缩写已小写化且命中（gdp/nato/ipo）',
  Boolean(localDict.gdp && localDict.nato && localDict.ipo),
  JSON.stringify({ gdp: !!localDict.gdp, nato: !!localDict.nato, ipo: !!localDict.ipo }));
check('local-dict 无遗留 ^ 音标乱码',
  dictKeys.every((k) => !String((localDict[k] && localDict[k].phonetic) || '').includes('^')));

const contentSrc = readFileSync(join(root, '../src/content/lemma.js'), 'utf8');
check('lemma.js lemmaCandidates 支持 -ed 尾 e 还原', contentSrc.includes("lower.slice(0, -1)); // created→create"));

// 5. SW 原型键查询（GET_COMMON_SENSES / GET_INFLECTIONS）与 ANKI_PUSH HTML 转义
const store = new Map();
const ankiBodies = [];
const swChrome = {
  runtime: { id: 'regtest', getURL: (p) => 'chrome-extension://regtest/' + p, onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
  commands: { onCommand: { addListener() {} } },
  contextMenus: { onClicked: { addListener() {} }, create() {}, removeAll() {} },
  storage: {
    sync: {
      async get(k) { return store.has('sync:' + k) ? { [k]: store.get('sync:' + k) } : {}; },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set('sync:' + k, v); },
    },
    local: {
      async get(k) { return store.has(k) ? { [k]: store.get(k) } : {}; },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
    },
  },
};
globalThis.self = { addEventListener() {} };
globalThis.chrome = swChrome;
try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true }); } catch (_) {}
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('127.0.0.1:8765')) {
    const body = JSON.parse(opts.body || '{}');
    ankiBodies.push(body);
    if (body.action === 'deckNames') return { ok: true, json: async () => ({ result: ['默认牌组'] }) };
    return { ok: true, json: async () => ({ result: 1, error: null }) };
  }
  if (u.includes('ecdict-common.json')) {
    return { ok: true, json: async () => ({ e: [{ w: 'constructor', s: ['构造函数'] }] }) };
  }
  if (u.includes('inflection.json')) {
    return { ok: true, json: async () => ({ e: [{ w: 'constructor', f: ['constructor', 'constructors'] }] }) };
  }
  return { ok: true, json: async () => ({ e: [] }) };
};

const sw = await import('../src/background/service-worker.js?case=reg');
const sensesRes = await sw.handle({ type: 'GET_COMMON_SENSES', words: ['constructor', 'toString'] }, { url: 'chrome-extension://regtest/src/sidepanel/sidepanel.html' });
check('GET_COMMON_SENSES 正确返回 constructor 释义不跳过原型键',
  sensesRes && sensesRes.ok && Array.isArray(sensesRes.entries.constructor) && sensesRes.entries.constructor[0] === '构造函数' && !('toString' in sensesRes.entries),
  JSON.stringify(sensesRes));

const inflRes = await sw.handle({ type: 'GET_INFLECTIONS', words: ['constructor'] }, { url: 'chrome-extension://regtest/src/content/content.js' });
check('GET_INFLECTIONS 返回 Object.create(null) 安全表并含 constructor',
  inflRes && inflRes.ok && Object.getPrototypeOf(inflRes.forms) === null && Array.isArray(inflRes.forms.constructor),
  JSON.stringify(inflRes));

await sw.handle({ type: 'SAVE_SETTINGS', patch: { ankiEnabled: true, ankiDeck: '默认牌组' } }, { url: 'chrome-extension://regtest/src/options/options.html' });
const pushRes = await sw.handle({
  type: 'ANKI_PUSH',
  items: [{ word: '<b>xss</b>', meaning: '释义<img src=x>', pos: 'n.', stage: 0 }],
}, { url: 'chrome-extension://regtest/src/sidepanel/sidepanel.html' });
const addCall = ankiBodies.find((b) => b.action === 'addNote');
check('ANKI_PUSH 对 Front/Back 进行 HTML 转义防注入',
  pushRes && pushRes.ok && pushRes.pushed === 1 &&
  addCall && addCall.params.note.fields.Front === '&lt;b&gt;xss&lt;/b&gt;' &&
  addCall.params.note.fields.Back.includes('释义&lt;img src=x&gt;'),
  JSON.stringify(addCall && addCall.params && addCall.params.note && addCall.params.note.fields));

// 6. 实时字幕设置：toContentSettings 剔除密钥、LIVE_CAP_STATUS 默认会话、liveCapWhisperUrl 校验
const lcSafe = toContentSettings({
  ...DEFAULT_SETTINGS,
  liveCapBackend: 'deepgram',
  liveCapBilingual: false,
  liveCapApiKey: 'dg-secret-key',
});
check('toContentSettings 不向 content script 泄漏 liveCapApiKey',
  !('liveCapApiKey' in lcSafe) && lcSafe.liveCapBackend === 'deepgram' && lcSafe.liveCapBilingual === false,
  JSON.stringify(lcSafe));

const lcStatus = await sw.handle({ type: 'LIVE_CAP_STATUS' }, { url: 'chrome-extension://regtest/src/popup/popup.html' });
check('LIVE_CAP_STATUS 默认返回未激活会话',
  lcStatus && lcStatus.ok && lcStatus.session && lcStatus.session.active === false,
  JSON.stringify(lcStatus));

const lcBadUrl = await sw.handle(
  { type: 'SAVE_SETTINGS', patch: { liveCapWhisperUrl: 'http://evil.example/inference' } },
  { url: 'chrome-extension://regtest/src/options/options.html' }
);
check('SAVE_SETTINGS 拒绝公网明文 http 的 liveCapWhisperUrl',
  lcBadUrl && lcBadUrl.ok === false,
  JSON.stringify(lcBadUrl));

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
