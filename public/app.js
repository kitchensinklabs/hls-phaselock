import { ClockSync } from './lib/clock-sync.js';
import { SyncPLL } from './lib/sync-pll.js';
import { IosBallisticController } from './lib/ios-ballistic.js';
import { getHlsPlayingDateMs, getHlsWindowInfo, setPreservesPitch } from './lib/hls-clock.js';
import { SyncClickTest } from './lib/click-test.js';
import { WhitehatAudioScope, probeWebGL2 } from './lib/whitehat-scope.js';

// HTTP-safe unique ID generator (crypto.randomUUID requires HTTPS/localhost)
function makeId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function guessDeviceName() {
  const ua = navigator.userAgent;
  let browser = 'Browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  let os = '';
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua)) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Macintosh/.test(ua)) os = 'Mac';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';

  return os ? `${browser} · ${os}` : browser;
}

function fmtSignedMs(v, digits = 1) {
  if (!Number.isFinite(v)) return '-- ms';
  const sign = v >= 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)} ms`;
}

function fmtUtcTime(ms) {
  if (!Number.isFinite(ms)) return '--:--:--.---';
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const mmm = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${mmm}`;
}

function statePillClass(state) {
  switch (state) {
    case 'LOCKED':
      return 'pill pill-green';
    case 'SLEWING':
      return 'pill pill-amber';
    case 'SEEKING':
    case 'ACQUIRING':
      return 'pill pill-cyan';
    case 'ERROR':
      return 'pill pill-red';
    default:
      return 'pill pill-muted';
  }
}

// Per-tab ID in sessionStorage so multiple tabs in the same browser stay distinct,
// while human-friendly device settings stay per-browser in localStorage.
const STORAGE_ID = 'daz-sync-tab-id';
const STORAGE_NAME = 'daz-sync-device-name';
const STORAGE_TRIM = 'daz-sync-trim-ms';
const STORAGE_VOLUME = 'daz-sync-volume';
const STORAGE_AUTO_OS = 'daz-sync-auto-os-latency';
const STORAGE_ENGINE = 'daz-sync-engine';
// v2 key resets any old 'always'/'auto' localStorage leftovers from earlier testing
const STORAGE_PITCH_MODE = 'daz-sync-pitch-mode-v2';
const STORAGE_SCOPE_LAYOUT = 'daz-sync-scope-layout';
const STORAGE_SCOPE_COLORMAP = 'daz-sync-scope-colormap';
const IS_FIREFOX = /Firefox\//.test(navigator.userAgent);
const IS_IOS =
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_MOBILE = IS_IOS || /Android/.test(navigator.userAgent);
const IS_WEBKIT_SAFARI =
  IS_IOS || /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);

const deviceId = (() => {
  try {
    const existing = sessionStorage.getItem(STORAGE_ID);
    if (existing) return existing;
    const id = makeId();
    sessionStorage.setItem(STORAGE_ID, id);
    return id;
  } catch {
    return makeId();
  }
})();

function safeLocalGet(key, fallback = null) {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function safeLocalSet(key, val) {
  try {
    localStorage.setItem(key, String(val));
  } catch {
    // ignore storage restrictions in private contexts
  }
}

function isAllowedDazUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && allowedHosts.includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const initialTrim = Number(safeLocalGet(STORAGE_TRIM, '0'));
const state = {
  deviceName: safeLocalGet(STORAGE_NAME) || guessDeviceName(),
  selfPublicId: null,
  streamUrl: 'https://stream.daz.radio/live/playlist.m3u8',
  nowPlayingUrl: 'https://radio.daz.radio/api/nowplaying/daz',
  targetLatencyMs: 16000,
  trimMs: Number.isFinite(initialTrim) ? Math.round(Math.max(-500, Math.min(500, initialTrim))) : 0,
  autoOsLatency: safeLocalGet(STORAGE_AUTO_OS) === 'true',
  enginePref: safeLocalGet(STORAGE_ENGINE) || 'auto',
  // Default 'off' (pure varispeed, zero WSOLA glitches/dropouts); users can opt into 'auto' or 'always'
  pitchMode: safeLocalGet(STORAGE_PITCH_MODE) || 'off',
  preservingPitchActive: false,
  lastAppliedPreservePitch: null,
  audioScopeEnabled: false,
  scopeLayout: safeLocalGet(STORAGE_SCOPE_LAYOUT) === 'audio-3up' ? 'audio-3up' : 'audio-2up',
  scopeColormap: safeLocalGet(STORAGE_SCOPE_COLORMAP) || 'inferno',
  activeEngine: 'none',
  playing: false,
  syncEnabled: true,
  detectedOsLatencyMs: 0,
  osLatencySamples: [],
  osLatencyLatched: false,
  lastResult: null,
  lastCurrentTime: -1,
  lastSampleLocalMs: 0,
  lastRateWriteMs: 0,
  lastUiPaintMs: 0,
  lastMetricPaintMs: 0,
  // Adaptive seek-resume latency lead (ms): compensates for decoder flush + CoreAudio/PipeWire
  // restart time during coarse seeks so mobile/slower devices land near 0 ms on the first seek.
  seekLeadMs: IS_IOS ? 350 : IS_MOBILE ? 300 : 120,
  pendingSeek: null, // { startedLocalMs, leadMsUsed }
  iosStopTimer: null,
  errHistory: [], // { tLocalMs, filteredMs, rawMs } (10 Hz -> max 600 pts)
};

// DOM references
const el = {
  liveDot: document.getElementById('liveDot'),
  deviceNameInput: document.getElementById('deviceNameInput'),
  coverArt: document.getElementById('coverArt'),
  onAirBadge: document.getElementById('onAirBadge'),
  engineBadge: document.getElementById('engineBadge'),
  syncStateBadge: document.getElementById('syncStateBadge'),
  nowPlayingTitle: document.getElementById('nowPlayingTitle'),
  nowPlayingSub: document.getElementById('nowPlayingSub'),
  playBtn: document.getElementById('playBtn'),
  syncToggleBtn: document.getElementById('syncToggleBtn'),
  clickTestBtn: document.getElementById('clickTestBtn'),
  audioScopeBtn: document.getElementById('audioScopeBtn'),
  audioScopeCard: document.getElementById('audioScopeCard'),
  volumeSlider: document.getElementById('volumeSlider'),
  warningBanner: document.getElementById('warningBanner'),
  phaseErrVal: document.getElementById('phaseErrVal'),
  phaseErrRaw: document.getElementById('phaseErrRaw'),
  rateVal: document.getElementById('rateVal'),
  driftVal: document.getElementById('driftVal'),
  clockRttVal: document.getElementById('clockRttVal'),
  clockDetail: document.getElementById('clockDetail'),
  pdtVal: document.getElementById('pdtVal'),
  bufferVal: document.getElementById('bufferVal'),
  errChart: document.getElementById('errChart'),
  scopeViewport: document.getElementById('scopeViewport'),
  scopeLayoutBtns: document.getElementById('scopeLayoutBtns'),
  colormapSelect: document.getElementById('colormapSelect'),
  captureScopeBtn: document.getElementById('captureScopeBtn'),
  glStatusHint: document.getElementById('glStatusHint'),
  trimSlider: document.getElementById('trimSlider'),
  trimVal: document.getElementById('trimVal'),
  autoOsLatencyChk: document.getElementById('autoOsLatencyChk'),
  osLatencyVal: document.getElementById('osLatencyVal'),
  pitchModeSelect: document.getElementById('pitchModeSelect'),
  targetLatencyVal: document.getElementById('targetLatencyVal'),
  latencyButtons: document.getElementById('latencyButtons'),
  engineSelect: document.getElementById('engineSelect'),
  resyncClockBtn: document.getElementById('resyncClockBtn'),
  relockAudioBtn: document.getElementById('relockAudioBtn'),
  fleetSpread: document.getElementById('fleetSpread'),
  fleetBody: document.getElementById('fleetBody'),
  lanUrlsBox: document.getElementById('lanUrlsBox'),
};

// Hydrate UI controls
el.deviceNameInput.value = state.deviceName;
el.trimSlider.value = String(state.trimMs);
el.trimVal.textContent = `${state.trimMs >= 0 ? '+' : ''}${state.trimMs} ms`;
el.autoOsLatencyChk.checked = state.autoOsLatency;
el.engineSelect.value = state.enginePref;
el.pitchModeSelect.value = state.pitchMode;

function resolvePreservePitch(rate) {
  if (!state.syncEnabled) {
    state.preservingPitchActive = true;
    return true;
  }
  if (state.pitchMode === 'off') {
    state.preservingPitchActive = false;
    return false;
  }
  const deviation = Math.abs(rate - 1.0);
  if (state.pitchMode === 'always') {
    // Chromium's WSOLA time-stretcher quantizes |playbackRate - 1.0| < ~0.0011 to 1.0000x
    // (freezing fine lock at ±8-10 ms!). Below 0.20% (~3.5 cents, completely inaudible),
    // bypass WSOLA so SincResampler tracks smoothly down to 0 ms.
    if (deviation > 0.003) {
      state.preservingPitchActive = true;
    } else if (deviation < 0.002) {
      state.preservingPitchActive = false;
    }
    return state.preservingPitchActive;
  }
  // Auto mode with wide hysteresis: engage browser native C++ time-stretcher ONLY during
  // large catch-up slews (>0.85%, i.e., |err| > ~20 ms), disengage below 0.30%, so normal
  // tracking & mild audio jitter NEVER trigger WSOLA buffer-latency toggles.
  if (deviation > 0.0085) {
    state.preservingPitchActive = true;
  } else if (deviation < 0.003) {
    state.preservingPitchActive = false;
  }
  return state.preservingPitchActive;
}

function applyPreservePitch(audioEl, preserve) {
  if (state.lastAppliedPreservePitch === preserve) return;
  state.lastAppliedPreservePitch = preserve;
  setPreservesPitch(audioEl, preserve);
}

// Audio & sync engines — pure direct <audio> by default (zero WebAudio buffer underruns!)
const savedVol = Number(safeLocalGet(STORAGE_VOLUME, '0.85'));
const initialVol = Number.isFinite(savedVol) ? Math.max(0, Math.min(1, savedVol)) : 0.85;
el.volumeSlider.value = String(initialVol);
const audio = new Audio();
audio.preload = 'none';
audio.crossOrigin = 'anonymous';
audio.volume = initialVol;
applyPreservePitch(audio, resolvePreservePitch(1.0));

// Optional whitehatgl WebGL2 Audio Scope (only initialized if WebGL2 is supported & toggled ON)
const hasWebGL2 = probeWebGL2();
if (!hasWebGL2) {
  el.audioScopeBtn.classList.add('hidden');
}
let scope = null;

function enableAudioScope() {
  if (!hasWebGL2 || state.audioScopeEnabled) return;
  state.audioScopeEnabled = true;
  el.audioScopeCard.classList.remove('hidden');
  el.audioScopeBtn.classList.add('active');
  el.audioScopeBtn.setAttribute('aria-pressed', 'true');
  el.audioScopeBtn.textContent = 'Audio Scope: ON';
  el.scopeViewport.className = `scope-viewport layout-${state.scopeLayout}`;
  el.colormapSelect.value = state.scopeColormap;
  for (const btn of el.scopeLayoutBtns.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.scopeLayout === state.scopeLayout);
  }
  if (!scope) {
    scope = new WhitehatAudioScope(el.scopeViewport, {
      layout: state.scopeLayout,
      colormap: state.scopeColormap,
    });
    const st = scope.getStatus();
    el.glStatusHint.textContent = `WebGL2 active · ${st.views.length} views · DPR ${st.canvas.dpr}`;
  }
  const ctx = ensureAudioContext();
  if (ctx && !scope.audioConnected) {
    scope.attachAudio(ctx, audio, Number(el.volumeSlider.value));
    // Re-latch OS latency now that audio routes through AudioContext
    state.osLatencySamples = [];
    state.osLatencyLatched = false;
  }
}

function disableAudioScope() {
  state.audioScopeEnabled = false;
  el.audioScopeCard.classList.add('hidden');
  el.audioScopeBtn.classList.remove('active');
  el.audioScopeBtn.setAttribute('aria-pressed', 'false');
  el.audioScopeBtn.textContent = 'Audio Scope: OFF';
}

let hls = null;
let audioCtx = null;
let rafId = null;
let tickerWorker = null;
let fallbackIntervalId = null;
let lastTelemetrySentMs = 0;

/**
 * Background-safe 200 ms heartbeat:
 * requestAnimationFrame pauses completely (0 Hz) in background tabs, which would
 * freeze playbackRate mid-slew and cause runaway drift. Driving the PLL from
 * audio `timeupdate` (~4 Hz while playing) + an inline Web Worker ticker keeps
 * sync locked even while viewing other tabs or with a locked screen.
 */
function startBackgroundTicker() {
  if (tickerWorker || fallbackIntervalId) return;
  const onTick = () => {
    runSyncTick();
    const now = performance.now();
    if (now - lastTelemetrySentMs >= 1000) {
      lastTelemetrySentMs = now;
      sendTelemetry(false);
    }
  };
  try {
    tickerWorker = new Worker('/lib/ticker-worker.js');
    tickerWorker.onmessage = onTick;
    tickerWorker.onerror = () => {
      tickerWorker?.terminate();
      tickerWorker = null;
      if (!fallbackIntervalId) {
        fallbackIntervalId = setInterval(onTick, 50);
      }
    };
  } catch {
    fallbackIntervalId = setInterval(onTick, 50);
  }
}

// Keep audio `timeupdate` only as a backup if Worker hasn't ticked in >250 ms
audio.addEventListener('timeupdate', () => {
  if (performance.now() - state.lastSampleLocalMs >= 250) {
    runSyncTick();
  }
});

// Re-assert preservesPitch whenever playback actually starts (protects against any
// media-element reset on MSE/hls.js attach or decoder restart).
audio.addEventListener('playing', () => {
  state.lastAppliedPreservePitch = null;
  applyPreservePitch(audio, resolvePreservePitch(audio.playbackRate));
});

function ensureAudioContext() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      // Always use 'playback' latencyHint (generous broadcast buffer) instead of 'interactive'
      // so WebAudio never suffers PipeWire/ALSA underrun dropouts or stream skips!
      audioCtx = new AC({ latencyHint: 'playback' });
    }
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  if (audioCtx && state.audioScopeEnabled && scope && !scope.audioConnected) {
    scope.attachAudio(audioCtx, audio, Number(el.volumeSlider.value));
  }
  updateDetectedOsLatency();
  return audioCtx;
}

function updateDetectedOsLatency() {
  if (!audioCtx || audioCtx.state !== 'running') {
    if (!audioCtx) {
      state.detectedOsLatencyMs = 0;
      el.osLatencyVal.textContent = 'detected: -- ms (direct <audio>)';
    }
    return;
  }
  const base = Number.isFinite(audioCtx.baseLatency) ? audioCtx.baseLatency : 0;
  const out = Number.isFinite(audioCtx.outputLatency) ? audioCtx.outputLatency : 0;
  const totalMs = (base + out) * 1000;
  if (totalMs > 0 && !state.osLatencyLatched) {
    state.osLatencySamples.push(totalMs);
    const avg =
      state.osLatencySamples.reduce((a, b) => a + b, 0) / state.osLatencySamples.length;
    state.detectedOsLatencyMs = avg;
    // Latch once we have 8 clean readings so PipeWire jitter never injects fake drift
    if (state.osLatencySamples.length >= 8) {
      state.osLatencyLatched = true;
    }
  }
  el.osLatencyVal.textContent =
    state.detectedOsLatencyMs > 0
      ? `latched: ${state.detectedOsLatencyMs.toFixed(1)} ms (base ${(base * 1000).toFixed(1)} + out ${(out * 1000).toFixed(1)})`
      : 'detected: 0 ms (not reported by browser)';
}

function getEffectiveHardwareLatencyMs() {
  return (state.autoOsLatency ? state.detectedOsLatencyMs : 0) + state.trimMs;
}

const clock = new ClockSync({
  endpoint: '/api/time',
  onUpdate: renderClockMetrics,
});

const pll = new SyncPLL({
  targetLatencyMs: state.targetLatencyMs,
});

const iosBallistic = new IosBallisticController();

const clickTest = new SyncClickTest({
  clock,
  getAudioContext: () => audioCtx,
  getHardwareLatencyMs: getEffectiveHardwareLatencyMs,
  intervalMs: 1000,
});

function showWarning(msg) {
  if (!msg) {
    el.warningBanner.classList.add('hidden');
    el.warningBanner.textContent = '';
  } else {
    el.warningBanner.classList.remove('hidden');
    el.warningBanner.textContent = msg;
  }
}

function renderClockMetrics(status = clock.getStatus()) {
  if (status.minRttMs === null) return;
  el.clockRttVal.textContent = `${status.minRttMs.toFixed(2)} ms RTT`;
  const skewText =
    Math.abs(status.skewPpm) >= 0.5 ? ` · skew ${status.skewPpm.toFixed(1)} ppm` : '';
  el.clockDetail.textContent =
    `±${status.uncertaintyMs.toFixed(2)} ms · ${status.sampleCount} samples${skewText}`;
}

function chooseEngine() {
  const HlsCtor = window.Hls;
  const hlsSupported = Boolean(HlsCtor && HlsCtor.isSupported());
  const nativeSupported = Boolean(audio.canPlayType('application/vnd.apple.mpegurl'));

  if (state.enginePref === 'hlsjs' && hlsSupported) return 'hlsjs';
  if (state.enginePref === 'native' && nativeSupported) return 'native';
  // Default: prefer hls.js everywhere (including macOS/iOS 17.1+ ManagedMediaSource)
  // for identical PDT/PTS parsing across browsers.
  if (hlsSupported) return 'hlsjs';
  if (nativeSupported) return 'native';
  return 'unsupported';
}

function destroyStream() {
  if (hls) {
    hls.destroy();
    hls = null;
  }
  audio.pause();
  audio.playbackRate = 1.0;
  audio.removeAttribute('src');
  audio.load();
  state.activeEngine = 'none';
  el.engineBadge.textContent = 'ENGINE: --';
}

function startPlayback() {
  // Only initialize AudioContext when Audio Scope or Click Test is enabled —
  // default playback stays on pure native <audio> for zero underruns/dropouts.
  if (state.audioScopeEnabled || clickTest.enabled || state.autoOsLatency) {
    ensureAudioContext();
  }
  destroyStream();
  showWarning('');

  const engine = chooseEngine();
  if (engine === 'unsupported') {
    showWarning('This browser supports neither hls.js (MSE/MMS) nor native HLS.');
    return;
  }

  state.playing = true;
  state.activeEngine = engine;
  state.lastCurrentTime = -1;
  state.lastSampleLocalMs = 0;
  state.lastRateWriteMs = 0;
  state.lastAppliedPreservePitch = null;
  state.pendingSeek = null;
  resetIosBallistic(performance.now());
  pll.reset({ preserveDrift: true });
  pll.state = 'ACQUIRING';

  el.engineBadge.textContent = engine === 'hlsjs' ? 'ENGINE: HLS.JS' : 'ENGINE: NATIVE HLS';
  el.playBtn.textContent = '■ Stop';
  el.playBtn.classList.add('playing');
  el.liveDot.classList.add('live');

  applyPreservePitch(audio, resolvePreservePitch(1.0));

  if (engine === 'hlsjs') {
    const HlsCtor = window.Hls;
    hls = new HlsCtor({
      enableWorker: true,
      lowLatencyMode: false,
      // Start near our target latency so initial coarse seek is minimal
      liveSyncDuration: state.targetLatencyMs / 1000,
      // Keep liveMaxLatencyDuration wide & maxLiveSyncPlaybackRate=1 so hls.js never fights our PLL
      liveMaxLatencyDuration: 36,
      maxLiveSyncPlaybackRate: 1,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      backBufferLength: 30,
    });

    hls.on(HlsCtor.Events.ERROR, (_ev, data) => {
      if (!data.fatal || !state.playing) return;
      if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
        showWarning('Network hiccup — reconnecting stream...');
        hls.startLoad();
      } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
        showWarning('Media error — recovering decoder...');
        hls.recoverMediaError();
      } else {
        showWarning(`Fatal HLS error: ${data.details}`);
      }
    });

    hls.on(HlsCtor.Events.FRAG_BUFFERED, () => {
      if (el.warningBanner.textContent.startsWith('Network hiccup')) {
        showWarning('');
      }
    });

    hls.loadSource(state.streamUrl);
    hls.attachMedia(audio);
  } else {
    audio.crossOrigin = 'anonymous';
    audio.src = state.streamUrl;
    audio.load();
  }

  audio.play().catch((err) => {
    showWarning(`Playback blocked or failed: ${err.message}`);
  });

  if (!rafId) {
    rafId = requestAnimationFrame(renderLoop);
  }
}

function stopPlayback() {
  state.playing = false;
  destroyStream();
  resetIosBallistic(performance.now());
  pll.reset({ preserveDrift: true });
  state.lastResult = null;
  el.playBtn.textContent = '▶ Play Live';
  el.playBtn.classList.remove('playing');
  el.liveDot.classList.remove('live');
  el.syncStateBadge.className = statePillClass('IDLE');
  el.syncStateBadge.textContent = 'IDLE';
  el.phaseErrVal.textContent = '-- ms';
  el.phaseErrRaw.textContent = 'raw: -- ms · seeks: 0';
  el.rateVal.textContent = '1.00000×';
  el.pdtVal.textContent = '--:--:--.---';
  sendTelemetry();
}

function renderLoop(nowMs) {
  rafId = requestAnimationFrame(renderLoop);
  if (document.hidden || !state.playing) return;
  if (state.audioScopeEnabled) {
    scope?.tickAudio(nowMs);
  }
  // Throttle Canvas 2D chart + UTC clock DOM updates to ~10 fps (every 100 ms) so
  // software-rendered Chrome stays <2% CPU and never causes 4s segment-append hitches.
  if (nowMs - state.lastUiPaintMs >= 100) {
    state.lastUiPaintMs = nowMs;
    drawChart(nowMs);
    if (state.lastResult && state.lastSampleLocalMs > 0 && !audio.paused && !audio.seeking) {
      const dtMs = Math.max(0, Math.min(500, nowMs - state.lastSampleLocalMs));
      const estActual = state.lastResult.actualAcousticMs + dtMs * state.lastResult.playbackRate;
      el.pdtVal.textContent = fmtUtcTime(estActual);
    }
  }
}

function resetIosBallistic(nowMs = performance.now()) {
  if (state.iosStopTimer) {
    clearTimeout(state.iosStopTimer);
    state.iosStopTimer = null;
  }
  iosBallistic.resetPass({ preserveCalibration: true, nowMs });
}

function stepIosBallisticRate(localMs, res) {
  const rawErrMs = Number.isFinite(res.rawErrMs) ? res.rawErrMs : res.filteredErrMs;
  const cmd = iosBallistic.step({
    localMs,
    rawErrMs,
    syncEnabled: state.syncEnabled,
  });

  if (cmd.action === 'release') {
    if (state.iosStopTimer) {
      clearTimeout(state.iosStopTimer);
      state.iosStopTimer = null;
    }
    if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
    return;
  }

  if (cmd.action === 'engage') {
    applyPreservePitch(audio, resolvePreservePitch(cmd.rate));
    audio.playbackRate = cmd.rate;
    state.lastRateWriteMs = localMs;
    return;
  }

  if (cmd.action === 'stop') {
    const finishStop = (ts, stopRawErr) => {
      state.iosStopTimer = null;
      audio.playbackRate = 1.0;
      state.lastRateWriteMs = ts;
      iosBallistic.commitStop(ts, stopRawErr);
    };
    if (cmd.delayMs <= 0) {
      finishStop(localMs, cmd.stopRawErrMs);
    } else {
      state.iosStopTimer = setTimeout(() => {
        if (!state.playing || !iosBallistic.active) return;
        finishStop(performance.now(), cmd.stopRawErrMs);
      }, cmd.delayMs);
    }
  }
}

function runSyncTick() {
  const localMs = performance.now();
  updateDetectedOsLatency();

  if (!state.playing) return;

  const ct = audio.currentTime;
  const isPlayingOut =
    !audio.paused && !audio.seeking && audio.readyState >= 3 && Number.isFinite(ct);

  // Sample when audio.currentTime advances (reduces browser currentTime staircase jitter)
  // or at least every 200 ms so background tabs and UI stay responsive.
  const ctChanged = ct !== state.lastCurrentTime;
  const elapsed = localMs - state.lastSampleLocalMs;
  if (!isPlayingOut || (!ctChanged && elapsed < 200)) {
    return;
  }

  const playingDateMs = getHlsPlayingDateMs(hls, audio);
  if (!Number.isFinite(playingDateMs)) {
    el.syncStateBadge.className = statePillClass('ACQUIRING');
    el.syncStateBadge.textContent = 'ACQUIRING PDT';
    return;
  }

  state.lastCurrentTime = ct;
  state.lastSampleLocalMs = localMs;

  const serverNowMs = clock.now(localMs);
  const hwLatencyMs = getEffectiveHardwareLatencyMs();
  const win = getHlsWindowInfo(hls, audio);

  // Sanity check: is target time inside the available HLS playlist window?
  const targetAcousticMs = serverNowMs - state.targetLatencyMs;
  const desiredPlayingMs = targetAcousticMs + hwLatencyMs;
  if (win.windowStartMs !== null && win.windowEndMs !== null) {
    if (desiredPlayingMs < win.windowStartMs + 500) {
      showWarning(
        `Target latency (${(state.targetLatencyMs / 1000).toFixed(0)}s) is older than the stream window — lower Target Latency or check host NTP clock.`,
      );
    } else if (desiredPlayingMs > win.windowEndMs - 1000) {
      showWarning(
        `Target latency (${(state.targetLatencyMs / 1000).toFixed(0)}s) is ahead of the live edge — increase Target Latency or check host NTP clock.`,
      );
    } else if (el.warningBanner.textContent.startsWith('Target latency')) {
      showWarning('');
    }
  }

  const canSeek =
    audio.readyState >= 2 &&
    !audio.seeking &&
    win.seekableStartSec !== null &&
    win.seekableEndSec !== null &&
    win.seekableEndSec - win.seekableStartSec > 2;

  const res = pll.step({
    localMs,
    serverNowMs,
    playingDateMs,
    hardwareLatencyMs: hwLatencyMs,
    syncEnabled: state.syncEnabled,
    canSeek,
    // Keep background slewing extra gentle so even a sudden OS freeze can't overshoot
    maxSlewRateOverride: document.hidden ? 0.004 : null,
    // iOS ballistic controller holds 1.00000x directly on both hls.js and Native HLS;
    // don't wind up unused integral while locked.
    freezeIntegral: IS_IOS,
  });
  state.lastResult = res;

  if (res.action === 'seek') {
    const minSeek = win.seekableStartSec + 0.35;
    const maxSeek = Math.max(minSeek, win.seekableEndSec - 0.75);
    // Lead the seek by this device's learned decoder/audio-sink turnaround latency so
    // playback resumes near 0 ms instead of trailing by 200-800 ms on mobile/CoreAudio/PipeWire.
    const desiredCt = Math.max(
      minSeek,
      Math.min(maxSeek, ct + res.seekDeltaSec + state.seekLeadMs / 1000),
    );
    if (Math.abs(desiredCt - ct) > 0.025) {
      state.pendingSeek = {
        startedLocalMs: localMs,
        leadMsUsed: state.seekLeadMs,
      };
      audio.currentTime = desiredCt;
    }
    audio.playbackRate = 1.0;
    state.lastRateWriteMs = 0;
    resetIosBallistic(localMs);
  } else {
    // Once a coarse seek has settled (audio playing again for >=350 ms), measure the
    // residual landing error to refine seekLeadMs for any future seek on this device.
    if (state.pendingSeek && localMs - state.pendingSeek.startedLocalMs >= 350) {
      if (Number.isFinite(res.rawErrMs) && Math.abs(res.rawErrMs) < 3000) {
        const updated = state.pendingSeek.leadMsUsed + res.rawErrMs * 0.65;
        state.seekLeadMs = Math.max(0, Math.min(1500, updated));
      }
      state.pendingSeek = null;
    }

    // Use ballistic 2-write lock on ALL iOS engines (both hls.js ManagedMediaSource and
    // Safari Native AVPlayer flush CoreAudio/Bluetooth on every playbackRate write!).
    if (IS_IOS) {
      stepIosBallisticRate(localMs, res);
    } else {
      applyPreservePitch(audio, resolvePreservePitch(res.playbackRate));
      // Browser-aware playbackRate write throttling:
      // - Chrome/Edge SincResampler accepts smooth fine updates with zero glitches (40 ppm / 250 ms).
      // - Firefox AudioSink::SetPlaybackRate benefits from slightly coarser writes (120 ppm / 500 ms).
      // - Safari Native HLS (AVPlayer) / Desktop Safari uses calm continuous updates (80 ppm / 350 ms).
      const rateDiff = Math.abs(audio.playbackRate - res.playbackRate);
      const sinceWrite = localMs - state.lastRateWriteMs;
      const minDiff = IS_WEBKIT_SAFARI ? 0.00008 : IS_FIREFOX ? 0.00012 : 0.00004;
      const minIntervalMs = IS_WEBKIT_SAFARI ? 350 : IS_FIREFOX ? 500 : 250;
      const fastDiff = IS_WEBKIT_SAFARI ? 0.002 : IS_FIREFOX ? 0.002 : 0.0015;
      const fastIntervalMs = IS_WEBKIT_SAFARI ? 250 : IS_FIREFOX ? 200 : 150;
      const snapToUnity =
        Math.abs(res.playbackRate - 1.0) < 0.00003 && Math.abs(audio.playbackRate - 1.0) >= 0.00003;
      const shouldWrite =
        (rateDiff >= fastDiff && sinceWrite >= fastIntervalMs) ||
        (rateDiff >= minDiff && sinceWrite >= minIntervalMs) ||
        (snapToUnity && sinceWrite >= minIntervalMs);
      if (shouldWrite) {
        audio.playbackRate = res.playbackRate;
        state.lastRateWriteMs = localMs;
      }
    }
  }

  // Record 60s sparkline history & paint numeric DOM metrics at ~10 Hz (even with 20 Hz PLL)
  if (localMs - state.lastMetricPaintMs >= 100) {
    state.lastMetricPaintMs = localMs;
    if (Number.isFinite(res.filteredErrMs)) {
      state.errHistory.push({
        tLocalMs: localMs,
        filteredMs: res.filteredErrMs,
        rawMs: res.rawErrMs,
      });
      const cutoff = localMs - 60000;
      while (state.errHistory.length > 0 && state.errHistory[0].tLocalMs < cutoff) {
        state.errHistory.shift();
      }
    }

    if (!document.hidden) {
      renderPlaybackMetrics(res, win);
    }
  }
}

function drawChart(nowLocalMs) {
  const canvas = el.errChart;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(200, Math.min(2000, canvas.clientWidth || 800));
  const h = Math.max(120, Math.min(300, canvas.clientHeight || 160));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  // Auto-scale Y range nicely between ±30 ms and ±250 ms
  let maxAbs = 30;
  for (const pt of state.errHistory) {
    maxAbs = Math.max(maxAbs, Math.min(250, Math.abs(pt.filteredMs) * 1.25));
  }
  const yOf = (ms) => h / 2 - (Math.max(-maxAbs, Math.min(maxAbs, ms)) / maxAbs) * (h * 0.44);
  const xOf = (t) => ((t - (nowLocalMs - 60000)) / 60000) * w;

  // ±6 ms green lock band
  const yTop = yOf(6);
  const yBot = yOf(-6);
  ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
  ctx.fillRect(0, yTop, w, yBot - yTop);

  // Zero line
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  // Scale labels
  ctx.fillStyle = '#8b98ab';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText(`+${Math.round(maxAbs)} ms`, 8, 14);
  ctx.fillText('0 ms', 8, h / 2 - 4);
  ctx.fillText(`-${Math.round(maxAbs)} ms`, 8, h - 6);

  if (state.errHistory.length >= 2) {
    // Raw error faint cyan dots
    ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
    for (const pt of state.errHistory) {
      ctx.fillRect(xOf(pt.tLocalMs) - 1, yOf(pt.rawMs) - 1, 2, 2);
    }

    // Filtered error smooth orange curve
    ctx.strokeStyle = '#f97316';
    ctx.lineWidth = 2;
    ctx.beginPath();
    state.errHistory.forEach((pt, idx) => {
      const x = xOf(pt.tLocalMs);
      const y = yOf(pt.filteredMs);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  ctx.restore();
}

function renderPlaybackMetrics(res, win) {
  el.syncStateBadge.className = statePillClass(res.state);
  el.syncStateBadge.textContent = res.state;

  const errShown = res.filteredErrMs ?? res.rawErrMs;
  el.phaseErrVal.textContent = fmtSignedMs(errShown, 1);
  el.phaseErrVal.style.color =
    Math.abs(errShown) <= 6
      ? 'var(--green)'
      : Math.abs(errShown) <= 30
        ? 'var(--amber)'
        : 'var(--cyan)';

  el.phaseErrRaw.textContent = `raw: ${fmtSignedMs(res.rawErrMs, 1)} · seeks: ${res.seekCount}`;
  const appliedRate = Number.isFinite(audio.playbackRate) ? audio.playbackRate : res.playbackRate;
  el.rateVal.textContent = `${appliedRate.toFixed(5)}×`;
  el.driftVal.textContent = `learned drift: ${res.driftPpm >= 0 ? '+' : ''}${res.driftPpm.toFixed(1)} ppm`;
  el.pdtVal.textContent = fmtUtcTime(res.actualAcousticMs);

  const winSpan =
    win.windowStartMs !== null && win.windowEndMs !== null
      ? `${((win.windowEndMs - win.windowStartMs) / 1000).toFixed(1)} s`
      : '-- s';
  el.bufferVal.textContent =
    `target ${fmtUtcTime(res.targetAcousticMs)} · buf ${win.bufferedAheadSec.toFixed(1)}s · win ${winSpan}`;
}

// --- Room & Fleet Sync ---

function updateTargetLatencyUI(ms) {
  state.targetLatencyMs = ms;
  pll.updateConfig({ targetLatencyMs: ms });
  el.targetLatencyVal.textContent = `${(ms / 1000).toFixed(1)} s`;
  for (const btn of el.latencyButtons.querySelectorAll('button')) {
    btn.classList.toggle('active', Number(btn.dataset.latency) === ms);
  }
}

async function fetchRoomConfig() {
  try {
    const res = await fetch('/api/room', { cache: 'no-store' });
    if (!res.ok) return;
    const room = await res.json();
    if (isAllowedDazUrl(room.streamUrl, ['stream.daz.radio'])) {
      state.streamUrl = room.streamUrl;
    }
    if (isAllowedDazUrl(room.nowPlayingUrl, ['radio.daz.radio'])) {
      state.nowPlayingUrl = room.nowPlayingUrl;
    }
    if (Number.isFinite(room.targetLatencyMs)) {
      updateTargetLatencyUI(room.targetLatencyMs);
    }
    if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      el.lanUrlsBox.classList.remove('hidden');
      el.lanUrlsBox.textContent = `Open this same URL on another device to compare sync: ${location.origin}`;
    }
  } catch {
    // ignore
  }
}

let eventSource = null;
let sseReconnectTimer = null;
let sseBackoffMs = 1500;

function applyFleetSnapshot(snapshot) {
  if (!snapshot) return;
  if (
    snapshot.room &&
    Number.isFinite(snapshot.room.targetLatencyMs) &&
    snapshot.room.targetLatencyMs !== state.targetLatencyMs
  ) {
    updateTargetLatencyUI(snapshot.room.targetLatencyMs);
  }
  renderFleet(snapshot);
}

function connectEvents() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }

  const es = new EventSource('/api/events');
  eventSource = es;

  es.onopen = () => {
    sseBackoffMs = 1500;
  };

  es.addEventListener('room', (ev) => {
    try {
      const room = JSON.parse(ev.data);
      if (Number.isFinite(room.targetLatencyMs)) {
        updateTargetLatencyUI(room.targetLatencyMs);
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('fleet', (ev) => {
    try {
      applyFleetSnapshot(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    // If the browser gave up (CLOSED) or proxy dropped the stream, rebuild EventSource
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      if (eventSource === es) eventSource = null;
      const delay = sseBackoffMs;
      sseBackoffMs = Math.min(8000, sseBackoffMs * 1.5);
      sseReconnectTimer = setTimeout(connectEvents, delay);
    }
  };
}

function renderFleet(snapshot) {
  const devices = snapshot.devices ?? [];
  if (Number.isFinite(snapshot.maxSpreadMs)) {
    const s = snapshot.maxSpreadMs;
    el.fleetSpread.textContent = `House Spread Δ: ${s.toFixed(1)} ms`;
    el.fleetSpread.className =
      s <= 8 ? 'pill pill-green' : s <= 30 ? 'pill pill-amber' : 'pill pill-cyan';
  } else {
    el.fleetSpread.textContent =
      devices.filter((d) => d.playing).length === 1
        ? 'Open on a 2nd device to compare'
        : 'Spread: --';
    el.fleetSpread.className = 'pill pill-muted';
  }

  if (devices.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'muted';
    td.textContent = 'No active devices yet.';
    tr.appendChild(td);
    el.fleetBody.replaceChildren(tr);
    return;
  }

  const rows = devices.map((d) => {
    const isSelf = state.selfPublicId !== null && d.id === state.selfPublicId;
    const errTxt = d.playing ? fmtSignedMs(d.filteredErrMs ?? d.errMs, 1) : '--';
    const rateNum = Number.isFinite(d.playbackRate) ? d.playbackRate : 1;
    const driftNum = Number.isFinite(d.driftPpm) ? d.driftPpm : 0;
    const trimNum = Number.isFinite(d.trimMs) ? d.trimMs : 0;
    const osNum = Number.isFinite(d.outputLatencyMs) ? d.outputLatencyMs : 0;

    const rateTxt = d.playing
      ? `${rateNum.toFixed(5)}× (${driftNum >= 0 ? '+' : ''}${driftNum.toFixed(0)} ppm)`
      : '--';
    const trimTxt = `${trimNum >= 0 ? '+' : ''}${trimNum} + ${osNum.toFixed(0)} ms`;
    const rttTxt = Number.isFinite(d.clockRttMs) ? `${d.clockRttMs.toFixed(2)} ms` : '--';

    const tr = document.createElement('tr');
    if (isSelf) tr.className = 'self-row';

    const tdName = document.createElement('td');
    tdName.className = 'dev-name';
    tdName.textContent = `${String(d.name ?? 'Browser')}${isSelf ? ' (you)' : ''}`;

    const tdEngine = document.createElement('td');
    tdEngine.textContent = String(d.engine ?? 'unknown');

    const tdState = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = statePillClass(d.state);
    pill.textContent = String(d.state ?? 'IDLE');
    tdState.appendChild(pill);

    const tdErr = document.createElement('td');
    tdErr.textContent = errTxt;

    const tdRate = document.createElement('td');
    tdRate.textContent = rateTxt;

    const tdTrim = document.createElement('td');
    tdTrim.textContent = trimTxt;

    const tdRtt = document.createElement('td');
    tdRtt.textContent = rttTxt;

    tr.append(tdName, tdEngine, tdState, tdErr, tdRate, tdTrim, tdRtt);
    return tr;
  });

  el.fleetBody.replaceChildren(...rows);
}

function sendTelemetry(leaving = false) {
  const c = clock.getStatus();
  const r = state.lastResult;
  const payload = JSON.stringify({
    id: deviceId,
    name: state.deviceName,
    engine: state.activeEngine,
    playing: state.playing,
    syncEnabled: state.syncEnabled,
    state: state.playing ? (r?.state ?? pll.state) : 'IDLE',
    errMs: r?.rawErrMs ?? null,
    filteredErrMs: r?.filteredErrMs ?? null,
    playbackRate: state.playing && Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1,
    driftPpm: r?.driftPpm ?? 0,
    pitchMode: state.pitchMode,
    preservesPitch: Boolean(audio.preservesPitch),
    clockRttMs: c.minRttMs,
    clockUncertaintyMs: c.uncertaintyMs,
    outputLatencyMs: state.autoOsLatency ? state.detectedOsLatencyMs : 0,
    trimMs: state.trimMs,
    seeks: r?.seekCount ?? 0,
    leaving,
  });

  // Always use application/json + keepalive (instead of text/plain sendBeacon) so
  // the server can strictly require Content-Type: application/json against CSRF.
  fetch('/api/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    keepalive: leaving,
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (typeof data?.selfId === 'string') {
        state.selfPublicId = data.selfId;
      }
      // Piggyback fresh fleet + room snapshot on every telemetry response so
      // device discovery still updates every 1s even if SSE drops or buffers.
      if (data?.fleet) {
        applyFleetSnapshot(data.fleet);
      }
    })
    .catch(() => {});
}

async function pollNowPlaying() {
  if (document.hidden && !state.playing) return;
  try {
    const res = await fetch(state.nowPlayingUrl, {
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
    });
    if (!res.ok) return;
    const data = await res.json();
    const song = data.now_playing?.song;
    const isLive = Boolean(data.live?.is_live);
    el.onAirBadge.textContent = isLive
      ? `LIVE · ${data.live.streamer_name || 'DJ'}`
      : 'AUTODJ / ARCHIVE';
    el.onAirBadge.className = isLive ? 'pill pill-green' : 'pill pill-cyan';

    if (typeof song?.text === 'string' && song.text) {
      el.nowPlayingTitle.textContent = song.text;
    }
    const playlist = data.now_playing?.playlist;
    if (typeof playlist === 'string' && playlist) {
      el.nowPlayingSub.textContent = `${playlist} · stream.daz.radio/live/playlist.m3u8`;
    }
    const art = data.live?.art || song?.art;
    if (isAllowedDazUrl(art, ['radio.daz.radio'])) {
      el.coverArt.referrerPolicy = 'no-referrer';
      el.coverArt.src = art;
      el.coverArt.classList.remove('hidden');
    }
  } catch {
    // ignore
  }
}

// --- Event Listeners ---

el.playBtn.addEventListener('click', () => {
  if (state.playing) stopPlayback();
  else startPlayback();
});

el.syncToggleBtn.addEventListener('click', () => {
  state.syncEnabled = !state.syncEnabled;
  el.syncToggleBtn.classList.toggle('active', state.syncEnabled);
  el.syncToggleBtn.setAttribute('aria-pressed', String(state.syncEnabled));
  el.syncToggleBtn.textContent = state.syncEnabled ? 'Sync Lock: ON' : 'Sync Lock: OFF';
  applyPreservePitch(audio, resolvePreservePitch(audio.playbackRate));
  if (!state.syncEnabled) {
    audio.playbackRate = 1.0;
  }
});

el.clickTestBtn.addEventListener('click', () => {
  ensureAudioContext();
  if (clickTest.enabled) {
    clickTest.stop();
    el.clickTestBtn.classList.remove('active');
    el.clickTestBtn.setAttribute('aria-pressed', 'false');
    el.clickTestBtn.textContent = 'Click Test: OFF';
  } else {
    clickTest.start();
    el.clickTestBtn.classList.add('active');
    el.clickTestBtn.setAttribute('aria-pressed', 'true');
    el.clickTestBtn.textContent = 'Click Test: ON (1 Hz)';
  }
});

el.audioScopeBtn.addEventListener('click', () => {
  if (state.audioScopeEnabled) disableAudioScope();
  else enableAudioScope();
});

el.volumeSlider.addEventListener('input', () => {
  const v = Number(el.volumeSlider.value);
  if (!scope?.setVolume(v)) {
    audio.volume = v;
  }
  safeLocalSet(STORAGE_VOLUME, String(v));
});

for (const btn of el.scopeLayoutBtns.querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    const layout = btn.dataset.scopeLayout;
    state.scopeLayout = layout;
    safeLocalSet(STORAGE_SCOPE_LAYOUT, layout);
    el.scopeViewport.className = `scope-viewport layout-${layout}`;
    for (const b of el.scopeLayoutBtns.querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    scope?.applyLayout(layout);
    const st = scope?.getStatus();
    if (st && !st.contextLost) {
      el.glStatusHint.textContent = `WebGL2 active · ${st.views.length} views · DPR ${st.canvas.dpr}`;
    }
  });
}

el.colormapSelect.addEventListener('change', () => {
  const cm = el.colormapSelect.value;
  state.scopeColormap = cm;
  safeLocalSet(STORAGE_SCOPE_COLORMAP, cm);
  scope?.setColormap(cm);
});

el.captureScopeBtn.addEventListener('click', () => {
  if (!scope) return;
  const dataUrl = scope.capturePng(1400);
  if (!dataUrl) return;
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = `daz-sync-scope-${Date.now()}.png`;
  a.click();
});

el.deviceNameInput.addEventListener('input', () => {
  const name = el.deviceNameInput.value.trim() || guessDeviceName();
  state.deviceName = name;
  safeLocalSet(STORAGE_NAME, name);
});

function setTrimMs(val) {
  const clamped = Math.round(Math.max(-500, Math.min(500, val)));
  state.trimMs = clamped;
  el.trimSlider.value = String(clamped);
  el.trimVal.textContent = `${clamped >= 0 ? '+' : ''}${clamped} ms`;
  safeLocalSet(STORAGE_TRIM, String(clamped));
}

el.trimSlider.addEventListener('input', () => setTrimMs(Number(el.trimSlider.value)));

for (const btn of document.querySelectorAll('[data-trim]')) {
  btn.addEventListener('click', () => {
    if (btn.dataset.trimReset) setTrimMs(0);
    else setTrimMs(state.trimMs + Number(btn.dataset.trim));
  });
}

el.autoOsLatencyChk.addEventListener('change', () => {
  state.autoOsLatency = el.autoOsLatencyChk.checked;
  safeLocalSet(STORAGE_AUTO_OS, String(state.autoOsLatency));
  if (state.autoOsLatency) {
    state.osLatencySamples = [];
    state.osLatencyLatched = false;
    ensureAudioContext();
  }
});

el.pitchModeSelect.addEventListener('change', () => {
  state.pitchMode = el.pitchModeSelect.value;
  safeLocalSet(STORAGE_PITCH_MODE, state.pitchMode);
  applyPreservePitch(audio, resolvePreservePitch(audio.playbackRate));
});

for (const btn of el.latencyButtons.querySelectorAll('button')) {
  btn.addEventListener('click', async () => {
    const ms = Number(btn.dataset.latency);
    updateTargetLatencyUI(ms);
    await fetch('/api/room', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLatencyMs: ms }),
    }).catch(() => {});
  });
}

el.engineSelect.addEventListener('change', () => {
  state.enginePref = el.engineSelect.value;
  safeLocalSet(STORAGE_ENGINE, state.enginePref);
  if (state.playing) startPlayback();
});

el.resyncClockBtn.addEventListener('click', () => {
  clock.resyncNow();
});

el.relockAudioBtn.addEventListener('click', () => {
  state.osLatencySamples = [];
  state.osLatencyLatched = false;
  resetIosBallistic(performance.now());
  pll.rearmAcquire();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // Failsafe if a mobile OS suspends JS while hidden: immediately drop any aggressive
    // slew back to steady cruise (1 + learned crystal drift) so playbackRate cannot run away.
    if (state.playing && state.syncEnabled && Math.abs(audio.playbackRate - 1.0) > 0.0015) {
      audio.playbackRate = 1.0 + pll.integralRate;
    }
  } else {
    // Returning to foreground: immediately refresh clock if stale, re-tick PLL,
    // verify SSE is connected, and pull a fresh fleet snapshot.
    if (clock.getStatus().lastSampleAgeMs > 15000) {
      clock.sampleOnce().catch(() => {});
    }
    if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
      connectEvents();
    }
    runSyncTick();
    sendTelemetry(false);
  }
});

window.addEventListener('online', () => {
  connectEvents();
  clock.sampleOnce().catch(() => {});
  sendTelemetry(false);
});

window.addEventListener('pagehide', () => sendTelemetry(true));

// --- Boot ---
fetchRoomConfig();
connectEvents();
clock.start();
startBackgroundTicker();
pollNowPlaying();
setInterval(pollNowPlaying, 15000);
setTimeout(() => sendTelemetry(false), 300);
