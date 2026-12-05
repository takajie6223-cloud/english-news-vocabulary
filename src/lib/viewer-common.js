// PDF / ePub 阅读器共享工具（主题桥接 + 目录宽度拖拽 + 目录/搜索/键盘控制器）
export const RV_THEME_QUERY = '(prefers-color-scheme: dark)';

/** 把取词气泡的 prefers-color-scheme: dark 查询桥接到阅读器手动深浅主题（body.theme-dark / theme-light）。 */
export function initViewerTheme({ storageKey, btnEl, defaultDark = false } = {}) {
  const nativeM = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia.bind(window)
    : null;
  let nativeMq = null;
  try { nativeMq = nativeM ? nativeM(RV_THEME_QUERY) : null; } catch (_) { nativeMq = null; }
  const listeners = [];

  function compute() {
    try {
      const b = document.body;
      if (b && b.classList.contains('theme-dark')) return true;
      if (b && b.classList.contains('theme-light')) return false;
    } catch (_) {}
    return nativeMq ? !!nativeMq.matches : !!defaultDark;
  }

  const mq = {
    media: RV_THEME_QUERY,
    matches: compute(),
    onchange: null,
    addEventListener(type, fn) { if (type === 'change' && typeof fn === 'function') listeners.push(fn); },
    removeEventListener(type, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    addListener(fn) { if (typeof fn === 'function') listeners.push(fn); },
    removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    dispatchEvent() { return false; },
  };

  function refresh() {
    const m = compute();
    if (m === mq.matches) return;
    mq.matches = m;
    const ev = { matches: m, media: RV_THEME_QUERY };
    for (let i = 0; i < listeners.length; i += 1) { try { listeners[i](ev); } catch (_) {} }
    try { if (typeof mq.onchange === 'function') mq.onchange(ev); } catch (_) {}
  }

  function applyTheme(mode) {
    const b = document.body;
    if (!b) return;
    b.classList.remove('theme-dark', 'theme-light');
    if (mode === 'dark') b.classList.add('theme-dark');
    else if (mode === 'light') b.classList.add('theme-light');
    if (storageKey) {
      try {
        if (mode === 'dark' || mode === 'light') localStorage.setItem(storageKey, mode);
        else localStorage.removeItem(storageKey);
      } catch (_) {}
    }
    if (btnEl) {
      const dark = compute();
      btnEl.textContent = dark ? '☀️' : '🌙';
      btnEl.setAttribute('aria-pressed', dark ? 'true' : 'false');
    }
    refresh();
  }

  try {
    if (nativeMq && nativeMq.addEventListener) nativeMq.addEventListener('change', refresh);
  } catch (_) {}
  if (typeof window !== 'undefined') {
    window.matchMedia = (q) => (String(q) === RV_THEME_QUERY ? mq : (nativeM ? nativeM(q) : mq));
  }

  const api = {
    refresh,
    matches: () => mq.matches,
    applyTheme,
    toggle() {
      applyTheme(compute() ? 'light' : 'dark');
    },
  };

  if (typeof window !== 'undefined') {
    window.__rvViewerTheme = api;
  }
  if (storageKey) {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === 'dark' || saved === 'light') applyTheme(saved);
    } catch (_) {}
  }
  if (btnEl) {
    btnEl.addEventListener('click', () => api.toggle());
  }
  return api;
}

/**
 * 目录抽屉右缘拖拽调宽。
 * 兼容 minW/minWidth 与 maxW/maxWidth（minW/maxW 优先）；拖拽期间加 body.toc-resizing；
 * window resize 时自动重钳宽并回写 localStorage。
 * @returns {{ destroy: () => void, setWidth: (w: number) => number }}
 */
export function initTocResizer({
  resizerEl,
  drawerEl,
  storageKey,
  minW,
  minWidth = 200,
  maxW,
  maxWidth = 520,
  onResize,
} = {}) {
  if (!resizerEl || !drawerEl) return { destroy() {}, setWidth: (w) => w };

  const rawMin = Number.isFinite(minW) ? minW : (Number.isFinite(minWidth) ? minWidth : 200);
  const rawMax = Number.isFinite(maxW) ? maxW : (Number.isFinite(maxWidth) ? maxWidth : 520);
  const lo = Math.min(rawMin, rawMax);
  const hi = Math.max(rawMin, rawMax);

  const applyWidth = (w) => {
    const next = Math.max(lo, Math.min(hi, Math.round(w)));
    drawerEl.style.width = `${next}px`;
    return next;
  };

  try {
    const saved = storageKey ? Number(localStorage.getItem(storageKey)) : NaN;
    if (Number.isFinite(saved)) applyWidth(saved);
  } catch (_) {}

  let dragging = false;
  let startX = 0;
  let startW = 0;

  const onPointerDown = (e) => {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    startX = e.clientX;
    startW = drawerEl.getBoundingClientRect().width || 280;
    resizerEl.setPointerCapture?.(e.pointerId);
    try { document.body?.classList.add('toc-resizing'); } catch (_) {}
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    const w = applyWidth(startW + (e.clientX - startX));
    if (typeof onResize === 'function') { try { onResize(w); } catch (_) {} }
  };

  const onPointerUp = (e) => {
    if (!dragging) return;
    dragging = false;
    try { resizerEl.releasePointerCapture?.(e.pointerId); } catch (_) {}
    try { document.body?.classList.remove('toc-resizing'); } catch (_) {}
    if (storageKey) {
      try {
        const w = Math.round(drawerEl.getBoundingClientRect().width);
        if (Number.isFinite(w)) localStorage.setItem(storageKey, String(w));
      } catch (_) {}
    }
  };

  const onWindowResize = () => {
    const w = drawerEl.getBoundingClientRect().width;
    if (!w) return;
    const next = applyWidth(w);
    if (next !== Math.round(w) && storageKey) {
      try { localStorage.setItem(storageKey, String(next)); } catch (_) {}
    }
  };

  resizerEl.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('resize', onWindowResize);

  return {
    destroy() {
      resizerEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('resize', onWindowResize);
      try { document.body?.classList.remove('toc-resizing'); } catch (_) {}
    },
    setWidth: (w) => applyWidth(w),
  };
}

/**
 * 目录交互控制器：点击激活、折叠展开（[data-toc-toggle] + aria-expanded）、方向键/Enter 导航。
 * @returns {{ focus: () => void, destroy: () => void }}
 */
export function createTocController({ tocEl, getEntries, getCurrentKey, onActivate } = {}) {
  if (!tocEl) return { focus() {}, destroy() {} };

  const list = () => {
    try {
      const arr = typeof getEntries === 'function' ? getEntries() : null;
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch (_) { return []; }
  };
  const keyOf = (el) => (el && typeof el.getAttribute === 'function' ? el.getAttribute('data-key') : null);
  const currentKey = () => {
    try { return typeof getCurrentKey === 'function' ? getCurrentKey() : null; } catch (_) { return null; }
  };
  const activate = (el) => {
    const key = keyOf(el);
    if (key == null) return;
    try { if (typeof onActivate === 'function') onActivate(key, el); } catch (_) {}
  };
  const focusIndex = (idx) => {
    const arr = list();
    if (!arr.length) return;
    const el = arr[(idx + arr.length) % arr.length];
    try { el?.focus?.(); } catch (_) {}
  };

  const handleClick = (e) => {
    const t = e.target;
    if (!t || !tocEl.contains(t)) return;
    const toggle = t.closest?.('[data-toc-toggle]');
    if (toggle) {
      e.preventDefault();
      e.stopPropagation();
      const entry = toggle.closest?.('[data-key]') || toggle.parentElement;
      if (entry) {
        const expanded = entry.getAttribute('aria-expanded') === 'true';
        entry.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        entry.classList.toggle('is-collapsed', expanded);
      }
      return;
    }
    const entry = t.closest?.('[data-key]');
    if (entry && tocEl.contains(entry)) {
      e.preventDefault();
      activate(entry);
    }
  };

  const handleKeyDown = (e) => {
    const arr = list();
    if (!arr.length) return;
    let idx = arr.indexOf(document.activeElement);
    if (idx < 0) {
      const cur = currentKey();
      idx = arr.findIndex((el) => keyOf(el) === cur);
      if (idx < 0) idx = 0;
    }
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); focusIndex(idx + 1); break;
      case 'ArrowUp': e.preventDefault(); focusIndex(idx - 1); break;
      case 'Home': e.preventDefault(); focusIndex(0); break;
      case 'End': e.preventDefault(); focusIndex(arr.length - 1); break;
      case 'Enter': e.preventDefault(); activate(arr[idx]); break;
      case 'ArrowRight': {
        const el = arr[idx];
        if (el?.getAttribute?.('aria-expanded') === 'false') {
          e.preventDefault();
          el.setAttribute('aria-expanded', 'true');
          el.classList.remove('is-collapsed');
        }
        break;
      }
      case 'ArrowLeft': {
        const el = arr[idx];
        if (el?.getAttribute?.('aria-expanded') === 'true') {
          e.preventDefault();
          el.setAttribute('aria-expanded', 'false');
          el.classList.add('is-collapsed');
        }
        break;
      }
      default: break;
    }
  };

  tocEl.addEventListener('click', handleClick);
  tocEl.addEventListener('keydown', handleKeyDown);

  return {
    focus() {
      const arr = list();
      if (!arr.length) return;
      const cur = currentKey();
      const idx = arr.findIndex((el) => keyOf(el) === cur);
      focusIndex(idx >= 0 ? idx : 0);
    },
    destroy() {
      tocEl.removeEventListener('click', handleClick);
      tocEl.removeEventListener('keydown', handleKeyDown);
    },
  };
}

/**
 * 搜索控制器：防抖输入、prev/next 循环跳转、Esc 清除。
 * @returns {{ clear: () => void, setState: (s?: { total?: number, current?: number }) => void, destroy: () => void }}
 */
export function createSearchController({
  inputEl,
  countEl,
  prevEl,
  nextEl,
  onSearch,
  onJump,
  delay = 180,
} = {}) {
  if (!inputEl) return { clear() {}, setState() {}, destroy() {} };

  let timer = 0;
  let query = '';
  let total = 0;
  let current = 0;

  const updateCount = () => {
    if (!countEl) return;
    if (!query) { countEl.textContent = ''; return; }
    countEl.textContent = total ? `${current + 1}/${total}` : '0/0';
  };

  const emit = (q) => {
    try {
      const r = typeof onSearch === 'function' ? onSearch(q) : null;
      if (r && typeof r === 'object') {
        if (Number.isFinite(r.total)) total = r.total;
        if (Number.isFinite(r.current)) current = r.current;
      }
    } catch (_) {}
    updateCount();
  };

  const onInput = () => {
    query = inputEl.value.trim();
    clearTimeout(timer);
    timer = setTimeout(() => emit(query), delay);
  };

  const jump = (dir) => {
    if (!total || typeof onJump !== 'function') return;
    current = (current + dir + total) % total;
    try { onJump(current); } catch (_) {}
    updateCount();
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      clear();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      jump(e.shiftKey ? -1 : 1);
    }
  };

  const onPrevClick = () => jump(-1);
  const onNextClick = () => jump(1);

  const clear = () => {
    clearTimeout(timer);
    inputEl.value = '';
    query = '';
    total = 0;
    current = 0;
    updateCount();
    try { if (typeof onSearch === 'function') onSearch(''); } catch (_) {}
  };

  inputEl.addEventListener('input', onInput);
  inputEl.addEventListener('keydown', onKey);
  prevEl?.addEventListener('click', onPrevClick);
  nextEl?.addEventListener('click', onNextClick);

  return {
    clear,
    setState(s) {
      if (!s) return;
      if (Number.isFinite(s.total)) total = s.total;
      if (Number.isFinite(s.current)) current = s.current;
      updateCount();
    },
    destroy() {
      clearTimeout(timer);
      inputEl.removeEventListener('input', onInput);
      inputEl.removeEventListener('keydown', onKey);
      prevEl?.removeEventListener('click', onPrevClick);
      nextEl?.removeEventListener('click', onNextClick);
    },
  };
}

/**
 * 键盘路由：可编辑目标短路 → Cmd/Ctrl+F 搜索 → 目录内按键 → 页面按键。
 * @returns {{ destroy: () => void }}
 */
export function installKeyboardRouter({
  isEditableTarget,
  isTocFocused,
  onTocKey,
  onSearchShortcut,
  onPageKey,
  target = typeof window !== 'undefined' ? window : null,
} = {}) {
  if (!target) return { destroy() {} };

  const defaultEditable = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!el.isContentEditable;
  };
  const editable = typeof isEditableTarget === 'function' ? isEditableTarget : defaultEditable;

  const handler = (e) => {
    if (!e || e.defaultPrevented) return;
    if (editable(e.target)) return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      if (typeof onSearchShortcut === 'function') {
        e.preventDefault();
        onSearchShortcut(e);
        return;
      }
    }

    if (typeof isTocFocused === 'function' && isTocFocused()) {
      if (typeof onTocKey === 'function' && onTocKey(e) === true) return;
    }

    if (typeof onPageKey === 'function' && onPageKey(e) === true) return;
  };

  target.addEventListener('keydown', handler);
  return {
    destroy() { target.removeEventListener('keydown', handler); },
  };
}
