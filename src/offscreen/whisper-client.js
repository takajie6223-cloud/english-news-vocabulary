// Whisper HTTP client with timeout cancellation and LocalAgreement-2 LCP prefix stabilization
import {
  SAMPLE_RATE,
  OVERLAP_FRAMES,
  FRAME_SAMPLES,
  cleanTranscript,
  concatFloat32,
  encodeWav16k,
  stepVadFrame,
  trimSpeechFront,
} from './vad-ring.js';

export const INTERIM_INTERVAL_MS = 750;
export const WHISPER_INTERIM_TIMEOUT_MS = 6000;
export const WHISPER_FINAL_TIMEOUT_MS = 20000;

function normalizeToken(tok) {
  return String(tok || '').toLowerCase().replace(/^[^\w']+|[^\w']+$/g, '');
}

function longestCommonWordPrefix(prevWords, curWords) {
  const limit = Math.min(prevWords.length, curWords.length);
  let i = 0;
  while (i < limit) {
    const a = normalizeToken(prevWords[i]);
    const b = normalizeToken(curWords[i]);
    if (!a || !b || a !== b) break;
    i += 1;
  }
  return i;
}

export function dedupLeadingOverlap(prevText, nextText) {
  const prev = String(prevText || '').trim();
  const next = String(nextText || '').trim();
  if (!prev || !next) return next;
  const pWords = prev.split(/\s+/).filter(Boolean);
  const nWords = next.split(/\s+/).filter(Boolean);
  const maxK = Math.min(4, pWords.length, nWords.length - 1);
  for (let k = maxK; k >= 1; k--) {
    let match = true;
    for (let j = 0; j < k; j++) {
      if (normalizeToken(pWords[pWords.length - k + j]) !== normalizeToken(nWords[j])) {
        match = false;
        break;
      }
    }
    if (match) {
      return nWords.slice(k).join(' ').trim();
    }
  }
  return next;
}

function findCommitSamplesFromSegments(meta, lcpWordCount, totalSamples) {
  if (!meta) return null;
  if (Array.isArray(meta.words) && meta.words.length >= lcpWordCount) {
    const w = meta.words[lcpWordCount - 1];
    const endSec = w && Number(w.end);
    if (isFinite(endSec) && endSec > 0.4) {
      return Math.floor(endSec * SAMPLE_RATE);
    }
  }
  if (Array.isArray(meta.segments) && meta.segments.length > 1) {
    let acc = 0;
    for (let i = 0; i < meta.segments.length; i++) {
      const seg = meta.segments[i];
      const segWords = String((seg && seg.text) || '').trim().split(/\s+/).filter(Boolean).length;
      acc += segWords;
      const endSec = seg && Number(seg.end);
      if (acc >= lcpWordCount && isFinite(endSec) && endSec > 0.4) {
        const s = Math.floor(endSec * SAMPLE_RATE);
        if (s < totalSamples - OVERLAP_FRAMES * FRAME_SAMPLES) return s;
        break;
      }
    }
  }
  return null;
}

export function createWhisperClient({ getCfg, isSessionActive, emit, ring, vadState, getSileroVadFn }) {
  let lastInterimAt = 0;
  let interimCtrl = null;
  let inferQueue = Promise.resolve();
  let lastCommittedText = '';
  let rollingContext = '';
  let prevInterimWords = [];
  let consecutiveErrors = 0;
  let backoffUntil = 0;

  function reset() {
    if (interimCtrl) {
      try { interimCtrl.abort(); } catch (_) {}
      interimCtrl = null;
    }
    lastInterimAt = 0;
    lastCommittedText = '';
    rollingContext = '';
    prevInterimWords = [];
    consecutiveErrors = 0;
    backoffUntil = 0;
  }

  function buildPrompt(cfg) {
    const base = String((cfg && (cfg.initialPrompt || cfg.keyterms)) || '').trim();
    const ctx = rollingContext.slice(-120).trim();
    if (base && ctx) return (base + '. ' + ctx).slice(0, 240);
    return (base || ctx).slice(0, 240);
  }

  function appendRollingContext(text) {
    if (!text) return;
    rollingContext = (rollingContext ? rollingContext + ' ' + text : text).slice(-160).trim();
  }

  async function callHttp(samples, externalSignal, timeoutMs = WHISPER_FINAL_TIMEOUT_MS) {
    const cfg = getCfg();
    const ac = new AbortController();
    let timedOut = false;
    const onExtAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      externalSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);

    try {
      const blob = encodeWav16k(samples);
      const form = new FormData();
      form.append('file', blob, 'chunk.wav');
      form.append('response_format', 'json');
      form.append('temperature', '0.0');
      form.append('language', 'en');
      const url = cfg.whisperUrl || 'http://127.0.0.1:18080/inference';
      if (!/\/inference$/i.test(url)) {
        form.append('model', cfg.whisperModel || 'whisper-1');
      }
      const promptText = buildPrompt(cfg);
      if (promptText) {
        form.append('prompt', promptText);
      }
      const headers = {};
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      const res = await fetch(url, { method: 'POST', headers, body: form, signal: ac.signal });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${msg.slice(0, 80)}`.trim());
      }
      const data = await res.json();
      const text = cleanTranscript(data && (data.text || (data.result && data.result.text)));
      return {
        text,
        words: data && Array.isArray(data.words) ? data.words : null,
        segments: data && Array.isArray(data.segments) ? data.segments : null,
      };
    } catch (err) {
      if (timedOut) {
        const te = new Error(`Whisper 请求超时 (${Math.round(timeoutMs / 1000)}s)`);
        te.name = 'TimeoutError';
        throw te;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        try { externalSignal.removeEventListener('abort', onExtAbort); } catch (_) {}
      }
    }
  }

  function markRecovered(sid) {
    if (consecutiveErrors > 0 && isSessionActive(sid)) {
      consecutiveErrors = 0;
      backoffUntil = 0;
      emit('state', { active: true, status: 'listening', backend: 'whisper', error: '' });
    }
  }

  function runInterim(samples, sid) {
    if (interimCtrl || !isSessionActive(sid)) return;
    if (Date.now() < backoffUntil) return;
    const ctrl = new AbortController();
    interimCtrl = ctrl;
    const snap = samples.slice();
    const cfg = getCfg();
    callHttp(snap, ctrl.signal, WHISPER_INTERIM_TIMEOUT_MS)
      .then(async (result) => {
        if (!isSessionActive(sid) || ctrl.signal.aborted) return;
        markRecovered(sid);
        const text = result && result.text;
        if (!text) return;
        const words = text.split(/\s+/).filter(Boolean);
        // LocalAgreement-2: commit stable leading prefix once >=3 words match across consecutive interim windows and audio >= 2.5s
        const lcp = longestCommonWordPrefix(prevInterimWords, words);
        prevInterimWords = words;
        const minSafeSamples = SAMPLE_RATE * 2.5;
        if (lcp >= 3 && words.length > lcp + 1 && snap.length >= minSafeSamples && vadState.speechDetected) {
          const prefixWords = words.slice(0, lcp);
          const prefixText = dedupLeadingOverlap(lastCommittedText, prefixWords.join(' '));
          if (prefixText && prefixText !== lastCommittedText) {
            const tsCut = findCommitSamplesFromSegments(result, lcp, snap.length);
            const frac = Math.min(0.65, Math.max(0.25, lcp / words.length));
            const maxCut = snap.length - OVERLAP_FRAMES * FRAME_SAMPLES;
            const commitSamplesLen = Math.min(maxCut, tsCut != null ? tsCut : Math.floor(snap.length * frac));
            if (commitSamplesLen >= SAMPLE_RATE * 0.7) {
              lastCommittedText = prefixText;
              appendRollingContext(prefixText);
              const prefixAudio = snap.subarray(0, commitSamplesLen);
              trimSpeechFront(vadState, commitSamplesLen);
              prevInterimWords = words.slice(lcp);
              const clipMeta = await ring.persistClip(prefixAudio, prefixText, cfg.tabUrl);
              if (!isSessionActive(sid)) return;
              emit('text', {
                text: prefixText,
                isFinal: true,
                ...(clipMeta ? { utteranceId: clipMeta.utteranceId, durationMs: clipMeta.durationMs } : {}),
              });
              const tailText = words.slice(lcp).join(' ');
              if (tailText) emit('text', { text: tailText, isFinal: false });
              return;
            }
          }
        }
        emit('text', { text, isFinal: false });
      })
      .catch((err) => {
        if (err && err.name === 'AbortError') return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          const delay = Math.min(15000, 3000 * Math.pow(2, consecutiveErrors - 3));
          backoffUntil = Date.now() + delay;
        }
      })
      .finally(() => {
        if (interimCtrl === ctrl) interimCtrl = null;
      });
  }

  function enqueueFinal(samples, sid) {
    if (interimCtrl) {
      try { interimCtrl.abort(); } catch (_) {}
      interimCtrl = null;
    }
    prevInterimWords = [];
    if (Date.now() < backoffUntil) return;
    const snap = samples.slice();
    const cfg = getCfg();
    inferQueue = inferQueue.then(async () => {
      if (!isSessionActive(sid)) return;
      try {
        const result = await callHttp(snap, null, WHISPER_FINAL_TIMEOUT_MS);
        if (!isSessionActive(sid)) return;
        markRecovered(sid);
        const rawText = result && result.text;
        const text = dedupLeadingOverlap(lastCommittedText, rawText);
        if (text && text !== lastCommittedText) {
          lastCommittedText = text;
          appendRollingContext(text);
          const clipMeta = await ring.persistClip(snap, text, cfg.tabUrl);
          if (!isSessionActive(sid)) return;
          emit('text', {
            text,
            isFinal: true,
            ...(clipMeta ? { utteranceId: clipMeta.utteranceId, durationMs: clipMeta.durationMs } : {}),
          });
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (!isSessionActive(sid)) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          const delay = Math.min(15000, 3000 * Math.pow(2, consecutiveErrors - 3));
          backoffUntil = Date.now() + delay;
        }
        const msg = String((err && err.message) || err || 'Whisper 连接失败');
        const isNet = /failed to fetch|networkerror|econnrefused/i.test(msg);
        emit('state', {
          active: true,
          status: 'error',
          errorCode: isNet ? 'whisper_offline' : 'whisper_error',
          error: isNet
            ? `未连接到本地 Whisper 服务（${cfg.whisperUrl || 'http://127.0.0.1:18080/inference'}）`
            : '语音服务连接失败：' + msg,
        });
      }
    }).catch(() => {});
  }

  function handleFrame(samples, rms, zcr, sid) {
    const sileroFn = typeof getSileroVadFn === 'function' ? getSileroVadFn() : null;
    const res = stepVadFrame(vadState, samples, rms, zcr, sileroFn);
    const now = Date.now();
    if (res.action === 'onset') {
      lastInterimAt = now;
      prevInterimWords = [];
      return;
    }
    if (res.action === 'drop') {
      prevInterimWords = [];
      return;
    }
    if (res.action === 'commit') {
      if (res.keepActive) lastInterimAt = now;
      enqueueFinal(res.samples, sid);
      return;
    }
    if (res.action === 'collect') {
      if (vadState.speechSamples >= SAMPLE_RATE * 0.7 && now - lastInterimAt >= INTERIM_INTERVAL_MS && !interimCtrl) {
        lastInterimAt = now;
        const merged = concatFloat32(vadState.speechChunks, vadState.speechSamples);
        runInterim(merged, sid);
      }
    }
  }

  return { reset, handleFrame };
}
