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

function findPlayingFragmentAny(fragments, ct, requirePdt = false) {
  // Exact containment first so we never jump early to the next segment's anchor
  for (let i = fragments.length - 1; i >= 0; i--) {
    const frag = fragments[i];
    if (
      (!requirePdt || Number.isFinite(frag.programDateTime)) &&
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
      (!requirePdt || Number.isFinite(frag.programDateTime)) &&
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

function findPlayingFragment(fragments, ct) {
  return findPlayingFragmentAny(fragments, ct, true);
}

/**
 * Extract a canonical, token-free segment identifier (filename/basename without
 * query string or hash) from an hls.js Fragment. Allows matching identical audio
 * chunks across browsers even on per-session servers (e.g. AIS/StreamGuys) where
 * `#EXT-X-MEDIA-SEQUENCE` starts at 0 per listener.
 */
export function canonicalSegmentId(frag) {
  const raw = typeof frag?.relurl === 'string' && frag.relurl ? frag.relurl : frag?.url;
  if (typeof raw !== 'string' || !raw) return null;
  const noHash = raw.split('#')[0];
  const noQuery = noHash.split('?')[0];
  const parts = noQuery.split('/').filter(Boolean);
  const base = parts[parts.length - 1] ?? '';
  if (!base || !/^[a-zA-Z0-9._-]{1,128}$/.test(base)) return null;
  return base;
}

/**
 * Compute a safe `targetLatencyMs` relative to real `serverNowMs` and the actual
 * playlist window (`[windowStartMs, windowEndMs]`), handling both live-edge CDN lag
 * (e.g. SomaFM's 25.6 s delayed 60 s window -> ~55 s) and short windows (e.g. KQED's
 * 30 s window -> ~15 s). Returns null if `currentTargetLatencyMs` already fits safely
 * and `force` is false.
 */
export function computeSafeTargetLatencyMs({
  serverNowMs,
  windowStartMs,
  windowEndMs,
  targetDurationSec = 4,
  currentTargetLatencyMs = null,
  force = false,
  minClampMs = 4000,
  maxClampMs = 180000,
}) {
  if (
    !Number.isFinite(serverNowMs) ||
    !Number.isFinite(windowStartMs) ||
    !Number.isFinite(windowEndMs)
  ) {
    return null;
  }
  const windowSpanMs = windowEndMs - windowStartMs;
  if (windowSpanMs < 6000) return null;

  const segDurSec = Number.isFinite(targetDurationSec) && targetDurationSec > 0 ? targetDurationSec : 4;
  const minAgeMs = serverNowMs - windowEndMs;
  const maxAgeMs = serverNowMs - windowStartMs;
  const marginMs = Math.min(windowSpanMs * 0.3, Math.max(4000, segDurSec * 1500));
  const minSafeMs = Math.max(minClampMs, Math.round(minAgeMs + marginMs));
  const maxSafeMs = Math.max(minSafeMs, Math.round(maxAgeMs - marginMs));

  if (
    !force &&
    Number.isFinite(currentTargetLatencyMs) &&
    currentTargetLatencyMs >= minSafeMs &&
    currentTargetLatencyMs <= maxSafeMs
  ) {
    return null;
  }

  const idealMs = Math.round(((minSafeMs + maxSafeMs) / 2) / 1000) * 1000;
  return Math.max(minClampMs, Math.min(maxClampMs, idealMs));
}

function trimmedMean(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  // Drop top & bottom 20% outliers when enough fragments exist (e.g. 10 -> middle 6)
  const trim = sorted.length >= 5 ? Math.floor(sorted.length * 0.2) : 0;
  const slice = sorted.slice(trim, sorted.length - trim);
  return slice.reduce((acc, v) => acc + v, 0) / slice.length;
}

function fragPtsSec(frag) {
  return Number.isFinite(frag?.startPTS) ? frag.startPTS : frag?.start;
}

function hasAnyDemuxedPts(fragments) {
  for (let i = 0; i < fragments.length; i++) {
    if (Number.isFinite(fragments[i]?.startPTS)) return true;
  }
  return false;
}

export const MAX_PDT_ANCHOR_SKEW_MS = 1250;

export const DEFAULT_EPOCH_ESTIMATOR_CONFIG = {
  // Engage smoothing ONLY when same-continuity playlist PDT epochs disagree meaningfully
  engageSpreadMs: 15,
  engageAdjJumpMs: 10,
  // Disengage back to exact per-fragment passthrough once playlist is clean again
  disengageSpreadMs: 6,
  disengageAdjJumpMs: 4,
  disengageCleanUpdates: 2,
  // When a packager violates RFC 8216 by rewriting already-published segments'
  // #EXT-X-PROGRAM-DATE-TIME across refreshes (e.g. Radio France FIP flipping all
  // integer-second PDTs ±1000 ms every 4-8 s), lock tightly to continuous 90 kHz
  // MPEG-TS PTS with a gentle 1-hour centering tether (±1000 ms -> ≤±0.28 ms/s /
  // ±280 ppm instead of ±2500 ppm audible pitch warble).
  rewriteJumpThresholdMs: 500,
  rewriteTauSec: 3600,
  // Steady-state external pdtAnchor re-snap threshold (initial join / cc-change still
  // seeds unconditionally on tick #1, while steady-state cruise avoids hair-trigger snaps).
  anchorResnapThresholdMs: 25,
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
    this.pdtRewriteDetected = false;
    this.seenSnPdt = new Map(); // sn -> last observed programDateTime for curCc
    this.lastCleanEpochMs = null;
    this.lastPlayedSn = null;
    this.lastCc = null;
    this.lastUpdateLocalMs = null;
    this.lastPlaylistSig = null;
    this.cleanStreak = 0;
    this.lastSpreadMs = 0;
    this.lastMaxAdjJumpMs = 0;
    this.lastSampleCount = 0;
    this.lastVelocityMsPerSec = 0;
    this.pendingAnchor = null;
    // Anchor mode: 'PDT' | 'SEQ' | 'NONE'
    this.anchorType = 'NONE';
    // Option B (PDT-less SEQ fallback) state — stays dormant on all PDT streams
    this.seqCc = null;
    this.seqBaseEpochMs = null;
    this.seqLastMaxSn = null;
    this.seqSegmentTimes = new Map(); // key ("id:<segId>" | "sn:<sn>") -> virtualStartMs
    this.pendingSeqAnchor = null;
  }

  getStatus() {
    return {
      active: this.active,
      anchorType: this.anchorType,
      pdtRewriteDetected: this.pdtRewriteDetected,
      spreadMs: this.lastSpreadMs,
      maxAdjJumpMs: this.lastMaxAdjJumpMs,
      sampleCount: this.lastSampleCount,
      velocityMsPerSec: this.lastVelocityMsPerSec,
    };
  }

  /**
   * Export a room-relative SEQ anchor (`{ cc, sn, segId, anchorMs }`) when running
   * in Option B PDT-less mode, accumulating real `frag.duration` from the active
   * timeline. Returns null on PDT streams.
   */
  getSeqAnchor(hls) {
    if (this.anchorType !== 'SEQ' || this.seqBaseEpochMs === null || this.seqCc === null) {
      return null;
    }
    const details = hls?.latestLevelDetails;
    if (!details || !Array.isArray(details.fragments) || details.fragments.length === 0) return null;
    for (let i = details.fragments.length - 1; i >= 0; i--) {
      const f = details.fragments[i];
      if ((f.cc ?? 0) === this.seqCc && Number.isFinite(f.start) && Number.isFinite(f.duration)) {
        const segId = canonicalSegmentId(f);
        const sn = Number.isFinite(f.sn) ? Math.round(f.sn) : 0;
        const key = segId ? `id:${segId}` : `sn:${sn}`;
        const virtualStartMs = this.seqSegmentTimes.get(key) ?? this.seqBaseEpochMs + f.start * 1000;
        return {
          cc: this.seqCc,
          sn,
          segId,
          anchorMs: virtualStartMs,
        };
      }
    }
    return null;
  }

  /**
   * Adopt a shared room SEQ anchor (`{ cc, sn, segId, anchorMs }`) for PDT-less streams.
   */
  applyExternalSeqAnchor(anchor, hls = null) {
    if (
      !anchor ||
      !Number.isFinite(anchor.cc) ||
      !Number.isFinite(anchor.anchorMs) ||
      (!Number.isFinite(anchor.sn) && !anchor.segId)
    ) {
      return { adopted: false, deltaMs: 0 };
    }
    const clean = {
      cc: Math.round(anchor.cc),
      sn: Number.isFinite(anchor.sn) ? Math.round(anchor.sn) : 0,
      segId:
        typeof anchor.segId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(anchor.segId)
          ? anchor.segId
          : null,
      anchorMs: anchor.anchorMs,
    };
    this.pendingSeqAnchor = clean;

    const details = hls?.latestLevelDetails;
    if (
      this.anchorType !== 'SEQ' ||
      !details ||
      !Array.isArray(details.fragments) ||
      details.fragments.length === 0
    ) {
      return { adopted: false, deltaMs: 0 };
    }

    const sameCc = details.fragments.filter(
      (f) => (f.cc ?? 0) === clean.cc && Number.isFinite(f.start) && Number.isFinite(f.duration),
    );
    const matchIdx = this._findSeqMatchIndex(sameCc, clean);
    if (matchIdx === -1) return { adopted: false, deltaMs: 0 };

    const matchFrag = sameCc[matchIdx];
    const matchSegId = canonicalSegmentId(matchFrag);
    const matchKey = matchSegId ? `id:${matchSegId}` : `sn:${Math.round(matchFrag.sn ?? 0)}`;
    const existingStartMs =
      this.seqSegmentTimes.get(matchKey) ??
      (this.seqBaseEpochMs !== null ? this.seqBaseEpochMs + matchFrag.start * 1000 : null);
    const targetBase = clean.anchorMs - matchFrag.start * 1000;
    const deltaMs = existingStartMs !== null ? clean.anchorMs - existingStartMs : 0;
    this.pendingSeqAnchor = null;

    if (existingStartMs === null || Math.abs(deltaMs) > 4.0) {
      this._rebuildSeqTimelineFromAnchor(sameCc, matchIdx, clean.anchorMs);
      this.seqCc = clean.cc;
      this.seqBaseEpochMs = targetBase;
      return { adopted: true, deltaMs };
    }
    return { adopted: false, deltaMs };
  }

  _findSeqMatchIndex(sameCc, anchor) {
    if (anchor.segId) {
      const byId = sameCc.findIndex((f) => canonicalSegmentId(f) === anchor.segId);
      if (byId !== -1) return byId;
    }
    if (Number.isFinite(anchor.sn) && (anchor.sn > 0 || !anchor.segId)) {
      return sameCc.findIndex((f) => f.sn === anchor.sn);
    }
    return -1;
  }

  _rebuildSeqTimelineFromAnchor(sameCc, anchorIdx, anchorMs) {
    this.seqSegmentTimes.clear();
    const record = (f, tMs) => {
      const segId = canonicalSegmentId(f);
      if (segId) this.seqSegmentTimes.set(`id:${segId}`, tMs);
      if (Number.isFinite(f.sn) && f.sn > 0) this.seqSegmentTimes.set(`sn:${Math.round(f.sn)}`, tMs);
    };
    record(sameCc[anchorIdx], anchorMs);
    // Walk backwards accumulating real frag.duration
    let curMs = anchorMs;
    for (let i = anchorIdx - 1; i >= 0; i--) {
      curMs -= sameCc[i].duration * 1000;
      record(sameCc[i], curMs);
    }
    // Walk forwards accumulating real frag.duration
    curMs = anchorMs;
    for (let i = anchorIdx + 1; i < sameCc.length; i++) {
      curMs += sameCc[i - 1].duration * 1000;
      record(sameCc[i], curMs);
    }
  }

  _trimSeqSegmentMap() {
    while (this.seqSegmentTimes.size > 60) {
      const firstKey = this.seqSegmentTimes.keys().next().value;
      this.seqSegmentTimes.delete(firstKey);
    }
  }

  _getSeqPlayingDateMs(sameCc, curFrag, curCc, ct, serverNowMs) {
    this.active = false;
    this.anchorType = 'SEQ';
    this.lastVelocityMsPerSec = 0;
    this.lastSpreadMs = 0;
    this.lastMaxAdjJumpMs = 0;
    this.lastSampleCount = sameCc.length;

    const lastFrag = sameCc[sameCc.length - 1];
    const maxSn = Number.isFinite(lastFrag.sn) ? Math.round(lastFrag.sn) : 0;

    // Reset cleanly on #EXT-X-DISCONTINUITY (frag.cc change) or sequence rollback
    const rolledBack =
      this.seqLastMaxSn !== null && this.seqLastMaxSn > 0 && maxSn > 0 && maxSn < this.seqLastMaxSn;
    if (this.seqCc !== null && (curCc !== this.seqCc || rolledBack)) {
      this.seqBaseEpochMs = null;
      this.seqSegmentTimes.clear();
      this.seqCc = curCc;
      this.seqLastMaxSn = maxSn;
    } else {
      this.seqCc = curCc;
      if (maxSn > 0) this.seqLastMaxSn = maxSn;
    }

    // 1. Adopt pending room SEQ anchor if its segment is present in the playlist
    if (this.pendingSeqAnchor && this.pendingSeqAnchor.cc === curCc) {
      const matchIdx = this._findSeqMatchIndex(sameCc, this.pendingSeqAnchor);
      if (matchIdx !== -1) {
        const matchFrag = sameCc[matchIdx];
        const matchSegId = canonicalSegmentId(matchFrag);
        const matchKey = matchSegId ? `id:${matchSegId}` : `sn:${Math.round(matchFrag.sn ?? 0)}`;
        const existingStartMs =
          this.seqSegmentTimes.get(matchKey) ??
          (this.seqBaseEpochMs !== null ? this.seqBaseEpochMs + matchFrag.start * 1000 : null);
        const targetBase = this.pendingSeqAnchor.anchorMs - matchFrag.start * 1000;
        if (
          existingStartMs === null ||
          Math.abs(this.pendingSeqAnchor.anchorMs - existingStartMs) > 4.0
        ) {
          this._rebuildSeqTimelineFromAnchor(sameCc, matchIdx, this.pendingSeqAnchor.anchorMs);
          this.seqBaseEpochMs = targetBase;
        }
        this.pendingSeqAnchor = null;
      } else if (
        !this.pendingSeqAnchor.segId &&
        Number.isFinite(sameCc[0].sn) &&
        sameCc[0].sn > this.pendingSeqAnchor.sn
      ) {
        this.pendingSeqAnchor = null;
      }
    }

    // 2. If no anchor exists yet (first player in room), seed virtual timeline ending at serverNowMs
    if (this.seqBaseEpochMs === null) {
      if (!Number.isFinite(serverNowMs) || sameCc.length < 2) {
        return null;
      }
      const lastStartMs = serverNowMs - lastFrag.duration * 1000;
      this._rebuildSeqTimelineFromAnchor(sameCc, sameCc.length - 1, lastStartMs);
      const curIdx = sameCc.indexOf(curFrag);
      const curKey = canonicalSegmentId(curFrag)
        ? `id:${canonicalSegmentId(curFrag)}`
        : `sn:${Math.round(curFrag.sn ?? 0)}`;
      const curStartMs =
        this.seqSegmentTimes.get(curKey) ??
        lastStartMs -
          sameCc
            .slice(Math.max(0, curIdx), sameCc.length - 1)
            .reduce((s, f) => s + f.duration * 1000, 0);
      this.seqBaseEpochMs = curStartMs - curFrag.start * 1000;
    } else {
      // 3. Propagate accumulated real frag.duration onto newly arrived segments
      let knownIdx = -1;
      let knownStartMs = null;
      for (let i = 0; i < sameCc.length; i++) {
        const f = sameCc[i];
        const segId = canonicalSegmentId(f);
        const k1 = segId ? `id:${segId}` : null;
        const k2 = Number.isFinite(f.sn) && f.sn > 0 ? `sn:${Math.round(f.sn)}` : null;
        if (k1 && this.seqSegmentTimes.has(k1)) {
          knownIdx = i;
          knownStartMs = this.seqSegmentTimes.get(k1);
          break;
        }
        if (k2 && this.seqSegmentTimes.has(k2)) {
          knownIdx = i;
          knownStartMs = this.seqSegmentTimes.get(k2);
          break;
        }
      }
      if (knownIdx !== -1 && knownStartMs !== null) {
        let tBack = knownStartMs;
        for (let i = knownIdx - 1; i >= 0; i--) {
          tBack -= sameCc[i].duration * 1000;
          const f = sameCc[i];
          const segId = canonicalSegmentId(f);
          if (segId) this.seqSegmentTimes.set(`id:${segId}`, tBack);
          if (Number.isFinite(f.sn) && f.sn > 0) this.seqSegmentTimes.set(`sn:${Math.round(f.sn)}`, tBack);
        }
        let tFwd = knownStartMs;
        for (let i = knownIdx + 1; i < sameCc.length; i++) {
          tFwd += sameCc[i - 1].duration * 1000;
          const f = sameCc[i];
          const segId = canonicalSegmentId(f);
          if (segId) this.seqSegmentTimes.set(`id:${segId}`, tFwd);
          if (Number.isFinite(f.sn) && f.sn > 0) this.seqSegmentTimes.set(`sn:${Math.round(f.sn)}`, tFwd);
        }
        this._trimSeqSegmentMap();
        // Keep base pinned to the exact continuous PTS frame of curFrag
        const curSegId = canonicalSegmentId(curFrag);
        const curKey = curSegId ? `id:${curSegId}` : `sn:${Math.round(curFrag.sn ?? 0)}`;
        const curStartMs = this.seqSegmentTimes.get(curKey);
        if (Number.isFinite(curStartMs)) {
          this.seqBaseEpochMs = curStartMs - curFrag.start * 1000;
          return curStartMs + (ct - curFrag.start) * 1000;
        }
      }
    }

    return this.seqBaseEpochMs + ct * 1000;
  }

  /**
   * Window bounds helper that transparently supports both PDT and Option B SEQ timelines.
   */
  getWindowInfo(hls, audio) {
    const info = getHlsWindowInfo(hls, audio);
    if (
      info.windowStartMs === null &&
      this.anchorType === 'SEQ' &&
      this.seqBaseEpochMs !== null &&
      hls?.latestLevelDetails?.fragments?.length
    ) {
      const frags = hls.latestLevelDetails.fragments.filter(
        (f) => (f.cc ?? 0) === this.seqCc && Number.isFinite(f.start) && Number.isFinite(f.duration),
      );
      if (frags.length > 0) {
        const first = frags[0];
        const last = frags[frags.length - 1];
        const firstKey = canonicalSegmentId(first)
          ? `id:${canonicalSegmentId(first)}`
          : `sn:${Math.round(first.sn ?? 0)}`;
        const lastKey = canonicalSegmentId(last)
          ? `id:${canonicalSegmentId(last)}`
          : `sn:${Math.round(last.sn ?? 0)}`;
        info.windowStartMs =
          this.seqSegmentTimes.get(firstKey) ?? this.seqBaseEpochMs + first.start * 1000;
        const lastStart =
          this.seqSegmentTimes.get(lastKey) ?? this.seqBaseEpochMs + last.start * 1000;
        info.windowEndMs = lastStart + last.duration * 1000;
      }
    }
    return info;
  }

  /**
   * Export a browser-independent smoothed UTC start timestamp for a mature
   * already-demuxed segment in the active continuity sequence
   * (`{ cc, sn, smoothedStartMs, rewriteMode }`), so other browsers in the same
   * room can seed identical `activeEpochMs` on tick #1 without live-edge
   * demux race / livelock.
   */
  getCurrentAnchor(hls) {
    if (!this.active || this.activeEpochMs === null || this.lastCc === null) return null;
    const details = hls?.latestLevelDetails;
    if (!details || !Array.isArray(details.fragments) || details.fragments.length === 0) return null;
    const sameCc = [];
    for (let i = 0; i < details.fragments.length; i++) {
      const f = details.fragments[i];
      if (
        (f.cc ?? 0) === this.lastCc &&
        Number.isFinite(f.sn) &&
        Number.isFinite(f.start) &&
        Number.isFinite(f.programDateTime)
      ) {
        sameCc.push(f);
      }
    }
    if (sameCc.length === 0) return null;
    const requireDemuxed = hasAnyDemuxedPts(sameCc);
    let chosen = null;
    if (requireDemuxed) {
      // Prefer the currently playing demuxed fragment (guaranteed already demuxed on
      // every playing peer at the same targetLatencyMs, eliminating live-edge livelock!)
      if (this.lastPlayedSn !== null) {
        const played = sameCc.find((f) => f.sn === this.lastPlayedSn && Number.isFinite(f.startPTS));
        if (played) chosen = played;
      }
      if (!chosen) {
        const demuxed = sameCc.filter((f) => Number.isFinite(f.startPTS));
        if (demuxed.length > 0) {
          // Pick a mature demuxed segment (up to 2 behind live edge) rather than the newest
          chosen = demuxed[Math.max(0, demuxed.length - 3)];
        }
      }
    } else {
      chosen = sameCc[sameCc.length - 1];
    }
    if (!chosen) return null;
    return {
      cc: this.lastCc,
      sn: chosen.sn,
      smoothedStartMs: this.activeEpochMs + fragPtsSec(chosen) * 1000,
      rewriteMode: Boolean(this.pdtRewriteDetected),
    };
  }

  /**
   * Adopt a shared room PDT anchor (`{ cc, sn, smoothedStartMs, rewriteMode? }`) so staggered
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
      rewriteMode: Boolean(anchor.rewriteMode),
    };

    const details = hls?.latestLevelDetails;
    const sameCc =
      details && Array.isArray(details.fragments) && details.fragments.length > 0
        ? details.fragments.filter(
            (f) =>
              (f.cc ?? 0) === clean.cc &&
              Number.isFinite(f.programDateTime) &&
              Number.isFinite(f.start) &&
              Number.isFinite(f.duration),
          )
        : [];
    const requireDemuxed = sameCc.length > 0 && hasAnyDemuxedPts(sameCc);
    const matchFrag = sameCc.find((f) => f.sn === clean.sn);

    // Avoid anchor adoption livelock: if we already hold an in-window pendingAnchor for
    // the same continuity and the incoming newer anchor's segment isn't demuxed yet,
    // keep the earlier pendingAnchor so it can adopt as soon as it finishes demuxing.
    const incomingUndemuxed = requireDemuxed && (!matchFrag || !Number.isFinite(matchFrag.startPTS));
    const existingStillInWindow =
      this.pendingAnchor &&
      this.pendingAnchor.cc === clean.cc &&
      sameCc.some((f) => f.sn === this.pendingAnchor.sn);
    if (!incomingUndemuxed || !existingStillInWindow) {
      this.pendingAnchor = clean;
    }

    if (!this.active || sameCc.length < 3 || !matchFrag) {
      return { adopted: false, deltaMs: 0 };
    }

    // Wait until matchFrag is demuxed with exact 90 kHz PTS before adopting
    if (requireDemuxed && !Number.isFinite(matchFrag.startPTS)) {
      return { adopted: false, deltaMs: 0 };
    }

    const obsPool = requireDemuxed
      ? sameCc.filter((f) => Number.isFinite(f.startPTS))
      : sameCc;
    const obsSource = obsPool.length >= 3 ? obsPool : sameCc;
    const obsEpochMs = trimmedMean(obsSource.map((f) => f.programDateTime - fragPtsSec(f) * 1000));
    const targetEpochMs = clean.smoothedStartMs - fragPtsSec(matchFrag) * 1000;
    if (
      !Number.isFinite(targetEpochMs) ||
      Math.abs(targetEpochMs - obsEpochMs) > MAX_PDT_ANCHOR_SKEW_MS
    ) {
      if (this.pendingAnchor === clean) this.pendingAnchor = null;
      return { adopted: false, deltaMs: 0 };
    }

    if (clean.rewriteMode) {
      this.pdtRewriteDetected = true;
    }
    this.pendingAnchor = null;
    const prevEpoch = this.activeEpochMs;
    const deltaMs = prevEpoch !== null ? targetEpochMs - prevEpoch : 0;
    const resnapThresholdMs = this.config.anchorResnapThresholdMs ?? 25;
    if (prevEpoch === null || this.lastCc !== clean.cc || Math.abs(deltaMs) > resnapThresholdMs) {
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

  getPlayingDateMs(hls, audio, localMs = null, serverNowMs = null) {
    if (!audio || !Number.isFinite(audio.currentTime)) return null;

    if (!hls) {
      this.lastVelocityMsPerSec = 0;
      const nativeMs = getHlsPlayingDateMs(null, audio);
      this.anchorType = Number.isFinite(nativeMs) ? 'PDT' : 'NONE';
      return nativeMs;
    }

    const ct = audio.currentTime;
    const details = hls.latestLevelDetails;
    if (!details || !Array.isArray(details.fragments) || details.fragments.length === 0) {
      this.lastVelocityMsPerSec = 0;
      const fallback = getHlsPlayingDateMs(hls, audio);
      this.anchorType = Number.isFinite(fallback) ? 'PDT' : 'NONE';
      return fallback;
    }

    const curFrag = findPlayingFragment(details.fragments, ct);
    if (!curFrag) {
      // Check if this is a PDT-less stream (Option B: SEQ room-relative anchor fallback)
      const anyFrag = findPlayingFragmentAny(details.fragments, ct, false);
      if (anyFrag) {
        const curCc = anyFrag.cc ?? 0;
        const sameCcAny = details.fragments.filter(
          (f) => (f.cc ?? 0) === curCc && Number.isFinite(f.start) && Number.isFinite(f.duration),
        );
        const anyHasPdt = sameCcAny.some((f) => Number.isFinite(f.programDateTime));
        if (!anyHasPdt && sameCcAny.length > 0) {
          return this._getSeqPlayingDateMs(sameCcAny, anyFrag, curCc, ct, serverNowMs);
        }
      }
      // If we are already actively PTS-locked on a PDT stream and ct momentarily falls
      // outside the short sliding playlist window (e.g. back-buffered chunk on FIP's 28s
      // window or tiny PTS gap), stay on continuous PTS instead of jumping ±1000 ms to
      // raw unsmoothed hls.playingDate!
      if (
        this.active &&
        this.activeEpochMs !== null &&
        this.lastCc !== null &&
        details.fragments.some(
          (f) => (f.cc ?? 0) === this.lastCc && Number.isFinite(f.programDateTime),
        )
      ) {
        this.anchorType = 'PDT';
        this.lastVelocityMsPerSec = 0;
        return this.activeEpochMs + ct * 1000;
      }
      this.lastVelocityMsPerSec = 0;
      const fallback = getHlsPlayingDateMs(hls, audio);
      this.anchorType = Number.isFinite(fallback) ? 'PDT' : 'NONE';
      return fallback;
    }

    // Stream has valid #EXT-X-PROGRAM-DATE-TIME -> PDT mode (Option B SEQ stays dormant)
    this.anchorType = 'PDT';
    const curCc = curFrag.cc ?? 0;
    if (Number.isFinite(curFrag.sn)) {
      this.lastPlayedSn = curFrag.sn;
    }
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

    // Prefer demuxed fragments (exact startPTS) for epoch/spread stats when >= 3 exist
    // so undemuxed live-edge #EXTINF estimates never inject ±10–21 ms noise into obsEpochMs.
    const requireDemuxed = hasAnyDemuxedPts(sameCc);
    const demuxedSameCc = requireDemuxed
      ? sameCc.filter((f) => Number.isFinite(f.startPTS))
      : sameCc;
    const statsFrags = demuxedSameCc.length >= 3 ? demuxedSameCc : sameCc;

    const epochs = statsFrags.map((f) => f.programDateTime - fragPtsSec(f) * 1000);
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
    // Hash all segments' (sn, programDateTime) so mid-playlist PDT rewrites or hls.js
    // alignSliding swaps are always detected.
    const playlistSig = `${curCc}:${sameCc.map((f) => `${f.sn ?? f.start}=${f.programDateTime}`).join(',')}`;
    const playlistChanged = playlistSig !== this.lastPlaylistSig;
    this.lastPlaylistSig = playlistSig;

    // Reset rewrite tracking across genuine #EXT-X-DISCONTINUITY boundaries
    if (this.lastCc !== null && this.lastCc !== curCc) {
      this.pdtRewriteDetected = false;
      this.seenSnPdt.clear();
      this.lastCleanEpochMs = null;
    }

    // Detect packagers that rewrite already-published segments' PDT across refreshes
    // (e.g. Radio France FIP flipping integer-second PDTs ±1000 ms on alternate reloads).
    let rewroteThisRefresh = false;
    if (playlistChanged) {
      const rewriteThresh = cfg.rewriteJumpThresholdMs ?? 500;
      for (let i = 0; i < sameCc.length; i++) {
        const f = sameCc[i];
        if (!Number.isFinite(f.sn)) continue;
        const prevPdt = this.seenSnPdt.get(f.sn);
        if (prevPdt !== undefined && Math.abs(f.programDateTime - prevPdt) >= rewriteThresh) {
          this.pdtRewriteDetected = true;
          rewroteThisRefresh = true;
        }
        this.seenSnPdt.set(f.sn, f.programDateTime);
      }
      while (this.seenSnPdt.size > 32) {
        const oldestKey = this.seenSnPdt.keys().next().value;
        this.seenSnPdt.delete(oldestKey);
      }
    }

    let obsEpochMs = null;
    const hasMatchingPendingAnchor = Boolean(
      this.pendingAnchor &&
        this.pendingAnchor.cc === curCc &&
        sameCc.some(
          (f) =>
            f.sn === this.pendingAnchor.sn &&
            (!requireDemuxed || Number.isFinite(f.startPTS)),
        ),
    );

    // Auto-engage when the stream exhibits within-playlist PDT jitter, rewrites
    // already-published segment PDTs across refreshes, OR the room already has a
    // valid smoothed pdtAnchor (so late joiners on FIP lock immediately on tick #1!).
    if (!this.active) {
      if (
        spreadMs > cfg.engageSpreadMs ||
        maxAdjJumpMs > cfg.engageAdjJumpMs ||
        this.pdtRewriteDetected ||
        hasMatchingPendingAnchor
      ) {
        obsEpochMs = trimmedMean(epochs);
        this.active = true;
        this.cleanStreak = 0;
        this.lastCc = curCc;
        // When engaging because a clean playlist suddenly flipped ±1000 ms across a refresh,
        // preserve the pre-flip epoch so playback doesn't suffer a 1-second coarse seek!
        let seedEpochMs =
          rewroteThisRefresh &&
          this.lastCleanEpochMs !== null &&
          Math.abs(obsEpochMs - this.lastCleanEpochMs) <= MAX_PDT_ANCHOR_SKEW_MS
            ? this.lastCleanEpochMs
            : obsEpochMs;
        if (this.pendingAnchor && this.pendingAnchor.cc === curCc) {
          const matchFrag = sameCc.find((f) => f.sn === this.pendingAnchor.sn);
          if (matchFrag) {
            if (!requireDemuxed || Number.isFinite(matchFrag.startPTS)) {
              const candidate = this.pendingAnchor.smoothedStartMs - fragPtsSec(matchFrag) * 1000;
              if (
                Number.isFinite(candidate) &&
                Math.abs(candidate - obsEpochMs) <= MAX_PDT_ANCHOR_SKEW_MS
              ) {
                seedEpochMs = candidate;
                if (this.pendingAnchor.rewriteMode) {
                  this.pdtRewriteDetected = true;
                }
              }
              this.pendingAnchor = null;
            }
          } else if (Number.isFinite(sameCc[0].sn) && sameCc[0].sn > this.pendingAnchor.sn) {
            this.pendingAnchor = null;
          }
        }
        this.activeEpochMs = seedEpochMs;
        this.lastUpdateLocalMs = localMs;
        this.lastVelocityMsPerSec = 0;
      } else {
        this.lastCleanEpochMs = trimmedMean(epochs);
        this.lastCc = curCc;
        this.lastVelocityMsPerSec = 0;
        return curFrag.programDateTime + (ct - curFrag.start) * 1000;
      }
    } else if (
      !this.pdtRewriteDetected &&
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

    // Apply any pending shared room anchor once its segment is demuxed in the playlist
    const resnapThresholdMs = cfg.anchorResnapThresholdMs ?? 25;
    if (this.pendingAnchor && this.pendingAnchor.cc === curCc) {
      const matchFrag = sameCc.find((f) => f.sn === this.pendingAnchor.sn);
      if (matchFrag) {
        if (!requireDemuxed || Number.isFinite(matchFrag.startPTS)) {
          const candidate = this.pendingAnchor.smoothedStartMs - fragPtsSec(matchFrag) * 1000;
          if (
            Number.isFinite(candidate) &&
            Math.abs(candidate - obsEpochMs) <= MAX_PDT_ANCHOR_SKEW_MS
          ) {
            if (this.pendingAnchor.rewriteMode) {
              this.pdtRewriteDetected = true;
            }
            if (
              this.activeEpochMs === null ||
              this.lastCc !== curCc ||
              Math.abs(candidate - this.activeEpochMs) > resnapThresholdMs
            ) {
              this.activeEpochMs = candidate;
              this.lastCc = curCc;
              this.lastUpdateLocalMs = localMs;
              this.lastVelocityMsPerSec = 0;
            }
          }
          this.pendingAnchor = null;
        }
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
      const effectiveTauSec = this.pdtRewriteDetected
        ? Math.max(cfg.tauSec, cfg.rewriteTauSec ?? 3600)
        : cfg.tauSec;
      const hasTime = Number.isFinite(localMs) && Number.isFinite(this.lastUpdateLocalMs);
      const dtSec = hasTime ? Math.max(0, Math.min(10, (localMs - this.lastUpdateLocalMs) / 1000)) : 0;
      if (Number.isFinite(localMs)) {
        this.lastUpdateLocalMs = localMs;
      }
      if (dtSec > 0) {
        const alpha = 1 - Math.exp(-dtSec / effectiveTauSec);
        const step = alpha * (obsEpochMs - this.activeEpochMs);
        this.activeEpochMs += step;
        this.lastVelocityMsPerSec = step / dtSec;
      } else if (playlistChanged && !hasTime) {
        // Fallback when caller doesn't supply localMs (~4s segment cadence)
        const dtFallback = 4;
        const alpha = 1 - Math.exp(-dtFallback / effectiveTauSec);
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
