import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HlsPhaselock,
  detectBrowserProfile,
  getRecommendedHlsConfig,
} from '../public/lib/phaselock.js';

function makeMockAudio(startCt = 24.0) {
  const listeners = new Map();
  let rateWrites = 0;
  let rate = 1.0;
  return {
    currentTime: startCt,
    paused: false,
    seeking: false,
    readyState: 4,
    preservesPitch: true,
    webkitPreservesPitch: true,
    mozPreservesPitch: true,
    seekable: { length: 1, start: () => 0, end: () => 40 },
    buffered: { length: 1, start: () => 0, end: () => 38 },
    get playbackRate() {
      return rate;
    },
    set playbackRate(v) {
      rate = v;
      rateWrites += 1;
    },
    getRateWrites: () => rateWrites,
    resetRateWrites: () => {
      rateWrites = 0;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

function makeMockHls(windowStartPdtMs, fragCount = 10) {
  const fragments = [];
  for (let i = 0; i < fragCount; i++) {
    fragments.push({
      start: i * 4,
      duration: 4,
      programDateTime: windowStartPdtMs + i * 4000,
    });
  }
  return {
    latestLevelDetails: {
      targetduration: 4,
      fragments,
    },
  };
}

function makeLockedClock(serverBaseMs, nowLocalFn) {
  return {
    now: (t = nowLocalFn()) => serverBaseMs + t,
    start() {},
    stop() {},
    resyncNow: async () => {},
    sampleOnce: async () => {},
    getStatus: () => ({
      locked: true,
      minRttMs: 4.0,
      uncertaintyMs: 2.0,
      skewPpm: 0,
      sampleCount: 12,
      lastSampleAgeMs: 1000,
    }),
  };
}

test('detectBrowserProfile classifies Chrome, Firefox, macOS Safari, and iOS/iPadOS accurately', () => {
  assert.deepEqual(
    detectBrowserProfile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    }),
    { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
  );
  assert.deepEqual(
    detectBrowserProfile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
    }),
    { isFirefox: true, isIos: false, isMobile: false, isWebkitSafari: false },
  );
  assert.deepEqual(
    detectBrowserProfile({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    }),
    { isFirefox: false, isIos: true, isMobile: true, isWebkitSafari: true },
  );
  // Desktop-mode iPad reports MacIntel + maxTouchPoints > 1
  assert.equal(
    detectBrowserProfile({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    }).isIos,
    true,
  );
  assert.equal(getRecommendedHlsConfig(16000).maxLiveSyncPlaybackRate, 1);
  assert.equal(getRecommendedHlsConfig(16000).liveSyncDuration, 16);
  // High target latency (e.g. SomaFM 56s) caps hls.js initial edge offset at <= 24s
  assert.equal(getRecommendedHlsConfig(56000).liveSyncDuration, 24);
  assert.ok(getRecommendedHlsConfig(56000).liveMaxLatencyDuration >= 120);
});

test('HlsPhaselock bypasses Chromium WSOLA deadzone (<0.20%) even when pitchMode is "always"', () => {
  const pl = new HlsPhaselock({
    pitchMode: 'always',
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(1_766_900_000_000, () => 0),
  });

  // Below 0.20% -> MUST return false so Chromium uses SincResampler (not WSOLA deadzone!)
  assert.equal(pl.resolvePreservePitch(1.0008), false);
  // Above 0.30% -> engages pitch preservation
  assert.equal(pl.resolvePreservePitch(1.005), true);
  // Inside hysteresis band (0.25%) -> stays true until dropping below 0.20%
  assert.equal(pl.resolvePreservePitch(1.0025), true);
  assert.equal(pl.resolvePreservePitch(1.0015), false);

  // Off mode always false
  pl.setPitchMode('off');
  assert.equal(pl.resolvePreservePitch(1.03), false);

  // Auto mode engages only > 0.85%
  pl.setPitchMode('auto');
  assert.equal(pl.resolvePreservePitch(1.005), false);
  assert.equal(pl.resolvePreservePitch(1.015), true);
  assert.equal(pl.resolvePreservePitch(1.002), false);

  pl.destroy();
});

test('HlsPhaselock performs adaptive seek-lead compensation and locks Chrome smoothly to < 2 ms', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const windowStartPdt = serverBaseMs - 40_000; // 0..40s window -> target (16s behind) is at ct = 24.0s
  const audio = makeMockAudio(21.0); // starts 3.0s late!
  const hls = makeMockHls(windowStartPdt, 16); // 64s window covers full 22s closed-loop test

  const pl = new HlsPhaselock({
    targetLatencyMs: 16000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  pl.attach({ audio, hls, engine: 'hlsjs' });
  const initialLead = pl.seekLeadMs;

  // Tick 0: should issue coarse seek + lead (21.0 + 3.0 + 0.12 = 24.12)
  const snap0 = pl.tick(nowMs);
  assert.equal(snap0.result.action, 'seek');
  assert.ok(audio.currentTime > 24.05, `expected seek lead applied, got ct=${audio.currentTime}`);

  // Simulate 220 ms seek turnaround stall (audio paused while server advances 220 ms, so lands +100 ms late)
  nowMs += 400;
  audio.currentTime = 24.30; // server target is 24.40 -> +100 ms late
  pl.tick(nowMs);
  assert.ok(pl.seekLeadMs > initialLead, `expected seekLeadMs to adapt upward from ${initialLead}, got ${pl.seekLeadMs}`);

  // Run closed-loop for 22s at 50 ms steps (allows gentle fine zone to finish settling < 2 ms)
  for (let i = 0; i < 440; i++) {
    nowMs += 50;
    audio.currentTime += 0.05 * audio.playbackRate;
    pl.tick(nowMs);
  }

  const st = pl.getStatus();
  assert.equal(st.state, 'LOCKED');
  assert.ok(Math.abs(st.filteredErrMs) < 2.0, `expected <2 ms lock, got ${st.filteredErrMs}`);
  assert.equal(st.seeks, 1);
  assert.equal(st.preservesPitch, false);

  // Re-asserts preservesPitch when 'playing' event fires after browser reset
  audio.preservesPitch = true;
  audio.emit('playing');
  assert.equal(audio.preservesPitch, false);

  pl.destroy();
});

test('HlsPhaselock applies stricter write throttling on Firefox and ballistic mode with freezeIntegral on iOS', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const hls = makeMockHls(serverBaseMs - 40_000);

  // 1. Firefox ignores tiny 60 ppm ripple (< 120 ppm threshold)
  const ffAudio = makeMockAudio(19.997); // +3 ms late at default 20s latency -> writes once, then ignores <120 ppm tweaks
  const ff = new HlsPhaselock({
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: true, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  ff.attach({ audio: ffAudio, hls, engine: 'hlsjs' });
  ffAudio.resetRateWrites();
  nowMs = 600;
  ffAudio.currentTime = 20.597; // +3 ms late
  ff.tick(nowMs);
  const writesAfterFirst = ffAudio.getRateWrites();
  assert.equal(writesAfterFirst, 1);
  // 100 ms later (< 500 ms Firefox min interval) -> must NOT write again
  nowMs = 700;
  ffAudio.currentTime = 20.696;
  ff.tick(nowMs);
  assert.equal(ffAudio.getRateWrites(), 1);
  ff.destroy();

  // 2. iOS freezes PLL integral while holding 1.00000x inside ±3.0 ms
  nowMs = 0;
  const iosAudio = makeMockAudio(19.998); // +2 ms late (inside ±3.0 ms acquire band)
  const ios = new HlsPhaselock({
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: true, isMobile: true, isWebkitSafari: true },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  ios.attach({ audio: iosAudio, hls, engine: 'hlsjs' });
  iosAudio.resetRateWrites();
  for (let i = 1; i <= 100; i++) {
    nowMs = i * 50;
    iosAudio.currentTime = 20.0 + nowMs / 1000 - 0.002; // constant +2 ms error
    ios.tick(nowMs);
  }
  assert.equal(iosAudio.getRateWrites(), 0, 'iOS should perform zero rate writes inside ±3.0 ms');
  assert.equal(ios.getStatus().driftPpm, 0, 'iOS must freeze PLL integral so driftPpm never winds up');
  ios.destroy();
});

test('HlsPhaselock emits playlist window warnings and clamps aggressive slew on visibilitychange', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const hls = makeMockHls(serverBaseMs - 40_000); // window is [serverNow - 40s, serverNow]
  const warnings = [];
  const audio = makeMockAudio(24.0);

  const pl = new HlsPhaselock({
    targetLatencyMs: 500, // ahead of windowEnd - 1000!
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
    onWindowWarning: (msg) => warnings.push(msg),
  });
  pl.attach({ audio, hls, engine: 'hlsjs' });
  pl.tick(nowMs);
  assert.ok(warnings.some((w) => w.includes('ahead of the live edge')));

  // Switch back to healthy 16s latency -> clears warning
  pl.setTargetLatencyMs(16000);
  nowMs += 250;
  audio.currentTime = 24.25;
  pl.tick(nowMs);
  assert.equal(warnings[warnings.length - 1], '');

  // Visibilitychange while aggressively slewing drops playbackRate back to learned drift
  audio.playbackRate = 1.03;
  pl.handleVisibilityChange(true);
  assert.ok(Math.abs(audio.playbackRate - 1.0) < 0.0005);

  // Sync toggle OFF snaps rate back to 1.0; hardware latency & rearmAcquire work cleanly
  pl.setHardwareLatencyMs(125);
  assert.equal(pl.getHardwareLatencyMs(), 125);
  audio.playbackRate = 1.01;
  pl.setSyncEnabled(false);
  assert.equal(audio.playbackRate, 1.0);
  pl.setSyncEnabled(true);
  pl.rearmAcquire();

  // Behind-window warning when targetLatencyMs exceeds stream window
  pl.setTargetLatencyMs(45000);
  nowMs += 250;
  audio.currentTime = 24.5;
  pl.tick(nowMs);
  assert.ok(warnings.some((w) => w.includes('older than the stream window')));

  // Start/stop fallback interval ticker + destroy cleanup
  pl.start();
  pl.detach();
  assert.equal(pl.getStatus().playing, false);
  pl.destroy();
});

test('HlsPhaselock covers iOS ballistic engage/stop/release, dynamic hwLatency, resyncClock, timeupdate, and PDT acquiring', async () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const hls = makeMockHls(serverBaseMs - 40_000);
  const audio = makeMockAudio(19.8); // +200 ms late at default 20s latency
  let pdtAcquiringCount = 0;
  let clockUpdates = 0;
  let resyncCalled = false;
  let sampleCalled = false;

  const customClock = {
    ...makeLockedClock(serverBaseMs, () => nowMs),
    onUpdate: null,
    resyncNow: async () => {
      resyncCalled = true;
    },
    sampleOnce: async () => {
      sampleCalled = true;
    },
    getStatus: () => ({
      locked: true,
      minRttMs: 6.0,
      uncertaintyMs: 3.0,
      skewPpm: 0,
      sampleCount: 12,
      lastSampleAgeMs: 20_000,
    }),
  };

  const pl = new HlsPhaselock({
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    getHardwareLatencyMs: () => 15,
    browser: { isFirefox: false, isIos: true, isMobile: true, isWebkitSafari: true },
    clock: customClock,
    onClockUpdate: () => {
      clockUpdates += 1;
    },
    onAcquiringPdt: () => {
      pdtAcquiringCount += 1;
    },
  });

  // Trigger clock update wrapper & dynamic hardware latency
  customClock.onUpdate?.({ minRttMs: 6.0 });
  assert.equal(clockUpdates, 1);
  assert.equal(pl.getHardwareLatencyMs(), 15);
  await pl.resyncClock();
  assert.equal(resyncCalled, true);

  // Acquiring PDT callback when hls has no fragments yet
  pl.attach({ audio, hls: { latestLevelDetails: null, playingDate: null }, engine: 'hlsjs' });
  pl.tick(nowMs);
  assert.equal(pdtAcquiringCount, 1);

  // Attach real fragments and run iOS ballistic engage -> hold -> predictive/immediate stop
  pl.attach({ audio, hls, engine: 'hlsjs' });
  let sawEngageRate = false;
  for (let i = 1; i <= 260; i++) {
    nowMs = i * 50;
    audio.currentTime += 0.05 * audio.playbackRate;
    pl.tick(nowMs);
    if (audio.playbackRate > 1.01) sawEngageRate = true;
  }
  assert.equal(sawEngageRate, true, 'expected iOS ballistic engage write > 1.01x');

  // timeupdate backup + visibilitychange foreground stale-clock refresh
  nowMs += 300;
  audio.currentTime += 0.3;
  audio.emit('timeupdate');
  pl.handleVisibilityChange(false);
  assert.equal(sampleCalled, true);

  // Toggling syncEnabled=false mid-pass exercises iOS release branch
  pl.setSyncEnabled(false);
  pl.tick(nowMs + 50);
  assert.equal(audio.playbackRate, 1.0);

  pl.destroy();
});

test('HlsPhaselock reports PAUSED and STALLED instead of stale LOCKED telemetry, and recovers cleanly', () => {
  let nowMs = 1000;
  const serverBaseMs = 1_766_900_000_000;
  const hls = makeMockHls(serverBaseMs - 40_000);
  const audio = makeMockAudio(25.0); // exactly at serverNow - 16s when nowMs = 1000 (24.0 + 1.0)

  const pl = new HlsPhaselock({
    targetLatencyMs: 16000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  pl.attach({ audio, hls, engine: 'hlsjs' });
  pl.tick(nowMs);

  const locked = pl.getStatus(nowMs);
  assert.equal(locked.state, 'LOCKED');
  assert.equal(locked.playingOut, true);
  assert.ok(Number.isFinite(locked.filteredErrMs));

  // External browser pause -> immediately reports PAUSED with null stale errors
  audio.paused = true;
  const paused = pl.getStatus(nowMs + 500);
  assert.equal(paused.state, 'PAUSED');
  assert.equal(paused.playingOut, false);
  assert.equal(paused.filteredErrMs, null);
  assert.equal(paused.rawErrMs, null);

  // Unpaused but stalled (readyState < 3, no ticks for > 4s) -> reports STALLED with null stale errors
  audio.paused = false;
  audio.readyState = 2;
  nowMs += 5000;
  assert.equal(pl.tick(nowMs), null);
  const stalled = pl.getStatus(nowMs);
  assert.equal(stalled.state, 'STALLED');
  assert.equal(stalled.playingOut, false);
  assert.equal(stalled.filteredErrMs, null);

  // Playback resumes -> immediately returns to playingOut=true with live error
  audio.readyState = 4;
  audio.currentTime = 30.0;
  pl.tick(nowMs);
  const recovered = pl.getStatus(nowMs);
  assert.equal(recovered.playingOut, true);
  assert.equal(recovered.state, 'LOCKED');
  assert.ok(Number.isFinite(recovered.filteredErrMs));

  pl.destroy();
});

test('HlsPhaselock coordinates SEQ and PDT room anchors via public wrapper methods', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const seqHls = {
    latestLevelDetails: {
      targetduration: 10,
      fragments: [
        { sn: 0, cc: 0, start: 0, duration: 10, relurl: 'seg-100.aac', programDateTime: NaN },
        { sn: 1, cc: 0, start: 10, duration: 10, relurl: 'seg-101.aac', programDateTime: NaN },
        { sn: 2, cc: 0, start: 20, duration: 10, relurl: 'seg-102.aac', programDateTime: NaN },
      ],
    },
  };
  const audioA = makeMockAudio(15.0);
  const audioB = makeMockAudio(15.0);

  const plA = new HlsPhaselock({
    targetLatencyMs: 15_000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  const plB = new HlsPhaselock({
    targetLatencyMs: 15_000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });

  plA.attach({ audio: audioA, hls: seqHls, engine: 'hlsjs' });
  const snapA = plA.tick(nowMs);
  assert.equal(snapA.anchorType, 'SEQ');
  const seqAnchor = plA.getSeqAnchor();
  assert.ok(seqAnchor && seqAnchor.segId === 'seg-102.aac');
  assert.equal(plA.getPdtAnchor(), null);

  // Device B adopts A's seqAnchor and also exercises applyExternalPdtAnchor safely
  plB.attach({ audio: audioB, hls: seqHls, engine: 'hlsjs' });
  plB.applyExternalSeqAnchor(seqAnchor);
  assert.equal(plB.applyExternalPdtAnchor(null).adopted, false);
  const snapB = plB.tick(nowMs);
  assert.equal(snapB.anchorType, 'SEQ');
  assert.equal(plB.getStatus().anchorType, 'SEQ');

  plA.destroy();
  plB.destroy();
});

test('HlsPhaselock on iOS Safari Native HLS avoids false live-edge warning inside seekable.end and aborts live-edge-blocked slew', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const warnings = [];

  // Native HLS: startDate is 40s ago, seekable ends at 20.5s (19.5s behind live -> 20s target IS inside seekable!)
  const audio = makeMockAudio(20.0);
  audio.getStartDate = () => new Date(serverBaseMs - 40_000);
  audio.seekable = { length: 1, start: () => 0, end: () => 20.5 };
  audio.buffered = { length: 1, start: () => 0, end: () => 20.5 };

  const pl = new HlsPhaselock({
    targetLatencyMs: 20_000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: true, isMobile: true, isWebkitSafari: true },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
    onWindowWarning: (msg) => warnings.push(msg),
  });
  pl.attach({ audio, hls: null, engine: 'native' });

  // Target (serverNow - 20s) is 500 ms BEHIND seekable.end -> MUST NOT emit false live-edge warning!
  pl.tick(nowMs);
  assert.equal(warnings.length, 0, `unexpected false live-edge warning: ${warnings.join(' | ')}`);

  // Now simulate AVPlayer pinned at live edge 200 ms behind 20s target (seekable.end = 19.8s -> +200 ms err)
  // AND AVPlayer silently clamping playbackRate=1.04 back to 1.0x effective playback speed!
  let sawNativeWarning = false;
  let sawEngage104 = false;
  let abortedBackToUnity = false;
  for (let i = 1; i <= 160; i++) {
    nowMs = i * 50;
    const liveEdgeCt = 19.8 + nowMs / 1000;
    audio.seekable = { length: 1, start: () => 0, end: () => liveEdgeCt };
    audio.currentTime = liveEdgeCt; // pinned at AVPlayer live edge despite playbackRate=1.04!
    pl.tick(nowMs);
    if (warnings.some((w) => w.includes('Safari Native HLS') && w.includes('Auto (hls.js)'))) {
      sawNativeWarning = true;
    }
    if (audio.playbackRate > 1.01) {
      sawEngage104 = true;
    } else if (sawEngage104 && audio.playbackRate === 1.0) {
      abortedBackToUnity = true;
    }
  }

  assert.equal(sawNativeWarning, true, 'expected tailored iOS Safari Native HLS live-edge warning');
  assert.equal(sawEngage104, true, 'expected iOS ballistic engage attempt');
  assert.equal(abortedBackToUnity, true, 'expected ineffective live-edge pass to abort cleanly back to 1.0x');
  assert.equal(pl.iosBallistic.stalledAtCeiling, true);

  pl.destroy();
});

test('HlsPhaselock on iOS hls.js (ManagedMediaSource) adopts shared room pdtAnchor on noisy PDT and locks cleanly', () => {
  let nowMs = 0;
  const serverBaseMs = 1_766_900_000_000;
  const baseEpochMs = serverBaseMs - 40_000;
  const noise = [0, -180, 140, -260, 210, -120, 90, -290, 175, -80];

  const fragments = [];
  for (let i = 0; i < 12; i++) {
    fragments.push({
      sn: 500 + i,
      cc: 1,
      start: i * 4,
      duration: 4,
      programDateTime: baseEpochMs + i * 4000 + noise[i % noise.length],
    });
  }
  const hls = { latestLevelDetails: { targetduration: 4, fragments } };
  const audio = makeMockAudio(19.999); // right near 20s target relative to true smoothed epoch

  const pl = new HlsPhaselock({
    targetLatencyMs: 20_000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: true, isMobile: true, isWebkitSafari: true },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
  });
  pl.attach({ audio, hls, engine: 'hlsjs' });
  // Adopt shared room pdtAnchor matching the true baseEpochMs
  pl.applyExternalPdtAnchor({
    cc: 1,
    sn: 511,
    smoothedStartMs: baseEpochMs + 11 * 4000,
  });

  for (let i = 0; i <= 40; i++) {
    nowMs = i * 50;
    audio.currentTime = 20.0 + nowMs / 1000;
    pl.tick(nowMs);
  }

  const st = pl.getStatus(nowMs);
  assert.equal(st.pdtSmoothing.active, true);
  assert.equal(st.state, 'LOCKED');
  assert.ok(Math.abs(st.filteredErrMs) < 3.0, `expected iOS hls.js to lock < 3 ms with pdtAnchor, got ${st.filteredErrMs}`);

  pl.destroy();
});

test('HlsPhaselock debounces queued worker backlog after CPU stall and detects STALLED on frozen currentTime', () => {
  let nowMs = 1000;
  const serverBaseMs = 1_766_900_000_000;
  const hls = makeMockHls(serverBaseMs - 40_000, 20);
  const audio = makeMockAudio(25.0); // dead on at 16s target when nowMs = 1000
  let tickCount = 0;

  const pl = new HlsPhaselock({
    targetLatencyMs: 16000,
    nowLocal: () => nowMs,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
    clock: makeLockedClock(serverBaseMs, () => nowMs),
    onTick: () => {
      tickCount += 1;
    },
  });
  pl.attach({ audio, hls, engine: 'hlsjs' });

  // Establish steady lock for 1s
  for (let i = 0; i < 20; i++) {
    nowMs += 50;
    audio.currentTime = 24.0 + nowMs / 1000;
    pl.tick(nowMs);
  }
  const ticksBeforeBurst = tickCount;

  // 1. Simulate 25 queued Web Worker callbacks draining over 2.5 ms right after a 1s swap stall
  //    with a +35 ms transient post-stall glitch on audio.currentTime:
  nowMs += 1000;
  for (let k = 0; k < 25; k++) {
    nowMs += 0.1; // 100 microseconds apart
    audio.currentTime = 24.0 + nowMs / 1000 - 0.035; // +35 ms transient
    pl.tick(nowMs);
  }
  assert.equal(
    tickCount - ticksBeforeBurst,
    1,
    `expected 25 queued burst ticks in 2.5 ms to collapse into 1 debounced tick, got ${tickCount - ticksBeforeBurst}`,
  );
  assert.ok(
    Math.abs(pl.getStatus(nowMs).filteredErrMs) < 3.0,
    `queued burst should not defeat median/EMA filter, got ${pl.getStatus(nowMs).filteredErrMs.toFixed(2)} ms`,
  );

  // 2. Freeze audio.currentTime for 4.5 seconds while readyState stays 4 (PipeWire/BT audio hang):
  //    Must NOT inject synthetic +200/+400/+600 ms ramps or seeks, and MUST report STALLED!
  nowMs += 50;
  pl.tick(nowMs); // commit current audio.currentTime as the last healthy tick before freeze
  const ticksBeforeFreeze = tickCount;
  const frozenCt = audio.currentTime;
  for (let i = 1; i <= 90; i++) {
    nowMs += 50;
    audio.currentTime = frozenCt; // frozen!
    pl.tick(nowMs);
  }
  assert.equal(tickCount, ticksBeforeFreeze, 'frozen audio.currentTime must never execute pll.step()');
  assert.equal(pl.pll.seekCount, 0, 'frozen audio.currentTime must not trigger synthetic seeks');
  assert.equal(pl.getStatus(nowMs).state, 'STALLED', 'frozen audio.currentTime for >4s must report STALLED');

  // 3. onAudioRouteChange() clears adaptive jitter memory & rate write timer without wiping crystal drift
  pl.pll.rawJitterEmaMs = 12.0;
  pl.pll.integralRate = 0.00005;
  pl.lastRateWriteMs = nowMs;
  pl.onAudioRouteChange(nowMs);
  assert.equal(pl.pll.rawJitterEmaMs, 0);
  assert.equal(pl.lastRateWriteMs, 0);
  assert.equal(pl.pll.integralRate, 0.00005);

  pl.destroy();
});
