/**
 * Self-calibrating 2-write ballistic rate controller for iOS WebKit / CoreAudio.
 *
 * On iOS (both hls.js ManagedMediaSource and Safari Native AVPlayer), every write to
 * `audio.playbackRate` flushes the CoreAudio / Bluetooth A2DP output queue (~25–250 ms
 * audible skip). Instead of continuously nudging playbackRate, this controller:
 *   1. Holds a single constant rate (4% fast pull-in or 1.5% fine touch-up) with ZERO
 *      rate writes while self-measuring the engage flush.
 *   2. Schedules a sub-millisecond predictive stop snap at `-landingFlushMs` so the
 *      CoreAudio/Bluetooth stop flush lands right on 0.0 ms.
 *   3. Calibrates fast vs fine landing flushes separately from settled landings, and
 *      automatically re-seeds if an audio route change (e.g. Bluetooth connect/disconnect)
 *      shifts the engage flush by >60 ms.
 *   4. Uses Schmitt-trigger hysteresis: acquires tightly inside ±3.0 ms, then holds
 *      silently at 1.00000x until sustained drift exceeds ±4.5 ms for 2.5 s.
 */

export const DEFAULT_IOS_BALLISTIC_CONFIG = {
  acquireBandMs: 3.0,
  holdBandMs: 4.5,
  highFlushHoldBandMs: 8.5,
  acquireDebounceMs: 1200,
  holdDebounceMs: 2500,
  highFlushHoldDebounceMs: 4500,
  landingSettleMs: 1600,
  landingCooldownMs: 2200,
  fastThresholdMs: 50,
  fastRateDelta: 0.04,
  fineRateDelta: 0.015,
  maxFinePasses: 3,
  // iPhone built-in speaker ManagedMediaSource flush takes ~1.1s to finish ramping
  // (observed 206 -> 262.6 ms over 1.1s), so measure & start stall checks at 1350 ms.
  engageMeasureDelayMs: 1350,
  minPassDurationMs: 1450,
  lowFlushMinPassDurationMs: 250,
  lowFlushThresholdMs: 8,
  lowFlushTotalThresholdMs: 15,
  highFlushThresholdMs: 100,
  highFlushTotalFastThresholdMs: 150,
  stallCheckDelayMs: 3000,
  stallMinProgressRatio: 0.25,
  abortedCooldownMs: 8000,
  driftAimThresholdMsPerSec: 0.15,
  driftAimOffsetMs: 2.0,
  maxPassDurationMs: 45000,
  predictiveWindowMs: 75,
  routeShiftThresholdMs: 60,
};

export class IosBallisticController {
  constructor(config = {}) {
    this.config = { ...DEFAULT_IOS_BALLISTIC_CONFIG, ...config };
    this.flush = {
      fast: { engageMs: 0, landingMs: 0, calibrated: false },
      fine: { engageMs: 0, landingMs: 0, calibrated: false },
    };
    this.resetPass({ preserveCalibration: true });
  }

  resetPass({ preserveCalibration = true, nowMs = 0 } = {}) {
    if (!preserveCalibration) {
      this.flush.fast = { engageMs: 0, landingMs: 0, calibrated: false };
      this.flush.fine = { engageMs: 0, landingMs: 0, calibrated: false };
    }
    this.active = null; // { tier, rate, preRawErrMs, startedLocalMs, measuredEngage, postEngageErrMs, postEngageLocalMs, prevFlush, stopScheduled }
    this.pendingLanding = null; // { tier, stoppedLocalMs, stopRawErrMs }
    this.locked = false;
    this.stalledAtCeiling = false;
    this.finePasses = 0;
    this.driftStartMs = 0;
    this.lastLandingMs = nowMs;
    this.cooldownUntilMs = nowMs;
  }

  /**
   * Called by the host right when it writes `audio.playbackRate = 1.0` to finish a pass
   * (either immediately or when the predictive setTimeout fires).
   */
  commitStop(localMs, stopRawErrMs, { aborted = false } = {}) {
    const tier = this.active?.tier ?? 'fine';
    this.active = null;
    this.lastLandingMs = localMs;
    this.driftStartMs = 0;
    if (aborted) {
      // Do NOT corrupt calibrated landingMs when AVPlayer ignored playbackRate (e.g. live edge)
      this.pendingLanding = null;
      this.stalledAtCeiling = true;
      this.cooldownUntilMs = localMs + this.config.abortedCooldownMs;
      return;
    }
    this.stalledAtCeiling = false;
    this.cooldownUntilMs = localMs + this.config.landingCooldownMs;
    this.pendingLanding = {
      tier,
      stoppedLocalMs: localMs,
      stopRawErrMs,
    };
  }

  _isHighFlushRoute() {
    const th = this.config.highFlushThresholdMs;
    return (
      this.flush.fast.engageMs >= th ||
      this.flush.fast.landingMs >= th ||
      this.flush.fine.engageMs >= th ||
      this.flush.fine.landingMs >= th
    );
  }

  /**
   * Evaluate one control tick on iOS.
   *
   * Returns one of:
   *   - { action: 'none' }
   *   - { action: 'engage', rate, tier }
   *   - { action: 'stop', delayMs, stopRawErrMs, aborted? }
   *   - { action: 'release' }  (when syncEnabled is false and rate should return to 1.0)
   */
  step({ localMs, rawErrMs, syncEnabled = true, driftMsPerSec = 0 }) {
    const cfg = this.config;

    if (!syncEnabled) {
      const hadActive = Boolean(this.active);
      this.resetPass({ preserveCalibration: true, nowMs: localMs });
      return hadActive ? { action: 'release' } : { action: 'none' };
    }

    if (!Number.isFinite(rawErrMs)) {
      return { action: 'none' };
    }

    // 1. Active ballistic pass: hold rate flat until predictive stop crossing
    if (this.active) {
      const b = this.active;
      const tierFlush = this.flush[b.tier];
      const elapsedMs = localMs - b.startedLocalMs;

      // Measure engage flush once it has settled (~1350 ms after engage write)
      if (!b.measuredEngage && elapsedMs >= cfg.engageMeasureDelayMs) {
        b.measuredEngage = true;
        b.postEngageErrMs = rawErrMs;
        b.postEngageLocalMs = localMs;
        b.prevFlush = { ...tierFlush };
        b.prevOtherFlush = { ...this.flush[b.tier === 'fast' ? 'fine' : 'fast'] };
        const expectedErr = b.preRawErrMs - (b.rate - 1.0) * elapsedMs;
        const jumpMs = rawErrMs - expectedErr;
        if (jumpMs >= -30 && jumpMs <= 500) {
          const clamped = Math.max(0, Math.min(450, jumpMs));
          const routeShifted =
            tierFlush.engageMs > 0 &&
            Math.abs(clamped - tierFlush.engageMs) > cfg.routeShiftThresholdMs;

          if (routeShifted) {
            // Audio output route changed (e.g. headphones plugged/unplugged) — re-seed both tiers
            const other = this.flush[b.tier === 'fast' ? 'fine' : 'fast'];
            tierFlush.engageMs = clamped;
            tierFlush.landingMs = clamped * 0.76;
            tierFlush.calibrated = false;
            other.engageMs = clamped;
            other.landingMs = clamped * 0.76;
            other.calibrated = false;
          } else {
            tierFlush.engageMs =
              tierFlush.engageMs > 0 ? tierFlush.engageMs * 0.4 + clamped * 0.6 : clamped;
            if (!tierFlush.calibrated && tierFlush.landingMs === 0) {
              tierFlush.landingMs = clamped * 0.76;
            }
          }
        }
      }

      // Detect ineffective slew (e.g. Safari Native AVPlayer pinned at its live-edge ceiling
      // silently ignoring playbackRate > 1.0) so we abort quickly instead of hanging 45s
      // and never corrupt calibrated CoreAudio/Bluetooth flush measurements.
      if (
        b.measuredEngage &&
        !b.stopScheduled &&
        localMs - b.postEngageLocalMs >= cfg.stallCheckDelayMs
      ) {
        const dtPostMs = localMs - b.postEngageLocalMs;
        const expectedProgressMs = Math.abs(b.rate - 1.0) * dtPostMs;
        const actualProgressMs =
          b.rate > 1.0 ? b.postEngageErrMs - rawErrMs : rawErrMs - b.postEngageErrMs;
        if (actualProgressMs < expectedProgressMs * cfg.stallMinProgressRatio) {
          if (b.prevFlush) {
            tierFlush.engageMs = b.prevFlush.engageMs;
            tierFlush.landingMs = b.prevFlush.landingMs;
            tierFlush.calibrated = b.prevFlush.calibrated;
          }
          if (b.prevOtherFlush) {
            const other = this.flush[b.tier === 'fast' ? 'fine' : 'fast'];
            other.engageMs = b.prevOtherFlush.engageMs;
            other.landingMs = b.prevOtherFlush.landingMs;
            other.calibrated = b.prevOtherFlush.calibrated;
          }
          b.stopScheduled = true;
          return { action: 'stop', delayMs: 0, stopRawErrMs: rawErrMs, aborted: true };
        }
      }

      const effectiveMinPassMs =
        tierFlush.calibrated &&
        tierFlush.engageMs < cfg.lowFlushThresholdMs &&
        tierFlush.engageMs + tierFlush.landingMs < cfg.lowFlushTotalThresholdMs
          ? cfg.lowFlushMinPassDurationMs
          : cfg.minPassDurationMs;

      if (elapsedMs >= effectiveMinPassMs && !b.stopScheduled) {
        // Predictive upstream landing aim inside ±acquireBandMs so sustained epoch drift
        // gets longer silent cruise runway before hitting the opposite hold edge.
        let aimErrMs = 0;
        if (Number.isFinite(driftMsPerSec) && Math.abs(driftMsPerSec) >= cfg.driftAimThresholdMsPerSec) {
          const maxAim = Math.min(cfg.driftAimOffsetMs, Math.max(0, cfg.acquireBandMs - 0.5));
          aimErrMs = driftMsPerSec > 0 ? -maxAim : maxAim;
        }
        const stopTargetMs = aimErrMs - tierFlush.landingMs;
        const deltaToStopMs = b.rate > 1.0 ? rawErrMs - stopTargetMs : stopTargetMs - rawErrMs;
        const rateSlope = Math.abs(b.rate - 1.0);
        if (deltaToStopMs <= 0 || elapsedMs >= cfg.maxPassDurationMs) {
          b.stopScheduled = true;
          return { action: 'stop', delayMs: 0, stopRawErrMs: rawErrMs };
        }
        const msUntilStop = deltaToStopMs / rateSlope;
        if (msUntilStop <= cfg.predictiveWindowMs) {
          b.stopScheduled = true;
          return {
            action: 'stop',
            delayMs: Math.max(0, Math.round(msUntilStop)),
            stopRawErrMs: stopTargetMs,
          };
        }
      }

      return { action: 'none' };
    }

    // 2. Measure the EXACT actual landing flush once audio has settled (1.6s after stop)
    if (
      this.pendingLanding &&
      localMs - this.pendingLanding.stoppedLocalMs >= cfg.landingSettleMs
    ) {
      const { tier, stopRawErrMs } = this.pendingLanding;
      const tierFlush = this.flush[tier];
      const actualLandingFlush = rawErrMs - stopRawErrMs;
      if (actualLandingFlush >= -20 && actualLandingFlush <= 500) {
        const clamped = Math.max(0, Math.min(450, actualLandingFlush));
        // Smooth calibrated landingMs (75% history / 25% new) so ±6 ms CoreAudio DMA
        // buffer phase jitter doesn't ping-pong consecutive passes (route shifts >60 ms
        // still re-seed immediately on engage).
        tierFlush.landingMs = tierFlush.calibrated
          ? tierFlush.landingMs * 0.75 + clamped * 0.25
          : clamped;
        tierFlush.calibrated = true;
      }
      this.pendingLanding = null;
    }

    // Wait for landing flush (or ceiling backoff) to settle before judging whether another pass is needed
    if (localMs < this.cooldownUntilMs || localMs - this.lastLandingMs < cfg.landingCooldownMs) {
      return { action: 'none' };
    }

    const absErr = Math.abs(rawErrMs);
    const highFlush = this._isHighFlushRoute();
    const activeHoldBandMs = highFlush ? cfg.highFlushHoldBandMs : cfg.holdBandMs;
    const activeHoldDebounceMs = highFlush ? cfg.highFlushHoldDebounceMs : cfg.holdDebounceMs;

    if (absErr <= activeHoldBandMs) {
      this.stalledAtCeiling = false;
    }

    // 3. Schmitt-trigger hysteresis:
    //    - Acquire tightly inside ±3.0 ms (with 3-pass graceful cap inside ±holdBandMs)
    //    - Cruise silently inside ±4.5 ms / 2.5s (or ±8.5 ms / 4.5s on high-flush >=100 ms routes)
    if (!this.locked) {
      if (absErr <= cfg.acquireBandMs) {
        this.locked = true;
        this.finePasses = 0;
        this.driftStartMs = 0;
        return { action: 'none' };
      }
      if (this.finePasses >= cfg.maxFinePasses && absErr <= activeHoldBandMs) {
        this.locked = true;
        this.finePasses = 0;
        this.driftStartMs = 0;
        return { action: 'none' };
      }
      if (this.driftStartMs === 0) {
        this.driftStartMs = localMs;
        return { action: 'none' };
      }
      if (localMs - this.driftStartMs < cfg.acquireDebounceMs) {
        return { action: 'none' };
      }
    } else {
      if (absErr <= activeHoldBandMs) {
        this.driftStartMs = 0;
        return { action: 'none' };
      }
      if (this.driftStartMs === 0) {
        this.driftStartMs = localMs;
        return { action: 'none' };
      }
      if (localMs - this.driftStartMs < activeHoldDebounceMs) {
        return { action: 'none' };
      }
      // Sustained drift beyond cruise hold band: re-enter acquire mode targeting ±3.0 ms
      this.locked = false;
      this.finePasses = 0;
    }

    // 4. Launch next ballistic pass (4% fast vs 1.5% fine; high-flush >=150 ms total
    //    promotes to 4% so audible recovery takes ~11s instead of ~30s)
    const maxTotalFlush = Math.max(
      this.flush.fast.engageMs + this.flush.fast.landingMs,
      this.flush.fine.engageMs + this.flush.fine.landingMs,
    );
    const useFastForHighFlush = highFlush && maxTotalFlush >= cfg.highFlushTotalFastThresholdMs;
    const tier = absErr > cfg.fastThresholdMs || useFastForHighFlush ? 'fast' : 'fine';
    const tierFlush = this.flush[tier];
    const otherFlush = this.flush[tier === 'fast' ? 'fine' : 'fast'];

    // Seed uncalibrated tier from the calibrated sibling tier (avoiding cold-start overshoot)
    if (!tierFlush.calibrated && otherFlush.calibrated) {
      tierFlush.engageMs = otherFlush.engageMs;
      tierFlush.landingMs = otherFlush.landingMs;
    }

    const projectedAfterEngage = rawErrMs + tierFlush.engageMs;
    const delta = tier === 'fast' ? cfg.fastRateDelta : cfg.fineRateDelta;
    const rate = projectedAfterEngage >= 0 ? 1.0 + delta : 1.0 - delta;

    if (absErr <= cfg.fastThresholdMs) {
      this.finePasses += 1;
    } else {
      this.finePasses = 0;
    }

    this.active = {
      tier,
      rate,
      preRawErrMs: rawErrMs,
      startedLocalMs: localMs,
      measuredEngage: false,
      postEngageErrMs: rawErrMs,
      postEngageLocalMs: localMs,
      prevFlush: null,
      prevOtherFlush: null,
      stopScheduled: false,
    };
    this.driftStartMs = 0;

    return { action: 'engage', rate, tier };
  }
}
