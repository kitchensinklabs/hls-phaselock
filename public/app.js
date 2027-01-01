import { HlsPhaselock, getRecommendedHlsConfig } from './lib/phaselock.js';
import { computeSafeTargetLatencyMs } from './lib/hls-clock.js';
import { SyncClickTest } from './lib/click-test.js';
import { AudioRouteRecovery } from './lib/route-recovery.js';
import { WhitehatAudioScope, probeWebGL2 } from './lib/whitehat-scope.js';
import {
  validateStreamUrl,
  displayLabelFromUrl,
  streamKeyFromUrl,
  parseId3v2Metadata,
  sanitizeMetadataText,
  sanitizeExtinfTitle,
  resolvePresetByQuery,
  buildShareableStreamUrl,
} from './lib/stream-url.js';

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
    case 'STALLED':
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
const STORAGE_FOLLOW_ROOM_STREAM = 'daz-sync-follow-room-stream';
const STORAGE_FOLLOW_ROOM_VOLUME = 'daz-sync-follow-room-volume';

// Optional private house room scoping via ?room=<id> (defaults to 'default' room when omitted)
const activeRoomId = (() => {
  const raw = new URLSearchParams(location.search).get('room');
  return raw && /^[a-zA-Z0-9_-]{1,32}$/.test(raw) ? raw : '';
})();

// Optional direct stream link via ?preset=<slug> or ?stream=<https-url> (never auto-fetches on load)
const initialLinkQuery = (() => {
  const sp = new URLSearchParams(location.search);
  return {
    preset: (sp.get('preset') ?? '').trim(),
    stream: (sp.get('stream') ?? '').trim(),
  };
})();

function apiUrl(basePath) {
  return activeRoomId ? `${basePath}?room=${encodeURIComponent(activeRoomId)}` : basePath;
}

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

const DEFAULT_STREAM_URL = 'https://stream.daz.radio/live/playlist.m3u8';
const DEFAULT_STREAM_KEY = 'https://stream.daz.radio/live/playlist.m3u8';
const DEFAULT_STREAM_DISPLAY = 'stream.daz.radio/live/playlist.m3u8';

const initialTrim = Number(safeLocalGet(STORAGE_TRIM, '0'));
const state = {
  deviceName: safeLocalGet(STORAGE_NAME) || guessDeviceName(),
  selfPublicId: null,
  serverBootId: null,
  allowCustomStreams: false,
  presets: [
    {
      name: 'DAZ Radio',
      url: DEFAULT_STREAM_URL,
      streamKey: DEFAULT_STREAM_KEY,
      displayLabel: DEFAULT_STREAM_DISPLAY,
      isDaz: true,
    },
  ],
  dazStreamKey: DEFAULT_STREAM_KEY,
  // Room's authoritative stream state
  roomStreamUrl: DEFAULT_STREAM_URL,
  roomStreamKey: DEFAULT_STREAM_KEY,
  roomStreamDisplay: DEFAULT_STREAM_DISPLAY,
  roomStreamVersion: 1,
  roomStreamChangedBy: null,
  roomPdtAnchor: null,
  lastAppliedPdtAnchorSig: '',
  roomSeqAnchor: null,
  // Currently playing (or ready-to-play) stream on THIS device
  streamUrl: DEFAULT_STREAM_URL,
  playingStreamKey: DEFAULT_STREAM_KEY,
  playingStreamDisplay: DEFAULT_STREAM_DISPLAY,
  localLinkOverride: null, // { url, streamKey, displayLabel, hostname, presetName, isPreset, isDaz }
  initialLinkHandled: false,
  pendingRoomSwitch: null, // { kind?: 'room'|'link', url, streamKey, display, hostname?, label?, version?, changedBy?, resumeOnly? }
  followRoomStream: safeLocalGet(STORAGE_FOLLOW_ROOM_STREAM) === 'true',
  // Room-wide volume (private ?room= only, opt-in per device, default OFF)
  roomVolume: 0.85,
  roomVolumeVersion: 1,
  roomVolumeChangedBy: null,
  roomVolumeHydrated: false,
  followRoomVolume: safeLocalGet(STORAGE_FOLLOW_ROOM_VOLUME) === 'true',
  draggingRoomVolume: false,
  lastNonZeroRoomVolume: 0.85,
  roomVolSendTimer: null,
  pendingRoomVolToSend: null,
  lastRoomVolSentMs: 0,
  inFlightRoomVolPosts: 0,
  lastRoomVolNoticeMs: 0,
  autoAdjustLatencyOnLoad: false,
  hasAutoFittedThisLoad: false,
  hasId3Title: false,
  pdtMissingWarned: false,
  acquiringPdtSinceMs: 0,
  playbackStartedLocalMs: 0,
  lastStreamControlsSig: '',
  nowPlayingUrl: 'https://radio.daz.radio/api/nowplaying/daz',
  targetLatencyMs: 20000,
  trimMs: Number.isFinite(initialTrim) ? Math.round(Math.max(-500, Math.min(500, initialTrim))) : 0,
  autoOsLatency: safeLocalGet(STORAGE_AUTO_OS) === 'true',
  enginePref: safeLocalGet(STORAGE_ENGINE) || 'auto',
  pitchMode: safeLocalGet(STORAGE_PITCH_MODE) || 'off',
  audioScopeEnabled: false,
  scopeLayout: safeLocalGet(STORAGE_SCOPE_LAYOUT) === 'audio-3up' ? 'audio-3up' : 'audio-2up',
  scopeColormap: safeLocalGet(STORAGE_SCOPE_COLORMAP) || 'inferno',
  activeEngine: 'none',
  playing: false,
  syncEnabled: true,
  detectedOsLatencyMs: 0,
  osLatencySamples: [],
  osLatencyLatched: false,
  lastUiPaintMs: 0,
  lastMetricPaintMs: 0,
  lastTelemetrySentMs: 0,
  errHistory: [], // { tLocalMs, filteredMs, rawMs } (10 Hz -> max 600 pts)
};

// DOM references
const el = {
  liveDot: document.getElementById('liveDot'),
  stationTitle: document.getElementById('stationTitle'),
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
  streamSwitchBanner: document.getElementById('streamSwitchBanner'),
  streamSwitchText: document.getElementById('streamSwitchText'),
  switchNowBtn: document.getElementById('switchNowBtn'),
  switchIgnoreBtn: document.getElementById('switchIgnoreBtn'),
  streamNotice: document.getElementById('streamNotice'),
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
  autoLatencyBtn: document.getElementById('autoLatencyBtn'),
  customLatencyInput: document.getElementById('customLatencyInput'),
  setLatencyBtn: document.getElementById('setLatencyBtn'),
  streamSourceBlock: document.getElementById('streamSourceBlock'),
  streamPresetSelect: document.getElementById('streamPresetSelect'),
  copyStreamLinkBtn: document.getElementById('copyStreamLinkBtn'),
  customStreamRow: document.getElementById('customStreamRow'),
  customStreamInput: document.getElementById('customStreamInput'),
  loadStreamBtn: document.getElementById('loadStreamBtn'),
  followRoomStreamChk: document.getElementById('followRoomStreamChk'),
  streamSourceHelp: document.getElementById('streamSourceHelp'),
  roomVolumeBlock: document.getElementById('roomVolumeBlock'),
  roomVolumeSlider: document.getElementById('roomVolumeSlider'),
  roomVolumeVal: document.getElementById('roomVolumeVal'),
  roomMuteBtn: document.getElementById('roomMuteBtn'),
  followRoomVolumeChk: document.getElementById('followRoomVolumeChk'),
  roomVolumeHelp: document.getElementById('roomVolumeHelp'),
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
el.followRoomStreamChk.checked = state.followRoomStream;
el.followRoomVolumeChk.checked = state.followRoomVolume;

// Audio element — pure direct <audio> by default (zero WebAudio buffer underruns!)
const savedVol = Number(safeLocalGet(STORAGE_VOLUME, '0.85'));
const initialVol = Number.isFinite(savedVol) ? Math.max(0, Math.min(1, savedVol)) : 0.85;
el.volumeSlider.value = String(initialVol);
const audio = new Audio();
audio.preload = 'none';
audio.crossOrigin = 'anonymous';
audio.volume = initialVol;
audio.muted = initialVol <= 0.001;

// Optional whitehatgl WebGL2 Audio Scope (only initialized if WebGL2 is supported & toggled ON)
const hasWebGL2 = probeWebGL2();
if (!hasWebGL2) {
  el.audioScopeBtn.classList.add('hidden');
}
let scope = null;
let hls = null;
let audioCtx = null;
let rafId = null;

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

function ensureAudioContext() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      audioCtx = new AC({ latencyHint: 'playback' });
    }
  }
  if (audioCtx) {
    routeRecovery?.attachAudioContext(audioCtx);
  }
  if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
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

let noticeTimer = null;
function showNotice(msg, durationMs = 10000) {
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (!msg) {
    el.streamNotice.classList.add('hidden');
    el.streamNotice.textContent = '';
    return;
  }
  el.streamNotice.classList.remove('hidden');
  el.streamNotice.textContent = msg;
  if (durationMs > 0) {
    noticeTimer = setTimeout(() => {
      el.streamNotice.classList.add('hidden');
      el.streamNotice.textContent = '';
      noticeTimer = null;
    }, durationMs);
  }
}

function applyLocalVolume(rawVol, { save = true } = {}) {
  const num = Number(rawVol);
  if (!Number.isFinite(num)) return;
  const v = Math.round(Math.max(0, Math.min(1, num)) * 100) / 100;
  el.volumeSlider.value = String(v);
  audio.muted = v <= 0.001;
  if (!scope?.setVolume(v)) {
    audio.volume = v;
  }
  if (save) {
    safeLocalSet(STORAGE_VOLUME, String(v));
  }
}

function renderRoomVolumeControls() {
  const inPrivateRoom = Boolean(activeRoomId);
  const pct = Math.round(state.roomVolume * 100);
  if (!state.draggingRoomVolume) {
    el.roomVolumeSlider.value = String(state.roomVolume);
  }
  el.roomVolumeVal.textContent = `${pct}%`;
  el.roomMuteBtn.textContent = state.roomVolume <= 0.001 ? 'Unmute' : 'Mute';
  el.roomMuteBtn.classList.toggle('active', state.roomVolume <= 0.001);
  el.roomVolumeSlider.disabled = !inPrivateRoom;
  el.roomMuteBtn.disabled = !inPrivateRoom;
  el.followRoomVolumeChk.disabled = !inPrivateRoom;
  el.followRoomVolumeChk.checked = inPrivateRoom ? state.followRoomVolume : false;

  const iosNote = phaselock?.browser?.isIos
    ? ' Note: iOS Safari locks <audio> volume to hardware buttons (Mute/0% still silences playback; enabling Audio Scope allows software gain).'
    : '';
  el.roomVolumeHelp.textContent = inPrivateRoom
    ? `Off by default. Opt in on devices you want controlled together in this private ?room= session.${iosNote}`
    : 'Room volume is only available in private ?room=name sessions.';
}

function renderStreamSwitchBanner() {
  const pending = state.pendingRoomSwitch;
  if (!pending) {
    el.streamSwitchBanner.classList.add('hidden');
    el.streamSwitchText.textContent = '';
    return;
  }
  el.streamSwitchBanner.classList.remove('hidden');
  if (pending.kind === 'link') {
    el.streamSwitchText.textContent =
      `Link wants to play ${pending.label} (room is currently on ${state.roomStreamDisplay})`;
    el.switchNowBtn.textContent = 'Load for Room & Play';
    el.switchIgnoreBtn.textContent = 'Play Locally Only';
  } else if (pending.resumeOnly) {
    el.streamSwitchText.textContent = pending.routeResume
      ? 'Audio paused after output change — tap to resume playback'
      : `Switched to ${pending.display} — tap to resume playback`;
    el.switchNowBtn.textContent = 'Tap to Resume';
    el.switchIgnoreBtn.textContent = 'Ignore';
  } else {
    const who = pending.changedBy ? `${pending.changedBy} changed` : 'Room changed';
    el.streamSwitchText.textContent = `${who} stream to ${pending.display}`;
    el.switchNowBtn.textContent = 'Switch Stream';
    el.switchIgnoreBtn.textContent = 'Ignore';
  }
}

function isPlayingDazPreset() {
  return state.playingStreamKey === state.dazStreamKey && Boolean(state.nowPlayingUrl);
}

function resolveActiveStation(streamUrl = state.streamUrl, streamKey = state.playingStreamKey, displayLabel = state.playingStreamDisplay) {
  const preset = state.presets.find(
    (p) => p.url === streamUrl || (streamKey && p.streamKey === streamKey),
  );
  if (preset) {
    return {
      name: sanitizeMetadataText(preset.name, 80) || 'Live Stream',
      isPreset: true,
      isDaz: Boolean(preset.isDaz),
    };
  }
  let host = '';
  try {
    host = new URL(streamUrl).hostname;
  } catch {
    host = String(displayLabel ?? '').split('/')[0] || 'Custom Stream';
  }
  return {
    name: sanitizeMetadataText(host, 80) || 'Custom Stream',
    isPreset: false,
    isDaz: false,
  };
}

function updateStationHeader(station = resolveActiveStation()) {
  if (el.stationTitle) {
    el.stationTitle.textContent = station.name.toUpperCase();
  }
  document.title = `${station.name} · Sync Lab`;
}

function resetNowPlayingForStream(displayLabel, isDaz) {
  state.hasId3Title = false;
  const station = resolveActiveStation(state.streamUrl, state.playingStreamKey, displayLabel);
  updateStationHeader(station);
  if (isDaz) {
    el.onAirBadge.textContent = 'STREAM';
    el.onAirBadge.className = 'pill pill-muted';
    el.nowPlayingTitle.textContent = 'DAZ Radio Live Stream';
    el.nowPlayingSub.textContent = displayLabel;
    pollNowPlaying();
  } else {
    el.coverArt.classList.add('hidden');
    el.coverArt.removeAttribute('src');
    el.onAirBadge.textContent = station.isPreset ? 'LIVE HLS' : 'CUSTOM HLS';
    el.onAirBadge.className = 'pill pill-cyan';
    el.nowPlayingTitle.textContent = station.isPreset
      ? station.name
      : sanitizeMetadataText(displayLabel, 200) || 'Custom HLS Stream';
    el.nowPlayingSub.textContent = sanitizeMetadataText(displayLabel, 160);
  }
}

function renderStreamSourceControls() {
  const showControls = state.allowCustomStreams || state.presets.length > 1;
  el.streamSourceBlock.classList.toggle('hidden', !showControls);
  if (!showControls) return;

  const inPrivateRoom = Boolean(activeRoomId);
  const sig = `${state.allowCustomStreams}|${inPrivateRoom}|${state.roomStreamUrl}|${state.presets.map((p) => `${p.name}=${p.url}`).join(',')}`;
  if (sig === state.lastStreamControlsSig) return;
  state.lastStreamControlsSig = sig;

  const opts = state.presets.map((p) => {
    const opt = document.createElement('option');
    opt.value = p.url;
    opt.textContent = p.name;
    return opt;
  });
  if (state.allowCustomStreams) {
    const customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = 'Custom HTTPS HLS URL…';
    opts.push(customOpt);
  }
  el.streamPresetSelect.replaceChildren(...opts);

  const matchingPreset = state.presets.find((p) => p.url === state.roomStreamUrl);
  if (matchingPreset) {
    el.streamPresetSelect.value = matchingPreset.url;
    el.customStreamRow.classList.add('hidden');
  } else if (state.allowCustomStreams) {
    el.streamPresetSelect.value = '__custom__';
    el.customStreamRow.classList.remove('hidden');
  }

  el.streamPresetSelect.disabled = !inPrivateRoom;
  el.customStreamInput.disabled = !inPrivateRoom;
  el.loadStreamBtn.disabled = !inPrivateRoom;
  if (el.copyStreamLinkBtn) {
    el.copyStreamLinkBtn.disabled = false;
  }
  el.streamSourceHelp.textContent = inPrivateRoom
    ? 'Applies to everyone in this private ?room= session. Requires HTTPS + CORS (full URL is shared with room members over SSE).'
    : 'Default room is locked to the station stream. Open a private ?room=name URL to switch streams.';
}

function applyInitialLinkQuery() {
  if (!initialLinkQuery.preset && !initialLinkQuery.stream) return;

  let target = null;
  if (initialLinkQuery.preset) {
    const matched = resolvePresetByQuery(initialLinkQuery.preset, state.presets);
    if (!matched) {
      showWarning(
        `Unknown or ambiguous stream preset "${sanitizeMetadataText(initialLinkQuery.preset, 40)}" — choose a preset in Room & Stream Settings.`,
      );
      return;
    }
    let hostname = '';
    try {
      hostname = new URL(matched.url).hostname;
    } catch {
      hostname = matched.displayLabel;
    }
    target = {
      url: matched.url,
      streamKey: matched.streamKey,
      displayLabel: matched.displayLabel,
      hostname,
      presetName: matched.name,
      isPreset: true,
      isDaz: Boolean(matched.isDaz),
    };
  } else if (initialLinkQuery.stream) {
    const check = validateStreamUrl(initialLinkQuery.stream, {
      allowCustom: state.allowCustomStreams,
      allowedUrls: state.presets.map((p) => p.url),
    });
    if (!check.ok) {
      showWarning(`Linked stream rejected: ${check.error}`);
      return;
    }
    const matchedPreset = state.presets.find((p) => p.url === check.url);
    target = {
      url: check.url,
      streamKey: check.streamKey,
      displayLabel: check.displayLabel,
      hostname: check.hostname,
      presetName: matchedPreset?.name ?? null,
      isPreset: Boolean(matchedPreset),
      isDaz: Boolean(matchedPreset?.isDaz),
    };
  }

  if (!target) return;
  const label = target.presetName ? `${target.presetName} (${target.hostname})` : target.hostname;

  // Already matches the room's active stream — ready to play with zero auto-fetch
  if (target.url === state.roomStreamUrl) {
    if (!target.isDaz) {
      showNotice(`Direct link ready: ${label} — click ▶ Play Live to start.`, 12000);
    }
    return;
  }

  // Never auto-fetch or auto-POST /api/room on GET page load (Model 2 + anti-CSRF)
  state.localLinkOverride = target;
  state.streamUrl = target.url;
  state.playingStreamKey = target.streamKey;
  state.playingStreamDisplay = target.displayLabel;
  resetNowPlayingForStream(target.displayLabel, target.isDaz);

  if (activeRoomId) {
    state.pendingRoomSwitch = {
      kind: 'link',
      url: target.url,
      streamKey: target.streamKey,
      display: target.displayLabel,
      hostname: target.hostname,
      label,
    };
    renderStreamSwitchBanner();
  } else {
    showNotice(`Direct link loaded: ${label} — click ▶ Play Live to start.`, 15000);
  }
}

function showWarning(msg) {
  if (!msg) {
    el.warningBanner.classList.add('hidden');
    el.warningBanner.textContent = '';
  } else {
    el.warningBanner.classList.remove('hidden');
    el.warningBanner.textContent = msg;
  }
}

const NATIVE_NOISY_PDT_WARNING =
  'Safari Native HLS cannot smooth noisy playlist PDT tags (offsets may differ ±200–350 ms from hls.js peers) — switch HLS Engine to Auto (hls.js) on iOS 17.1+ for < 3 ms lock.';

function maybeWarnNativeNoisyPdt() {
  const activeAnchorMatches =
    state.playing &&
    state.activeEngine === 'native' &&
    state.roomPdtAnchor &&
    state.roomPdtAnchor.streamKey === state.playingStreamKey &&
    state.roomPdtAnchor.streamVersion === state.roomStreamVersion;
  if (activeAnchorMatches) {
    if (!el.warningBanner.textContent) {
      showWarning(NATIVE_NOISY_PDT_WARNING);
    }
  } else if (el.warningBanner.textContent === NATIVE_NOISY_PDT_WARNING) {
    showWarning('');
  }
}

function renderClockMetrics(status) {
  if (!status || status.minRttMs === null) return;
  el.clockRttVal.textContent = `${status.minRttMs.toFixed(2)} ms RTT`;
  const skewText =
    Math.abs(status.skewPpm) >= 0.5 ? ` · skew ${status.skewPpm.toFixed(1)} ppm` : '';
  el.clockDetail.textContent =
    `±${status.uncertaintyMs.toFixed(2)} ms · ${status.sampleCount} samples${skewText}`;
}

// Headless HlsPhaselock engine (single source of truth for SNTP + PLL + iOS ballistic lock)
const phaselock = new HlsPhaselock({
  timeUrl: '/api/time',
  targetLatencyMs: state.targetLatencyMs,
  getHardwareLatencyMs: getEffectiveHardwareLatencyMs,
  pitchMode: state.pitchMode,
  syncEnabled: state.syncEnabled,
  workerUrl: '/lib/ticker-worker.js',
  // Sync Lab rooms coordinate shared pdtAnchor on tick #1, so a 240s EMA suppresses
  // noisy archive PDT waves ~4-5x better than standalone 65s (steadier Chrome pitch &
  // far fewer iOS CoreAudio ballistic passes).
  epochEstimatorConfig: { tauSec: 240 },
  onClockUpdate: renderClockMetrics,
  onWindowWarning: (msg) => {
    if (msg || el.warningBanner.textContent.startsWith('Target latency')) {
      showWarning(msg);
      if (!msg) maybeWarnNativeNoisyPdt();
    }
  },
  onAcquiringPdt: () => {
    const now = performance.now();
    if (state.acquiringPdtSinceMs === 0) {
      state.acquiringPdtSinceMs = now;
    }
    if (state.activeEngine === 'native' && now - state.acquiringPdtSinceMs > 4000) {
      el.syncStateBadge.className = statePillClass('IDLE');
      el.syncStateBadge.textContent = 'UNSYNCED (NO PDT)';
      if (!state.pdtMissingWarned) {
        state.pdtMissingWarned = true;
        showWarning(
          'Safari Native HLS cannot sync streams without #EXT-X-PROGRAM-DATE-TIME — playing unsynced. Switch engine to hls.js or use a PDT stream.',
        );
      }
      return;
    }
    el.syncStateBadge.className = statePillClass('ACQUIRING');
    el.syncStateBadge.textContent = 'ACQUIRING SYNC';
  },
  onTick: ({ localMs, serverNowMs, result, windowInfo, appliedPlaybackRate, pdtSmoothing, anchorType }) => {
    state.acquiringPdtSinceMs = 0;
    if (el.warningBanner.textContent.startsWith('Playback blocked or failed:')) {
      showWarning('');
    }
    updateDetectedOsLatency();

    // True UTC-relative auto-latency fit once the stream window bounds are known
    if (
      !state.hasAutoFittedThisLoad &&
      windowInfo.windowStartMs !== null &&
      windowInfo.windowEndMs !== null
    ) {
      state.hasAutoFittedThisLoad = true;
      const shouldAutoFit = Boolean(activeRoomId);
      state.autoAdjustLatencyOnLoad = false;
      if (shouldAutoFit) {
        const idealMs = computeSafeTargetLatencyMs({
          serverNowMs,
          windowStartMs: windowInfo.windowStartMs,
          windowEndMs: windowInfo.windowEndMs,
          targetDurationSec: windowInfo.targetDurationSec ?? 4,
          currentTargetLatencyMs: state.targetLatencyMs,
          force: false,
        });
        if (idealMs !== null && idealMs !== state.targetLatencyMs) {
          postTargetLatency(idealMs);
          showNotice(
            `Auto-fitted target latency to ${(idealMs / 1000).toFixed(0)}s to match this stream's live window.`,
            8000,
          );
        }
      }
    }

    // Record 60s sparkline history & paint numeric DOM metrics at ~10 Hz (even with 20 Hz PLL)
    if (localMs - state.lastMetricPaintMs >= 100) {
      state.lastMetricPaintMs = localMs;
      if (Number.isFinite(result.filteredErrMs)) {
        state.errHistory.push({
          tLocalMs: localMs,
          filteredMs: result.filteredErrMs,
          rawMs: result.rawErrMs,
        });
        const cutoff = localMs - 60000;
        while (state.errHistory.length > 0 && state.errHistory[0].tLocalMs < cutoff) {
          state.errHistory.shift();
        }
      }
      if (!document.hidden) {
        renderPlaybackMetrics(result, windowInfo, appliedPlaybackRate, pdtSmoothing, anchorType);
      }
    }

    if (localMs - state.lastTelemetrySentMs >= 1000) {
      state.lastTelemetrySentMs = localMs;
      sendTelemetry(false);
    }
  },
});

const clickTest = new SyncClickTest({
  clock: phaselock.clock,
  getAudioContext: () => audioCtx,
  getHardwareLatencyMs: getEffectiveHardwareLatencyMs,
  intervalMs: 1000,
});

function clampAudioInsideLiveSeekable() {
  if (!audio.seekable || audio.seekable.length === 0) return false;
  const start = audio.seekable.start(0);
  const end = audio.seekable.end(audio.seekable.length - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 2) return false;
  const ct = audio.currentTime;
  if (!Number.isFinite(ct) || ct < start + 0.5 || ct > end - 0.25) {
    const targetSec = Math.max(4, state.targetLatencyMs / 1000);
    const desired = Math.max(start + 0.5, Math.min(end - 1.0, end - targetSec));
    audio.currentTime = desired;
    hls?.startLoad?.();
    return true;
  }
  return false;
}

function showRouteResumeBanner() {
  state.pendingRoomSwitch = {
    kind: 'room',
    url: state.streamUrl,
    streamKey: state.playingStreamKey,
    display: state.playingStreamDisplay,
    version: state.roomStreamVersion,
    changedBy: null,
    resumeOnly: true,
    routeResume: true,
  };
  renderStreamSwitchBanner();
}

const routeRecovery = new AudioRouteRecovery({
  audio,
  getAudioContext: () => audioCtx,
  onRouteChanged: () => {
    state.osLatencySamples = [];
    state.osLatencyLatched = false;
    phaselock.onAudioRouteChange();
  },
  onBeforeResume: () => {
    // Clamp expired seekable range BEFORE calling audio.play() so MSE doesn't hang
    // waiting for evicted fragments after a prolonged Bluetooth/sink outage.
    clampAudioInsideLiveSeekable();
  },
  onRecovered: ({ reason }) => {
    if (state.pendingRoomSwitch?.resumeOnly) {
      state.pendingRoomSwitch = null;
      renderStreamSwitchBanner();
    }
    clampAudioInsideLiveSeekable();
    if (audio.readyState < 3) {
      hls?.startLoad?.();
    }
    const label = reason === 'devicechange' ? 'Audio output changed' : 'Audio routing changed';
    showNotice(`${label} — resumed playback automatically.`, 6000);
  },
  onNeedsUserGesture: () => {
    showRouteResumeBanner();
  },
  onHardRecover: ({ level }) => {
    if (!state.playing) return;
    if (level === 'nudge') {
      // Force Chromium/PipeWire/CoreAudio to reopen the audio output stream on the active sink
      routeRecovery.suppressPauseBriefly(600);
      clampAudioInsideLiveSeekable();
      try {
        if (!audio.paused) audio.pause();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!state.playing) return;
        audio.play().catch((err) => {
          if (err?.name === 'NotAllowedError') {
            routeRecovery.markAwaitingUserGesture();
            showRouteResumeBanner();
          }
        });
      }, 80);
    } else if (level === 'media' && hls) {
      routeRecovery.suppressPauseBriefly(600);
      clampAudioInsideLiveSeekable();
      hls.recoverMediaError();
      audio.play().catch((err) => {
        if (err?.name === 'NotAllowedError') {
          routeRecovery.markAwaitingUserGesture();
          showRouteResumeBanner();
        }
      });
    } else {
      showNotice('Reconnecting audio after output change…', 6000);
      startPlayback({ fromAutoSwitch: true, fromRouteReload: true });
    }
  },
});

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => {
      if (!state.playing) {
        startPlayback();
      } else {
        audio.play().catch(() => {});
      }
    });
    navigator.mediaSession.setActionHandler('stop', () => {
      if (state.playing) stopPlayback();
    });
  } catch {
    // Ignore unsupported MediaSession actions
  }
}

function chooseEngine() {
  const HlsCtor = window.Hls;
  const hlsSupported = Boolean(HlsCtor && HlsCtor.isSupported());
  const nativeSupported = Boolean(audio.canPlayType('application/vnd.apple.mpegurl'));

  if (state.enginePref === 'hlsjs' && hlsSupported) return 'hlsjs';
  if (state.enginePref === 'native' && nativeSupported) return 'native';
  if (hlsSupported) return 'hlsjs';
  if (nativeSupported) return 'native';
  return 'unsupported';
}

function destroyStream({ preserveRecoveryCount = false } = {}) {
  routeRecovery.setPlaying(false, { preserveRecoveryCount });
  phaselock.detach();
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

function startPlayback({ fromAutoSwitch = false, fromRouteReload = false } = {}) {
  if (state.audioScopeEnabled || clickTest.enabled || state.autoOsLatency) {
    ensureAudioContext();
  }
  destroyStream({ preserveRecoveryCount: fromRouteReload });
  showWarning('');
  state.errHistory = [];
  state.pdtMissingWarned = false;
  state.hasAutoFittedThisLoad = false;
  state.hasId3Title = false;
  state.acquiringPdtSinceMs = 0;
  state.playbackStartedLocalMs = performance.now();

  const engine = chooseEngine();
  if (engine === 'unsupported') {
    showWarning('This browser supports neither hls.js (MSE/MMS) nor native HLS.');
    return;
  }

  // Track the exact streamKey & token-free display label for this playback session
  const prevPlayingKey = state.playingStreamKey;
  try {
    const parsed = new URL(state.streamUrl);
    state.playingStreamKey = streamKeyFromUrl(parsed);
    state.playingStreamDisplay = displayLabelFromUrl(parsed);
  } catch {
    state.playingStreamKey = state.roomStreamKey;
    state.playingStreamDisplay = state.roomStreamDisplay;
  }
  if (state.playingStreamKey !== prevPlayingKey || !isPlayingDazPreset()) {
    resetNowPlayingForStream(state.playingStreamDisplay, isPlayingDazPreset());
  }

  if (state.pendingRoomSwitch?.kind === 'link') {
    state.pendingRoomSwitch = null;
    renderStreamSwitchBanner();
  }
  state.playing = true;
  routeRecovery.setPlaying(true, { preserveRecoveryCount: fromRouteReload });
  routeRecovery.suppressPauseBriefly(800);
  state.activeEngine = engine;
  el.engineBadge.textContent = engine === 'hlsjs' ? 'ENGINE: HLS.JS' : 'ENGINE: NATIVE HLS';
  el.playBtn.textContent = '■ Stop';
  el.playBtn.classList.add('playing');
  el.liveDot.classList.add('live');

  if (engine === 'hlsjs') {
    const HlsCtor = window.Hls;
    const hlsCfg = {
      ...getRecommendedHlsConfig(state.targetLatencyMs),
      xhrSetup(xhr) {
        xhr.withCredentials = false;
      },
      fetchSetup(context, initParams) {
        return new Request(context.url, {
          ...initParams,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        });
      },
    };
    hls = new HlsCtor(hlsCfg);

    // Prefer audio-only rendition when a master playlist offers one (saves bandwidth/battery)
    hls.on(HlsCtor.Events.MANIFEST_PARSED, (_ev, data) => {
      const levels = data?.levels ?? hls?.levels ?? [];
      if (levels.length > 1) {
        let bestAudioIdx = -1;
        let bestBitrate = -1;
        for (let i = 0; i < levels.length; i++) {
          const lv = levels[i];
          const isAudioOnly = !lv.videoCodec && Boolean(lv.audioCodec || lv.attrs?.CODECS?.includes('mp4a'));
          if (isAudioOnly && (lv.bitrate ?? 0) >= bestBitrate) {
            bestBitrate = lv.bitrate ?? 0;
            bestAudioIdx = i;
          }
        }
        if (bestAudioIdx !== -1) {
          hls.currentLevel = bestAudioIdx;
          hls.loadLevel = bestAudioIdx;
          hls.nextLevel = bestAudioIdx;
        }
      }
    });

    // Fallback #EXTINF title display for non-DAZ streams without in-band ID3 metadata
    const applyExtinfTitle = (frag) => {
      if (isPlayingDazPreset() || state.hasId3Title || !frag?.title) return;
      const clean = sanitizeExtinfTitle(frag.title, 200);
      if (clean) {
        el.nowPlayingTitle.textContent = clean;
      }
    };

    hls.on(HlsCtor.Events.LEVEL_LOADED, (_ev, data) => {
      const frags = data?.details?.fragments;
      if (!Array.isArray(frags) || frags.length === 0) return;
      if (!isPlayingDazPreset() && !state.hasId3Title) {
        for (let i = frags.length - 1; i >= 0; i--) {
          if (frags[i]?.title) {
            applyExtinfTitle(frags[i]);
            break;
          }
        }
      }
    });

    hls.on(HlsCtor.Events.FRAG_CHANGED, (_ev, data) => {
      applyExtinfTitle(data?.frag);
    });

    // In-band ID3 timed metadata for non-DAZ streams (untrusted -> sanitized + textContent only)
    hls.on(HlsCtor.Events.FRAG_PARSING_METADATA, (_ev, data) => {
      if (isPlayingDazPreset() || !data?.samples) return;
      for (const sample of data.samples) {
        if (!(sample?.data instanceof Uint8Array)) continue;
        const parsed = parseId3v2Metadata(sample.data);
        if (parsed?.text) {
          state.hasId3Title = true;
          el.nowPlayingTitle.textContent = parsed.text;
          break;
        }
      }
    });

    hls.on(HlsCtor.Events.ERROR, (_ev, data) => {
      if (!data.fatal || !state.playing) return;
      if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
        if (
          !isPlayingDazPreset() &&
          (data.details === 'manifestLoadError' || data.details === 'levelLoadError')
        ) {
          showWarning(
            'Stream could not be loaded — confirm it uses HTTPS and allows cross-origin browser playback (CORS).',
          );
          return;
        }
        showWarning('Network hiccup — reconnecting stream...');
        hls.startLoad();
      } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
        showWarning('Media error — recovering decoder...');
        hls.recoverMediaError();
      } else {
        showWarning(`Fatal HLS error: ${sanitizeMetadataText(String(data.details ?? 'unknown'), 80)}`);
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

  phaselock.attach({ audio, hls, engine });
  state.lastAppliedPdtAnchorSig = '';
  if (
    state.roomPdtAnchor &&
    state.roomPdtAnchor.streamKey === state.playingStreamKey &&
    state.roomPdtAnchor.streamVersion === state.roomStreamVersion
  ) {
    state.lastAppliedPdtAnchorSig = `${state.roomPdtAnchor.cc}:${state.roomPdtAnchor.sn}:${Math.round(state.roomPdtAnchor.smoothedStartMs * 10)}:${state.roomPdtAnchor.rewriteMode ? 1 : 0}`;
    phaselock.applyExternalPdtAnchor(state.roomPdtAnchor);
  }
  if (
    state.roomSeqAnchor &&
    state.roomSeqAnchor.streamKey === state.playingStreamKey &&
    state.roomSeqAnchor.streamVersion === state.roomStreamVersion
  ) {
    phaselock.applyExternalSeqAnchor(state.roomSeqAnchor);
  }
  maybeWarnNativeNoisyPdt();

  audio.play().catch((err) => {
    if (err?.name === 'AbortError' && state.playing) {
      // Benign interruption while hls.js attaches MediaSource; playback resumes automatically
      return;
    }
    if (fromAutoSwitch && err?.name === 'NotAllowedError') {
      routeRecovery.markAwaitingUserGesture();
      state.pendingRoomSwitch = {
        url: state.streamUrl,
        streamKey: state.playingStreamKey,
        display: state.playingStreamDisplay,
        version: state.roomStreamVersion,
        changedBy: state.roomStreamChangedBy,
        resumeOnly: true,
        routeResume: fromRouteReload,
      };
      renderStreamSwitchBanner();
    } else {
      showWarning(`Playback blocked or failed: ${sanitizeMetadataText(String(err?.message ?? err), 120)}`);
    }
  });

  if (!rafId) {
    rafId = requestAnimationFrame(renderLoop);
  }
}

function stopPlayback() {
  state.playing = false;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  destroyStream();
  el.playBtn.textContent = '▶ Play Live';
  el.playBtn.classList.remove('playing');
  el.liveDot.classList.remove('live');
  el.syncStateBadge.className = statePillClass('IDLE');
  el.syncStateBadge.textContent = 'IDLE';
  el.phaseErrVal.textContent = '-- ms';
  el.phaseErrRaw.textContent = 'raw: -- ms · seeks: 0';
  el.rateVal.textContent = '1.00000×';
  el.pdtVal.textContent = '--:--:--.---';
  sendTelemetry(false);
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
    const lastRes = phaselock.lastResult;
    if (lastRes && phaselock.lastSampleLocalMs > 0 && !audio.paused && !audio.seeking) {
      const dtMs = Math.max(0, Math.min(500, nowMs - phaselock.lastSampleLocalMs));
      const appliedRate = Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1.0;
      const estActual = lastRes.actualAcousticMs + dtMs * appliedRate;
      el.pdtVal.textContent = fmtUtcTime(estActual);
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
    ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
    for (const pt of state.errHistory) {
      ctx.fillRect(xOf(pt.tLocalMs) - 1, yOf(pt.rawMs) - 1, 2, 2);
    }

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

function formatHeroSyncBadge(syncState, anchorType) {
  if (syncState === 'LOCKED') {
    if (anchorType === 'SEQ') return 'LOCKED · SEQ (room)';
    if (anchorType === 'PDT') return 'LOCKED · PDT';
    return 'LOCKED';
  }
  if (anchorType === 'SEQ' && syncState !== 'IDLE' && syncState !== 'PAUSED' && syncState !== 'STALLED') {
    return `${syncState} · SEQ`;
  }
  return syncState;
}

function formatTableSyncBadge(syncState, anchorType, playing) {
  const s = String(syncState ?? 'IDLE');
  if (s === 'LOCKED') {
    return anchorType === 'SEQ' ? 'LOCKED · SEQ' : 'LOCKED · PDT';
  }
  if (playing && anchorType === 'SEQ' && s !== 'IDLE' && s !== 'PAUSED' && s !== 'STALLED') {
    return `${s} · SEQ`;
  }
  return s;
}

function renderPlaybackMetrics(res, win, appliedRate, pdtSmoothing = null, anchorType = 'PDT') {
  el.syncStateBadge.className = statePillClass(res.state);
  el.syncStateBadge.textContent = formatHeroSyncBadge(res.state, anchorType);

  const errShown = res.filteredErrMs ?? res.rawErrMs;
  el.phaseErrVal.textContent = fmtSignedMs(errShown, 1);
  el.phaseErrVal.style.color =
    Math.abs(errShown) <= 6
      ? 'var(--green)'
      : Math.abs(errShown) <= 30
        ? 'var(--amber)'
        : 'var(--cyan)';

  el.phaseErrRaw.textContent = `raw: ${fmtSignedMs(res.rawErrMs, 1)} · seeks: ${res.seekCount}`;
  el.rateVal.textContent = `${appliedRate.toFixed(5)}×`;
  el.driftVal.textContent = `learned drift: ${res.driftPpm >= 0 ? '+' : ''}${res.driftPpm.toFixed(1)} ppm`;
  el.pdtVal.textContent = fmtUtcTime(res.actualAcousticMs);

  const winSpan =
    win.windowStartMs !== null && win.windowEndMs !== null
      ? `${((win.windowEndMs - win.windowStartMs) / 1000).toFixed(1)} s`
      : '-- s';
  const modeTag =
    anchorType === 'SEQ'
      ? ' · SEQ room-relative (no PDT)'
      : pdtSmoothing?.active
        ? ' · PDT smoothed'
        : '';
  el.bufferVal.textContent =
    `target ${fmtUtcTime(res.targetAcousticMs)} · buf ${win.bufferedAheadSec.toFixed(1)}s · win ${winSpan}${modeTag}`;
}

// --- Room & Fleet Sync ---

function updateTargetLatencyUI(ms) {
  state.targetLatencyMs = ms;
  phaselock.setTargetLatencyMs(ms);
  el.targetLatencyVal.textContent = `${(ms / 1000).toFixed(1)} s`;
  for (const btn of el.latencyButtons.querySelectorAll('button[data-latency]')) {
    btn.classList.toggle('active', Number(btn.dataset.latency) === ms);
  }
  if (el.customLatencyInput && document.activeElement !== el.customLatencyInput) {
    el.customLatencyInput.value = String(Math.round(ms / 1000));
  }
}

async function postTargetLatency(rawMs) {
  const ms = Math.round(Math.max(4000, Math.min(180000, rawMs)) / 1000) * 1000;
  updateTargetLatencyUI(ms);
  const res = await fetch(apiUrl('/api/room'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetLatencyMs: ms,
      streamVersion: state.roomStreamVersion,
    }),
  }).catch(() => null);
  if (res?.status === 409) {
    const data = await res.json().catch(() => null);
    if (data?.room) applyRoomState(data.room, { fromSse: true });
  }
}

async function sendRoomVolumeNow(vol) {
  if (!activeRoomId) return;
  const clamped = Math.round(Math.max(0, Math.min(1, vol)) * 100) / 100;
  state.lastRoomVolSentMs = performance.now();
  state.inFlightRoomVolPosts += 1;
  try {
    const res = await fetch(apiUrl('/api/room'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomVolume: clamped,
        changedBy: state.deviceName,
      }),
    }).catch(() => null);
    if (!res) return;
    if (res.status === 429) {
      showWarning('Room volume update rate-limited — wait a moment and try again.');
      return;
    }
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (data && Number.isFinite(data.roomVolume)) {
      state.roomVolume = data.roomVolume;
      if (Number.isFinite(data.roomVolumeVersion)) {
        state.roomVolumeVersion = Math.max(state.roomVolumeVersion, data.roomVolumeVersion);
      }
      state.roomVolumeChangedBy =
        typeof data.roomVolumeChangedBy === 'string' ? data.roomVolumeChangedBy : null;
      if (data.roomVolume > 0.001) {
        state.lastNonZeroRoomVolume = data.roomVolume;
      }
      renderRoomVolumeControls();
    }
  } finally {
    state.inFlightRoomVolPosts = Math.max(0, state.inFlightRoomVolPosts - 1);
  }
}

function scheduleRoomVolumePost(vol, immediate = false) {
  if (!activeRoomId) return;
  const clamped = Math.round(Math.max(0, Math.min(1, vol)) * 100) / 100;
  state.pendingRoomVolToSend = clamped;
  if (immediate) {
    if (state.roomVolSendTimer) {
      clearTimeout(state.roomVolSendTimer);
      state.roomVolSendTimer = null;
    }
    const target = state.pendingRoomVolToSend;
    state.pendingRoomVolToSend = null;
    sendRoomVolumeNow(target);
    return;
  }
  const elapsed = performance.now() - state.lastRoomVolSentMs;
  if (elapsed >= 250 && !state.roomVolSendTimer) {
    const target = state.pendingRoomVolToSend;
    state.pendingRoomVolToSend = null;
    sendRoomVolumeNow(target);
    return;
  }
  if (!state.roomVolSendTimer) {
    const waitMs = Math.max(50, 250 - elapsed);
    state.roomVolSendTimer = setTimeout(() => {
      state.roomVolSendTimer = null;
      if (state.pendingRoomVolToSend !== null) {
        const target = state.pendingRoomVolToSend;
        state.pendingRoomVolToSend = null;
        sendRoomVolumeNow(target);
      }
    }, waitMs);
  }
}

function applyRoomState(room, { fromSse = false } = {}) {
  if (!room || typeof room !== 'object') return;

  // Detect in-memory room reset after a server restart
  let serverRestarted = false;
  if (typeof room.serverBootId === 'string') {
    if (state.serverBootId !== null && state.serverBootId !== room.serverBootId) {
      serverRestarted = true;
      // Reset monotonic versions on restart; keep roomVolumeVersion at 1 so default 0.85 never blasts quiet followers
      state.roomStreamVersion = 1;
      state.roomVolumeVersion = 1;
      showNotice('Server restarted — room stream and latency were reset to defaults.', 12000);
    }
    state.serverBootId = room.serverBootId;
  }

  if (typeof room.allowCustomStreams === 'boolean') {
    state.allowCustomStreams = room.allowCustomStreams;
  }
  if (Array.isArray(room.presets) && room.presets.length > 0) {
    state.presets = room.presets;
    const dazPreset = room.presets.find((p) => p.isDaz);
    if (dazPreset?.streamKey) {
      state.dazStreamKey = dazPreset.streamKey;
    }
  }
  if (room.nowPlayingUrl === null) {
    state.nowPlayingUrl = null;
  } else if (isAllowedDazUrl(room.nowPlayingUrl, ['radio.daz.radio'])) {
    state.nowPlayingUrl = room.nowPlayingUrl;
  }

  if (Number.isFinite(room.targetLatencyMs) && room.targetLatencyMs !== state.targetLatencyMs) {
    updateTargetLatencyUI(room.targetLatencyMs);
  }

  // Room-wide volume sync (opt-in per device, private ?room= only, restart-blast-proof)
  if (Number.isFinite(room.roomVolume)) {
    const incomingVol = Math.round(Math.max(0, Math.min(1, room.roomVolume)) * 100) / 100;
    const incomingVolVer = Number.isFinite(room.roomVolumeVersion) ? room.roomVolumeVersion : 1;
    const incomingVolBy =
      typeof room.roomVolumeChangedBy === 'string' ? room.roomVolumeChangedBy : null;
    const isInitialHydrate = !state.roomVolumeHydrated;
    state.roomVolumeHydrated = true;

    if (!state.draggingRoomVolume) {
      if (isInitialHydrate) {
        state.roomVolume = incomingVol;
        state.roomVolumeVersion = incomingVolVer;
        state.roomVolumeChangedBy = incomingVolBy;
        if (incomingVol > 0.001) state.lastNonZeroRoomVolume = incomingVol;
        if (
          activeRoomId &&
          state.followRoomVolume &&
          (incomingVolVer > 1 || Boolean(incomingVolBy))
        ) {
          applyLocalVolume(incomingVol, { save: true });
        }
      } else if (serverRestarted) {
        state.roomVolume = incomingVol;
        state.roomVolumeVersion = Math.max(1, incomingVolVer);
        state.roomVolumeChangedBy = incomingVolBy;
        if (incomingVol > 0.001) state.lastNonZeroRoomVolume = incomingVol;
      } else if (incomingVolVer > state.roomVolumeVersion) {
        state.roomVolume = incomingVol;
        state.roomVolumeVersion = incomingVolVer;
        state.roomVolumeChangedBy = incomingVolBy;
        if (incomingVol > 0.001) state.lastNonZeroRoomVolume = incomingVol;
        if (activeRoomId && state.followRoomVolume) {
          applyLocalVolume(incomingVol, { save: true });
          const nowMs = performance.now();
          if (state.inFlightRoomVolPosts === 0 && nowMs - state.lastRoomVolNoticeMs >= 1500) {
            state.lastRoomVolNoticeMs = nowMs;
            const pct = Math.round(incomingVol * 100);
            const who = incomingVolBy ? ` by ${incomingVolBy}` : '';
            showNotice(`Room volume set to ${pct}%${who}`, 4500);
          }
        }
      }
    }
  }

  const incomingVersion = Number.isFinite(room.streamVersion) ? room.streamVersion : 1;
  const validated = validateStreamUrl(room.streamUrl, {
    allowCustom: state.allowCustomStreams,
    allowedUrls: state.presets.map((p) => p.url),
  });

  if (validated.ok) {
    const streamChanged =
      incomingVersion > state.roomStreamVersion ||
      (fromSse && validated.url !== state.roomStreamUrl && incomingVersion >= state.roomStreamVersion);

    state.roomStreamUrl = validated.url;
    state.roomStreamKey = validated.streamKey;
    state.roomStreamDisplay = validated.displayLabel;
    state.roomStreamVersion = Math.max(state.roomStreamVersion, incomingVersion);
    state.roomStreamChangedBy = typeof room.streamChangedBy === 'string' ? room.streamChangedBy : null;

    if (!state.playing) {
      // Idle tab: populate new stream URL without fetching or auto-starting audio,
      // unless a direct ?preset= / ?stream= link override is intentionally staged locally.
      if (!state.localLinkOverride) {
        const idleStreamChanged =
          validated.url !== state.streamUrl || validated.streamKey !== state.playingStreamKey;
        state.streamUrl = validated.url;
        state.playingStreamKey = validated.streamKey;
        state.playingStreamDisplay = validated.displayLabel;
        state.pendingRoomSwitch = null;
        renderStreamSwitchBanner();
        if (idleStreamChanged) {
          resetNowPlayingForStream(validated.displayLabel, validated.streamKey === state.dazStreamKey);
        }
      }
    } else if (validated.url === state.streamUrl) {
      state.pendingRoomSwitch = null;
      renderStreamSwitchBanner();
    } else if (streamChanged) {
      // Playing a different stream -> Model 2 (manual banner by default, opt-in follow toggle)
      if (state.followRoomStream) {
        state.localLinkOverride = null;
        state.streamUrl = validated.url;
        state.pendingRoomSwitch = null;
        renderStreamSwitchBanner();
        showNotice(`Switched to ${validated.hostname} (followed room)`, 10000);
        startPlayback({ fromAutoSwitch: true });
      } else {
        state.pendingRoomSwitch = {
          kind: 'room',
          url: validated.url,
          streamKey: validated.streamKey,
          display: validated.displayLabel,
          version: state.roomStreamVersion,
          changedBy: state.roomStreamChangedBy,
        };
        renderStreamSwitchBanner();
      }
    }
  }

  // Apply direct ?preset= / ?stream= link once presets & room state are hydrated
  if (!state.initialLinkHandled && (initialLinkQuery.preset || initialLinkQuery.stream)) {
    state.initialLinkHandled = true;
    applyInitialLinkQuery();
  }

  state.roomPdtAnchor =
    room.pdtAnchor && typeof room.pdtAnchor === 'object' ? room.pdtAnchor : null;
  if (
    state.roomPdtAnchor &&
    state.roomPdtAnchor.streamKey === state.playingStreamKey &&
    state.roomPdtAnchor.streamVersion === state.roomStreamVersion &&
    (state.selfPublicId === null || state.roomPdtAnchor.ownerId !== state.selfPublicId)
  ) {
    const anchorSig = `${state.roomPdtAnchor.cc}:${state.roomPdtAnchor.sn}:${Math.round(state.roomPdtAnchor.smoothedStartMs * 10)}:${state.roomPdtAnchor.rewriteMode ? 1 : 0}`;
    if (anchorSig !== state.lastAppliedPdtAnchorSig) {
      state.lastAppliedPdtAnchorSig = anchorSig;
      phaselock.applyExternalPdtAnchor(state.roomPdtAnchor);
    }
  } else if (!state.roomPdtAnchor) {
    state.lastAppliedPdtAnchorSig = '';
  }
  maybeWarnNativeNoisyPdt();

  state.roomSeqAnchor =
    room.seqAnchor && typeof room.seqAnchor === 'object' ? room.seqAnchor : null;
  if (
    state.roomSeqAnchor &&
    state.roomSeqAnchor.streamKey === state.playingStreamKey &&
    state.roomSeqAnchor.streamVersion === state.roomStreamVersion &&
    (state.selfPublicId === null || state.roomSeqAnchor.ownerId !== state.selfPublicId)
  ) {
    phaselock.applyExternalSeqAnchor(state.roomSeqAnchor);
  }

  updateStationHeader();
  renderStreamSourceControls();
  renderRoomVolumeControls();
}

async function fetchRoomConfig() {
  try {
    const res = await fetch(apiUrl('/api/room'), { cache: 'no-store' });
    if (!res.ok) return;
    const room = await res.json();
    applyRoomState(room, { fromSse: false });
    if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      const shareUrl = activeRoomId
        ? `${location.origin}/?room=${encodeURIComponent(activeRoomId)}`
        : location.origin;
      el.lanUrlsBox.classList.remove('hidden');
      el.lanUrlsBox.textContent = `Open this same URL on another device to compare sync: ${shareUrl}`;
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
  if (snapshot.room) {
    applyRoomState(snapshot.room, { fromSse: true });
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

  const es = new EventSource(apiUrl('/api/events'));
  eventSource = es;

  es.onopen = () => {
    sseBackoffMs = 1500;
  };

  es.addEventListener('room', (ev) => {
    try {
      applyRoomState(JSON.parse(ev.data), { fromSse: true });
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
    if (snapshot.spreadAnchorType === 'SEQ') {
      el.fleetSpread.textContent = `Room Spread Δ (SEQ · room-relative): ${s.toFixed(1)} ms`;
    } else {
      el.fleetSpread.textContent = `House Spread Δ (PDT): ${s.toFixed(1)} ms`;
    }
    el.fleetSpread.className =
      s <= 8 ? 'pill pill-green' : s <= 30 ? 'pill pill-amber' : 'pill pill-cyan';
  } else {
    const playingDevs = devices.filter((d) => d.playing);
    const hasMixedAnchors =
      playingDevs.some((d) => d.anchorType === 'SEQ') &&
      playingDevs.some((d) => d.anchorType === 'PDT');
    el.fleetSpread.textContent = hasMixedAnchors
      ? 'Spread: mixed PDT/SEQ (not comparable)'
      : playingDevs.length === 1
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
    pill.textContent = formatTableSyncBadge(d.state, d.anchorType, d.playing);
    tdState.appendChild(pill);
    if (d.playing && d.streamKey && state.roomStreamKey && d.streamKey !== state.roomStreamKey) {
      const diffPill = document.createElement('span');
      diffPill.className = 'pill pill-muted pill-inline';
      diffPill.textContent = 'OTHER STREAM';
      tdState.appendChild(diffPill);
    }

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
  const st = phaselock.getStatus();
  if (state.playing && !leaving) {
    routeRecovery.checkHealth({
      nowMs: performance.now(),
      isStalled: st.state === 'STALLED',
      playingOut: st.playingOut,
      paused: Boolean(audio.paused),
    });
  }
  if (state.playing && !st.playingOut && (st.state === 'PAUSED' || st.state === 'STALLED')) {
    el.syncStateBadge.className = statePillClass(st.state);
    el.syncStateBadge.textContent = st.state;
  }
  const payload = JSON.stringify({
    id: deviceId,
    name: state.deviceName,
    engine: state.activeEngine,
    playing: Boolean(st.playing && st.playingOut),
    syncEnabled: state.syncEnabled,
    state: st.state,
    errMs: st.rawErrMs,
    filteredErrMs: st.filteredErrMs,
    playbackRate: st.playbackRate,
    driftPpm: st.driftPpm,
    pitchMode: st.pitchMode,
    preservesPitch: st.preservesPitch,
    pdtSmoothed: Boolean(st.pdtSmoothing?.active),
    anchorType: st.anchorType ?? 'NONE',
    pdtAnchor: st.playingOut && st.pdtSmoothing?.active ? st.pdtAnchor : null,
    seqAnchor: st.playingOut && st.anchorType === 'SEQ' ? st.seqAnchor : null,
    streamKey: state.playing ? state.playingStreamKey : null,
    streamVersion: state.roomStreamVersion,
    clockRttMs: st.clock.minRttMs,
    clockUncertaintyMs: st.clock.uncertaintyMs,
    outputLatencyMs: state.autoOsLatency ? state.detectedOsLatencyMs : 0,
    trimMs: state.trimMs,
    seeks: st.seeks,
    leaving,
  });

  fetch(apiUrl('/api/telemetry'), {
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
      if (data?.fleet) {
        applyFleetSnapshot(data.fleet);
      }
    })
    .catch(() => {});
}

async function pollNowPlaying() {
  if (document.hidden && !state.playing) return;
  if (!isPlayingDazPreset()) return;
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
  phaselock.setSyncEnabled(state.syncEnabled);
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
  applyLocalVolume(Number(el.volumeSlider.value), { save: true });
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
  a.download = `hls-phaselock-scope-${Date.now()}.png`;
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
  phaselock.setPitchMode(state.pitchMode);
});

for (const btn of el.latencyButtons.querySelectorAll('button[data-latency]')) {
  btn.addEventListener('click', () => {
    postTargetLatency(Number(btn.dataset.latency));
  });
}

el.autoLatencyBtn.addEventListener('click', () => {
  const win = phaselock.lastWindowInfo;
  if (!state.playing || !win || win.windowStartMs === null || win.windowEndMs === null) {
    showNotice('Start playback first so Auto can measure the live stream window.', 6000);
    return;
  }
  const idealMs = computeSafeTargetLatencyMs({
    serverNowMs: phaselock.clock.now(),
    windowStartMs: win.windowStartMs,
    windowEndMs: win.windowEndMs,
    targetDurationSec: win.targetDurationSec ?? 4,
    currentTargetLatencyMs: state.targetLatencyMs,
    force: true,
  });
  if (idealMs === null) {
    showNotice('Stream window is too short to auto-fit target latency.', 6000);
    return;
  }
  postTargetLatency(idealMs);
  showNotice(`Auto-fitted target latency to ${(idealMs / 1000).toFixed(0)}s for this stream.`, 6000);
});

function applyCustomLatencyInput() {
  const sec = Number(el.customLatencyInput.value);
  if (!Number.isFinite(sec)) return;
  const clampedSec = Math.round(Math.max(4, Math.min(180, sec)));
  el.customLatencyInput.value = String(clampedSec);
  postTargetLatency(clampedSec * 1000);
}

el.setLatencyBtn.addEventListener('click', applyCustomLatencyInput);
el.customLatencyInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    applyCustomLatencyInput();
  }
});

async function submitRoomStreamChange(rawUrl) {
  if (!activeRoomId) {
    showWarning('Open a private ?room=name URL to switch streams across devices.');
    return;
  }
  const check = validateStreamUrl(rawUrl, {
    allowCustom: state.allowCustomStreams,
    allowedUrls: state.presets.map((p) => p.url),
  });
  if (!check.ok) {
    showWarning(check.error);
    return;
  }

  const res = await fetch(apiUrl('/api/room'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      streamUrl: check.url,
      changedBy: state.deviceName,
    }),
  }).catch(() => null);

  if (!res) {
    showWarning('Could not reach room server to switch stream.');
    return;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    showWarning(data?.error || 'Stream switch rejected by server.');
    return;
  }

  // Apply authoritative room state and start/switch playback locally
  state.localLinkOverride = null;
  state.autoAdjustLatencyOnLoad = true;
  state.streamUrl = data.streamUrl;
  state.pendingRoomSwitch = null;
  applyRoomState(data, { fromSse: false });
  showNotice(`Loaded stream ${check.hostname}`, 8000);
  if (state.playing) {
    startPlayback();
  }
  return true;
}

el.streamPresetSelect.addEventListener('change', () => {
  const val = el.streamPresetSelect.value;
  if (val === '__custom__') {
    el.customStreamRow.classList.remove('hidden');
    el.customStreamInput.focus();
  } else {
    el.customStreamRow.classList.add('hidden');
    submitRoomStreamChange(val);
  }
});

el.copyStreamLinkBtn.addEventListener('click', async () => {
  const built = buildShareableStreamUrl({
    origin: location.origin,
    roomId: activeRoomId,
    streamUrl: state.streamUrl,
    presets: state.presets,
  });
  const suffix = built.hasQueryParams ? ' (includes stream URL query parameters)' : '';
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(built.url);
      showNotice(`Copied direct link${suffix}: ${built.url}`, 8000);
    } else {
      showNotice(`Share link${suffix}: ${built.url}`, 15000);
    }
  } catch {
    showNotice(`Share link${suffix}: ${built.url}`, 15000);
  }
});

el.loadStreamBtn.addEventListener('click', () => {
  submitRoomStreamChange(el.customStreamInput.value);
});

el.customStreamInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    submitRoomStreamChange(el.customStreamInput.value);
  }
});

el.followRoomStreamChk.addEventListener('change', () => {
  state.followRoomStream = el.followRoomStreamChk.checked;
  safeLocalSet(STORAGE_FOLLOW_ROOM_STREAM, String(state.followRoomStream));
});

const beginRoomVolDrag = () => {
  state.draggingRoomVolume = true;
};
const endRoomVolDrag = () => {
  state.draggingRoomVolume = false;
};
el.roomVolumeSlider.addEventListener('pointerdown', beginRoomVolDrag);
el.roomVolumeSlider.addEventListener('mousedown', beginRoomVolDrag);
el.roomVolumeSlider.addEventListener('touchstart', beginRoomVolDrag, { passive: true });
el.roomVolumeSlider.addEventListener('pointerup', endRoomVolDrag);
el.roomVolumeSlider.addEventListener('mouseup', endRoomVolDrag);
el.roomVolumeSlider.addEventListener('touchend', endRoomVolDrag);
el.roomVolumeSlider.addEventListener('pointercancel', endRoomVolDrag);
el.roomVolumeSlider.addEventListener('blur', endRoomVolDrag);

el.roomVolumeSlider.addEventListener('input', () => {
  if (!activeRoomId) return;
  const v = Math.round(Math.max(0, Math.min(1, Number(el.roomVolumeSlider.value))) * 100) / 100;
  state.roomVolume = v;
  if (v > 0.001) state.lastNonZeroRoomVolume = v;
  el.roomVolumeVal.textContent = `${Math.round(v * 100)}%`;
  el.roomMuteBtn.textContent = v <= 0.001 ? 'Unmute' : 'Mute';
  el.roomMuteBtn.classList.toggle('active', v <= 0.001);
  if (state.followRoomVolume) {
    applyLocalVolume(v, { save: true });
  }
  scheduleRoomVolumePost(v, false);
});

el.roomVolumeSlider.addEventListener('change', () => {
  state.draggingRoomVolume = false;
  if (!activeRoomId) return;
  const v = Math.round(Math.max(0, Math.min(1, Number(el.roomVolumeSlider.value))) * 100) / 100;
  state.roomVolume = v;
  if (v > 0.001) state.lastNonZeroRoomVolume = v;
  if (state.followRoomVolume) {
    applyLocalVolume(v, { save: true });
  }
  scheduleRoomVolumePost(v, true);
});

el.roomMuteBtn.addEventListener('click', () => {
  if (!activeRoomId) return;
  const nextVol = state.roomVolume > 0.001 ? 0 : state.lastNonZeroRoomVolume || 0.85;
  if (state.roomVolume > 0.001) {
    state.lastNonZeroRoomVolume = state.roomVolume;
  }
  state.roomVolume = nextVol;
  renderRoomVolumeControls();
  if (state.followRoomVolume) {
    applyLocalVolume(nextVol, { save: true });
  }
  scheduleRoomVolumePost(nextVol, true);
});

el.followRoomVolumeChk.addEventListener('change', () => {
  if (!activeRoomId) {
    el.followRoomVolumeChk.checked = false;
    return;
  }
  state.followRoomVolume = el.followRoomVolumeChk.checked;
  safeLocalSet(STORAGE_FOLLOW_ROOM_VOLUME, String(state.followRoomVolume));
  if (state.followRoomVolume) {
    applyLocalVolume(state.roomVolume, { save: true });
    showNotice(`Following room volume (${Math.round(state.roomVolume * 100)}%)`, 5000);
  } else {
    showNotice('Stopped following room volume — local volume is independent.', 5000);
  }
});

el.switchNowBtn.addEventListener('click', async () => {
  const pending = state.pendingRoomSwitch;
  if (!pending) return;
  state.pendingRoomSwitch = null;
  renderStreamSwitchBanner();
  if (pending.kind === 'link') {
    const ok = await submitRoomStreamChange(pending.url);
    if (ok && !state.playing) {
      // Pass fromAutoSwitch so if iOS Safari drops the user gesture across the POST round-trip,
      // it falls back cleanly to a one-tap "Tap to Resume" banner instead of an error warning.
      startPlayback({ fromAutoSwitch: true });
    }
  } else if (pending.resumeOnly) {
    audio.play().catch((err) => {
      showWarning(`Playback blocked or failed: ${sanitizeMetadataText(String(err?.message ?? err), 120)}`);
    });
  } else {
    state.localLinkOverride = null;
    state.streamUrl = pending.url;
    showNotice(`Switched to ${pending.display}`, 8000);
    startPlayback();
  }
});

el.switchIgnoreBtn.addEventListener('click', () => {
  const pending = state.pendingRoomSwitch;
  state.pendingRoomSwitch = null;
  renderStreamSwitchBanner();
  if (pending?.kind === 'link') {
    showNotice(`Playing ${pending.label} locally (room stream unchanged).`, 8000);
    startPlayback();
  }
});

el.engineSelect.addEventListener('change', () => {
  state.enginePref = el.engineSelect.value;
  safeLocalSet(STORAGE_ENGINE, state.enginePref);
  if (state.playing) startPlayback();
});

el.resyncClockBtn.addEventListener('click', () => {
  phaselock.resyncClock();
});

el.relockAudioBtn.addEventListener('click', () => {
  state.osLatencySamples = [];
  state.osLatencyLatched = false;
  state.lastAppliedPdtAnchorSig = '';
  phaselock.rearmAcquire();
  if (
    state.roomPdtAnchor &&
    state.roomPdtAnchor.streamKey === state.playingStreamKey &&
    state.roomPdtAnchor.streamVersion === state.roomStreamVersion
  ) {
    state.lastAppliedPdtAnchorSig = `${state.roomPdtAnchor.cc}:${state.roomPdtAnchor.sn}:${Math.round(state.roomPdtAnchor.smoothedStartMs * 10)}:${state.roomPdtAnchor.rewriteMode ? 1 : 0}`;
    phaselock.applyExternalPdtAnchor(state.roomPdtAnchor);
  }
  if (
    state.roomSeqAnchor &&
    state.roomSeqAnchor.streamKey === state.playingStreamKey &&
    state.roomSeqAnchor.streamVersion === state.roomStreamVersion
  ) {
    phaselock.applyExternalSeqAnchor(state.roomSeqAnchor);
  }
  maybeWarnNativeNoisyPdt();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
      connectEvents();
    }
    sendTelemetry(false);
  }
});

window.addEventListener('online', () => {
  connectEvents();
  sendTelemetry(false);
});

window.addEventListener('pagehide', () => sendTelemetry(true));

// --- Boot ---
renderRoomVolumeControls();
fetchRoomConfig();
connectEvents();
phaselock.start();
pollNowPlaying();
setInterval(pollNowPlaying, 15000);
// Keep idle tabs reporting telemetry every 1s (playing tabs also drive telemetry from onTick)
setInterval(() => {
  const now = performance.now();
  if (now - state.lastTelemetrySentMs >= 1000) {
    state.lastTelemetrySentMs = now;
    sendTelemetry(false);
  }
}, 1000);
setTimeout(() => sendTelemetry(false), 300);
