// Deepgram streaming WebSocket client with nova-3/nova-2 keyterm/keyword mapping, KeepAlive, backoff reconnect, and sample-accurate clip alignment
import { SAMPLE_RATE, cleanTranscript, floatToInt16 } from './vad-ring.js';

const DG_PENDING_MAX_FRAMES = 20; // 2s ring while connecting/reconnecting
const DG_KEEPALIVE_MS = 8000;
const DG_BACKOFF_MS = [1000, 2000, 4000, 8000, 8000];

export function buildDeepgramUrl(cfg) {
  const model = String(cfg.deepgramModel || 'nova-3').trim() || 'nova-3';
  const u = new URL('wss://api.deepgram.com/v1/listen');
  u.searchParams.set('model', model);
  u.searchParams.set('language', 'en');
  u.searchParams.set('smart_format', 'true');
  u.searchParams.set('interim_results', 'true');
  u.searchParams.set('punctuate', 'true');
  u.searchParams.set('encoding', 'linear16');
  u.searchParams.set('sample_rate', String(SAMPLE_RATE));
  u.searchParams.set('channels', '1');
  u.searchParams.set('endpointing', '400');
  u.searchParams.set('vad_events', 'true');
  u.searchParams.set('utterance_end_ms', '1000');
  const rawTerms = String(cfg.keyterms || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 25);
  const isNova2 = /^nova-2/i.test(model);
  for (const term of rawTerms) {
    if (isNova2) u.searchParams.append('keywords', term + ':2');
    else u.searchParams.append('keyterm', term);
  }
  return u.toString();
}

export function createDeepgramClient({ getCfg, isSessionActive, emit, ring }) {
  let dgWs = null;
  let dgReady = false;
  let dgPendingPcm = [];
  let dgKeepAliveTimer = null;
  let dgReconnectTimer = null;
  let dgRetries = 0;

  // Monotonic sample accounting for accurate clip alignment across WS jitter
  let dgSentSamples = 0;
  let dgAnchorRingSample = 0;
  let dgSentAtAnchor = 0;
  let dgOpenPerfMs = 0;

  function clearTimers() {
    if (dgKeepAliveTimer) {
      clearInterval(dgKeepAliveTimer);
      dgKeepAliveTimer = null;
    }
    if (dgReconnectTimer) {
      clearTimeout(dgReconnectTimer);
      dgReconnectTimer = null;
    }
  }

  function reset() {
    clearTimers();
    dgRetries = 0;
    dgSentSamples = 0;
    dgAnchorRingSample = 0;
    dgSentAtAnchor = 0;
    dgOpenPerfMs = 0;
    if (dgWs) {
      const ws = dgWs;
      dgWs = null;
      dgReady = false;
      dgPendingPcm = [];
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        ws.close(1000);
      } catch (_) {}
    } else {
      dgReady = false;
      dgPendingPcm = [];
    }
  }

  function open(sid) {
    clearTimers();
    const cfg = getCfg();
    if (!cfg.apiKey) {
      emit('state', { active: true, status: 'error', error: 'Deepgram 模式缺少 API Key，请在设置 → 实时取词字幕填写' });
      return;
    }
    const url = buildDeepgramUrl(cfg);
    let ws;
    try {
      ws = new WebSocket(url, ['token', cfg.apiKey]);
      ws.binaryType = 'arraybuffer';
      dgWs = ws;
    } catch (e) {
      emit('state', { active: true, status: 'error', error: 'WebSocket 创建失败：' + String((e && e.message) || e) });
      return;
    }
    ws.onopen = () => {
      if (!isSessionActive(sid) || dgWs !== ws) return;
      dgReady = true;
      dgRetries = 0;
      dgOpenPerfMs = performance.now();
      // Anchor the Deepgram audio stream position against the ring buffer's monotonic sample counter
      const queuedSamples = dgPendingPcm.reduce((sum, buf) => sum + Math.floor(buf.byteLength / 2), 0);
      dgSentAtAnchor = dgSentSamples - queuedSamples;
      dgAnchorRingSample = Math.max(0, ring.getTotalSamples() - queuedSamples);
      emit('state', { active: true, status: 'listening', backend: 'deepgram' });
      while (dgPendingPcm.length && ws.readyState === WebSocket.OPEN) {
        ws.send(dgPendingPcm.shift());
      }
      dgKeepAliveTimer = setInterval(() => {
        if (!isSessionActive(sid) || dgWs !== ws) return;
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'KeepAlive' })); } catch (_) {}
        }
      }, DG_KEEPALIVE_MS);
    };
    ws.onmessage = async (ev) => {
      if (!isSessionActive(sid) || dgWs !== ws) return;
      try {
        const d = JSON.parse(String(ev.data || '{}'));
        const alt = d && d.channel && Array.isArray(d.channel.alternatives) ? d.channel.alternatives[0] : null;
        const text = cleanTranscript(alt && alt.transcript);
        if (!text) return;
        const isFinal = !!(d.is_final || d.speech_final);
        if (!isFinal) {
          emit('text', { text, isFinal: false });
          return;
        }
        let clipSamples = null;
        const hasTimestamps = typeof d.start === 'number' && isFinite(d.start) && typeof d.duration === 'number' && d.duration > 0;
        if (hasTimestamps) {
          const segStartOffset = Math.max(0, Math.round(d.start * SAMPLE_RATE));
          const segDurSamples = Math.min(SAMPLE_RATE * 15, Math.max(Math.round(SAMPLE_RATE * 0.6), Math.round((d.duration + 0.25) * SAMPLE_RATE)));
          const ringStart = dgAnchorRingSample + segStartOffset;
          const ringEnd = ringStart + segDurSamples;
          clipSamples = ring.readRange(ringStart, ringEnd);
        }
        if (!clipSamples || clipSamples.length < SAMPLE_RATE * 0.4) {
          const elapsedSec = dgOpenPerfMs ? Math.min(12, Math.max(1.5, (performance.now() - dgOpenPerfMs) / 1000)) : 4;
          const durSamples = typeof d.duration === 'number' && d.duration > 0
            ? Math.round(Math.min(15, Math.max(1.0, d.duration + 0.3)) * SAMPLE_RATE)
            : Math.round(elapsedSec * SAMPLE_RATE);
          clipSamples = ring.readLast(durSamples);
        }
        const clipMeta = clipSamples && clipSamples.length >= SAMPLE_RATE * 0.4
          ? await ring.persistClip(clipSamples, text, getCfg().tabUrl)
          : null;
        if (!isSessionActive(sid)) return;
        emit('text', {
          text,
          isFinal: true,
          ...(clipMeta ? { utteranceId: clipMeta.utteranceId, durationMs: clipMeta.durationMs } : {}),
        });
      } catch (_) {}
    };
    ws.onerror = () => {
      if (!isSessionActive(sid) || dgWs !== ws) return;
      emit('state', { active: true, status: 'error', error: 'Deepgram 连接错误，正在检查重连…' });
    };
    ws.onclose = (ev) => {
      if (dgWs === ws) {
        dgReady = false;
        dgWs = null;
      }
      clearTimers();
      if (!isSessionActive(sid)) return;
      if (ev && ev.code === 1000) return;
      const nonRetryable = ev && (ev.code === 4001 || ev.code === 4003 || ev.code === 1008);
      if (!nonRetryable && dgRetries < DG_BACKOFF_MS.length) {
        const delay = DG_BACKOFF_MS[dgRetries++];
        emit('state', {
          active: true,
          status: 'starting',
          error: `Deepgram 断开 (${ev ? ev.code : 'net'})，${Math.round(delay / 1000)}s 后重连 (${dgRetries}/${DG_BACKOFF_MS.length})`,
        });
        dgReconnectTimer = setTimeout(() => {
          dgReconnectTimer = null;
          if (isSessionActive(sid)) open(sid);
        }, delay);
      } else {
        emit('state', { active: true, status: 'error', error: `Deepgram 连接已断开 (${ev ? ev.code : 'err'})` });
      }
    };
  }

  function handleFrame(samples) {
    const pcm = floatToInt16(samples);
    dgSentSamples += samples.length;
    if (dgWs && dgReady && dgWs.readyState === WebSocket.OPEN) {
      dgWs.send(pcm.buffer);
    } else {
      if (dgPendingPcm.length >= DG_PENDING_MAX_FRAMES) {
        dgPendingPcm.shift();
      }
      dgPendingPcm.push(pcm.buffer);
    }
  }

  function reconnect(sid) {
    clearTimers();
    dgRetries = 0;
    if (dgWs) {
      const ws = dgWs;
      dgWs = null;
      dgReady = false;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        ws.close(1000);
      } catch (_) {}
    }
    if (isSessionActive(sid)) open(sid);
  }

  return { reset, open, reconnect, handleFrame };
}
