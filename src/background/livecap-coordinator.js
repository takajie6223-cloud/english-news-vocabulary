// Live Caption coordinator: tabCapture, offscreen lifecycle, session persistence, and rv-livecap-port hub
import { getSettings, isValidLlmBaseUrl } from '../lib/storage.js';
import { getMediaClip } from '../lib/idb.js';
import { capped } from './translate-llm.js';
import { isContentScriptSender, isOurExtensionPage } from './site-injection.js';

const LIVE_CAP_SESSION_KEY = 'rvLiveCapSession';

export async function blobToBase64DataUrl(blob, mimeType) {
  let bytes;
  if (blob && typeof blob.arrayBuffer === 'function') {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else if (blob instanceof ArrayBuffer) {
    bytes = new Uint8Array(blob);
  } else if (ArrayBuffer.isView(blob)) {
    bytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  } else {
    throw new Error('invalid media blob');
  }
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return 'data:' + (mimeType || 'audio/wav') + ';base64,' + btoa(bin);
}

export function createLiveCapCoordinator() {
  const liveCapSession = {
    active: false,
    tabId: null,
    backend: 'whisper',
    bilingual: true,
    status: 'idle', // idle | starting | listening | error
    error: '',
    errorCode: '',
  };
  let offscreenLiveCapPort = null;
  const tabLiveCapPorts = new Map();
  let liveCapRestorePromise = null;

  function persistLiveCapSession() {
    try {
      if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.set === 'function') {
        chrome.storage.session.set({ [LIVE_CAP_SESSION_KEY]: { ...liveCapSession } }).catch(() => {});
      }
    } catch (_) {}
  }

  async function restoreLiveCapSession() {
    if (liveCapRestorePromise) return liveCapRestorePromise;
    liveCapRestorePromise = (async function () {
      try {
        if (!chrome.storage || !chrome.storage.session || typeof chrome.storage.session.get !== 'function') return;
        const d = await chrome.storage.session.get(LIVE_CAP_SESSION_KEY);
        const saved = d && d[LIVE_CAP_SESSION_KEY];
        if (!saved || typeof saved !== 'object') return;
        if (saved.active && saved.tabId != null) {
          let docExists = false;
          try {
            if (chrome.runtime && typeof chrome.runtime.getContexts === 'function') {
              const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
              docExists = !!(ctxs && ctxs.length > 0);
            } else if (chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') {
              docExists = !!(await chrome.offscreen.hasDocument());
            }
          } catch (_) {}
          if (docExists) {
            liveCapSession.active = true;
            liveCapSession.tabId = saved.tabId;
            liveCapSession.backend = saved.backend === 'deepgram' ? 'deepgram' : 'whisper';
            liveCapSession.bilingual = saved.bilingual !== false;
            liveCapSession.status = saved.status || 'listening';
            liveCapSession.error = saved.error || '';
          } else {
            liveCapSession.active = false;
            liveCapSession.tabId = null;
            liveCapSession.status = 'idle';
            liveCapSession.error = '';
            persistLiveCapSession();
          }
        }
      } catch (_) {}
    })();
    return liveCapRestorePromise;
  }

  function deliverLiveCapToTab(tabId, payload) {
    if (tabId == null) return;
    const ports = tabLiveCapPorts.get(tabId);
    if (ports && ports.size > 0) {
      for (const p of Array.from(ports)) {
        try {
          p.postMessage(payload);
        } catch (_) {
          ports.delete(p);
        }
      }
      if (ports.size > 0) return;
    }
    try {
      if (chrome.tabs && typeof chrome.tabs.sendMessage === 'function') {
        chrome.tabs.sendMessage(tabId, payload).catch(() => {});
      }
    } catch (_) {}
  }

  function isLocalhostUrl(urlStr) {
    try {
      const u = new URL(String(urlStr || ''));
      const h = u.hostname;
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch (_) {
      return false;
    }
  }

  async function probeLocalWhisper(whisperUrl) {
    if (!isLocalhostUrl(whisperUrl)) return { reachable: true };
    try {
      const u = new URL(whisperUrl);
      // Any HTTP status (200/404/405) proves the local server socket is listening
      await capped((signal) => fetch(u.origin + '/', { method: 'GET', ...(signal ? { signal } : {}) }), 900);
      return { reachable: true };
    } catch (e) {
      return { reachable: false, reason: String((e && e.message) || e || 'unreachable') };
    }
  }

  function formatCaptureError(rawErr) {
    const msg = String((rawErr && rawErr.message) || rawErr || '');
    if (/not been invoked|activeTab|permission/i.test(msg)) {
      return '请先点击浏览器右上角插件图标后再开启实时字幕（Chrome 音频捕获安全限制）';
    }
    if (/active stream|already/i.test(msg)) {
      return '当前标签页已有音频捕获在运行，请稍后重试';
    }
    if (/chrome:\/\/|cannot capture/i.test(msg)) {
      return '浏览器内置页面不支持音频捕获，请在普通网页（如 Twitch / YouTube）使用';
    }
    return msg || '启动音频捕获失败';
  }

  async function persistClipOnDemand(utteranceId) {
    const id = String(utteranceId || '').trim();
    if (!id) return false;
    try {
      const res = await capped(() => chrome.runtime.sendMessage({
        type: 'OFFSCREEN_PERSIST_CLIP',
        utteranceId: id,
      }), 2500);
      return !!(res && res.ok);
    } catch (_) {
      return false;
    }
  }

  async function handleOffscreenCapEvent(msg) {
    await restoreLiveCapSession();
    const tid = liveCapSession.tabId;
    if (msg.event === 'state') {
      liveCapSession.status = msg.status || liveCapSession.status;
      liveCapSession.error = msg.error || '';
      liveCapSession.errorCode = msg.errorCode || '';
      if (typeof msg.active === 'boolean') liveCapSession.active = msg.active;
      persistLiveCapSession();
      if (tid != null) {
        deliverLiveCapToTab(tid, {
          type: 'LIVE_CAP_STATE',
          active: liveCapSession.active,
          status: liveCapSession.status,
          backend: liveCapSession.backend,
          bilingual: liveCapSession.bilingual,
          error: liveCapSession.error,
          errorCode: liveCapSession.errorCode,
        });
      }
    } else if (msg.event === 'text' && liveCapSession.active && tid != null) {
      deliverLiveCapToTab(tid, {
        type: 'LIVE_CAP_TEXT',
        text: String(msg.text || ''),
        isFinal: !!msg.isFinal,
        backend: liveCapSession.backend,
        bilingual: liveCapSession.bilingual,
        ...(msg.utteranceId ? { utteranceId: String(msg.utteranceId) } : {}),
        ...(msg.durationMs != null ? { durationMs: Number(msg.durationMs) || 0 } : {}),
      });
    }
  }

  async function ensureOffscreenDoc() {
    if (!chrome.offscreen) throw new Error('当前浏览器版本不支持 offscreen API');
    try {
      if (typeof chrome.runtime.getContexts === 'function') {
        const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (existing && existing.length > 0) return;
      } else if (typeof chrome.offscreen.hasDocument === 'function') {
        if (await chrome.offscreen.hasDocument()) return;
      }
    } catch (_) {}
    await chrome.offscreen.createDocument({
      url: 'src/offscreen/offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Capture active tab audio for live interactive English captions',
    });
  }

  async function ensureContentInTab(tabId) {
    if (!chrome.scripting) return;
    const [{ result: loaded } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      func: function () { return !!window.__rvLoaded; },
    }).catch(() => [{}]);
    if (loaded) return;
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['src/content/content.css'] });
    } catch (_) {}
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['dist/content.js'],
    });
  }

  async function stopLiveCaption(opts = {}) {
    await restoreLiveCapSession();
    const prevTid = liveCapSession.tabId;
    liveCapSession.active = false;
    liveCapSession.tabId = null;
    liveCapSession.status = 'idle';
    liveCapSession.error = '';
    liveCapSession.errorCode = '';
    persistLiveCapSession();
    if (offscreenLiveCapPort) {
      try { offscreenLiveCapPort.postMessage({ type: 'OFFSCREEN_CAP_STOP' }); } catch (_) {}
    }
    try {
      await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CAP_STOP' }).catch(() => {});
    } catch (_) {}
    try {
      if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
        await chrome.offscreen.closeDocument().catch(() => {});
      }
    } catch (_) {}
    if (prevTid != null && !opts.keepUiError) {
      deliverLiveCapToTab(prevTid, { type: 'LIVE_CAP_STATE', active: false, status: 'idle', error: '', errorCode: '' });
    }
  }

  async function startLiveCaption(explicitTabId) {
    let resolvedTabId = explicitTabId;
    let resolvedBackend = 'whisper';
    let resolvedBilingual = true;
    try {
      await restoreLiveCapSession();
      if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== 'function') {
        return { ok: false, error: '当前环境不支持 tabCapture' };
      }
      let tabId = explicitTabId;
      let tabUrl = '';
      if (tabId == null) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tabs && tabs[0]) {
          tabId = tabs[0].id;
          tabUrl = tabs[0].url || '';
        }
      } else if (chrome.tabs && typeof chrome.tabs.get === 'function') {
        try {
          const t = await chrome.tabs.get(tabId);
          if (t && t.url) tabUrl = t.url;
        } catch (_) {}
      }
      if (tabId == null) return { ok: false, error: '未找到当前活动标签页' };
      resolvedTabId = tabId;

      if (liveCapSession.active) await stopLiveCaption();

      const settings = await getSettings();
      const backend = settings.liveCapBackend === 'deepgram' ? 'deepgram' : 'whisper';
      const bilingual = settings.liveCapBilingual !== false;
      const whisperUrl = settings.liveCapWhisperUrl || 'http://127.0.0.1:18080/inference';
      resolvedBackend = backend;
      resolvedBilingual = bilingual;

      await ensureContentInTab(tabId);

      // Fast <900ms reachability check for local Whisper so users get immediate actionable free options instead of 25s timeout
      if (backend === 'whisper') {
        const probe = await probeLocalWhisper(whisperUrl);
        if (!probe.reachable) {
          const errMsg = `未检测到本地 Whisper 服务（${whisperUrl}）。可免费启动本机 whisper-server，或一键切换 Chrome 系统实时字幕联动。`;
          deliverLiveCapToTab(tabId, {
            type: 'LIVE_CAP_STATE',
            active: true,
            status: 'error',
            backend,
            bilingual,
            error: errMsg,
            errorCode: 'whisper_offline',
            whisperUrl,
          });
          return { ok: false, error: errMsg, errorCode: 'whisper_offline' };
        }
      }

      liveCapSession.active = true;
      liveCapSession.tabId = tabId;
      liveCapSession.backend = backend;
      liveCapSession.bilingual = bilingual;
      liveCapSession.status = 'starting';
      liveCapSession.error = '';
      liveCapSession.errorCode = '';
      persistLiveCapSession();

      deliverLiveCapToTab(tabId, {
        type: 'LIVE_CAP_STATE',
        active: true,
        status: 'starting',
        backend,
        bilingual,
        error: '',
        errorCode: '',
      });

      const streamId = await new Promise((resolve, reject) => {
        try {
          const ret = chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else if (id) resolve(id);
            else reject(new Error('无法获取标签页音频流'));
          });
          if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
        } catch (e) {
          reject(e);
        }
      });

      await ensureOffscreenDoc();
      const res = await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_CAP_START',
        streamId,
        tabId,
        tabUrl,
        backend,
        whisperUrl,
        whisperModel: settings.liveCapWhisperModel || 'whisper-1',
        deepgramModel: settings.deepgramModel || 'nova-3',
        apiKey: settings.liveCapApiKey || '',
        keyterms: settings.liveCapKeyterms || '',
        initialPrompt: String(settings.liveCapKeyterms || '').trim().slice(0, 240),
      });
      if (!res || !res.ok) {
        const errMsg = (res && res.error) || '启动音频识别失败';
        await stopLiveCaption({ keepUiError: true });
        deliverLiveCapToTab(tabId, {
          type: 'LIVE_CAP_STATE',
          active: true,
          status: 'error',
          backend,
          bilingual,
          error: errMsg,
          errorCode: 'capture_failed',
        });
        return { ok: false, error: errMsg };
      }
      return { ok: true, session: { ...liveCapSession } };
    } catch (e) {
      const errMsg = formatCaptureError(e);
      await stopLiveCaption({ keepUiError: true });
      if (resolvedTabId != null) {
        deliverLiveCapToTab(resolvedTabId, {
          type: 'LIVE_CAP_STATE',
          active: true,
          status: 'error',
          backend: resolvedBackend,
          bilingual: resolvedBilingual,
          error: errMsg,
          errorCode: 'capture_failed',
        });
      }
      return { ok: false, error: errMsg };
    }
  }

  async function testLiveCap(msg) {
    const backend = msg.backend === 'deepgram' ? 'deepgram' : 'whisper';
    if (backend === 'deepgram') {
      const key = String(msg.apiKey || '').trim();
      if (!key) return { ok: false, error: '请先填写 Deepgram API Key' };
      try {
        const r = await capped((signal) => fetch('https://api.deepgram.com/v1/projects', {
          headers: { Authorization: 'Token ' + key },
          ...(signal ? { signal } : {}),
        }), 8000);
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status + '（请检查 Key 是否有效）' };
        return { ok: true, detail: 'Deepgram 连通正常' };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    const wurl = String(msg.whisperUrl || 'http://127.0.0.1:18080/inference').trim();
    if (!wurl || !isValidLlmBaseUrl(wurl)) {
      return { ok: false, error: 'Whisper 地址须为 https:// 或本机 http://127.0.0.1 / localhost' };
    }
    try {
      const silentSamples = new Int16Array(4800);
      const buf = new ArrayBuffer(44 + silentSamples.byteLength);
      const dv = new DataView(buf);
      const ws = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
      ws(0, 'RIFF'); dv.setUint32(4, 36 + silentSamples.byteLength, true);
      ws(8, 'WAVE'); ws(12, 'fmt '); dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true);
      dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
      ws(36, 'data'); dv.setUint32(40, silentSamples.byteLength, true);
      const form = new FormData();
      form.append('file', new Blob([buf], { type: 'audio/wav' }), 'ping.wav');
      form.append('response_format', 'json');
      if (!/\/inference$/i.test(wurl)) form.append('model', String(msg.whisperModel || 'whisper-1'));
      const headers = {};
      if (msg.apiKey) headers.Authorization = 'Bearer ' + String(msg.apiKey).trim();
      const r = await capped((signal) => fetch(wurl, { method: 'POST', headers, body: form, ...(signal ? { signal } : {}) }), 8000);
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      await r.json();
      return { ok: true, detail: 'Whisper 服务就绪' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) + '（请确认本机服务已启动）' };
    }
  }

  async function handleGetMediaClip(msg, sender) {
    if (!isOurExtensionPage(sender) && !isContentScriptSender(sender)) {
      return { ok: false, error: 'forbidden' };
    }
    const utteranceId = String((msg && msg.utteranceId) || '').trim();
    if (!utteranceId) return { ok: false, error: 'missing utteranceId' };
    try {
      let rec = await getMediaClip(utteranceId);
      if (!rec || !rec.blob) {
        const flushed = await persistClipOnDemand(utteranceId);
        if (flushed) rec = await getMediaClip(utteranceId);
      }
      if (!rec || !rec.blob) return { ok: false, error: 'not found' };
      const mimeType = String(rec.mimeType || (rec.blob && rec.blob.type) || 'audio/wav');
      const dataUrl = await blobToBase64DataUrl(rec.blob, mimeType);
      return {
        ok: true,
        utteranceId: rec.utteranceId,
        mimeType,
        durationMs: Number(rec.durationMs) || 0,
        text: rec.text || '',
        dataUrl,
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  async function updateKeyterms(rawKeyterms, senderTabId) {
    await restoreLiveCapSession();
    if (!liveCapSession.active) return { ok: false, error: 'inactive' };
    if (senderTabId != null && liveCapSession.tabId != null && senderTabId !== liveCapSession.tabId) {
      return { ok: false, error: 'tab_mismatch' };
    }
    const settings = await getSettings().catch(() => ({}));
    const baseList = String((settings && settings.liveCapKeyterms) || '')
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const dynamicList = Array.isArray(rawKeyterms)
      ? rawKeyterms.map((s) => String(s || '').trim()).filter(Boolean)
      : String(rawKeyterms || '').split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
    const seen = new Set();
    const merged = [];
    for (const term of dynamicList.concat(baseList)) {
      const k = term.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(term);
        if (merged.length >= 25) break;
      }
    }
    const keyterms = merged.join(', ');
    const initialPrompt = keyterms.slice(0, 240);
    const payload = { type: 'OFFSCREEN_UPDATE_KEYTERMS', keyterms, initialPrompt };
    if (offscreenLiveCapPort) {
      try {
        offscreenLiveCapPort.postMessage(payload);
        return { ok: true, count: merged.length };
      } catch (_) {}
    }
    try {
      await chrome.runtime.sendMessage(payload).catch(() => {});
      return { ok: true, count: merged.length };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function wireListeners() {
    try { restoreLiveCapSession(); } catch (_) {}
    try {
      if (chrome.runtime && chrome.runtime.onConnect) {
        chrome.runtime.onConnect.addListener((port) => {
          if (!port || port.name !== 'rv-livecap-port') return;
          const sender = port.sender || {};
          if (isOurExtensionPage(sender)) {
            offscreenLiveCapPort = port;
            port.onMessage.addListener((msg) => {
              if (!msg) return;
              if (msg.type === 'OFFSCREEN_CAP_EVENT') {
                handleOffscreenCapEvent(msg).catch(() => {});
              } else if (msg.type === 'OFFSCREEN_CAP_PING') {
                // Keepalive ping from active offscreen capture
              }
            });
            port.onDisconnect.addListener(() => {
              if (offscreenLiveCapPort === port) offscreenLiveCapPort = null;
            });
            return;
          }
          if (sender && sender.tab && sender.tab.id != null) {
            const tid = sender.tab.id;
            let set = tabLiveCapPorts.get(tid);
            if (!set) {
              set = new Set();
              tabLiveCapPorts.set(tid, set);
            }
            set.add(port);
            port.onMessage.addListener((msg) => {
              if (!msg) return;
              if (msg.type === 'LIVE_CAP_START') {
                startLiveCaption(tid).catch(() => {});
              } else if (msg.type === 'LIVE_CAP_STOP') {
                restoreLiveCapSession().then(() => {
                  if (liveCapSession.active && liveCapSession.tabId === tid) {
                    return stopLiveCaption();
                  }
                }).catch(() => {});
              } else if (msg.type === 'LIVE_CAP_STATUS') {
                restoreLiveCapSession().then(() => {
                  try { port.postMessage({ type: 'LIVE_CAP_STATUS', session: { ...liveCapSession } }); } catch (_) {}
                }).catch(() => {});
              } else if (msg.type === 'LIVECAP_UPDATE_KEYTERMS') {
                updateKeyterms(msg.keyterms, tid).catch(() => {});
              } else if (msg.type === 'LIVE_CAP_PERSIST_CLIP' && msg.utteranceId) {
                persistClipOnDemand(msg.utteranceId).catch(() => {});
              }
            });
            port.onDisconnect.addListener(() => {
              const s = tabLiveCapPorts.get(tid);
              if (s) {
                s.delete(port);
                if (!s.size) tabLiveCapPorts.delete(tid);
              }
            });
          }
        });
      }
    } catch (_) {}
    try {
      if (chrome.tabs && chrome.tabs.onRemoved) {
        chrome.tabs.onRemoved.addListener((tabId) => {
          tabLiveCapPorts.delete(tabId);
          if (liveCapSession.active && liveCapSession.tabId === tabId) {
            stopLiveCaption().catch(() => {});
          }
        });
      }
    } catch (_) {}
  }

  return {
    getSession: () => liveCapSession,
    restoreLiveCapSession,
    handleOffscreenCapEvent,
    startLiveCaption,
    stopLiveCaption,
    testLiveCap,
    updateKeyterms,
    handleGetMediaClip,
    wireListeners,
  };
}
