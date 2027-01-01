/**
 * SNTP-style 4-timestamp clock synchronizer over HTTP (/api/time).
 *
 * Maps monotonic local performance.now() -> synchronized server UTC ms:
 *   serverNow(localMs) = anchorServerMs + (localMs - anchorLocalMs) * (1 + skewPpm / 1e6)
 *
 * Uses minimum-RTT filtering (discarding TCP queueing/retransmit spikes),
 * median-based outlier rejection, optional Theil-Sen drift estimation over
 * longer windows, and gentle offset slewing after initial lock so the audio
 * PLL never experiences abrupt clock steps.
 */

export function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Pure sample-window estimator (exported for deterministic unit testing).
 * Each sample: { midLocalMs, offsetMs, rttMs }
 * Returns { offsetMs, minRttMs, medianRttMs, uncertaintyMs, skewPpm, usedCount }
 */
export function estimateClockWindow(samples, refLocalMs) {
  if (!samples || samples.length === 0) {
    return null;
  }

  // Filter out nonsensical negative or gigantic RTTs
  const valid = samples.filter(
    (s) => Number.isFinite(s.rttMs) && s.rttMs >= 0 && s.rttMs < 5000 && Number.isFinite(s.offsetMs),
  );
  if (valid.length === 0) return null;

  // Prefer lower RTT; break near-ties (within 0.25 ms) in favor of newer samples
  const byRtt = [...valid].sort((a, b) => {
    const rttDiff = a.rttMs - b.rttMs;
    if (Math.abs(rttDiff) > 0.25) return rttDiff;
    return b.midLocalMs - a.midLocalMs;
  });
  const minRttMs = byRtt[0].rttMs;
  const medianRttMs = median(byRtt.map((s) => s.rttMs));

  // Keep the lowest-RTT 35% of samples (minimum 3 when available)
  const keepCount = Math.min(byRtt.length, Math.max(3, Math.ceil(byRtt.length * 0.35)));
  const lowRtt = byRtt.slice(0, keepCount);

  // Reject offset outliers relative to median of the low-RTT set
  const medOffset = median(lowRtt.map((s) => s.offsetMs));
  const madThreshold = Math.max(15, minRttMs * 2 + 5);
  const inliers = lowRtt.filter((s) => Math.abs(s.offsetMs - medOffset) <= madThreshold);
  const chosen = inliers.length > 0 ? inliers : lowRtt;

  // Estimate local performance.now() vs server clock drift (ppm) via Theil-Sen
  // median pairwise slope across all low-jitter samples in the window so we get
  // the full time baseline (>= 60s) without sacrificing recency for offset.
  let skewPpm = 0;
  const rttCeiling = minRttMs + Math.max(3, minRttMs * 0.5);
  const skewPool = valid.filter(
    (s) => s.rttMs <= rttCeiling && Math.abs(s.offsetMs - medOffset) <= madThreshold,
  );
  if (skewPool.length >= 4) {
    const times = skewPool.map((s) => s.midLocalMs);
    const spanMs = Math.max(...times) - Math.min(...times);
    if (spanMs >= 60000) {
      const slopes = [];
      for (let i = 0; i < skewPool.length; i++) {
        for (let j = i + 1; j < skewPool.length; j++) {
          const dt = skewPool[j].midLocalMs - skewPool[i].midLocalMs;
          if (Math.abs(dt) >= 15000) {
            slopes.push(((skewPool[j].offsetMs - skewPool[i].offsetMs) / dt) * 1e6);
          }
        }
      }
      if (slopes.length >= 3) {
        const est = median(slopes);
        // Clamp to realistic crystal bounds (±200 ppm)
        skewPpm = Math.max(-200, Math.min(200, est));
      }
    }
  }

  // Inverse-RTT-squared weighted average with gentle age decay so 5–7 min old startup
  // burst samples cannot cause leverage jumps under noisy skewPpm or cliff on eviction.
  let wSum = 0;
  let oSum = 0;
  const skewPerMs = skewPpm / 1e6;
  for (const s of chosen) {
    const rawAgeMs = refLocalMs - s.midLocalMs;
    const clampedAgeMs = Math.max(-180_000, Math.min(180_000, rawAgeMs));
    const ageDecay = Math.exp(-Math.max(0, rawAgeMs) / 180_000);
    const w = (1 / Math.pow(Math.max(0.5, s.rttMs), 2)) * ageDecay;
    const projectedOffset = s.offsetMs + clampedAgeMs * skewPerMs;
    wSum += w;
    oSum += w * projectedOffset;
  }

  const offsetMs = oSum / wSum;
  // Upper bound on symmetric-path error is half the minimum observed RTT
  const uncertaintyMs = minRttMs / 2;

  return {
    offsetMs,
    minRttMs,
    medianRttMs,
    uncertaintyMs,
    skewPpm,
    usedCount: chosen.length,
    totalCount: valid.length,
  };
}

export class ClockSync {
  constructor(options = {}) {
    this.endpoint = options.endpoint ?? '/api/time';
    this.burstCount = options.burstCount ?? 12;
    this.burstSpacingMs = options.burstSpacingMs ?? 45;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 12000;
    this.refreshJitterRatio = options.refreshJitterRatio ?? 0.2;
    this.windowSize = options.windowSize ?? 36;
    this.maxSlewMsPerSec = options.maxSlewMsPerSec ?? 2.0;
    this.nowLocal = options.nowLocal ?? (() => performance.now());
    this.randomFn = options.randomFn ?? (() => Math.random());
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.onUpdate = options.onUpdate ?? null;

    this.samples = [];
    this.seq = 0;
    this.locked = false;

    // Active smoothed model: serverNow = activeOffsetMs + localMs
    this.activeOffsetMs = null;
    this.targetOffsetMs = null;
    this.lastSlewLocalMs = null;
    this.skewPpm = 0;
    this.minRttMs = null;
    this.medianRttMs = null;
    this.uncertaintyMs = null;
    this.lastSample = null;
    this.lastTargetLatencyMs = null;

    this._running = false;
    this._timer = null;
    this._inFlight = false;
  }

  async sampleOnce() {
    const seq = ++this.seq;
    const t0 = this.nowLocal();
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout = ac ? setTimeout(() => ac.abort(), 4000) : null;
    let data;
    let t3;
    try {
      const res = await this.fetchImpl(`${this.endpoint}?seq=${seq}`, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        ...(ac ? { signal: ac.signal } : {}),
      });
      // Sample t3 immediately on response headers before JSON parse so main-thread
      // CPU/swap stalls during deserialization never bias offsetMs negative.
      t3 = this.nowLocal();
      if (!res.ok) {
        throw new Error(`Time sync HTTP ${res.status}`);
      }
      data = await res.json();
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    const t1 = Number(data.t1);
    const t2 = Number(data.t2);
    if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1 || t2 - t1 > 2000) {
      throw new Error('Invalid /api/time response');
    }

    if (Number.isFinite(data.targetLatencyMs)) {
      this.lastTargetLatencyMs = data.targetLatencyMs;
    }

    const rttMs = Math.max(0, (t3 - t0) - (t2 - t1));
    const offsetMs = ((t1 - t0) + (t2 - t3)) / 2;
    const midLocalMs = (t0 + t3) / 2;

    const sample = { seq, t0, t1, t2, t3, rttMs, offsetMs, midLocalMs };
    this.lastSample = sample;

    // Drop the very first sample once we have 3+ if it suffered TCP/TLS handshake warmup
    if (this.samples.length === 3 && this.samples[0].rttMs > rttMs * 2.5) {
      this.samples.shift();
    }

    this.samples.push(sample);
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }

    this._recompute(t3);
    return sample;
  }

  _recompute(localMs) {
    const est = estimateClockWindow(this.samples, localMs);
    if (!est) return;

    this.minRttMs = est.minRttMs;
    this.medianRttMs = est.medianRttMs;
    this.uncertaintyMs = est.uncertaintyMs;
    // Smooth skewPpm changes after lock so single loaded-CPU polls never kick offset projections
    this.skewPpm =
      this.locked && Math.abs(this.skewPpm) > 0
        ? this.skewPpm + 0.25 * (est.skewPpm - this.skewPpm)
        : est.skewPpm;
    this.targetOffsetMs = est.offsetMs;

    if (!this.locked || this.activeOffsetMs === null) {
      // Snap immediately during initial warmup burst
      this.activeOffsetMs = est.offsetMs;
      this.lastSlewLocalMs = localMs;
      if (this.samples.length >= 3) {
        this.locked = true;
      }
    } else {
      // If server clock jumped > 2 seconds (e.g., laptop woke from sleep), snap cleanly
      if (Math.abs(this.targetOffsetMs - this.activeOffsetMs) > 2000) {
        this.activeOffsetMs = this.targetOffsetMs;
        this.lastSlewLocalMs = localMs;
      } else {
        this._advanceSlew(localMs);
      }
    }

    this.onUpdate?.(this.getStatus());
  }

  _advanceSlew(localMs) {
    if (this.activeOffsetMs === null || this.targetOffsetMs === null) return;
    if (this.lastSlewLocalMs === null) {
      this.lastSlewLocalMs = localMs;
      return;
    }
    const dtMs = Math.max(0, localMs - this.lastSlewLocalMs);
    const dtSec = dtMs / 1000;
    this.lastSlewLocalMs = localMs;
    // Advance both active & target offsets continuously by learned crystal skew between polls
    if (dtMs > 0 && Number.isFinite(this.skewPpm) && this.skewPpm !== 0) {
      const driftMs = dtMs * (this.skewPpm / 1e6);
      this.activeOffsetMs += driftMs;
      this.targetOffsetMs += driftMs;
    }
    const diff = this.targetOffsetMs - this.activeOffsetMs;
    const maxStep = this.maxSlewMsPerSec * dtSec;
    if (Math.abs(diff) <= maxStep) {
      this.activeOffsetMs = this.targetOffsetMs;
    } else {
      this.activeOffsetMs += Math.sign(diff) * maxStep;
    }
  }

  /**
   * Returns synchronized server UTC time in milliseconds (floating point).
   * Falls back to Date.now() before the first sample completes.
   */
  now(localMs = this.nowLocal()) {
    if (this.activeOffsetMs === null) {
      return Date.now();
    }
    this._advanceSlew(localMs);
    return localMs + this.activeOffsetMs;
  }

  getStatus() {
    const localMs = this.nowLocal();
    return {
      locked: this.locked,
      serverNowMs: this.now(localMs),
      offsetMs: this.activeOffsetMs,
      targetOffsetMs: this.targetOffsetMs,
      minRttMs: this.minRttMs,
      medianRttMs: this.medianRttMs,
      uncertaintyMs: this.uncertaintyMs,
      skewPpm: this.skewPpm,
      sampleCount: this.samples.length,
      lastRttMs: this.lastSample?.rttMs ?? null,
      lastSampleAgeMs: this.lastSample ? Math.max(0, localMs - this.lastSample.t3) : Infinity,
    };
  }

  async start() {
    if (this._running) return;
    this._running = true;

    // Initial sequential burst to find true min-RTT quickly without head-of-line queuing
    for (let i = 0; i < this.burstCount && this._running; i++) {
      try {
        await this.sampleOnce();
      } catch {
        // Ignore transient errors during startup burst
      }
      if (i + 1 < this.burstCount && this._running) {
        await new Promise((r) => setTimeout(r, this.burstSpacingMs));
      }
    }

    // Periodic maintenance polling with ±refreshJitterRatio jitter to prevent thundering herds
    const nextDelayMs = () => {
      const jitter = Math.max(0, Math.min(0.5, this.refreshJitterRatio));
      const factor = 1 + (this.randomFn() * 2 - 1) * jitter;
      return Math.max(500, Math.round(this.refreshIntervalMs * factor));
    };

    const scheduleNext = () => {
      if (!this._running) return;
      this._timer = setTimeout(async () => {
        if (!this._running || this._inFlight) return;
        this._inFlight = true;
        try {
          await this.sampleOnce();
        } catch {
          // Retry on next interval
        } finally {
          this._inFlight = false;
          scheduleNext();
        }
      }, nextDelayMs());
    };
    scheduleNext();
  }

  async resyncNow() {
    if (this._inFlight) return;
    this._inFlight = true;
    try {
      this.samples = [];
      this.locked = false;
      // Preserve existing activeOffsetMs during resync so live playback never falls back to
      // raw unsynced Date.now() and risks a spurious coarse seek before sample #1 completes.
      for (let i = 0; i < Math.min(8, this.burstCount); i++) {
        try {
          await this.sampleOnce();
        } catch {
          // continue
        }
        await new Promise((r) => setTimeout(r, this.burstSpacingMs));
      }
    } finally {
      this._inFlight = false;
    }
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}
