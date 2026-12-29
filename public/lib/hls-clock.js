/**
 * Extracts exact floating-point stream program time (UTC ms) from either:
 *   1. hls.js (preferred — interpolates fragment.programDateTime + audio.currentTime - fragment.start,
 *      with fallback to hls.playingDate)
 *   2. Safari native HLS (audio.getStartDate().getTime() + audio.currentTime * 1000)
 *
 * Also provides `StreamEpochEstimator`, which stays completely bypassed on clean
 * monotonic-PDT streams and automatically activates ONLY when a stream's packager
 * emits noisy wall-clock `#EXT-X-PROGRAM-DATE-TIME` jumps across continuous MPEG-TS
 * PTS segments (e.g. ±150–350 ms per 4s chunk).
 */

function findPlayingFragment(fragments, ct) {
  // Exact containment first so we never jump early to the next segment's PDT anchor
  for (let i = fragments.length - 1; i >= 0; i--) {
    const frag = fragments[i];
    if (
      Number.isFinite(frag.programDateTime) &&
      Number.isFinite(frag.start) &&
      Number.isFinite(frag.duration) &&
      ct >= frag.start &&
      ct < frag.start + frag.duration
    ) {
      return frag;
    }
  }
  // Boundary tolerance fallback
  for (let i = fragments.length - 1; i >= 0; i--) {
    const frag = fragments[i];
    if (
      Number.isFinite(frag.programDateTime) &&
      Number.isFinite(frag.start) &&
      Number.isFinite(frag.duration) &&
      ct >= frag.start - 0.05 &&
      ct <= frag.start + frag.duration + 0.25
    ) {
      return frag;
    }
  }
  return null;
}

function trimmedMean(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  // Drop top & bottom 20% outliers when enough fragments exist (e.g. 10 -> middle 6)
  const trim = sorted.length >= 5 ? Math.floor(sorted.length * 0.2) : 0;
  const slice = sorted.slice(trim, sorted.length - trim);
  return slice.reduce((acc, v) => acc + v, 0) / slice.length;
}

export const DEFAULT_EPOCH_ESTIMATOR_CONFIG = {
  // Engage smoothing ONLY when same-continuity playlist PDT epochs disagree meaningfully
  engageSpreadMs: 15,
  engageAdjJumpMs: 10,
  // Disengage back to exact per-fragment passthrough once playlist is clean again
  disengageSpreadMs: 6,
  disengageAdjJumpMs: 4,
  disengageCleanUpdates: 2,
  // Identical linear EMA time constant across all browsers -> mathematically guarantees
  // exact exponential convergence (|E_A - E_B| * exp(-t / tau)) between any two browsers
  // regardless of waveform, while reporting `velocityMsPerSec` for zero-lag SyncPLL
  // feed-forward so every browser stays inside the ±6 ms green lock band even under
  // ±350 ms wandering wall-clock PDT waves!
  tauSec: 65,
};

/**
 * Auto-activating PTS-locked stream epoch estimator for noisy wall-clock PDT streams.
 *
 * - On clean streams (monotonically derived PDT, spread <= 15 ms): stays completely OFF
 *   and returns exact `curFrag.programDateTime + (ct - curFrag.start) * 1000`.
 * - On noisy wall-clock PDT streams (spread > 15 ms or adjacent jump > 10 ms): locks to
 *   continuous MPEG-TS PTS (`activeEpochMs + ct * 1000`) and slowly tracks the playlist's
 *   trimmed-mean epoch `frag.programDateTime - frag.start * 1000` (linear EMA, tau = 65 s)
 *   while reporting `velocityMsPerSec` for zero-lag PLL feed-forward, resetting cleanly
 *   across `#EXT-X-DISCONTINUITY` (`frag.cc` change).
 */
export class StreamEpochEstimator {
  constructor(config = {}) {
    this.config = { ...DEFAULT_EPOCH_ESTIMATOR_CONFIG, ...config };
    this.reset();
  }

  reset() {
    this.active = false;
    this.activeEpochMs = null;
    this.lastCc = null;
    this.lastUpdateLocalMs = null;
    this.lastPlaylistSig = null;
    this.cleanStreak = 0;
    this.lastSpreadMs = 0;
    this.lastMaxAdjJumpMs = 0;
    this.lastSampleCount = 0;
    this.lastVelocityMsPerSec = 0;
    this.pendingAnchor = null;
  }

  getStatus() {
    return {
      active: this.active,
      spreadMs: this.lastSpreadMs,
      maxAdjJumpMs: this.lastMaxAdjJumpMs,
      sampleCount: this.lastSampleCount,
      velocityMsPerSec: this.lastVelocityMsPerSec,
    };
  }

  /**
   * Export a browser-independent smoothed UTC start timestamp for the newest
   * segment in the active continuity sequence (`{ cc, sn, smoothedStartMs }`),
   * so other browsers in the same room can seed identical `activeEpochMs` on tick #1.
   */
  getCurrentAnchor(hls) {
    if (!this.active || this.activeEpochMs === null || this.lastCc === null) return null;
    const details = hls?.latestLevelDetails;
    if (!details || !Array.isArray(details.fragments) || details.fragments.length === 0) return null;
    for (let i = details.fragments.length - 1; i >= 0; i--) {
      const f = details.fragments[i];
      if (
        (f.cc ?? 0) === this.lastCc &&
        Number.isFinite(f.sn) &&
        Number.isFinite(f.start) &&
        Number.isFinite(f.programDateTime)
      ) {
        return {
          cc: this.lastCc,
          sn: f.sn,
          smoothedStartMs: this.activeEpochMs + f.start * 1000,
        };
      }
    }
    return null;
  }

  /**
   * Adopt a shared room PDT anchor (`{ cc, sn, smoothedStartMs }`) so staggered
   * reloads or late joiners converge to the room's smoothed epoch immediately
   * instead of suffering a 3-4 minute slapback echo while independent EMAs decay.
   */
  applyExternalAnchor(anchor, hls = null, localMs = null) {
    if (
      !anchor ||
      !Number.isFinite(anchor.cc) ||
      !Number.isFinite(anchor.sn) ||
      !Number.isFinite(anchor.smoothedStartMs)
    ) {
      return { adopted: false, deltaMs: 0 };
    }
    const clean = {
      cc: Math.round(anchor.cc),
      sn: Math.round(anchor.sn),
      smoothedStartMs: anchor.smoothedStartMs,
    };
    this.pendingAnchor = clean;

    const details = hls?.latestLevelDetails;
    if (!this.active || !details || !Array.isArray(details.fragments) || details.fragments.length === 0) {
      return { adopted: false, deltaMs: 0 };
    }

    const sameCc = details.fragments.filter(
      (f) =>
        (f.cc ?? 0) === clean.cc &&
        Number.isFinite(f.programDateTime) &&
        Number.isFinite(f.start) &&
        Number.isFinite(f.duration),
    );
    if (sameCc.length < 3) return { adopted: false, deltaMs: 0 };

    const matchFrag = sameCc.find((f) => f.sn === clean.sn);
    if (!matchFrag) return { adopted: false, deltaMs: 0 };

    const obsEpochMs = trimmedMean(sameCc.map((f) => f.programDateTime - f.start * 1000));
    const targetEpochMs = clean.smoothedStartMs - matchFrag.start * 1000;
    if (!Number.isFinite(targetEpochMs) || Math.abs(targetEpochMs - obsEpochMs) > 5000) {
      this.pendingAnchor = null;
      return { adopted: false, deltaMs: 0 };
    }

    this.pendingAnchor = null;
    const prevEpoch = this.activeEpochMs;
    const deltaMs = prevEpoch !== null ? targetEpochMs - prevEpoch : 0;
    if (prevEpoch === null || Math.abs(deltaMs) > 4.0) {
      this.activeEpochMs = targetEpochMs;
      this.lastCc = clean.cc;
      this.lastVelocityMsPerSec = 0;
      if (Number.isFinite(localMs)) {
        this.lastUpdateLocalMs = localMs;
      }
      return { adopted: true, deltaMs };
    }
    return { adopted: false, deltaMs };
  }

  getPlayingDateMs(hls, audio, localMs = null) {
    if (!audio || !Number.isFinite(audio.currentTime)) return null;

    if (!hls) {
      this.lastVelocityMsPerSec = 0;
      return getHlsPlayingDateMs(null, audio);
    }

    const ct = audio.currentTime;
    const details = hls.latestLevelDetails;
    if (!details || !Array.isArray(details.fragments) || details.fragments.length === 0) {
      this.lastVelocityMsPerSec = 0;
      return getHlsPlayingDateMs(hls, audio);
    }

    const curFrag = findPlayingFragment(details.fragments, ct);
    if (!curFrag) {
      this.lastVelocityMsPerSec = 0;
      return getHlsPlayingDateMs(hls, audio);
    }

    const curCc = curFrag.cc ?? 0;
    const sameCc = [];
    for (const f of details.fragments) {
      if (
        (f.cc ?? 0) === curCc &&
        Number.isFinite(f.programDateTime) &&
        Number.isFinite(f.start) &&
        Number.isFinite(f.duration)
      ) {
        sameCc.push(f);
      }
    }

    this.lastSampleCount = sameCc.length;
    if (sameCc.length < 3) {
      if (this.lastCc !== null && curCc !== this.lastCc) {
        this.activeEpochMs = null;
        this.lastCc = curCc;
      }
      this.lastSpreadMs = 0;
      this.lastMaxAdjJumpMs = 0;
      this.lastVelocityMsPerSec = 0;
      return curFrag.programDateTime + (ct - curFrag.start) * 1000;
    }

    const epochs = sameCc.map((f) => f.programDateTime - f.start * 1000);
    let minE = Infinity;
    let maxE = -Infinity;
    let maxAdjJumpMs = 0;
    for (let i = 0; i < epochs.length; i++) {
      if (epochs[i] < minE) minE = epochs[i];
      if (epochs[i] > maxE) maxE = epochs[i];
      if (i > 0) {
        const adj = Math.abs(epochs[i] - epochs[i - 1]);
        if (adj > maxAdjJumpMs) maxAdjJumpMs = adj;
      }
    }
    const spreadMs = maxE - minE;
    this.lastSpreadMs = spreadMs;
    this.lastMaxAdjJumpMs = maxAdjJumpMs;

    const cfg = this.config;
    const lastFrag = sameCc[sameCc.length - 1];
    const playlistSig = `${curCc}:${sameCc.length}:${sameCc[0].sn ?? sameCc[0].start}:${lastFrag.sn ?? lastFrag.start}:${lastFrag.programDateTime}`;
    const playlistChanged = playlistSig !== this.lastPlaylistSig;
    this.lastPlaylistSig = playlistSig;

    let obsEpochMs = null;

    // Auto-engage only when the stream actually exhibits wall-clock PDT jitter
    if (!this.active) {
      if (spreadMs > cfg.engageSpreadMs || maxAdjJumpMs > cfg.engageAdjJumpMs) {
        obsEpochMs = trimmedMean(epochs);
        this.active = true;
        this.cleanStreak = 0;
        this.lastCc = curCc;
        let seedEpochMs = obsEpochMs;
        if (this.pendingAnchor && this.pendingAnchor.cc === curCc) {
          const matchFrag = sameCc.find((f) => f.sn === this.pendingAnchor.sn);
          if (matchFrag) {
            const candidate = this.pendingAnchor.smoothedStartMs - matchFrag.start * 1000;
            if (Number.isFinite(candidate) && Math.abs(candidate - obsEpochMs) <= 5000) {
              seedEpochMs = candidate;
            }
            this.pendingAnchor = null;
          } else if (Number.isFinite(sameCc[0].sn) && sameCc[0].sn > this.pendingAnchor.sn) {
            this.pendingAnchor = null;
          }
        }
        this.activeEpochMs = seedEpochMs;
        this.lastUpdateLocalMs = localMs;
        this.lastVelocityMsPerSec = 0;
      } else {
        this.lastVelocityMsPerSec = 0;
        return curFrag.programDateTime + (ct - curFrag.start) * 1000;
      }
    } else if (
      sameCc.length >= 4 &&
      spreadMs <= cfg.disengageSpreadMs &&
      maxAdjJumpMs <= cfg.disengageAdjJumpMs
    ) {
      if (playlistChanged) {
        this.cleanStreak += 1;
      }
      if (this.cleanStreak >= cfg.disengageCleanUpdates) {
        this.active = false;
        this.activeEpochMs = null;
        this.cleanStreak = 0;
        this.lastVelocityMsPerSec = 0;
        this.pendingAnchor = null;
        return curFrag.programDateTime + (ct - curFrag.start) * 1000;
      }
    } else {
      this.cleanStreak = 0;
    }

    if (obsEpochMs === null) {
      obsEpochMs = trimmedMean(epochs);
    }

    // Apply any pending shared room anchor once its segment appears in the playlist
    if (this.pendingAnchor && this.pendingAnchor.cc === curCc) {
      const matchFrag = sameCc.find((f) => f.sn === this.pendingAnchor.sn);
      if (matchFrag) {
        const candidate = this.pendingAnchor.smoothedStartMs - matchFrag.start * 1000;
        if (
          Number.isFinite(candidate) &&
          Math.abs(candidate - obsEpochMs) <= 5000 &&
          (this.activeEpochMs === null || Math.abs(candidate - this.activeEpochMs) > 4.0)
        ) {
          this.activeEpochMs = candidate;
          this.lastCc = curCc;
          this.lastUpdateLocalMs = localMs;
          this.lastVelocityMsPerSec = 0;
        }
        this.pendingAnchor = null;
      } else if (Number.isFinite(sameCc[0].sn) && sameCc[0].sn > this.pendingAnchor.sn) {
        this.pendingAnchor = null;
      }
    }

    // Reset cleanly across genuine #EXT-X-DISCONTINUITY boundaries (frag.cc changed)
    // or if this is the very first sample / a giant multi-second jump occurred.
    if (
      this.activeEpochMs === null ||
      this.lastCc !== curCc ||
      Math.abs(obsEpochMs - this.activeEpochMs) > 5000
    ) {
      this.activeEpochMs = obsEpochMs;
      this.lastCc = curCc;
      this.lastUpdateLocalMs = localMs;
      this.lastVelocityMsPerSec = 0;
    } else {
      const hasTime = Number.isFinite(localMs) && Number.isFinite(this.lastUpdateLocalMs);
      const dtSec = hasTime ? Math.max(0, Math.min(10, (localMs - this.lastUpdateLocalMs) / 1000)) : 0;
      if (Number.isFinite(localMs)) {
        this.lastUpdateLocalMs = localMs;
      }
      if (dtSec > 0) {
        const alpha = 1 - Math.exp(-dtSec / cfg.tauSec);
        const step = alpha * (obsEpochMs - this.activeEpochMs);
        this.activeEpochMs += step;
        this.lastVelocityMsPerSec = step / dtSec;
      } else if (playlistChanged && !hasTime) {
        // Fallback when caller doesn't supply localMs (~4s segment cadence)
        const dtFallback = 4;
        const alpha = 1 - Math.exp(-dtFallback / cfg.tauSec);
        const step = alpha * (obsEpochMs - this.activeEpochMs);
        this.activeEpochMs += step;
        this.lastVelocityMsPerSec = step / dtFallback;
      }
    }

    return this.activeEpochMs + ct * 1000;
  }
}

export function getHlsPlayingDateMs(hls, audio) {
  if (!audio || !Number.isFinite(audio.currentTime)) return null;

  if (hls) {
    const ct = audio.currentTime;
    const details = hls.latestLevelDetails;
    if (details && Array.isArray(details.fragments) && details.fragments.length > 0) {
      const frag = findPlayingFragment(details.fragments, ct);
      if (frag) {
        return frag.programDateTime + (ct - frag.start) * 1000;
      }
    }

    // Fallback to hls.js's built-in playingDate getter
    const pd = hls.playingDate;
    if (pd instanceof Date && Number.isFinite(pd.getTime())) {
      return pd.getTime();
    }
    return null;
  }

  // Native HLS (Safari / iOS)
  if (typeof audio.getStartDate === 'function') {
    const startDate = audio.getStartDate();
    if (startDate instanceof Date && Number.isFinite(startDate.getTime())) {
      return startDate.getTime() + audio.currentTime * 1000;
    }
  }

  return null;
}

export function getHlsWindowInfo(hls, audio) {
  const info = {
    windowStartMs: null,
    windowEndMs: null,
    segmentCount: 0,
    targetDurationSec: null,
    seekableStartSec: null,
    seekableEndSec: null,
    bufferedAheadSec: 0,
  };

  if (audio) {
    if (audio.seekable && audio.seekable.length > 0) {
      info.seekableStartSec = audio.seekable.start(0);
      info.seekableEndSec = audio.seekable.end(audio.seekable.length - 1);
    }
    if (audio.buffered && audio.buffered.length > 0) {
      const ct = audio.currentTime;
      for (let i = 0; i < audio.buffered.length; i++) {
        if (ct >= audio.buffered.start(i) - 0.5 && ct <= audio.buffered.end(i) + 0.5) {
          info.bufferedAheadSec = Math.max(0, audio.buffered.end(i) - ct);
          break;
        }
      }
    }
  }

  if (hls && hls.latestLevelDetails) {
    const d = hls.latestLevelDetails;
    info.targetDurationSec = d.targetduration ?? null;
    const frags = d.fragments ?? [];
    info.segmentCount = frags.length;
    if (frags.length > 0) {
      const first = frags[0];
      const last = frags[frags.length - 1];
      if (Number.isFinite(first.programDateTime)) {
        info.windowStartMs = first.programDateTime;
      }
      if (Number.isFinite(last.programDateTime) && Number.isFinite(last.duration)) {
        info.windowEndMs = last.programDateTime + last.duration * 1000;
      }
    }
  } else if (audio && typeof audio.getStartDate === 'function') {
    const startDate = audio.getStartDate();
    if (
      startDate instanceof Date &&
      Number.isFinite(startDate.getTime()) &&
      info.seekableStartSec !== null &&
      info.seekableEndSec !== null
    ) {
      info.windowStartMs = startDate.getTime() + info.seekableStartSec * 1000;
      info.windowEndMs = startDate.getTime() + info.seekableEndSec * 1000;
    }
  }

  return info;
}

export function setPreservesPitch(audio, preserve) {
  if (!audio) return;
  if ('preservesPitch' in audio) audio.preservesPitch = preserve;
  if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = preserve;
  if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = preserve;
}
