import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioRouteRecovery } from '../public/lib/route-recovery.js';
import { HlsPhaselock } from '../public/lib/phaselock.js';

function makeFakeClockAndTimers() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && t.at < earliestAt) {
            earliestAt = t.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const t = timers.get(earliestId);
        timers.delete(earliestId);
        now = t.at;
        t.fn();
      }
      now = target;
    },
  };
}

function makeFakeEmitter() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(map.get(type) ?? [])]) fn();
    },
  };
}

function makeFakeAudio() {
  const emitter = makeFakeEmitter();
  let playCalls = 0;
  let playBehavior = async () => {};
  const audio = {
    ...emitter,
    paused: false,
    ended: false,
    currentTime: 20.0,
    setPlayBehavior(fn) {
      playBehavior = fn;
    },
    getPlayCalls: () => playCalls,
    play() {
      playCalls += 1;
      return Promise.resolve().then(() => playBehavior(audio));
    },
  };
  return audio;
}

test('AudioRouteRecovery auto-resumes after unexpected Bluetooth/OS pause with backoff, and strictly ignores intentional stop', async () => {
  const clk = makeFakeClockAndTimers();
  const audio = makeFakeAudio();
  const mediaDevices = makeFakeEmitter();
  const events = [];

  const rec = new AudioRouteRecovery({
    audio,
    mediaDevices,
    nowLocal: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    onRouteChanged: (e) => events.push(['route', e.reason]),
    onRecovered: (e) => events.push(['recovered', e.reason]),
    onNeedsUserGesture: (e) => events.push(['gesture', e.reason]),
    onHardRecover: (e) => events.push(['hard', e.reason, e.level]),
  });

  // 1. Intentional stop (active=false): pause must NEVER trigger play()
  audio.paused = true;
  audio.emit('pause');
  clk.advance(5000);
  await Promise.resolve();
  assert.equal(audio.getPlayCalls(), 0);

  // 2. Playing + unexpected OS pause (e.g. BT headphones disconnected):
  //    First attempt fails with transient AbortError, second attempt succeeds!
  audio.paused = false;
  rec.setPlaying(true);
  let attempt = 0;
  audio.setPlayBehavior(async (el) => {
    attempt += 1;
    if (attempt === 1) {
      const err = new Error('sink busy');
      err.name = 'AbortError';
      throw err;
    }
    el.paused = false;
    el.emit('playing');
  });

  audio.paused = true;
  audio.emit('pause');
  assert.deepEqual(events[0], ['route', 'unexpected-pause']);

  // 250 ms -> attempt 1 (AbortError)
  clk.advance(250);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 1);
  assert.equal(audio.paused, true);

  // +900 ms -> attempt 2 (succeeds!)
  clk.advance(900);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 2);
  assert.equal(audio.paused, false);
  assert.ok(events.some((e) => e[0] === 'recovered' && e[1] === 'unexpected-pause'));

  // 3. Explicit Stop cancels any pending recovery and suppresses immediate teardown pause
  rec.setPlaying(false);
  audio.paused = true;
  audio.emit('pause');
  clk.advance(5000);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 2);

  rec.destroy();
});

test('AudioRouteRecovery handles NotAllowedError gracefully via onNeedsUserGesture without spinning', async () => {
  const clk = makeFakeClockAndTimers();
  const audio = makeFakeAudio();
  const gestures = [];

  const rec = new AudioRouteRecovery({
    audio,
    mediaDevices: null,
    nowLocal: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    onNeedsUserGesture: (e) => gestures.push(e.reason),
  });

  rec.setPlaying(true);
  audio.setPlayBehavior(async () => {
    const err = new Error('User gesture required');
    err.name = 'NotAllowedError';
    throw err;
  });

  audio.paused = true;
  audio.emit('pause');
  clk.advance(250);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 1);
  assert.deepEqual(gestures, ['unexpected-pause']);

  // Must NOT spin further retries after NotAllowedError (even across checkHealth ticks)
  clk.advance(10_000);
  rec.checkHealth({ nowMs: clk.now(), isStalled: false, playingOut: false, paused: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 1);

  // Explicit markAwaitingUserGesture() also pauses background retries cleanly
  rec.awaitingUserGesture = false;
  rec.markAwaitingUserGesture();
  assert.equal(rec.awaitingUserGesture, true);
  clk.advance(15_000);
  rec.checkHealth({ nowMs: clk.now(), isStalled: false, playingOut: false, paused: true });
  assert.equal(audio.getPlayCalls(), 1);

  rec.destroy();
});

test('AudioRouteRecovery debounces devicechange bursts, resumes AudioContext, and catches silently wedged PipeWire sinks', async () => {
  const clk = makeFakeClockAndTimers();
  const audio = makeFakeAudio();
  const mediaDevices = makeFakeEmitter();
  const ctxEmitter = makeFakeEmitter();
  let ctxResumes = 0;
  const fakeCtx = {
    ...ctxEmitter,
    state: 'running',
    resume() {
      ctxResumes += 1;
      fakeCtx.state = 'running';
      return Promise.resolve();
    },
  };
  const routeEvents = [];
  const hardEvents = [];

  const rec = new AudioRouteRecovery({
    audio,
    mediaDevices,
    getAudioContext: () => fakeCtx,
    nowLocal: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    onRouteChanged: (e) => routeEvents.push(e.reason),
    onHardRecover: (e) => hardEvents.push(e),
  });
  rec.attachAudioContext(fakeCtx);
  rec.setPlaying(true);

  // 1. AudioContext interrupted/suspended -> auto-resumes
  fakeCtx.state = 'interrupted';
  fakeCtx.emit('statechange');
  assert.equal(ctxResumes, 1);

  // 2. Burst of 3 Bluetooth devicechange events in 150 ms -> coalesces into 1 debounce firing
  fakeCtx.state = 'suspended';
  mediaDevices.emit('devicechange');
  clk.advance(50);
  mediaDevices.emit('devicechange');
  clk.advance(50);
  mediaDevices.emit('devicechange');
  clk.advance(300);
  assert.deepEqual(routeEvents, ['devicechange']);
  assert.equal(ctxResumes, 2);

  // 3. audio.paused stays false, BUT currentTime freezes across the 1.8s post-switch check ->
  //    triggers level 'nudge' hard recovery!
  clk.advance(1800);
  assert.equal(hardEvents.length, 1);
  assert.deepEqual(hardEvents[0], { reason: 'devicechange-stall', level: 'nudge' });

  // 4. Cooldown blocks immediate re-trigger, then escalating STALLED checks hit 'media' -> 'reload' -> cap at 3
  rec.checkHealth({ nowMs: clk.now(), isStalled: true, playingOut: false, paused: false });
  assert.equal(hardEvents.length, 1, 'cooldown must prevent rapid duplicate hard recoveries');

  clk.advance(12_500);
  rec.checkHealth({ nowMs: clk.now(), isStalled: true, playingOut: false, paused: false });
  assert.deepEqual(hardEvents[1], { reason: 'stalled-output', level: 'media' });

  clk.advance(12_500);
  rec.checkHealth({ nowMs: clk.now(), isStalled: true, playingOut: false, paused: false });
  assert.deepEqual(hardEvents[2], { reason: 'stalled-output', level: 'reload' });

  // 4th consecutive failure is capped (never infinite loops when network is offline)
  clk.advance(12_500);
  rec.checkHealth({ nowMs: clk.now(), isStalled: true, playingOut: false, paused: false });
  assert.equal(hardEvents.length, 3);

  // Once healthy playback resumes for >= 2s, consecutive counter resets cleanly!
  rec.checkHealth({ nowMs: clk.now(), isStalled: false, playingOut: true, paused: false });
  clk.advance(2500);
  rec.checkHealth({ nowMs: clk.now(), isStalled: false, playingOut: true, paused: false });
  assert.equal(rec.consecutiveRecoveries, 0);

  // Audio error event also triggers bounded recovery
  clk.advance(12_500);
  audio.emit('error');
  assert.equal(hardEvents.length, 4);
  assert.deepEqual(hardEvents[3], { reason: 'audio-error', level: 'nudge' });

  rec.destroy();
  // Destroyed controller ignores all events
  audio.emit('error');
  assert.equal(hardEvents.length, 4);
});

test('AudioRouteRecovery covers suppressPauseBriefly, audio.ended, devicechange-while-paused, and retry exhaustion escalation', async () => {
  const clk = makeFakeClockAndTimers();
  const audio = makeFakeAudio();
  const mediaDevices = makeFakeEmitter();
  const hardEvents = [];

  const rec = new AudioRouteRecovery({
    audio,
    mediaDevices,
    nowLocal: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    onHardRecover: (e) => hardEvents.push(e),
  });

  rec.setPlaying(true);

  // 1. suppressPauseBriefly ignores internal teardown/kick pauses
  rec.suppressPauseBriefly(500);
  audio.paused = true;
  audio.emit('pause');
  clk.advance(400);
  assert.equal(audio.getPlayCalls(), 0);

  // 2. audio.ended is ignored
  clk.advance(200);
  audio.ended = true;
  audio.emit('pause');
  clk.advance(1000);
  assert.equal(audio.getPlayCalls(), 0);
  audio.ended = false;

  // 3. devicechange while audio is already paused triggers retry ladder; exhausting all 3 retries escalates to onHardRecover
  audio.setPlayBehavior(async () => {
    const err = new Error('transient');
    err.name = 'AbortError';
    throw err;
  });
  mediaDevices.emit('devicechange');
  clk.advance(300); // debounce fires -> schedules retry 1 (250ms)
  clk.advance(250);
  await new Promise((r) => setTimeout(r, 0));
  clk.advance(900);
  await new Promise((r) => setTimeout(r, 0));
  clk.advance(2200);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(audio.getPlayCalls(), 3);
  assert.deepEqual(hardEvents, [{ reason: 'devicechange', level: 'nudge' }]);

  rec.destroy();
});

// ============================================================================
// End-to-End Closed-Loop Simulations: AudioRouteRecovery + real HlsPhaselock
// ============================================================================

function makeClosedLoopRig({
  windowSec = 28,
  targetLatencyMs = 14000,
  initialHwLatencyMs = 180,
  crystalSkewPpm = 25,
} = {}) {
  const clk = makeFakeClockAndTimers();
  const t0 = clk.now();
  const serverEpochMs = 1_780_000_000_000;
  const streamStartUtcMs = serverEpochMs - 30_000; // liveEndSec = 30 at t=0

  let hwLatencyMs = initialHwLatencyMs;
  let sinkAvailable = true;
  let sinkWedged = false;
  let startLoadCalls = 0;
  let recoverMediaCalls = 0;
  let clampJumps = 0;
  let reloadCalls = 0;
  let playWhileEvictedCalls = 0;

  const mediaDevices = makeFakeEmitter();
  const audioEmitter = makeFakeEmitter();

  const getWindowBounds = () => {
    const elapsedSec = (clk.now() - t0) / 1000;
    const end = 30 + elapsedSec;
    const start = end - windowSec;
    return { start, end };
  };

  const audio = {
    ...audioEmitter,
    paused: false,
    ended: false,
    seeking: false,
    playbackRate: 1.0,
    preservesPitch: false,
    currentTime: 30 - targetLatencyMs / 1000, // start near target
    get readyState() {
      const { start, end } = getWindowBounds();
      // Realistic MSE eviction: if currentTime fell behind seekable.start, buffer is gone
      if (this.currentTime < start || this.currentTime > end + 0.5) return 1;
      return 4;
    },
    get seekable() {
      const { start, end } = getWindowBounds();
      return {
        length: 1,
        start: () => start,
        end: () => end,
      };
    },
    play() {
      const { start } = getWindowBounds();
      if (this.currentTime < start) {
        playWhileEvictedCalls += 1;
        const err = new Error('MSE buffer evicted at currentTime');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      if (!sinkAvailable) {
        const err = new Error('OS audio sink unavailable');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      this.paused = false;
      return Promise.resolve().then(() => {
        this.emit('playing');
      });
    },
    pause() {
      if (!this.paused) {
        this.paused = true;
        this.emit('pause');
      }
    },
  };

  const makeFragments = () => {
    const { start, end } = getWindowBounds();
    const firstSn = Math.floor(start / 4);
    const lastSn = Math.ceil(end / 4);
    const frags = [];
    for (let sn = firstSn; sn <= lastSn; sn++) {
      const fStart = sn * 4;
      frags.push({
        sn,
        cc: 0,
        start: fStart,
        startPTS: fStart,
        end: fStart + 4,
        duration: 4,
        programDateTime: streamStartUtcMs + fStart * 1000,
      });
    }
    return frags;
  };

  const hls = {
    currentLevel: 0,
    get latestLevelDetails() {
      return { fragments: makeFragments(), targetduration: 4 };
    },
    get levels() {
      return [{ details: this.latestLevelDetails }];
    },
    startLoad() {
      startLoadCalls += 1;
    },
    recoverMediaError() {
      recoverMediaCalls += 1;
    },
  };

  const fakeClock = {
    now: (localMs = clk.now()) => serverEpochMs + (localMs - t0),
    start() {},
    stop() {},
    sampleOnce: async () => {},
    getStatus: () => ({
      offsetMs: 0,
      rttMs: 12,
      jitterMs: 1,
      skewPpm: 0,
      sampleCount: 16,
      lastSampleAgeMs: 500,
    }),
  };

  const phaselock = new HlsPhaselock({
    clock: fakeClock,
    targetLatencyMs,
    getHardwareLatencyMs: () => hwLatencyMs,
    nowLocal: clk.now,
    isDocumentHidden: () => false,
    browser: { isFirefox: false, isIos: false, isMobile: false, isWebkitSafari: false },
  });
  phaselock.attach({ audio, hls, engine: 'hlsjs' });

  const clampAudioInsideLiveSeekable = () => {
    const { start, end } = getWindowBounds();
    if (audio.currentTime < start + 0.5 || audio.currentTime > end - 0.25) {
      const targetSec = Math.max(4, targetLatencyMs / 1000);
      audio.currentTime = Math.max(start + 0.5, Math.min(end - 1.0, end - targetSec));
      hls.startLoad();
      clampJumps += 1;
      return true;
    }
    return false;
  };

  const events = [];
  const rec = new AudioRouteRecovery({
    audio,
    mediaDevices,
    nowLocal: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    onRouteChanged: (e) => {
      events.push(['route', e.reason, clk.now() - t0]);
      phaselock.onAudioRouteChange(clk.now());
    },
    onBeforeResume: () => {
      clampAudioInsideLiveSeekable();
    },
    onRecovered: (e) => {
      events.push(['recovered', e.reason, clk.now() - t0]);
      clampAudioInsideLiveSeekable();
      if (audio.readyState < 3) hls.startLoad();
    },
    onNeedsUserGesture: (e) => {
      events.push(['gesture', e.reason, clk.now() - t0]);
    },
    onHardRecover: (e) => {
      events.push(['hard', e.reason, e.level, clk.now() - t0]);
      if (e.level === 'nudge') {
        rec.suppressPauseBriefly(600);
        clampAudioInsideLiveSeekable();
        if (!audio.paused) audio.pause();
        clk.setTimer(() => {
          // Nudging reopens the OS sink (clears wedged PipeWire output)
          if (sinkAvailable) sinkWedged = false;
          audio.play().catch(() => {});
        }, 80);
      } else if (e.level === 'media') {
        rec.suppressPauseBriefly(600);
        clampAudioInsideLiveSeekable();
        hls.recoverMediaError();
        audio.play().catch(() => {});
      } else {
        reloadCalls += 1;
        rec.setPlaying(false, { preserveRecoveryCount: true });
        clampAudioInsideLiveSeekable();
        phaselock.attach({ audio, hls, engine: 'hlsjs' });
        rec.setPlaying(true, { preserveRecoveryCount: true });
        rec.suppressPauseBriefly(800);
        audio.play().catch(() => {});
      }
    },
  });
  rec.setPlaying(true);

  let healthAccumMs = 0;
  async function stepMs(totalMs) {
    const step = 50;
    const steps = Math.round(totalMs / step);
    for (let i = 0; i < steps; i++) {
      if (!audio.paused && !sinkWedged && audio.readyState >= 3) {
        audio.currentTime += (step / 1000) * audio.playbackRate * (1 + crystalSkewPpm / 1e6);
      }
      clk.advance(step);
      await Promise.resolve();
      await Promise.resolve();
      phaselock.tick(clk.now());
      healthAccumMs += step;
      if (healthAccumMs >= 1000) {
        healthAccumMs = 0;
        const st = phaselock.getStatus(clk.now());
        rec.checkHealth({
          nowMs: clk.now(),
          isStalled: st.state === 'STALLED',
          playingOut: st.playingOut,
          paused: audio.paused,
        });
      }
    }
  }

  return {
    clk,
    audio,
    hls,
    mediaDevices,
    phaselock,
    rec,
    events,
    stepMs,
    getWindowBounds,
    setHwLatencyMs: (v) => {
      hwLatencyMs = v;
    },
    setSinkAvailable: (v) => {
      sinkAvailable = v;
    },
    setSinkWedged: (v) => {
      sinkWedged = v;
    },
    getMetrics: () => ({
      startLoadCalls,
      recoverMediaCalls,
      clampJumps,
      reloadCalls,
      playWhileEvictedCalls,
    }),
    destroy: () => {
      rec.destroy();
      phaselock.destroy();
    },
  };
}

test('Simulation: graceful hot-swap (Bluetooth 180ms <-> Wired Speakers 20ms) keeps playing and re-locks < 3 ms', async () => {
  const rig = makeClosedLoopRig({ initialHwLatencyMs: 180 });

  // 1. Acquire & lock on Bluetooth headphones (180 ms)
  await rig.stepMs(20_000);
  let st = rig.phaselock.getStatus(rig.clk.now());
  assert.equal(st.state, 'LOCKED');
  assert.ok(Math.abs(st.filteredErrMs) < 3, `expected initial BT lock < 3ms, got ${st.filteredErrMs}`);

  // Inject simulated BT jitter memory before hot-swap to verify onAudioRouteChange clears it
  rig.phaselock.pll.rawJitterEmaMs = 9.5;

  // 2. Graceful switch to wired speakers (no pause, latency drops 180ms -> 20ms)
  rig.setHwLatencyMs(20);
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(350);
  assert.ok(
    rig.phaselock.pll.rawJitterEmaMs < 1.0,
    `devicechange must reset stale 9.5ms BT jitter EMA, got ${rig.phaselock.pll.rawJitterEmaMs}`,
  );

  // Playback stays continuous and re-locks cleanly on wired speakers
  await rig.stepMs(20_000);
  st = rig.phaselock.getStatus(rig.clk.now());
  assert.equal(rig.audio.paused, false);
  assert.equal(st.state, 'LOCKED');
  assert.ok(Math.abs(st.filteredErrMs) < 3, `expected speaker re-lock < 3ms, got ${st.filteredErrMs}`);
  assert.equal(
    rig.events.filter((e) => e[0] === 'hard').length,
    0,
    'graceful hot-swap should not trigger any hard recovery',
  );

  // 3. Graceful switch back to Bluetooth headphones (20ms -> 180ms)
  rig.setHwLatencyMs(180);
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(20_000);
  st = rig.phaselock.getStatus(rig.clk.now());
  assert.equal(rig.audio.paused, false);
  assert.equal(st.state, 'LOCKED');
  assert.ok(Math.abs(st.filteredErrMs) < 3, `expected BT re-lock < 3ms, got ${st.filteredErrMs}`);
  assert.equal(rig.events.filter((e) => e[0] === 'hard').length, 0);

  rig.destroy();
});

test('Simulation: brief Bluetooth disconnect & reconnect auto-resumes and re-locks < 3 ms under both event orderings', async () => {
  // Ordering A: OS pauses first -> sink busy for 1.0s -> devicechange when fallback sink ready
  const rigA = makeClosedLoopRig({ initialHwLatencyMs: 180 });
  await rigA.stepMs(15_000);
  assert.equal(rigA.phaselock.getStatus(rigA.clk.now()).state, 'LOCKED');

  rigA.setSinkAvailable(false);
  rigA.audio.pause();
  await rigA.stepMs(1000);
  assert.equal(rigA.audio.paused, true);

  rigA.setHwLatencyMs(20);
  rigA.setSinkAvailable(true);
  rigA.mediaDevices.emit('devicechange');
  await rigA.stepMs(20_000);

  const stA = rigA.phaselock.getStatus(rigA.clk.now());
  assert.equal(rigA.audio.paused, false);
  assert.equal(stA.state, 'LOCKED');
  assert.ok(Math.abs(stA.filteredErrMs) < 3, `Ordering A failed to re-lock: ${stA.filteredErrMs}`);
  assert.equal(rigA.events.filter((e) => e[0] === 'hard').length, 0);
  rigA.destroy();

  // Ordering B: devicechange fires first -> 150 ms later OS pauses -> sink ready after 1.1 s
  const rigB = makeClosedLoopRig({ initialHwLatencyMs: 20 });
  await rigB.stepMs(15_000);
  assert.equal(rigB.phaselock.getStatus(rigB.clk.now()).state, 'LOCKED');

  rigB.setSinkAvailable(false);
  rigB.mediaDevices.emit('devicechange');
  await rigB.stepMs(150);
  rigB.audio.pause();
  await rigB.stepMs(950);

  rigB.setHwLatencyMs(180);
  rigB.setSinkAvailable(true);
  await rigB.stepMs(20_000);

  const stB = rigB.phaselock.getStatus(rigB.clk.now());
  assert.equal(rigB.audio.paused, false);
  assert.equal(stB.state, 'LOCKED');
  assert.ok(Math.abs(stB.filteredErrMs) < 3, `Ordering B failed to re-lock: ${stB.filteredErrMs}`);
  rigB.destroy();
});

test('Simulation: prolonged 25s device loss evicts 28s seekable buffer, clamps before play on return, and caps permanent outages', async () => {
  const rig = makeClosedLoopRig({ windowSec: 28, targetLatencyMs: 14000, initialHwLatencyMs: 180 });
  await rig.stepMs(15_000);
  assert.equal(rig.phaselock.getStatus(rig.clk.now()).state, 'LOCKED');

  // 1. Walk out of Bluetooth range for 25 seconds (longer than remaining back-buffer on 28s window!)
  rig.setSinkAvailable(false);
  rig.audio.pause();
  await rig.stepMs(25_000);

  // Confirm audio.currentTime truly fell behind live seekable.start(0) (evicted!)
  const boundsBeforeReturn = rig.getWindowBounds();
  assert.ok(
    rig.audio.currentTime < boundsBeforeReturn.start || rig.getMetrics().clampJumps > 0,
    'expected prolonged outage to outrun the 28s sliding window',
  );
  assert.equal(rig.audio.paused, true);
  assert.equal(rig.getMetrics().playWhileEvictedCalls, 0, 'must never call play() on an evicted seekable range');

  // 2. Walk back into Bluetooth range -> OS fires devicechange
  rig.setSinkAvailable(true);
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(20_000);

  const st = rig.phaselock.getStatus(rig.clk.now());
  assert.equal(rig.audio.paused, false, 'playback must auto-resume after 25s outage');
  assert.equal(st.state, 'LOCKED', `expected LOCKED after 25s outage recovery, got ${st.state}`);
  assert.ok(Math.abs(st.filteredErrMs) < 3, `expected re-lock < 3ms, got ${st.filteredErrMs}`);
  assert.equal(rig.rec.consecutiveRecoveries, 0, 'recovery counter must reset after healthy playback');
  assert.equal(rig.getMetrics().playWhileEvictedCalls, 0, 'onBeforeResume must clamp before every play()');
  assert.ok(rig.getMetrics().clampJumps >= 1, 'seekable clamp must have jumped currentTime into live window');

  // 3. Permanent outage (60s with no devicechange): must escalate nudge -> media -> reload and STOP (no infinite reload loop!)
  const hardCountBefore = rig.events.filter((e) => e[0] === 'hard').length;
  const reloadsBefore = rig.getMetrics().reloadCalls;
  rig.setSinkAvailable(false);
  rig.audio.pause();
  await rig.stepMs(60_000);

  const hardDuringPermanent = rig.events.slice(0).filter((e) => e[0] === 'hard').slice(hardCountBefore);
  assert.deepEqual(
    hardDuringPermanent.map((e) => e[2]),
    ['nudge', 'media', 'reload'],
    'permanent outage must escalate strictly once through nudge -> media -> reload and cap at 3',
  );
  assert.equal(rig.getMetrics().reloadCalls - reloadsBefore, 1, 'must never enter an infinite reload loop');

  // 4. Even after hitting cap=3 during permanent outage, a fresh devicechange when BT finally returns
  //    grants a clean budget and recovers playback!
  rig.setSinkAvailable(true);
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(20_000);
  assert.equal(rig.audio.paused, false, 'fresh devicechange after permanent outage cap must recover');
  assert.equal(rig.phaselock.getStatus(rig.clk.now()).state, 'LOCKED');

  rig.destroy();
});

test('Simulation: flapping Bluetooth + wedged PipeWire sink recovers cleanly with bounded retries and re-locks < 3 ms', async () => {
  const rig = makeClosedLoopRig({ initialHwLatencyMs: 180 });
  await rig.stepMs(15_000);
  assert.equal(rig.phaselock.getStatus(rig.clk.now()).state, 'LOCKED');

  // Rapid 3x Bluetooth flap over 5 seconds (disconnect -> reconnect -> disconnect -> wedged reconnect)
  rig.setSinkAvailable(false);
  rig.audio.pause();
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(1200);

  rig.setSinkAvailable(true);
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(600);

  rig.setSinkAvailable(false);
  rig.audio.pause();
  rig.mediaDevices.emit('devicechange');
  await rig.stepMs(1500);

  // Final reconnect succeeds, BUT simulates a silently wedged PipeWire/A2DP sink
  // (audio.paused becomes false, yet currentTime stays frozen until 'nudge' reopens sink)
  rig.setSinkAvailable(true);
  rig.setSinkWedged(true);
  rig.audio.paused = false;
  rig.mediaDevices.emit('devicechange');

  // Wait for debounce (300ms) + post-switch stall check (1800ms) + nudge (80ms) + PLL re-lock
  await rig.stepMs(20_000);

  const st = rig.phaselock.getStatus(rig.clk.now());
  assert.equal(rig.audio.paused, false);
  assert.equal(st.state, 'LOCKED', `expected LOCKED after wedged sink nudge, got ${st.state}`);
  assert.ok(Math.abs(st.filteredErrMs) < 3, `expected re-lock < 3ms, got ${st.filteredErrMs}`);
  assert.ok(
    rig.events.some((e) => e[0] === 'hard' && e[1] === 'devicechange-stall' && e[2] === 'nudge'),
    'post-switch stall detector must catch silently wedged sink and trigger nudge',
  );
  assert.ok(
    rig.events.filter((e) => e[0] === 'hard').length <= 3,
    'flapping Bluetooth must keep hard recoveries strictly bounded',
  );
  assert.equal(rig.rec.consecutiveRecoveries, 0, 'recovery counter must reset after 2s healthy playback');

  rig.destroy();
});
