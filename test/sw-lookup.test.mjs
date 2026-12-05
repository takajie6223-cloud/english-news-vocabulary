/**
 * 个人词库单元测试：直接在 vm 沙箱里跑真实的 service-worker.js
 * 验证：① 网络查询成功 → 沉淀进个人词库 ② 再查同词 → 秒回且不再发网络请求
 *       ③ 已收藏生词直接命中 ④ 空结果不污染词库 ⑤ 短语不进个人词库
 *       ⑥ 全量词典离线命中且优先于个人词库 ⑦ 屈折别名命中且不写个人词库
 *       ⑧ 译文=原词的全量词条判无效落空 ⑨ 全量词典数据缺失降级走网络
 * 运行: node test/sw-lookup.test.mjs
 */
import { dirname } from 'path';
import { fileURLToPath } from 'url';

const root = dirname(fileURLToPath(import.meta.url));

// —— chrome 桩：内存版 storage.local + 可计数的假 fetch ——
const store = new Map();
const chromeStub = {
  runtime: { id: 'test', getURL: (p) => 'chrome-extension://test/' + p, onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
  commands: { onCommand: { addListener() {} } },
  contextMenus: { onClicked: { addListener() {} }, create() {}, removeAll() {} },
  storage: {
    sync: {
      async get(k) {
        return store.has('sync:' + k) ? { [k]: store.get('sync:' + k) } : {};
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) store.set('sync:' + k, v);
      },
    },
    local: {
      async get(k) {
        return store.has(k) ? { [k]: store.get(k) } : {};
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
    },
  },
};

// 全量词典 fixture：模拟 ecdict-full.json（常用层查不到的生僻词）
const FULL_FIXTURE = {
  v: 'test',
  n: 3,
  e: [
    { w: ['zygomatic', 'zygomatics'], p: '', k: 'adj.', s: ['颧骨的'] },
    { w: 'persiflage2', p: '', k: 'n.', s: ['戏弄，揶揄'] },
    { w: 'cavil2', p: '', k: 'v.', s: ['cavil2'] }, // 译文=原词 → 应判无效落空
  ],
};

// 实体层 fixture：模拟 entity.json（知名专名 → 中文标准译名+身份；1.4.34 起含多词键）
const ENTITY_FIXTURE = {
  v: 'test',
  n: 3,
  e: [
    { w: ['takaichi', 'sanae'], en: 'Sanae Takaichi', zh: '高市早苗', note: '日本首相' },
    { w: ['zygomatic'], en: 'Zygomatic', zh: '颧骨的', note: '解剖学术语' },
    { w: ['federal reserve'], en: 'Federal Reserve', zh: '联邦储备系统', note: '美国央行' },
  ],
};

// 常用层 fixture（1.4.27）：词频/柯林斯/牛津标记字段（1.4.28 加 d=英文释义；1.4.28 加 du=美音）
const COMMON_FIXTURE = {
  v: 'test',
  n: 1,
  e: [{ w: 'freqword', p: 'testuk', k: 'n.', s: ['词频标记测试'], d: 'test english definition', du: 'testus', f: 123, c: 3, o: 1 }],
};

// 个人例句 fixture（1.4.27）：模拟 examples-personal.json
const EXAMPLES_FIXTURE = {
  v: 1,
  n: 1,
  e: { freqword: { s: 'The freqword debate continued in Washington.', t: 'Test Article', ym: '2026年9月' } },
};

// 通用例句 fixture（1.4.29）：模拟 examples-common.json（个人例句的兜底）
const EXAMPLES_COMMON_FIXTURE = {
  v: 1,
  n: 1,
  e: { openword: { s: 'Officials unveiled an openword framework for trade.', s2: 'The openword approach won wide support.' } },
};

// 搭配栏 fixture（1.4.29）：模拟 collocations.json
const COLLOC_FIXTURE = {
  v: 1,
  n: 1,
  e: { freqword: { c: [['heavy freqword', '沉重的测试词'], ['freqword word', '测试词词条']] } },
};

// 词源栏 fixture（1.4.29）：模拟 etymology.json
const ETYM_FIXTURE = {
  v: 1,
  n: 1,
  e: { freqword: { ety: '源自拉丁语 freqwordium（测试词），中世纪拉丁文献用语' } },
};

// 全量层屈折还原 fixture（1.4.28，任务5）：变形词→原形
const LEMMA_FULL_FIXTURE = { zygomatical: 'zygomatic' };

// 词形变化表 fixture（1.4.34，内容侧5c）：原形→变形家族
const INFLECT_FIXTURE = {
  v: 'test',
  n: 1,
  e: [{ w: 'freqword', f: ['freqwords', 'freqworded', 'freqwording'] }],
};

// 同反义层 fixture（1.4.35，五件套⑤）：模拟 synonym.json
const SYNONYM_FIXTURE = {
  v: 'test',
  n: 1,
  e: { freqword: { syn: ['freqsyn', 'synmate'], ant: ['freqant'] } },
};

// 按需整卡 fixture（1.4.34，内容侧2）：收藏后 LLM 补卡缓存（storage.local enrichedDict）
store.set('enrichedDict', {
  longtailword: {
    defEn: 'an extremely rare test word',
    example: { s: 'A longtailword appeared in the news.', zh: '新闻里出现了一个长尾词。' },
    colloc: [['long tail', '长尾']],
    etym: '测试词源，来自长尾分布',
    ts: Date.now(),
  },
});

// 财经术语层 fixture（1.4.28，任务6）
const FINANCE_FIXTURE = {
  v: 1,
  n: 2,
  e: [
    { w: 'quantitative easing', zh: '量化宽松', note: '央行购债向市场注入流动性', plain: '央行开闸放水刺激经济' },
    { w: 'stagflation', zh: '滞胀', note: '通胀高企与经济停滞并存' },
  ],
};

let fetchCalls = 0;
const fakeFetch = async (url) => {
  fetchCalls += 1;
  if (String(url).includes('ecdict-full.json')) {
    return { ok: true, json: async () => FULL_FIXTURE };
  }
  if (String(url).includes('entity.json')) {
    return { ok: true, json: async () => ENTITY_FIXTURE };
  }
  if (String(url).includes('ecdict-common.json')) {
    return { ok: true, json: async () => COMMON_FIXTURE };
  }
  if (String(url).includes('examples-personal.json')) {
    return { ok: true, json: async () => EXAMPLES_FIXTURE };
  }
  if (String(url).includes('examples-common.json')) {
    return { ok: true, json: async () => EXAMPLES_COMMON_FIXTURE };
  }
  if (String(url).includes('collocations.json')) {
    return { ok: true, json: async () => COLLOC_FIXTURE };
  }
  if (String(url).includes('etymology.json')) {
    return { ok: true, json: async () => ETYM_FIXTURE };
  }
  if (String(url).includes('lemma-full.json')) {
    return { ok: true, json: async () => LEMMA_FULL_FIXTURE };
  }
  if (String(url).includes('inflection.json')) {
    return { ok: true, json: async () => INFLECT_FIXTURE };
  }
  if (String(url).includes('synonym.json')) {
    return { ok: true, json: async () => SYNONYM_FIXTURE };
  }
  if (String(url).includes('finance.json')) {
    return { ok: true, json: async () => FINANCE_FIXTURE };
  }
  const q = decodeURIComponent(String(url).match(/q=([^&]+)/)?.[1] || '');
  // zzz 开头的词模拟网络彻底失败
  if (q.startsWith('zzz')) {
    return { ok: false, json: async () => ({}) };
  }
  if (String(url).includes('translate.googleapis.com')) {
    return { ok: true, json: async () => ({ sentences: [{ trans: '【网译】' + q }] }) };
  }
  return { ok: true, json: async () => ({ responseData: { translatedText: '【备译】' } }) };
};

globalThis.self = { addEventListener() {} };
globalThis.chrome = chromeStub;
globalThis.fetch = fakeFetch;
try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true }); } catch (_) {}
const sandbox = await import('../src/background/service-worker.js?case=1');

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`PASS  ${name}`); }
  else { fail += 1; console.log(`FAIL  ${name} — ${detail || ''}`); }
}

// ① 首次查询词库没有的词：走网络，结果沉淀进个人词库
const r1 = await sandbox.handle({ type: 'LOOKUP', word: 'Houthi', sentence: '' });
check('首次查询走网络并返回释义', r1 && r1.meaning && r1.meaning.includes('【网译】'), JSON.stringify(r1));
// 1.4.35 单键化：沉淀为 `pd:<word>` 键；旧整包键 personalDict 应已被迁移清除
const savedPd = store.get('pd:houthi');
check('查询结果已沉淀进个人词库（单键）', !!savedPd && savedPd.meaning.includes('【网译】'), JSON.stringify(savedPd));
check('旧整包键已迁移清除', !store.has('personalDict'), 'personalDict exists=' + store.has('personalDict'));

// ② 再查同词：秒回，不再发网络请求
const callsAfterFirst = fetchCalls;
const r2 = await sandbox.handle({ type: 'LOOKUP', word: '  Houthi ', sentence: '' });
check('再次查询命中个人词库（source=personal）', r2 && r2.source === 'personal' && r2.meaning.includes('【网译】'), JSON.stringify(r2));
check('不再发起网络请求', fetchCalls === callsAfterFirst, `fetchCalls=${fetchCalls}`);

// ③ 已收藏生词直接命中（不走网络）
await sandbox.handle({ type: 'SAVE_WORD', entry: { word: 'reshaped', meaning: '重塑；改变形态', pos: 'v.' } });
const r3 = await sandbox.handle({ type: 'LOOKUP', word: 'Reshaped', sentence: '' });
check('已收藏生词直接命中（source=vocab）', r3 && r3.source === 'vocab' && r3.meaning === '重塑；改变形态', JSON.stringify(r3));
check('收藏命中不发网络请求', fetchCalls === callsAfterFirst, `fetchCalls=${fetchCalls}`);

// ④ 网络失败（空结果）不污染个人词库
const callsBefore = fetchCalls;
const r4 = await sandbox.handle({ type: 'LOOKUP', word: 'zzzqqq', sentence: '' });
const storeAfter = store.has('pd:zzzqqq');
check('查询失败不写入个人词库', !storeAfter, 'pd:zzzqqq exists=' + storeAfter);
check('失败查询不误报成功', !r4.meaning || r4.meaning.length === 0 || (r4.errors && r4.errors.length > 0) || r4.meaning.includes('失败'), JSON.stringify(r4).slice(0, 120));

// ⑤ 划选短语不进个人词库（短语译文与语境相关）
await sandbox.handle({ type: 'LOOKUP', word: 'Iranian flights', sentence: 'x' });
const phraseSaved = store.has('pd:iranian flights') || store.has('pd:flights');
check('短语不写入个人词库', !phraseSaved, 'phrase keys exist=' + phraseSaved);

// ⑥ 全量词典：已加载后生僻词离线秒出，且优先于个人词库
store.set('pd:zygomatic', { meaning: '个人词库版', phonetic: '', pos: '', defEn: '', ts: Date.now() });
const callsBeforeFull = fetchCalls;
const r6 = await sandbox.handle({ type: 'LOOKUP', word: 'Zygomatic', sentence: '' });
check('全量词典离线命中（source=ecdict-full）', r6 && r6.source === 'ecdict-full' && r6.meaning === '颧骨的', JSON.stringify(r6));
check('全量词典命中附实体注释行', r6 && r6.entity === '颧骨的（解剖学术语）', JSON.stringify(r6));
check('全量词典优先于个人词库', r6 && r6.meaning === '颧骨的', JSON.stringify(r6));
check('全量词典命中不发网络请求', fetchCalls === callsBeforeFull, `fetchCalls=${fetchCalls}`);

// ⑦ 屈折别名命中，且全量词典命中不写个人词库
const r7 = await sandbox.handle({ type: 'LOOKUP', word: 'zygomatics', sentence: '' });
check('屈折别名命中全量词典', r7 && r7.source === 'ecdict-full' && r7.meaning === '颧骨的', JSON.stringify(r7));
check('全量词典命中不写个人词库', !store.has('pd:zygomatics'), 'pd:zygomatics exists=' + store.has('pd:zygomatics'));

// ⑦b 全量层屈折还原（lemma-full，任务5）：变形词不在词典 → 还原原形命中
const callsBeforeLem = fetchCalls;
const r7b = await sandbox.handle({ type: 'LOOKUP', word: 'Zygomatical', sentence: '' });
check('变形词经 lemma-full 还原命中全量词典', r7b && r7b.source === 'ecdict-full' && r7b.meaning === '颧骨的' && (r7b.phonetic || '').includes('原形 zygomatic'), JSON.stringify(r7b));
check('lemma-full 命中不发网络请求', fetchCalls === callsBeforeLem, `fetchCalls=${fetchCalls}`);

// ⑧ 译文=原词的全量词条判无效，落空改走网络
const r8 = await sandbox.handle({ type: 'LOOKUP', word: 'cavil2', sentence: '' });
check('无效全量词条落空改走网络', r8 && r8.source === 'google', JSON.stringify(r8));

// ⑧b 实体卡：各本地层全部未命中的知名专名，直接返回标准译名+身份（不等网络）
const callsBeforeEnt = fetchCalls;
const r8b = await sandbox.handle({ type: 'LOOKUP', word: 'Takaichi', sentence: '' });
check('实体卡直接命中（source=entity）', r8b && r8b.source === 'entity' && r8b.meaning === '高市早苗（日本首相）', JSON.stringify(r8b));
check('实体卡命中不发网络请求', fetchCalls === callsBeforeEnt, `fetchCalls=${fetchCalls}`);
check('实体卡命中不写个人词库', !(store.get('personalDict') || {}).takaichi, JSON.stringify(Object.keys(store.get('personalDict') || {})));

// ⑧c 常用词典命中（1.4.27 新特性）：词频徽章 + 个人例句附加；1.4.28 加 defEn/义项分条
const r8c = await sandbox.handle({ type: 'LOOKUP', word: 'Freqword', sentence: '' });
check('常用词典命中带词频徽章', r8c && r8c.freq === '高频 #123 · ★★★ · 牛津3000', JSON.stringify(r8c));
check('常用词典命中附个人例句', r8c && r8c.example && r8c.example.ym === '2026年9月' && r8c.example.s.includes('freqword'), JSON.stringify(r8c));
check('常用词典命中带英文释义 defEn', r8c && r8c.defEn === 'test english definition', JSON.stringify(r8c));
check('常用词典命中带英美双音标', r8c && r8c.phonetic === '英 testuk · 美 testus', JSON.stringify(r8c));
check('常用词典命中带义项数组 senses', r8c && Array.isArray(r8c.senses) && r8c.senses[0] === '词频标记测试', JSON.stringify(r8c));
check('常用词典命中不发网络请求', fetchCalls === callsBeforeEnt, `fetchCalls=${fetchCalls}`);

// ⑧d 报错反馈队列（任务7）：写入/查看/清空
await sandbox.handle({ type: 'REPORT_DICT_ERROR', entry: { word: 'bank', meaning: '旧释义有误', source: 'ecdict', page: 'https://example.com/a' } });
const q1 = await sandbox.handle({ type: 'GET_DICT_ERROR_QUEUE' });
check('报错写入待审队列', q1 && q1.ok && q1.list.length === 1 && q1.list[0].word === 'bank' && q1.list[0].ts > 0, JSON.stringify(q1));
await sandbox.handle({ type: 'CLEAR_DICT_ERROR_QUEUE' });
const q2 = await sandbox.handle({ type: 'GET_DICT_ERROR_QUEUE' });
check('清空待审队列', q2 && q2.ok && q2.list.length === 0, JSON.stringify(q2));

// ⑧e 财经术语层（任务6）：多词短语与单词都直接命中，不等网络
const callsBeforeFin = fetchCalls;
const r8e = await sandbox.handle({ type: 'LOOKUP', word: 'Quantitative Easing', sentence: '' });
check('财经多词术语直接命中（source=finance）', r8e && r8e.source === 'finance' && r8e.meaning === '量化宽松（央行购债向市场注入流动性）', JSON.stringify(r8e));
const r8f = await sandbox.handle({ type: 'LOOKUP', word: 'stagflation', sentence: '' });
check('财经术语白话行渲染（senses 第二行）', r8e && Array.isArray(r8e.senses) && r8e.senses.length === 2 && r8e.senses[1] === '白话：央行开闸放水刺激经济', JSON.stringify(r8e));
check('财经单词术语卡命中', r8f && r8f.source === 'finance' && r8f.pos === '财经' && r8f.meaning.includes('滞胀'), JSON.stringify(r8f));
check('财经命中不发网络请求', fetchCalls === callsBeforeFin, `fetchCalls=${fetchCalls}`);

// ⑧f 通用例句兜底（1.4.29）：词无个人例句时回落 examples-common，且网络结果也附加
const r8g = await sandbox.handle({ type: 'LOOKUP', word: 'openword', sentence: '' });
check('无个人例句回落通用例句', r8g && r8g.example && r8g.example.s === 'Officials unveiled an openword framework for trade.' && r8g.example.s2 === 'The openword approach won wide support.', JSON.stringify(r8g));
const r8h = await sandbox.handle({ type: 'LOOKUP', word: 'Freqword', sentence: '' });
check('个人例句优先于通用例句', r8h && r8h.example && r8h.example.ym === '2026年9月' && !r8h.example.s2, JSON.stringify(r8h));
check('词典命中附搭配栏', r8h && Array.isArray(r8h.colloc) && r8h.colloc[0][0] === 'heavy freqword' && r8h.colloc[0][1] === '沉重的测试词', JSON.stringify(r8h.colloc));
check('词典命中附词源栏', r8h && r8h.etym === '源自拉丁语 freqwordium（测试词），中世纪拉丁文献用语', JSON.stringify(r8h.etym));

// ⑧g 新接口（1.4.29）：Anki 导出增强 + 复习附加数据
await sandbox.handle({ type: 'SAVE_WORD', entry: { word: 'freqword', meaning: '词频标记测试' } });
const exRows = await sandbox.handle({ type: 'EXPORT_ANKI_DATA' });
check('Anki 导出附例句/搭配/词源', exRows && exRows.ok && exRows.rows.length >= 1 && exRows.rows[0].example && Array.isArray(exRows.rows[0].colloc) && exRows.rows[0].etym, JSON.stringify(exRows && exRows.rows && exRows.rows[0]));
const gx = await sandbox.handle({ type: 'GET_WORD_EXTRAS', word: 'freqword' });
check('复习附加数据接口', gx && gx.ok && gx.example && Array.isArray(gx.colloc) && gx.etym, JSON.stringify(gx));

// ⑧h 内容侧五项（1.4.34）：多词实体卡 / 词形变化表 / 按需整卡并入
const mw = await sandbox.handle({ type: 'LOOKUP', word: 'Federal Reserve', sentence: '' });
check('多词实体卡命中（划选整串专名）', mw && mw.source === 'entity' && mw.pos === '专名' && mw.meaning === '联邦储备系统（美国央行）', JSON.stringify(mw));
const ifr = await sandbox.handle({ type: 'LOOKUP', word: 'freqword', sentence: '' });
check('词典命中附词形变化表', ifr && Array.isArray(ifr.inflect) && ifr.inflect[0] === 'freqwords' && ifr.inflect.length === 3, JSON.stringify(ifr && ifr.inflect));
const enr = await sandbox.handle({ type: 'LOOKUP', word: 'longtailword', sentence: '' });
check('按需整卡并入查询结果（LLM 补卡的例句/搭配/词源/defEn）',
  enr && enr.example && enr.example.s === 'A longtailword appeared in the news.' && enr.example.zh === '新闻里出现了一个长尾词。' &&
  Array.isArray(enr.colloc) && enr.colloc[0][1] === '长尾' && enr.etym === '测试词源，来自长尾分布' && enr.defEn === 'an extremely rare test word',
  JSON.stringify(enr));

// ⑧i 五件套（1.4.35）：同反义附加 / 本句义门控 / 复习毕业机制
const synr = await sandbox.handle({ type: 'LOOKUP', word: 'freqword', sentence: '' });
check('词典命中附同反义行', synr && Array.isArray(synr.syn) && synr.syn[0] === 'freqsyn' && Array.isArray(synr.ant) && synr.ant[0] === 'freqant', JSON.stringify(synr && { syn: synr.syn, ant: synr.ant }));
const ctxOff = await sandbox.handle({ type: 'CONTEXT_SENSE', word: 'freqword', sentence: 'The freqword rose sharply.', senses: ['n. 上涨', 'v. 上升'] });
check('本句义未开LLM时拒绝服务', ctxOff && ctxOff.ok === false, JSON.stringify(ctxOff));
// 毕业机制：顶阶词评 good → graduated 退出待复习队列；again 打回
const vocabNow = store.get('vocab');
const gradItem = vocabNow.find((x) => x.word === 'freqword');
if (gradItem) {
  gradItem.stage = 4;
  gradItem.graduated = false;
  gradItem.dueAt = Date.now() - 1000;
  store.set('vocab', vocabNow);
}
const dueBefore = await sandbox.handle({ type: 'GET_TODAY_COUNT' });
const g1 = await sandbox.handle({ type: 'REVIEW_GRADE', id: gradItem.id, grade: 'good' });
check('顶阶评good毕业', g1 && g1.item && g1.item.graduated === true, JSON.stringify(g1 && g1.item && g1.item.graduated));
const dueAfter = await sandbox.handle({ type: 'GET_TODAY_COUNT' });
check('毕业词退出待复习队列', dueAfter && dueBefore && dueAfter.due === dueBefore.due - 1, `before=${dueBefore && dueBefore.due} after=${dueAfter && dueAfter.due}`);
const g2 = await sandbox.handle({ type: 'REVIEW_GRADE', id: gradItem.id, grade: 'again' });
check('毕业词答错打回第0阶', g2 && g2.item && g2.item.graduated === false && g2.item.stage === 0, JSON.stringify(g2 && g2.item && { g: g2.item.graduated, s: g2.item.stage }));

// ⑨ 全量词典数据文件缺失：降级空表，查询照常走网络，不崩
const store2 = new Map();
const chromeStub2 = {
  runtime: { id: 'test2', getURL: (p) => 'chrome-extension://test2/' + p, onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
  commands: { onCommand: { addListener() {} } },
  contextMenus: { onClicked: { addListener() {} }, create() {}, removeAll() {} },
  storage: {
    sync: {
      async get(k) { return store2.has('sync:' + k) ? { [k]: store2.get('sync:' + k) } : {}; },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store2.set('sync:' + k, v); },
    },
    local: {
      async get(k) { return store2.has(k) ? { [k]: store2.get(k) } : {}; },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store2.set(k, v); },
    },
  },
};
globalThis.chrome = chromeStub2;
globalThis.fetch = async (url) => {
  if (String(url).includes('ecdict-full.json') || String(url).includes('entity.json')) throw new Error('404 数据文件缺失');
  const q = decodeURIComponent(String(url).match(/q=([^&]+)/)?.[1] || '');
  return { ok: true, json: async () => ({ sentences: [{ trans: '【网译】' + q }] }) };
};
const sandbox2 = await import('../src/background/service-worker.js?case=2');
const r9 = await sandbox2.handle({ type: 'LOOKUP', word: 'oracular', sentence: '' });
check('数据缺失首次查询照常走网络', r9 && r9.meaning && r9.meaning.includes('【网译】'), JSON.stringify(r9));
const r10 = await sandbox2.handle({ type: 'LOOKUP', word: 'oracular2', sentence: '' });
check('降级空表后生僻词照常走网络', r10 && r10.meaning && r10.meaning.includes('【网译】'), JSON.stringify(r10));

console.log(`\n合计 ${pass + fail}，通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
