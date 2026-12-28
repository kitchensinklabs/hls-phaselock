import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getHlsPlayingDateMs,
  getHlsWindowInfo,
  setPreservesPitch,
} from '../public/lib/hls-clock.js';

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
