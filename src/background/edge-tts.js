// Free Microsoft Edge Read Aloud WebSocket TTS synthesizer
// Features: offline fast-fail, circuit breaker, short adaptive timeouts, in-flight dedup,
// 2-tier cache (in-memory LRU + chrome.storage.session), WS keep-alive pooling, US/UK accent shortcuts.
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const EDGE_WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const WIN_EPOCH_SEC = 11644473600n;
const DEFAULT_VOICE = 'en-US-AriaNeural';
export const DEFAULT_US_VOICE = 'en-US-JennyNeural';
export const DEFAULT_UK_VOICE = 'en-GB-SoniaNeural';

export const EDGE_VOICES = [
  { id: 'en-US-AriaNeural', name: 'Aria (US)', lang: 'en-US', gender: 'Female', label: 'Aria (美音女声 · 自然)' },
  { id: 'en-US-JennyNeural', name: 'Jenny (US)', lang: 'en-US', gender: 'Female', label: 'Jenny (美音女声 · 清晰)' },
  { id: 'en-US-AvaNeural', name: 'Ava (US)', lang: 'en-US', gender: 'Female', label: 'Ava (美音女声 · 多语)' },
  { id: 'en-US-GuyNeural', name: 'Guy (US)', lang: 'en-US', gender: 'Male', label: 'Guy (美音男声 · 新闻)' },
  { id: 'en-US-AndrewNeural', name: 'Andrew (US)', lang: 'en-US', gender: 'Male', label: 'Andrew (美音男声 · 沉稳)' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia (UK)', lang: 'en-GB', gender: 'Female', label: 'Sonia (英音女声)' },
  { id: 'en-GB-RyanNeural', name: 'Ryan (UK)', lang: 'en-GB', gender: 'Male', label: 'Ryan (英音男声)' },
  { id: 'en-AU-NatashaNeural', name: 'Natasha (AU)', lang: 'en-AU', gender: 'Female', label: 'Natasha (澳音女声)' },
];

export function sanitizeSsmlText(text) {
  const cleaned = String(text || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
  if (!cleaned) return '';
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeVoice(voice) {
  const v = String(voice || '').trim();
  if (/^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]+Neural$/.test(v)) return v;
  return DEFAULT_VOICE;
}

export function resolveEdgeVoice(voice, accent) {
  const acc = String(accent || '').trim().toLowerCase();
  const raw = String(voice || '').trim();
  const isValid = /^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]+Neural$/.test(raw);
  if (acc === 'uk' || acc === 'gb' || acc === 'en-gb') {
    if (isValid && /^en-GB-/i.test(raw)) return raw;
    return DEFAULT_UK_VOICE;
  }
  if (acc === 'us' || acc === 'en-us') {
    if (isValid && /^en-US-/i.test(raw)) return raw;
    return DEFAULT_US_VOICE;
  }
  return isValid ? raw : DEFAULT_VOICE;
}

function normalizeRate(rate) {
  if (typeof rate === 'number' && isFinite(rate) && rate > 0) {
    const pct = Math.max(-50, Math.min(100, Math.round((rate - 1) * 100)));
    return (pct >= 0 ? '+' : '') + pct + '%';
  }
  const s = String(rate || '').trim();
  if (/^[+-]?\d{1,3}%$/.test(s)) {
    return s.startsWith('+') || s.startsWith('-') ? s : ('+' + s);
  }
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (isFinite(n) && n > 0) {
      const pct = Math.max(-50, Math.min(100, Math.round((n - 1) * 100)));
      return (pct >= 0 ? '+' : '') + pct + '%';
    }
  }
  return '+0%';
}

function normalizePitch(pitch) {
  const s = String(pitch || '').trim();
  if (/^[+-]?\d{1,3}(Hz|st|%)$/i.test(s)) {
    return s.startsWith('+') || s.startsWith('-') ? s : ('+' + s);
  }
  return '+0Hz';
}

export function buildSsml({ text, voice, accent, rate, pitch } = {}) {
  const safeText = sanitizeSsmlText(text);
  if (!safeText) return '';
  const v = accent ? resolveEdgeVoice(voice, accent) : normalizeVoice(voice);
  const langMatch = /^([a-z]{2,3}-[A-Z]{2,4})-/.exec(v);
  const lang = langMatch ? langMatch[1] : 'en-US';
  const rateStr = normalizeRate(rate);
  const pitchStr = normalizePitch(pitch);
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
    `<voice name='${v}'>` +
    `<prosody pitch='${pitchStr}' rate='${rateStr}'>${safeText}</prosody>` +
    `</voice>` +
    `</speak>`
  );
}

export async function computeSecMsGec(nowMs = Date.now()) {
  const unixSec = BigInt(Math.max(0, Math.floor(Number(nowMs) / 1000)));
  let ticks = unixSec + WIN_EPOCH_SEC;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  const strToHash = ticks.toString() + TRUSTED_CLIENT_TOKEN;
  const enc = new TextEncoder().encode(strToHash);
  const digest = await crypto.subtle.digest('SHA-256', enc);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex.toUpperCase();
}

export function parseEdgeBinaryFrame(data) {
  let bytes;
  if (data instanceof Uint8Array) bytes = data;
  else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else throw new Error('invalid binary frame');

  if (bytes.byteLength < 2) {
    return { headerText: '', headers: Object.create(null), path: '', payload: new Uint8Array(0) };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint16(0, false);
  const headerEnd = Math.min(bytes.byteLength, 2 + headerLen);
  const headerText = new TextDecoder('utf-8').decode(bytes.subarray(2, headerEnd));
  const headers = Object.create(null);
  for (const line of headerText.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return {
    headerText,
    headers,
    path: headers.path || '',
    payload: bytes.subarray(headerEnd),
  };
}

function makeRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  let out = '';
  while (out.length < 32) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out.slice(0, 32);
}

function parseTextMessage(raw) {
  const s = String(raw || '');
  const sep = s.indexOf('\r\n\r\n');
  const head = sep >= 0 ? s.slice(0, sep) : s;
  const body = sep >= 0 ? s.slice(sep + 4) : '';
  const headers = Object.create(null);
  for (const line of head.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return { headers, path: headers.path || '', body };
}

function uint8ToBase64(bytes) {
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// L1 in-memory LRU cache + L2 session-storage cache for short words/phrases across SW sleep
const EDGE_CACHE = new Map();
const EDGE_CACHE_MAX = 80;
const EDGE_INFLIGHT = new Map();
const SESSION_CACHE_KEY = 'rvEdgeTtsCacheV1';
const SESSION_CACHE_MAX = 30;
const SESSION_ENTRY_MAX_CHARS = 65000;
let sessionRestored = false;
let sessionRestorePromise = null;
let sessionSaveTimer = null;

// Circuit breaker for offline/throttled resilience
const CIRCUIT_FAIL_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60000;
let consecutiveFailures = 0;
let circuitOpenUntil = 0;

// Lightweight WebSocket keep-alive pool (reused only for real network requests)
const POOL_IDLE_MS = 25000;
let pooledWs = null;
let pooledReady = false;
let pooledConfigSent = false;
let pooledIdleTimer = null;
let pooledConnectPromise = null;
let pooledConnectReject = null;
const pooledTurns = new Map();

function resetPoolIdleTimer() {
  if (pooledIdleTimer) { clearTimeout(pooledIdleTimer); pooledIdleTimer = null; }
  if (!pooledWs || pooledTurns.size > 0) return;
  pooledIdleTimer = setTimeout(() => {
    pooledIdleTimer = null;
    if (pooledTurns.size === 0) teardownPool('idle');
  }, POOL_IDLE_MS);
}

function teardownPool(reason) {
  if (pooledIdleTimer) { clearTimeout(pooledIdleTimer); pooledIdleTimer = null; }
  const ws = pooledWs;
  const rejectConn = pooledConnectReject;
  pooledWs = null;
  pooledReady = false;
  pooledConfigSent = false;
  pooledConnectPromise = null;
  pooledConnectReject = null;
  if (rejectConn) {
    try { rejectConn(new Error(reason || 'Edge TTS 连接已关闭')); } catch (_) {}
  }
  if (pooledTurns.size > 0) {
    const pending = Array.from(pooledTurns.values());
    pooledTurns.clear();
    for (const turn of pending) {
      try { turn.fail(reason || 'Edge TTS 连接已关闭'); } catch (_) {}
    }
  }
  if (ws) {
    try {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
    } catch (_) {}
  }
}

function restoreSessionCacheOnce() {
  if (sessionRestored) return Promise.resolve();
  if (sessionRestorePromise) return sessionRestorePromise;
  sessionRestorePromise = (async () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
        const data = await chrome.storage.session.get(SESSION_CACHE_KEY);
        const list = data && Array.isArray(data[SESSION_CACHE_KEY]) ? data[SESSION_CACHE_KEY] : [];
        for (const item of list) {
          if (item && item.k && item.v && item.v.dataUrl && !EDGE_CACHE.has(item.k)) {
            EDGE_CACHE.set(item.k, item.v);
          }
        }
      }
    } catch (_) {}
    sessionRestored = true;
  })();
  return sessionRestorePromise;
}

function scheduleSessionCacheFlush() {
  if (sessionSaveTimer) return;
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session || typeof chrome.storage.session.set !== 'function') return;
  sessionSaveTimer = setTimeout(() => {
    sessionSaveTimer = null;
    try {
      const compact = [];
      for (const [k, v] of EDGE_CACHE.entries()) {
        if (!v || !v.dataUrl || v.dataUrl.length > SESSION_ENTRY_MAX_CHARS) continue;
        compact.push({
          k,
          v: {
            ok: true,
            dataUrl: v.dataUrl,
            mime: 'audio/mpeg',
            mimeType: 'audio/mpeg',
            voice: v.voice || DEFAULT_VOICE,
            wordBoundaries: Array.isArray(v.wordBoundaries) ? v.wordBoundaries.slice(0, 24) : [],
          },
        });
      }
      const trimmed = compact.slice(-SESSION_CACHE_MAX);
      chrome.storage.session.set({ [SESSION_CACHE_KEY]: trimmed }).catch(() => {});
    } catch (_) {}
  }, 500);
}

function cacheSet(ckey, value) {
  if (!value || !value.ok || !value.dataUrl || value.dataUrl.length >= 400000) return;
  if (EDGE_CACHE.size >= EDGE_CACHE_MAX && !EDGE_CACHE.has(ckey)) {
    EDGE_CACHE.delete(EDGE_CACHE.keys().next().value);
  }
  EDGE_CACHE.set(ckey, value);
  if (value.dataUrl.length <= SESSION_ENTRY_MAX_CHARS) {
    scheduleSessionCacheFlush();
  }
}

function sendSpeechConfig(ws) {
  const ts = new Date().toUTCString();
  const cfgMsg =
    `X-Timestamp:${ts}\r\n` +
    `Content-Type:application/json; charset=utf-8\r\n` +
    `Path:speech.config\r\n\r\n` +
    JSON.stringify({
      context: {
        synthesis: {
          audio: {
            metadataoptions: {
              sentenceBoundaryEnabled: 'false',
              wordBoundaryEnabled: 'true',
            },
            outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
          },
        },
      },
    });
  ws.send(cfgMsg);
}

function sendSsmlTurn(ws, reqId, ssml) {
  const ts = new Date().toUTCString();
  const ssmlMsg =
    `X-RequestId:${reqId}\r\n` +
    `Content-Type:application/ssml+xml\r\n` +
    `X-Timestamp:${ts}\r\n` +
    `Path:ssml\r\n\r\n` +
    ssml;
  ws.send(ssmlMsg);
}

function mergeAudioChunks(audioChunks) {
  let totalLen = 0;
  for (const c of audioChunks) totalLen += c.byteLength;
  if (!totalLen) return '';
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of audioChunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return 'data:audio/mpeg;base64,' + uint8ToBase64(merged);
}

function extractWordBoundaries(body, outArr) {
  try {
    const metaJson = JSON.parse(body);
    const items = Array.isArray(metaJson && metaJson.Metadata) ? metaJson.Metadata : [];
    for (const m of items) {
      if (m && m.Type === 'WordBoundary' && m.Data) {
        outArr.push({
          text: String((m.Data.text && m.Data.text.Text) || m.Data.Text || ''),
          offsetMs: Math.round((Number(m.Data.Offset) || 0) / 10000),
          durationMs: Math.round((Number(m.Data.Duration) || 0) / 10000),
        });
      }
    }
  } catch (_) {}
}

async function ensurePooledSocket(connectTimeoutMs = 3500) {
  if (pooledWs && pooledWs.readyState === 1 && pooledReady) {
    return { ws: pooledWs, reused: true };
  }
  if (pooledConnectPromise) {
    await pooledConnectPromise;
    if (pooledWs && pooledWs.readyState === 1 && pooledReady) {
      return { ws: pooledWs, reused: true };
    }
    throw new Error('Edge TTS 连接已关闭');
  }

  // Synchronously tear down any stale socket, then claim the single in-flight connect slot BEFORE any await
  teardownPool('reconnect');
  let connectWork;
  connectWork = (async () => {
    const connId = makeRequestId();
    const secMsGec = await computeSecMsGec();
    // If another teardown happened while computing Sec-MS-GEC, abort cleanly
    if (pooledConnectPromise !== connectWork) {
      throw new Error('Edge TTS 连接已重置');
    }
    const wsUrl =
      `${EDGE_WS_BASE}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${secMsGec}` +
      `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
      `&ConnectionId=${connId}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    pooledWs = ws;
    pooledReady = false;
    pooledConfigSent = false;

    ws.onmessage = async (ev) => {
      try {
        const raw = ev && ev.data;
        if (typeof raw === 'string') {
          const parsed = parseTextMessage(raw);
          const rid = parsed.headers['x-requestid'] || '';
          const turn = (rid && pooledTurns.get(rid)) || (pooledTurns.size === 1 ? pooledTurns.values().next().value : null);
          if (!turn) return;
          if (parsed.path === 'audio.metadata' && parsed.body) {
            extractWordBoundaries(parsed.body, turn.wordBoundaries);
          } else if (parsed.path === 'turn.end') {
            pooledTurns.delete(turn.reqId);
            turn.complete();
            resetPoolIdleTimer();
          }
          return;
        }
        let binData = raw;
        if (typeof Blob !== 'undefined' && raw instanceof Blob) {
          binData = await raw.arrayBuffer();
        }
        if (binData) {
          const frame = parseEdgeBinaryFrame(binData);
          const rid = frame.headers['x-requestid'] || '';
          const turn = (rid && pooledTurns.get(rid)) || (pooledTurns.size === 1 ? pooledTurns.values().next().value : null);
          if (turn && frame.path === 'audio' && frame.payload && frame.payload.byteLength > 0) {
            turn.audioChunks.push(frame.payload);
          }
        }
      } catch (_) {}
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const ms = Math.max(1000, Math.min(Number(connectTimeoutMs) || 3500, 6000));
      let hsTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pooledConnectReject = null;
        if (pooledWs === ws) teardownPool('Edge TTS 连接超时');
        reject(new Error('Edge TTS 连接超时'));
      }, ms);

      const finish = (ok, err) => {
        if (settled) return;
        settled = true;
        if (hsTimer) { clearTimeout(hsTimer); hsTimer = null; }
        pooledConnectReject = null;
        if (ok) resolve();
        else reject(err instanceof Error ? err : new Error(String(err || 'Edge TTS 连接失败')));
      };

      pooledConnectReject = (err) => finish(false, err);

      ws.onopen = () => {
        if (settled) return;
        pooledReady = true;
        try {
          sendSpeechConfig(ws);
          pooledConfigSent = true;
        } catch (e) {
          if (pooledWs === ws) teardownPool(String((e && e.message) || e));
          finish(false, e);
          return;
        }
        finish(true);
      };
      ws.onerror = () => {
        if (pooledWs === ws) teardownPool('Edge TTS 连接错误');
        finish(false, 'Edge TTS 连接错误');
      };
      ws.onclose = (ev) => {
        const msg = `Edge TTS 连接已关闭 (${ev ? ev.code : 'err'})`;
        if (pooledWs === ws) teardownPool(msg);
        finish(false, msg);
      };
    });

    return ws;
  })();

  pooledConnectPromise = connectWork;
  try {
    const ws = await connectWork;
    return { ws, reused: false };
  } finally {
    if (pooledConnectPromise === connectWork) pooledConnectPromise = null;
  }
}

async function runPooledTurn({ ssml, voice, timeoutMs }) {
  const startAt = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = Math.max(800, timeoutMs - (Date.now() - startAt));
    let conn;
    let raceTimer = null;
    try {
      conn = await Promise.race([
        ensurePooledSocket(remaining),
        new Promise((_, reject) => {
          raceTimer = setTimeout(() => reject(new Error('Edge TTS 连接超时')), remaining);
        }),
      ]);
    } catch (e) {
      return { ok: false, fallback: true, error: String((e && e.message) || e) };
    } finally {
      if (raceTimer) { clearTimeout(raceTimer); raceTimer = null; }
    }
    const ws = conn.ws;
    const reqId = makeRequestId();
    if (pooledIdleTimer) { clearTimeout(pooledIdleTimer); pooledIdleTimer = null; }

    const turnResult = await new Promise((resolve) => {
      let settled = false;
      const audioChunks = [];
      const wordBoundaries = [];
      const budget = Math.max(800, timeoutMs - (Date.now() - startAt));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pooledTurns.delete(reqId);
        // Tear down stalled socket so next call opens cleanly
        if (pooledWs === ws) teardownPool('Edge TTS 请求超时');
        resolve({ ok: false, fallback: true, retryable: false, error: 'Edge TTS 请求超时' });
      }, budget);

      const turn = {
        reqId,
        audioChunks,
        wordBoundaries,
        complete() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const dataUrl = mergeAudioChunks(audioChunks);
          if (!dataUrl) {
            resolve({ ok: false, fallback: true, retryable: conn.reused, error: 'Edge TTS 返回空音频' });
            return;
          }
          resolve({
            ok: true,
            dataUrl,
            mime: 'audio/mpeg',
            mimeType: 'audio/mpeg',
            voice,
            wordBoundaries,
          });
        },
        fail(errMsg) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            fallback: true,
            retryable: conn.reused && audioChunks.length === 0,
            error: String(errMsg || 'Edge TTS 连接错误'),
          });
        },
      };
      pooledTurns.set(reqId, turn);

      try {
        if (!pooledConfigSent) {
          sendSpeechConfig(ws);
          pooledConfigSent = true;
        }
        sendSsmlTurn(ws, reqId, ssml);
      } catch (e) {
        pooledTurns.delete(reqId);
        clearTimeout(timer);
        settled = true;
        if (pooledWs === ws) teardownPool(String((e && e.message) || e));
        resolve({ ok: false, fallback: true, retryable: conn.reused, error: String((e && e.message) || e) });
      }
    });

    if (turnResult.ok || !turnResult.retryable || (Date.now() - startAt) >= timeoutMs - 800) {
      delete turnResult.retryable;
      return turnResult;
    }
    // Reused socket closed before turn started; retry once on fresh socket
    teardownPool('retry');
  }
  return { ok: false, fallback: true, error: 'Edge TTS 请求失败' };
}

async function runSingleShotWs({ ssml, voice, timeoutMs, createWebSocket }) {
  const reqId = makeRequestId();
  const secMsGec = await computeSecMsGec();
  const wsUrl =
    `${EDGE_WS_BASE}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${secMsGec}` +
    `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
    `&ConnectionId=${reqId}`;

  return new Promise((resolve) => {
    let ws = null;
    let settled = false;
    let timer = null;
    const audioChunks = [];
    const wordBoundaries = [];

    const finish = (out) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (ws) {
        try {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
        } catch (_) {}
        ws = null;
      }
      resolve(out);
    };

    const ms = Math.max(800, Number(timeoutMs) || 6000);
    timer = setTimeout(() => {
      finish({ ok: false, fallback: true, error: 'Edge TTS 请求超时' });
    }, ms);

    try {
      ws = createWebSocket(wsUrl);
      if (!ws) {
        finish({ ok: false, fallback: true, error: 'WebSocket 创建失败' });
        return;
      }
      ws.binaryType = 'arraybuffer';
    } catch (e) {
      finish({ ok: false, fallback: true, error: String((e && e.message) || e) });
      return;
    }

    ws.onopen = () => {
      if (settled) return;
      try {
        sendSpeechConfig(ws);
        sendSsmlTurn(ws, reqId, ssml);
      } catch (e) {
        finish({ ok: false, fallback: true, error: String((e && e.message) || e) });
      }
    };

    ws.onmessage = async (ev) => {
      if (settled) return;
      try {
        const raw = ev && ev.data;
        if (typeof raw === 'string') {
          const parsed = parseTextMessage(raw);
          if (parsed.path === 'audio.metadata' && parsed.body) {
            extractWordBoundaries(parsed.body, wordBoundaries);
          } else if (parsed.path === 'turn.end') {
            const dataUrl = mergeAudioChunks(audioChunks);
            if (!dataUrl) {
              finish({ ok: false, fallback: true, error: 'Edge TTS 返回空音频' });
              return;
            }
            finish({
              ok: true,
              dataUrl,
              mime: 'audio/mpeg',
              mimeType: 'audio/mpeg',
              voice,
              wordBoundaries,
            });
          }
          return;
        }

        let binData = raw;
        if (typeof Blob !== 'undefined' && raw instanceof Blob) {
          binData = await raw.arrayBuffer();
        }
        if (binData) {
          const frame = parseEdgeBinaryFrame(binData);
          if (frame.path === 'audio' && frame.payload && frame.payload.byteLength > 0) {
            audioChunks.push(frame.payload);
          }
        }
      } catch (_) {}
    };

    ws.onerror = () => {
      finish({ ok: false, fallback: true, error: 'Edge TTS 连接错误' });
    };

    ws.onclose = (ev) => {
      if (!settled) {
        finish({ ok: false, fallback: true, error: `Edge TTS 连接已关闭 (${ev ? ev.code : 'err'})` });
      }
    };
  });
}

export function resetEdgeTtsCircuit() {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
}

export function getEdgeTtsStats() {
  return {
    cacheSize: EDGE_CACHE.size,
    inflight: EDGE_INFLIGHT.size,
    circuitOpen: Date.now() < circuitOpenUntil,
    consecutiveFailures,
    pooled: !!(pooledWs && pooledWs.readyState === 1),
  };
}

export async function synthesizeEdgeTts({
  text,
  voice = DEFAULT_VOICE,
  accent,
  rate = 1,
  pitch = '+0Hz',
  timeoutMs,
  createWebSocket,
} = {}) {
  try {
    const resolvedVoice = accent ? resolveEdgeVoice(voice, accent) : normalizeVoice(voice);
    const ssml = buildSsml({ text, voice: resolvedVoice, rate, pitch });
    if (!ssml) return { ok: false, fallback: true, error: 'empty text' };

    const isMock = typeof createWebSocket === 'function';
    const cleanStr = String(text || '').trim();
    const adaptiveTimeout = Number(timeoutMs) > 0
      ? Math.max(800, Number(timeoutMs))
      : (cleanStr.length <= 60 ? 2800 : 6000);

    if (isMock) {
      return await runSingleShotWs({
        ssml,
        voice: resolvedVoice,
        timeoutMs: adaptiveTimeout,
        createWebSocket,
      });
    }

    const ckey = resolvedVoice + '|' + normalizeRate(rate) + '|' + normalizePitch(pitch) + '|' + cleanStr;
    if (EDGE_CACHE.has(ckey)) {
      const hit = EDGE_CACHE.get(ckey);
      EDGE_CACHE.delete(ckey);
      EDGE_CACHE.set(ckey, hit);
      return { ...hit, mime: hit.mime || 'audio/mpeg', mimeType: hit.mimeType || 'audio/mpeg', voice: hit.voice || resolvedVoice, cached: true };
    }

    await restoreSessionCacheOnce();
    if (EDGE_CACHE.has(ckey)) {
      const hit = EDGE_CACHE.get(ckey);
      EDGE_CACHE.delete(ckey);
      EDGE_CACHE.set(ckey, hit);
      return { ...hit, mime: hit.mime || 'audio/mpeg', mimeType: hit.mimeType || 'audio/mpeg', voice: hit.voice || resolvedVoice, cached: true };
    }

    // Offline fast-fail: 0ms handoff to local speechSynthesis
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, offline: true, fallback: true, voice: resolvedVoice, error: '离线状态，已切换本地朗读' };
    }

    // Circuit breaker: avoid repeated timeouts when Microsoft TTS is unreachable/throttled
    if (Date.now() < circuitOpenUntil) {
      return { ok: false, circuitOpen: true, fallback: true, voice: resolvedVoice, error: 'Edge TTS 暂不可用，已切换本地朗读' };
    }

    // In-flight deduplication
    if (EDGE_INFLIGHT.has(ckey)) {
      return await EDGE_INFLIGHT.get(ckey);
    }

    const workPromise = (async () => {
      const result = await runPooledTurn({
        ssml,
        voice: resolvedVoice,
        timeoutMs: adaptiveTimeout,
      });
      if (result && result.ok && result.dataUrl) {
        consecutiveFailures = 0;
        circuitOpenUntil = 0;
        cacheSet(ckey, result);
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= CIRCUIT_FAIL_THRESHOLD) {
          circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
        }
      }
      return result;
    })();

    EDGE_INFLIGHT.set(ckey, workPromise);
    try {
      return await workPromise;
    } finally {
      if (EDGE_INFLIGHT.get(ckey) === workPromise) EDGE_INFLIGHT.delete(ckey);
    }
  } catch (e) {
    return { ok: false, fallback: true, error: String((e && e.message) || e) };
  }
}

export async function prefetchEdgeTts(items, defaults = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { ok: true, queued: 0 };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: true, queued: 0, offline: true };
  }
  if (Date.now() < circuitOpenUntil) {
    return { ok: true, queued: 0, circuitOpen: true };
  }
  const cappedList = list.slice(0, 3);
  let queued = 0;
  for (const raw of cappedList) {
    const item = typeof raw === 'string' ? { text: raw } : (raw || {});
    const text = String(item.text || '').trim();
    if (!text) continue;
    queued += 1;
    void synthesizeEdgeTts({
      text,
      voice: item.voice || defaults.voice || DEFAULT_VOICE,
      accent: item.accent || defaults.accent,
      rate: item.rate != null ? item.rate : defaults.rate,
      pitch: item.pitch || defaults.pitch,
      timeoutMs: item.timeoutMs || (text.length <= 60 ? 2500 : 5000),
    }).catch(() => {});
  }
  return { ok: true, queued };
}
