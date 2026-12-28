import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTimeServer } from '../time-server.mjs';

function rawReq({ port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test('Standalone time-server serves monotonic /api/time, CORS, HEAD, healthz, Host check, and rate limit', async () => {
  const { server } = createTimeServer({
    corsOrigin: 'https://daz.radio',
    allowedHosts: ['time.daz.radio'],
    targetLatencyMs: 16000,
    maxRequestsPerMinute: 4,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // Health check
    const health = await rawReq({ port, path: '/healthz' });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });

    // DNS-rebinding Host rejection
    const evilHost = await rawReq({ port, path: '/api/time', headers: { Host: 'evil.example' } });
    assert.equal(evilHost.status, 421);

    // Allowed reverse-proxied Host + CORS preflight
    const preflight = await rawReq({
      port,
      method: 'OPTIONS',
      path: '/api/time',
      headers: { Host: '127.0.0.1', 'X-Forwarded-Host': 'time.daz.radio' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://daz.radio');
    assert.equal(preflight.headers['cross-origin-resource-policy'], 'cross-origin');

    // GET /api/time returns monotonic t1 <= t2 + no-store
    const tRes = await rawReq({
      port,
      path: '/api/time?seq=7',
      headers: { Host: 'time.daz.radio' },
    });
    assert.equal(tRes.status, 200);
    assert.match(tRes.headers['cache-control'] ?? '', /no-store/);
    const payload = JSON.parse(tRes.body);
    assert.equal(payload.seq, 7);
    assert.equal(payload.targetLatencyMs, 16000);
    assert.ok(Number.isFinite(payload.t1) && payload.t2 >= payload.t1);

    // HEAD /api/time returns 200 with empty body
    const headRes = await rawReq({ port, method: 'HEAD', path: '/api/time' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, '');

    // POST /api/time rejected with 405
    const postRes = await rawReq({ port, method: 'POST', path: '/api/time' });
    assert.equal(postRes.status, 405);

    // Unknown path -> 404
    const notFound = await rawReq({ port, path: '/unknown' });
    assert.equal(notFound.status, 404);

    // Rate limiting kicks in after 4 requests/min (we already made 2: GET + HEAD)
    assert.equal((await rawReq({ port, path: '/api/time' })).status, 200);
    assert.equal((await rawReq({ port, path: '/api/time' })).status, 200);
    assert.equal((await rawReq({ port, path: '/api/time' })).status, 429);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
