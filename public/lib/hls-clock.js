/**
 * Extracts exact floating-point stream program time (UTC ms) from either:
 *   1. hls.js (preferred — interpolates fragment.programDateTime + audio.currentTime - fragment.start,
 *      with fallback to hls.playingDate)
 *   2. Safari native HLS (audio.getStartDate().getTime() + audio.currentTime * 1000)
 *
 * Also inspects the live playlist window bounds so we can verify whether a
 * target latency falls safely inside the stream's available DVR/sliding window.
 */

export function getHlsPlayingDateMs(hls, audio) {
  if (!audio || !Number.isFinite(audio.currentTime)) return null;

  if (hls) {
    const ct = audio.currentTime;
    const details = hls.latestLevelDetails;
    if (details && Array.isArray(details.fragments) && details.fragments.length > 0) {
      // Exact containment first so we never jump early to the next segment's PDT anchor
      for (let i = details.fragments.length - 1; i >= 0; i--) {
        const frag = details.fragments[i];
        if (
          Number.isFinite(frag.programDateTime) &&
          Number.isFinite(frag.start) &&
          Number.isFinite(frag.duration) &&
          ct >= frag.start &&
          ct < frag.start + frag.duration
        ) {
          return frag.programDateTime + (ct - frag.start) * 1000;
        }
      }
      // Boundary tolerance fallback
      for (let i = details.fragments.length - 1; i >= 0; i--) {
        const frag = details.fragments[i];
        if (
          Number.isFinite(frag.programDateTime) &&
          Number.isFinite(frag.start) &&
          Number.isFinite(frag.duration) &&
          ct >= frag.start - 0.05 &&
          ct <= frag.start + frag.duration + 0.25
        ) {
          return frag.programDateTime + (ct - frag.start) * 1000;
        }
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
