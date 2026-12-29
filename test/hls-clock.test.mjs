import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StreamEpochEstimator,
  getHlsPlayingDateMs,
  getHlsWindowInfo,
  setPreservesPitch,
} from '../public/lib/hls-clock.js';
import { SyncPLL } from '../public/lib/sync-pll.js';

function makeRange(start, end) {
  return {
    length: 1,
    start: () => start,
    end: () => end,
  };
}

test('getHlsPlayingDateMs prefers exact fragment containment, then boundary fallback, then playingDate', () => {
  const basePdt = 1_766_900_000_000;
  const hls = {
    latestLevelDetails: {
      targetduration: 4,
      fragments: [
        { start: 10.0, duration: 4.0, programDateTime: basePdt },
        { start: 14.0, duration: 4.0, programDateTime: basePdt + 4000 },
      ],
    },
    playingDate: new Date(basePdt + 9999),
  };

  // Exact containment inside fragment 1
  assert.equal(getHlsPlayingDateMs(hls, { currentTime: 11.25 }), basePdt + 1250);
  // Exact boundary start of fragment 2 (must pick fragment 2, not fragment 1)
  assert.equal(getHlsPlayingDateMs(hls, { currentTime: 14.0 }), basePdt + 4000);
  // Boundary tolerance slightly past fragment 2 end (+0.1s)
  assert.equal(getHlsPlayingDateMs(hls, { currentTime: 18.1 }), basePdt + 8100);
  // Far outside fragment list -> falls back to hls.playingDate
  assert.equal(getHlsPlayingDateMs(hls, { currentTime: 50.0 }), basePdt + 9999);
  // Invalid inputs return null
  assert.equal(getHlsPlayingDateMs(null, null), null);
  assert.equal(getHlsPlayingDateMs(hls, { currentTime: NaN }), null);
});

test('getHlsPlayingDateMs and getHlsWindowInfo support Safari Native HLS getStartDate()', () => {
  const startMs = 1_766_900_000_000;
  const audio = {
    currentTime: 25.5,
    seekable: makeRange(10, 40),
    buffered: makeRange(20, 32.5),
    getStartDate: () => new Date(startMs),
  };

  assert.equal(getHlsPlayingDateMs(null, audio), startMs + 25_500);

  const win = getHlsWindowInfo(null, audio);
  assert.equal(win.windowStartMs, startMs + 10_000);
  assert.equal(win.windowEndMs, startMs + 40_000);
  assert.equal(win.seekableStartSec, 10);
  assert.equal(win.seekableEndSec, 40);
  assert.equal(win.bufferedAheadSec, 7.0);
});

test('getHlsWindowInfo reads hls.js fragment bounds and buffered headroom', () => {
  const basePdt = 1_766_900_000_000;
  const hls = {
    latestLevelDetails: {
      targetduration: 4,
      fragments: [
        { start: 0, duration: 4, programDateTime: basePdt },
        { start: 4, duration: 4, programDateTime: basePdt + 4000 },
        { start: 8, duration: 4, programDateTime: basePdt + 8000 },
      ],
    },
  };
  const audio = {
    currentTime: 5.0,
    seekable: makeRange(0, 12),
    buffered: makeRange(0, 11.5),
  };

  const win = getHlsWindowInfo(hls, audio);
  assert.equal(win.segmentCount, 3);
  assert.equal(win.targetDurationSec, 4);
  assert.equal(win.windowStartMs, basePdt);
  assert.equal(win.windowEndMs, basePdt + 12_000);
  assert.equal(win.bufferedAheadSec, 6.5);
});

test('setPreservesPitch sets all vendor-prefixed properties safely', () => {
  const el = { preservesPitch: true, webkitPreservesPitch: true, mozPreservesPitch: true };
  setPreservesPitch(el, false);
  assert.equal(el.preservesPitch, false);
  assert.equal(el.webkitPreservesPitch, false);
  assert.equal(el.mozPreservesPitch, false);
  // Null-safe
  assert.doesNotThrow(() => setPreservesPitch(null, true));
});

/**
 * Helper: build a sliding 10-segment hls.js playlist at global segment index `headSn`,
 * with per-browser local timeline shift `localStartOffsetSec` and per-segment PDT noise.
 */
function makeSlidingPlaylist({
  baseEpochMs,
  headSn,
  localStartOffsetSec = 0,
  noiseFn = () => 0,
  ccFn = () => 0,
}) {
  const fragments = [];
  for (let sn = headSn - 9; sn <= headSn; sn++) {
    const trueStartSec = sn * 4;
    const localStartSec = trueStartSec - localStartOffsetSec;
    fragments.push({
      sn,
      cc: ccFn(sn),
      start: localStartSec,
      duration: 4,
      programDateTime: baseEpochMs + trueStartSec * 1000 + noiseFn(sn),
    });
  }
  return { latestLevelDetails: { targetduration: 4, fragments } };
}

test('StreamEpochEstimator stays completely OFF (exact passthrough) on clean monotonic-PDT streams', () => {
  const est = new StreamEpochEstimator();
  const baseEpochMs = 1_766_900_000_000;
  // Clean stream: < 1 ms rounding jitter (like FFmpeg -hls_flags program_date_time)
  const hls = makeSlidingPlaylist({
    baseEpochMs,
    headSn: 100,
    noiseFn: (sn) => (sn % 2 === 0 ? 0.4 : -0.4),
  });

  const ct = 95 * 4 + 1.25;
  const pdt = est.getPlayingDateMs(hls, { currentTime: ct }, 1000);
  const exact = getHlsPlayingDateMs(hls, { currentTime: ct });

  assert.equal(est.getStatus().active, false, 'must stay OFF on clean monotonic PDT stream');
  assert.equal(pdt, exact, 'must return exact passthrough playingDateMs on clean stream');
});

test('StreamEpochEstimator auto-engages on noisy wall-clock PDT and auto-disengages once clean again', () => {
  const est = new StreamEpochEstimator();
  const baseEpochMs = 1_766_900_000_000;
  // Exact real-world PDT jitter pattern observed on stream.daz.radio BMIR archive
  const realNoise = [0, -54, -200, -315, -342, -15, -153, -235, 20, -64];

  // 1. Clean stream initially -> OFF
  let hls = makeSlidingPlaylist({ baseEpochMs, headSn: 100, noiseFn: () => 0 });
  est.getPlayingDateMs(hls, { currentTime: 96 * 4 + 1.0 }, 0);
  assert.equal(est.getStatus().active, false);

  // 2. Packager starts emitting ±340 ms wall-clock PDT noise -> auto-engages immediately
  hls = makeSlidingPlaylist({
    baseEpochMs,
    headSn: 101,
    noiseFn: (sn) => realNoise[sn % realNoise.length],
  });
  est.getPlayingDateMs(hls, { currentTime: 97 * 4 + 1.0 }, 4000);
  assert.equal(est.getStatus().active, true);
  assert.ok(est.getStatus().spreadMs > 300);

  // 3. Stream returns to clean monotonic PDT -> disengages after 2 clean playlist updates
  hls = makeSlidingPlaylist({ baseEpochMs, headSn: 102, noiseFn: () => 0 });
  est.getPlayingDateMs(hls, { currentTime: 98 * 4 + 1.0 }, 8000);
  assert.equal(est.getStatus().active, true, 'requires 2 clean playlist updates before disengaging');

  hls = makeSlidingPlaylist({ baseEpochMs, headSn: 103, noiseFn: () => 0 });
  est.getPlayingDateMs(hls, { currentTime: 99 * 4 + 1.0 }, 12000);
  assert.equal(est.getStatus().active, false, 'should disengage cleanly back to passthrough');
});

test('StreamEpochEstimator + SyncPLL eliminates ±350 ms square-wave jumps and keeps 2 browsers locked < 3 ms', () => {
  const baseEpochMs = 1_766_900_000_000;
  const targetLatencyMs = 16000;
  // Real wall-clock PDT noise pattern with ±350 ms adjacent jumps every 4s
  const noisePattern = [0, -54, -200, -315, -342, -15, -153, -235, 20, -64, 15, -180, -290, 10, -95];
  const noiseFn = (sn) => noisePattern[((sn % noisePattern.length) + noisePattern.length) % noisePattern.length];

  // Device A joined early (localStartOffsetSec = 0); Device B joins 120s later (different ct origin!)
  const estA = new StreamEpochEstimator();
  const estB = new StreamEpochEstimator();
  const pllA = new SyncPLL({ targetLatencyMs });
  const pllB = new SyncPLL({ targetLatencyMs });

  let trueStreamSecA = 100 * 4;
  let trueStreamSecB = 100 * 4;
  let rateA = 1.0;
  let rateB = 1.0;
  let maxErrA = 0;
  let maxSpreadAfterConverge = 0;

  // Simulate 320 seconds at 100 ms steps; Device B joins cold at t = 120s
  for (let tMs = 0; tMs <= 320_000; tMs += 100) {
    const serverNowMs = baseEpochMs + 100 * 4000 + targetLatencyMs + tMs;
    const headSn = Math.floor((serverNowMs - baseEpochMs) / 4000);

    // Device A runs the entire 320s
    const hlsA = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 0, noiseFn });
    const pdtA = estA.getPlayingDateMs(hlsA, { currentTime: trueStreamSecA }, tMs);
    const resA = pllA.step({ localMs: tMs, serverNowMs, playingDateMs: pdtA });
    rateA = resA.playbackRate;
    trueStreamSecA += 0.1 * rateA;
    if (tMs >= 20_000) {
      maxErrA = Math.max(maxErrA, Math.abs(resA.filteredErrMs));
    }

    // Device B joins cold at t = 120s with a completely different local currentTime origin (offset 480s)
    if (tMs === 120_000) {
      trueStreamSecB = trueStreamSecA + 0.04; // starts 40 ms off from Device A
    }
    if (tMs >= 120_000) {
      const hlsB = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 480, noiseFn });
      const localCtB = trueStreamSecB - 480;
      const pdtB = estB.getPlayingDateMs(hlsB, { currentTime: localCtB }, tMs);
      const resB = pllB.step({ localMs: tMs, serverNowMs, playingDateMs: pdtB });
      rateB = resB.playbackRate;
      trueStreamSecB += 0.1 * rateB;

      // After ~3 * tau convergence window, measure ACTUAL acoustic spread between speakers!
      if (tMs >= 300_000) {
        const acousticSpreadMs = Math.abs(trueStreamSecA - trueStreamSecB) * 1000;
        maxSpreadAfterConverge = Math.max(maxSpreadAfterConverge, acousticSpreadMs);
      }
    }
  }

  assert.equal(estA.getStatus().active, true);
  assert.equal(estB.getStatus().active, true);
  assert.equal(pllA.seekCount, 0, 'noisy PDT must never trigger coarse seeks');
  assert.ok(maxErrA < 6.0, `Device A filteredErrMs exceeded lock band despite smoothing: ${maxErrA.toFixed(2)} ms`);
  assert.ok(
    maxSpreadAfterConverge < 3.0,
    `Two browsers joining 2 min apart failed to converge < 3 ms on noisy stream: ${maxSpreadAfterConverge.toFixed(2)} ms`,
  );
});

test('StreamEpochEstimator resets cleanly across #EXT-X-DISCONTINUITY (frag.cc change) and passes through Native HLS', () => {
  const est = new StreamEpochEstimator();
  const baseEpochMs = 1_766_900_000_000;

  // Noisy cc=0 stream
  const hls0 = makeSlidingPlaylist({
    baseEpochMs,
    headSn: 100,
    noiseFn: (sn) => (sn % 2 === 0 ? 100 : -100),
    ccFn: () => 0,
  });
  const p0 = est.getPlayingDateMs(hls0, { currentTime: 96 * 4 + 1 }, 0);
  assert.equal(est.getStatus().active, true);
  assert.ok(Math.abs(p0 - (baseEpochMs + (96 * 4 + 1) * 1000)) < 150);

  // Genuine #EXT-X-DISCONTINUITY (cc=1) shifts epoch by +10 seconds
  const hls1 = makeSlidingPlaylist({
    baseEpochMs: baseEpochMs + 10_000,
    headSn: 105,
    noiseFn: (sn) => (sn % 2 === 0 ? 80 : -80),
    ccFn: () => 1,
  });
  const p1 = est.getPlayingDateMs(hls1, { currentTime: 101 * 4 + 1 }, 4000);
  // Must snap to the new +10s epoch immediately (not lag 30s behind!)
  assert.ok(
    Math.abs(p1 - (baseEpochMs + 10_000 + (101 * 4 + 1) * 1000)) < 120,
    `expected immediate discontinuity snap, got offset ${p1 - (baseEpochMs + 10_000 + (101 * 4 + 1) * 1000)} ms`,
  );

  // Native Safari HLS passthrough
  const nativeDate = est.getPlayingDateMs(null, {
    currentTime: 5.5,
    getStartDate: () => new Date(baseEpochMs),
  });
  assert.equal(nativeDate, baseEpochMs + 5500);
});

test('StreamEpochEstimator velocity feed-forward eliminates ±13 ms common-mode lag and driftPpm windup on ±270 ms wandering PDT waves', () => {
  // Simulates live BMIR archive pattern: ±200 ms per-segment jitter riding on top of a
  // slow ±270 ms wave (period ~120s). Without feed-forward, all devices sit at ±13 ms
  // SLEWING and wind up driftPpm by ±150 ppm. With feed-forward + 1.2 ms/s slew cap,
  // devices stay LOCKED inside ±6 ms 95%+ of the time with minimal driftPpm swing.
  const baseEpochMs = 1_766_900_000_000;
  const estA = new StreamEpochEstimator();
  const estB = new StreamEpochEstimator();
  const pllA = new SyncPLL({ targetLatencyMs: 16000 });
  const pllB = new SyncPLL({ targetLatencyMs: 16000 });

  const noiseFn = (sn) => {
    const slowWave = 250 * Math.sin((sn * 4 * 2 * Math.PI) / 120);
    const segJitter = ((sn * 113) % 7 - 3) * 65; // ±195 ms per-segment scatter
    return slowWave + segJitter;
  };

  let trueStreamSecA = 800.0;
  let trueStreamSecB = 800.0;
  let maxErrA = 0;
  let minDriftA = Infinity;
  let maxDriftA = -Infinity;
  let maxVelA = 0;
  let lockedTicksA = 0;
  let measuredTicksA = 0;
  let maxSpreadAfterConverge = 0;

  for (let tMs = 0; tMs <= 400_000; tMs += 100) {
    const serverNowMs = baseEpochMs + 816_000 + tMs;
    const headSn = Math.floor((816 + tMs / 1000) / 4);

    const hlsA = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 0, noiseFn });
    const pdtA = estA.getPlayingDateMs(hlsA, { currentTime: trueStreamSecA }, tMs);
    const stA = estA.getStatus();
    const resA = pllA.step({
      localMs: tMs,
      serverNowMs,
      playingDateMs: pdtA,
      feedForwardRate: stA.active ? -stA.velocityMsPerSec / 1000 : 0,
    });
    trueStreamSecA += 0.1 * resA.playbackRate;

    if (tMs >= 30_000) {
      measuredTicksA += 1;
      if (resA.state === 'LOCKED') lockedTicksA += 1;
      maxErrA = Math.max(maxErrA, Math.abs(resA.filteredErrMs));
      minDriftA = Math.min(minDriftA, resA.driftPpm);
      maxDriftA = Math.max(maxDriftA, resA.driftPpm);
      maxVelA = Math.max(maxVelA, Math.abs(stA.velocityMsPerSec));
    }

    // Device B joins 2 minutes late with different currentTime origin
    if (tMs === 120_000) {
      trueStreamSecB = trueStreamSecA + 0.03;
    }
    if (tMs >= 120_000) {
      const hlsB = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 480, noiseFn });
      const pdtB = estB.getPlayingDateMs(hlsB, { currentTime: trueStreamSecB - 480 }, tMs);
      const stB = estB.getStatus();
      const resB = pllB.step({
        localMs: tMs,
        serverNowMs,
        playingDateMs: pdtB,
        feedForwardRate: stB.active ? -stB.velocityMsPerSec / 1000 : 0,
      });
      trueStreamSecB += 0.1 * resB.playbackRate;
      if (tMs >= 380_000) {
        maxSpreadAfterConverge = Math.max(
          maxSpreadAfterConverge,
          Math.abs(trueStreamSecA - trueStreamSecB) * 1000,
        );
      }
    }
  }

  const lockedPct = (lockedTicksA / measuredTicksA) * 100;
  const driftSwingPpm = maxDriftA - minDriftA;
  assert.equal(pllA.seekCount, 0);
  assert.ok(maxVelA > 0.5 && maxVelA < 5.0, `expected smooth non-zero epoch velocity, got ${maxVelA.toFixed(3)} ms/s`);
  assert.ok(lockedPct >= 99, `expected >=99% LOCKED with feed-forward, got ${lockedPct.toFixed(1)}%`);
  assert.ok(maxErrA < 3.0, `expected max |filteredErrMs| < 3 ms, got ${maxErrA.toFixed(2)} ms`);
  assert.ok(driftSwingPpm < 50, `expected driftPpm swing < 50 ppm across 5.5 min waves, got ${driftSwingPpm.toFixed(1)} ppm`);
  assert.ok(
    Math.abs(pllA.integralRate * 1e6) < 15,
    `expected steady-state driftPpm to settle near 0 ppm crystal, got ${(pllA.integralRate * 1e6).toFixed(1)} ppm`,
  );
  assert.ok(
    maxSpreadAfterConverge < 3.0,
    `expected 2-browser spread < 3 ms after converge, got ${maxSpreadAfterConverge.toFixed(2)} ms`,
  );
});

test('StreamEpochEstimator shared room pdtAnchor eliminates staggered-reload slapback echo immediately (< 2 ms in 10s)', () => {
  const baseEpochMs = 1_766_900_000_000;
  const estA = new StreamEpochEstimator();
  const estB = new StreamEpochEstimator();
  const estC = new StreamEpochEstimator();
  const pllA = new SyncPLL({ targetLatencyMs: 20000 });
  const pllB = new SyncPLL({ targetLatencyMs: 20000 });
  const pllC = new SyncPLL({ targetLatencyMs: 20000 });

  // Strong ±250 ms slow wave + ±180 ms segment jitter (staggered reloads normally start ~180 ms apart!)
  const noiseFn = (sn) => 250 * Math.sin((sn * 4 * 2 * Math.PI) / 120) + ((sn * 113) % 7 - 3) * 60;

  let sA = 800.0;
  let sB = 800.0;
  let sC = 800.0;
  let spreadBAt10s = Infinity;
  let spreadCAt15s = Infinity;
  let spreadBAt25s = Infinity;
  let spreadCAt25s = Infinity;

  for (let tMs = 0; tMs <= 90_000; tMs += 100) {
    const serverNowMs = baseEpochMs + 820_000 + tMs;
    const headSn = Math.floor((820 + tMs / 1000) / 4);

    const sABeforeStep = sA;
    const hlsA = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 0, noiseFn });
    const pdtA = estA.getPlayingDateMs(hlsA, { currentTime: sA }, tMs);
    const stA = estA.getStatus();
    const resA = pllA.step({
      localMs: tMs,
      serverNowMs,
      playingDateMs: pdtA,
      feedForwardRate: stA.active ? -stA.velocityMsPerSec / 1000 : 0,
    });
    sA += 0.1 * resA.playbackRate;

    // Device B joins cold at t = 60s (worst-case wave divergence) WITH Device A's shared room pdtAnchor
    if (tMs === 60_000) {
      const anchor = estA.getCurrentAnchor(hlsA);
      assert.ok(anchor && Number.isFinite(anchor.sn) && Number.isFinite(anchor.smoothedStartMs));
      // Pending anchor stored before B's first tick
      estB.applyExternalAnchor(anchor);
      sB = sABeforeStep + 0.04; // starts 40 ms off from A at t = 60s
      // Device C joins at t = 60s WITHOUT anchor first (simulates simultaneous reload race!)
      sC = sABeforeStep + 0.04;
    }

    if (tMs >= 60_000) {
      const hlsB = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 480, noiseFn });
      const pdtB = estB.getPlayingDateMs(hlsB, { currentTime: sB - 480 }, tMs);
      if (tMs === 60_000) {
        // On tick #1, B's smoothed epoch matches A's to sub-millisecond!
        const expectedAtB = pdtA + (sB - sABeforeStep) * 1000;
        assert.ok(
          Math.abs(pdtB - expectedAtB) < 0.1,
          `expected tick #1 epoch agreement < 0.1 ms, got ${(pdtB - expectedAtB).toFixed(2)} ms`,
        );
      }
      const stB = estB.getStatus();
      const resB = pllB.step({
        localMs: tMs,
        serverNowMs,
        playingDateMs: pdtB,
        feedForwardRate: stB.active ? -stB.velocityMsPerSec / 1000 : 0,
      });
      sB += 0.1 * resB.playbackRate;

      // Device C starts without anchor, then adopts Device A's anchor 2s later over SSE
      const hlsC = makeSlidingPlaylist({ baseEpochMs, headSn, localStartOffsetSec: 240, noiseFn });
      if (tMs === 62_000) {
        // Poisoned anchor (>5s off) MUST be rejected
        const bad = estC.applyExternalAnchor(
          { cc: 0, sn: headSn, smoothedStartMs: serverNowMs + 60_000 },
          hlsC,
          tMs,
        );
        assert.equal(bad.adopted, false);
        // Valid room anchor adopted immediately!
        const good = estC.applyExternalAnchor(estA.getCurrentAnchor(hlsA), hlsC, tMs);
        assert.equal(good.adopted, true);
      }
      const pdtC = estC.getPlayingDateMs(hlsC, { currentTime: sC - 240 }, tMs);
      const stC = estC.getStatus();
      const resC = pllC.step({
        localMs: tMs,
        serverNowMs,
        playingDateMs: pdtC,
        feedForwardRate: stC.active ? -stC.velocityMsPerSec / 1000 : 0,
      });
      sC += 0.1 * resC.playbackRate;

      if (tMs === 70_000) {
        spreadBAt10s = Math.abs(sA - sB) * 1000;
      }
      if (tMs === 75_000) {
        spreadCAt15s = Math.abs(sA - sC) * 1000;
      }
      if (tMs === 85_000) {
        spreadBAt25s = Math.abs(sA - sB) * 1000;
        spreadCAt25s = Math.abs(sA - sC) * 1000;
      }
    }
  }

  assert.ok(
    spreadBAt10s < 3.0,
    `Device B with room pdtAnchor should lock < 3 ms within 10s (not 4 min!), got ${spreadBAt10s.toFixed(2)} ms`,
  );
  assert.ok(
    spreadCAt15s < 4.0,
    `Device C adopting room pdtAnchor mid-session should lock < 4 ms within 13s, got ${spreadCAt15s.toFixed(2)} ms`,
  );
  assert.ok(
    spreadBAt25s < 1.5 && spreadCAt25s < 1.5,
    `Both B (${spreadBAt25s.toFixed(2)} ms) and C (${spreadCAt25s.toFixed(2)} ms) should settle < 1.5 ms within 25s`,
  );
});
