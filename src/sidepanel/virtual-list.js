// 万词级虚拟滚动窗口（可视区 ± 缓冲，保持 R21 keepScroll 锚定补偿）
import { $, S, escapeHtml, escapeAttr, fmtDay } from './store.js';

export const VIRTUAL_THRESHOLD = 1000;
const V_OVERSCAN_ROWS = 12;
const V_DETAIL_EST = 280;

export const V = {
  on: false,
  slots: [],
  offsets: [],
  heights: [],
  totalH: 0,
  rowH: 37.5,
  headH: 31,
  gap: 8,
  overscanPx: 550,
  detailH: new Map(),
  hOver: new Map(),
  start: -1,
  end: -1,
  lastRenderMs: 0,
  lastRefreshMs: 0,
};

let vAnchorLog = null;
let vMeasureRaf = 0;
let _callbacks = {
  rowHtml: () => '',
  detailHtml: () => '',
  buildGroups: () => new Map(),
  maxTs: () => 0,
  hydrateCardEncounters: () => {},
};

export function configureVirtualList(callbacks) {
  _callbacks = { ..._callbacks, ...(callbacks || {}) };
}

export function getAnchorLog() {
  return vAnchorLog;
}

export function vBodyEl() {
  return document.getElementById('list-vbody');
}

export function vDeactivate(el) {
  V.on = false;
  V.slots = [];
  V.offsets = [];
  V.heights = [];
  V.start = -1;
  V.end = -1;
  if (el) el.classList.remove('virtual');
}

export function vCalibrate(container) {
  const probe = document.createElement('div');
  probe.className = 'vprobe';
  probe.innerHTML = `<div class="grp-head"><span class="grp-arrow">▾</span><span class="grp-title">probe-title</span><span class="grp-n">100词 · 1月1日</span></div><div class="row"><span class="row-word">probe</span><span class="row-meaning">probe-meaning</span><span class="row-meta"></span></div>`;
  try {
    container.appendChild(probe);
    const hh = probe.firstElementChild.getBoundingClientRect().height;
    const rh = probe.lastElementChild.getBoundingClientRect().height;
    if (hh > 0) V.headH = hh;
    if (rh > 0) V.rowH = rh;
  } catch (_) {
  } finally {
    probe.remove();
  }
  try {
    const gap = parseFloat(getComputedStyle($('list')).rowGap);
    V.gap = Number.isFinite(gap) ? gap : 8;
    V.overscanPx = V_OVERSCAN_ROWS * (V.rowH + V.gap);
  } catch (_) {}
}

function vBuildSlots(rows) {
  const slots = [];
  const { buildGroups, maxTs } = _callbacks;
  if (S.sortMode === 'tag') {
    for (const [k, items] of buildGroups(rows, 'tag')) {
      slots.push({ t: 'h', g: k, n: items.length, newest: maxTs(items), key: 'g:' + k, tag: true });
      if (S.collapsedGroups.has(k)) continue;
      for (const x of items) slots.push({ t: 'r', x, key: String(x.id) });
    }
  } else if (S.sortMode !== 'group') {
    for (const x of rows) slots.push({ t: 'r', x, key: String(x.id) });
  } else {
    for (const [k, items] of buildGroups(rows, 'group')) {
      slots.push({ t: 'h', g: k, n: items.length, newest: maxTs(items), key: 'g:' + k });
      if (S.collapsedGroups.has(k)) continue;
      for (const x of items) slots.push({ t: 'r', x, key: String(x.id) });
    }
  }
  const live = new Set();
  for (const s of slots) if (s.t === 'r') live.add(s.key);
  for (const id of [...V.detailH.keys()]) if (!live.has(id)) V.detailH.delete(id);
  V.slots = slots;
}

function vSlotH(s) {
  const ov = V.hOver.get(s.key);
  if (ov !== undefined) return ov;
  if (s.t === 'h') return V.headH;
  let h = V.rowH;
  if (S.expandedRows.has(s.x.id)) h += V.gap + (V.detailH.get(s.x.id) || V_DETAIL_EST);
  return h;
}

function vComputeLayout() {
  const n = V.slots.length;
  const offs = new Array(n);
  const hts = new Array(n);
  let y = 0;
  for (let i = 0; i < n; i += 1) {
    offs[i] = y;
    hts[i] = vSlotH(V.slots[i]);
    y += hts[i] + V.gap;
  }
  V.offsets = offs;
  V.heights = hts;
  V.totalH = n ? y - V.gap : 0;
}

function vSlotHtml(s, top) {
  if (s.t === 'h') {
    const collapsed = S.collapsedGroups.has(s.g);
    const cnt = s.tag ? `（${s.n}词）` : `${s.n}词 · ${fmtDay(s.newest)}`;
    return `<div class="vslot" style="top:${top}px" data-vkey="${escapeAttr(s.key)}"><div class="grp-head" role="button" tabindex="0" aria-expanded="${collapsed ? 'false' : 'true'}" data-g="${escapeAttr(s.g)}"><span class="grp-arrow">${collapsed ? '▸' : '▾'}</span><span class="grp-title">${escapeHtml(s.g)}</span><span class="grp-n">${cnt}</span></div></div>`;
  }
  return `<div class="vslot" style="top:${top}px" data-vkey="${escapeAttr(s.key)}">${_callbacks.rowHtml(s.x)}</div>`;
}

function vSlotAt(y) {
  const offs = V.offsets;
  let lo = 0;
  let hi = offs.length - 1;
  let res = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offs[mid] <= y) { res = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return res;
}

export function vPaint(force) {
  if (!V.on) return;
  const el = $('list');
  const body = vBodyEl();
  if (!el || !body || el.offsetParent === null) return;
  const rect = body.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 760;
  const y0 = -rect.top - V.overscanPx;
  const y1 = -rect.top + vh + V.overscanPx;
  let start = Math.max(0, vSlotAt(y0));
  let end = Math.min(V.slots.length, vSlotAt(y1) + 1);
  if (end <= start) end = Math.min(V.slots.length, start + 1);
  if (!force && start === V.start && end === V.end) return;
  V.start = start;
  V.end = end;
  let html = '';
  for (let i = start; i < end; i += 1) html += vSlotHtml(V.slots[i], V.offsets[i]);
  body.innerHTML = html;
  vScheduleMeasure();
}

function vMeasure() {
  if (!V.on || !V.slots.length || V.start < 0) return;
  const body = vBodyEl();
  if (!body) return;
  let changed = false;
  const nodes = body.children;
  for (let i = 0; i < nodes.length; i += 1) {
    const idx = V.start + i;
    if (idx >= V.slots.length) break;
    const node = nodes[i];
    if (!node.classList || !node.classList.contains('vslot')) continue;
    const h = node.getBoundingClientRect().height;
    if (h <= 0) continue;
    const expect = vSlotH(V.slots[idx]);
    if (Math.abs(h - expect) > 1) {
      const s = V.slots[idx];
      if (s.t === 'r' && S.expandedRows.has(s.x.id)) V.detailH.set(s.x.id, Math.max(0, h - V.rowH - V.gap));
      V.hOver.set(s.key, h);
      changed = true;
    }
  }
  if (changed) vRelayout();
}

export function vRelayout() {
  if (!V.on) return;
  vComputeLayout();
  const body = vBodyEl();
  if (body) body.style.height = `${Math.ceil(V.totalH)}px`;
  vPaint(true);
}

export function vScheduleMeasure() {
  if (vMeasureRaf) return;
  vMeasureRaf = requestAnimationFrame(() => {
    vMeasureRaf = 0;
    vMeasure();
  });
}

function vCaptureAnchor() {
  try {
    const el = $('list');
    const body = vBodyEl();
    if (!el || !body || el.offsetParent === null) return null;
    const yTop = -body.getBoundingClientRect().top;
    if (!(yTop >= 0)) return null;
    const i = vSlotAt(yTop);
    if (i < 0) return null;
    let j = i;
    while (j < V.slots.length && V.slots[j].t !== 'r') j += 1;
    if (j >= V.slots.length) return null;
    const ids = [];
    const deltas = [];
    for (let k = j; k < V.slots.length && ids.length < 3; k += 1) {
      if (V.slots[k].t === 'r') {
        ids.push(V.slots[k].x.id);
        deltas.push(V.offsets[k] - yTop);
      }
    }
    return ids.length ? { ids, deltas } : null;
  } catch (_) {
    return null;
  }
}

function vApplyAnchor(anchor) {
  let applied = null;
  if (anchor && Array.isArray(anchor.ids) && anchor.ids.length) {
    try {
      const el = $('list');
      const body = vBodyEl();
      if (el && body && el.offsetParent !== null) {
        for (let k = 0; k < anchor.ids.length; k += 1) {
          const j = V.slots.findIndex((s) => s.t === 'r' && s.x.id === anchor.ids[k]);
          if (j < 0) continue;
          const bodyDocTop = body.getBoundingClientRect().top + window.scrollY;
          window.scrollTo(0, Math.max(0, bodyDocTop + V.offsets[j] - anchor.deltas[k]));
          applied = anchor.ids[k];
          break;
        }
      }
    } catch (_) {
      applied = null;
    }
  }
  vAnchorLog = anchor
    ? { ids: anchor.ids.slice(), delta: Math.round(anchor.deltas[0] * 100) / 100, applied, mode: applied === null ? 'pixel' : applied === anchor.ids[0] ? 'anchor' : 'successor' }
    : { ids: [], delta: 0, applied: null, mode: 'pixel' };
  return applied;
}

export function vRender(el, rows, opts = {}) {
  const anchor = opts.keepScroll && V.on && V.slots.length ? vCaptureAnchor() : null;
  V.on = true;
  el.classList.add('virtual');
  let body = vBodyEl();
  if (!body) {
    body = document.createElement('div');
    body.id = 'list-vbody';
    el.innerHTML = '';
    el.appendChild(body);
  }
  vCalibrate(body);
  vBuildSlots(rows);
  vComputeLayout();
  body.style.height = `${Math.ceil(V.totalH)}px`;
  if (!opts.keepScroll && !opts.keepLimit) {
    window.scrollTo(0, 0);
  } else if (opts.keepScroll) {
    vApplyAnchor(anchor);
  }
  V.start = -1;
  V.end = -1;
  vPaint(true);
}

export function vDetail(id, open, item) {
  V.hOver.delete(id);
  if (open) V.detailH.delete(id);
  const row = document.querySelector(`#list .row[data-id="${CSS.escape(id)}"]`);
  const wrap = row && row.closest('.vslot');
  if (wrap) {
    if (open) {
      const x = item || S.list.find((y) => y.id === id);
      if (x) {
        wrap.insertAdjacentHTML('beforeend', `<div class="row-detail" data-for="${escapeAttr(id)}">${_callbacks.detailHtml(x)}</div>`);
        _callbacks.hydrateCardEncounters(x);
      }
    } else {
      const det = wrap.querySelector(`.row-detail[data-for="${CSS.escape(id)}"]`);
      if (det) det.remove();
    }
  }
  vRelayout();
}
