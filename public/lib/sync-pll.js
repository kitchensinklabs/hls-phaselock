/**
 * Critically-damped PI Phase-Locked Loop (PLL) for synchronized live audio.
 *
 * Physics & sign convention:
 *   - Desired acoustic program time leaving the speaker right now:
 *       targetAcousticMs = serverNowMs - targetLatencyMs
 *   - Actual acoustic program time leaving the speaker right now:
 *       actualAcousticMs = playingDateMs - hardwareLatencyMs
 *   - Phase error (positive = speaker is LATE / behind target):
 *       rawErrMs = targetAcousticMs - actualAcousticMs
 *                = (serverNowMs - targetLatencyMs + hardwareLatencyMs) - playingDateMs
 *
 * Control tiers:
 *   1. Coarse seek: if |rawErrMs| > seekThresholdMs (and cooldown elapsed), jump currentTime.
 *   2. Fine slew:   PI controller nudges playbackRate within [1 - maxSlewRate, 1 + maxSlewRate]
 *                   (default ±0.8%) with preservesPitch = false so there are no WSOLA artifacts.
 *   3. Lock hold:   Integral term quietly learns the device's crystal skew (clamped to ±200 ppm)
 *                   so steady-state error stays near 0 ms indefinitely.
 */

export const DEFAULT_PLL_CONFIG = {
  targetLatencyMs: 20000,
  // Only coarse-seek for large (>900 ms) offsets (startup, latency change, major stall).
  // Sub-second offsets (200-900 ms, common right after slow mobile/CoreAudio/PipeWire seeks)
  // pull in smoothly via 4% slew without ever trapping devices in a seek loop.
  seekThresholdMs: 900,
  seekCooldownMs: 5000,
  lockBandMs: 6,
  emaAlpha: 0.22,
  // Wide, unconditionally stable fine tracking zone (±16 ms) so Firefox/Chrome/PipeWire-BT
  // audio clock jitter can NEVER trip the aggressive pull-in slope or WSOLA threshold:
  // - Inside ±0.5 ms (deadbandErrMs): pTerm = 0 (hold steady at learned crystal drift)
  // - 0.5..16 ms (fineZoneMs): calm linear Kp = 0.00011/ms (≤0.17% / 2.9 cents at 16 ms)
  // - Beyond ±16 ms: smooth progressive pull-in (0.00085/ms) up to ±4.0% (40 ms/s)
  deadbandErrMs: 0.5,
  fineZoneMs: 16,
  pullInFilterThresholdMs: 24,
  kpPerMs: 0.00012,
  pullInKpPerMs: 0.00085,
  kiPerMsSec: 0.0000004, // 0.4 ppm per (ms*s) -> calm crystal-skew tracking, zero hunting
  // Integrate across the full fine tracking zone (±16 ms) symmetrically so positive BT
  // peaks aren't clipped asymmetrically while negative troughs wind up negative drift.
  integralBandMs: 16,
  maxSlewRate: 0.04, // ±4.0% max pull-in when far out of sync (~40 ms/s)
  maxIntegralPpm: 200, // ±200 ppm crystal skew budget
  deadbandRate: 0.00002, // ignore sub-20ppm rate noise when locked
};

export class SyncPLL {
  constructor(config = {}) {
    this.config = { ...DEFAULT_PLL_CONFIG, ...config };
    this.reset();
  }

  updateConfig(partial) {
    Object.assign(this.config, partial);
  }

  reset({ preserveDrift = false } = {}) {
    const savedIntegral = preserveDrift ? this.integralRate : 0;
    this.state = 'IDLE'; // IDLE | ACQUIRING | SEEKING | SLEWING | LOCKED | UNSYNCED
    this.filteredErrMs = null;
    this.rawErrMs = null;
    this.recentRawErrs = [];
    this.rawJitterEmaMs = 0;
    this.integralRate = savedIntegral;
    this.playbackRate = 1.0;
    this.lastStepLocalMs = null;
    this.lastSeekLocalMs = -Infinity;
    this.seekCount = 0;
    this.lastTargetAcousticMs = null;
    this.lastActualAcousticMs = null;
    this.lastPlayingDateMs = null;
  }

  /**
   * Clear seek cooldown and EMA filter (e.g., on manual "Force Re-lock").
   */
  rearmAcquire() {
    this.lastSeekLocalMs = -Infinity;
    this.filteredErrMs = null;
    this.recentRawErrs = [];
    this.rawJitterEmaMs = 0;
  }

  /**
   * Compute one control step.
   *
   * @param {object} input
   * @param {number} input.localMs           Monotonic timestamp (performance.now())
   * @param {number} input.serverNowMs       Synchronized server UTC ms
   * @param {number} input.playingDateMs     Current decoded stream program time (UTC ms)
   * @param {number} [input.hardwareLatencyMs=0] Output latency + user trim (ms)
   * @param {boolean} [input.syncEnabled=true]   If false, report telemetry but command rate = 1.0
   * @param {boolean} [input.canSeek=true]       Whether media element has buffered/seekable range
   * @returns {object} Control action: { action: 'none'|'seek'|'rate', seekDeltaSec, playbackRate, state, ... }
   */
  step({
    localMs,
    serverNowMs,
    playingDateMs,
    hardwareLatencyMs = 0,
    syncEnabled = true,
    canSeek = true,
    maxSlewRateOverride = null,
    freezeIntegral = false,
    feedForwardRate = 0,
  }) {
    const cfg = this.config;
    const rawDtSec =
      this.lastStepLocalMs === null ? 0 : Math.max(0, (localMs - this.lastStepLocalMs) / 1000);
    const wokeFromLongPause = rawDtSec > 2.5;
    const dtSec = Math.min(2.0, rawDtSec);
    this.lastStepLocalMs = localMs;

    const targetAcousticMs = serverNowMs - cfg.targetLatencyMs;
    const actualAcousticMs = playingDateMs - hardwareLatencyMs;
    const rawErrMs = targetAcousticMs - actualAcousticMs;

    this.rawErrMs = rawErrMs;
    this.lastTargetAcousticMs = targetAcousticMs;
    this.lastActualAcousticMs = actualAcousticMs;
    this.lastPlayingDateMs = playingDateMs;

    // Running median pre-filter: 5-sample window when near lock (rejects 1-2 tick OS
    // audio hiccups & Firefox/PipeWire jitter), 3-sample window only during true pull-in.
    if (this.filteredErrMs === null || wokeFromLongPause) {
      this.recentRawErrs = [rawErrMs];
      this.filteredErrMs = rawErrMs;
    } else {
      const pullInThresh = cfg.pullInFilterThresholdMs ?? Math.max(20, cfg.fineZoneMs);
      const inPullIn = Math.abs(this.filteredErrMs) > pullInThresh;
      const winLen = inPullIn ? 3 : 5;
      this.recentRawErrs.push(rawErrMs);
      while (this.recentRawErrs.length > winLen) this.recentRawErrs.shift();

      let cleanErrMs = rawErrMs;
      if (this.recentRawErrs.length >= 3) {
        const sorted = [...this.recentRawErrs].sort((a, b) => a - b);
        cleanErrMs = sorted[Math.floor(sorted.length / 2)];
      }

      // Track measurement jitter amplitude (e.g. PipeWire Bluetooth A2DP ±14 ms currentTime
      // sawtooth) when in steady tracking so the EMA automatically calms down (1.25s -> up
      // to 3.4s) on jittery sinks while staying snappy (1.25s) on clean wired/local clocks.
      if (!inPullIn && dtSec > 0) {
        const jitterAlpha = 1 - Math.exp(-dtSec / 8.0);
        const instDev = Math.min(35, Math.abs(rawErrMs - this.filteredErrMs));
        this.rawJitterEmaMs += jitterAlpha * (instDev - this.rawJitterEmaMs);
      }

      const adaptiveCalmTauSec = Math.min(
        3.4,
        1.25 + Math.max(0, this.rawJitterEmaMs - 3.5) * 0.55,
      );
      const tauSec = inPullIn ? 0.3 : adaptiveCalmTauSec;
      // Use exact exponential alpha with NO 0.03 floor so tiny dtSec never inflates steps
      const alpha =
        dtSec > 0 ? Math.min(0.75, 1 - Math.exp(-dtSec / tauSec)) : cfg.emaAlpha;
      this.filteredErrMs += alpha * (cleanErrMs - this.filteredErrMs);
    }

    if (!syncEnabled) {
      this.state = 'UNSYNCED';
      this.playbackRate = 1.0;
      return this._result('rate', 0);
    }

    // Tier 1: Coarse seek when far out of sync (startup, latency change, stall recovery).
    // After wokeFromLongPause, require the 1.5x single-sample guard so one stale post-stall
    // reading cannot trigger a spurious coarse seek.
    const seekMetric =
      !wokeFromLongPause && Math.abs(this.filteredErrMs) > cfg.seekThresholdMs
        ? this.filteredErrMs
        : Math.abs(rawErrMs) > cfg.seekThresholdMs * 1.5
          ? rawErrMs
          : 0;

    if (
      canSeek &&
      Math.abs(seekMetric) > cfg.seekThresholdMs &&
      localMs - this.lastSeekLocalMs >= cfg.seekCooldownMs
    ) {
      this.lastSeekLocalMs = localMs;
      this.seekCount += 1;
      this.state = 'SEEKING';
      this.filteredErrMs = null; // Clear filter history across discontinuity
      this.recentRawErrs = [];
      this.playbackRate = 1.0;
      return this._result('seek', rawErrMs / 1000);
    }

    // Tier 2 & 3: Continuous error-adaptive PI slew + crystal skew lock
    const err = this.filteredErrMs;
    const maxIntegral = cfg.maxIntegralPpm / 1e6;

    // Only integrate inside the fine tracking zone (±12 ms), well after any coarse seek
    if (
      !freezeIntegral &&
      dtSec > 0 &&
      !wokeFromLongPause &&
      Math.abs(err) <= cfg.integralBandMs &&
      localMs - this.lastSeekLocalMs >= cfg.seekCooldownMs
    ) {
      this.integralRate = Math.max(
        -maxIntegral,
        Math.min(maxIntegral, this.integralRate + cfg.kiPerMsSec * err * dtSec),
      );
    }

    // Smooth continuous piecewise-linear proportional gain with a soft deadband:
    // - Inside ±deadbandErrMs: pTerm = 0 (hold steady at learned crystal drift, no hunting)
    // - deadbandErrMs..fineZoneMs: ultra-calm slope
    // - Beyond fineZoneMs: brisk progressive pull-in up to ±maxSlewRate
    const absErr = Math.abs(err);
    const activeFineErr = Math.max(0, Math.min(absErr, cfg.fineZoneMs) - cfg.deadbandErrMs);
    const excessErr = Math.max(0, absErr - cfg.fineZoneMs);
    const pTerm = Math.sign(err) * (cfg.kpPerMs * activeFineErr + cfg.pullInKpPerMs * excessErr);

    const ffRate = Number.isFinite(feedForwardRate)
      ? Math.max(-0.005, Math.min(0.005, feedForwardRate))
      : 0;
    let deltaRate = pTerm + this.integralRate + ffRate;
    const slewLimit =
      typeof maxSlewRateOverride === 'number' && maxSlewRateOverride > 0
        ? Math.min(cfg.maxSlewRate, maxSlewRateOverride)
        : cfg.maxSlewRate;
    deltaRate = Math.max(-slewLimit, Math.min(slewLimit, deltaRate));

    if (absErr <= cfg.lockBandMs) {
      this.state = 'LOCKED';
      if (Math.abs(deltaRate) < cfg.deadbandRate) {
        deltaRate = 0;
      }
    } else {
      this.state = 'SLEWING';
    }

    this.playbackRate = 1.0 + deltaRate;
    return this._result('rate', 0);
  }

  _result(action, seekDeltaSec) {
    return {
      action,
      seekDeltaSec,
      playbackRate: this.playbackRate,
      state: this.state,
      rawErrMs: this.rawErrMs,
      filteredErrMs: this.filteredErrMs,
      driftPpm: this.integralRate * 1e6,
      seekCount: this.seekCount,
      targetAcousticMs: this.lastTargetAcousticMs,
      actualAcousticMs: this.lastActualAcousticMs,
      playingDateMs: this.lastPlayingDateMs,
    };
  }
}
