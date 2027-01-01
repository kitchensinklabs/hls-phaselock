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

    // 7. Default server (ALLOW_CUSTOM_STREAMS=false) keeps strict CSP and rejects custom stream URLs
    const strictCsp = idx.headers.get('content-security-policy');
    assert.ok(strictCsp.includes("media-src 'self' blob: https://stream.daz.radio"));
    assert.ok(strictCsp.includes("connect-src 'self' https://stream.daz.radio https://radio.daz.radio"));
    assert.ok(!strictCsp.includes("connect-src 'self' https:;"));

    const defaultRoomSwitch = await fetch(`${base}/api/room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamUrl: 'https://other.radio.org/live.m3u8' }),
    });
    assert.equal(defaultRoomSwitch.status, 403);

    const disabledCustom = await fetch(`${base}/api/room?room=house-alpha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamUrl: 'https://other.radio.org/live.m3u8' }),
    });
    assert.equal(disabledCustom.status, 400);
  } finally {
    server.close();
  }
});

test('Multi-stream Sync Lab (ALLOW_CUSTOM_STREAMS=true): CSP, URL guardrails, streamVersion, rate limit, and streamKey-scoped spread', async () => {
  const { server } = createSyncServer({
    allowCustomStreams: true,
    streamPresets: [
      { name: 'Soma Test', url: 'https://ice.somafm.example/groovesalad.m3u8' },
      { name: 'Bad Preset', url: 'https://100.64.0.1/evil.m3u8' }, // filtered out
    ],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. CSP widens ONLY media-src & connect-src to https:, keeping script-src & object-src strict
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy');
    assert.ok(csp.includes("media-src 'self' blob: https:"));
    assert.ok(csp.includes("connect-src 'self' https:"));
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));

    // 2. Operator presets validated (invalid CGNAT preset dropped)
    const roomInit = await (await fetch(`${base}/api/room?room=lab1`)).json();
    assert.equal(roomInit.allowCustomStreams, true);
    assert.equal(roomInit.streamVersion, 1);
    assert.equal(roomInit.presets.length, 2);
    assert.equal(roomInit.presets[1].name, 'Soma Test');

    // 3. Default room STILL forbids stream switching even when allowCustomStreams=true
    const defSwitch = await fetch(`${base}/api/room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamUrl: 'https://radio.example.org/live.m3u8' }),
    });
    assert.equal(defSwitch.status, 403);

    // 4. Rejects private / Tailscale / IPv6-mapped URLs in private rooms
    for (const bad of [
      'http://radio.example.org/live.m3u8',
      'https://100.64.0.10/live.m3u8',
      'https://[::ffff:127.0.0.1]/live.m3u8',
      'https://user:pass@radio.example.org/live.m3u8',
    ]) {
      const badRes = await fetch(`${base}/api/room?room=lab1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ streamUrl: bad }),
      });
      assert.equal(badRes.status, 400, `expected 400 for ${bad}`);
    }

    // 5. Valid custom URL switches stream, increments server-owned streamVersion (ignoring client version),
    //    clears DAZ nowPlayingUrl, and strips query tokens from streamKey & streamDisplay
    const swRes = await fetch(`${base}/api/room?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        streamUrl: 'https://radio.example.org/live/stream.m3u8?auth=supersecret',
        streamVersion: 999, // MUST be ignored by server
        changedBy: 'Studio Mac',
      }),
    });
    assert.equal(swRes.status, 200);
    const swRoom = await swRes.json();
    assert.equal(swRoom.streamVersion, 2);
    assert.equal(swRoom.streamKey, 'https://radio.example.org/live/stream.m3u8');
    assert.equal(swRoom.streamDisplay, 'radio.example.org/live/stream.m3u8');
    assert.equal(swRoom.streamChangedBy, 'Studio Mac');
    assert.equal(swRoom.nowPlayingUrl, null);

    // 6. Stale streamVersion latency write is rejected with 409 Conflict
    const staleLat = await fetch(`${base}/api/room?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLatencyMs: 12000, streamVersion: 1 }),
    });
    assert.equal(staleLat.status, 409);

    // Current streamVersion latency write succeeds
    const okLat = await fetch(`${base}/api/room?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLatencyMs: 12000, streamVersion: 2 }),
    });
    assert.equal(okLat.status, 200);
    assert.equal((await okLat.json()).targetLatencyMs, 12000);

    // 7. House Spread Δ includes ONLY devices on the room's active streamKey
    await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-new-1',
        name: 'Switched A',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 1.0,
        streamKey: 'https://radio.example.org/live/stream.m3u8',
      }),
    });
    await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-new-2',
        name: 'Switched B',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: -0.5,
        streamKey: 'https://radio.example.org/live/stream.m3u8',
      }),
    });
    const oldStreamTel = await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-old-1',
        name: 'Still On DAZ',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 50.0,
        streamKey: 'https://stream.daz.radio/live/playlist.m3u8',
      }),
    });
    const fleetSnap = (await oldStreamTel.json()).fleet;
    assert.ok(
      Math.abs(fleetSnap.maxSpreadMs - 1.5) < 0.001,
      `device on old streamKey must not corrupt maxSpreadMs: got ${fleetSnap.maxSpreadMs}`,
    );

    // 7b. Shared room pdtAnchor: first valid writer wins, monotonic roll-forward works,
    //     poisoned/stale-version anchors rejected, and stream switch clears anchor!
    const nowWall = Date.now();
    const anchorA = await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-new-1',
        name: 'Switched A',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 0.4,
        pdtSmoothed: true,
        streamKey: 'https://radio.example.org/live/stream.m3u8',
        streamVersion: 2,
        pdtAnchor: { cc: 0, sn: 500, smoothedStartMs: nowWall - 4000 },
      }),
    });
    const anchorAData = await anchorA.json();
    assert.equal(anchorAData.fleet.room.pdtAnchor.sn, 500);
    const ownerId = anchorAData.fleet.room.pdtAnchor.ownerId;

    // Second device with same sn=500 or stale streamVersion=1 cannot overwrite owner's anchor
    const anchorB = await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-new-2',
        name: 'Switched B',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: -0.2,
        pdtSmoothed: true,
        streamKey: 'https://radio.example.org/live/stream.m3u8',
        streamVersion: 2,
        pdtAnchor: { cc: 0, sn: 500, smoothedStartMs: nowWall - 3500 },
      }),
    });
    assert.equal((await anchorB.json()).fleet.room.pdtAnchor.ownerId, ownerId);

    // Owner monotonic forward roll to sn=502 updates cleanly
    const anchorRoll = await fetch(`${base}/api/telemetry?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'dev-new-1',
        name: 'Switched A',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 0.2,
        pdtSmoothed: true,
        streamKey: 'https://radio.example.org/live/stream.m3u8',
        streamVersion: 2,
        pdtAnchor: { cc: 0, sn: 502, smoothedStartMs: nowWall + 4000 },
      }),
    });
    assert.equal((await anchorRoll.json()).fleet.room.pdtAnchor.sn, 502);

    // Switching stream clears pdtAnchor cleanly
    const clearSwitch = await fetch(`${base}/api/room?room=lab1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamUrl: 'https://radio.example.org/live/stream2.m3u8' }),
    });
    assert.equal((await clearSwitch.json()).pdtAnchor, null);

    // 8. Per-room stream switch rate limit triggers 429 after 12 switches/min
    let hit429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await fetch(`${base}/api/room?room=ratelimitroom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ streamUrl: `https://radio.example.org/ch${i}.m3u8` }),
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'expected per-room stream switch rate limit (429)');
  } finally {
    server.close();
  }
});

test('server supports 180s latency clamp, Option B seqAnchor coordination, and strict PDT/SEQ spread isolation', async () => {
  const { server } = createSyncServer({ allowCustomStreams: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const roomUrl = (p) => `${baseUrl}${p}?room=seq-test`;
    const headers = { 'Content-Type': 'application/json', Origin: baseUrl };

    // 1. Switch private room to a PDT-less HTTPS stream
    const sw = await fetch(roomUrl('/api/room'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        streamUrl: 'https://hls.kqed.org/kqed-iheart/playlist.m3u8',
        changedBy: 'Chrome',
      }),
    });
    assert.equal(sw.status, 200);
    const roomAfterSwitch = await sw.json();
    const ver = roomAfterSwitch.streamVersion;
    assert.equal(roomAfterSwitch.seqAnchor, null);

    // 2. Verify latency clamp now supports 4s..180s (e.g. 56s SomaFM & 180s max)
    const lat56 = await fetch(roomUrl('/api/room'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetLatencyMs: 56000, streamVersion: ver }),
    });
    assert.equal((await lat56.json()).targetLatencyMs, 56000);

    const latOver = await fetch(roomUrl('/api/room'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetLatencyMs: 250000, streamVersion: ver }),
    });
    assert.equal((await latOver.json()).targetLatencyMs, 180000);

    // 3. Stale streamVersion cannot write seqAnchor
    const now = Date.now();
    const staleRes = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-stale',
        name: 'Stale',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 0.5,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver - 1,
        seqAnchor: { cc: 0, sn: 2, segId: 'seg-100.aac', anchorMs: now - 10_000 },
      }),
    });
    const staleBody = await staleRes.json();
    assert.equal(staleBody.fleet.room.seqAnchor, null);

    // 4. First valid SEQ writer wins
    const devARes = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-a',
        name: 'Device A',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 1.0,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
        seqAnchor: { cc: 0, sn: 2, segId: 'seg-100.aac', anchorMs: now - 10_000 },
      }),
    });
    const devABody = await devARes.json();
    assert.equal(devABody.fleet.room.seqAnchor.segId, 'seg-100.aac');
    const ownerId = devABody.fleet.room.seqAnchor.ownerId;

    // 5. Non-LOCKED Device B cannot roll seqAnchor forward
    const devBNonLocked = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-b',
        name: 'Device B',
        playing: true,
        state: 'SLEWING',
        anchorType: 'SEQ',
        filteredErrMs: 4.5,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
        seqAnchor: { cc: 0, sn: 3, segId: 'seg-101.aac', anchorMs: now - 1000 },
      }),
    });
    const devBBody = await devBNonLocked.json();
    assert.equal(devBBody.fleet.room.seqAnchor.segId, 'seg-100.aac');
    assert.equal(devBBody.fleet.room.seqAnchor.ownerId, ownerId);
    // SEQ devices on stream (dev-stale 0.5, dev-a 1.0, dev-b 4.5) -> spreadAnchorType === 'SEQ', spread === 4.0 ms
    assert.equal(devBBody.fleet.spreadAnchorType, 'SEQ');
    assert.equal(devBBody.fleet.maxSpreadMs, 4);

    // 6. LOCKED owner can roll forward monotonically; rollback and cc-griefing (cc=999999) are rejected
    const devARoll = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-a',
        name: 'Device A',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 1.0,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
        seqAnchor: { cc: 0, sn: 3, segId: 'seg-101.aac', anchorMs: now },
      }),
    });
    assert.equal((await devARoll.json()).fleet.room.seqAnchor.segId, 'seg-101.aac');

    // Griefing: non-LOCKED or LOCKED client jumping cc to 999999 must be rejected!
    for (const griefState of ['SLEWING', 'LOCKED']) {
      const griefRes = await fetch(roomUrl('/api/telemetry'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'griefer',
          name: 'Griefer',
          playing: true,
          state: griefState,
          anchorType: 'SEQ',
          filteredErrMs: 0.5,
          streamKey: roomAfterSwitch.streamKey,
          streamVersion: ver,
          seqAnchor: { cc: 999999, sn: 1, segId: 'poison.aac', anchorMs: now },
        }),
      });
      const gBody = await griefRes.json();
      assert.equal(gBody.fleet.room.seqAnchor.cc, 0, `expected cc=999999 grief (${griefState}) rejected`);
      assert.equal(gBody.fleet.room.seqAnchor.segId, 'seg-101.aac');
    }

    // Legitimate next discontinuity (cc === cur.cc + 1) from a LOCKED client succeeds
    const ccNextRes = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-a',
        name: 'Device A',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 1.0,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
        seqAnchor: { cc: 1, sn: 4, segId: 'seg-102.aac', anchorMs: now + 1000 },
      }),
    });
    const ccNextBody = await ccNextRes.json();
    assert.equal(ccNextBody.fleet.room.seqAnchor.cc, 1);
    assert.equal(ccNextBody.fleet.room.seqAnchor.segId, 'seg-102.aac');

    // Public default room ignores seqAnchor writes AND blocks pdtAnchor cc=999999 griefing
    const defSeqRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'def-seq',
        name: 'Default SEQ',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 0.5,
        seqAnchor: { cc: 0, sn: 2, segId: 'ignored.aac', anchorMs: now },
      }),
    });
    assert.equal((await defSeqRes.json()).fleet.room.seqAnchor, null);

    // Seed valid pdtAnchor with rewriteMode=true on default room, verify cc=999999 grief rejected,
    // brief SLEWING on owner does NOT hijack ownership, and GET /api/room serves rewriteMode
    const pdtSeed = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'def-pdt',
        name: 'Default PDT',
        playing: true,
        state: 'LOCKED',
        pdtSmoothed: true,
        filteredErrMs: 0.5,
        pdtAnchor: { cc: 1, sn: 500, smoothedStartMs: now - 5000, rewriteMode: true },
      }),
    });
    const pdtSeedBody = await pdtSeed.json();
    assert.equal(pdtSeedBody.fleet.room.pdtAnchor.cc, 1);
    assert.equal(pdtSeedBody.fleet.room.pdtAnchor.rewriteMode, true);
    const pdtOwnerId = pdtSeedBody.fleet.room.pdtAnchor.ownerId;

    // Owner briefly enters SLEWING -> another LOCKED device must NOT hijack anchor ownership within 12s
    await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'def-pdt',
        name: 'Default PDT',
        playing: true,
        state: 'SLEWING',
        pdtSmoothed: true,
        filteredErrMs: 7.2,
      }),
    });
    const hijackTry = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'def-peer',
        name: 'Default Peer',
        playing: true,
        state: 'LOCKED',
        pdtSmoothed: true,
        filteredErrMs: 0.4,
        pdtAnchor: { cc: 1, sn: 501, smoothedStartMs: now - 1000, rewriteMode: false },
      }),
    });
    const hijackBody = await hijackTry.json();
    assert.equal(hijackBody.fleet.room.pdtAnchor.ownerId, pdtOwnerId, 'brief SLEWING must not hijack pdtAnchor ownership');
    assert.equal(hijackBody.fleet.room.pdtAnchor.sn, 500);

    const pdtGrief = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'def-grief',
        name: 'Default Griefer',
        playing: true,
        state: 'LOCKED',
        pdtSmoothed: true,
        filteredErrMs: 0.5,
        pdtAnchor: { cc: 999999, sn: 1, smoothedStartMs: now },
      }),
    });
    assert.equal((await pdtGrief.json()).fleet.room.pdtAnchor.cc, 1);

    const defRoomGet = await (await fetch(`${baseUrl}/api/room`)).json();
    assert.equal(defRoomGet.pdtAnchor.cc, 1);
    assert.equal(defRoomGet.pdtAnchor.rewriteMode, true);

    const devABack = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-a',
        name: 'Device A',
        playing: true,
        state: 'LOCKED',
        anchorType: 'SEQ',
        filteredErrMs: 1.0,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
        seqAnchor: { cc: 1, sn: 2, segId: 'seg-100.aac', anchorMs: now - 10_000 },
      }),
    });
    assert.equal((await devABack.json()).fleet.room.seqAnchor.segId, 'seg-102.aac');

    // 7. Strict PDT vs SEQ spread isolation: adding 1 PDT device must NOT mix into SEQ spread!
    const mixedRes = await fetch(roomUrl('/api/telemetry'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dev-pdt',
        name: 'Device PDT',
        playing: true,
        state: 'LOCKED',
        anchorType: 'PDT',
        filteredErrMs: -50.0,
        streamKey: roomAfterSwitch.streamKey,
        streamVersion: ver,
      }),
    });
    const mixedBody = await mixedRes.json();
    // 1 PDT + 2 SEQ -> never mixes PDT & SEQ; maxSpreadMs is null when pdtDevs === 1
    assert.equal(mixedBody.fleet.maxSpreadMs, null);

    // 8. Switching stream clears seqAnchor
    const sw2 = await fetch(roomUrl('/api/room'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        streamUrl: 'https://hls.somafm.com/hls/groovesalad/FLAC/program.m3u8',
        changedBy: 'Chrome',
      }),
    });
    assert.equal((await sw2.json()).seqAnchor, null);
  } finally {
    server.close();
  }
});

test('server exposes preset slugs and enforces private-room roomVolume validation, clamping, and monotonic versions', async () => {
  const { server } = createSyncServer({
    allowCustomStreams: true,
    streamPresets: JSON.stringify([
      { name: 'Radio France · FIP (HiFi)', url: 'https://stream.radiofrance.fr/fip/fip_hifi.m3u8' },
    ]),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const headers = { 'Content-Type': 'application/json', Origin: baseUrl };

    // 1. GET /api/room exposes preset slugs and default roomVolume state
    const defGet = await (await fetch(`${baseUrl}/api/room`)).json();
    assert.equal(defGet.roomVolume, 0.85);
    assert.equal(defGet.roomVolumeVersion, 1);
    assert.equal(defGet.roomVolumeChangedBy, null);
    assert.deepEqual(
      defGet.presets.map((p) => p.slug),
      ['daz-radio', 'radio-france-fip-hifi'],
    );

    // 2. Default public room rejects roomVolume mutations with 403
    const defPost = await fetch(`${baseUrl}/api/room`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ roomVolume: 0.5, changedBy: 'Chrome' }),
    });
    assert.equal(defPost.status, 403);

    // 3. Private room rejects invalid non-number / non-finite roomVolume with 400
    for (const bad of ['0.5', null, true, {}]) {
      const badRes = await fetch(`${baseUrl}/api/room?room=vol-room`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ roomVolume: bad }),
      });
      assert.equal(badRes.status, 400);
    }

    // 4. Private room clamps [0, 1], rounds to 2 decimals, increments roomVolumeVersion, and records changedBy
    const set42 = await fetch(`${baseUrl}/api/room?room=vol-room`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ roomVolume: 0.426, changedBy: 'Living Room iPad' }),
    });
    assert.equal(set42.status, 200);
    const body42 = await set42.json();
    assert.equal(body42.roomVolume, 0.43);
    assert.equal(body42.roomVolumeVersion, 2);
    assert.equal(body42.roomVolumeChangedBy, 'Living Room iPad');

    // No-op write with identical volume does not bump roomVolumeVersion
    const noop = await fetch(`${baseUrl}/api/room?room=vol-room`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ roomVolume: 0.43, changedBy: 'Other' }),
    });
    assert.equal((await noop.json()).roomVolumeVersion, 2);

    // Clamp above 1 -> 1.0, below 0 -> 0.0
    const clampHi = await fetch(`${baseUrl}/api/room?room=vol-room`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ roomVolume: 2.5, changedBy: 'Host' }),
    });
    const bodyHi = await clampHi.json();
    assert.equal(bodyHi.roomVolume, 1);
    assert.equal(bodyHi.roomVolumeVersion, 3);

    const clampLo = await fetch(`${baseUrl}/api/room?room=vol-room`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ roomVolume: -0.4, changedBy: 'Host' }),
    });
    const bodyLo = await clampLo.json();
    assert.equal(bodyLo.roomVolume, 0);
    assert.equal(bodyLo.roomVolumeVersion, 4);

    // Default room remains untouched at 0.85 / v1
    const defAfter = await (await fetch(`${baseUrl}/api/room`)).json();
    assert.equal(defAfter.roomVolume, 0.85);
    assert.equal(defAfter.roomVolumeVersion, 1);
  } finally {
    server.close();
  }
});
