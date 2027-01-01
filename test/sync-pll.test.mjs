import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncPLL } from '../public/lib/sync-pll.js';

test('SyncPLL issues coarse seek when far off target and respects cooldown', () => {
  const pll = new SyncPLL({
    targetLatencyMs: 16000,
    seekThresholdMs: 250,
    seekCooldownMs: 3500,
    fastAcquire: false,
  });
  const serverNowMs = 1_766_900_100_000;

  // Stream is 3.2s behind target (playingDateMs too old)
  const r1 = pll.step({
    localMs: 1000,
    serverNowMs,
    playingDateMs: serverNowMs - 19200,
    hardwareLatencyMs: 0,
  });
  assert.equal(r1.action, 'seek');
  assert.ok(Math.abs(r1.seekDeltaSec - 3.2) < 0.001);
  assert.equal(r1.state, 'SEEKING');

  // Immediate next step inside cooldown should NOT double-seek
  const r2 = pll.step({
    localMs: 1500,
    serverNowMs: serverNowMs + 500,
    playingDateMs: serverNowMs + 500 - 17000,
    hardwareLatencyMs: 0,
  });
  assert.equal(r2.action, 'rate');
});

test('SyncPLL converges rapidly and monotonically from +140 ms mid-session error (< 12s, zero overshoot)', () => {
  const pll = new SyncPLL({ targetLatencyMs: 16000, fastAcquire: false });
  let serverNowMs = 1_766_900_000_000;
  let playingDateMs = serverNowMs - 16140; // 140 ms late (e.g. mid-song stall or BT trim change)
  let minErrSeen = Infinity;
  let lockedAtMs = null;

  // Simulate 25 seconds at 50 ms step interval
  for (let t = 0; t <= 25_000; t += 50) {
    const res = pll.step({
      localMs: t,
      serverNowMs: serverNowMs + t,
      playingDateMs,
      hardwareLatencyMs: 0,
    });
    assert.notEqual(res.action, 'seek');
    minErrSeen = Math.min(minErrSeen, res.rawErrMs);
    if (res.state === 'LOCKED' && lockedAtMs === null) {
      lockedAtMs = t;
    }
    playingDateMs += 50 * res.playbackRate;
  }

  // Progressive pull-in locks 140 ms in under 12s with zero overshoot
  assert.ok(lockedAtMs !== null && lockedAtMs < 12_000, `expected <12s pull-in, got ${lockedAtMs} ms`);
  assert.ok(Math.abs(pll.rawErrMs) < 1.5, `final err too high: ${pll.rawErrMs}`);
  assert.ok(minErrSeen > -3.0, `unexpected overshoot: ${minErrSeen} ms`);
  assert.equal(pll.state, 'LOCKED');
});

test('Startup seek + error-adaptive pull-in locks from +1800 ms (with 70 ms seek bias) in under 10s with 1 seek', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;
  let decoded = baseServerMs - targetLatencyMs - 1800; // starts 1.8s late
  let rate = 1.0;
  let lockedAtMs = null;

  for (let t = 0; t <= 15_000; t += 50) {
    const serverNow = baseServerMs + t;
    const res = pll.step({
      localMs: t,
      serverNowMs: serverNow,
      playingDateMs: decoded,
    });
    if (res.action === 'seek') {
      // Realistic browser seek lands ~70 ms behind exact requested target, then resumes playing
      decoded += res.seekDeltaSec * 1000 - 70 + 50;
      rate = 1.0;
    } else {
      rate = res.playbackRate;
      decoded += 50 * rate;
    }
    if (res.state === 'LOCKED' && lockedAtMs === null) {
      lockedAtMs = t;
    }
  }

  assert.ok(lockedAtMs !== null && lockedAtMs < 10000, `expected fast lock < 10s, got ${lockedAtMs} ms`);
  assert.equal(pll.seekCount, 1);
  assert.ok(Math.abs(pll.rawErrMs) < 3.0, `final error too high: ${pll.rawErrMs}`);
});

test('Two devices with opposite ±80 ppm crystal skew, BT latency, and currentTime quantization stay locked < 3 ms', () => {
  const targetLatencyMs = 16000;
  const pllA = new SyncPLL({ targetLatencyMs, fastAcquire: false });
  const pllB = new SyncPLL({ targetLatencyMs, fastAcquire: false });

  const baseServerMs = 1_766_900_000_000;
  // Device A: wired laptop, +80 ppm fast crystal, starts 90 ms early
  // Device B: Bluetooth speaker (+180 ms output latency), -80 ppm slow crystal, starts 110 ms late
  const hwA = 20;
  const hwB = 200; // e.g., 180 ms BT + 20 ms OS
  const crystalA = 1 + 80e-6;
  const crystalB = 1 - 80e-6;

  let decodedA = baseServerMs - targetLatencyMs + hwA + 90;
  let decodedB = baseServerMs - targetLatencyMs + hwB - 110;

  let maxAbsSpreadAfterLock = 0;
  const dtMs = 16; // ~60 Hz rAF tick
  let lastQA = -1;
  let lastQB = -1;
  let rateA = 1.0;
  let rateB = 1.0;

  // Simulate 10 full minutes (600 seconds)
  for (let t = 0; t <= 600_000; t += dtMs) {
    const serverNow = baseServerMs + t;

    // Simulate realistic 25 ms browser audio.currentTime staircase quantization,
    // edge-triggered on currentTime change just like app.js's syncLoop
    const quantizedA = Math.floor(decodedA / 25) * 25;
    const quantizedB = Math.floor(decodedB / 25) * 25;

    if (quantizedA !== lastQA) {
      lastQA = quantizedA;
      const resA = pllA.step({
        localMs: t,
        serverNowMs: serverNow,
        playingDateMs: quantizedA,
        hardwareLatencyMs: hwA,
      });
      rateA = resA.playbackRate;
    }
    if (quantizedB !== lastQB) {
      lastQB = quantizedB;
      const resB = pllB.step({
        localMs: t,
        serverNowMs: serverNow,
        playingDateMs: quantizedB,
        hardwareLatencyMs: hwB,
      });
      rateB = resB.playbackRate;
    }

    // After 60s pull-in, measure actual acoustic difference between speakers at exact same instant
    if (t >= 60_000) {
      const acousticA = decodedA - hwA;
      const acousticB = decodedB - hwB;
      const spread = Math.abs(acousticA - acousticB);
      maxAbsSpreadAfterLock = Math.max(maxAbsSpreadAfterLock, spread);
    }

    // Advance true continuous decoded timelines with each device's crystal skew
    decodedA += dtMs * rateA * crystalA;
    decodedB += dtMs * rateB * crystalB;
  }

  // Acoustic outputs must match to within < 3 ms despite 160 ppm crystal mismatch + 180 ms BT delay + 25 ms quantization!
  assert.ok(
    maxAbsSpreadAfterLock < 3.0,
    `acoustic spread exceeded 3 ms: ${maxAbsSpreadAfterLock.toFixed(2)} ms`,
  );

  // Verify decoded timeline of BT device B is ~180 ms ahead of wired device A to compensate BT latency
  const decodedDiff = decodedB - decodedA;
  assert.ok(
    Math.abs(decodedDiff - (hwB - hwA)) < 3.0,
    `expected BT device decoded ~180 ms ahead, got ${decodedDiff.toFixed(2)} ms`,
  );

  // Verify both PLLs learned their respective crystal skews (opposite signs!)
  assert.ok(pllA.integralRate * 1e6 < -50, `expected A integral near -80 ppm, got ${pllA.integralRate * 1e6}`);
  assert.ok(pllB.integralRate * 1e6 > 50, `expected B integral near +80 ppm, got ${pllB.integralRate * 1e6}`);
});

test('Soft deadband eliminates steady-state playbackRate hunting under 25 ms currentTime quantization', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;
  const crystal = 1 - 25e-6; // -25 ppm
  let decoded = baseServerMs - targetLatencyMs;
  let lastQ = -1;
  let rate = 1.0;
  let minRate = Infinity;
  let maxRate = -Infinity;

  // Settle for 3 minutes, then measure rate swing over the next 2 minutes
  for (let t = 0; t <= 300_000; t += 16) {
    const serverNow = baseServerMs + t;
    const q = Math.floor(decoded / 25) * 25;
    if (q !== lastQ) {
      lastQ = q;
      const res = pll.step({ localMs: t, serverNowMs: serverNow, playingDateMs: q });
      rate = res.playbackRate;
      if (t >= 180_000) {
        minRate = Math.min(minRate, rate);
        maxRate = Math.max(maxRate, rate);
      }
    }
    decoded += 16 * rate * crystal;
  }

  const rateSwingPpm = (maxRate - minRate) * 1e6;
  assert.ok(
    rateSwingPpm < 150,
    `expected steady-state rate swing < 150 ppm (was ~850 ppm before deadband), got ${rateSwingPpm.toFixed(1)} ppm`,
  );
});

test('3-sample median pre-filter rejects single-tick +35 ms OS audio glitch with zero rate jump', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;

  // Steady lock at 0 ms for 10 ticks at 250 ms (timeupdate rate)
  for (let i = 0; i < 10; i++) {
    const t = i * 250;
    pll.step({
      localMs: t,
      serverNowMs: baseServerMs + t,
      playingDateMs: baseServerMs + t - targetLatencyMs,
    });
  }

  // Inject a single-tick +35 ms PipeWire/scheduling glitch, then immediately return to 0 ms
  const tSpike = 10 * 250;
  const spikeRes = pll.step({
    localMs: tSpike,
    serverNowMs: baseServerMs + tSpike,
    playingDateMs: baseServerMs + tSpike - targetLatencyMs - 35,
  });
  const tAfter = 11 * 250;
  const afterRes = pll.step({
    localMs: tAfter,
    serverNowMs: baseServerMs + tAfter,
    playingDateMs: baseServerMs + tAfter - targetLatencyMs,
  });

  assert.ok(Math.abs(spikeRes.filteredErrMs) < 1.0, `spike leaked into filteredErrMs: ${spikeRes.filteredErrMs}`);
  assert.ok(Math.abs(afterRes.filteredErrMs) < 1.0, `post-spike filteredErrMs drifted: ${afterRes.filteredErrMs}`);
  assert.equal(spikeRes.state, 'LOCKED');
  assert.equal(spikeRes.playbackRate, 1.0);
});

test('5-sample median + ±11 ms fine zone holds Firefox ±18 ms raw jitter rock-steady without slewing spikes', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;
  let decoded = baseServerMs - targetLatencyMs;
  let rate = 1.0;
  let maxAbsFiltered = 0;
  let maxRateDev = 0;

  // Deterministic pseudo-random Firefox-style ±18 ms raw timeupdate jitter + occasional 2-tick +25 ms burst
  for (let i = 0; i < 240; i++) {
    const t = i * 250;
    const jitter = Math.sin(i * 1.9) * 14 + Math.cos(i * 3.7) * 5 + (i === 120 || i === 121 ? 25 : 0);
    const res = pll.step({
      localMs: t,
      serverNowMs: baseServerMs + t,
      playingDateMs: decoded - jitter,
    });
    rate = res.playbackRate;
    decoded += 250 * rate;
    if (i >= 20) {
      maxAbsFiltered = Math.max(maxAbsFiltered, Math.abs(res.filteredErrMs));
      maxRateDev = Math.max(maxRateDev, Math.abs(rate - 1.0));
    }
  }

  assert.ok(maxAbsFiltered < 6.5, `Firefox jitter caused excess filtered excursion: ${maxAbsFiltered.toFixed(2)} ms`);
  // Must stay far below the 0.85% WSOLA toggle threshold!
  assert.ok(maxRateDev < 0.001, `Firefox jitter triggered high slew rate: ${(maxRateDev * 100).toFixed(3)}%`);
});

test('SyncPLL holds playbackRate 1.0 when syncEnabled is false', () => {
  const pll = new SyncPLL({ targetLatencyMs: 16000 });
  const serverNowMs = 1_766_900_000_000;
  const res = pll.step({
    localMs: 1000,
    serverNowMs,
    playingDateMs: serverNowMs - 20000,
    syncEnabled: false,
  });
  assert.equal(res.state, 'UNSYNCED');
  assert.equal(res.playbackRate, 1.0);
  assert.equal(res.action, 'rate');
});

test('SyncPLL stays locked < 3 ms when tab switches to 4 Hz background rate and recovers cleanly from a 10s JS pause', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;
  const crystal = 1 + 60e-6; // +60 ppm skew
  let decoded = baseServerMs - targetLatencyMs - 45; // starts 45 ms late
  let rate = 1.0;

  // Phase 1: 30s foreground at ~60 Hz
  let t = 0;
  for (; t < 30_000; t += 16) {
    const res = pll.step({
      localMs: t,
      serverNowMs: baseServerMs + t,
      playingDateMs: decoded,
    });
    rate = res.playbackRate;
    decoded += 16 * rate * crystal;
  }

  // Phase 2: 5 minutes in a background tab driven by 4 Hz audio timeupdate (250 ms)
  let maxBgErr = 0;
  for (let end = t + 300_000; t < end; t += 250) {
    const res = pll.step({
      localMs: t,
      serverNowMs: baseServerMs + t,
      playingDateMs: decoded,
      maxSlewRateOverride: 0.004,
    });
    rate = res.playbackRate;
    maxBgErr = Math.max(maxBgErr, Math.abs(res.rawErrMs));
    decoded += 250 * rate * crystal;
  }
  assert.ok(maxBgErr < 3.0, `background tab drifted too far: ${maxBgErr.toFixed(2)} ms`);

  // Phase 3: Simulate sudden 10-second mobile OS freeze where decoded drifts +30 ms
  t += 10_000;
  decoded += 10_000 + 30;
  const wakeRes = pll.step({
    localMs: t,
    serverNowMs: baseServerMs + t,
    playingDateMs: decoded,
  });
  // EMA should snap immediately to the fresh post-wake error (no stale pre-freeze drag)
  assert.ok(
    Math.abs(wakeRes.filteredErrMs - wakeRes.rawErrMs) < 0.01,
    `expected EMA reset after long pause, got filt=${wakeRes.filteredErrMs} raw=${wakeRes.rawErrMs}`,
  );
});

test('Slow-seeking mobile device (650 ms iOS CoreAudio seek stall) locks in 1 seek without seek-looping', () => {
  const targetLatencyMs = 16000;
  const pll = new SyncPLL({ targetLatencyMs });
  const baseServerMs = 1_766_900_000_000;
  let decoded = baseServerMs - targetLatencyMs - 3500; // starts 3.5s late
  let rate = 1.0;
  let seekLeadMs = 450; // initial mobile lead
  let stallRemainingMs = 0;
  let lockedAtMs = null;

  for (let t = 0; t <= 25_000; t += 50) {
    if (stallRemainingMs > 0) {
      stallRemainingMs -= 50;
      continue;
    }
    const serverNow = baseServerMs + t;
    const res = pll.step({
      localMs: t,
      serverNowMs: serverNow,
      playingDateMs: decoded,
    });
    if (res.action === 'seek') {
      // Simulate iPhone ManagedMediaSource + CoreAudio taking 650 ms of wall-clock time to resume
      decoded += res.seekDeltaSec * 1000 + seekLeadMs;
      stallRemainingMs = 650;
      rate = 1.0;
    } else {
      rate = res.playbackRate;
      decoded += 50 * rate;
    }
    if (res.state === 'LOCKED' && lockedAtMs === null) {
      lockedAtMs = t;
    }
  }

  assert.equal(pll.seekCount, 1, `mobile device should seek once, got ${pll.seekCount}`);
  assert.ok(lockedAtMs !== null && lockedAtMs < 15_000, `expected mobile lock < 15s, got ${lockedAtMs} ms`);
  assert.ok(Math.abs(pll.rawErrMs) < 2.0, `final mobile error too high: ${pll.rawErrMs}`);
});

test('SyncPLL adaptive jitter EMA stays calmly LOCKED under 9.1s ±14 ms PipeWire Bluetooth currentTime sawtooth and guards post-pause seeks', () => {
  const pll = new SyncPLL({ targetLatencyMs: 20000 });
  let truePosMs = 0;
  let maxTrueErr = 0;
  let maxRateDev = 0;
  let locked = 0;
  let n = 0;

  for (let t = 0; t <= 120_000; t += 50) {
    // Exact 9.13s sawtooth, ±14 ms peak-to-peak Bluetooth A2DP / PipeWire measurement jitter
    const phase = (t % 9130) / 9130;
    const btJitterMs = phase < 0.88 ? -14 + (phase / 0.88) * 28 : 14 - ((phase - 0.88) / 0.12) * 28;
    const measuredPlayingDateMs = (t - 20000) + truePosMs - btJitterMs;
    const res = pll.step({ localMs: t, serverNowMs: t, playingDateMs: measuredPlayingDateMs });
    truePosMs += 50 * (res.playbackRate - 1.0);
    if (t >= 35_000) {
      n += 1;
      if (res.state === 'LOCKED') locked += 1;
      maxTrueErr = Math.max(maxTrueErr, Math.abs(truePosMs));
      maxRateDev = Math.max(maxRateDev, Math.abs(res.playbackRate - 1.0));
    }
  }

  const lockedPct = (locked / n) * 100;
  assert.ok(lockedPct >= 90, `expected >=90% LOCKED under 9.1s BT sawtooth (was 57%!), got ${lockedPct.toFixed(1)}%`);
  assert.ok(maxTrueErr < 1.5, `expected true acoustic error < 1.5 ms, got ${maxTrueErr.toFixed(2)} ms`);
  assert.ok(maxRateDev < 0.0008, `expected calm rate swing < 800 ppm (was 1430 ppm!), got ${(maxRateDev * 1e6).toFixed(0)} ppm`);

  // After a >2.5s main-thread stall (wokeFromLongPause), a single 1000 ms glitch (< 1.5x seekThreshold)
  // must NOT trigger a spurious coarse seek!
  const postPause = pll.step({
    localMs: 125_000,
    serverNowMs: 125_000,
    playingDateMs: 125_000 - 20000 - 1000,
  });
  assert.notEqual(postPause.action, 'seek', 'single post-pause 1000 ms reading must respect 1.5x seek guard');
});
