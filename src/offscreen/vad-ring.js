// Offscreen circular PCM ring buffer, WAV encoder, adaptive VAD + ZCR + 1s RMS variance gate, and IDB clip persistence
import { putMediaClip, pruneUnusedMedia } from '../lib/idb.js';

export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 1600; // 100ms
export const OVERLAP_FRAMES = 6; // 0.6s overlap on max-utterance split
export const SILENCE_COMMIT_MS = 420;
export const SPEECH_HOLD_MS = 260;
export const MIN_COMMIT_SAMPLES = SAMPLE_RATE * 0.65;
export const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 9;
export const RING_CAP = SAMPLE_RATE * 30;
const MEM_CLIPS_MAX = 30;

export function createRingBuffer() {
  const buf = new Float32Array(RING_CAP);
  let writePos = 0;
  let filled = 0;
  let totalSamples = 0;
  let lastPruneAt = 0;
  const memClips = new Map();

  function reset() {
    buf.fill(0);
    writePos = 0;
    filled = 0;
    totalSamples = 0;
    memClips.clear();
  }

  function write(samples) {
    if (!samples || !samples.length) return;
    const len = samples.length;
    totalSamples += len;
    if (len >= RING_CAP) {
      buf.set(samples.subarray(len - RING_CAP), 0);
      writePos = 0;
      filled = RING_CAP;
      return;
    }
    const first = Math.min(len, RING_CAP - writePos);
    buf.set(samples.subarray(0, first), writePos);
    if (first < len) {
      buf.set(samples.subarray(first), 0);
    }
    writePos = (writePos + len) % RING_CAP;
    filled = Math.min(RING_CAP, filled + len);
  }

  function readLast(numSamples) {
    const take = Math.min(Math.max(0, Math.floor(numSamples)), filled);
    const out = new Float32Array(take);
    if (!take) return out;
    const start = (writePos - take + RING_CAP) % RING_CAP;
    const first = Math.min(take, RING_CAP - start);
    out.set(buf.subarray(start, start + first), 0);
    if (first < take) {
      out.set(buf.subarray(0, take - first), first);
    }
    return out;
  }

  function readRange(startSample, endSample) {
    const oldestSample = totalSamples - filled;
    const s = Math.max(oldestSample, Math.floor(startSample));
    const e = Math.min(totalSamples, Math.floor(endSample));
    const take = Math.max(0, e - s);
    if (!take) return new Float32Array(0);
    const offsetFromEnd = totalSamples - s;
    const startIdx = (writePos - offsetFromEnd + RING_CAP * 2) % RING_CAP;
    const out = new Float32Array(take);
    const first = Math.min(take, RING_CAP - startIdx);
    out.set(buf.subarray(startIdx, startIdx + first), 0);
    if (first < take) {
      out.set(buf.subarray(0, take - first), first);
    }
    return out;
  }

  function getTotalSamples() {
    return totalSamples;
  }

  async function persistClip(samples, text, tabUrl, opts = {}) {
    if (!samples || !samples.length || !text) return null;
    try {
      const utteranceId = 'utt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const durationMs = Math.round((samples.length / SAMPLE_RATE) * 1000);
      const copy = samples instanceof Float32Array ? samples.slice() : new Float32Array(samples);
      if (memClips.size >= MEM_CLIPS_MAX) {
        memClips.delete(memClips.keys().next().value);
      }
      memClips.set(utteranceId, {
        utteranceId,
        samples: copy,
        durationMs,
        text,
        url: tabUrl || '',
        createdAt: Date.now(),
        persisted: false,
      });
      if (opts && opts.eagerPersist) {
        await flushClipToIdb(utteranceId);
      }
      return { utteranceId, durationMs };
    } catch (_) {
      return null;
    }
  }

  async function flushClipToIdb(utteranceId) {
    const rec = memClips.get(String(utteranceId || ''));
    if (!rec) return false;
    if (rec.persisted) return true;
    try {
      const blob = encodeWav16k(rec.samples);
      await putMediaClip({
        utteranceId: rec.utteranceId,
        cardId: '',
        blob,
        mimeType: 'audio/wav',
        durationMs: rec.durationMs,
        text: rec.text,
        url: rec.url,
        createdAt: rec.createdAt,
      });
      rec.persisted = true;
      const now = Date.now();
      if (now - lastPruneAt > 60000) {
        lastPruneAt = now;
        pruneUnusedMedia().catch(() => {});
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function getMemClip(utteranceId) {
    return memClips.get(String(utteranceId || '')) || null;
  }

  return { reset, write, readLast, readRange, getTotalSamples, persistClip, flushClipToIdb, getMemClip };
}

export function floatToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export function concatFloat32(chunks, totalLen) {
  const out = new Float32Array(totalLen);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (offset + c.length > totalLen) {
      out.set(c.subarray(0, totalLen - offset), offset);
      break;
    }
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function encodeWav16k(samples) {
  const pcm = floatToInt16(samples);
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataBytes, true);
  new Uint8Array(buf, 44).set(new Uint8Array(pcm.buffer));
  return new Blob([buf], { type: 'audio/wav' });
}

const WHISPER_HALLUCINATION_RE = /^(?:thank(?:s| you)(?: so much| very much)? for watching[.!]*|please (?:like and )?subscribe(?: to (?:my|the) channel)?[.!]*|like and subscribe[.!]*|see you (?:in the )?next (?:time|video)[.!]*|subtitles? by .*|transcribed by .*|captions? by .*|www\.amara\.org|you[.!?]*|bye[.!?]*|mbc.*|hmm+\.?|uh+\.?|um+\.?)$/i;

export function cleanTranscript(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/^(\[.*?\]|\(.*?\)|♪+|\.+|-+|,+)$/.test(s)) return '';
  s = s
    .replace(/\[(?:BLANK_AUDIO|MUSIC|APPLAUSE|LAUGHTER|SILENCE|INAUDIBLE|NOISE|SOUND)\]/gi, '')
    .replace(/\((?:music|applause|laughter|silence|inaudible|sighs?|groans?)\)/gi, '')
    .replace(/[♪♫]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || WHISPER_HALLUCINATION_RE.test(s)) return '';
  // Drop pure single-word repetition hallucination (>=4 identical words and nothing else)
  const rawWords = s.split(/\s+/);
  if (rawWords.length >= 4) {
    const uniq = new Set(rawWords.map((w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, '')).filter(Boolean));
    if (uniq.size <= 1) return '';
  }
  // Collapse immediate 4+ word stutters ("yeah yeah yeah yeah right" -> "yeah right")
  s = s.replace(/\b([A-Za-z']{1,16})(?:\s+\1){3,}\b/gi, '$1');
  // Drop long repetitive hallucination loops (>=6 words with >=75% single token after collapse)
  const words = s.split(/\s+/);
  if (words.length >= 6) {
    const freq = new Map();
    let maxCount = 0;
    for (let i = 0; i < words.length; i++) {
      const k = words[i].toLowerCase().replace(/^[^\w']+|[^\w']+$/g, '');
      if (!k) continue;
      const c = (freq.get(k) || 0) + 1;
      freq.set(k, c);
      if (c > maxCount) maxCount = c;
    }
    if (maxCount / words.length >= 0.75) return '';
  }
  return s.trim();
}

export function computeZcr(samples) {
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i] >= 0 && samples[i - 1] < 0) || (samples[i] < 0 && samples[i - 1] >= 0)) {
      crossings += 1;
    }
  }
  return samples.length > 1 ? crossings / (samples.length - 1) : 0;
}

export function isSpeechLikeZcr(zcr) {
  return zcr >= 0.01 && zcr <= 0.55;
}

export function createVadState() {
  return {
    preRoll: [],
    speechChunks: [],
    speechSamples: 0,
    silenceMs: 0,
    speechDetected: false,
    speechConsecutiveFrames: 0,
    speechActiveMs: 0,
    noiseFloor: 0.004,
    rmsWindow: [], // 1.0s (10 x 100ms) window for steady-BGM RMS variance gate
  };
}

export function resetVadState(st) {
  st.preRoll = [];
  st.speechChunks = [];
  st.speechSamples = 0;
  st.silenceMs = 0;
  st.speechDetected = false;
  st.speechConsecutiveFrames = 0;
  st.speechActiveMs = 0;
  st.noiseFloor = 0.004;
  st.rmsWindow = [];
}

function rmsVarianceCoeff(rmsWindow) {
  if (!rmsWindow.length) return 1;
  let sum = 0;
  for (let i = 0; i < rmsWindow.length; i++) sum += rmsWindow[i];
  const mean = sum / rmsWindow.length;
  if (mean <= 1e-6) return 0;
  let sq = 0;
  for (let i = 0; i < rmsWindow.length; i++) {
    const d = rmsWindow[i] - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / rmsWindow.length);
  return std / mean;
}

export function trimSpeechFront(st, samplesToDrop) {
  if (!samplesToDrop || samplesToDrop <= 0 || !st.speechChunks.length) return;
  let remaining = Math.floor(samplesToDrop);
  while (remaining > 0 && st.speechChunks.length > OVERLAP_FRAMES) {
    const head = st.speechChunks[0];
    if (head.length <= remaining) {
      st.speechChunks.shift();
      st.speechSamples -= head.length;
      remaining -= head.length;
    } else {
      st.speechChunks[0] = head.subarray(remaining);
      st.speechSamples -= remaining;
      remaining = 0;
    }
  }
}

function evalSileroHook(sileroVadFn, samples, rms, zcr) {
  if (typeof sileroVadFn !== 'function') return null;
  try {
    const out = sileroVadFn(samples, rms, zcr);
    if (typeof out === 'boolean') return { active: out, prob: out ? 0.8 : 0.0 };
    if (typeof out === 'number' && isFinite(out)) return { active: out >= 0.5, prob: out };
    if (out && typeof out === 'object' && typeof out.probability === 'number' && isFinite(out.probability)) {
      return { active: out.probability >= 0.5, prob: out.probability };
    }
  } catch (_) {}
  return null;
}

export function stepVadFrame(st, samples, rms, zcr, sileroVadFn) {
  const frameMs = (samples.length / SAMPLE_RATE) * 1000;
  const frameZcr = typeof zcr === 'number' && isFinite(zcr) ? zcr : computeZcr(samples);
  st.rmsWindow.push(rms);
  if (st.rmsWindow.length > 10) st.rmsWindow.shift();
  const cv = rmsVarianceCoeff(st.rmsWindow);

  const trigger = Math.max(0.02, st.noiseFloor * 2.5);
  const release = 0.6 * trigger;
  const speechZcr = isSpeechLikeZcr(frameZcr);
  // Reject steady background music/fan hum whose 1s RMS variance CV is flat (< 0.14) unless very loud transient speech
  const modulatedSpeech = st.rmsWindow.length < 5 || cv >= 0.14 || rms >= trigger * 2.0;
  const silero = evalSileroHook(sileroVadFn, samples, rms, frameZcr);

  if (!st.speechDetected) {
    if (rms < trigger || !modulatedSpeech) {
      st.noiseFloor = Math.max(0.002, Math.min(0.035, st.noiseFloor * 0.96 + rms * 0.04));
    }
    st.preRoll.push(samples);
    if (st.preRoll.length > 3) st.preRoll.shift();

    const strongStart = (rms >= trigger * 1.45 && speechZcr && modulatedSpeech) || (silero ? silero.prob >= 0.72 : false);
    const normalStart = (rms >= trigger && speechZcr && modulatedSpeech) || (silero ? silero.active : false);
    st.speechConsecutiveFrames = normalStart ? (st.speechConsecutiveFrames + 1) : 0;

    if (strongStart || st.speechConsecutiveFrames >= 2) {
      st.speechDetected = true;
      st.speechConsecutiveFrames = 0;
      st.silenceMs = 0;
      st.speechActiveMs = frameMs;
      st.speechChunks = st.preRoll.splice(0);
      st.speechSamples = st.speechChunks.reduce((a, c) => a + c.length, 0);
      return { action: 'onset' };
    }
    return { action: 'idle' };
  }

  st.speechChunks.push(samples);
  st.speechSamples += samples.length;

  const heuristicActive = ((rms >= release && speechZcr) || rms >= trigger * 1.5) && (cv >= 0.10 || rms >= trigger * 1.8);
  const frameActive = silero ? (silero.active || rms >= trigger * 2.0) : heuristicActive;
  if (frameActive) {
    st.silenceMs = 0;
    st.speechActiveMs += frameMs;
  } else {
    st.silenceMs += st.speechActiveMs >= SPEECH_HOLD_MS ? frameMs : (frameMs * 0.5);
    if (rms < release * 0.8) {
      st.noiseFloor = Math.max(0.002, Math.min(0.035, st.noiseFloor * 0.98 + rms * 0.02));
    }
  }

  if (st.speechSamples >= MAX_UTTERANCE_SAMPLES) {
    const merged = concatFloat32(st.speechChunks, st.speechSamples);
    const keep = st.speechChunks.slice(-OVERLAP_FRAMES);
    st.speechChunks = keep;
    st.speechSamples = keep.reduce((a, c) => a + c.length, 0);
    st.silenceMs = 0;
    return { action: 'commit', samples: merged, keepActive: true };
  }

  if (st.silenceMs >= SILENCE_COMMIT_MS && st.speechSamples >= MIN_COMMIT_SAMPLES) {
    const merged = concatFloat32(st.speechChunks, st.speechSamples);
    st.speechChunks = [];
    st.speechSamples = 0;
    st.silenceMs = 0;
    st.speechActiveMs = 0;
    st.speechDetected = false;
    st.preRoll = [];
    return { action: 'commit', samples: merged, keepActive: false };
  }

  if (st.silenceMs >= SILENCE_COMMIT_MS && st.speechSamples < MIN_COMMIT_SAMPLES) {
    st.speechChunks = [];
    st.speechSamples = 0;
    st.silenceMs = 0;
    st.speechActiveMs = 0;
    st.speechDetected = false;
    return { action: 'drop' };
  }

  return { action: 'collect' };
}
