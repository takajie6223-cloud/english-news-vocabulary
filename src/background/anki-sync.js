// AnkiConnect v2 proxy: deckNames/createDeck, modelFieldNames validation, findNotes + updateNoteFields, dedup storeMediaFile, and batched addNotes/addNote
import * as storageMod from '../lib/storage.js';
import {
  getSettings,
  getVocab,
  saveVocab,
  normalizeWord,
  withVocabLock,
} from '../lib/storage.js';
import * as idbMod from '../lib/idb.js';
import { getMediaClip } from '../lib/idb.js';
import { computeChecksum } from '../lib/sync-adapters.js';
import { capped } from './translate-llm.js';
import { blobToBase64DataUrl } from './livecap-coordinator.js';
import { isOurExtensionPage } from './site-injection.js';

const ANKI_URL = 'http://127.0.0.1:8765';
const ANKI_BATCH_SIZE = 50;

async function ankiRpc(action, params, timeoutMs = 8000) {
  return capped(async (signal) => {
    const r = await fetch(ANKI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(signal ? { signal } : {}),
      body: JSON.stringify(params !== undefined ? { action, version: 6, params } : { action, version: 6 }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    if (d && d.error) throw new Error(String(d.error));
    return d ? d.result : null;
  }, timeoutMs);
}

function escAnkiHtml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escAnkiQuery(s) {
  return String(s || '').replace(/["\\]/g, '\\$&');
}

function mediaExtFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  if (m.includes('webm')) return '.webm';
  if (m.includes('ogg')) return '.ogg';
  return '.wav';
}

function safeAnkiUrl(rawUrl, videoTimeSec) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const sec = Math.floor(Number(videoTimeSec) || 0);
    if (sec > 0 && !parsed.searchParams.has('t')) {
      const h = parsed.hostname.toLowerCase();
      if (h.includes('youtube.com') || h === 'youtu.be') {
        parsed.searchParams.set('t', `${sec}s`);
      } else if (h.includes('twitch.tv') && /\/videos\/\d+/.test(parsed.pathname)) {
        const hh = Math.floor(sec / 3600);
        const mm = Math.floor((sec % 3600) / 60);
        const ss = sec % 60;
        parsed.searchParams.set('t', `${hh}h${mm}m${ss}s`);
      }
    }
    return parsed.href;
  } catch (_) {
    return '';
  }
}

export async function handleAnkiTest(sender) {
  if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
  try {
    const version = await ankiRpc('version', undefined, 5000);
    return { ok: true, version };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function handleAnkiPush(msg, sender) {
  if (!isOurExtensionPage(sender)) return { ok: false, error: 'forbidden' };
  const settings = await getSettings();
  if (!settings.ankiEnabled) return { ok: false, error: '设置里未开启 AnkiConnect' };
  const deck = String(settings.ankiDeck || '新闻取词生词本').slice(0, 80) || '新闻取词生词本';
  const modelName = String(settings.ankiModelName || 'Basic').trim().slice(0, 80) || 'Basic';
  const rawFieldMap = (settings.ankiFieldMap && typeof settings.ankiFieldMap === 'object') ? settings.ankiFieldMap : {};
  const frontField = String(rawFieldMap.front || 'Front').trim().slice(0, 80) || 'Front';
  const backField = String(rawFieldMap.back || 'Back').trim().slice(0, 80) || 'Back';
  const items = Array.isArray(msg.items) ? msg.items.slice(0, 500) : [];
  if (!items.length) return { ok: false, error: '没有可推送的词条' };

  const vocabAll = await getVocab();
  const tagsByWord = new Map();
  const clipByWord = new Map();
  const urlByWord = new Map();
  for (const e of vocabAll) {
    if (!e) continue;
    const w = normalizeWord(e.word);
    if (!w) continue;
    if (Array.isArray(e.tags) && e.tags.length && !tagsByWord.has(w)) tagsByWord.set(w, e.tags);
    const clipId = (e.meta && (e.meta.audioClipId || e.meta.utteranceId)) || e.audioClipId || '';
    if (clipId && !clipByWord.has(w)) clipByWord.set(w, String(clipId));
    if (e.url && !urlByWord.has(w)) {
      urlByWord.set(w, { url: e.url, sec: e.meta && e.meta.videoTimeSec });
    }
  }

  let workItems = items;
  let onlyUnpushedFiltered = 0;
  if (msg.onlyUnpushed === true) {
    const ankiedByWord = new Set();
    for (const e of vocabAll) {
      if (e && e.ankiedAt) {
        const w = normalizeWord(e.word);
        if (w) ankiedByWord.add(w);
      }
    }
    if (ankiedByWord.size) {
      workItems = items.filter((it) => {
        const w = normalizeWord(it && it.word);
        if (w && ankiedByWord.has(w)) { onlyUnpushedFiltered += 1; return false; }
        return true;
      });
    }
  }
  if (!workItems.length) {
    const r0 = { ok: true, pushed: 0, skipped: [] };
    if (msg.onlyUnpushed === true) r0.unpushedFiltered = onlyUnpushedFiltered;
    return r0;
  }

  let deckCreated;
  try {
    const names = await ankiRpc('deckNames', undefined, 8000);
    if (!Array.isArray(names)) {
      return { ok: false, error: 'AnkiConnect deckNames 响应无效' };
    }
    if (names.indexOf(deck) < 0) {
      const cd = await ankiRpc('createDeck', { deck }, 8000);
      deckCreated = cd !== false;
    }
  } catch (e) {
    return {
      ok: false,
      error: 'AnkiConnect 无法访问：' + String((e && e.message) || e),
      allConnectFail: true,
    };
  }

  // Validate Anki note model & mapped fields once per push
  try {
    const fields = await ankiRpc('modelFieldNames', { modelName }, 6000);
    if (Array.isArray(fields)) {
      if (!fields.includes(frontField) || !fields.includes(backField)) {
        return {
          ok: false,
          error: `Anki 模板「${modelName}」缺少字段：${!fields.includes(frontField) ? frontField : backField}（可用：${fields.join(', ')}）`,
        };
      }
    }
  } catch (e) {
    return {
      ok: false,
      error: `Anki 模板「${modelName}」校验失败：` + String((e && e.message) || e),
    };
  }

  let pushed = 0;
  let updated = 0;
  let mediaUploaded = 0;
  const skipped = [];
  const pushedKeys = new Set();
  const uploadedMedia = new Map();
  let netFail = 0, ankiErr = 0, emptySkip = 0;
  const pendingAdd = [];

  for (const it of workItems) {
    const isSent = it.pos === '句';
    const front = isSent ? String(it.meaning || '').slice(0, 200) : String(it.word || '').slice(0, 80);
    const backParts = isSent
      ? [it.sentence || it.word, it.title || '']
      : [it.phonetic, it.pos, it.meaning, it.defEn, it.sentence ? '例：' + it.sentence : ''].filter(Boolean);
    if (!front || !backParts.length) { skipped.push(String(it.word || '?')); emptySkip += 1; continue; }

    let backHtml = backParts.map(escAnkiHtml).join('<br>');
    const wk = normalizeWord(it.word);
    const fallbackUrlRec = wk ? urlByWord.get(wk) : null;
    const linkUrl = safeAnkiUrl(
      it.url || (fallbackUrlRec && fallbackUrlRec.url) || '',
      (it.meta && it.meta.videoTimeSec) || (fallbackUrlRec && fallbackUrlRec.sec) || 0,
    );
    if (linkUrl) {
      backHtml += `<br><a href="${escAnkiHtml(linkUrl)}">原文回跳</a>`;
    }

    // Optional Anki v2 media upload from IDB 'media' store with per-push deduplication
    const clipId = String(it.audioClipId || (it.meta && (it.meta.audioClipId || it.meta.utteranceId)) || (wk ? clipByWord.get(wk) : '') || '').trim();
    if (clipId) {
      if (uploadedMedia.has(clipId)) {
        const cachedFilename = uploadedMedia.get(clipId);
        if (cachedFilename) backHtml += '<br>[sound:' + escAnkiHtml(cachedFilename) + ']';
      } else {
        try {
          const rec = await getMediaClip(clipId);
          if (rec && rec.blob) {
            const mime = rec.mimeType || rec.blob.type || 'audio/wav';
            const dataUrl = await blobToBase64DataUrl(rec.blob, mime);
            const b64 = dataUrl.split(',')[1] || '';
            if (b64) {
              const filename = 'rv_' + clipId.replace(/[^A-Za-z0-9_-]/g, '_') + mediaExtFromMime(mime);
              await ankiRpc('storeMediaFile', { filename, data: b64 }, 8000);
              uploadedMedia.set(clipId, filename);
              mediaUploaded += 1;
              backHtml += '<br>[sound:' + escAnkiHtml(filename) + ']';
            }
          }
        } catch (_) {}
      }
    }

    const keyTag = 'rvk_' + computeChecksum((wk || front).toLowerCase()).slice(0, 12);
    const noteTags = ['news-vocab', 'stage' + (it.stage || 0), keyTag];
    const userTags0 = (wk ? tagsByWord.get(wk) : null) || [];
    for (const tg of userTags0) {
      const clean = String(tg || '').trim().replace(/\s+/g, '_').slice(0, 40);
      if (clean && noteTags.indexOf(clean) < 0) noteTags.push(clean);
    }

    const noteFields = {
      [frontField]: escAnkiHtml(front),
      [backField]: backHtml,
    };

    // Try updateNoteFields if caller requests updateExisting (by stable rvk_ tag then front field)
    let updatedExisting = false;
    if (msg.updateExisting === true) {
      try {
        let noteIds = await ankiRpc('findNotes', { query: `deck:"${escAnkiQuery(deck)}" tag:${keyTag}` }, 5000);
        if (!Array.isArray(noteIds) || noteIds.length === 0) {
          noteIds = await ankiRpc('findNotes', { query: `deck:"${escAnkiQuery(deck)}" "${escAnkiQuery(frontField)}:${escAnkiQuery(front)}"` }, 5000);
        }
        if (Array.isArray(noteIds) && noteIds.length > 0) {
          await ankiRpc('updateNoteFields', {
            note: {
              id: noteIds[0],
              fields: noteFields,
            },
          }, 8000);
          updatedExisting = true;
          updated += 1;
          pushed += 1;
          if (wk) pushedKeys.add(wk);
        }
      } catch (_) {}
    }
    if (updatedExisting) continue;

    pendingAdd.push({
      wordLabel: String(it.word || '?'),
      wk,
      note: {
        deckName: deck,
        modelName,
        fields: noteFields,
        tags: noteTags,
        options: { allowDuplicate: false },
      },
    });
  }

  async function addSingleNote(entry) {
    try {
      await ankiRpc('addNote', { note: entry.note }, 8000);
      pushed += 1;
      if (entry.wk) pushedKeys.add(entry.wk);
    } catch (e) {
      skipped.push(entry.wordLabel);
      const em = String((e && e.message) || e);
      if (/HTTP |超时|fetch|Failed to fetch|NetworkError/i.test(em)) netFail += 1;
      else ankiErr += 1;
    }
  }

  if (pendingAdd.length === 1) {
    await addSingleNote(pendingAdd[0]);
  } else if (pendingAdd.length > 1) {
    for (let i = 0; i < pendingAdd.length; i += ANKI_BATCH_SIZE) {
      const chunk = pendingAdd.slice(i, i + ANKI_BATCH_SIZE);
      try {
        const resIds = await ankiRpc('addNotes', { notes: chunk.map((c) => c.note) }, 12000);
        if (Array.isArray(resIds)) {
          for (let k = 0; k < chunk.length; k++) {
            if (resIds[k] != null) {
              pushed += 1;
              if (chunk[k].wk) pushedKeys.add(chunk[k].wk);
            } else {
              skipped.push(chunk[k].wordLabel);
              ankiErr += 1;
            }
          }
          continue;
        }
      } catch (_) {}
      // Fallback to single addNote per item if addNotes is rejected (e.g. duplicate item in batch)
      for (const entry of chunk) {
        await addSingleNote(entry);
      }
    }
  }

  if (pushedKeys.size) {
    const nowMs = Date.now();
    await withVocabLock(async () => {
      const touchedCards = [];
      try {
        const fresh = await getVocab();
        for (const e of fresh) {
          if (e && pushedKeys.has(normalizeWord(e.word)) && e.ankiedAt !== nowMs) {
            e.ankiedAt = nowMs;
            touchedCards.push(e);
          }
        }
        if (touchedCards.length) {
          const canIdbPatch = typeof idbMod.hasIndexedDB === 'function'
            && idbMod.hasIndexedDB()
            && typeof storageMod.patchCards === 'function';
          if (canIdbPatch) {
            await storageMod.patchCards(touchedCards);
          } else {
            await saveVocab(fresh);
          }
        }
      } catch (_) {}
    });
  }

  const result = { ok: true, pushed, skipped };
  if (updated > 0) result.updated = updated;
  if (mediaUploaded > 0) result.mediaUploaded = mediaUploaded;
  const attempted = workItems.length - emptySkip;
  if (attempted > 0 && pushed === 0 && ankiErr === 0 && netFail === attempted) {
    result.allConnectFail = true;
  }
  if (msg.onlyUnpushed === true) result.unpushedFiltered = onlyUnpushedFiltered;
  if (deckCreated === true) result.deckCreated = true;
  return result;
}
