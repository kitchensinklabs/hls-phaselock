import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSyncServer } from '../server.mjs';

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('Security hardening: CORS, CSRF, DNS rebinding, headers, crash safety, privacy, static containment, and caps', async () => {
  const { server } = createSyncServer({ targetLatencyMs: 16000 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. No wildcard CORS on any endpoint by default
    for (const p of ['/api/time', '/api/room']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    }

    // 2. DNS rebinding blocked (421); Tailscale Serve *.ts.net allowed (200)
    const rebind = await rawHttpRequest({
      port,
      path: '/api/room',
      headers: { Host: 'attacker.example.com:8789' },
    });
    assert.equal(rebind.status, 421);

    const tsServe = await rawHttpRequest({
      port,
      path: '/api/time?seq=42',
      headers: {
        Host: '127.0.0.1:8789',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'radio-box.example-tailnet.ts.net:8789',
      },
    });
    assert.equal(tsServe.status, 200);
    assert.equal(JSON.parse(tsServe.body).seq, 42);

    // 3. CSRF & cross-origin protections
    const textPlainPost = await fetch(`${base}/api/room`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ targetLatencyMs: 24000 }),
    });
    assert.equal(textPlainPost.status, 415);

    const crossOriginPost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/room',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetLatencyMs: 24000 }),
    });
    assert.equal(crossOriginPost.status, 403);

    const crossSiteFetchMeta = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/telemetry',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'x', name: 'Evil' }),
    });
    assert.equal(crossSiteFetchMeta.status, 403);

    const crossOriginSse = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/events',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example',
      },
    });
    assert.equal(crossOriginSse.status, 403);

    // 4. Malformed Host / protocol-relative URL never crashes server
    const badHost = await rawHttpRequest({
      port,
      path: '/api/time',
      headers: { Host: 'bad host!!!' },
    });
    assert.equal(badHost.status, 421);

    const protoRel = await rawHttpRequest({
      port,
      path: '//evil.example/foo',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(protoRel.status, 400);

    // Server still alive!
    const stillAlive = await fetch(`${base}/api/time`);
    assert.equal(stillAlive.status, 200);

    // 5. Security headers & CSP on HTML + static ticker worker
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /worker-src 'self' blob:/);

    const workerRes = await fetch(`${base}/lib/ticker-worker.js`);
    assert.equal(workerRes.status, 200);

    const whglRes = await fetch(`${base}/vendor/whitehatgl.js`);
    assert.equal(whglRes.status, 200);
    assert.equal(whglRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(whglRes.headers.get('content-type') ?? '', /application\/javascript/);

    // 6. Privacy: no lanAddresses in /api/room; raw deviceId never broadcast; anti-eviction
    const roomRes = await fetch(`${base}/api/room`);
    const roomJson = await roomRes.json();
    assert.equal('lanAddresses' in roomJson, false);

    const secretId = 'secret-device-key-999';
    const tel1 = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: secretId,
        name: 'Studio\u202EMac\u0007',
        engine: 'hlsjs',
        playing: true,
        state: 'LOCKED',
        filteredErrMs: 1e100, // should be clamped to 60000
        playbackRate: 999, // should be clamped to 2.0
      }),
    });
    assert.equal(tel1.status, 200);
    const tel1Json = await tel1.json();
    assert.notEqual(tel1Json.selfId, secretId);
    assert.equal(tel1Json.fleet.devices.length, 1);
    const pubDev = tel1Json.fleet.devices[0];
    assert.equal(pubDev.id, tel1Json.selfId);
    assert.equal(pubDev.name, 'StudioMac'); // BiDi + BEL stripped
    assert.equal(pubDev.filteredErrMs, 60000);
    assert.equal(pubDev.playbackRate, 2.0);

    // Attempting to evict the device using its public broadcasted ID must NOT delete it
    const fakeEvict = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: pubDev.id, leaving: true }),
    });
    const fakeEvictJson = await fakeEvict.json();
    assert.equal(fakeEvictJson.fleet.devices.length, 1);

    // Crafted non-string/toString payload, non-object JSON, oversized payload, and bad seq
    const weirdPayload = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'weird-1', name: { toString: 1 } }),
    });
    assert.equal(weirdPayload.status, 200);
    const weirdJson = await weirdPayload.json();
    assert.equal(weirdJson.fleet.devices.find((d) => d.id === weirdJson.selfId).name, 'Browser');

    const arrayBody = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[1,2,3]',
    });
    assert.equal(arrayBody.status, 400);

    const tooBig = await fetch(`${base}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'big', pad: 'x'.repeat(20000) }),
    });
    assert.equal(tooBig.status, 413);

    const badSeq = await fetch(`${base}/api/time?seq=<script>alert(1)</script>`);
    const badSeqJson = await badSeq.json();
    assert.equal('seq' in badSeqJson, false);

    // 7. Static file containment, dotfiles, directory 404, and HEAD support
    const trav1 = await rawHttpRequest({
      port,
      path: '/%2e%2e/server.mjs',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.ok(trav1.status === 403 || trav1.status === 404);
    assert.doesNotMatch(trav1.body, /createSyncServer/);

    // Encoded slash (%2f) bypasses WHATWG URL normalization — caught by decodeURIComponent + segment/realpath check
    const trav2 = await rawHttpRequest({
      port,
      path: '/%2e%2e%2fserver.mjs',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(trav2.status, 403);
    const dotfile = await fetch(`${base}/.env`);
    assert.equal(dotfile.status, 403);
    const dirReq = await fetch(`${base}/lib/`);
    assert.equal(dirReq.status, 404);
    const headVendor = await rawHttpRequest({
      port,
      method: 'HEAD',
      path: '/vendor/hls.min.js',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(headVendor.status, 200);
    assert.equal(headVendor.body, '');
    assert.ok(Number(headVendor.headers['content-length']) > 100_000);

    // 8. Cap MAX_DEVICES (32) returns 429 on 33rd unique device
    let got429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${base}/api/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: `cap-dev-${i}`, name: `Dev ${i}` }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'expected 429 once MAX_DEVICES cap is reached');
  } finally {
    server.close();
  }
});
