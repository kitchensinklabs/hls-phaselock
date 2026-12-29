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
    abortAt - engageAt >= 3300 && abortAt - engageAt <= 3600,
    `expected abort ~3.4s after engage, got ${abortAt - engageAt} ms`,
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
