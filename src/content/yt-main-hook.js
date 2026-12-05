// YouTube MAIN-world hook: passively captures captionTracks and json3 timedtext payloads
// and forwards sanitized snapshots to the isolated content script via window.postMessage.
(() => {
  if (window.__rvYtMainHookInstalled) return;
  window.__rvYtMainHookInstalled = true;

  const ORIGIN = location.origin;
  const MAX_TRACKS = 24;
  const MAX_EVENTS = 5000;
  const MAX_VIDEO_CACHE = 12;
  let lastTrackSig = '';
  const tracksByVideo = new Map();
  const timedtextByVideo = new Map();

  function cacheSet(map, key, val) {
    if (!key) return;
    if (map.size >= MAX_VIDEO_CACHE && !map.has(key)) {
      map.delete(map.keys().next().value);
    }
    map.set(key, val);
  }

  function sanitizeTracks(tracks) {
    if (!Array.isArray(tracks)) return [];
    const out = [];
    for (let i = 0; i < tracks.length && out.length < MAX_TRACKS; i++) {
      const t = tracks[i];
      if (!t || !t.baseUrl) continue;
      const nameObj = t.name;
      let label = '';
      if (typeof nameObj === 'string') label = nameObj;
      else if (nameObj && typeof nameObj.simpleText === 'string') label = nameObj.simpleText;
      else if (nameObj && Array.isArray(nameObj.runs)) {
        label = nameObj.runs.map((r) => (r && r.text) || '').join('');
      }
      out.push({
        baseUrl: String(t.baseUrl),
        languageCode: String(t.languageCode || ''),
        kind: String(t.kind || ''),
        name: label,
      });
    }
    return out;
  }

  function currentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = /^\/(?:shorts|live|embed)\/([^/?#]+)/i.exec(u.pathname || '');
      return m ? m[1] : '';
    } catch (_) {
      return '';
    }
  }

  function postToContent(payload) {
    try {
      if (!ORIGIN || ORIGIN === 'null') return;
      window.postMessage(Object.assign({ __rvYtHook: 1 }, payload), ORIGIN);
    } catch (_) {}
  }

  function extractTracksFromPlayerObj(pr) {
    try {
      const tracks =
        pr &&
        pr.captions &&
        pr.captions.playerCaptionsTracklistRenderer &&
        pr.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (!Array.isArray(tracks) || !tracks.length) return null;
      const vid =
        (pr.videoDetails && pr.videoDetails.videoId) || currentVideoId() || '';
      return { videoId: String(vid), tracks: sanitizeTracks(tracks) };
    } catch (_) {
      return null;
    }
  }

  function emitTracks(info, force) {
    if (!info || !info.tracks || !info.tracks.length) return;
    const vid = String(info.videoId || currentVideoId() || '');
    if (vid) cacheSet(tracksByVideo, vid, info.tracks);
    const sig = vid + '|' + info.tracks.map((t) => t.languageCode + ':' + t.kind).join(',');
    if (!force && sig === lastTrackSig) return;
    lastTrackSig = sig;
    postToContent({
      type: 'RV_YT_TRACKS',
      videoId: vid,
      tracks: info.tracks,
    });
  }

  function scanGlobals(force) {
    try {
      const mp = document.getElementById('movie_player');
      if (mp && typeof mp.getPlayerResponse === 'function') {
        const hitMp = extractTracksFromPlayerObj(mp.getPlayerResponse());
        if (hitMp) emitTracks(hitMp, force);
      }
    } catch (_) {}
    try {
      const app = document.querySelector('ytd-app');
      const prApp = app && app.data && app.data.playerResponse;
      const hitApp = extractTracksFromPlayerObj(prApp);
      if (hitApp) emitTracks(hitApp, force);
    } catch (_) {}
    try {
      const hit1 = extractTracksFromPlayerObj(window.ytInitialPlayerResponse);
      if (hit1) emitTracks(hit1, force);
      const rawPr =
        window.ytplayer &&
        window.ytplayer.config &&
        window.ytplayer.config.args &&
        window.ytplayer.config.args.raw_player_response;
      const hit2 = extractTracksFromPlayerObj(rawPr);
      if (hit2) emitTracks(hit2, force);
    } catch (_) {}
  }

  function sanitizeTimedtextEvents(events) {
    if (!Array.isArray(events)) return [];
    const out = [];
    for (let i = 0; i < events.length && out.length < MAX_EVENTS; i++) {
      const ev = events[i];
      if (!ev || ev.tStartMs == null || !Array.isArray(ev.segs)) continue;
      const segs = [];
      for (let j = 0; j < ev.segs.length; j++) {
        const s = ev.segs[j];
        if (!s || s.utf8 == null) continue;
        segs.push({
          utf8: String(s.utf8),
          tOffsetMs: s.tOffsetMs != null ? Number(s.tOffsetMs) : 0,
        });
      }
      if (!segs.length) continue;
      out.push({
        tStartMs: Number(ev.tStartMs),
        dDurationMs: ev.dDurationMs != null ? Number(ev.dDurationMs) : 0,
        wWinId: ev.wWinId != null ? Number(ev.wWinId) : 0,
        aAppend: ev.aAppend != null ? Number(ev.aAppend) : 0,
        segs,
      });
    }
    return out;
  }

  function handleInterceptedResponse(url, text) {
    try {
      const u = String(url || '');
      if (!u || !text) return;
      if (u.indexOf('/youtubei/v1/player') !== -1) {
        if (text.indexOf('captionTracks') === -1) return;
        const data = JSON.parse(text);
        const hit = extractTracksFromPlayerObj(data);
        if (hit) emitTracks(hit);
        return;
      }
      if (u.indexOf('/api/timedtext') !== -1 && (u.indexOf('fmt=json3') !== -1 || text.trim().charAt(0) === '{')) {
        if (text.indexOf('"events"') === -1) return;
        const data = JSON.parse(text);
        if (data && Array.isArray(data.events)) {
          let videoId = currentVideoId();
          let lang = '';
          let kind = '';
          try {
            const parsed = new URL(u, location.href);
            videoId = parsed.searchParams.get('v') || videoId;
            lang = parsed.searchParams.get('lang') || '';
            kind = parsed.searchParams.get('kind') || '';
          } catch (_) {}
          const events = sanitizeTimedtextEvents(data.events);
          if (events.length) {
            const payload = {
              type: 'RV_YT_TIMEDTEXT',
              videoId: String(videoId || ''),
              lang: String(lang || ''),
              kind: String(kind || ''),
              url: u,
              events,
            };
            if (videoId) cacheSet(timedtextByVideo, String(videoId), payload);
            postToContent(payload);
          }
        }
      }
    } catch (_) {}
  }

  // Passive fetch hook (never mutates or delays the returned Response)
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function rvPatchedFetch(input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          const reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
          if (
            reqUrl &&
            (reqUrl.indexOf('/api/timedtext') !== -1 || reqUrl.indexOf('/youtubei/v1/player') !== -1)
          ) {
            p.then((res) => {
              if (!res || !res.ok || typeof res.clone !== 'function') return;
              res.clone().text().then((txt) => handleInterceptedResponse(reqUrl, txt)).catch(() => {});
            }).catch(() => {});
          }
        } catch (_) {}
        return p;
      };
    }
  } catch (_) {}

  // Passive XHR hook for legacy timedtext requests
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { this.__rvUrl = String(url || ''); } catch (_) {}
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        const u = this.__rvUrl || '';
        if (u.indexOf('/api/timedtext') !== -1 || u.indexOf('/youtubei/v1/player') !== -1) {
          this.addEventListener('load', function () {
            try {
              if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
                handleInterceptedResponse(u, this.responseText);
              }
            } catch (_) {}
          });
        }
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  } catch (_) {}

  window.addEventListener('yt-navigate-finish', () => {
    lastTrackSig = '';
    setTimeout(scanGlobals, 80);
  });
  window.addEventListener('yt-page-data-updated', () => {
    setTimeout(scanGlobals, 50);
  });
  window.addEventListener('message', (e) => {
    try {
      if (e.source !== window || e.origin !== ORIGIN) return;
      const d = e.data;
      if (d && d.__rvYtHookReq === 1 && d.type === 'RV_YT_PULL_TRACKS') {
        lastTrackSig = '';
        const reqVid = String(d.videoId || currentVideoId() || '');
        if (reqVid && tracksByVideo.has(reqVid)) {
          emitTracks({ videoId: reqVid, tracks: tracksByVideo.get(reqVid) }, true);
        }
        if (reqVid && timedtextByVideo.has(reqVid)) {
          postToContent(timedtextByVideo.get(reqVid));
        }
        scanGlobals(true);
      }
    } catch (_) {}
  });

  scanGlobals();
})();
