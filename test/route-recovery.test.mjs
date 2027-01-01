import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioRouteRecovery } from '../public/lib/route-recovery.js';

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

  // Must NOT spin further retries after NotAllowedError
  clk.advance(10_000);
  await new Promise((r) => setTimeout(r, 0));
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
