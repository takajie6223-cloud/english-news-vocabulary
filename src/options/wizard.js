/**
 * Options page: first-run free quick-start onboarding + card search/collapse filter.
 *
 * Two independent initializers:
 *   - initOnboardingWizard(): 3-step zero-config onboarding (try lookup/TTS, sites ready,
 *     core shortcuts) + optional collapsible power-user self-check drawer.
 *     Persists ONLY to chrome.storage.local['onboardingV1']. Never writes to chrome.storage.sync.
 *   - initOptionsFilter(): real-time card text filter + persisted per-card collapse state
 *     with sensible default-collapsed advanced cards (auto-expanded on search/nav/tab).
 */

const WIZARD_KEY = 'onboardingV1';
const FILTER_KEY_DEFAULT = 'optionsCardCollapseV1';
const WIZARD_STYLE_ID = 'rv-wizard-style';
const DEFAULT_ORIGINS = ['*://*.youtube.com/*', '*://*.x.com/*', '*://*.twitch.tv/*'];

const STEPS = [
  {
    id: 1,
    key: 'try',
    title: '开箱即用 · 秒查词与美/英自然发音',
    desc: '内置 40 万离线词典与免费微软 Edge 神经网络发音，断网自动切本地朗读，无需任何 API Key。',
  },
  {
    id: 2,
    key: 'sites',
    title: 'X / YouTube / Twitch 默认就绪',
    desc: '三大核心场景与近百家英文媒体装完即用；访问其他英文网站时，点工具栏弹窗「在本站启用」即可。',
  },
  {
    id: 3,
    key: 'shortcuts',
    title: '3 个顺手快捷键（全流程零鼠标）',
    desc: 'Alt+V 打开生词本侧栏 · Alt+R 立即复习 · Alt+T 开/关段落双语对照（气泡内按 S 收藏、A 朗读）。',
  },
];

const STATUS_LABEL = {
  idle: '待体验',
  running: '检测中…',
  ok: '已就绪',
  warn: '可选',
  error: '未连接',
  skipped: '已跳过',
};

function hasLocalStorage() {
  return typeof chrome !== 'undefined' && !!chrome?.storage?.local;
}

async function storageGet(key) {
  if (!hasLocalStorage()) return undefined;
  try {
    return (await chrome.storage.local.get(key))?.[key];
  } catch (err) {
    console.warn('[wizard] storage.local.get failed', key, err);
    return undefined;
  }
}

async function storageSet(key, value) {
  if (!hasLocalStorage()) return;
  try {
    await chrome.storage.local.set({ [key]: value });
  } catch (err) {
    console.warn('[wizard] storage.local.set failed', key, err);
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val == null || val === false) continue;
    if (key === 'class') node.className = val;
    else if (key === 'text') node.textContent = String(val);
    else if (key === 'html') node.innerHTML = val;
    else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (val === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(val));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function shortOrigin(origin) {
  return String(origin).replace(/^\*:\/\/\*?\.?/, '').replace(/\/\*$/, '');
}

function defaultWizardState() {
  return { step: 1, done: false, skippedAt: null, checks: {} };
}

function normalizeWizardState(raw) {
  const base = defaultWizardState();
  if (!raw || typeof raw !== 'object') return base;
  const step = Number.isInteger(raw.step) ? raw.step : 1;
  return {
    step: Math.min(Math.max(step, 1), STEPS.length),
    done: !!raw.done,
    skippedAt: raw.skippedAt ?? null,
    checks: raw.checks && typeof raw.checks === 'object' ? raw.checks : {},
  };
}

export async function initOnboardingWizard({
  containerEl,
  getState = () => ({}),
  testActions = {},
  onRequestAllSites,
  onRequestTwitch,
} = {}) {
  if (!containerEl) throw new Error('[wizard] containerEl is required');

  ensureWizardStyles();

  let state = normalizeWizardState(await storageGet(WIZARD_KEY));
  let root = null;
  const stepUI = new Map();
  const refs = { progress: null, prev: null, next: null, steps: null, foot: null, skip: null, advBox: null };

  const persist = () => storageSet(WIZARD_KEY, state);
  const callGetState = () => { try { return getState() || {}; } catch { return {}; } };

  function setCheck(id, patch) {
    state.checks[id] = { ...(state.checks[id] || {}), ...patch, at: Date.now() };
    paintStep(id);
    void persist();
  }

  function paintStep(id) {
    const ui = stepUI.get(id);
    if (!ui) return;
    const check = state.checks[id] || { status: id === 3 ? 'ok' : 'idle' };
    ui.status.textContent = STATUS_LABEL[check.status] || check.status;
    ui.status.dataset.status = check.status;
    ui.detail.textContent = check.detail || '';
    ui.detail.hidden = !check.detail;
  }

  function normalizeResult(result) {
    if (result == null) return { status: 'ok', detail: '' };
    if (typeof result === 'boolean') return { status: result ? 'ok' : 'error', detail: '' };
    if (typeof result === 'string') return { status: 'ok', detail: result };
    if (typeof result === 'object') {
      const ok = result.ok ?? result.success ?? (result.status === 'ok');
      const detail = result.detail ?? result.message ?? result.error ?? '';
      return { status: ok ? 'ok' : 'error', detail: String(detail || '') };
    }
    return { status: 'ok', detail: '' };
  }

  async function runTryLookup(word) {
    setCheck(1, { status: 'running', detail: `正在本地查询 “${word}”…` });
    const t0 = Date.now();
    try {
      const res = await chrome.runtime?.sendMessage?.({ type: 'LOOKUP', word });
      const ms = Date.now() - t0;
      if (res && res.meaning) {
        setCheck(1, { status: 'ok', detail: `${res.word || word} ${res.phonetic || ''} — ${res.meaning}（${ms}ms）` });
      } else {
        setCheck(1, { status: 'warn', detail: '未返回释义，可稍后在任意英文网页双击单词体验' });
      }
    } catch (e) {
      setCheck(1, { status: 'warn', detail: '查词暂不可用：' + String(e?.message || e) });
    }
  }

  async function runTryVoice(accent) {
    const label = accent === 'uk' ? '英音' : '美音';
    const sample = 'Resilient learners master vocabulary faster in real context.';
    setCheck(1, { status: 'running', detail: `正在试听 ${label}…` });
    try {
      const res = await chrome.runtime?.sendMessage?.({ type: 'EDGE_TTS_SYNTH', text: sample, accent });
      if (res && res.ok && res.dataUrl && typeof Audio !== 'undefined') {
        const audio = new Audio(res.dataUrl);
        await audio.play();
        setCheck(1, { status: 'ok', detail: `${label}自然语音试听正常（${res.voice || 'Edge TTS'}）` });
        return;
      }
    } catch (_) {}
    try {
      if (typeof speechSynthesis !== 'undefined') {
        const u = new SpeechSynthesisUtterance(sample);
        u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
        speechSynthesis.cancel();
        speechSynthesis.speak(u);
        setCheck(1, { status: 'ok', detail: `已使用系统本地 ${label} 朗读（离线可用）` });
        return;
      }
    } catch (_) {}
    setCheck(1, { status: 'warn', detail: '当前环境不支持音频播放' });
  }

  function resolveOrigins() {
    const snap = callGetState();
    const custom = snap?.permissions?.origins || snap?.origins;
    return Array.isArray(custom) && custom.length ? custom : DEFAULT_ORIGINS;
  }

  async function checkPermissions() {
    const contains = typeof chrome !== 'undefined' && chrome?.permissions?.contains
      ? chrome.permissions.contains.bind(chrome.permissions)
      : null;
    if (!contains) {
      setCheck(2, { status: 'ok', detail: 'X / YouTube / Twitch 已内置默认启用' });
      return;
    }
    const origins = resolveOrigins();
    const results = await Promise.all(
      origins.map(async (origin) => {
        try { return { origin, granted: !!(await contains({ origins: [origin] })) }; }
        catch { return { origin, granted: false }; }
      }),
    );
    const granted = results.filter((r) => r.granted).length;
    const status = granted === origins.length ? 'ok' : granted > 0 ? 'warn' : 'ok';
    const detail = results.map((r) => `${shortOrigin(r.origin)} ${r.granted ? '✓' : '待授权'}`).join(' · ');
    setCheck(2, { status, detail });
  }

  async function runPermission(kind) {
    const fn = kind === 'twitch' ? onRequestTwitch : onRequestAllSites;
    if (typeof fn !== 'function') {
      setCheck(2, { status: 'warn', detail: '未提供权限请求回调' });
      return;
    }
    setCheck(2, { status: 'running', detail: '' });
    try {
      await fn();
      await checkPermissions();
    } catch (err) {
      setCheck(2, { status: 'warn', detail: String(err?.message || err) });
    }
  }

  function buildActions(id, host) {
    const mk = (text, onClick, primary) => {
      const btn = el('button', { class: `rv-btn${primary ? ' rv-primary' : ''}`, type: 'button', text });
      btn.addEventListener('click', onClick);
      return btn;
    };
    if (id === 1) {
      host.append(
        mk('试查 “resilient”', () => runTryLookup('resilient'), true),
        mk('试听美音 🔊', () => runTryVoice('us')),
        mk('试听英音 🔊', () => runTryVoice('uk')),
      );
    } else if (id === 2) {
      host.append(
        mk('开启全网站取词（可选）', () => runPermission('all'), true),
        mk('检查核心站点状态', () => checkPermissions()),
      );
    } else if (id === 3) {
      host.append(
        mk('打开 Chrome 快捷键设置', () => {
          try {
            if (chrome.tabs && typeof chrome.tabs.create === 'function') {
              chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
              setCheck(3, { status: 'ok', detail: '已打开快捷键设置页' });
              return;
            }
          } catch (_) {}
          setCheck(3, { status: 'ok', detail: '可在地址栏打开 chrome://extensions/shortcuts 自定义' });
        }, true),
        mk('知道了，开始使用', () => finish()),
      );
    }
  }

  function buildAdvancedCheckDrawer() {
    const out = el('p', { class: 'rv-detail', hidden: true });
    const runAdv = async (label, fn) => {
      if (typeof fn !== 'function') return;
      out.hidden = false;
      out.textContent = `${label}检测中…`;
      try {
        const r = normalizeResult(await fn());
        out.textContent = `${label}：${r.detail || (r.status === 'ok' ? '正常' : '未连接（可选功能，不影响免费使用）')}`;
      } catch (e) {
        out.textContent = `${label}：${String(e?.message || e)}`;
      }
    };
    const row = el('div', { class: 'rv-actions' },
      el('button', { class: 'rv-btn', type: 'button', text: '测试本机/云端 AI', onclick: () => runAdv('AI 模型', testActions.testLlm) }),
      el('button', { class: 'rv-btn', type: 'button', text: '测试 Whisper 实时字幕', onclick: () => runAdv('实时字幕', testActions.testLivecap) }),
      el('button', { class: 'rv-btn', type: 'button', text: '测试 AnkiConnect', onclick: () => runAdv('Anki', testActions.testAnki) }),
      el('button', { class: 'rv-btn', type: 'button', text: '导出备份', onclick: () => runAdv('备份导出', testActions.exportBackup) }),
    );
    return el('details', { class: 'rv-adv-details' },
      el('summary', { text: '进阶功能自检（可选：本机 Ollama / Whisper / Anki，零配置免费用户可忽略）' }),
      row,
      out,
    );
  }

  function renderStep(step) {
    const status = el('span', { class: 'rv-status', 'data-status': 'idle', text: STATUS_LABEL.idle });
    const detail = el('p', { class: 'rv-detail', hidden: true });
    const actions = el('div', { class: 'rv-actions' });
    buildActions(step.id, actions);
    const li = el('li', { class: 'rv-step', 'data-step': String(step.id) },
      el('div', { class: 'rv-step-head' },
        el('span', { class: 'rv-step-no', text: String(step.id) }),
        el('div', { class: 'rv-step-text' },
          el('h3', { class: 'rv-step-title', text: step.title }),
          el('p', { class: 'rv-step-desc', text: step.desc }),
        ),
        status,
      ),
      actions,
      detail,
    );
    stepUI.set(step.id, { li, status, detail });
    return li;
  }

  function syncActive() {
    if (!root) return;
    for (const [id, ui] of stepUI) ui.li.classList.toggle('is-active', id === state.step);
    if (refs.progress) refs.progress.textContent = `步骤 ${state.step} / ${STEPS.length}`;
    if (refs.prev) refs.prev.disabled = state.step <= 1;
    if (refs.next) refs.next.textContent = state.step >= STEPS.length ? '完成引导' : '下一步';
  }

  function syncMode() {
    if (!root) return;
    const collapsed = state.done || !!state.skippedAt;
    root.dataset.mode = state.done ? 'done' : state.skippedAt ? 'skipped' : 'active';
    if (refs.steps) refs.steps.hidden = collapsed;
    if (refs.foot) refs.foot.hidden = collapsed;
    if (refs.advBox) refs.advBox.hidden = collapsed;
    if (refs.skip) refs.skip.textContent = collapsed ? '重看上手引导' : '收起引导';
  }

  function navigate(delta) {
    const target = state.step + delta;
    if (target < 1) return;
    if (target > STEPS.length) { finish(); return; }
    state.step = target;
    void persist();
    syncActive();
  }

  function skip() {
    state.skippedAt = Date.now();
    state.done = false;
    void persist();
    syncMode();
  }

  function finish() {
    state.done = true;
    state.skippedAt = null;
    state.step = STEPS.length;
    void persist();
    syncMode();
  }

  function rerun() {
    state = { ...defaultWizardState(), checks: {} };
    void persist();
    render();
    void checkPermissions();
  }

  function render() {
    const collapsed = state.done || !!state.skippedAt;
    const skipBtn = el('button', { class: 'rv-btn rv-ghost', type: 'button', text: collapsed ? '重看上手引导' : '收起引导' });
    skipBtn.addEventListener('click', () => ((state.done || state.skippedAt) ? rerun() : skip()));

    const progress = el('span', { class: 'rv-progress' });
    const steps = el('ol', { class: 'rv-steps' });
    stepUI.clear();
    for (const s of STEPS) steps.appendChild(renderStep(s));

    const prev = el('button', { class: 'rv-btn', type: 'button', text: '上一步' });
    const next = el('button', { class: 'rv-btn rv-primary', type: 'button' });
    prev.addEventListener('click', () => navigate(-1));
    next.addEventListener('click', () => navigate(1));
    const foot = el('div', { class: 'rv-foot' }, prev, next);
    const advBox = buildAdvancedCheckDrawer();

    root = el('section', { class: 'rv-wizard', 'data-mode': 'active' },
      el('header', { class: 'rv-head' },
        progress,
        el('h2', { class: 'rv-title', text: '30 秒快速上手（免费开箱即用）' }),
        skipBtn,
      ),
      steps,
      advBox,
      foot,
    );

    Object.assign(refs, { progress, prev, next, steps, foot, skip: skipBtn, advBox });
    containerEl.replaceChildren(root);

    for (const s of STEPS) paintStep(s.id);
    syncActive();
    syncMode();
  }

  async function refresh() {
    state = normalizeWizardState(await storageGet(WIZARD_KEY));
    render();
  }

  function destroy() {
    containerEl.replaceChildren();
    stepUI.clear();
    root = null;
  }

  render();
  if (!state.done && !state.skippedAt) void checkPermissions();

  return {
    refresh,
    rerun,
    skip,
    finish,
    destroy,
    getState: () => JSON.parse(JSON.stringify(state)),
  };
}

export function initOptionsFilter({
  searchInputEl,
  cardsSelector = '.rv-card',
  storageKey = FILTER_KEY_DEFAULT,
  defaultCollapsedIds = [],
} = {}) {
  if (!searchInputEl) throw new Error('[filter] searchInputEl is required');

  const defaultCollapsed = new Set(Array.isArray(defaultCollapsedIds) ? defaultCollapsedIds : []);
  const collapseMap = {};
  const bound = new WeakSet();

  const getCards = () => Array.from(document.querySelectorAll(cardsSelector));
  const cardKey = (card, idx) => card.dataset.cardId || card.id || card.querySelector('h2[id]')?.id || `rv-card-${idx}`;

  function headerOf(card) {
    return card.querySelector('.rv-card-header, header, .rv-card-title, h2, h3');
  }

  function textOf(card) {
    const parts = [];
    const header = headerOf(card);
    if (header) parts.push(header.textContent || '');
    card.querySelectorAll('label, .rv-card-label, [data-rv-label], span, p.tip').forEach((n) => parts.push(n.textContent || ''));
    return parts.join(' ').toLowerCase();
  }

  function applyCollapse(card, collapsed, header) {
    card.classList.toggle('rv-collapsed', collapsed);
    if (header) header.setAttribute('aria-expanded', String(!collapsed));
  }

  function isCollapsedByDefault(key) {
    if (Object.prototype.hasOwnProperty.call(collapseMap, key)) return !!collapseMap[key];
    return defaultCollapsed.has(key);
  }

  function bindCard(card, idx) {
    if (!card || bound.has(card)) return;
    bound.add(card);
    const key = cardKey(card, idx);
    card.dataset.cardId = key;
    const header = headerOf(card);
    if (header) {
      header.setAttribute('role', 'button');
      if (!header.hasAttribute('tabindex')) header.setAttribute('tabindex', '0');
      header.style.cursor = 'pointer';
      const toggle = (event) => {
        if (event?.target?.closest?.('button, a, input, select, textarea, [contenteditable]')) return;
        const next = !card.classList.contains('rv-collapsed');
        applyCollapse(card, next, header);
        collapseMap[key] = next;
        void save();
      };
      header.addEventListener('click', toggle);
      header.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(event); }
      });
    }
    applyCollapse(card, isCollapsedByDefault(key), header);
  }

  function setCardCollapsed(card, collapsed, persistChange = false) {
    if (!card) return;
    const header = headerOf(card);
    const key = card.dataset.cardId || card.id || card.querySelector('h2[id]')?.id || '';
    applyCollapse(card, !!collapsed, header);
    if (persistChange && key) {
      collapseMap[key] = !!collapsed;
      void save();
    }
  }

  function setAllAdvancedCollapsed(collapsed) {
    for (const card of getCards()) {
      const key = card.dataset.cardId || card.querySelector('h2[id]')?.id || '';
      if (!defaultCollapsed.has(key)) continue;
      setCardCollapsed(card, collapsed, true);
    }
  }

  function applyFilter() {
    const query = String(searchInputEl.value || '').trim().toLowerCase();
    for (const card of getCards()) {
      const match = !query || textOf(card).includes(query);
      if (match) {
        if (card.dataset.rvFiltered === '1') {
          card.style.display = card.dataset.rvPrevDisplay || '';
          delete card.dataset.rvFiltered;
          delete card.dataset.rvPrevDisplay;
        }
        // Searching auto-expands matching collapsed cards so users immediately see matching controls
        if (query && card.classList.contains('rv-collapsed')) {
          applyCollapse(card, false, headerOf(card));
        }
      } else if (card.dataset.rvFiltered !== '1') {
        card.dataset.rvPrevDisplay = card.style.display || '';
        card.dataset.rvFiltered = '1';
        card.style.display = 'none';
      }
    }
  }

  async function save() {
    if (!hasLocalStorage()) return;
    try {
      await chrome.storage.local.set({ [storageKey]: collapseMap });
    } catch (err) {
      console.warn('[filter] save failed', err);
    }
  }

  async function load() {
    if (!hasLocalStorage()) return;
    try {
      const raw = await chrome.storage.local.get(storageKey);
      Object.assign(collapseMap, raw?.[storageKey] || {});
    } catch (err) {
      console.warn('[filter] load failed', err);
    }
  }

  const onInput = () => applyFilter();
  searchInputEl.addEventListener('input', onInput);

  function refresh() {
    getCards().forEach((card, idx) => {
      bindCard(card, idx);
      const key = cardKey(card, idx);
      applyCollapse(card, isCollapsedByDefault(key), headerOf(card));
    });
    applyFilter();
  }

  function destroy() {
    searchInputEl.removeEventListener('input', onInput);
  }

  // Apply defaults synchronously before async load so there is no flash of 13 expanded cards
  refresh();
  void (async () => {
    await load();
    refresh();
  })();

  return { refresh, destroy, applyFilter, load, setCardCollapsed, setAllAdvancedCollapsed };
}

function ensureWizardStyles() {
  if (typeof document === 'undefined' || document.getElementById(WIZARD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = WIZARD_STYLE_ID;
  style.textContent = `
.rv-wizard{max-width:720px;margin:0 0 16px;font:13.5px/1.55 system-ui,-apple-system,sans-serif;color:var(--ink,#1f2328);background:var(--card,#fff);border:1px solid var(--line,#d0d7de);border-radius:14px;padding:16px;box-sizing:border-box}
.rv-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.rv-progress{font-size:12px;color:var(--muted,#57606a);background:var(--soft,#f6f8fa);border:1px solid var(--line,#d0d7de);padding:2px 9px;border-radius:999px;white-space:nowrap}
.rv-title{font-size:15px;margin:0;flex:1}
.rv-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.rv-step{border:1px solid var(--line,#eaeef2);border-radius:10px;padding:11px 12px;background:var(--soft,#fafbfc);transition:border-color .15s,box-shadow .15s}
.rv-step.is-active{border-color:var(--accent,#fa6400);box-shadow:0 0 0 2px var(--accent-soft,rgba(250,100,0,.12));background:var(--card,#fff)}
.rv-step-head{display:flex;align-items:flex-start;gap:10px}
.rv-step-no{flex:0 0 22px;height:22px;line-height:22px;text-align:center;border-radius:50%;background:var(--line,#eaeef2);font-weight:600;font-size:12px}
.rv-step-text{flex:1;min-width:0}
.rv-step-title{margin:0;font-size:13.5px}
.rv-step-desc{margin:2px 0 0;font-size:12px;color:var(--muted,#57606a)}
.rv-status{font-size:11.5px;padding:2px 8px;border-radius:999px;background:var(--soft,#eaeef2);color:var(--muted,#57606a);white-space:nowrap}
.rv-status[data-status="ok"]{background:var(--ok-bg,#dafbe1);color:var(--ok,#1a7f37)}
.rv-status[data-status="warn"]{background:var(--warn-bg,#fff8c5);color:var(--warn-ink,#9a6700)}
.rv-status[data-status="error"]{background:rgba(201,42,42,.14);color:var(--danger,#cf222e)}
.rv-status[data-status="running"]{background:var(--accent-soft,#ddf4ff);color:var(--accent,#0969da)}
.rv-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.rv-btn{font:inherit;font-size:12.5px;padding:5px 11px;border:1px solid var(--line,#d0d7de);border-radius:8px;background:var(--card,#f6f8fa);color:var(--ink,#1f2328);cursor:pointer}
.rv-btn:hover{background:var(--soft,#eef1f4)}
.rv-btn:disabled{opacity:.5;cursor:not-allowed}
.rv-btn.rv-primary{background:var(--accent,#fa6400);border-color:var(--accent,#fa6400);color:#fff}
.rv-btn.rv-ghost{background:transparent;border-color:transparent;color:var(--muted,#57606a);padding:4px 8px}
.rv-detail{margin:8px 0 0;font-size:12px;color:var(--muted,#57606a);word-break:break-word}
.rv-adv-details{margin-top:10px;padding:8px 10px;border:1px dashed var(--line,#d0d7de);border-radius:10px;font-size:12px;color:var(--muted,#57606a)}
.rv-adv-details summary{cursor:pointer;user-select:none;font-weight:500;color:var(--sub,#57606a)}
.rv-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
.rv-wizard[data-mode="done"] .rv-title::after{content:" · 已完成";color:var(--ok,#1a7f37)}
.rv-wizard[data-mode="skipped"] .rv-title::after{content:" · 已收起";color:var(--muted,#57606a)}
`;
  document.head.appendChild(style);
}
