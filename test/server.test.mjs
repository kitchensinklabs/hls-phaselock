import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncServer } from '../server.mjs';
import { ClockSync } from '../public/lib/clock-sync.js';

test('Sync server /api/time, /api/room, /api/telemetry, and vendored hls.js work end-to-end', async () => {
  const { server } = createSyncServer({ targetLatencyMs: 16000 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. /api/time returns monotonic sub-ms timestamps & no-store headers
    const r1 = await fetch(`${base}/api/time?seq=1`);
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get('cache-control') ?? '', /no-store/);
    const d1 = await r1.json();
    assert.ok(Number.isFinite(d1.t1) && Number.isFinite(d1.t2));
    assert.ok(d1.t2 >= d1.t1);
    assert.equal(d1.targetLatencyMs, 16000);

    // 2. ClockSync locks cleanly against live /api/time
    const clock = new ClockSync({
      endpoint: `${base}/api/time`,
      burstCount: 6,
      burstSpacingMs: 15,
    });
    for (let i = 0; i < 6; i++) {
      await clock.sampleOnce();
    }
    const status = clock.getStatus();
    assert.equal(status.locked, true);
    assert.ok(status.minRttMs < 20, `unexpected localhost RTT: ${status.minRttMs} ms`);
    assert.ok(Math.abs(clock.now() - Date.now()) < 50);

    // 3. Room latency update clamps and persists
    const rRoom = await fetch(`${base}/api/room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLatencyMs: 20000 }),
    });
    const room = await rRoom.json();
    assert.equal(room.targetLatencyMs, 20000);

    // 4. Live multi-device discovery: Device A connects SSE first, THEN Device B connects.
    //    Verify Device A receives Device B live over SSE (no reload) AND telemetry POST returns fleet.
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    async function readNextFleetEvent() {
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE stream closed unexpectedly');
        buf += decoder.decode(value, { stream: true });
        const idx = buf.indexOf('\n\n');
        if (idx !== -1) {
          const chunk = buf.slice(0, idx);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) return JSON.parse(dataLine.slice(6));
          buf = buf.slice(idx + 2);
        }
      }
    }

    // Initial SSE snapshot (0 devices)
    const snap0 = await readNextFleetEvent();
    assert.equal(snap0.devices.length, 0);

    // Device A reports telemetry -> returns fleet in response AND pushes SSE update
    const telA = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-a',
        name: 'Living Room Mac',
        engine: 'hlsjs',
        playing: true,
        syncEnabled: true,
        state: 'LOCKED',
        filteredErrMs: 1.2,
        playbackRate: 1.00004,
      }),
    });
    const telAJson = await telA.json();
    assert.equal(telAJson.ok, true);
    assert.equal(telAJson.fleet.devices.length, 1);
    const snap1 = await readNextFleetEvent();
    assert.equal(snap1.devices.length, 1);

    // Device B connects while Device A's SSE stream is still open!
    const telB = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-b',
        name: 'Kitchen iPhone',
        engine: 'hlsjs',
        playing: true,
        syncEnabled: true,
        state: 'LOCKED',
        filteredErrMs: -0.8,
        playbackRate: 0.99996,
      }),
    });
    const telBJson = await telB.json();
    assert.equal(telBJson.fleet.devices.length, 2);
    assert.ok(Math.abs(telBJson.fleet.maxSpreadMs - 2.0) < 0.001);

    // Device A's existing SSE stream MUST receive Device B immediately without reloading!
    const snap2 = await readNextFleetEvent();
    ac.abort();
    assert.equal(snap2.devices.length, 2);
    assert.ok(Math.abs(snap2.maxSpreadMs - 2.0) < 0.001);

    // 5. Static index + vendored hls.min.js serve 200 OK
    const idx = await fetch(`${base}/`);
    assert.equal(idx.status, 200);
    const hlsRes = await fetch(`${base}/vendor/hls.min.js`);
    assert.equal(hlsRes.status, 200);
    const hlsBuf = await hlsRes.arrayBuffer();
    assert.ok(hlsBuf.byteLength > 100_000);

    // 6. Optional private ?room=<id> scoping isolates devices & target latency completely
    const invalidRoom = await fetch(`${base}/api/room?room=bad%20room!`);
    assert.equal(invalidRoom.status, 400);

    const alphaRoomPost = await fetch(`${base}/api/room?room=house-alpha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLatencyMs: 24000 }),
    });
    assert.equal(alphaRoomPost.status, 200);
    assert.equal((await alphaRoomPost.json()).targetLatencyMs, 24000);

    // Separate room house-beta must remain isolated at default 16000 ms
    const betaRoomGet = await fetch(`${base}/api/room?room=house-beta`);
    assert.equal((await betaRoomGet.json()).targetLatencyMs, 16000);

    const alphaTel = await fetch(`${base}/api/telemetry?room=house-alpha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'alpha-dev-1',
        name: 'Alpha Speaker',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 0.4,
      }),
    });
    const alphaData = await alphaTel.json();
    assert.equal(alphaData.fleet.devices.length, 1);
    assert.equal(alphaData.fleet.devices[0].name, 'Alpha Speaker');

    const betaTel = await fetch(`${base}/api/telemetry?room=house-beta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'beta-dev-1',
        name: 'Beta Speaker',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: -0.2,
        pdtSmoothed: true,
      }),
    });
    const betaData = await betaTel.json();
    assert.equal(betaData.fleet.devices.length, 1);
    assert.equal(betaData.fleet.devices[0].pdtSmoothed, true);

    // Paused/stalled device must be accepted with PAUSED/STALLED state and excluded from maxSpreadMs
    const betaDev2 = await fetch(`${base}/api/telemetry?room=house-beta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'beta-dev-2',
        name: 'Beta Active',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 1.8,
      }),
    });
    assert.ok(Math.abs((await betaDev2.json()).fleet.maxSpreadMs - 2.0) < 0.001);

    const betaStalled = await fetch(`${base}/api/telemetry?room=house-beta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'beta-dev-3',
        name: 'Beta Paused Tab',
        engine: 'hlsjs',
        playing: true,
        state: 'STALLED',
        filteredErrMs: -45.0,
      }),
    });
    const betaStalledData = await betaStalled.json();
    const stalledRow = betaStalledData.fleet.devices.find((d) => d.name === 'Beta Paused Tab');
    assert.equal(stalledRow.state, 'STALLED');
    assert.ok(
      Math.abs(betaStalledData.fleet.maxSpreadMs - 2.0) < 0.001,
      `STALLED device must not inflate maxSpreadMs: got ${betaStalledData.fleet.maxSpreadMs}`,
    );
  } finally {
    server.close();
  }
});
