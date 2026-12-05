// MV3 Service Worker entrypoint (ES Module): routes messages and wires Chrome listeners
import * as storageApi from '../lib/storage.js';
import {
  DEFAULT_SETTINGS,
  toContentSettings,
  safeHttpUrl,
  isValidLlmBaseUrl,
  getSettings,
  saveSettings,
  getVocab,
  saveVocab,
  normalizeWord,
  findWord,
  withVocabLock,
} from '../lib/storage.js';
import { applyReview } from '../lib/srs.js';
import { linkMediaToCard, idbGet, idbPut, hasIndexedDB } from '../lib/idb.js';
import {
  ADAPTER_TYPES,
  createSyncAdapter,
  encryptEnvelope,
  decryptEnvelope,
  computeChecksum,
} from '../lib/sync-adapters.js';

import { createDictEngine, meaningEqualsWord } from './dict-engine.js';
import { createTranslateEngine, capped } from './translate-llm.js';
import {
  isContentScriptSender,
  isOurExtensionPage,
  isTrustedAdminSender,
  rvGetUserSites,
  rvGetDisabledSites,
  rvSetSiteDisabled,
  rvRegisterSite,
  rvRemoveSite,
  rvInjectIntoTabs,
  rvSyncAllSites,
  openSidePanel,
  rvSetReviewPending,
  rvSendReviewModeWithRetry,
  initContextMenus,
  handleCheckSite,
  handleGetSiteStatus,
  handleGetActiveArticle,
  handleRequestTwitchSite,
  handleInjectYtMainHook,
} from './site-injection.js';
import { createLiveCapCoordinator } from './livecap-coordinator.js';
import {
  synthesizeEdgeTts,
  prefetchEdgeTts,
  getEdgeTtsStats,
  resolveEdgeVoice,
  EDGE_VOICES,
} from './edge-tts.js';
import { handleAnkiTest, handleAnkiPush } from './anki-sync.js';
import {
  computeDueSummary,
  syncReminderAlarm,
  recordLookupHistory,
  initAlarmsAndBadge,
} from './alarms-badge.js';

try { self.addEventListener('error', function () {}); } catch (_) {}
try { self.addEventListener('unhandledrejection', function () {}); } catch (_) {}

// Factory instances isolated per service-worker.js module evaluation (keeps dynamic ?case= tests isolated)
let translateEngine;
const dictEngine = createDictEngine({
  getTranslateWord: () => translateEngine.translateWord,
  getCanLLM: () => translateEngine.canLLM,
  getLlmEnrichWord: () => translateEngine.llmEnrichWord,
});
translateEngine = createTranslateEngine({ dict: dictEngine });
const liveCap = createLiveCapCoordinator();

// Settings memory cache (auto-invalidated on chrome.storage.onChanged; bypassed in stubs lacking onChanged)
let _settingsCache = null;
let _settingsCacheInflight = null;
let _settingsCacheActive = false;
try {
  if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    _settingsCacheActive = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if ((area === 'sync' && changes && 'settings' in changes) ||
          (area === 'local' && changes && 'secrets' in changes)) {
        _settingsCache = null;
      }
    });
  }
} catch (_) {}

async function getSettingsCached() {
  if (!_settingsCacheActive) return getSettings();
  if (_settingsCache) return _settingsCache;
  if (_settingsCacheInflight) return _settingsCacheInflight;
  _settingsCacheInflight = getSettings().then((s) => {
    _settingsCache = s;
    return s;
  }).finally(() => {
    _settingsCacheInflight = null;
  });
  return _settingsCacheInflight;
}

function invalidateSettingsCache() {
  _settingsCache = null;
}

function broadcastCardUpdated(action, card, cardId) {
  try {
    if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      const p = chrome.runtime.sendMessage({
        type: 'CARD_UPDATED',
        action,
        ...(card ? { card } : {}),
        ...(cardId ? { cardId } : {}),
        ...(action === 'delete' && cardId ? { deletedId: cardId } : {}),
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) {}
}

async function handle(msg, sender) {
  switch (msg && msg.type) {
    case 'GET_DIAG': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      return {
        ok: true,
        online: !!navigator.onLine,
        dicts: dictEngine.getDictSizes(),
        caches: {
          ...translateEngine.getCacheSizes(),
          enriched: dictEngine.getEnrichedSize(),
        },
        tts: getEdgeTtsStats(),
      };
    }

    case 'GET_SETTINGS': {
      const settings = await getSettingsCached();
      if (!isOurExtensionPage(sender)) {
        return { ok: true, settings: toContentSettings(settings) };
      }
      return { ok: true, settings };
    }

    case 'SAVE_SETTINGS': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const rawPatch = msg.patch || {};
      const patch = {};
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (Object.prototype.hasOwnProperty.call(rawPatch, k)) patch[k] = rawPatch[k];
      }
      if (patch.llmBaseUrl != null && !isValidLlmBaseUrl(patch.llmBaseUrl)) {
        return { ok: false, error: 'llmBaseUrl 必须是 https:// 或本机 http://127.0.0.1 / localhost 地址' };
      }
      if (patch.liveCapWhisperUrl != null && !isValidLlmBaseUrl(patch.liveCapWhisperUrl)) {
        return { ok: false, error: 'liveCapWhisperUrl 必须是 https:// 或本机 http://127.0.0.1 / localhost 地址' };
      }
      const saved = await saveSettings(patch);
      if (_settingsCacheActive) _settingsCache = saved;
      if ('allSites' in patch) await rvSyncAllSites();
      if ('reviewReminder' in patch || 'reminderHour' in patch) await syncReminderAlarm(saved);
      return { ok: true, settings: saved };
    }

    case 'SYNC_REMINDER_ALARM': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      invalidateSettingsCache();
      await syncReminderAlarm(await getSettingsCached());
      return { ok: true };
    }

    case 'LOOKUP': {
      const res = await dictEngine.lookupFlow(msg);
      if (res && res.meaning && !res.error) {
        let persistHist = false;
        try { persistHist = (await getSettingsCached()).lookupHistoryPersist === true; } catch (_) {}
        await recordLookupHistory(normalizeWord(msg.word), persistHist);
      }
      return res;
    }

    case 'LOOKUP_PHRASE_CANDIDATES':
      return dictEngine.lookupPhraseCandidates(msg && msg.candidates);

    case 'TRANSLATE_SENTENCE': {
      const settings = await getSettingsCached();
      const tabId = sender && sender.tab && sender.tab.id;
      return translateEngine.translateSentence(msg.text || '', settings, msg.context, msg.domain, msg.glossary, { tabId });
    }

    case 'TRANSLATE_BATCH': {
      const settings = await getSettingsCached();
      const tabId = sender && sender.tab && sender.tab.id;
      return translateEngine.translateBatch(msg.texts, settings, {
        domain: msg.domain,
        context: msg.context,
        glossary: msg.glossary,
        tabId,
      });
    }

    case 'SAVE_WORD': {
      const entry = Object.assign({}, msg.entry || {});
      const sourceType = String(msg.sourceType || entry.sourceType || '').trim();
      const senseKey = String(msg.senseKey || entry.senseKey || '').trim();
      const meta = (msg.meta && typeof msg.meta === 'object')
        ? msg.meta
        : ((entry.meta && typeof entry.meta === 'object') ? entry.meta : {});
      const snippet = String(msg.snippet || entry.snippet || entry.sentence || '').slice(0, 1000);
      const translation = String(msg.translation || entry.translation || entry.meaning || '').slice(0, 500);
      if (sourceType && !entry.sourceType) entry.sourceType = sourceType;
      if (senseKey && !entry.senseKey) entry.senseKey = senseKey;

      const r = await dictEngine.upsertWord(entry);
      if (r && r.item && r.item.id) {
        const enc = {
          encounterId: String(meta.encounterId || ('enc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7))),
          cardId: r.item.id,
          sourceType: sourceType || (entry.url ? 'article' : 'manual'),
          url: safeHttpUrl(entry.url) || '',
          title: String(entry.title || '').slice(0, 300),
          snippet,
          translation,
          senseKey,
          capturedAt: Date.now(),
          meta,
        };
        try {
          if (typeof storageApi.upsertEncounter === 'function') {
            await storageApi.upsertEncounter(r.item.id, enc);
          } else {
            await idbPut('encounters', enc);
          }
        } catch (_) {}
        const clipId = String((meta && (meta.audioClipId || meta.utteranceId)) || entry.audioClipId || msg.audioClipId || '').trim();
        if (clipId) {
          try { await linkMediaToCard(clipId, r.item.id); } catch (_) {}
        }
        broadcastCardUpdated('save', r.item, r.item.id);
      }
      try {
        const settings = await getSettingsCached();
        dictEngine.enrichIfThin(entry.word, entry.sentence, settings);
      } catch (_) {}
      return { ok: true, created: r.created, item: r.item };
    }

    case 'REPORT_DICT_ERROR':
      return dictEngine.reportDictError(msg.entry);

    case 'GET_DICT_ERROR_QUEUE':
      return dictEngine.getDictErrorQueue();

    case 'CLEAR_DICT_ERROR_QUEUE':
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      return dictEngine.clearDictErrorQueue();

    case 'EXPORT_ANKI_DATA':
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      return dictEngine.exportAnkiData();

    case 'GET_WORD_EXTRAS':
      return dictEngine.getWordExtras(msg.word);

    case 'GET_INFLECTIONS':
      return dictEngine.getInflections(msg.words);

    case 'GET_COMMON_SENSES':
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      return dictEngine.getCommonSenses(msg.words);

    case 'LLM_SYNTAX_BREAKDOWN': {
      const settings = await getSettingsCached();
      if (!translateEngine.canLLM(settings)) return { ok: false, error: '未启用模型或缺少 API Key（设置页可配置）' };
      const text = String(msg.text || '').trim().slice(0, 1200);
      if (!text) return { ok: false, error: '参数不足' };
      const domain = String(msg.domain || 'news').slice(0, 24);
      const ck = 'syntax|' + domain + '|' + text.slice(0, 200);
      await translateEngine.waitCacheRestore();
      const hit = translateEngine.ctxGet(ck);
      if (hit) return { ok: true, breakdown: hit, cached: true };
      try {
        const breakdown = await translateEngine.llmSyntaxBreakdown(text, settings, domain);
        translateEngine.ctxSet(ck, breakdown);
        return { ok: true, breakdown, cached: false };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'FETCH_LLM_MODELS': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const baseUrl = String(msg.llmBaseUrl || '').trim().replace(/\/$/, '');
      if (!baseUrl || !isValidLlmBaseUrl(baseUrl)) {
        return { ok: false, error: 'Base URL 须为 https，或本机 http://127.0.0.1' };
      }
      try {
        const headers = { Accept: 'application/json' };
        if (msg.llmApiKey) headers.Authorization = 'Bearer ' + msg.llmApiKey;
        const r = await capped((signal) => fetch(baseUrl + '/models', { headers, ...(signal ? { signal } : {}) }), 10000);
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        const data = await r.json();
        const rawList = Array.isArray(data && data.data) ? data.data : (Array.isArray(data && data.models) ? data.models : []);
        const models = rawList
          .map((x) => (typeof x === 'string' ? x : (x && (x.id || x.name || x.model))))
          .filter(Boolean)
          .slice(0, 100);
        return { ok: true, models };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'LLM_EXPLAIN': {
      const settings1 = await getSettingsCached();
      if (!translateEngine.canLLM(settings1)) return { ok: false, error: '未启用本机模型（设置页可开启）' };
      const word1 = normalizeWord(msg.word);
      const sentence1 = String(msg.sentence || '').slice(0, 300);
      if (!word1) return { ok: false, error: '参数不足' };
      const domain1 = String(msg.domain || 'news').slice(0, 24);
      const ck1 = 'explain|' + domain1 + '|' + word1 + '|' + sentence1.slice(0, 80);
      await translateEngine.waitCacheRestore();
      const hit1 = translateEngine.ctxGet(ck1);
      if (hit1) return { ok: true, ...hit1 };
      try {
        const out1 = await capped(() => translateEngine.llmExplain(word1, sentence1 || word1, settings1, domain1), 20000);
        if (!out1 || !out1.meaning || meaningEqualsWord(out1.meaning, word1)) {
          return { ok: false, error: '模型未返回有效释义' };
        }
        const val1 = { meaning: String(out1.meaning).slice(0, 120), pos: String(out1.pos || '').slice(0, 20), defEn: String(out1.defEn || '').slice(0, 200) };
        translateEngine.ctxSet(ck1, val1);
        await dictEngine.rememberWord(word1, val1);
        return { ok: true, ...val1 };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'CONTEXT_SENSE': {
      const settings = await getSettingsCached();
      if (!translateEngine.canLLM(settings)) return { ok: false, error: 'LLM 未启用' };
      const word = normalizeWord(msg.word);
      const sentence = String(msg.sentence || '').trim();
      const senses = Array.isArray(msg.senses) ? msg.senses : [];
      if (!word || !sentence || senses.length < 2) return { ok: false, error: '参数不足' };
      const ck = word + '|' + sentence.slice(0, 100);
      await translateEngine.waitCacheRestore();
      const hit = translateEngine.ctxGet(ck);
      if (hit) return { ok: true, meaning: hit.meaning, idx: hit.idx };
      try {
        const out = await capped((signal) => translateEngine.llmContextSense(word, sentence, senses, settings, signal), 6000);
        translateEngine.ctxSet(ck, out);
        return { ok: true, meaning: out.meaning, idx: out.idx };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'FIND_WORD': {
      const item = await findWord(msg.word);
      return { ok: true, found: !!item, item };
    }

    case 'GET_VOCAB':
      return { ok: true, list: await getVocab() };

    case 'REVIEW_GRADE': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const grade = ['again', 'hard', 'good', 'easy'].includes(msg.grade) ? msg.grade : 'good';
      return withVocabLock(async function () {
        const st3 = await getSettingsCached();
        const reviewOpts = { desiredRetention: st3.desiredRetention };
        if (hasIndexedDB() && typeof storageApi.patchCard === 'function') {
          let card = null;
          try {
            card = typeof storageApi.getCardById === 'function'
              ? await storageApi.getCardById(msg.id)
              : await idbGet('cards', msg.id);
          } catch (_) {}
          if (!card) {
            const list = await getVocab();
            card = list.find((x) => x.id === msg.id) || null;
          }
          if (!card) return { ok: false, error: 'not found' };
          const updated = applyReview(card, grade, undefined, st3.fsrsIntervalScale, reviewOpts);
          await storageApi.patchCard(updated.id, updated);
          broadcastCardUpdated('grade', updated, updated.id);
          return { ok: true, item: updated };
        }
        const list = await getVocab();
        const idx = list.findIndex((x) => x.id === msg.id);
        if (idx < 0) return { ok: false, error: 'not found' };
        const updated = applyReview(list[idx], grade, undefined, st3.fsrsIntervalScale, reviewOpts);
        list[idx] = updated;
        await saveVocab(list);
        broadcastCardUpdated('grade', updated, updated.id);
        return { ok: true, item: updated, list };
      });
    }

    case 'UPDATE_CARD':
    case 'MARK_WORD_MASTERED': {
      const isAdmin = isTrustedAdminSender(sender);
      const isContent = isContentScriptSender(sender);
      if (!isAdmin && !isContent) return { ok: false, error: 'forbidden' };
      return withVocabLock(async function () {
        const rawPatch = msg.type === 'MARK_WORD_MASTERED'
          ? { graduated: msg.graduated !== false, stage: msg.graduated === false ? 0 : 4, updatedAt: Date.now() }
          : (msg.patch && typeof msg.patch === 'object' ? msg.patch : {});
        const safePatch = {};
        const CONTENT_ALLOWED = new Set(['graduated', 'stage', 'dueAt', 'updatedAt']);
        for (const [k, v] of Object.entries(rawPatch)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'id') continue;
          if (!isAdmin && !CONTENT_ALLOWED.has(k)) continue;
          safePatch[k] = v;
        }
        safePatch.updatedAt = Date.now();
        let targetCard = null;
        if (hasIndexedDB() && typeof storageApi.patchCard === 'function') {
          if (msg.id) {
            try {
              targetCard = typeof storageApi.getCardById === 'function'
                ? await storageApi.getCardById(msg.id)
                : await idbGet('cards', msg.id);
            } catch (_) {}
          }
          if (!targetCard && msg.word) {
            targetCard = typeof storageApi.findWordOrLemma === 'function'
              ? await storageApi.findWordOrLemma(msg.word, msg.lemma || '')
              : await findWord(msg.word);
          }
          if (!targetCard) return { ok: false, error: 'not found' };
          const updated = { ...targetCard, ...safePatch };
          await storageApi.patchCard(updated.id, updated);
          broadcastCardUpdated('update', updated, updated.id);
          return { ok: true, item: updated };
        }
        const list = await getVocab();
        const normTarget = msg.word ? normalizeWord(msg.word) : '';
        const normLemma = msg.lemma ? normalizeWord(msg.lemma) : '';
        let idx = msg.id ? list.findIndex((x) => x.id === msg.id) : -1;
        if (idx < 0 && normTarget) {
          idx = list.findIndex((x) => normalizeWord(x.word) === normTarget);
        }
        if (idx < 0 && normLemma) {
          idx = list.findIndex((x) => normalizeWord(x.word) === normLemma);
        }
        if (idx < 0 && normTarget) {
          idx = list.findIndex((x) => Array.isArray(x.forms) && x.forms.some((f) => normalizeWord(f) === normTarget));
        }
        if (idx < 0) return { ok: false, error: 'not found' };
        const updated = { ...list[idx], ...safePatch };
        list[idx] = updated;
        await saveVocab(list);
        broadcastCardUpdated('update', updated, updated.id);
        return { ok: true, item: updated };
      });
    }

    case 'DELETE_WORD':
    case 'REMOVE_WORD': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      return withVocabLock(async function () {
        const list = (await getVocab()).filter((x) => x.id !== msg.id);
        if (hasIndexedDB() && typeof storageApi.deleteCard === 'function') {
          await storageApi.deleteCard(msg.id);
        } else {
          await saveVocab(list);
        }
        broadcastCardUpdated('delete', null, msg.id);
        return { ok: true, list };
      });
    }

    case 'GET_TODAY_COUNT': {
      const list = await getVocab();
      const settings = await getSettingsCached();
      const sum = computeDueSummary(list, settings);
      return { ok: true, count: sum.count, due: sum.due, dueQueueCount: sum.dueQueueCount, total: sum.total };
    }

    case 'GET_DUE_SUMMARY': {
      const list = await getVocab();
      const settings = await getSettingsCached();
      return { ok: true, ...computeDueSummary(list, settings) };
    }

    case 'GET_USER_SITES': {
      const list = await rvGetUserSites();
      const disabled = await rvGetDisabledSites();
      let registered = [];
      try {
        const reg = await chrome.scripting.getRegisteredContentScripts();
        registered = reg.map((x) => x.id);
      } catch (_) {}
      return { ok: true, list, disabled, registered };
    }

    case 'GET_SITE_STATUS':
      return handleGetSiteStatus(msg, sender);

    case 'SET_SITE_DISABLED': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      if (!/^https?:\/\/[^/]+$/i.test(origin)) return { ok: false, error: 'origin 不合法' };
      const disabled = !!msg.disabled;
      const list = await rvSetSiteDisabled(origin, disabled);
      if (!disabled) await rvInjectIntoTabs(origin);
      return { ok: true, origin, disabled, list };
    }

    case 'REMOVE_USER_SITE': {
      if (!isTrustedAdminSender(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      if (!origin) return { ok: false, error: 'missing origin' };
      const removed = await rvRemoveSite(origin);
      return { ok: true, removed, list: await rvGetUserSites() };
    }

    case 'GET_ACTIVE_ARTICLE':
      return handleGetActiveArticle(sender);

    case 'CHECK_SITE':
      return handleCheckSite(msg, sender, liveCap);

    case 'SET_ALL_SITES': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const savedAll = await saveSettings({ allSites: !!msg.enabled });
      if (_settingsCacheActive) _settingsCache = savedAll;
      await rvSyncAllSites();
      return { ok: true, enabled: !!msg.enabled };
    }

    case 'REGISTER_SITE': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      const pattern = String(msg.pattern || '');
      if (!/^https?:\/\/[^/]+$/.test(origin) || pattern !== origin + '/*') {
        return { ok: false, error: 'origin 不合法' };
      }
      await rvRegisterSite(origin, pattern);
      await rvInjectIntoTabs(origin);
      return { ok: true, list: await rvGetUserSites() };
    }

    case 'UNREGISTER_SITE': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const origin = String(msg.origin || '');
      const removed = await rvRemoveSite(origin);
      return { ok: true, removed, list: await rvGetUserSites() };
    }

    case 'TEST_LLM': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      const baseUrl = String(msg.llmBaseUrl || '').trim().replace(/\/$/, '');
      if (!baseUrl || !isValidLlmBaseUrl(baseUrl)) {
        return { ok: false, error: 'Base URL 须为 https，或本机 http://127.0.0.1 / localhost' };
      }
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (msg.llmApiKey) headers.Authorization = 'Bearer ' + msg.llmApiKey;
        let model = msg.llmModel;
        try {
          const r = await capped((signal) => fetch(baseUrl + '/models', {
            headers: { Accept: 'application/json', ...(headers.Authorization ? { Authorization: headers.Authorization } : {}) },
            ...(signal ? { signal } : {}),
          }), 10000);
          if (r.ok) {
            const data = await r.json();
            const ids = (data && data.data && data.data.map((x) => x.id)) || [];
            if (ids.length && !model) model = ids[0];
            if (ids.length && model && ids.indexOf(model) < 0 && ids.indexOf(String(model).split(':').pop()) < 0) {
              return { ok: true, model, available: ids.slice(0, 12) };
            }
          }
        } catch (_) {}
        const res = await capped((signal) => fetch(baseUrl + '/chat/completions', {
          method: 'POST',
          headers,
          ...(signal ? { signal } : {}),
          body: JSON.stringify({
            model: model || 'qwen3.5:9b',
            max_tokens: 4,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        }), 10000);
        if (!res.ok) return { ok: false, error: 'HTTP ' + res.status + ' ' + (await res.text()).slice(0, 120) };
        return { ok: true, model: model || 'ok' };
      } catch (e) {
        return { ok: false, error: String(e.message || e) };
      }
    }

    case 'OPEN_SIDEPANEL':
      await openSidePanel(sender && sender.tab);
      return { ok: true };

    case 'ANKI_TEST':
      return handleAnkiTest(sender);

    case 'ANKI_PUSH':
      return handleAnkiPush(msg, sender);

    case 'LIVE_CAP_STATUS': {
      await liveCap.restoreLiveCapSession();
      return { ok: true, session: { ...liveCap.getSession() } };
    }

    case 'LIVE_CAP_START': {
      const fromOurPage = isOurExtensionPage(sender);
      const fromTabContent = isContentScriptSender(sender) && sender.tab && sender.tab.id != null;
      if (!fromOurPage && !fromTabContent) return { ok: false, error: 'forbidden' };
      const targetTabId = fromTabContent ? sender.tab.id : (msg && msg.tabId);
      return liveCap.startLiveCaption(targetTabId);
    }

    case 'LIVE_CAP_STOP': {
      await liveCap.restoreLiveCapSession();
      const sess = liveCap.getSession();
      const fromActiveTab = !!(sender && sender.tab && sess.active && sender.tab.id === sess.tabId);
      if (!isOurExtensionPage(sender) && !fromActiveTab) return { ok: false, error: 'forbidden' };
      await liveCap.stopLiveCaption();
      return { ok: true };
    }

    case 'OFFSCREEN_CAP_EVENT': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      await liveCap.handleOffscreenCapEvent(msg);
      return { ok: true };
    }

    case 'GET_MEDIA_CLIP':
      return liveCap.handleGetMediaClip(msg, sender);

    case 'LIVE_CAP_PERSIST_CLIP': {
      if (!isOurExtensionPage(sender) && !isContentScriptSender(sender)) {
        return { ok: false, error: 'forbidden' };
      }
      const utteranceId = String((msg && msg.utteranceId) || '').trim();
      if (!utteranceId) return { ok: false, error: 'missing utteranceId' };
      try {
        if (typeof liveCap.persistClipOnDemand === 'function') {
          const persisted = await liveCap.persistClipOnDemand(utteranceId);
          return { ok: true, persisted: !!persisted };
        }
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_PERSIST_CLIP', utteranceId }).catch(() => {});
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'INJECT_YT_MAIN_HOOK':
      return handleInjectYtMainHook(sender);

    case 'LLM_SPOKEN_NOTES': {
      const settings = await getSettingsCached();
      if (!translateEngine.canLLM(settings)) return { ok: false, error: '未启用本机/云端 LLM 模型（设置页可配置）' };
      const text = String((msg && msg.text) || '').trim().slice(0, 800);
      if (!text) return { ok: false, error: '参数不足' };
      const platform = String((msg && msg.platform) || 'video').slice(0, 24);
      const context = String((msg && msg.context) || '').trim().slice(0, 500);
      const ck = 'spoken|' + platform + '|' + text.slice(0, 180) + '|' + context.slice(0, 60);
      await translateEngine.waitCacheRestore();
      const hit = translateEngine.ctxGet(ck);
      if (hit) return { ok: true, notes: hit, cached: true };
      try {
        const notes = await translateEngine.llmSpokenNotes(text, platform, context, settings);
        translateEngine.ctxSet(ck, notes);
        return { ok: true, notes, cached: false };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'PRE_READ_BRIEF': {
      const text = String((msg && msg.text) || '').trim().slice(0, 12000);
      if (!text) return { ok: false, error: '参数不足' };
      const title = String((msg && msg.title) || '').trim().slice(0, 300);
      const settings = await getSettingsCached();
      try {
        const brief = await translateEngine.buildPreReadBrief(text, title, settings, !!(msg && msg.offlineOnly));
        return { ok: true, brief };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'REQUEST_TWITCH_SITE':
      return handleRequestTwitchSite(sender);

    case 'GET_HOT_DICT':
      return dictEngine.getHotDict();

    case 'EDGE_TTS_SYNTH': {
      const settings = await getSettingsCached();
      const accent = msg && msg.accent ? String(msg.accent).trim().toLowerCase() : '';
      const voice = accent
        ? resolveEdgeVoice(msg && msg.voice, accent)
        : ((msg && msg.voice) || settings.edgeTtsVoice || 'en-US-AriaNeural');
      const res = await synthesizeEdgeTts({
        text: msg && msg.text,
        voice,
        accent: accent || undefined,
        rate: (msg && msg.rate != null) ? msg.rate : settings.ttsRate,
        pitch: msg && msg.pitch,
        timeoutMs: msg && msg.timeoutMs,
      });
      if (msg && msg.listVoices) res.voices = EDGE_VOICES;
      return res;
    }

    case 'EDGE_TTS_PREFETCH': {
      const settings = await getSettingsCached();
      const accent = msg && msg.accent ? String(msg.accent).trim().toLowerCase() : '';
      const voice = accent
        ? resolveEdgeVoice(msg && msg.voice, accent)
        : ((msg && msg.voice) || settings.edgeTtsVoice || 'en-US-AriaNeural');
      const items = Array.isArray(msg && msg.texts)
        ? msg.texts
        : (msg && msg.text ? [msg.text] : []);
      return prefetchEdgeTts(items, {
        voice,
        accent: accent || undefined,
        rate: (msg && msg.rate != null) ? msg.rate : settings.ttsRate,
        pitch: msg && msg.pitch,
      });
    }

    case 'GET_EDGE_VOICES':
      return { ok: true, voices: EDGE_VOICES };

    case 'TEST_LIVECAP':
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      return liveCap.testLiveCap(msg);

    case 'LIVECAP_UPDATE_KEYTERMS': {
      const fromOurPage = isOurExtensionPage(sender);
      const fromTabContent = isContentScriptSender(sender) && sender.tab && sender.tab.id != null;
      if (!fromOurPage && !fromTabContent) return { ok: false, error: 'forbidden' };
      const tabId = sender && sender.tab && sender.tab.id;
      return liveCap.updateKeyterms(msg && msg.keyterms, tabId);
    }

    case 'QUIZ_GEN': {
      const settings = await getSettingsCached();
      let cards = Array.isArray(msg && msg.cards) ? msg.cards : [];
      if (!cards.length) {
        const all = await getVocab().catch(() => []);
        cards = all.slice(0, 8);
      }
      try {
        return await translateEngine.generateQuiz(cards, settings);
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'SYNC_TEST': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      try {
        const { type, adapter } = await resolveSyncSetup(msg);
        const res = await adapter.test();
        return { ok: true, type, ...res };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'SYNC_PUSH': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      try {
        const { type, adapter, passphrase, settings, rawCfg } = await resolveSyncSetup(msg);
        const vocab = await getVocab();
        const vocabJson = JSON.stringify(vocab);
        const checksum = computeChecksum(vocabJson);
        const exportedAt = Date.now();
        const settingsMeta = {
          translateSource: settings.translateSource,
          llmModel: settings.llmModel,
          dailyGoal: settings.dailyGoal,
          ankiDeck: settings.ankiDeck,
          fsrsIntervalScale: settings.fsrsIntervalScale,
        };
        const plainPayload = {
          version: 2,
          exportedAt,
          checksum,
          count: vocab.length,
          vocab,
          settingsMeta,
        };
        const wirePayload = passphrase
          ? { version: 2, encrypted: true, envelope: await encryptEnvelope(plainPayload, passphrase) }
          : { version: 2, encrypted: false, ...plainPayload };
        const pushRes = await adapter.push(wirePayload);
        if (type === 'gist' && pushRes && pushRes.gistId && pushRes.gistId !== rawCfg.gistId) {
          await saveSettings({ syncConfig: { ...rawCfg, gistId: pushRes.gistId } }).catch(() => {});
        }
        return {
          ok: true,
          type,
          encrypted: !!passphrase,
          count: vocab.length,
          checksum,
          exportedAt,
          ...(pushRes && pushRes.gistId ? { gistId: pushRes.gistId } : {}),
        };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    case 'SYNC_PULL': {
      if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
      try {
        const { type, adapter, passphrase } = await resolveSyncSetup(msg);
        const remote = await adapter.pull({ allowMissing: true });
        if (!remote) {
          const cur = await getVocab();
          return { ok: true, type, empty: true, added: 0, updated: 0, total: cur.length };
        }
        let payload = remote;
        const isEnc = Boolean(remote.encrypted || (remote.envelope && remote.envelope.alg) || (remote.alg && remote.ct));
        if (isEnc) {
          if (!passphrase) return { ok: false, error: '远端备份已加密，请先填写同步加密口令' };
          const env = remote.envelope || remote;
          payload = await decryptEnvelope(env, passphrase);
        }
        if (!payload || !Array.isArray(payload.vocab)) {
          return { ok: false, error: '远端同步数据格式无效' };
        }
        if (payload.checksum && computeChecksum(JSON.stringify(payload.vocab)) !== payload.checksum) {
          return { ok: false, error: '远端数据校验和不一致，可能已损坏' };
        }

        const mergeResult = await withVocabLock(async () => {
          const localList = await getVocab();
          const byKey = new Map();
          const order = [];
          const keyOf = (card) => {
            const nw = normalizeWord(card && card.word);
            return nw || (card && card.id ? 'id:' + card.id : '');
          };
          for (const c of localList) {
            const k = keyOf(c);
            if (!k || byKey.has(k)) continue;
            byKey.set(k, c);
            order.push(k);
          }
          let added = 0;
          let updated = 0;
          for (const r of payload.vocab) {
            const k = keyOf(r);
            if (!k) continue;
            const ex = byKey.get(k);
            if (!ex) {
              byKey.set(k, r);
              order.push(k);
              added += 1;
            } else {
              const rTs = Number((r && (r.updatedAt || r.savedAt)) || 0);
              const lTs = Number((ex && (ex.updatedAt || ex.savedAt)) || 0);
              const rRev = Number((r && r.reviews) || 0);
              const lRev = Number((ex && ex.reviews) || 0);
              if (rTs > lTs || (rTs === lTs && rRev > lRev)) {
                const tags = Array.from(new Set([...(Array.isArray(ex.tags) ? ex.tags : []), ...(Array.isArray(r.tags) ? r.tags : [])]));
                byKey.set(k, {
                  ...ex,
                  ...r,
                  ...(tags.length ? { tags } : {}),
                });
                updated += 1;
              }
            }
          }
          const merged = order.map((k) => byKey.get(k)).filter(Boolean);
          await saveVocab(merged);
          return { added, updated, total: merged.length };
        });

        broadcastCardUpdated('sync');
        return {
          ok: true,
          type,
          added: mergeResult.added,
          updated: mergeResult.updated,
          total: mergeResult.total,
          exportedAt: payload.exportedAt || null,
        };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    default:
      return { ok: false, error: 'unknown type ' + (msg && msg.type) };
  }
}

async function resolveSyncSetup(msg) {
  const settings = await getSettings();
  const type = String((msg && msg.syncType) != null ? msg.syncType : (settings.syncType || '')).trim().toLowerCase();
  if (!ADAPTER_TYPES.includes(type)) {
    throw new Error('请选择有效的云端同步目标（webdav / gist / notion / readwise）');
  }
  const rawCfg = Object.assign(
    {},
    (settings.syncConfig && typeof settings.syncConfig === 'object') ? settings.syncConfig : {},
    (msg && msg.syncConfig && typeof msg.syncConfig === 'object') ? msg.syncConfig : {}
  );
  const token = String((msg && msg.syncToken) != null ? msg.syncToken : (settings.syncToken || '')).trim();
  const password = String((msg && msg.syncPassword) != null ? msg.syncPassword : (settings.syncPassword || '')).trim();
  const passphrase = String((msg && msg.syncPassphrase) != null ? msg.syncPassphrase : (settings.syncPassphrase || '')).trim();

  let adapterConfig;
  if (type === 'webdav') {
    adapterConfig = {
      url: String(rawCfg.url || '').trim(),
      username: rawCfg.username ?? '',
      password,
    };
  } else if (type === 'gist') {
    adapterConfig = {
      token,
      gistId: String(rawCfg.gistId || '').trim(),
      filename: String(rawCfg.filename || 'readvocab-sync.json').trim(),
      description: String(rawCfg.description || 'ReadVocab Encrypted Sync').trim(),
    };
  } else if (type === 'notion') {
    adapterConfig = {
      token,
      pageId: String(rawCfg.pageId || '').trim(),
    };
  } else {
    adapterConfig = {
      token,
      tag: String(rawCfg.tag || 'readvocab-sync').trim(),
      title: String(rawCfg.title || 'ReadVocab Sync').trim(),
    };
  }
  const adapter = createSyncAdapter(type, adapterConfig);
  return { type, adapter, passphrase, settings, rawCfg };
}

function wireLlmStreamPortListener() {
  try {
    if (!chrome.runtime || !chrome.runtime.onConnect) return;
    chrome.runtime.onConnect.addListener((port) => {
      if (!port || port.name !== 'llm-stream') return;
      const activeStreams = new Map();
      let disconnected = false;
      const post = (obj) => {
        if (disconnected) return;
        try { port.postMessage(obj); } catch (_) {}
      };
      const cancelStream = (id) => {
        const ac = activeStreams.get(id);
        if (ac) {
          activeStreams.delete(id);
          try { ac.abort(); } catch (_) {}
        }
      };

      port.onDisconnect.addListener(() => {
        disconnected = true;
        for (const ac of activeStreams.values()) {
          try { ac.abort(); } catch (_) {}
        }
        activeStreams.clear();
      });

      port.onMessage.addListener((msg) => {
        if (!msg || !msg.id) return;
        const id = msg.id;
        if (msg.action === 'cancel') {
          cancelStream(id);
          return;
        }
        if (msg.action !== 'start') return;

        cancelStream(id);
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        if (ac) activeStreams.set(id, ac);
        const payload = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};

        (async () => {
          const settings = await getSettingsCached();
          if (msg.type === 'TRANSLATE_SENTENCE') {
            const text = String(payload.text || '').trim().slice(0, 2000);
            if (!text) throw new Error('参数不足');
            const tabId = port.sender && port.sender.tab && port.sender.tab.id;
            await translateEngine.streamTranslateSentence(text, settings, {
              context: payload.context,
              domain: payload.domain,
              glossary: payload.glossary,
              tabId,
              signal: ac ? ac.signal : undefined,
              onPartial: (data) => post({ id, event: 'partial', data }),
              onDelta: (delta) => post({ id, event: 'delta', delta }),
              onDone: (data) => post({ id, event: 'done', data }),
            });
            return;
          }
          if (msg.type === 'PRE_READ_BRIEF') {
            const text = String(payload.text || '').trim().slice(0, 12000);
            if (!text) throw new Error('参数不足');
            const title = String(payload.title || '').trim().slice(0, 300);
            await translateEngine.streamPreReadBrief(text, title, settings, !!payload.offlineOnly, {
              signal: ac ? ac.signal : undefined,
              onPartial: (brief) => post({ id, event: 'partial', data: brief }),
              onDelta: (delta) => post({ id, event: 'delta', delta }),
              onDone: (data) => post({ id, event: 'done', data }),
            });
            return;
          }
          if (msg.type === 'LLM_SYNTAX_BREAKDOWN') {
            if (!translateEngine.canLLM(settings)) throw new Error('未启用模型或缺少 API Key（设置页可配置）');
            const text = String(payload.text || '').trim().slice(0, 1200);
            if (!text) throw new Error('参数不足');
            const domain = String(payload.domain || 'news').slice(0, 24);
            await translateEngine.streamSyntaxBreakdown(text, settings, domain, {
              signal: ac ? ac.signal : undefined,
              onDelta: (delta) => post({ id, event: 'delta', delta }),
              onDone: (data) => post({ id, event: 'done', data }),
            });
            return;
          }
          if (msg.type === 'LLM_SPOKEN_NOTES') {
            if (!translateEngine.canLLM(settings)) throw new Error('未启用本机/云端 LLM 模型（设置页可配置）');
            const text = String(payload.text || '').trim().slice(0, 800);
            if (!text) throw new Error('参数不足');
            const platform = String(payload.platform || 'video').slice(0, 24);
            const context = String(payload.context || '').trim().slice(0, 500);
            await translateEngine.streamSpokenNotes(text, platform, context, settings, {
              signal: ac ? ac.signal : undefined,
              onDelta: (delta) => post({ id, event: 'delta', delta }),
              onDone: (data) => post({ id, event: 'done', data }),
            });
            return;
          }
          throw new Error('unknown stream type ' + msg.type);
        })()
          .catch((e) => {
            if (ac && ac.signal && ac.signal.aborted) return;
            post({ id, event: 'error', error: String((e && e.message) || e) });
          })
          .finally(() => {
            if (ac && activeStreams.get(id) === ac) activeStreams.delete(id);
          });
      });
    });
  } catch (_) {}
}

// Wire Chrome extension runtime & lifecycle listeners (all guarded for Node unit tests)
// Cold-start slimming: defer rvSyncAllSites to onStartup/onInstalled (and SAVE_SETTINGS/SET_ALL_SITES),
// and keep dict-fix-log lazy-loaded on first GET_DICT_ERROR_QUEUE.
try {
  if (chrome.runtime && chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => { try { rvSyncAllSites(); } catch (_) {} });
  }
} catch (_) {}
initContextMenus();
initAlarmsAndBadge();
liveCap.wireListeners();
wireLlmStreamPortListener();

try {
  if (chrome.commands && chrome.commands.onCommand) {
    chrome.commands.onCommand.addListener(async (command) => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        if (command === 'save-word') {
          if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'CMD_SAVE' }).catch(() => {});
        } else if (command === 'open-panel') {
          openSidePanel(tab);
        } else if (command === 'review-mode') {
          const rvGen = Date.now();
          rvSetReviewPending(rvGen);
          await openSidePanel(tab);
          rvSendReviewModeWithRetry(rvGen);
        } else if (command === 'para-toggle') {
          if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'CMD_PARA_TOGGLE' }).catch(() => {});
        } else if (command === 'toggle-reader') {
          if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'CMD_READER_TOGGLE' }).catch(() => {});
        } else if (command === 'speak-selection') {
          if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'CMD_SPEAK_SELECTION' }).catch(() => {});
        } else if (command === 'toggle-livecap') {
          await liveCap.restoreLiveCapSession();
          const sess = liveCap.getSession();
          if (sess.active && tab && sess.tabId === tab.id) {
            await liveCap.stopLiveCaption();
          } else if (tab && tab.id != null) {
            await liveCap.startLiveCaption(tab.id);
          }
        }
      } catch (_) {}
    });
  }
} catch (_) {}

try {
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      Promise.resolve()
        .then(() => handle(msg, sender || {}))
        .then((result) => { try { sendResponse(result); } catch (_) {} })
        .catch((e) => { try { sendResponse({ ok: false, error: String((e && e.message) || e) }); } catch (_) {} });
      return true;
    });
  }
} catch (_) {}

export { handle };
