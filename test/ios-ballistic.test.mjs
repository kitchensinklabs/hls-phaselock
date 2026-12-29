import test from 'node:test';
import assert from 'node:assert/strict';
import { IosBallisticController } from '../public/lib/ios-ballistic.js';

/**
 * Helper: simulates an iOS CoreAudio/Bluetooth pipeline with asymmetric engage/stop flushes,
 * optional rate-dependent flush differences, and crystal drift.
 */
function runIosSim({
  startErrMs,
  fastEngageFlushMs,
  fastStopFlushMs,
  fineEngageFlushMs = fastEngageFlushMs,
  fineStopFlushMs = fastStopFlushMs,
  crystalPpm = 0,
  durationMs = 90_000,
  routeShiftAtMs = null,
  routeShiftFlushes = null,
}) {
  const ctrl = new IosBallisticController();
  let errMs = startErrMs;
  let rate = 1.0;
  let rateWrites = 0;
  let pendingStop = null;
  let activeTier = 'fast';
  let lockedAtMs = null;

  for (let t = 0; t <= durationMs; t += 50) {
    if (routeShiftAtMs !== null && t === routeShiftAtMs && routeShiftFlushes) {
      fastEngageFlushMs = routeShiftFlushes.engage;
      fastStopFlushMs = routeShiftFlushes.stop;
      fineEngageFlushMs = routeShiftFlushes.engage;
      fineStopFlushMs = routeShiftFlushes.stop;
    }

    // Fire predictive stop timer at exact scheduled millisecond inside this 50 ms step
    if (pendingStop && t >= pendingStop.fireAtMs) {
      const preStopDt = pendingStop.fireAtMs - (t - 50);
      const postStopDt = t - pendingStop.fireAtMs;
      errMs -= (rate - 1.0) * preStopDt + (crystalPpm / 1e6) * preStopDt;
      const stopFlush = activeTier === 'fast' ? fastStopFlushMs : fineStopFlushMs;
      errMs += stopFlush;
      rate = 1.0;
      rateWrites += 1;
      ctrl.commitStop(pendingStop.fireAtMs, pendingStop.stopRawErrMs);
      pendingStop = null;
      errMs -= (crystalPpm / 1e6) * postStopDt;
    } else if (t > 0) {
      errMs -= (rate - 1.0) * 50 + (crystalPpm / 1e6) * 50;
    }

    const cmd = ctrl.step({ localMs: t, rawErrMs: errMs, syncEnabled: true });
    if (cmd.action === 'engage') {
      activeTier = cmd.tier;
      rate = cmd.rate;
      rateWrites += 1;
      errMs += activeTier === 'fast' ? fastEngageFlushMs : fineEngageFlushMs;
    } else if (cmd.action === 'stop') {
      if (cmd.delayMs === 0) {
        const stopFlush = activeTier === 'fast' ? fastStopFlushMs : fineStopFlushMs;
        errMs += stopFlush;
        rate = 1.0;
        rateWrites += 1;
        ctrl.commitStop(t, cmd.stopRawErrMs);
      } else {
        pendingStop = { fireAtMs: t + cmd.delayMs, stopRawErrMs: cmd.stopRawErrMs };
      }
    }

    if (ctrl.locked && lockedAtMs === null) {
      lockedAtMs = t;
    }
  }

  return { ctrl, errMs, rate, rateWrites, lockedAtMs };
}

test('IosBallisticController locks iPhone + Bluetooth (240 ms engage / 188 ms stop) inside ±3.0 ms with zero hunting', () => {
  const res = runIosSim({
    startErrMs: 320,
    fastEngageFlushMs: 240,
    fastStopFlushMs: 188,
    durationMs: 90_000,
  });

  assert.equal(res.ctrl.locked, true, 'expected iOS controller to lock');
  assert.ok(Math.abs(res.errMs) <= 3.0, `expected landing inside ±3.0 ms, got ${res.errMs.toFixed(2)} ms`);
  assert.equal(res.rate, 1.0);
  // Should lock in at most 2 passes (4 rate writes total!) and then stay completely silent
  assert.ok(res.rateWrites <= 4, `expected <=4 rate writes, got ${res.rateWrites}`);
});

test('IosBallisticController calibrates fast (4%) and fine (1.5%) flushes separately and lands inside ±3.0 ms', () => {
  // Matches real iPhone trace: fast 4% stop flush = 39 ms, fine 1.5% stop flush = 27 ms
  const res = runIosSim({
    startErrMs: -460,
    fastEngageFlushMs: 15,
    fastStopFlushMs: 39,
    fineEngageFlushMs: 22,
    fineStopFlushMs: 27,
    durationMs: 90_000,
  });

  assert.equal(res.ctrl.locked, true);
  assert.ok(Math.abs(res.errMs) <= 3.0, `expected landing inside ±3.0 ms, got ${res.errMs.toFixed(2)} ms`);
  assert.equal(res.rate, 1.0);
});

test('IosBallisticController Schmitt-trigger cruise hold ignores ±4.0 ms drift and re-acquires beyond ±4.5 ms', () => {
  const ctrl = new IosBallisticController();
  ctrl.flush.fine = { engageMs: 20, landingMs: 25, calibrated: true };
  ctrl.locked = true;
  ctrl.lastLandingMs = -10_000;

  // Sustained +4.0 ms drift (outside 3.0 ms acquire band, INSIDE 4.5 ms cruise hold band) -> ZERO writes!
  for (let t = 0; t <= 10_000; t += 50) {
    const cmd = ctrl.step({ localMs: t, rawErrMs: 4.0, syncEnabled: true });
    assert.equal(cmd.action, 'none', `should hold silently at +4.0 ms, got ${cmd.action}`);
  }
  assert.equal(ctrl.locked, true);

  // Brief 1.5s excursion to +5.0 ms (< 2.5s holdDebounceMs) -> still ZERO writes!
  for (let t = 10_050; t <= 11_500; t += 50) {
    const cmd = ctrl.step({ localMs: t, rawErrMs: 5.0, syncEnabled: true });
    assert.equal(cmd.action, 'none');
  }
  // Returns to +3.8 ms -> resets debounce
  assert.equal(ctrl.step({ localMs: 11_550, rawErrMs: 3.8, syncEnabled: true }).action, 'none');

  // Sustained +5.0 ms for >= 2.5s -> engages 1.5% fine touch-up pass!
  let engaged = null;
  for (let t = 12_000; t <= 15_000; t += 50) {
    const cmd = ctrl.step({ localMs: t, rawErrMs: 5.0, syncEnabled: true });
    if (cmd.action === 'engage') {
      engaged = cmd;
      break;
    }
  }
  assert.ok(engaged, 'expected re-acquire engage after sustained >4.5 ms drift');
  assert.equal(engaged.tier, 'fine');
  assert.equal(engaged.rate, 1.015);
  assert.equal(ctrl.locked, false);
});

test('IosBallisticController gracefully accepts ±4.5 ms after maxFinePasses=3 under noisy landings', () => {
  const ctrl = new IosBallisticController();
  ctrl.finePasses = 3;
  ctrl.lastLandingMs = -10_000;

  // At +3.8 ms (> 3.0 ms acquire target, <= 4.5 ms hold band) after 3 fine passes -> accept lock!
  const cmd = ctrl.step({ localMs: 0, rawErrMs: 3.8, syncEnabled: true });
  assert.equal(cmd.action, 'none');
  assert.equal(ctrl.locked, true);
});

test('IosBallisticController detects mid-session Bluetooth connect/disconnect (>60 ms flush shift) and re-locks', () => {
  const ctrl = new IosBallisticController();
  // Previously calibrated on built-in speaker (~25 ms flush)
  ctrl.flush.fine = { engageMs: 25, landingMs: 22, calibrated: true };
  ctrl.lastLandingMs = -10_000;

  // Now Bluetooth headphones connect (240 ms engage / 185 ms stop flush) and error jumps to +25 ms
  let errMs = 25;
  let rate = 1.0;
  let pendingStop = null;
  for (let t = 0; t <= 90_000; t += 50) {
    if (pendingStop && t >= pendingStop.fireAtMs) {
      const pre = pendingStop.fireAtMs - (t - 50);
      errMs -= (rate - 1.0) * pre;
      errMs += 185;
      rate = 1.0;
      ctrl.commitStop(pendingStop.fireAtMs, pendingStop.stopRawErrMs);
      pendingStop = null;
    } else if (t > 0) {
      errMs -= (rate - 1.0) * 50;
    }
    const cmd = ctrl.step({ localMs: t, rawErrMs: errMs, syncEnabled: true });
    if (cmd.action === 'engage') {
      rate = cmd.rate;
      errMs += 240;
    } else if (cmd.action === 'stop') {
      if (cmd.delayMs === 0) {
        errMs += 185;
        rate = 1.0;
        ctrl.commitStop(t, cmd.stopRawErrMs);
      } else {
        pendingStop = { fireAtMs: t + cmd.delayMs, stopRawErrMs: cmd.stopRawErrMs };
      }
    }
  }

  assert.equal(ctrl.locked, true, 'expected re-lock after Bluetooth route shift');
  assert.ok(Math.abs(errMs) <= 3.0, `expected <=3.0 ms after BT route shift, got ${errMs.toFixed(2)} ms`);
});

test('IosBallisticController aborts quickly when AVPlayer ignores rate > 1.0 at live edge, preserving calibration and backing off', () => {
  const ctrl = new IosBallisticController();
  // Seed calibrated Bluetooth flush values that must NOT be corrupted by a blocked pass
  ctrl.flush.fast = { engageMs: 220, landingMs: 185, calibrated: true };
  ctrl.lastLandingMs = -10_000;
  ctrl.cooldownUntilMs = -10_000;

  let engageAt = null;
  let abortAt = null;
  let reEngageAt = null;

  for (let t = 0; t <= 20_000; t += 50) {
    // Error stays frozen at +200 ms even when playbackRate=1.04 (AVPlayer pinned at live edge)
    const cmd = ctrl.step({ localMs: t, rawErrMs: 200.0, syncEnabled: true });
    if (cmd.action === 'engage') {
      if (engageAt === null) engageAt = t;
      else if (reEngageAt === null) reEngageAt = t;
    } else if (cmd.action === 'stop') {
      assert.equal(cmd.aborted, true, 'expected stalled pass to abort cleanly');
      if (abortAt === null) abortAt = t;
      ctrl.commitStop(t, cmd.stopRawErrMs, { aborted: cmd.aborted });
    }
  }

  assert.ok(engageAt !== null, 'expected initial engage');
  assert.ok(abortAt !== null, 'expected ineffective pass to abort well before 45s');
  assert.ok(
    abortAt - engageAt >= 4250 && abortAt - engageAt <= 4550,
    `expected abort ~4.35s after engage, got ${abortAt - engageAt} ms`,
  );
  assert.equal(ctrl.stalledAtCeiling, true);
  // Calibration must remain intact (not corrupted to 0 ms or 36 ms!)
  assert.equal(ctrl.flush.fast.engageMs, 220);
  assert.equal(ctrl.flush.fast.landingMs, 185);
  assert.equal(ctrl.flush.fast.calibrated, true);
  // Must honor 8s abortedCooldownMs + 1.2s acquireDebounceMs before retrying
  assert.ok(
    reEngageAt !== null && reEngageAt - abortAt >= 9000,
    `expected >= 9s backoff after live-edge abort, got ${reEngageAt - abortAt} ms`,
  );
});

test('IosBallisticController avoids overshoot on low-flush built-in iPhone speakers (engageMs < 25 ms)', () => {
  const ctrl = new IosBallisticController();
  ctrl.flush.fine = { engageMs: 5, landingMs: 4, calibrated: true };
  ctrl.lastLandingMs = -10_000;
  ctrl.cooldownUntilMs = -10_000;

  // Starts +6 ms late on a built-in speaker with near-zero flush
  let errMs = 6.0;
  let rate = 1.0;
  let pendingStop = null;
  let writes = 0;

  for (let t = 0; t <= 20_000; t += 50) {
    if (pendingStop && t >= pendingStop.fireAtMs) {
      const pre = pendingStop.fireAtMs - (t - 50);
      errMs -= (rate - 1.0) * pre;
      errMs += 4;
      rate = 1.0;
      writes += 1;
      ctrl.commitStop(pendingStop.fireAtMs, pendingStop.stopRawErrMs);
      pendingStop = null;
    } else if (t > 0) {
      errMs -= (rate - 1.0) * 50;
    }
    const cmd = ctrl.step({ localMs: t, rawErrMs: errMs, syncEnabled: true });
    if (cmd.action === 'engage') {
      rate = cmd.rate;
      writes += 1;
      errMs += 5;
    } else if (cmd.action === 'stop') {
      if (cmd.delayMs === 0) {
        errMs += 4;
        rate = 1.0;
        writes += 1;
        ctrl.commitStop(t, cmd.stopRawErrMs);
      } else {
        pendingStop = { fireAtMs: t + cmd.delayMs, stopRawErrMs: cmd.stopRawErrMs };
      }
    }
  }

  assert.equal(ctrl.locked, true, 'expected low-flush speaker to lock without oscillating');
  assert.ok(Math.abs(errMs) <= 3.0, `expected landing inside ±3.0 ms, got ${errMs.toFixed(2)} ms`);
  assert.ok(writes <= 2, `expected single 2-write pass on low-flush speaker, got ${writes}`);
});

test('IosBallisticController does not false-abort slow-rising 1.1s iPhone speaker engage flush (+260 ms / +185 ms)', () => {
  // Reproduces real iPhone ManagedMediaSource speaker trace where engage flush rises over ~1100 ms
  const ctrl = new IosBallisticController();
  ctrl.flush.fine = { engageMs: 260, landingMs: 185, calibrated: true };
  ctrl.flush.fast = { engageMs: 260, landingMs: 185, calibrated: true };
  ctrl.lastLandingMs = -10_000;
  ctrl.cooldownUntilMs = -10_000;

  let errMs = 10.0;
  let rate = 1.0;
  let engageStartMs = null;
  let flushAppliedSoFar = 0;
  let pendingStop = null;
  let sawAbort = false;

  for (let t = 0; t <= 30_000; t += 50) {
    if (pendingStop && t >= pendingStop.fireAtMs) {
      const pre = pendingStop.fireAtMs - (t - 50);
      errMs -= (rate - 1.0) * pre;
      errMs += 185;
      rate = 1.0;
      ctrl.commitStop(pendingStop.fireAtMs, pendingStop.stopRawErrMs);
      pendingStop = null;
      engageStartMs = null;
    } else if (t > 0) {
      errMs -= (rate - 1.0) * 50;
      // Ramp the +260 ms engage flush over 1100 ms (matching real t=206.5s -> 207.6s trace)
      if (engageStartMs !== null && flushAppliedSoFar < 260) {
        const frac = Math.min(1, (t - engageStartMs) / 1100);
        const targetFlush = 260 * frac;
        errMs += targetFlush - flushAppliedSoFar;
        flushAppliedSoFar = targetFlush;
      }
    }

    const cmd = ctrl.step({ localMs: t, rawErrMs: errMs, syncEnabled: true });
    if (cmd.action === 'engage') {
      rate = cmd.rate;
      engageStartMs = t;
      flushAppliedSoFar = 0;
    } else if (cmd.action === 'stop') {
      if (cmd.aborted) sawAbort = true;
      if (cmd.delayMs === 0) {
        errMs += 185;
        rate = 1.0;
        ctrl.commitStop(t, cmd.stopRawErrMs, { aborted: Boolean(cmd.aborted) });
        engageStartMs = null;
      } else {
        pendingStop = { fireAtMs: t + cmd.delayMs, stopRawErrMs: cmd.stopRawErrMs };
      }
    }
  }

  assert.equal(sawAbort, false, 'slow 1.1s engage ramp must never trigger a false stall abort');
  assert.equal(ctrl.locked, true, 'expected clean lock after slow-rising speaker flush');
  assert.ok(Math.abs(errMs) <= 3.0, `expected <=3.0 ms landing, got ${errMs.toFixed(2)} ms`);
});

test('IosBallisticController uses ±8.5 ms / 4.5s cruise hold and 4% rate on high-flush routes, reverting on headphones', () => {
  const ctrl = new IosBallisticController();
  ctrl.flush.fast = { engageMs: 260, landingMs: 185, calibrated: true };
  ctrl.flush.fine = { engageMs: 260, landingMs: 185, calibrated: true };
  ctrl.locked = true;
  ctrl.lastLandingMs = -10_000;
  ctrl.cooldownUntilMs = -10_000;

  // Sustained +7.0 ms archive wave (outside 4.5 ms, inside 8.5 ms high-flush hold) -> ZERO writes!
  for (let t = 0; t <= 10_000; t += 50) {
    assert.equal(ctrl.step({ localMs: t, rawErrMs: 7.0, syncEnabled: true }).action, 'none');
  }

  // Sustained +9.5 ms for >= 4.5s -> promotes to 4% fast tier (11s recovery instead of 30s!)
  let engaged = null;
  for (let t = 10_050; t <= 16_000; t += 50) {
    const cmd = ctrl.step({ localMs: t, rawErrMs: 9.5, syncEnabled: true });
    if (cmd.action === 'engage') {
      engaged = cmd;
      break;
    }
  }
  assert.ok(engaged, 'expected engage after sustained >8.5 ms drift for 4.5s');
  assert.equal(engaged.tier, 'fast');
  assert.equal(engaged.rate, 1.04);

  // Mid-pass headphones plug-in drops engage flush from 260 ms -> 20 ms -> routeShifted resets BOTH tiers!
  const startT = ctrl.active.startedLocalMs;
  const errAt1350 = 9.5 + 20 - 0.04 * 1350;
  ctrl.step({ localMs: startT + 1350, rawErrMs: errAt1350, syncEnabled: true });
  assert.ok(ctrl.flush.fast.engageMs < 40 && ctrl.flush.fine.engageMs < 40);
  assert.equal(ctrl._isHighFlushRoute(), false, 'must revert to tight low-flush headphone profile');
});

test('IosBallisticController aims upstream (±2.0 ms) under sustained drift while preserving unbiased landing calibration', () => {
  const ctrl = new IosBallisticController();
  ctrl.flush.fine = { engageMs: 22, landingMs: 20, calibrated: true };
  ctrl.lastLandingMs = -10_000;
  ctrl.cooldownUntilMs = -10_000;

  // Positive error drift (+1.0 ms/s) -> should aim to land at -2.0 ms (still inside ±3.0 ms acquire!)
  let errMs = 8.0;
  let rate = 1.0;
  let pendingStop = null;
  let landedErr = null;

  for (let t = 0; t <= 10_000; t += 50) {
    if (pendingStop && t >= pendingStop.fireAtMs) {
      const pre = pendingStop.fireAtMs - (t - 50);
      errMs -= (rate - 1.0) * pre;
      errMs += 20; // exact 20 ms stop flush
      rate = 1.0;
      landedErr = errMs;
      ctrl.commitStop(pendingStop.fireAtMs, pendingStop.stopRawErrMs);
      pendingStop = null;
    } else if (t > 0) {
      // Simulate +1.0 ms/s epoch drift only BEFORE landing so we can inspect exact landing & calibration
      const driftStep = landedErr === null ? 0.05 : 0;
      errMs += driftStep - (rate - 1.0) * 50;
    }

    const cmd = ctrl.step({
      localMs: t,
      rawErrMs: errMs,
      syncEnabled: true,
      driftMsPerSec: 1.0,
    });
    if (cmd.action === 'engage') {
      rate = cmd.rate;
      errMs += 22;
    } else if (cmd.action === 'stop') {
      if (cmd.delayMs === 0) {
        errMs += 20;
        rate = 1.0;
        landedErr = errMs;
        ctrl.commitStop(t, cmd.stopRawErrMs);
      } else {
        pendingStop = { fireAtMs: t + cmd.delayMs, stopRawErrMs: cmd.stopRawErrMs };
      }
    }
  }

  assert.ok(landedErr !== null, 'expected pass to complete');
  assert.ok(
    landedErr >= -2.5 && landedErr <= -1.5,
    `expected upstream landing near -2.0 ms, got ${landedErr.toFixed(2)} ms`,
  );
  assert.equal(ctrl.locked, true, 'upstream landing at -2.0 ms must still lock inside ±3.0 ms');
  // Landing flush calibration must remain unbiased at ~20 ms
  assert.ok(
    Math.abs(ctrl.flush.fine.landingMs - 20) < 0.5,
    `expected unbiased landingMs ~20 ms, got ${ctrl.flush.fine.landingMs.toFixed(2)} ms`,
  );
});

test('IosBallisticController resists ±6 ms CoreAudio DMA stop-flush phase jitter without ping-ponging landingMs', () => {
  const ctrl = new IosBallisticController();
  ctrl.flush.fine = { engageMs: 22, landingMs: 20, calibrated: true };

  // Alternating noisy stop flushes (14 ms then 26 ms around true 20 ms mean)
  ctrl.active = { tier: 'fine' };
  ctrl.commitStop(1000, -20);
  ctrl.step({ localMs: 2700, rawErrMs: -6.0, syncEnabled: true }); // actual flush = 14 ms
  assert.equal(ctrl.flush.fine.landingMs, 18.5, '25% EMA step from 20 toward 14 -> 18.5 (not 15.5!)');

  ctrl.active = { tier: 'fine' };
  ctrl.commitStop(5000, -18.5);
  ctrl.step({ localMs: 6700, rawErrMs: 7.5, syncEnabled: true }); // actual flush = 26 ms
  assert.ok(
    Math.abs(ctrl.flush.fine.landingMs - 20.375) < 0.01,
    `expected smooth landingMs near 20.4 ms, got ${ctrl.flush.fine.landingMs}`,
  );
});
