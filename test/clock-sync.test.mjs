import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockSync, estimateClockWindow } from '../public/lib/clock-sync.js';

test('estimateClockWindow rejects high-RTT TCP spikes and recovers true offset', () => {
  const trueOffset = 1_766_900_000_000;
  const samples = [
    // Clean 1.5 - 3 ms LAN pings
    { midLocalMs: 1000, rttMs: 1.8, offsetMs: trueOffset + 0.1 },
    { midLocalMs: 1100, rttMs: 2.1, offsetMs: trueOffset - 0.2 },
    { midLocalMs: 1200, rttMs: 1.5, offsetMs: trueOffset + 0.05 },
    { midLocalMs: 1300, rttMs: 2.4, offsetMs: trueOffset + 0.15 },
    // Heavy asymmetric queueing spikes that would corrupt a naive average
    { midLocalMs: 1400, rttMs: 95.0, offsetMs: trueOffset + 42.0 },
    { midLocalMs: 1500, rttMs: 180.0, offsetMs: trueOffset - 78.0 },
    { midLocalMs: 1600, rttMs: 65.0, offsetMs: trueOffset + 25.0 },
    { midLocalMs: 1700, rttMs: 140.0, offsetMs: trueOffset - 60.0 },
    { midLocalMs: 1800, rttMs: 2.0, offsetMs: trueOffset - 0.1 },
  ];

  const est = estimateClockWindow(samples, 2000);
  assert.ok(est);
  assert.ok(Math.abs(est.offsetMs - trueOffset) < 0.5, `offset error too large: ${est.offsetMs - trueOffset}`);
  assert.equal(est.minRttMs, 1.5);
  assert.equal(est.uncertaintyMs, 0.75);
});

test('estimateClockWindow recovers local oscillator skew over a 2-minute window', () => {
  const baseOffset = 1_766_900_000_000;
  const trueSkewPpm = 75; // server advances 75 ppm faster than local performance.now()
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const t = i * 12_000; // 0s to 132s
    const jitter = (i % 2 === 0 ? 0.15 : -0.15);
    samples.push({
      midLocalMs: t,
      rttMs: 2.0 + (i % 3) * 0.2,
      offsetMs: baseOffset + (t * trueSkewPpm) / 1e6 + jitter,
    });
  }

  const est = estimateClockWindow(samples, 132_000);
  assert.ok(est);
  assert.ok(Math.abs(est.skewPpm - trueSkewPpm) < 5, `expected ~75 ppm, got ${est.skewPpm}`);
});

test('ClockSync computes 4-timestamp SNTP offset and slews smoothly after lock', async () => {
  let localClock = 10_000;
  let trueOffset = 1_766_900_000_000;
  const oneWayDelayMs = 2.0;
  const serverProcessingMs = 0.2;

  const mockFetch = async () => {
    const t1 = localClock + oneWayDelayMs + trueOffset;
    localClock += oneWayDelayMs + serverProcessingMs;
    const t2 = localClock + trueOffset;
    localClock += oneWayDelayMs;
    return {
      ok: true,
      json: async () => ({ t1, t2, targetLatencyMs: 16000 }),
    };
  };

  const sync = new ClockSync({
    nowLocal: () => localClock,
    fetchImpl: mockFetch,
    maxSlewMsPerSec: 2.0,
  });

  // 4 samples to establish lock
  for (let i = 0; i < 4; i++) {
    await sync.sampleOnce();
    localClock += 100;
  }

  assert.equal(sync.locked, true);
  assert.ok(Math.abs(sync.activeOffsetMs - trueOffset) < 0.01);

  // Now simulate a small 10 ms shift in target offset; verify smooth slew rather than abrupt jump
  trueOffset += 10;
  for (let i = 0; i < 10; i++) {
    await sync.sampleOnce();
    localClock += 100;
  }
  const offsetRightAfterShift = sync.activeOffsetMs;
  // Over 1 second at max 2 ms/s slew, it should have moved <= ~2.5 ms, not jumped 10 ms
  assert.ok(offsetRightAfterShift - (trueOffset - 10) < 3.5);

  // Advance 6 more seconds -> slew completes to new offset
  localClock += 6000;
  sync.now(localClock);
  assert.ok(Math.abs(sync.activeOffsetMs - trueOffset) < 0.2);
});

test('Two same-house devices syncing to a remote WAN /api/time cancel shared ISP asymmetry (< 1.5 ms spread)', async () => {
  // Simulate public internet path to daz.radio:
  // Shared home ISP has 34 ms uplink + 22 ms downlink (56 ms base RTT, 12 ms asymmetry!)
  // plus independent per-device Wi-Fi jitter & occasional 140 ms bufferbloat spikes.
  const trueServerBaseMs = 1_766_900_000_000;
  const ispUpMs = 34;
  const ispDownMs = 22;

  function makeWanClock(deviceOffsetShiftMs, wifiJitterSeq) {
    let localClock = 5000 + deviceOffsetShiftMs;
    let idx = 0;
    const mockFetch = async () => {
      const jitterUp = wifiJitterSeq[idx % wifiJitterSeq.length][0];
      const jitterDown = wifiJitterSeq[idx % wifiJitterSeq.length][1];
      idx += 1;
      const tReq = localClock - deviceOffsetShiftMs;
      const t1 = trueServerBaseMs + tReq + ispUpMs + jitterUp;
      const t2 = t1 + 0.3;
      localClock += ispUpMs + jitterUp + 0.3 + ispDownMs + jitterDown;
      return { ok: true, json: async () => ({ t1, t2 }) };
    };
    return {
      sync: new ClockSync({ nowLocal: () => localClock, fetchImpl: mockFetch }),
      getLocal: () => localClock,
      advance: (ms) => {
        localClock += ms;
      },
    };
  }

  // Device A (wired desktop): low Wi-Fi jitter + two bufferbloat spikes
  const devA = makeWanClock(1200, [
    [1.0, 0.8],
    [0.4, 0.5],
    [95.0, 12.0], // uplink bufferbloat spike
    [0.3, 0.4],
    [0.6, 0.5],
    [4.0, 110.0], // downlink bufferbloat spike
    [0.4, 0.3],
    [0.5, 0.6],
  ]);
  // Device B (Wi-Fi iPhone): higher jitter + spikes
  const devB = makeWanClock(-3400, [
    [3.5, 4.2],
    [1.1, 1.4],
    [1.2, 0.9],
    [120.0, 8.0],
    [0.8, 1.0],
    [5.0, 85.0],
    [1.0, 0.8],
    [1.5, 1.2],
  ]);

  for (let i = 0; i < 12; i++) {
    await devA.sync.sampleOnce();
    await devB.sync.sampleOnce();
    devA.advance(100);
    devB.advance(100);
  }

  // Compare both devices' estimated server time at the exact same physical instant tPhys = 20_000
  const tPhys = 20_000;
  const estA = devA.sync.now(tPhys + 1200);
  const estB = devB.sync.now(tPhys - 3400);
  const interDeviceSpreadMs = Math.abs(estA - estB);

  assert.ok(
    interDeviceSpreadMs < 1.5,
    `shared ISP asymmetry should cancel between same-house devices (<1.5 ms), got ${interDeviceSpreadMs.toFixed(2)} ms`,
  );
});

test('ClockSync rejects malformed /api/time responses (t2 < t1, HTTP 500)', async () => {
  const badClock = new ClockSync({
    nowLocal: () => 1000,
    fetchImpl: async () => ({ ok: true, json: async () => ({ t1: 5000, t2: 4999 }) }),
  });
  await assert.rejects(() => badClock.sampleOnce(), /Invalid \/api\/time response/);

  const errClock = new ClockSync({
    nowLocal: () => 1000,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  await assert.rejects(() => errClock.sampleOnce(), /HTTP 503/);
});

test('ClockSync start(), resyncNow(), and stop() lifecycle works cleanly with jittered polling', async () => {
  let local = 1000;
  const sync = new ClockSync({
    burstCount: 3,
    burstSpacingMs: 5,
    refreshIntervalMs: 5000,
    refreshJitterRatio: 0.2,
    randomFn: () => 0.5,
    nowLocal: () => (local += 2),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ t1: 1_766_900_000_000 + local, t2: 1_766_900_000_000 + local + 0.1 }),
    }),
  });
  await sync.start();
  assert.equal(sync.locked, true);
  assert.equal(sync.samples.length, 3);
  await sync.resyncNow();
  assert.equal(sync.locked, true);
  sync.stop();
});

test('ClockSync samples t3 before res.json(), applies skewPpm continuously in now(), and keeps activeOffsetMs during resyncNow()', async () => {
  let local = 10_000;
  const trueOffset = 1_766_900_000_000;
  // Simulate a 40 ms main-thread stall DURING res.json() deserialization (must NOT corrupt t3/offsetMs!)
  const sync = new ClockSync({
    nowLocal: () => local,
    fetchImpl: async () => {
      const t1 = local + 2 + trueOffset;
      local += 2.2;
      const t2 = local + trueOffset;
      local += 2.0;
      return {
        ok: true,
        json: async () => {
          local += 40; // 40 ms swap/GC pause inside JSON.parse
          return { t1, t2 };
        },
      };
    },
  });

  for (let i = 0; i < 4; i++) {
    await sync.sampleOnce();
    local += 100;
  }
  assert.ok(
    Math.abs(sync.activeOffsetMs - trueOffset) < 0.2,
    `t3 must be sampled before res.json() pause; got err ${(sync.activeOffsetMs - trueOffset).toFixed(2)} ms`,
  );

  // Continuous skewPpm interpolation in now() between polls
  sync.skewPpm = 100; // +100 ppm = +1.0 ms per 10s
  const beforeOffset = sync.activeOffsetMs;
  const tStart = local;
  sync.now(tStart);
  sync.now(tStart + 10_000);
  assert.ok(
    Math.abs(sync.activeOffsetMs - (beforeOffset + 1.0)) < 0.05,
    `expected +1.0 ms skew drift over 10s, got ${(sync.activeOffsetMs - beforeOffset).toFixed(3)} ms`,
  );

  // resyncNow() must NOT null out activeOffsetMs before fresh sample arrives
  let sawNullDuringResync = false;
  sync.fetchImpl = async () => {
    if (sync.activeOffsetMs === null) sawNullDuringResync = true;
    const t1 = local + 2 + trueOffset;
    local += 4.2;
    return { ok: true, json: async () => ({ t1, t2: t1 + 0.2 }) };
  };
  await sync.resyncNow();
  assert.equal(sawNullDuringResync, false, 'resyncNow() must preserve activeOffsetMs during refresh');
});
