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
