// Offscreen audio capture orchestrator (Deepgram Streaming WS + Whisper HTTP)
import { createRingBuffer, createVadState, resetVadState } from './vad-ring.js';
import { createWhisperClient } from './whisper-client.js';
import { createDeepgramClient } from './deepgram-client.js';

(function () {
  let active = false;
  let stream = null;
  let audioCtx = null;
  let sourceNode = null;
  let workletNode = null;
  let sinkGain = null;
  let sessionId = 0;
  let swPort = null;
  let sileroVadFn = null;
  let keepAliveTimer = null;

  let cfg = {
    backend: 'whisper',
    whisperUrl: 'http://127.0.0.1:18080/inference',
    whisperModel: 'whisper-1',
    deepgramModel: 'nova-3',
    apiKey: '',
    keyterms: '',
    initialPrompt: '',
    tabUrl: '',
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.__rvSetSileroVad = (fn) => {
      sileroVadFn = typeof fn === 'function' ? fn : null;
    };
  }

  const ring = createRingBuffer();
  const vadState = createVadState();

  function isSessionActive(sid) {
    return active && sid === sessionId;
  }

  function updateKeyterms(msg) {
    const rawTerms = Array.isArray(msg && msg.keyterms)
      ? msg.keyterms.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 25).join(', ')
      : String((msg && msg.keyterms) || '').trim();
    const nextPrompt = String((msg && msg.initialPrompt) || rawTerms || '').trim().slice(0, 240);
    const keytermsChanged = rawTerms !== cfg.keyterms;
    cfg.keyterms = rawTerms;
    cfg.initialPrompt = nextPrompt;
    if (active && cfg.backend === 'deepgram' && keytermsChanged) {
      deepgramClient.reconnect(sessionId);
    }
    return { ok: true, keyterms: cfg.keyterms, initialPrompt: cfg.initialPrompt };
  }

  function ensurePort() {
    if (swPort) return swPort;
    try {
      if (!chrome.runtime || typeof chrome.runtime.connect !== 'function') return null;
      const p = chrome.runtime.connect({ name: 'rv-livecap-port' });
      p.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === 'OFFSCREEN_CAP_START') {
          startCapture(msg).catch(() => {});
        } else if (msg.type === 'OFFSCREEN_CAP_STOP') {
          stopCapture().catch(() => {});
        } else if (msg.type === 'OFFSCREEN_UPDATE_KEYTERMS') {
          updateKeyterms(msg);
        } else if (msg.type === 'OFFSCREEN_PERSIST_CLIP' && msg.utteranceId) {
          ring.flushClipToIdb(msg.utteranceId).catch(() => {});
        }
      });
      p.onDisconnect.addListener(() => {
        if (swPort === p) swPort = null;
        if (active) {
          setTimeout(() => { if (active) ensurePort(); }, 500);
        }
      });
      swPort = p;
      return p;
    } catch (_) {
      return null;
    }
  }

  function emit(type, payload) {
    const msg = { type: 'OFFSCREEN_CAP_EVENT', event: type, ...(payload || {}) };
    const p = ensurePort();
    if (p) {
      try {
        p.postMessage(msg);
        return;
      } catch (_) {
        swPort = null;
      }
    }
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (_) {}
  }

  const whisperClient = createWhisperClient({
    getCfg: () => cfg,
    isSessionActive,
    emit,
    ring,
    vadState,
    getSileroVadFn: () => sileroVadFn,
  });

  const deepgramClient = createDeepgramClient({
    getCfg: () => cfg,
    isSessionActive,
    emit,
    ring,
  });

  async function stopCapture() {
    sessionId++;
    active = false;
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    whisperClient.reset();
    deepgramClient.reset();
    if (workletNode) {
      try { workletNode.disconnect(); } catch (_) {}
      workletNode = null;
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch (_) {}
      sourceNode = null;
    }
    if (sinkGain) {
      try { sinkGain.disconnect(); } catch (_) {}
      sinkGain = null;
    }
    if (audioCtx) {
      try { await audioCtx.close(); } catch (_) {}
      audioCtx = null;
    }
    if (stream) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      stream = null;
    }
    resetVadState(vadState);
    ring.reset();
  }

  async function startCapture(msg) {
    await stopCapture();
    const sid = ++sessionId;
    active = true;
    ensurePort();
    cfg = {
      backend: msg.backend === 'deepgram' ? 'deepgram' : 'whisper',
      whisperUrl: String(msg.whisperUrl || 'http://127.0.0.1:18080/inference').trim(),
      whisperModel: String(msg.whisperModel || 'whisper-1').trim(),
      deepgramModel: String(msg.deepgramModel || 'nova-3').trim() || 'nova-3',
      apiKey: String(msg.apiKey || '').trim(),
      keyterms: String(msg.keyterms || '').trim(),
      initialPrompt: String(msg.initialPrompt || msg.keyterms || '').trim().slice(0, 240),
      tabUrl: String(msg.tabUrl || '').trim(),
    };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: msg.streamId,
          },
        },
        video: false,
      });
    } catch (e) {
      await stopCapture();
      emit('state', { active: false, status: 'error', error: '无法捕获标签页音频：' + String((e && e.message) || e) });
      return { ok: false, error: String((e && e.message) || e) };
    }

    if (!active || sid !== sessionId) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      stream = null;
      return { ok: false, error: 'cancelled' };
    }

    try {
      audioCtx = new AudioContext({ latencyHint: 'playback' });
      sourceNode = audioCtx.createMediaStreamSource(stream);
      // Passthrough to speakers so tab audio is NOT muted during tabCapture
      sourceNode.connect(audioCtx.destination);

      await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('src/offscreen/pcm-processor.js'));
      if (!active || sid !== sessionId) {
        await stopCapture();
        return { ok: false, error: 'cancelled' };
      }

      workletNode = new AudioWorkletNode(audioCtx, 'rv-pcm-processor');
      sinkGain = audioCtx.createGain();
      sinkGain.gain.value = 0; // keep worklet graph pulled without double audio output
      sourceNode.connect(workletNode);
      workletNode.connect(sinkGain);
      sinkGain.connect(audioCtx.destination);

      workletNode.port.onmessage = (ev) => {
        if (!active || sid !== sessionId || !ev.data || !ev.data.samples) return;
        const { samples, rms, zcr } = ev.data;
        ring.write(samples);
        if (cfg.backend === 'deepgram') {
          deepgramClient.handleFrame(samples);
        } else {
          whisperClient.handleFrame(samples, rms, zcr, sid);
        }
      };

      if (cfg.backend === 'deepgram') {
        deepgramClient.open(sid);
      } else {
        emit('state', { active: true, status: 'listening', backend: 'whisper' });
      }
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      keepAliveTimer = setInterval(() => {
        if (!active || sid !== sessionId) return;
        const p = ensurePort();
        if (p) {
          try { p.postMessage({ type: 'OFFSCREEN_CAP_PING' }); } catch (_) { swPort = null; }
        }
      }, 20000);
      return { ok: true };
    } catch (e) {
      await stopCapture();
      emit('state', { active: false, status: 'error', error: '音频管线初始化失败：' + String((e && e.message) || e) });
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'OFFSCREEN_CAP_START') {
      startCapture(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
    if (msg.type === 'OFFSCREEN_CAP_STOP') {
      stopCapture().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'OFFSCREEN_UPDATE_KEYTERMS') {
      sendResponse(updateKeyterms(msg));
      return false;
    }
    if (msg.type === 'OFFSCREEN_PERSIST_CLIP') {
      ring.flushClipToIdb(msg.utteranceId)
        .then((ok) => sendResponse({ ok: !!ok }), () => sendResponse({ ok: false }));
      return true;
    }
  });
})();
