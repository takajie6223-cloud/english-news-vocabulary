// Dynamic site registration, all-sites toggle, sidepanel opening, Alt+R review delivery, and context menus
import { getSettings, saveSettings, withLock } from '../lib/storage.js';

export function isContentScriptSender(sender) {
  try {
    return !!sender && !!sender.tab && typeof sender.url === 'string' &&
      sender.url.indexOf('chrome-extension://') !== 0;
  } catch (_) {
    return false;
  }
}

export function isOurExtensionPage(sender) {
  try {
    return !!sender && typeof sender.url === 'string' &&
      sender.url.indexOf('chrome-extension://' + chrome.runtime.id + '/') === 0;
  } catch (_) {
    return false;
  }
}

export function isTrustedAdminSender(sender) {
  if (sender === undefined) return true;
  return isOurExtensionPage(sender);
}

const USER_SITES_KEY = 'rvUserSites';
const DISABLED_SITES_KEY = 'rvDisabledSites';
const ALL_SITES_SCRIPT_ID = 'rv_all_sites';
const RV_REVIEW_MODE_RETRY_MAX = 20;
const RV_REVIEW_MODE_RETRY_MS = 300;

let _builtinHostsCache = null;

function getBuiltinHosts() {
  if (_builtinHostsCache) return _builtinHostsCache;
  const exact = new Set();
  const suffixes = new Set();
  try {
    const mf = chrome.runtime && typeof chrome.runtime.getManifest === 'function' ? chrome.runtime.getManifest() : null;
    const csList = (mf && Array.isArray(mf.content_scripts)) ? mf.content_scripts : [];
    for (const cs of csList) {
      for (const p of (cs && Array.isArray(cs.matches) ? cs.matches : [])) {
        const m = /^(?:\*|https?):\/\/([^/]+)\//.exec(String(p || ''));
        if (!m) continue;
        const host = m[1].toLowerCase();
        if (host.startsWith('*.')) suffixes.add(host.slice(2));
        else if (host !== '*') exact.add(host);
      }
    }
  } catch (_) {}
  _builtinHostsCache = { exact, suffixes };
  return _builtinHostsCache;
}

export function isBuiltinSiteUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const hn = u.hostname.toLowerCase();
    const { exact, suffixes } = getBuiltinHosts();
    if (exact.has(hn) || suffixes.has(hn)) return true;
    let idx = hn.indexOf('.');
    while (idx > 0) {
      const parent = hn.slice(idx + 1);
      if (suffixes.has(parent)) return true;
      idx = hn.indexOf('.', idx + 1);
    }
    return false;
  } catch (_) {
    return false;
  }
}

export async function rvGetDisabledSites() {
  try {
    const data = await chrome.storage.sync.get(DISABLED_SITES_KEY);
    return Array.isArray(data[DISABLED_SITES_KEY]) ? data[DISABLED_SITES_KEY].filter((x) => typeof x === 'string' && x) : [];
  } catch (_) {
    return [];
  }
}

export async function rvSaveDisabledSites(list) {
  await chrome.storage.sync.set({ [DISABLED_SITES_KEY]: list });
}

export async function rvBroadcastSiteGate(origin, enabled) {
  try {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') return;
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id == null || !t.url) continue;
      let tabOrigin = '';
      try { tabOrigin = new URL(t.url).origin; } catch (_) {}
      if (tabOrigin !== origin) continue;
      chrome.tabs.sendMessage(t.id, { type: 'SITE_GATE_UPDATED', origin, enabled: !!enabled }).catch(() => {});
    }
  } catch (_) {}
}

export async function rvSetSiteDisabled(origin, disabled) {
  return withLock('disabledSites', async function () {
    const clean = String(origin || '').trim();
    if (!/^https?:\/\/[^/]+$/i.test(clean)) return [];
    const list = await rvGetDisabledSites();
    const has = list.includes(clean);
    let next = list;
    if (disabled && !has) {
      next = [...list, clean];
      await rvSaveDisabledSites(next);
    } else if (!disabled && has) {
      next = list.filter((x) => x !== clean);
      await rvSaveDisabledSites(next);
    }
    await rvBroadcastSiteGate(clean, !disabled);
    return next;
  });
}

export function rvSiteId(origin) {
  let hex = '';
  const s = String(origin || '');
  for (let i = 0; i < s.length; i++) {
    hex += s.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return 'rv_' + hex;
}

export function rvOriginFromInfo(info) {
  try {
    const u = new URL(info.pageUrl || '');
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch (_) {
    return null;
  }
}

export async function rvGetUserSites() {
  try {
    const data = await chrome.storage.sync.get(USER_SITES_KEY);
    return Array.isArray(data[USER_SITES_KEY]) ? data[USER_SITES_KEY] : [];
  } catch (_) {
    return [];
  }
}

export async function rvSaveUserSites(list) {
  await chrome.storage.sync.set({ [USER_SITES_KEY]: list });
}

export function pdfViewerUrl(u) {
  return chrome.runtime.getURL('src/pdf/viewer.html') + '?url=' + encodeURIComponent(u);
}

export async function openSidePanel(tab) {
  try {
    if (chrome.sidePanel && chrome.sidePanel.open) {
      let t = tab;
      if (!t) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        t = tabs[0];
      }
      if (t && t.windowId != null) {
        await chrome.sidePanel.open({ windowId: t.windowId });
        return;
      }
    }
  } catch (_) {}
  chrome.tabs.create({ url: chrome.runtime.getURL('src/sidepanel/sidepanel.html') });
}

export function rvSetReviewPending(gen) {
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ rvReviewPending: gen }).catch(() => {});
    }
  } catch (_) {}
}

export function rvClearReviewPending() {
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove('rvReviewPending').catch(() => {});
    }
  } catch (_) {}
}

export function rvSendReviewModeWithRetry(gen, attempt = 0) {
  chrome.runtime.sendMessage({ type: 'REVIEW_MODE', gen }).then(() => {
    rvClearReviewPending();
  }).catch(() => {
    if (attempt < RV_REVIEW_MODE_RETRY_MAX) {
      setTimeout(() => rvSendReviewModeWithRetry(gen, attempt + 1), RV_REVIEW_MODE_RETRY_MS);
    }
  });
}

export async function rvSyncAllSites() {
  return withLock('allSites', async function () {
    try {
      if (!chrome.scripting || !chrome.scripting.getRegisteredContentScripts) return;
      const settings = await getSettings();
      const registered = await chrome.scripting.getRegisteredContentScripts();
      const has = registered.some((s) => s.id === ALL_SITES_SCRIPT_ID);
      if (settings.allSites && !has) {
        let excludeMatches = [];
        try {
          const mf = chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest();
          const cs = mf && Array.isArray(mf.content_scripts) ? mf.content_scripts[0] : null;
          if (cs && Array.isArray(cs.matches)) excludeMatches = cs.matches;
        } catch (_) {}
        await chrome.scripting.registerContentScripts([{
          id: ALL_SITES_SCRIPT_ID,
          matches: ['http://*/*', 'https://*/*'],
          ...(excludeMatches.length ? { excludeMatches } : {}),
          js: ['dist/content.js'],
          css: ['src/content/content.css'],
          runAt: 'document_idle',
          persistAcrossSessions: true,
          allFrames: false,
        }]);
      } else if (!settings.allSites && has) {
        await chrome.scripting.unregisterContentScripts({ ids: [ALL_SITES_SCRIPT_ID] });
      }
    } catch (_) {}
  });
}

export async function rvInjectIntoTabs(origin) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id == null) continue;
      let tabOrigin = '';
      try { tabOrigin = new URL(t.url || '').origin; } catch (_) {}
      if (!tabOrigin || tabOrigin !== origin) continue;
      let alreadyLoaded = false;
      try {
        const probe = await chrome.scripting.executeScript({
          target: { tabId: t.id },
          func: function () { return !!(window.__rvHost || window.__rvLoaded); },
        });
        alreadyLoaded = !!(probe && probe[0] && probe[0].result);
      } catch (_) {}
      if (alreadyLoaded) continue;
      try {
        if (chrome.scripting.insertCSS) {
          await chrome.scripting.insertCSS({
            target: { tabId: t.id, allFrames: false },
            files: ['src/content/content.css'],
          });
        }
      } catch (_) {}
      try {
        await chrome.scripting.executeScript({
          target: { tabId: t.id, allFrames: false },
          files: ['dist/content.js'],
        });
      } catch (_) {}
    }
  } catch (_) {}
}

export async function rvRegisterSite(origin, pattern) {
  return withLock('userSites', async function () {
    const id = rvSiteId(origin);
    try {
      await chrome.scripting.registerContentScripts([{
        id,
        matches: [pattern],
        js: ['dist/content.js'],
        css: ['src/content/content.css'],
        runAt: 'document_idle',
        persistAcrossSessions: true,
        allFrames: false,
      }]);
    } catch (e) {
      if (!/duplicate|already/i.test(String((e && e.message) || e))) throw e;
    }
    const list = await rvGetUserSites();
    if (!list.some((x) => x.origin === origin)) {
      list.push({ origin, pattern, id, ts: Date.now() });
      await rvSaveUserSites(list);
    }
    await rvSetSiteDisabled(origin, false);
  });
}

export async function rvRemoveSite(origin) {
  return withLock('userSites', async function () {
    const list = await rvGetUserSites();
    const entry = list.find((x) => x.origin === origin);
    if (!entry) return false;
    try { await chrome.scripting.unregisterContentScripts({ ids: [entry.id] }); } catch (_) {}
    try { await chrome.permissions.remove({ origins: [entry.pattern] }); } catch (_) {}
    await rvSaveUserSites(list.filter((x) => x.origin !== origin));
    await rvBroadcastSiteGate(origin, false);
    return true;
  });
}

export function initContextMenus() {
  try {
    if (chrome.runtime && chrome.runtime.onInstalled) {
      chrome.runtime.onInstalled.addListener((details) => {
        try { rvSyncAllSites(); } catch (_) {}
        try {
          if (chrome.contextMenus && chrome.contextMenus.removeAll) {
            chrome.contextMenus.removeAll(() => {
              chrome.contextMenus.create({ id: 'rv-root', title: '新闻取词生词本', contexts: ['page', 'selection', 'editable'] });
              chrome.contextMenus.create({
                id: 'rv-speak-selection', parentId: 'rv-root', title: '🔊 朗读选中英文',
                contexts: ['selection'],
              });
              chrome.contextMenus.create({
                id: 'rv-open-reader', parentId: 'rv-root', title: '📖 纯净精读当前页',
                contexts: ['page'],
                documentUrlPatterns: ['http://*/*', 'https://*/*'],
              });
              chrome.contextMenus.create({
                id: 'rv-site-enable', parentId: 'rv-root', title: '在本站启用（英文划词翻译）',
                contexts: ['page', 'selection', 'editable'],
                documentUrlPatterns: ['http://*/*', 'https://*/*'],
              });
              chrome.contextMenus.create({
                id: 'rv-site-disable', parentId: 'rv-root', title: '在本站停用',
                contexts: ['page', 'selection', 'editable'],
                documentUrlPatterns: ['http://*/*', 'https://*/*'],
              });
              const PDF_URL_PATTERNS = ['*://*/*.pdf', '*://*/*.pdf?*'];
              chrome.contextMenus.create({
                id: 'rv-open-pdf-link', title: '在阅读器中打开此 PDF',
                contexts: ['link'],
                targetUrlPatterns: PDF_URL_PATTERNS,
              });
              chrome.contextMenus.create({
                id: 'rv-open-pdf-page', title: '在阅读器中打开当前 PDF',
                contexts: ['page'],
                documentUrlPatterns: PDF_URL_PATTERNS,
              });
            });
          }
        } catch (_) {}
        try {
          if (details && details.reason === 'install') {
            chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html') });
          }
        } catch (_) {}
      });
    }
    if (chrome.contextMenus && chrome.contextMenus.onClicked) {
      chrome.contextMenus.onClicked.addListener((info, tab) => {
        try {
          if (info.menuItemId === 'rv-speak-selection') {
            if (tab && tab.id != null) {
              chrome.tabs.sendMessage(tab.id, {
                type: 'CMD_SPEAK_SELECTION',
                text: String(info.selectionText || '').trim(),
              }).catch(() => {});
            }
          } else if (info.menuItemId === 'rv-open-reader') {
            if (tab && tab.id != null) {
              chrome.tabs.sendMessage(tab.id, { type: 'CMD_READER_TOGGLE' }).catch(() => {});
            }
          } else if (info.menuItemId === 'rv-site-enable') {
            const origin = rvOriginFromInfo(info);
            if (!origin) return;
            rvSetSiteDisabled(origin, false).catch(() => {});
            if (isBuiltinSiteUrl(info.pageUrl || (origin + '/'))) {
              rvInjectIntoTabs(origin).catch(() => {});
              return;
            }
            chrome.permissions.request({ origins: [origin + '/*'] })
              .then((granted) => {
                if (!granted) return;
                return rvRegisterSite(origin, origin + '/*').then(() => rvInjectIntoTabs(origin));
              })
              .catch(() => {});
          } else if (info.menuItemId === 'rv-site-disable') {
            const origin = rvOriginFromInfo(info);
            if (!origin) return;
            if (isBuiltinSiteUrl(info.pageUrl || (origin + '/'))) {
              rvSetSiteDisabled(origin, true).catch(() => {});
            } else {
              rvRemoveSite(origin).catch(() => {});
            }
          } else if (info.menuItemId === 'rv-open-pdf-link' && info.linkUrl) {
            chrome.tabs.create({ url: pdfViewerUrl(info.linkUrl) });
          } else if (info.menuItemId === 'rv-open-pdf-page') {
            const pdfUrl = info.pageUrl || (tab && tab.url) || '';
            if (/\.pdf($|\?)/i.test(pdfUrl)) chrome.tabs.create({ url: pdfViewerUrl(pdfUrl) });
          }
        } catch (_) {}
      });
    }
  } catch (_) {}
}

export async function handleCheckSite(msg, sender, liveCapCoordinator) {
  await liveCapCoordinator.restoreLiveCapSession();
  const sess = liveCapCoordinator.getSession();
  if (sender && sender.tab && sess.active && sender.tab.id === sess.tabId) {
    return { ok: true, enabled: true };
  }
  const settings = await getSettings();
  const url = String((msg && msg.url) || '');
  let enabled = false;
  let disabled = false;
  try {
    const u = new URL(url);
    if (u.protocol === 'chrome-extension:' && url.indexOf(chrome.runtime.getURL('')) === 0) {
      enabled = true;
    } else if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      enabled = false;
    } else {
      const disabledSites = await rvGetDisabledSites();
      if (disabledSites.includes(u.origin)) {
        disabled = true;
        enabled = false;
      } else if (settings.allSites || isBuiltinSiteUrl(url)) {
        enabled = true;
      } else {
        const sites = await rvGetUserSites();
        enabled = sites.some((s) => u.origin === s.origin);
      }
    }
  } catch (_) {}
  return { ok: true, enabled, disabled };
}

export async function handleGetSiteStatus(msg, sender) {
  if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
  let url = String((msg && msg.url) || '');
  if (!url && chrome.tabs && typeof chrome.tabs.query === 'function') {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs && tabs[0] && tabs[0].url) url = tabs[0].url;
    } catch (_) {}
  }
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: true, supported: false, origin: '', host: '', mode: 'unsupported', enabled: false };
    }
    const origin = u.origin;
    const host = u.hostname;
    const [settings, userSites, disabledSites] = await Promise.all([
      getSettings(),
      rvGetUserSites(),
      rvGetDisabledSites(),
    ]);
    const builtin = isBuiltinSiteUrl(url);
    const inUserSites = userSites.some((s) => s.origin === origin);
    const disabled = disabledSites.includes(origin);
    const allSites = !!settings.allSites;
    let mode = 'off';
    if (disabled) mode = 'disabled';
    else if (builtin) mode = 'builtin';
    else if (inUserSites) mode = 'user';
    else if (allSites) mode = 'allSites';
    const enabled = !disabled && (builtin || inUserSites || allSites);
    return { ok: true, supported: true, origin, host, builtin, inUserSites, allSites, disabled, mode, enabled };
  } catch (_) {
    return { ok: true, supported: false, origin: '', host: '', mode: 'unsupported', enabled: false };
  }
}

export async function handleGetActiveArticle(sender) {
  if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = Array.isArray(tabs) ? tabs[0] : null;
    const url = tab && typeof tab.url === 'string' && /^https?:/i.test(tab.url) ? tab.url : '';
    if (!url && tab && typeof tab.url === 'string') {
      const extPrefix = chrome.runtime.getURL('');
      if (tab.url.startsWith(extPrefix) &&
          /^src\/(pdf|epub)\/viewer\.html(\?|$)/.test(tab.url.slice(extPrefix.length))) {
        return { ok: true, url: '', title: String(tab.title || ''), host: '' };
      }
    }
    if (!url) return { ok: false, error: '当前标签页不可读（未授权或非 http/https 页面）' };
    let host = '';
    try { host = new URL(url).hostname; } catch (_) {}
    return { ok: true, url, title: String((tab && tab.title) || ''), host };
  } catch (e) {
    return { ok: false, error: '读取活动标签页失败：' + ((e && e.message) || e) };
  }
}

export async function handleRequestTwitchSite(sender) {
  if (!isOurExtensionPage(sender) && !isContentScriptSender(sender)) {
    return { ok: false, error: 'forbidden' };
  }
  const origin = 'https://www.twitch.tv';
  const pattern = 'https://www.twitch.tv/*';
  if (isBuiltinSiteUrl(origin + '/')) {
    await rvSetSiteDisabled(origin, false);
    await rvInjectIntoTabs(origin);
    return { ok: true, builtin: true, list: await rvGetUserSites() };
  }
  let granted = false;
  try {
    if (chrome.permissions && typeof chrome.permissions.contains === 'function') {
      granted = await chrome.permissions.contains({ origins: [pattern] });
      if (!granted) {
        granted = await chrome.permissions.contains({ origins: ['https://*.twitch.tv/*'] });
      }
    }
  } catch (_) {}
  if (!granted) {
    return { ok: false, needsPermission: true, origin, pattern: 'https://*.twitch.tv/*' };
  }
  await rvRegisterSite(origin, pattern);
  await rvInjectIntoTabs(origin);
  return { ok: true, list: await rvGetUserSites() };
}

export async function handleInjectYtMainHook(sender) {
  if (!sender || !sender.tab || sender.tab.id == null) {
    return { ok: false, error: 'missing tab' };
  }
  const tabUrl = String((sender.tab && sender.tab.url) || sender.url || '');
  try {
    const u = new URL(tabUrl);
    if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(u.hostname)) {
      return { ok: false, error: 'not youtube' };
    }
  } catch (_) {
    return { ok: false, error: 'invalid url' };
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return { ok: false, error: 'scripting unavailable' };
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      files: ['src/content/yt-main-hook.js'],
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
