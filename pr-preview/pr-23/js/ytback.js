// YouTube IFrame backing track for chart-only DTX songs (AUDIO_CONTRACT §8).
// The player's AudioContext clock stays the master for the lanes and the
// keysounds; this follows it, polling the video on a slow timer (never per
// frame) and nudging the chart clock gently when the two drift apart.
// The pure helpers at the top run under node --test without a DOM.

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;

// A bare 11-character id, or any watch / youtu.be / embed / shorts / live URL.
export function parseYouTubeId(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  let id = null;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    id = parts[0] || null;
  } else if (YT_HOSTS.test(host)) {
    if (parts[0] === 'watch' || !parts.length) id = url.searchParams.get('v');
    else if (['embed', 'shorts', 'live', 'v', 'e'].includes(parts[0])) id = parts[1] || null;
    else id = url.searchParams.get('v');
  }
  return id && ID_RE.test(id) ? id : null;
}

export const YT_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

// The YouTube playback rate nearest to the player's play speed.
export function closestYouTubeRate(playSpeed) {
  const v = Number(playSpeed);
  if (!Number.isFinite(v) || v <= 0) return 1;
  let best = 1;
  for (const r of YT_RATES) if (Math.abs(r - v) < Math.abs(best - v) - 1e-9) best = r;
  return best;
}

export const DRIFT_OK_S = 0.08;   // within this, leave both clocks alone
export const DRIFT_SEEK_S = 0.6;  // beyond this, seek the video instead of nudging

// What to do about the video (at ytTime) versus the chart (at playerTime).
// offsetMs: the video time of chart time 0, in ms. Returns
//   hold  — the video should wait at 0 for deltaSec more song seconds
//   none  — in sync
//   nudge — move the chart clock by deltaSec (player.nudgeClock)
//   seek  — seek the video to deltaSec
export function computeDriftAction(ytTime, playerTime, offsetMs) {
  const targetYt = playerTime + (Number(offsetMs) || 0) / 1000;
  if (targetYt < 0) return { action: 'hold', deltaSec: -targetYt };
  const err = ytTime - targetYt; // > 0: the video is ahead, so the chart should advance
  const abs = Math.abs(err);
  if (abs <= DRIFT_OK_S) return { action: 'none', deltaSec: 0 };
  if (abs <= DRIFT_SEEK_S) return { action: 'nudge', deltaSec: err * 0.5 };
  return { action: 'seek', deltaSec: targetYt };
}

export function youTubeErrorInfo(code) {
  const c = Number(code);
  if (c === 101 || c === 150) {
    return { code: c, embedBlocked: true, message: 'This YouTube video disables embedding — attach a local audio file instead.' };
  }
  const message = {
    2: 'That YouTube video id is not valid.',
    5: 'YouTube could not play this video in the browser.',
    100: 'This YouTube video was removed or is private.',
    153: 'YouTube refused the embed (missing page origin). Try opening the app over http(s).',
  }[c] || `YouTube reported an error (code ${code}).`;
  return { code: c, embedBlocked: false, message };
}

// ---- IFrame API loader (browser only) ----

const API_URL = 'https://www.youtube.com/iframe_api';
let apiReadyPromise = null;

function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiReadyPromise) return apiReadyPromise;
  apiReadyPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      try { prev?.(); } catch { /* someone else's hook */ }
      resolve(window.YT);
    };
    const s = document.createElement('script');
    s.src = API_URL;
    s.async = true;
    s.onerror = () => {
      apiReadyPromise = null; // let a later attempt retry
      s.remove();
      reject(new Error('Could not load the YouTube player. Are you offline?'));
    };
    document.head.append(s);
  });
  return apiReadyPromise;
}

// ---- controller ----

const DRIFT_MS = 500;

// container: element the iframe goes in. getPlayer(): the Player (or null).
// onError({ code, embedBlocked, message }), onStateChange(ytState).
export function createYouTubeBacking({ container, getPlayer, onError, onStateChange } = {}) {
  let yt = null;
  let ready = false;
  let gen = 0;
  let videoId = null;
  let offsetMs = 0;
  let rate = 1;
  let wantPlaying = false; // the chart is playing, so the video should be too
  let startTimer = null;
  let driftTimer = null;

  const S = () => window.YT?.PlayerState || { PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5, ENDED: 0 };
  const target = (songTime) => songTime + offsetMs / 1000;

  function clearTimers() {
    clearTimeout(startTimer);
    clearInterval(driftTimer);
    startTimer = driftTimer = null;
  }

  function safe(fn) {
    try { return fn(); } catch (err) { console.warn('YouTube backing:', err); return undefined; }
  }

  // Song time the chart is at now, or null while it is not really playing.
  function chartTime() {
    const p = getPlayer?.();
    return p?.playing && !p.countingIn ? p.time : null;
  }

  // Seek the video to where the chart is and start it, after waitSec of real
  // time (count-in) plus however long the chart needs to reach video time 0.
  function startAfter(waitSec, songTime, playSpeed) {
    clearTimeout(startTimer);
    const t = target(songTime);
    const lead = t < 0 ? -t / (playSpeed || 1) : 0;
    const delay = Math.max(0, waitSec + lead);
    if (delay > 0.02) {
      safe(() => { yt.seekTo(Math.max(0, t), true); yt.pauseVideo(); }); // cue it, still
      startTimer = setTimeout(() => {
        startTimer = null;
        if (!wantPlaying || !ready) return;
        const now = chartTime();
        safe(() => { yt.seekTo(Math.max(0, target(now ?? songTime + delay * (playSpeed || 1))), true); yt.playVideo(); });
      }, delay * 1000);
    } else {
      safe(() => { yt.seekTo(Math.max(0, t), true); yt.playVideo(); });
    }
  }

  function driftTick() {
    if (!ready || !yt || !wantPlaying || startTimer) return;
    const p = getPlayer?.();
    if (!p?.playing || p.countingIn) return;
    const state = safe(() => yt.getPlayerState());
    if (state !== S().PLAYING) {
      // Should be playing but isn't (joined late, or autoplay was refused):
      // start it where the chart is. Leave buffering and a finished video be.
      if (state !== S().BUFFERING && state !== S().ENDED) startAfter(0, p.time, p.playSpeed);
      return;
    }
    const ytTime = safe(() => yt.getCurrentTime());
    if (!Number.isFinite(ytTime)) return;
    const a = computeDriftAction(ytTime, p.time, offsetMs);
    if (a.action === 'nudge') p.nudgeClock(a.deltaSec);
    else if (a.action === 'seek') safe(() => yt.seekTo(a.deltaSec, true));
    else if (a.action === 'hold') startAfter(0, p.time, p.playSpeed);
  }

  function startDrift() {
    clearInterval(driftTimer);
    driftTimer = setInterval(driftTick, DRIFT_MS);
  }

  function onReady() {
    ready = true;
    safe(() => yt.setPlaybackRate(rate));
    // The chart started before the video was ready: the drift monitor joins
    // it once any count-in is over.
    if (wantPlaying && getPlayer?.()?.playing) startDrift();
    onStateChange?.('ready');
  }

  function destroy() {
    gen++;
    clearTimers();
    if (yt) safe(() => yt.destroy());
    yt = null;
    ready = false;
    videoId = null;
    wantPlaying = false;
    container?.replaceChildren();
  }

  return {
    get videoId() { return videoId; },
    get offsetMs() { return offsetMs; },
    get active() { return !!videoId; },
    isReady: () => ready,

    // Resolves once the video is ready; rejects if the API can't load.
    async load(id, { offsetMs: off = 0, playSpeed = 1 } = {}) {
      destroy();
      const my = gen;
      videoId = id;
      offsetMs = Number(off) || 0;
      rate = closestYouTubeRate(playSpeed);
      const p = getPlayer?.();
      wantPlaying = !!p?.playing;
      const YT = await loadYouTubeApi();
      if (my !== gen) return;
      const el = document.createElement('div');
      container.append(el);
      await new Promise((resolve) => {
        yt = new YT.Player(el, {
          videoId: id,
          width: '100%',
          height: '100%',
          playerVars: { autoplay: 0, controls: 1, rel: 0, modestbranding: 1, playsinline: 1, origin: location.origin },
          events: {
            onReady: () => { if (my === gen) onReady(); resolve(); },
            onStateChange: (e) => { if (my === gen) onStateChange?.(e.data); },
            onError: (e) => {
              if (my !== gen) return;
              clearTimers();
              onError?.(youTubeErrorInfo(e.data));
              resolve();
            },
          },
        });
      });
    },

    setOffsetMs(ms) {
      offsetMs = Number(ms) || 0;
      if (!ready) return;
      const p = getPlayer?.();
      if (!p) return;
      if (wantPlaying && p.playing && !p.countingIn) startAfter(0, p.time, p.playSpeed);
      else if (!wantPlaying) this.syncSeek(p.time);
    },

    syncPlay({ startOffset = 0, preRollSec = 0, playSpeed = 1 } = {}) {
      wantPlaying = true;
      rate = closestYouTubeRate(playSpeed);
      clearTimers();
      if (!ready) return; // onReady joins in
      safe(() => yt.setPlaybackRate(rate));
      startAfter(preRollSec || 0, startOffset, playSpeed);
      startDrift();
    },

    syncPause() {
      wantPlaying = false;
      clearTimers();
      if (ready) safe(() => yt.pauseVideo());
    },

    syncSeek(time) {
      if (!ready) return;
      safe(() => {
        yt.seekTo(Math.max(0, target(time)), true);
        // seekTo starts a cued video; keep it still while the chart is paused.
        if (!wantPlaying) yt.pauseVideo();
      });
    },

    syncSpeed(playSpeed) {
      rate = closestYouTubeRate(playSpeed);
      if (ready) safe(() => yt.setPlaybackRate(rate));
    },

    getCurrentTime() {
      if (!ready || !yt) return null;
      const t = safe(() => yt.getCurrentTime());
      return Number.isFinite(t) ? t : null;
    },

    destroy,
  };
}
