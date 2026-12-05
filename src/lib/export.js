// 导出 Anki CSV / Markdown（防 CSV 公式注入）
export function sanitizeCsvCell(value) {
  let v = String(value ?? '');
  // 防止 Excel/表格把 = + - @ 开头当公式执行
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
  return `"${v.replace(/"/g, '""')}"`;
}

// —— R8 句子卡（pos='句'，YouTube 字幕 ★收句：word=英文行截80 / meaning=中文译文 / sentence=英文整行）——
function isSentCard(x) {
  return !!x && x.pos === '句';
}

// —— R13 生词自定义标签（entry.tags: string[]，旧数据无该字段容错为空）——
// 取干净的自定义标签数组（转字符串、去首尾空白、去空项）；CSV/TSV 以分号连接，Markdown 以斜杠连接
function userTagsOf(x) {
  const tags = Array.isArray(x && x.tags) ? x.tags : [];
  return tags.map((t) => String(t || '').trim()).filter(Boolean);
}

// —— R49 Anki CSV 列模板（sidepanel 导出菜单勾选面同源键集）——
// 合法字段键集：word（单词；句子卡=英文原句）/ meaning（释义；句子卡=中文译文）/ phonetic / pos /
// defEn / sentence / title / url / tags（与旧 Tags 列同清洗口径：reuters stageN + 用户标签分号连接）/
// stage（数字）/ source（旧 source 口径 url||title）/ front / back（旧 CSV 复合卡面口径——
// 句子卡 Front=中文译文、Back=英文原句+来源 的对调语义只在选中 front/back 键时生效）。
const CSV_COLUMN_KEYS = [
  'word', 'meaning', 'phonetic', 'pos', 'defEn', 'sentence',
  'title', 'url', 'tags', 'stage', 'source', 'front', 'back',
];

// R49：单个字段键 → 该词条的列值（全部与旧复合口径同源取值；缺失字段返回 ''，
// 由 toAnkiCsv 统一过 sanitizeCsvCell 成 `""` 占位）。未知键防御式返回 ''。
function csvColumnValue(key, x) {
  switch (key) {
    case 'word': return String(x.word || '');
    case 'meaning': return String(x.meaning || '');
    case 'phonetic': return String(x.phonetic || '');
    case 'pos': return String(x.pos || '');
    case 'defEn': return String(x.defEn || '');
    case 'sentence': return String(x.sentence || '');
    case 'title': return String(x.title || '');
    case 'url': return String(x.url || '');
    case 'tags': return [`reuters stage${x.stage || 0}`, ...userTagsOf(x)].join(';'); // 与旧 Tags 列同口径
    case 'stage': return String(Number(x.stage || 0) || 0);
    case 'source': return String(x.url || x.title || '');
    case 'front': // 复合卡面：单词卡=word，句子卡=中文译文（考回译，与旧 CSV Front 语义一致）
      return isSentCard(x) ? String(x.meaning || '') : String(x.word || '');
    case 'back': // 复合卡面：句子卡=英文原句+来源；单词卡=音标|词性|释义|英文释义|例句（旧 Back 口径）
      if (isSentCard(x)) {
        return [String(x.sentence || x.word || ''), x.title ? `来源：${x.title}` : ''].filter(Boolean).join(' | ');
      }
      return [
        x.phonetic,
        x.pos,
        x.meaning,
        x.defEn,
        x.sentence ? `例：${x.sentence}` : '',
      ].filter(Boolean).join(' | ');
    default: return '';
  }
}

export function toAnkiCsv(list, opts) {
  // R49 列模板分支：opts.columns 为数组时去重保序 + 非法键防御式过滤；过滤后仍有合法键
  // 才走模板（表头=所选字段键、每行=各字段值 sanitizeCsvCell 逗号连接、无 rows 仍输出表头行）。
  // 不带 opts / columns 非数组 / 空数组 / 全非法键 → 落回下方旧 4 列复合格式（逐字节不变）。
  const requested = Array.isArray(opts && opts.columns) ? opts.columns : null;
  if (requested) {
    const seen = new Set();
    const cols = [];
    for (const k of requested) {
      if (CSV_COLUMN_KEYS.includes(k) && !seen.has(k)) { seen.add(k); cols.push(k); }
    }
    if (cols.length) {
      const header = cols.map(sanitizeCsvCell).join(',');
      const items = Array.isArray(list) ? list : [];
      const rows = items.map((x) => cols.map((k) => sanitizeCsvCell(csvColumnValue(k, x || {}))).join(','));
      return [header, ...rows].join('\n');
    }
  }
  const header = ['Front', 'Back', 'Tags', 'Source'].map(sanitizeCsvCell).join(',');
  const rows = list.map((x) => {
    // R13：自定义标签并入既有 Tags 列（分号连接）。注意：旧格式 CSV 的表头/列数被
    // verify-r8-panel A6/A7/A8 整行相等断言锁定为 4 列，不能追加第 5 列，
    // 故落在语义本就匹配的 Tags 列；无自定义标签时该格与旧版逐字节一致（reuters stageN）。
    const tags = [`reuters stage${x.stage || 0}`, ...userTagsOf(x)].join(';');
    const source = String(x.url || x.title || '');
    // R8 句子卡：Front 放中文译文（考回译），Back 放英文原句+来源；字段顺序不变
    if (isSentCard(x)) {
      const back = [String(x.sentence || x.word || ''), x.title ? `来源：${x.title}` : ''].filter(Boolean).join(' | ');
      return [
        sanitizeCsvCell(x.meaning || ''),
        sanitizeCsvCell(back),
        sanitizeCsvCell(tags),
        sanitizeCsvCell(source),
      ].join(',');
    }
    const backParts = [
      x.phonetic,
      x.pos,
      x.meaning,
      x.defEn,
      x.sentence ? `例：${x.sentence}` : '',
    ].filter(Boolean);
    const back = backParts.join(' | ');
    return [
      sanitizeCsvCell(x.word || ''),
      sanitizeCsvCell(back),
      sanitizeCsvCell(tags),
      sanitizeCsvCell(source),
    ].join(',');
  });
  return [header, ...rows].join('\n');
}

/** Anki 2.1.55+ 增强导入格式（TSV + html）：Back 附 通用/个人例句、搭配、词源 */
function escapeAnkiField(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t/g, ' ')
    .replace(/\r\n|\r|\n/g, '<br>');
}

export function toAnkiTsvEnriched(rows) {
  const lines = ['#separator:tab', '#html:true'];
  // R13：仅当任一条目带自定义标签时才追加第 5 列（整个文件列数统一；分号连接，
  // 放 Source 之后的最后一列——Tags/Source 列内容被 verify-r8-panel A4 逐格锁定，只能在末尾追加）；
  // 全表无标签时保持旧版 4 列逐字节不变（不造空列，兼容既有 Anki 导入映射）。
  const withTags = (rows || []).some((x) => userTagsOf(x).length > 0);
  for (const x of rows || []) {
    let front = x.word || '';
    let back;
    if (isSentCard(x)) {
      // R8 句子卡：Front 放中文译文（考回译），Back 放英文原句+来源视频
      front = x.meaning || '';
      back = [
        x.sentence || x.word || '',
        x.title ? `来源 ${x.title}` : '',
      ].filter(Boolean).map(escapeAnkiField).join('<br>');
    } else {
      const extraSents = Array.isArray(x.sentences)
        ? x.sentences.filter((s) => s && s !== x.sentence).slice(0, 4)
        : [];
      const encLines = Array.isArray(x.encounters) && x.encounters.length
        ? x.encounters.slice(0, 3).map((en) => {
            const sn = String((en && (en.snippet || en.sentence)) || '').trim();
            const src = [en && en.sourceType, en && en.title].filter(Boolean).join(' · ');
            return sn ? `语境${src ? `[${src}]` : ''} ${sn}` : '';
          }).filter(Boolean)
        : [];
      back = [
        x.phonetic,
        x.pos,
        x.meaning,
        x.defEn,
        x.example ? `例句 ${x.example.s}${x.example.s2 ? ` ／ ${x.example.s2}` : ''}` : (x.sentence ? `例句 ${x.sentence}` : ''),
        extraSents.length ? `更多例句 ${extraSents.join(' ／ ')}` : '',
        encLines.length ? encLines.join(' ／ ') : '',
        Array.isArray(x.colloc) && x.colloc.length ? `搭配 ${x.colloc.map((p) => `${p[0]} ${p[1]}`).join(' · ')}` : '',
        x.etym ? `词源 ${x.etym}` : '',
      ].filter(Boolean).map(escapeAnkiField).join('<br>');
    }
    const cells = [
      escapeAnkiField(front),
      back,
      escapeAnkiField(`reuters stage${x.stage || 0}`),
      escapeAnkiField(String(x.url || x.title || '')),
    ];
    if (withTags) cells.push(escapeAnkiField(userTagsOf(x).join(';'))); // R13：末列=自定义标签（无标签条目该列为空）
    lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}

/** 1.9 推送到 Anki（AnkiConnect）前的词条整形：把生词本整表映射为 SW ANKI_PUSH
 *  消费的最小字段集 { word, phonetic, pos, meaning, defEn, sentence, title, stage }。
 *  与 SW 的 Front/Back 语义对齐：句子卡（pos='句'）Front=中文译文（meaning），
 *  单词卡 Front=word；tags 由 SW 端按 news-vocab / stageN 生成。整表映射不过滤，
 *  空/缺字段由 SW 端兜底（front 为空的词条会被 Anki 端判为 skipped）。 */
export function toAnkiPushItems(list) {
  const items = Array.isArray(list) ? list : [];
  return items.map((x) => {
    const out = {
      word: String((x && x.word) || ''),
      phonetic: String((x && x.phonetic) || ''),
      pos: String((x && x.pos) || ''),
      meaning: String((x && x.meaning) || ''),
      defEn: String((x && x.defEn) || ''),
      sentence: String((x && x.sentence) || ''),
      title: String((x && x.title) || ''),
      stage: Number((x && x.stage) || 0) || 0,
    };
    if (x && x.url) out.url = String(x.url);
    const clipId = x && ((x.meta && (x.meta.audioClipId || x.meta.utteranceId)) || x.audioClipId);
    if (clipId) out.audioClipId = String(clipId);
    if (x && x.meta && typeof x.meta === 'object' && x.meta.videoTimeSec != null) {
      out.meta = { videoTimeSec: Number(x.meta.videoTimeSec) || 0 };
    }
    return out;
  });
}

function mdOneLine(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

export function toMarkdown(list, title = 'Reuters 生词本') {
  const now = new Date();
  const items = Array.isArray(list) ? list : [];
  const words = items.filter((x) => !isSentCard(x));
  const sents = items.filter((x) => isSentCard(x)); // R8 句子卡单独小节
  // R13：词条标题行尾追加「（标签: a/b）」，仅在有自定义标签时加（无标签输出与旧版逐字节一致）
  const tagSuffix = (x) => {
    const t = userTagsOf(x);
    return t.length ? `（标签: ${t.join('/')}）` : '';
  };
  const lines = [
    `# ${title}`,
    '',
    `导出时间：${now.toISOString()}`,
    '',
    `共 ${items.length} 条`,
    '',
  ];
  for (const x of words) {
    lines.push(`## ${x.word}${tagSuffix(x)}`);
    if (x.phonetic) lines.push(`- 音标：${x.phonetic}`);
    if (x.pos) lines.push(`- 词性：${x.pos}`);
    if (x.meaning) lines.push(`- 释义：${x.meaning}`);
    if (x.defEn) lines.push(`- 英文：${x.defEn}`);
    if (x.sentence) lines.push(`- 例句：${x.sentence}`);
    const extraSents = Array.isArray(x.sentences) ? x.sentences.filter((s) => s && s !== x.sentence).slice(0, 4) : [];
    if (extraSents.length) lines.push(`- 更多例句：${extraSents.map(mdOneLine).join(' ／ ')}`);
    if (Array.isArray(x.encounters) && x.encounters.length) {
      for (const en of x.encounters.slice(0, 5)) {
        if (!en || (!en.snippet && !en.url)) continue;
        const srcTag = en.sourceType ? `[${en.sourceType}] ` : '';
        const t = en.meta && en.meta.videoTimeSec ? ` @${Math.floor(en.meta.videoTimeSec)}s` : '';
        lines.push(`- 上下文：${srcTag}${mdOneLine(en.snippet || '')}${en.url ? ` (${en.url}${t})` : ''}`);
      }
    }
    if (x.title) lines.push(`- 来源：${x.title}`);
    if (x.url) lines.push(`- 链接：${x.url}`);
    lines.push(`- 复习：第 ${x.stage || 0} 阶 · ${x.reviews || 0} 次 · 收藏 ${x.savedCount || 1} 次`);
    lines.push('');
  }
  if (sents.length) {
    lines.push('## 句子卡', '');
    for (const x of sents) {
      lines.push(`### ${mdOneLine(x.sentence || x.word)}${tagSuffix(x)}`);
      if (x.meaning) lines.push(`- 译文：${x.meaning}`);
      if (x.title) lines.push(`- 来源：${x.title}`);
      if (x.url) lines.push(`- 链接：${x.url}`);
      lines.push(`- 复习：第 ${x.stage || 0} 阶 · ${x.reviews || 0} 次 · 收藏 ${x.savedCount || 1} 次`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

export function downloadText(filename, content, mime = 'text/plain;charset=utf-8') {
  const safeName = String(filename || 'export.txt').replace(/[\\/:*?"<>|]/g, '_');
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

// —— 1.6 R4：JSON 全量备份与恢复 ——

/** 1.6 R4：与 lib/storage.js 的 normalizeWord 同款拷贝（storage.js 本任务禁改，
 *  且备份合并需在无 chrome 环境的纯函数里用，故照抄保持行为一致） */
function normalizeWordCopy(w) {
  return String(w || '')
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .toLowerCase()
    .replace(/^[^\w'-]+|[^\w'-]+$/g, '');
}

/** 1.6 R4：全量备份 JSON 字符串，结构 { app, version, exportedAt, words } */
export function toJsonBackup(list) {
  const words = Array.isArray(list) ? list : [];
  return JSON.stringify(
    {
      app: 'news-vocab-capture',
      version: 1,
      exportedAt: new Date().toISOString(),
      words,
    },
    null,
    2
  );
}

/** 1.6 R4：解析备份 JSON。校验 app 标识与 words 数组；
 *  不合法抛 Error（调用方 alert 报错且不动任何数据） */
export function parseJsonBackup(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch (_) {
    throw new Error('文件不是有效的 JSON');
  }
  if (!data || typeof data !== 'object' || data.app !== 'news-vocab-capture' || !Array.isArray(data.words)) {
    throw new Error('不是本插件的生词本备份（缺少 app: "news-vocab-capture" 标识）');
  }
  return data.words;
}

function sanitizeImportedEntry(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v !== undefined) out[k] = v;
  }
  const strFields = ['id', 'word', 'phonetic', 'pos', 'meaning', 'defEn', 'sentence', 'title'];
  for (const f of strFields) {
    if (out[f] != null) out[f] = String(out[f]);
  }
  if (out.url != null) {
    try {
      const parsed = new URL(String(out.url));
      out.url = (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : '';
    } catch (_) {
      out.url = '';
    }
  }
  const numFields = [
    'stage', 'reviews', 'lapses', 'ease', 'stability', 'difficulty',
    'fsrsState', 'desiredRetention', 'scheduledDays',
    'createdAt', 'updatedAt', 'dueAt', 'lastReviewAt', 'savedCount', 'graduatedAt', 'ankiedAt',
  ];
  for (const f of numFields) {
    if (out[f] !== undefined && out[f] !== null) {
      const n = Number(out[f]);
      if (Number.isFinite(n)) out[f] = n;
      else delete out[f];
    }
  }
  return out;
}

function mergeStringArrays(primary, secondary, limit = 20) {
  const out = [];
  const seen = new Set();
  for (const arr of [primary, secondary]) {
    if (!Array.isArray(arr)) continue;
    for (const v of arr) {
      const s = String(v || '').trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function mergeGradeHistories(h1, h2, limit = 200) {
  const byTs = new Map();
  for (const arr of [h1, h2]) {
    if (!Array.isArray(arr)) continue;
    for (const ev of arr) {
      if (!ev || typeof ev !== 'object') continue;
      const t = Number(ev.t);
      const g = String(ev.g || '');
      if (!Number.isFinite(t) || t <= 0 || !g) continue;
      if (!byTs.has(t)) byTs.set(t, { t, g });
    }
  }
  if (!byTs.size) return undefined;
  const merged = [...byTs.values()].sort((a, b) => a.t - b.t);
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

/** 1.6 R4 + v2.1：同词合并单条规则——updatedAt 新者胜，补缺字段，并合并去重 tags/sentences/forms/gradeHistory 避免丢失语境。 */
function mergeWordEntry(oldItem, newItem) {
  const cleanOld = sanitizeImportedEntry(oldItem);
  const cleanNew = sanitizeImportedEntry(newItem);
  const oldTs = Number(cleanOld.updatedAt || cleanOld.createdAt) || 0;
  const newTs = Number(cleanNew.updatedAt || cleanNew.createdAt) || 0;
  const newWins = newTs > oldTs;
  const winner = newWins ? cleanNew : cleanOld;
  const loser = newWins ? cleanOld : cleanNew;

  const out = { ...loser };
  for (const [k, v] of Object.entries(winner)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v !== undefined && v !== null) out[k] = v;
  }

  // 合并多语境例句、标签、词形、评分历史与收藏次数（不丢失任意一方积累）
  const tags = mergeStringArrays(winner.tags, loser.tags, 30);
  if (tags.length) out.tags = tags;

  const sents = mergeStringArrays(
    [winner.sentence, ...(Array.isArray(winner.sentences) ? winner.sentences : [])],
    [loser.sentence, ...(Array.isArray(loser.sentences) ? loser.sentences : [])],
    8
  );
  if (sents.length) out.sentences = sents;

  const forms = mergeStringArrays(winner.forms, loser.forms, 16);
  if (forms.length) out.forms = forms;

  const gh = mergeGradeHistories(winner.gradeHistory, loser.gradeHistory, 200);
  if (gh) out.gradeHistory = gh;

  const sc = Math.max(Number(winner.savedCount) || 1, Number(loser.savedCount) || 1);
  if (sc > 1 || winner.savedCount != null || loser.savedCount != null) out.savedCount = sc;

  return out;
}

/** 1.6 R4：把备份词条并入现有生词本（纯函数，不写 storage）。
 *  同词（normalizeWord 相同）合并；新词追加（id 撞车时重新生成，与 SW upsertWord 同款格式）；
 *  无有效 word 的条目跳过。返回 { next, imported, merged, skipped }。 */
export function mergeJsonBackup(current, incoming) {
  const cur = Array.isArray(current) ? current.slice() : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  const next = cur;
  let imported = 0;
  let merged = 0;
  let skipped = 0;
  try {
    const byWord = new Map(); // normalizeWord → { item, idx }
    cur.forEach((item, idx) => {
      const key = normalizeWordCopy(item && item.word);
      if (key && !byWord.has(key)) byWord.set(key, { item, idx });
    });
    const usedIds = new Set(cur.map((x) => x && x.id).filter(Boolean));
    const genId = () => 'w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    for (const raw of inc) {
      if (!raw || typeof raw !== 'object') { skipped += 1; continue; }
      const key = normalizeWordCopy(raw.word);
      if (!key) { skipped += 1; continue; }
      const hit = byWord.get(key);
      if (!hit) {
        const item = sanitizeImportedEntry(raw);
        if (!item.id || usedIds.has(item.id)) item.id = genId();
        usedIds.add(item.id);
        item.createdAt = Number(item.createdAt) || Date.now();
        item.updatedAt = Number(item.updatedAt) || item.createdAt;
        next.push(item);
        byWord.set(key, { item, idx: next.length - 1 });
        imported += 1;
      } else {
        const winner = mergeWordEntry(hit.item, raw);
        // id 属内部主键：合并后沿用现有条目的 id，避免与其它词条撞车
        if (!winner.id || (winner.id !== hit.item.id && usedIds.has(winner.id))) winner.id = hit.item.id || genId();
        next[hit.idx] = winner;
        byWord.set(key, { item: winner, idx: hit.idx });
        merged += 1;
      }
    }
  } catch (_) {
    // 防御：合并过程异常时按原样返回，调用方仍会写回旧数据（不动现有生词本）
    return { next: Array.isArray(current) ? current.slice() : [], imported, merged, skipped };
  }
  return { next, imported, merged, skipped };
}

// —— R15 导出格式扩充（backlog #10）：Quizlet TSV / JSONL / 纯单词列表 ——

/** R15：Quizlet 自定义导入格式的单元格转义。Quizlet 约定：字段内换行写成字面 \n、
 *  TAB 写成字面 \t、反斜杠写成 \\，保证每条记录是物理上的一行（无裸换行/裸 TAB），
 *  Quizlet 导入时逆向还原。必须先转义反斜杠，避免后面生成的 \n、\t 中的反斜杠被二次转义。 */
function quizletEscapeCell(v) {
  return String(v ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** R15（backlog #10）：Quizlet 导入 TSV（纯函数）。每行 `正面<TAB>背面`：
 *  - 单词卡：正面=word（保持纯单词，不带音标）；背面=meaning（后接 ` · pos`，有 defEn 再接
 *    `（defEn）`，例句取 sentences[0]（缺 sentences 时回退 sentence 字段）拼在末尾 `｜例：…`），
 *    全部单行化；
 *  - 句子卡（pos='句'）：与 toAnkiCsv 同口径对调——正面=中文译文 meaning（考回译），
 *    背面=英文原句+「来源：title」；
 *  - 单元格内换行/TAB/反斜杠按 Quizlet 约定转义（见 quizletEscapeCell），多段信息用分隔符拼成一行；
 *  - 防御式：非数组按空数组；null/undefined/非对象词条跳过；缺字段的词条给空串占位不抛错；
 *  - 结尾无换行（无空行），输出行数 = 有效词条数；空数组输出空串。 */
export function toQuizletTsv(words) {
  const items = Array.isArray(words) ? words : [];
  const rows = [];
  for (const x of items) {
    if (!x || typeof x !== 'object') continue; // 防御：无效词条跳过，不抛错
    let front;
    let back;
    if (x.pos === '句') {
      // 与 toAnkiCsv 句子卡分支同规则：正面=中文译文（考回译），背面=英文原句+来源
      front = String(x.meaning || '');
      back = [String(x.sentence || x.word || ''), x.title ? `来源：${x.title}` : ''].filter(Boolean).join(' | ');
    } else {
      front = String(x.word || '');
      const head = [String(x.meaning || ''), String(x.pos || '')].filter(Boolean).join(' · ');
      const defEn = String(x.defEn || '');
      const ex = Array.isArray(x.sentences) && x.sentences.length ? String(x.sentences[0] || '') : String(x.sentence || '');
      back = head + (defEn ? `（${defEn}）` : '') + (ex ? `｜例：${ex}` : '');
    }
    rows.push(`${quizletEscapeCell(front)}\t${quizletEscapeCell(back)}`);
  }
  return rows.join('\n');
}

/** R15（backlog #10）：JSONL（JSON Lines）导出（纯函数）。每行一个词条的完整 JSON——
 *  JSON.stringify 原样序列化、不挑字段（tags/stage/ease/gradeHistory 等全部保留）；
 *  文本本身无 BOM（下载侧 UTF-8 写出即无 BOM）；每行以 \n 结尾（最后一行也有换行符）；
 *  空数组/非数组输出空串。
 *  防御式：null/undefined/非对象词条跳过（JSON.stringify(undefined) 会产生无法解析的行）；
 *  个别词条序列化抛错（如循环引用）时跳过该条，不影响其余词条。 */
export function toJsonl(words) {
  const items = Array.isArray(words) ? words : [];
  const lines = [];
  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    try {
      lines.push(JSON.stringify(x));
    } catch (_) { /* 防御：序列化失败的词条跳过 */ }
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}

/** R15（backlog #10）：parseJsonl —— toJsonl 的往返解析（纯函数）。逐行 JSON.parse、
 *  跳过空行/纯空白行（含末尾换行产生的空串与 \r\n 拆行残留的 \r）；坏行抛 Error，
 *  消息带 1 起算的原始行号便于定位；返回按行序排列的解析结果数组（空文本返回空数组）。 */
export function parseJsonl(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const lines = raw.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '').trim();
    if (!line) continue; // 空行跳过
    let val;
    try {
      val = JSON.parse(line);
    } catch (_) {
      throw new Error(`第 ${i + 1} 行不是有效的 JSON`);
    }
    out.push(val);
  }
  return out;
}

/** R15（backlog #10）：纯单词列表（纯函数）。每行一个词条的 word 字段原样输出
 *  （句子卡的 word 是英文整句，保持原样输出、不换成译文；不带音标/释义/页眉页脚），
 *  按传入顺序；opts.unique=true 时小写归一去重、保首现顺序（输出首现的原样大小写）。
 *  防御式：非数组按空数组；null/undefined/非对象词条与 word 为空的词条跳过；
 *  末行有换行符；空列表输出空串。 */
export function toWordList(words, opts = {}) {
  const items = Array.isArray(words) ? words : [];
  const unique = !!(opts && opts.unique);
  const out = [];
  const seen = new Set();
  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    const w = String(x.word || '');
    if (!w) continue;
    if (unique) {
      const key = w.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(w);
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/** Obsidian Markdown 导出：含 YAML frontmatter、来源分节、callout 例句与双链标签。 */
export function toObsidianMarkdown(list, opts = {}) {
  const items = Array.isArray(list) ? list : [];
  const title = String(opts.title || '新闻取词 Obsidian 知识库').trim();
  const nowIso = new Date().toISOString();
  const lines = [
    '---',
    `title: "${title.replace(/"/g, '\\"')}"`,
    `exported_at: ${nowIso}`,
    `count: ${items.length}`,
    'tags: [english-vocab, news-vocab]',
    '---',
    '',
    `# ${title}`,
    '',
  ];
  const bySource = new Map();
  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    const key = String(x.title || x.url || '未分类来源').trim();
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(x);
  }
  for (const [src, entries] of bySource.entries()) {
    lines.push(`## ${src}`, '');
    const firstUrl = entries.find((e) => e && e.url)?.url;
    if (firstUrl) lines.push(`> 来源链接: ${firstUrl}`, '');
    for (const x of entries) {
      const sent = isSentCard(x);
      const head = sent ? mdOneLine(x.sentence || x.word) : String(x.word || '');
      const tags = userTagsOf(x).map((t) => `#${t.replace(/\s+/g, '_')}`).join(' ');
      lines.push(`### ${head}${tags ? ' ' + tags : ''}`);
      if (!sent && x.phonetic) lines.push(`- **音标**: \`${x.phonetic}\` ${x.pos ? `(${x.pos})` : ''}`);
      if (x.meaning) lines.push(`- **${sent ? '译文' : '释义'}**: ${x.meaning}`);
      if (x.defEn) lines.push(`- **En**: ${x.defEn}`);
      const allSents = [x.sentence, ...(Array.isArray(x.sentences) ? x.sentences : [])]
        .map((s) => mdOneLine(s))
        .filter((s, idx, arr) => s && arr.indexOf(s) === idx);
      for (const s of allSents.slice(0, 5)) {
        lines.push(`> [!quote]`, `> ${s}`);
      }
      if (Array.isArray(x.encounters) && x.encounters.length) {
        for (const en of x.encounters.slice(0, 5)) {
          if (!en) continue;
          const sn = mdOneLine(en.snippet || '');
          const st = en.sourceType ? `[${en.sourceType}] ` : '';
          if (sn) lines.push(`- **上下文**: ${st}${sn}${en.url ? ` ([原文](${en.url}))` : ''}`);
        }
      }
      const stab = Number(x.stability);
      const fsrsMeta = Number.isFinite(stab) && stab > 0 ? ` · S=${stab.toFixed(1)}d` : '';
      lines.push(`- **SRS**: 阶段 ${x.stage || 0}${x.graduated ? ' (已掌握)' : ''} · 复习 ${x.reviews || 0} 次${fsrsMeta}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

