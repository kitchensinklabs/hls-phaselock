/**
 * Standalone, zero-dependency SNTP `/api/time` micro-server for production deployments.
 *
 * Use this when your radio frontend (e.g. daz.radio) is hosted on a static/edge host
 * (such as Cloudflare Pages or Vercel) whose edge runtime freezes Date.now() between I/O
 * calls, and you want a dedicated persistent clock endpoint on your stream/radio VPS
 * (e.g. https://time.daz.radio/api/time).
 *
 * Environment variables:
 *   HOST              Bind address (default: 127.0.0.1)
 *   PORT              Listen port  (default: 8790)
 *   CORS_TIME_ORIGIN  Allowed frontend origin (e.g. https://daz.radio)
 *   ALLOWED_HOSTS     Comma-separated allowed Host / X-Forwarded-Host hostnames
 *   TARGET_LATENCY_MS Optional default targetLatencyMs advertised in /api/time (default: 20000)
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MonotonicWallClock } from './server.mjs';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function extractHostname(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const raw = hostHeader.split(',')[0].trim().toLowerCase();
  if (!raw || raw.length > 255 || /[\s/\\@#?]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return null;
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return raw.slice(1, end);
  }
  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx !== -1) {
    const portPart = raw.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
    return raw.slice(0, colonIdx);
  }
  return raw;
}

class SlidingWindowLimiter {
  constructor(windowMs, maxRequests) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.buckets = new Map();
  }

  allow(key, nowMs) {
    let entry = this.buckets.get(key);
    if (!entry || nowMs - entry.windowStart >= this.windowMs) {
      entry = { windowStart: nowMs, count: 0 };
      this.buckets.set(key, entry);
      if (this.buckets.size > 4096) {
        for (const [k, v] of this.buckets.entries()) {
          if (nowMs - v.windowStart >= this.windowMs) this.buckets.delete(k);
        }
      }
    }
    entry.count += 1;
    return entry.count <= this.maxRequests;
  }
}

export function createTimeServer(options = {}) {
  const clock = options.clock ?? new MonotonicWallClock();
  const corsOrigin = options.corsOrigin ?? process.env.CORS_TIME_ORIGIN ?? null;
  const targetLatencyMs = Number(
    options.targetLatencyMs ?? process.env.TARGET_LATENCY_MS ?? 20000,
  );
  const extraAllowedHosts = new Set(
    (options.allowedHosts ?? (process.env.ALLOWED_HOSTS ? process.env.ALLOWED_HOSTS.split(',') : []))
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const limiter = new SlidingWindowLimiter(
    60_000,
    options.maxRequestsPerMinute ?? 1200,
  );

  const slewTimer = setInterval(() => clock.slewTowardSystemClock(), 5000);
  slewTimer.unref?.();

  function isAllowedHost(hostname) {
    if (!hostname) return false;
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
    if (hostname.endsWith('.ts.net') && /^[a-z0-9-]+(\.[a-z0-9-]+)+\.ts\.net$/.test(hostname)) {
      return true;
    }
    return extraAllowedHosts.has(hostname);
  }

  function getClientKey(req) {
    const remote = req.socket?.remoteAddress ?? 'unknown';
    if (isLoopbackAddress(remote) && typeof req.headers['x-forwarded-for'] === 'string') {
      const forwarded = req.headers['x-forwarded-for'].split(',')[0].trim();
      if (forwarded) return forwarded;
    }
    return remote;
  }

  function corsHeaders() {
    if (!corsOrigin) {
      return { 'Cross-Origin-Resource-Policy': 'same-origin' };
    }
    return {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      Vary: 'Origin',
    };
  }

  const server = http.createServer((req, res) => {
    try {
      const t1 = clock.now();
      const fromLoopback = isLoopbackAddress(req.socket?.remoteAddress);
      const hostname = extractHostname(
        (fromLoopback ? req.headers['x-forwarded-host'] : undefined) ?? req.headers.host,
      );
      if (!isAllowedHost(hostname)) {
        res.writeHead(421, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Misdirected request');
        return;
      }

      const rawUrl = req.url ?? '/';
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
        res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
        return;
      }
      const url = new URL(rawUrl, 'http://localhost');

      if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        const body = JSON.stringify({ ok: true });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      if (url.pathname === '/api/time') {
        if (req.method === 'OPTIONS') {
          if (corsOrigin) {
            res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders() });
            res.end();
            return;
          }
          res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
          res.end();
          return;
        }

        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
          res.end();
          return;
        }

        if (!limiter.allow(getClientKey(req), t1)) {
          const body = JSON.stringify({ error: 'Rate limit exceeded' });
          res.writeHead(429, {
            ...SECURITY_HEADERS,
            ...corsHeaders(),
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(req.method === 'HEAD' ? undefined : body);
          return;
        }

        const rawSeq = url.searchParams.get('seq');
        const seq = rawSeq && /^\d{1,10}$/.test(rawSeq) ? Number(rawSeq) : undefined;
        const t2 = clock.now();
        const body = JSON.stringify({
          t1,
          t2,
          ...(seq !== undefined ? { seq } : {}),
          ...(Number.isFinite(targetLatencyMs) ? { targetLatencyMs } : {}),
        });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          ...corsHeaders(),
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal server error');
      }
    }
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 8_000;
  server.keepAliveTimeout = 15_000;
  server.on('close', () => clearInterval(slewTimer));

  return { server, clock };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8790);
  const { server } = createTimeServer();
  server.listen(port, host, () => {
    console.log(`hls-phaselock time server listening on http://${host}:${port}/api/time`);
  });
}
