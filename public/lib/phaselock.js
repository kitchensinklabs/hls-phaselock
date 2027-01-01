/**
 * Headless, zero-dependency multi-device live HLS synchronization controller.
 *
 * Drop-in orchestration layer combining:
 *   - 4-timestamp SNTP clock sync (`ClockSync`)
 *   - HLS `#EXT-X-PROGRAM-DATE-TIME` + 90 kHz PTS extraction (`getHlsPlayingDateMs`)
 *   - Error-adaptive PI Phase-Locked Loop (`SyncPLL`)
 *   - iOS CoreAudio/Bluetooth 2-write ballistic controller (`IosBallisticController`)
 *   - Chromium WSOLA `±1100 ppm` deadzone protection
 *   - Browser-aware `playbackRate` write throttling & adaptive seek-lead compensation
 *   - Background-safe 20 Hz heartbeat ticker + `visibilitychange` failsafe
 */

import { ClockSync } from './clock-sync.js';
import { SyncPLL } from './sync-pll.js';
import { IosBallisticController } from './ios-ballistic.js';
import { StreamEpochEstimator, getHlsWindowInfo, setPreservesPitch } from './hls-clock.js';

export function detectBrowserProfile(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent ?? '');
  const platform = String(nav?.platform ?? '');
  const maxTouchPoints = Number(nav?.maxTouchPoints ?? 0);

  const isFirefox = /Firefox\//.test(ua);
  const isIos =
    /iPhone|iPad|iPod/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const isMobile = isIos || /Android/.test(ua);
  const isWebkitSafari = isIos || /^((?!chrome|android|crios|fxios).)*safari/i.test(ua);

  return { isFirefox, isIos, isMobile, isWebkitSafari };
}

/**
 * Recommended hls.js constructor options so hls.js never fights HlsPhaselock's PLL.
 */
export function getRecommendedHlsConfig(targetLatencyMs = 20000) {
  const targetSec = Math.max(4, targetLatencyMs / 1000);
  return {
    enableWorker: true,
    lowLatencyMode: false,
    // Keep hls.js initial edge offset moderate (<=24s) so CDN-delayed streams like
    // SomaFM (25s lag on a 60s window) never start at the expiring back edge;
    // HlsPhaselock's coarse seek places playback at the exact UTC target immediately.
    liveSyncDuration: Math.min(24, targetSec),
    liveMaxLatencyDuration: Math.max(120, Math.ceil(targetSec) + 60),
    maxLiveSyncPlaybackRate: 1,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    backBufferLength: 30,
  };
}

export class HlsPhaselock {
  /**
   * @param {object} [options]
   * @param {string} [options.timeUrl='/api/time']          SNTP time endpoint URL
   * @param {number} [options.targetLatencyMs=20000]        Shared playback delay behind live (ms)
   * @param {number} [options.hardwareLatencyMs=0]          Initial output latency + trim (ms)
   * @param {() => number} [options.getHardwareLatencyMs]   Dynamic hardware latency provider
   * @param {'off'|'auto'|'always'} [options.pitchMode='off']
   * @param {boolean} [options.syncEnabled=true]
   * @param {string|URL|null} [options.workerUrl=null]      Optional 50 ms heartbeat worker URL
   * @param {number} [options.tickIntervalMs=50]            Fallback interval when Worker unavailable
   * @param {ClockSync} [options.clock]                     Optional pre-built ClockSync instance
   * @param {object} [options.clockOptions]                 Forwarded to ClockSync constructor
   * @param {object} [options.pllConfig]                    Forwarded to SyncPLL constructor
   * @param {object} [options.iosBallisticConfig]           Forwarded to IosBallisticController
   * @param {object} [options.browser]                      Override detectBrowserProfile() for testing
   * @param {() => number} [options.nowLocal]               Monotonic ms clock (default performance.now)
   * @param {() => boolean} [options.isDocumentHidden]      Visibility probe (default document.hidden)
   * @param {(ev: object) => void} [options.onTick]         Called on every PLL evaluation
   * @param {(status: object) => void} [options.onClockUpdate]
   * @param {(msg: string) => void} [options.onWindowWarning]
   * @param {() => void} [options.onAcquiringPdt]
   */
  constructor(options = {}) {
    this.browser = options.browser ?? detectBrowserProfile();
    this.nowLocal = options.nowLocal ?? (() => performance.now());
    this.isDocumentHidden =
      options.isDocumentHidden ?? (() => Boolean(globalThis.document?.hidden));
    this.workerUrl = options.workerUrl ?? null;
    this.tickIntervalMs = options.tickIntervalMs ?? 50;
    this.minTickIntervalMs = options.minTickIntervalMs ?? 35;

    this.targetLatencyMs = options.targetLatencyMs ?? 20000;
    this._hardwareLatencyMs = options.hardwareLatencyMs ?? 0;
    this._getHardwareLatencyMs = options.getHardwareLatencyMs ?? null;
    this.syncEnabled = options.syncEnabled ?? true;
    this.pitchMode =
      options.pitchMode === 'auto' || options.pitchMode === 'always' ? options.pitchMode : 'off';

    this.onTick = options.onTick ?? null;
    this.onClockUpdate = options.onClockUpdate ?? null;
    this.onWindowWarning = options.onWindowWarning ?? null;
    this.onAcquiringPdt = options.onAcquiringPdt ?? null;

    this.clock =
      options.clock ??
      new ClockSync({
        endpoint: options.timeUrl ?? '/api/time',
        nowLocal: this.nowLocal,
        ...(options.clockOptions ?? {}),
        onUpdate: (st) => this.onClockUpdate?.(st),
      });
    if (options.clock && this.onClockUpdate) {
      const prev = this.clock.onUpdate;
      this.clock.onUpdate = (st) => {
        prev?.(st);
        this.onClockUpdate?.(st);
      };
    }

    this.pll = new SyncPLL({
      targetLatencyMs: this.targetLatencyMs,
      ...(options.pllConfig ?? {}),
    });

    this.iosBallistic = new IosBallisticController(options.iosBallisticConfig);
    this.epochEstimator = new StreamEpochEstimator(options.epochEstimatorConfig);

    this.audio = null;
    this.hls = null;
    this.activeEngine = 'none';
    this.playing = false;

    this.preservingPitchActive = false;
    this.lastAppliedPreservePitch = null;
    this.lastResult = null;
    this.lastWindowInfo = null;
    this.lastCurrentTime = -1;
    this.lastSampleLocalMs = 0;
    this.lastRateWriteMs = 0;
    this.windowWarningActive = false;

    // Adaptive per-device seek turnaround lead (ms)
    this.seekLeadMs = this.browser.isIos ? 350 : this.browser.isMobile ? 300 : 120;
    this.pendingSeek = null;

    this._iosStopTimer = null;
    this._worker = null;
    this._fallbackTimer = null;
    this._tickerStarted = false;
    this._boundAudio = null;
    this._destroyed = false;

    this._onTimeUpdate = () => {
      if (this.nowLocal() - this.lastSampleLocalMs >= 250) {
        this.tick();
      }
    };
    this._onPlaying = () => {
      this.lastAppliedPreservePitch = null;
      if (this.audio) {
        this._applyPreservePitch(this.resolvePreservePitch(this.audio.playbackRate));
      }
    };
    this._onVisibilityChange = () => this.handleVisibilityChange(this.isDocumentHidden());
    this._onOnline = () => {
      this.clock.sampleOnce().catch(() => {});
    };

    if (globalThis.document?.addEventListener) {
      globalThis.document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (globalThis.window?.addEventListener) {
      globalThis.window.addEventListener('online', this._onOnline);
    }
  }

  getHardwareLatencyMs() {
    if (this._getHardwareLatencyMs) {
      const v = Number(this._getHardwareLatencyMs());
      return Number.isFinite(v) ? v : 0;
    }
    return this._hardwareLatencyMs;
  }

  setHardwareLatencyMs(ms) {
    if (Number.isFinite(ms)) {
      this._hardwareLatencyMs = ms;
    }
  }

  setTargetLatencyMs(ms) {
    if (!Number.isFinite(ms)) return;
    this.targetLatencyMs = ms;
    this.pll.updateConfig({ targetLatencyMs: ms });
  }

  setSyncEnabled(enabled) {
    this.syncEnabled = Boolean(enabled);
    if (this.audio) {
      this._applyPreservePitch(this.resolvePreservePitch(this.audio.playbackRate));
      if (!this.syncEnabled) {
        this._clearIosStopTimer();
        this.iosBallistic.resetPass({ preserveCalibration: true, nowMs: this.nowLocal() });
        this.audio.playbackRate = 1.0;
      }
    }
  }

  setPitchMode(mode) {
    if (mode !== 'off' && mode !== 'auto' && mode !== 'always') return;
    this.pitchMode = mode;
    if (this.audio) {
      this._applyPreservePitch(this.resolvePreservePitch(this.audio.playbackRate));
    }
  }

  resolvePreservePitch(rate) {
    if (!this.syncEnabled) {
      this.preservingPitchActive = true;
      return true;
    }
    if (this.pitchMode === 'off') {
      this.preservingPitchActive = false;
      return false;
    }
    const deviation = Math.abs(rate - 1.0);
    if (this.pitchMode === 'always') {
      // Chromium's WSOLA quantizes |rate - 1.0| < ~0.0011 to 1.0000x. Bypass below
      // 0.20% (~3.5 cents, inaudible) so fine lock always converges cleanly to 0 ms.
      if (deviation > 0.003) {
        this.preservingPitchActive = true;
      } else if (deviation < 0.002) {
        this.preservingPitchActive = false;
      }
      return this.preservingPitchActive;
    }
    // Auto mode: preserve pitch only during large pull-in slews (>0.85%)
    if (deviation > 0.0085) {
      this.preservingPitchActive = true;
    } else if (deviation < 0.003) {
      this.preservingPitchActive = false;
    }
    return this.preservingPitchActive;
  }

  _applyPreservePitch(preserve) {
    if (!this.audio || this.lastAppliedPreservePitch === preserve) return;
    this.lastAppliedPreservePitch = preserve;
    setPreservesPitch(this.audio, preserve);
  }

  _clearIosStopTimer() {
    if (this._iosStopTimer) {
      clearTimeout(this._iosStopTimer);
      this._iosStopTimer = null;
    }
  }

  _resetIosBallistic(nowMs = this.nowLocal()) {
    this._clearIosStopTimer();
    this.iosBallistic.resetPass({ preserveCalibration: true, nowMs });
  }

  /**
   * Start SNTP clock sync and the background-safe 20 Hz heartbeat ticker.
   */
  start() {
    if (this._destroyed) return;
    this.clock.start();
    this._startTicker();
  }

  _startTicker() {
    if (this._tickerStarted) return;
    this._tickerStarted = true;
    const onBeat = () => this.tick();

    if (this.workerUrl && typeof globalThis.Worker === 'function') {
      try {
        this._worker = new globalThis.Worker(this.workerUrl);
        this._worker.onmessage = onBeat;
        this._worker.onerror = () => {
          this._worker?.terminate();
          this._worker = null;
          if (!this._fallbackTimer && !this._destroyed) {
            this._fallbackTimer = setInterval(onBeat, this.tickIntervalMs);
          }
        };
        return;
      } catch {
        // Fall back to setInterval when Worker is blocked by CSP or unsupported
      }
    }
    this._fallbackTimer = setInterval(onBeat, this.tickIntervalMs);
  }

  /**
   * Bind an active `<audio>` element (and optional `hls.js` instance) to synchronize.
   */
  attach({ audio, hls = null, engine = null }) {
    this._unbindAudioListeners();
    this.audio = audio ?? null;
    this.hls = hls ?? null;
    this.activeEngine = engine ?? (hls ? 'hlsjs' : audio ? 'native' : 'none');
    this.playing = Boolean(audio);

    this.lastCurrentTime = -1;
    this.lastSampleLocalMs = 0;
    this.lastRateWriteMs = 0;
    this.lastAppliedPreservePitch = null;
    this.pendingSeek = null;
    this.windowWarningActive = false;
    this.lastResult = null;
    this.lastWindowInfo = null;

    this._resetIosBallistic(this.nowLocal());
    this.epochEstimator.reset();
    this.pll.reset({ preserveDrift: true });
    this.pll.state = this.playing ? 'ACQUIRING' : 'IDLE';

    if (this.audio) {
      this._boundAudio = this.audio;
      this.audio.addEventListener?.('timeupdate', this._onTimeUpdate);
      this.audio.addEventListener?.('playing', this._onPlaying);
      this._applyPreservePitch(this.resolvePreservePitch(1.0));
    }
  }

  detach() {
    this.playing = false;
    this._clearIosStopTimer();
    this._unbindAudioListeners();
    if (this.audio) {
      this.audio.playbackRate = 1.0;
    }
    this.audio = null;
    this.hls = null;
    this.activeEngine = 'none';
    this.pendingSeek = null;
    this.lastResult = null;
    this.lastWindowInfo = null;
    this._resetIosBallistic(this.nowLocal());
    this.epochEstimator.reset();
    this.pll.reset({ preserveDrift: true });
  }

  _unbindAudioListeners() {
    if (!this._boundAudio) return;
    this._boundAudio.removeEventListener?.('timeupdate', this._onTimeUpdate);
    this._boundAudio.removeEventListener?.('playing', this._onPlaying);
    this._boundAudio = null;
  }

  rearmAcquire() {
    this._resetIosBallistic(this.nowLocal());
    this.epochEstimator.reset();
    this.pll.rearmAcquire();
  }

  /**
   * Call when the OS audio output route changes (e.g. Bluetooth headphones
   * connected/disconnected or default sink switched). Clears stale iOS flush
   * calibration and adaptive jitter memory without wiping learned crystal drift.
   */
  onAudioRouteChange(nowMs = this.nowLocal()) {
    this._clearIosStopTimer();
    this.iosBallistic.resetPass({ preserveCalibration: false, nowMs });
    this.pll.rawJitterEmaMs = 0;
    this.lastRateWriteMs = 0;
  }

  resyncClock() {
    return this.clock.resyncNow();
  }

  getPdtAnchor() {
    return this.epochEstimator.getCurrentAnchor(this.hls);
  }

  applyExternalPdtAnchor(anchor, localMs = this.nowLocal()) {
    return this.epochEstimator.applyExternalAnchor(anchor, this.hls, localMs);
  }

  getSeqAnchor() {
    return this.epochEstimator.getSeqAnchor(this.hls);
  }

  applyExternalSeqAnchor(anchor) {
    return this.epochEstimator.applyExternalSeqAnchor(anchor, this.hls);
  }

  handleVisibilityChange(hidden) {
    if (hidden) {
      if (
        this.playing &&
        this.syncEnabled &&
        this.audio &&
        !this.browser.isIos &&
        Math.abs(this.audio.playbackRate - 1.0) > 0.0015
      ) {
        const calmRate = 1.0 + this.pll.integralRate;
        this._applyPreservePitch(this.resolvePreservePitch(calmRate));
        this.audio.playbackRate = calmRate;
        this.lastRateWriteMs = this.nowLocal();
      }
    } else {
      if (this.clock.getStatus().lastSampleAgeMs > 15000) {
        this.clock.sampleOnce().catch(() => {});
      }
      this.tick();
    }
  }

  /**
   * Run one synchronous control step (normally called by the 20 Hz ticker or tests).
   */
  tick(localMs = this.nowLocal()) {
    if (!this.playing || !this.audio) return null;

    const audio = this.audio;
    const ct = audio.currentTime;
    const isPlayingOut =
      !audio.paused && !audio.seeking && audio.readyState >= 3 && Number.isFinite(ct);

    const ctChanged = ct !== this.lastCurrentTime;
    const elapsed = this.lastSampleLocalMs > 0 ? localMs - this.lastSampleLocalMs : Infinity;
    // 1. Never evaluate PLL on an unchanged (frozen/stalled) audio.currentTime — otherwise
    //    PipeWire/BT hiccups inject synthetic +200/+400/+600 ms ramps and mask STALLED state!
    // 2. Debounce queued Web Worker callbacks draining back-to-back after a CPU/swap stall
    //    so 20–30 queued ticks collapse into 1 clean sample instead of flooding the median/EMA.
    if (!isPlayingOut || !ctChanged || elapsed < this.minTickIntervalMs) {
      return null;
    }

    const serverNowMs = this.clock.now(localMs);
    const playingDateMs = this.epochEstimator.getPlayingDateMs(this.hls, audio, localMs, serverNowMs);
    if (!Number.isFinite(playingDateMs)) {
      this.onAcquiringPdt?.();
      return null;
    }

    this.lastCurrentTime = ct;
    this.lastSampleLocalMs = localMs;

    const hwLatencyMs = this.getHardwareLatencyMs();
    const win = this.epochEstimator.getWindowInfo(this.hls, audio);
    this.lastWindowInfo = win;

    // Verify target acoustic time sits safely inside the available HLS playlist window.
    // On Safari Native HLS (!this.hls), windowEndMs is derived from audio.seekable.end,
    // which ALREADY includes AVPlayer's 3-4 segment live-edge holdback (not raw playlist end),
    // so only warn when desiredPlayingMs genuinely exceeds seekable.end (> +100 ms).
    const targetAcousticMs = serverNowMs - this.targetLatencyMs;
    const desiredPlayingMs = targetAcousticMs + hwLatencyMs;
    if (win.windowStartMs !== null && win.windowEndMs !== null) {
      const liveEdgeLimitMs = this.hls ? win.windowEndMs - 1000 : win.windowEndMs + 100;
      if (desiredPlayingMs < win.windowStartMs + 500) {
        this.windowWarningActive = true;
        this.onWindowWarning?.(
          `Target latency (${(this.targetLatencyMs / 1000).toFixed(0)}s) is older than the stream window — lower Target Latency or check host NTP clock.`,
        );
      } else if (desiredPlayingMs > liveEdgeLimitMs) {
        this.windowWarningActive = true;
        this.onWindowWarning?.(
          !this.hls && this.browser.isIos
            ? `Target latency (${(this.targetLatencyMs / 1000).toFixed(0)}s) is ahead of Safari Native HLS's live edge — increase Target Latency (e.g. 24s) or switch HLS Engine to Auto (hls.js).`
            : `Target latency (${(this.targetLatencyMs / 1000).toFixed(0)}s) is ahead of the live edge — increase Target Latency or check host NTP clock.`,
        );
      } else if (this.windowWarningActive) {
        this.windowWarningActive = false;
        this.onWindowWarning?.('');
      }
    }

    const canSeek =
      audio.readyState >= 2 &&
      !audio.seeking &&
      win.seekableStartSec !== null &&
      win.seekableEndSec !== null &&
      win.seekableEndSec - win.seekableStartSec > 2;

    const pdtStatus = this.epochEstimator.getStatus();
    const feedForwardRate =
      pdtStatus.active && !this.browser.isIos ? -pdtStatus.velocityMsPerSec / 1000 : 0;

    const res = this.pll.step({
      localMs,
      serverNowMs,
      playingDateMs,
      hardwareLatencyMs: hwLatencyMs,
      syncEnabled: this.syncEnabled,
      canSeek,
      maxSlewRateOverride: this.isDocumentHidden() ? 0.004 : null,
      freezeIntegral: this.browser.isIos,
      feedForwardRate,
    });
    this.lastResult = res;

    if (res.action === 'seek') {
      const minSeek = win.seekableStartSec + 0.35;
      const seekEndMargin = this.hls ? 0.75 : 0.25;
      const maxSeek = Math.max(minSeek, win.seekableEndSec - seekEndMargin);
      const desiredCt = Math.max(
        minSeek,
        Math.min(maxSeek, ct + res.seekDeltaSec + this.seekLeadMs / 1000),
      );
      if (Math.abs(desiredCt - ct) > 0.025) {
        this.pendingSeek = {
          startedLocalMs: localMs,
          leadMsUsed: this.seekLeadMs,
        };
        audio.currentTime = desiredCt;
      }
      audio.playbackRate = 1.0;
      this.lastRateWriteMs = 0;
      this._resetIosBallistic(localMs);
    } else {
      // Refine adaptive seekLeadMs once a coarse seek has settled (>=350 ms playing)
      if (this.pendingSeek && localMs - this.pendingSeek.startedLocalMs >= 350) {
        if (Number.isFinite(res.rawErrMs) && Math.abs(res.rawErrMs) < 3000) {
          const updated = this.pendingSeek.leadMsUsed + res.rawErrMs * 0.65;
          this.seekLeadMs = Math.max(0, Math.min(1500, updated));
        }
        this.pendingSeek = null;
      }

      if (this.browser.isIos) {
        const driftMsPerSec = pdtStatus.active ? -pdtStatus.velocityMsPerSec : 0;
        this._stepIosBallistic(localMs, res, driftMsPerSec);
      } else {
        this._stepContinuousRate(localMs, res);
      }
    }

    const snapshot = {
      localMs,
      serverNowMs,
      result: res,
      windowInfo: win,
      appliedPlaybackRate: Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1.0,
      preservesPitch: Boolean(audio.preservesPitch),
      pdtSmoothing: pdtStatus,
      anchorType: pdtStatus.anchorType,
    };
    this.onTick?.(snapshot);
    return snapshot;
  }

  _stepIosBallistic(localMs, res, driftMsPerSec = 0) {
    const rawErrMs = Number.isFinite(res.rawErrMs) ? res.rawErrMs : res.filteredErrMs;
    const cmd = this.iosBallistic.step({
      localMs,
      rawErrMs,
      syncEnabled: this.syncEnabled,
      driftMsPerSec,
    });

    if (cmd.action === 'release') {
      this._clearIosStopTimer();
      if (this.audio.playbackRate !== 1.0) this.audio.playbackRate = 1.0;
      return;
    }

    if (cmd.action === 'engage') {
      this._applyPreservePitch(this.resolvePreservePitch(cmd.rate));
      this.audio.playbackRate = cmd.rate;
      this.lastRateWriteMs = localMs;
      return;
    }

    if (cmd.action === 'stop') {
      const aborted = Boolean(cmd.aborted);
      const finishStop = (ts, stopRawErr) => {
        this._iosStopTimer = null;
        if (!this.audio) return;
        this.audio.playbackRate = 1.0;
        this.lastRateWriteMs = ts;
        this.iosBallistic.commitStop(ts, stopRawErr, { aborted });
      };
      if (cmd.delayMs <= 0) {
        finishStop(localMs, cmd.stopRawErrMs);
      } else {
        this._iosStopTimer = setTimeout(() => {
          if (!this.playing || !this.iosBallistic.active) return;
          finishStop(this.nowLocal(), cmd.stopRawErrMs);
        }, cmd.delayMs);
      }
    }
  }

  _stepContinuousRate(localMs, res) {
    this._applyPreservePitch(this.resolvePreservePitch(res.playbackRate));
    const rateDiff = Math.abs(this.audio.playbackRate - res.playbackRate);
    const sinceWrite = localMs - this.lastRateWriteMs;
    const minDiff = this.browser.isWebkitSafari
      ? 0.00008
      : this.browser.isFirefox
        ? 0.00012
        : 0.00004;
    const minIntervalMs = this.browser.isWebkitSafari ? 350 : this.browser.isFirefox ? 500 : 250;
    const fastDiff = this.browser.isWebkitSafari ? 0.002 : this.browser.isFirefox ? 0.002 : 0.0015;
    const fastIntervalMs = this.browser.isWebkitSafari ? 250 : this.browser.isFirefox ? 200 : 150;
    const snapToUnity =
      Math.abs(res.playbackRate - 1.0) < 0.00003 &&
      Math.abs(this.audio.playbackRate - 1.0) >= 0.00003;
    const shouldWrite =
      (rateDiff >= fastDiff && sinceWrite >= fastIntervalMs) ||
      (rateDiff >= minDiff && sinceWrite >= minIntervalMs) ||
      (snapToUnity && sinceWrite >= minIntervalMs);
    if (shouldWrite) {
      this.audio.playbackRate = res.playbackRate;
      this.lastRateWriteMs = localMs;
    }
  }

  getStatus(localMs = this.nowLocal()) {
    const r = this.lastResult;
    const audioPaused = Boolean(this.playing && this.audio?.paused);
    const hasSample = this.lastSampleLocalMs > 0;
    const sampleAgeMs =
      hasSample && Number.isFinite(localMs) ? Math.max(0, localMs - this.lastSampleLocalMs) : 0;
    const isStalled = Boolean(this.playing && !audioPaused && hasSample && sampleAgeMs > 4000);
    const playingOut = Boolean(this.playing && !audioPaused && !isStalled);

    let state = 'IDLE';
    if (this.playing) {
      if (audioPaused) state = 'PAUSED';
      else if (isStalled) state = 'STALLED';
      else state = r?.state ?? this.pll.state;
    }

    return {
      playing: this.playing,
      playingOut,
      engine: this.activeEngine,
      syncEnabled: this.syncEnabled,
      pitchMode: this.pitchMode,
      preservesPitch: Boolean(this.audio?.preservesPitch),
      targetLatencyMs: this.targetLatencyMs,
      hardwareLatencyMs: this.getHardwareLatencyMs(),
      state,
      rawErrMs: playingOut ? (r?.rawErrMs ?? null) : null,
      filteredErrMs: playingOut ? (r?.filteredErrMs ?? null) : null,
      playbackRate:
        playingOut && Number.isFinite(this.audio?.playbackRate) ? this.audio.playbackRate : 1.0,
      commandedRate: playingOut ? (r?.playbackRate ?? 1.0) : 1.0,
      driftPpm: r?.driftPpm ?? 0,
      seeks: r?.seekCount ?? 0,
      seekLeadMs: this.seekLeadMs,
      pdtSmoothing: this.epochEstimator.getStatus(),
      anchorType: this.epochEstimator.getStatus().anchorType,
      pdtAnchor: this.getPdtAnchor(),
      seqAnchor: this.getSeqAnchor(),
      clock: this.clock.getStatus(),
    };
  }

  destroy() {
    this._destroyed = true;
    this.detach();
    this.clock.stop();
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
    if (this._fallbackTimer) {
      clearInterval(this._fallbackTimer);
      this._fallbackTimer = null;
    }
    if (globalThis.document?.removeEventListener) {
      globalThis.document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (globalThis.window?.removeEventListener) {
      globalThis.window.removeEventListener('online', this._onOnline);
    }
  }
}
