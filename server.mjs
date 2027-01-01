import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  validateStreamUrl,
  sanitizeStreamKey,
  slugifyPresetName,
} from './public/lib/stream-url.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const HLS_DIST = path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');

const MAX_DEVICES = 32;
const MAX_SSE_CLIENTS = 32;
const MAX_ROOMS = 64;
const MAX_SSE_BACKPRESSURE_BYTES = 65536;
const MAX_BODY_BYTES = 8192;
const BODY_TIMEOUT_MS = 5000;

const ALLOWED_ENGINES = new Set(['hlsjs', 'native', 'none', 'unknown', 'test']);
const ALLOWED_PITCH_MODES = new Set(['off', 'auto', 'always']);
const ALLOWED_ANCHOR_TYPES = new Set(['PDT', 'SEQ', 'NONE']);
const ALLOWED_STATES = new Set([
  'IDLE',
  'ACQUIRING',
  'SEEKING',
  'SLEWING',
  'LOCKED',
  'PAUSED',
  'STALLED',
  'UNSYNCED',
  'ERROR',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function buildHtmlCsp({ allowCustomStreams = false, streamOrigins = [], nowPlayingOrigin = null } = {}) {
  const mediaOrigins = allowCustomStreams
    ? ["'self'", 'blob:', 'https:']
    : ["'self'", 'blob:', ...new Set(streamOrigins)];
  const connectOrigins = allowCustomStreams
    ? ["'self'", 'https:']
    : ["'self'", ...new Set([...streamOrigins, ...(nowPlayingOrigin ? [nowPlayingOrigin] : [])])];
  const imgOrigins = ["'self'", ...(nowPlayingOrigin ? [nowPlayingOrigin] : [])];

  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    `media-src ${mediaOrigins.join(' ')}`,
    `connect-src ${connectOrigins.join(' ')}`,
    `img-src ${imgOrigins.join(' ')}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

function parseOperatorPresets(rawPresets) {
  if (!rawPresets) return [];
  let parsed = rawPresets;
  if (typeof rawPresets === 'string') {
    try {
      parsed = JSON.parse(rawPresets);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const item of parsed.slice(0, 16)) {
    if (!item || typeof item !== 'object') continue;
    const v = validateStreamUrl(item.url, { allowCustom: true });
    if (!v.ok) continue;
    const name = sanitizeText(item.name, 40, v.hostname);
    out.push({
      name,
      url: v.url,
      origin: v.origin,
      streamKey: v.streamKey,
      displayLabel: v.displayLabel,
      isDaz: false,
    });
  }
  return out;
}

/**
 * High-resolution monotonic wall clock anchored to Date.now() at startup.
 * Avoids 1 ms integer truncation and sudden OS NTP step jumps during a session,
 * while gently slewing toward OS Date.now() if the host clock drifts.
 */
export class MonotonicWallClock {
  constructor() {
    this.anchorWallMs = Date.now();
    this.anchorHrNs = process.hrtime.bigint();
  }

  now() {
    const elapsedMs = Number(process.hrtime.bigint() - this.anchorHrNs) / 1e6;
    return this.anchorWallMs + elapsedMs;
  }

  slewTowardSystemClock() {
    const current = this.now();
    const sys = Date.now();
    const diff = sys - current;
    if (Math.abs(diff) > 10000) {
      this.anchorWallMs = sys;
      this.anchorHrNs = process.hrtime.bigint();
      return;
    }
    const step = Math.max(-0.5, Math.min(0.5, diff * 0.05));
    this.anchorWallMs += step;
  }
}

export function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const [name, entries] of Object.entries(nets)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addrs.push({ iface: name, address: entry.address });
      }
    }
  }
  return addrs;
}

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

function clampFinite(val, min, max, fallback) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function sanitizeText(val, maxLen, fallback) {
  if (typeof val !== 'string') return fallback;
  // Strip ASCII C0/C1 control chars and Unicode BiDi override formatting characters
  const cleaned = val
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

class SlidingWindowRateLimiter {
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
      if (this.buckets.size > 512) {
        for (const [k, v] of this.buckets.entries()) {
          if (nowMs - v.windowStart >= this.windowMs) this.buckets.delete(k);
        }
      }
    }
    entry.count += 1;
    return entry.count <= this.maxRequests;
  }
}

export function createSyncServer(options = {}) {
  const bindHost = options.host ?? '127.0.0.1';
  const clock = options.clock ?? new MonotonicWallClock();
  const idSalt = crypto.randomBytes(32);
  const serverBootId = crypto.randomBytes(4).toString('hex');
  const corsTimeOrigin = options.corsTimeOrigin ?? process.env.CORS_TIME_ORIGIN ?? null;
  const allowCustomStreams =
    options.allowCustomStreams ?? process.env.ALLOW_CUSTOM_STREAMS === 'true';
  const extraAllowedHosts = new Set(
    (options.allowedHosts ?? (process.env.ALLOWED_HOSTS ? process.env.ALLOWED_HOSTS.split(',') : []))
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const localLanIps =
    bindHost === '0.0.0.0' ? new Set(getLanAddresses().map((a) => a.address)) : new Set();

  const publicRealPromise = fs.realpath(PUBLIC_DIR);
  const hlsRealPromise = fs.realpath(HLS_DIST).catch(() => null);

  const slewTimer = setInterval(() => clock.slewTowardSystemClock(), 5000);
  slewTimer.unref?.();

  const rawDefaultStreamUrl =
    options.streamUrl ?? process.env.DEFAULT_STREAM_URL ?? 'https://stream.daz.radio/live/playlist.m3u8';
  const defaultStreamCheck = validateStreamUrl(rawDefaultStreamUrl, { allowCustom: true });
  const defaultStreamInfo = defaultStreamCheck.ok
    ? defaultStreamCheck
    : validateStreamUrl('https://stream.daz.radio/live/playlist.m3u8', { allowCustom: true });
  const defaultStreamUrl = defaultStreamInfo.url;
  const defaultNowPlayingUrl =
    options.nowPlayingUrl ?? 'https://radio.daz.radio/api/nowplaying/daz';
  const defaultNowPlayingOrigin = (() => {
    try {
      return new URL(defaultNowPlayingUrl).origin.toLowerCase();
    } catch {
      return null;
    }
  })();
  const envTargetLatency = Number(process.env.TARGET_LATENCY_MS);
  const defaultTargetLatencyMs =
    options.targetLatencyMs ??
    (Number.isFinite(envTargetLatency)
      ? Math.round(Math.max(4000, Math.min(180000, envTargetLatency)))
      : 20000);

  const extraPresets = parseOperatorPresets(options.streamPresets ?? process.env.STREAM_PRESETS);
  const presets = [
    {
      name: 'DAZ Radio',
      url: defaultStreamUrl,
      origin: defaultStreamInfo.origin,
      streamKey: defaultStreamInfo.streamKey,
      displayLabel: defaultStreamInfo.displayLabel,
      isDaz: defaultStreamInfo.hostname === 'stream.daz.radio',
    },
    ...extraPresets.filter((p) => p.url !== defaultStreamUrl),
  ];
  const presetUrlSet = new Set(presets.map((p) => p.url));
  const publicPresets = presets.map(({ origin: _origin, ...pub }) => ({
    ...pub,
    slug: slugifyPresetName(pub.name),
  }));
  const htmlCsp = buildHtmlCsp({
    allowCustomStreams,
    streamOrigins: presets.map((p) => p.origin),
    nowPlayingOrigin: defaultNowPlayingOrigin,
  });

  function createRoomBucket(roomId) {
    return {
      id: roomId,
      state: {
        roomId,
        serverBootId,
        streamUrl: defaultStreamUrl,
        streamKey: defaultStreamInfo.streamKey,
        streamDisplay: defaultStreamInfo.displayLabel,
        streamVersion: 1,
        streamChangedBy: null,
        nowPlayingUrl: defaultNowPlayingUrl,
        targetLatencyMs: defaultTargetLatencyMs,
        roomVolume: 0.85,
        roomVolumeVersion: 1,
        roomVolumeChangedBy: null,
        allowCustomStreams,
        presets: publicPresets,
        pdtAnchor: null,
        seqAnchor: null,
        updatedAt: clock.now(),
      },
      devices: new Map(),
      sseClients: new Set(),
      fleetDirty: false,
      broadcastTimer: null,
      lastActiveMs: clock.now(),
    };
  }

  /** @type {Map<string, ReturnType<typeof createRoomBucket>>} */
  const rooms = new Map();
  const defaultRoom = createRoomBucket('default');
  rooms.set('default', defaultRoom);

  // Backwards-compatible handles for callers/tests inspecting the default room
  const roomState = defaultRoom.state;
  const devices = defaultRoom.devices;

  // Per-client & per-room rate limiters (generous for multi-tab households, stops flood/DoS)
  const roomLimiter = new SlidingWindowRateLimiter(60_000, 60);
  const streamSwitchLimiter = new SlidingWindowRateLimiter(60_000, 12);
  const telemetryLimiter = new SlidingWindowRateLimiter(60_000, 600);
  const timeLimiter = new SlidingWindowRateLimiter(60_000, 1200);

  function parseRoomId(url) {
    const raw = url.searchParams.get('room');
    if (raw === null || raw === '') return 'default';
    return /^[a-zA-Z0-9_-]{1,32}$/.test(raw) ? raw : null;
  }

  function getOrCreateRoom(roomId) {
    let room = rooms.get(roomId);
    if (room) {
      room.lastActiveMs = clock.now();
      return room;
    }
    if (rooms.size >= MAX_ROOMS) {
      // Evict any idle empty non-default rooms before rejecting
      const now = clock.now();
      for (const [id, r] of rooms.entries()) {
        if (id !== 'default' && r.devices.size === 0 && r.sseClients.size === 0 && now - r.lastActiveMs > 15_000) {
          if (r.broadcastTimer) clearTimeout(r.broadcastTimer);
          rooms.delete(id);
        }
      }
      if (rooms.size >= MAX_ROOMS) return null;
    }
    room = createRoomBucket(roomId);
    rooms.set(roomId, room);
    return room;
  }

  function totalSseClientCount() {
    let n = 0;
    for (const r of rooms.values()) n += r.sseClients.size;
    return n;
  }

  function publicIdFor(secretId) {
    return crypto.createHmac('sha256', idSalt).update(secretId).digest('hex').slice(0, 12);
  }

  function isAllowedHost(hostname) {
    if (!hostname) return false;
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
    if (hostname.endsWith('.ts.net') && /^[a-z0-9-]+(\.[a-z0-9-]+)+\.ts\.net$/.test(hostname)) {
      return true;
    }
    if (extraAllowedHosts.has(hostname)) return true;
    if (localLanIps.has(hostname)) return true;
    return false;
  }

  function getEffectiveHostname(req) {
    const fromLoopback = isLoopbackAddress(req.socket?.remoteAddress);
    const forwarded = fromLoopback ? req.headers['x-forwarded-host'] : undefined;
    return extractHostname(forwarded ?? req.headers.host);
  }

  function getClientRateKey(req) {
    const remote = req.socket?.remoteAddress ?? 'unknown';
    if (isLoopbackAddress(remote) && typeof req.headers['x-forwarded-for'] === 'string') {
      const forwarded = req.headers['x-forwarded-for'].split(',')[0].trim();
      if (forwarded) return forwarded;
    }
    return remote;
  }

  function isSameOriginBrowserRequest(req, effectiveHostname) {
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return false;
    }
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string') {
      if (originHeader === 'null') return false;
      try {
        const parsedOrigin = new URL(originHeader);
        const originHost = extractHostname(parsedOrigin.host);
        if (!originHost || originHost !== effectiveHostname) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  function pruneStaleDevices(room = defaultRoom) {
    const now = clock.now();
    let changed = false;
    for (const [id, dev] of room.devices.entries()) {
      if (now - dev.lastSeenMs > 12000) {
        room.devices.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function pruneExpiredAnchors(room, nowMs = clock.now()) {
    if (room.state.pdtAnchor && nowMs - room.state.pdtAnchor.updatedAt > 45_000) {
      room.state.pdtAnchor = null;
    }
    if (room.state.seqAnchor && nowMs - room.state.seqAnchor.updatedAt > 45_000) {
      room.state.seqAnchor = null;
    }
  }

  function getFleetSnapshot(room = defaultRoom) {
    pruneStaleDevices(room);
    pruneExpiredAnchors(room);
    // Never broadcast raw writable secret device IDs — only non-reversible publicIds
    const list = [...room.devices.values()]
      .map(({ secretId: _secret, ...pub }) => pub)
      .sort((a, b) => a.name.localeCompare(b.name));
    const activeOnStream = list.filter(
      (d) =>
        d.playing &&
        d.state !== 'PAUSED' &&
        d.state !== 'STALLED' &&
        (!d.streamKey || d.streamKey === room.state.streamKey) &&
        Number.isFinite(d.filteredErrMs),
    );
    // Keep PDT and SEQ (room-relative) spread strictly separated (never mix anchor types)
    const pdtDevs = activeOnStream.filter((d) => d.anchorType !== 'SEQ');
    const seqDevs = activeOnStream.filter((d) => d.anchorType === 'SEQ');
    let spreadAnchorType = null;
    let maxSpreadMs = null;
    if (pdtDevs.length >= 2) {
      spreadAnchorType = 'PDT';
      const errs = pdtDevs.map((d) => d.filteredErrMs);
      maxSpreadMs = Math.max(...errs) - Math.min(...errs);
    } else if (seqDevs.length >= 2 && pdtDevs.length === 0) {
      spreadAnchorType = 'SEQ';
      const errs = seqDevs.map((d) => d.filteredErrMs);
      maxSpreadMs = Math.max(...errs) - Math.min(...errs);
    } else if (pdtDevs.length === 1) {
      spreadAnchorType = 'PDT';
    } else if (seqDevs.length === 1) {
      spreadAnchorType = 'SEQ';
    }
    return {
      serverTimeMs: clock.now(),
      room: room.state,
      devices: list,
      maxSpreadMs,
      spreadAnchorType,
    };
  }

  function broadcast(room, eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of room.sseClients) {
      if (res.destroyed || res.writableEnded) {
        room.sseClients.delete(res);
        continue;
      }
      // Drop stalled slow-reading SSE clients before outbound buffers can grow unbounded
      if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        room.sseClients.delete(res);
        res.destroy();
        continue;
      }
      try {
        res.write(data);
      } catch {
        room.sseClients.delete(res);
        res.destroy();
      }
    }
  }

  function scheduleFleetBroadcast(room, immediate = false) {
    if (room.sseClients.size === 0) return;
    if (immediate) {
      if (room.broadcastTimer) {
        clearTimeout(room.broadcastTimer);
        room.broadcastTimer = null;
      }
      room.fleetDirty = false;
      broadcast(room, 'fleet', getFleetSnapshot(room));
      return;
    }
    room.fleetDirty = true;
    if (room.broadcastTimer) return;
    // Coalesce bursts of telemetry POSTs to avoid O(N^2) broadcast amplification
    room.broadcastTimer = setTimeout(() => {
      room.broadcastTimer = null;
      if (room.fleetDirty && room.sseClients.size > 0) {
        room.fleetDirty = false;
        broadcast(room, 'fleet', getFleetSnapshot(room));
      }
    }, 150);
    room.broadcastTimer.unref?.();
  }

  const pruneTimer = setInterval(() => {
    const now = clock.now();
    for (const [id, room] of rooms.entries()) {
      if (pruneStaleDevices(room) && room.sseClients.size > 0) {
        scheduleFleetBroadcast(room, true);
      }
      if (
        id !== 'default' &&
        room.devices.size === 0 &&
        room.sseClients.size === 0 &&
        now - room.lastActiveMs > 60_000
      ) {
        if (room.broadcastTimer) clearTimeout(room.broadcastTimer);
        rooms.delete(id);
      }
    }
  }, 4000);
  pruneTimer.unref?.();

  function sendText(res, statusCode, text, extraHeaders = {}) {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    res.writeHead(statusCode, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(text),
      ...extraHeaders,
    });
    res.end(text);
  }

  function sendJson(res, statusCode, obj, extraHeaders = {}) {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    const body = JSON.stringify(obj);
    res.writeHead(statusCode, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
    const contentLen = Number(req.headers['content-length']);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }

    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = new Error('Request timeout');
        err.statusCode = 408;
        req.destroy();
        reject(err);
      }, BODY_TIMEOUT_MS);

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          const err = new Error('Payload too large');
          err.statusCode = 413;
          req.destroy();
          finish(err);
          return;
        }
        chunks.push(chunk);
      });

      req.on('error', () => {
        const err = new Error('Invalid request');
        err.statusCode = 400;
        finish(err);
      });

      req.on('end', () => {
        if (total === 0) {
          finish(null, {});
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const err = new Error('Invalid JSON object');
            err.statusCode = 400;
            finish(err);
            return;
          }
          finish(null, parsed);
        } catch {
          const err = new Error('Invalid JSON');
          err.statusCode = 400;
          finish(err);
        }
      });
    });
  }

  async function serveStaticFile(req, res, filePath, allowedRootReal, exactAllowedReal = null) {
    try {
      const realPath = await fs.realpath(filePath);
      const allowed =
        exactAllowedReal !== null
          ? realPath === exactAllowedReal
          : realPath.startsWith(allowedRootReal + path.sep);
      if (!allowed) {
        sendText(res, 403, 'Forbidden');
        return;
      }

      const stat = await fs.stat(realPath);
      if (!stat.isFile()) {
        sendText(res, 404, 'Not found');
        return;
      }

      const ext = path.extname(realPath).toLowerCase();
      const headers = {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': exactAllowedReal !== null ? 'public, max-age=86400' : 'no-cache',
        'Content-Length': stat.size,
      };
      if (ext === '.html') {
        headers['Content-Security-Policy'] = htmlCsp;
      }

      if (req.method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
        return;
      }

      const data = await fs.readFile(realPath);
      res.writeHead(200, headers);
      res.end(data);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        sendText(res, 404, 'Not found');
      } else {
        sendText(res, 500, 'Internal server error');
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Capture t1 immediately on request entry for SNTP accuracy
      const t1 = clock.now();

      // 0a. Validate Host / X-Forwarded-Host against allowlist (blocks DNS rebinding)
      const effectiveHostname = getEffectiveHostname(req);
      if (!isAllowedHost(effectiveHostname)) {
        sendText(res, 421, 'Misdirected request');
        return;
      }

      // 0b. Parse request path safely against a constant base (never crashes on malformed Host/URL)
      const rawUrl = req.url ?? '/';
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
        sendText(res, 400, 'Bad request');
        return;
      }
      let url;
      try {
        url = new URL(rawUrl, 'http://localhost');
      } catch {
        sendText(res, 400, 'Bad request');
        return;
      }
      const pathname = url.pathname;
      const clientKey = getClientRateKey(req);

      // Optional CORS preflight ONLY for /api/time when CORS_TIME_ORIGIN is explicitly configured
      if (req.method === 'OPTIONS') {
        if (pathname === '/api/time' && corsTimeOrigin) {
          res.writeHead(204, {
            ...BASE_SECURITY_HEADERS,
            'Access-Control-Allow-Origin': corsTimeOrigin,
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Vary': 'Origin',
          });
          res.end();
          return;
        }
        sendText(res, 405, 'Method not allowed', { Allow: 'GET, HEAD, POST' });
        return;
      }

      // 1. High-precision SNTP time endpoint (4-timestamp exchange)
      if (pathname === '/api/time' && req.method === 'GET') {
        if (!timeLimiter.allow(clientKey, t1)) {
          sendJson(res, 429, { error: 'Rate limit exceeded' });
          return;
        }
        const rawSeq = url.searchParams.get('seq');
        const seq = rawSeq && /^\d{1,10}$/.test(rawSeq) ? Number(rawSeq) : undefined;
        const roomId = parseRoomId(url) ?? 'default';
        const room = rooms.get(roomId) ?? defaultRoom;
        const extraHeaders = corsTimeOrigin
          ? {
              'Access-Control-Allow-Origin': corsTimeOrigin,
              'Cross-Origin-Resource-Policy': 'cross-origin',
              'Vary': 'Origin',
            }
          : {};
        const t2 = clock.now();
        sendJson(
          res,
          200,
          {
            t1,
            t2,
            ...(seq !== undefined ? { seq } : {}),
            targetLatencyMs: room.state.targetLatencyMs,
          },
          extraHeaders,
        );
        return;
      }

      // 2. Shared room config (strictly same-origin; optional ?room=<id> private scoping)
      if (pathname === '/api/room' && req.method === 'GET') {
        if (!isSameOriginBrowserRequest(req, effectiveHostname)) {
          sendJson(res, 403, { error: 'Cross-origin access denied' });
          return;
        }
        const roomId = parseRoomId(url);
        if (!roomId) {
          sendJson(res, 400, { error: 'Invalid room id' });
          return;
        }
        const room = getOrCreateRoom(roomId);
        if (!room) {
          sendJson(res, 429, { error: 'Maximum active rooms reached' });
          return;
        }
        const nowMs = clock.now();
        pruneExpiredAnchors(room, nowMs);
        sendJson(res, 200, {
          ...room.state,
          serverTimeMs: nowMs,
        });
        return;
      }

      if (pathname === '/api/room' && req.method === 'POST') {
        if (!isSameOriginBrowserRequest(req, effectiveHostname)) {
          sendJson(res, 403, { error: 'Cross-origin access denied' });
          return;
        }
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          sendJson(res, 415, { error: 'Content-Type must be application/json' });
          return;
        }
        if (!roomLimiter.allow(clientKey, t1)) {
          sendJson(res, 429, { error: 'Rate limit exceeded' });
          return;
        }
        const roomId = parseRoomId(url);
        if (!roomId) {
          sendJson(res, 400, { error: 'Invalid room id' });
          return;
        }
        const room = getOrCreateRoom(roomId);
        if (!room) {
          sendJson(res, 429, { error: 'Maximum active rooms reached' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          let changed = false;

          // Authoritative server-side stream switching (private ?room= sessions only)
          if (body.streamUrl !== undefined) {
            if (roomId === 'default') {
              sendJson(res, 403, { error: 'Stream switching is only allowed in private ?room= sessions' });
              return;
            }
            if (!streamSwitchLimiter.allow(roomId, t1)) {
              sendJson(res, 429, { error: 'Stream switch rate limit exceeded for this room' });
              return;
            }
            const validated = validateStreamUrl(body.streamUrl, {
              allowCustom: allowCustomStreams,
              allowedUrls: presetUrlSet,
            });
            if (!validated.ok) {
              sendJson(res, 400, { error: validated.error });
              return;
            }
            if (validated.url !== room.state.streamUrl) {
              // Server owns streamVersion monotonically; ignore any client-supplied streamVersion
              room.state.streamVersion += 1;
              room.state.streamUrl = validated.url;
              room.state.streamKey = validated.streamKey;
              room.state.streamDisplay = validated.displayLabel;
              room.state.streamChangedBy = sanitizeText(body.changedBy, 40, '') || null;
              room.state.nowPlayingUrl =
                validated.streamKey === defaultStreamInfo.streamKey ? defaultNowPlayingUrl : null;
              room.state.pdtAnchor = null;
              room.state.seqAnchor = null;
              room.state.updatedAt = clock.now();
              changed = true;
            }
          }

          if (typeof body.targetLatencyMs === 'number' && Number.isFinite(body.targetLatencyMs)) {
            // Reject latency writes from a stale streamVersion (server-owned version guard)
            const claimedVersion =
              typeof body.expectedStreamVersion === 'number'
                ? body.expectedStreamVersion
                : typeof body.streamVersion === 'number'
                  ? body.streamVersion
                  : null;
            if (
              body.streamUrl === undefined &&
              claimedVersion !== null &&
              claimedVersion !== room.state.streamVersion
            ) {
              sendJson(res, 409, { error: 'Stale streamVersion', room: room.state });
              return;
            }
            const clamped = Math.round(Math.max(4000, Math.min(180000, body.targetLatencyMs)));
            room.state.targetLatencyMs = clamped;
            room.state.updatedAt = clock.now();
            changed = true;
          }

          if (body.roomVolume !== undefined) {
            if (roomId === 'default') {
              sendJson(res, 403, { error: 'Room volume control is only allowed in private ?room= sessions' });
              return;
            }
            if (typeof body.roomVolume !== 'number' || !Number.isFinite(body.roomVolume)) {
              sendJson(res, 400, { error: 'roomVolume must be a finite number between 0 and 1' });
              return;
            }
            const clampedVol = Math.round(Math.max(0, Math.min(1, body.roomVolume)) * 100) / 100;
            if (clampedVol !== room.state.roomVolume) {
              room.state.roomVolumeVersion += 1;
              room.state.roomVolume = clampedVol;
              room.state.roomVolumeChangedBy = sanitizeText(body.changedBy, 40, '') || null;
              room.state.updatedAt = clock.now();
              changed = true;
            }
          }

          if (changed) {
            broadcast(room, 'room', room.state);
            scheduleFleetBroadcast(room, true);
          }
          sendJson(res, 200, room.state);
        } catch (err) {
          const code = err?.statusCode ?? 400;
          sendJson(
            res,
            code,
            { error: code === 413 ? 'Payload too large' : code === 408 ? 'Request timeout' : 'Invalid JSON payload' },
            code === 413 ? { Connection: 'close' } : {},
          );
        }
        return;
      }

      // 3. Multi-device telemetry reporting (same-origin + JSON-only + bounded & sanitized)
      if (pathname === '/api/telemetry' && req.method === 'POST') {
        if (!isSameOriginBrowserRequest(req, effectiveHostname)) {
          sendJson(res, 403, { error: 'Cross-origin access denied' });
          return;
        }
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          sendJson(res, 415, { error: 'Content-Type must be application/json' });
          return;
        }
        if (!telemetryLimiter.allow(clientKey, t1)) {
          sendJson(res, 429, { error: 'Rate limit exceeded' });
          return;
        }
        const roomId = parseRoomId(url);
        if (!roomId) {
          sendJson(res, 400, { error: 'Invalid room id' });
          return;
        }
        const room = getOrCreateRoom(roomId);
        if (!room) {
          sendJson(res, 429, { error: 'Maximum active rooms reached' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const secretId =
            typeof body.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(body.id) ? body.id : null;
          if (!secretId) {
            sendJson(res, 400, { error: 'Invalid device id' });
            return;
          }

          const pubId = publicIdFor(secretId);
          if (body.leaving === true) {
            room.devices.delete(secretId);
            const snapshot = getFleetSnapshot(room);
            scheduleFleetBroadcast(room, true);
            sendJson(res, 200, { ok: true, selfId: pubId, fleet: snapshot });
            return;
          }

          pruneStaleDevices(room);
          if (!room.devices.has(secretId) && room.devices.size >= MAX_DEVICES) {
            sendJson(res, 429, { error: 'Maximum connected devices reached' });
            return;
          }

          const engine =
            typeof body.engine === 'string' && ALLOWED_ENGINES.has(body.engine)
              ? body.engine
              : 'unknown';
          const devState =
            typeof body.state === 'string' && ALLOWED_STATES.has(body.state)
              ? body.state
              : 'IDLE';
          const pitchMode =
            typeof body.pitchMode === 'string' && ALLOWED_PITCH_MODES.has(body.pitchMode)
              ? body.pitchMode
              : 'off';
          const anchorType =
            typeof body.anchorType === 'string' && ALLOWED_ANCHOR_TYPES.has(body.anchorType)
              ? body.anchorType
              : 'NONE';

          const devStreamKey = sanitizeStreamKey(body.streamKey);
          const nowMs = clock.now();
          const isNewDevice = !room.devices.has(secretId);
          room.devices.set(secretId, {
            secretId,
            id: pubId,
            name: sanitizeText(body.name, 40, 'Browser'),
            engine,
            playing: Boolean(body.playing),
            syncEnabled: Boolean(body.syncEnabled),
            state: devState,
            errMs: clampFinite(body.errMs, -60000, 60000, null),
            filteredErrMs: clampFinite(body.filteredErrMs, -60000, 60000, null),
            playbackRate: clampFinite(body.playbackRate, 0.5, 2.0, 1.0),
            driftPpm: clampFinite(body.driftPpm, -1000, 1000, 0),
            pitchMode,
            preservesPitch: Boolean(body.preservesPitch),
            pdtSmoothed: Boolean(body.pdtSmoothed),
            anchorType,
            streamKey: devStreamKey,
            clockRttMs: clampFinite(body.clockRttMs, 0, 10000, null),
            clockUncertaintyMs: clampFinite(body.clockUncertaintyMs, 0, 5000, null),
            outputLatencyMs: clampFinite(body.outputLatencyMs, 0, 5000, 0),
            trimMs: Math.round(clampFinite(body.trimMs, -2000, 2000, 0)),
            seeks: Math.round(clampFinite(body.seeks, 0, 100000, 0)),
            lastSeenMs: nowMs,
          });

          // Shared room PDT epoch anchor for noisy wall-clock PDT streams:
          // scoped to (streamKey, streamVersion, cc); first valid writer wins;
          // monotonic forward rolls keep late joiners & staggered reloads locked
          // to the exact same smoothed epoch on tick #1 (zero slapback echo!).
          let anchorCreated = false;
          const rawAnchor = body.pdtAnchor;
          const claimedVersion =
            typeof body.streamVersion === 'number' ? body.streamVersion : room.state.streamVersion;
          if (
            body.playing === true &&
            body.pdtSmoothed === true &&
            rawAnchor &&
            typeof rawAnchor === 'object' &&
            (!devStreamKey || devStreamKey === room.state.streamKey) &&
            claimedVersion === room.state.streamVersion
          ) {
            const cc = Number.isInteger(rawAnchor.cc) && rawAnchor.cc >= 0 && rawAnchor.cc <= 1e6 ? rawAnchor.cc : null;
            const sn = Number.isInteger(rawAnchor.sn) && rawAnchor.sn >= 0 && rawAnchor.sn <= 1e12 ? rawAnchor.sn : null;
            const smoothedStartMs =
              typeof rawAnchor.smoothedStartMs === 'number' &&
              Number.isFinite(rawAnchor.smoothedStartMs) &&
              Math.abs(rawAnchor.smoothedStartMs - nowMs) <= 300_000
                ? rawAnchor.smoothedStartMs
                : null;

            if (cc !== null && sn !== null && smoothedStartMs !== null) {
              const cur = room.state.pdtAnchor;
              const expired = !cur || nowMs - cur.updatedAt > 45_000;
              const wrongStreamScope =
                !cur ||
                cur.streamKey !== room.state.streamKey ||
                cur.streamVersion !== room.state.streamVersion;
              const validCcAdvance =
                Boolean(cur) &&
                cc > cur.cc &&
                devState === 'LOCKED' &&
                (nowMs - cur.updatedAt > 12_000 || cc === cur.cc + 1);

              if (expired || wrongStreamScope || validCcAdvance) {
                room.state.pdtAnchor = {
                  streamKey: room.state.streamKey,
                  streamVersion: room.state.streamVersion,
                  cc,
                  sn,
                  smoothedStartMs,
                  rewriteMode: Boolean(rawAnchor.rewriteMode),
                  ownerId: pubId,
                  updatedAt: nowMs,
                };
                anchorCreated = true;
              } else if (cur.cc === cc && sn > cur.sn && devState === 'LOCKED') {
                // Monotonic forward roll from owner (or failover if owner stopped/left or went stale >12s;
                // a brief SLEWING blip on the owner does NOT trigger ownership ping-pong).
                const ownerActive = [...room.devices.values()].some(
                  (d) => d.id === cur.ownerId && d.playing && (d.state === 'LOCKED' || d.state === 'SLEWING'),
                );
                const canRoll =
                  pubId === cur.ownerId || !ownerActive || nowMs - cur.updatedAt > 12_000;
                const maxDeltaMs = (sn - cur.sn) * 30_000 + 5_000;
                if (canRoll && Math.abs(smoothedStartMs - cur.smoothedStartMs) <= maxDeltaMs) {
                  cur.sn = sn;
                  cur.smoothedStartMs = smoothedStartMs;
                  cur.rewriteMode = Boolean(rawAnchor.rewriteMode) || Boolean(cur.rewriteMode);
                  cur.ownerId = pubId;
                  cur.updatedAt = nowMs;
                }
              }
            }
          }

          // Option B: Room-relative SEQ anchor for PDT-less streams:
          // private ?room= sessions only (default room is locked to PDT DAZ stream);
          // scoped to (streamKey, streamVersion, cc); first valid writer wins;
          // monotonic forward rolls and cc advances only from a LOCKED client on current streamVersion.
          const rawSeq = body.seqAnchor;
          if (
            roomId !== 'default' &&
            body.playing === true &&
            anchorType === 'SEQ' &&
            rawSeq &&
            typeof rawSeq === 'object' &&
            (!devStreamKey || devStreamKey === room.state.streamKey) &&
            claimedVersion === room.state.streamVersion
          ) {
            const cc = Number.isInteger(rawSeq.cc) && rawSeq.cc >= 0 && rawSeq.cc <= 1e6 ? rawSeq.cc : null;
            const sn = Number.isInteger(rawSeq.sn) && rawSeq.sn >= 0 && rawSeq.sn <= 1e12 ? rawSeq.sn : null;
            const segId =
              typeof rawSeq.segId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(rawSeq.segId)
                ? rawSeq.segId
                : null;
            const anchorMs =
              typeof rawSeq.anchorMs === 'number' &&
              Number.isFinite(rawSeq.anchorMs) &&
              Math.abs(rawSeq.anchorMs - nowMs) <= 300_000
                ? rawSeq.anchorMs
                : null;

            if (cc !== null && (sn !== null || segId !== null) && anchorMs !== null) {
              const cur = room.state.seqAnchor;
              const expired = !cur || nowMs - cur.updatedAt > 45_000;
              const wrongStreamScope =
                !cur ||
                cur.streamKey !== room.state.streamKey ||
                cur.streamVersion !== room.state.streamVersion;
              const validCcAdvance =
                Boolean(cur) &&
                cc > cur.cc &&
                devState === 'LOCKED' &&
                (nowMs - cur.updatedAt > 12_000 || cc === cur.cc + 1);

              if (expired || wrongStreamScope || validCcAdvance) {
                room.state.seqAnchor = {
                  streamKey: room.state.streamKey,
                  streamVersion: room.state.streamVersion,
                  cc,
                  sn: sn ?? 0,
                  segId,
                  anchorMs,
                  ownerId: pubId,
                  updatedAt: nowMs,
                };
                anchorCreated = true;
              } else if (cur.cc === cc && devState === 'LOCKED') {
                const snMonotonic = cur.sn > 0 ? (sn ?? 0) >= cur.sn : true;
                const advanced =
                  anchorMs > cur.anchorMs + 500 &&
                  anchorMs - cur.anchorMs <= 120_000 &&
                  ((sn ?? 0) > cur.sn || (segId !== null && segId !== cur.segId));
                if (snMonotonic && advanced) {
                  const ownerActive = [...room.devices.values()].some(
                    (d) =>
                      d.id === cur.ownerId &&
                      d.playing &&
                      d.state === 'LOCKED' &&
                      d.anchorType === 'SEQ',
                  );
                  const canRoll =
                    pubId === cur.ownerId || !ownerActive || nowMs - cur.updatedAt > 12_000;
                  if (canRoll) {
                    cur.sn = sn ?? cur.sn;
                    cur.segId = segId ?? cur.segId;
                    cur.anchorMs = anchorMs;
                    cur.ownerId = pubId;
                    cur.updatedAt = nowMs;
                  }
                }
              }
            }
          }

          const snapshot = getFleetSnapshot(room);
          scheduleFleetBroadcast(room, isNewDevice || anchorCreated);
          sendJson(res, 200, { ok: true, selfId: pubId, fleet: snapshot });
        } catch (err) {
          const code = err?.statusCode ?? 400;
          sendJson(
            res,
            code,
            { error: code === 413 ? 'Payload too large' : code === 408 ? 'Request timeout' : 'Invalid JSON payload' },
            code === 413 ? { Connection: 'close' } : {},
          );
        }
        return;
      }

      // 4. Server-Sent Events stream (same-origin, room-scoped, bounded connections, backpressure guarded)
      if (pathname === '/api/events' && req.method === 'GET') {
        if (!isSameOriginBrowserRequest(req, effectiveHostname)) {
          sendText(res, 403, 'Cross-origin access denied');
          return;
        }
        if (totalSseClientCount() >= MAX_SSE_CLIENTS) {
          sendText(res, 503, 'Too many event streams');
          return;
        }
        const roomId = parseRoomId(url);
        if (!roomId) {
          sendText(res, 400, 'Invalid room id');
          return;
        }
        const room = getOrCreateRoom(roomId);
        if (!room) {
          sendText(res, 429, 'Maximum active rooms reached');
          return;
        }
        req.socket?.setTimeout?.(0);
        res.setTimeout?.(0);
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        res.write(`retry: 2000\nevent: fleet\ndata: ${JSON.stringify(getFleetSnapshot(room))}\n\n`);
        room.sseClients.add(res);
        const keepAlive = setInterval(() => {
          if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
            clearInterval(keepAlive);
            room.sseClients.delete(res);
            if (!res.destroyed) res.destroy();
            return;
          }
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            room.sseClients.delete(res);
            res.destroy();
          }
        }, 15000);
        const cleanup = () => {
          clearInterval(keepAlive);
          room.sseClients.delete(res);
        };
        res.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }

      // 5. Vendored hls.js browser bundle (GET + HEAD)
      if (pathname === '/vendor/hls.min.js' && (req.method === 'GET' || req.method === 'HEAD')) {
        const hlsReal = await hlsRealPromise;
        if (!hlsReal) {
          sendText(res, 404, 'Not found');
          return;
        }
        await serveStaticFile(req, res, HLS_DIST, null, hlsReal);
        return;
      }

      // 6. Static frontend files (GET + HEAD, strict realpath + dotfile + regular-file checks)
      if (req.method === 'GET' || req.method === 'HEAD') {
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          sendText(res, 400, 'Bad request');
          return;
        }
        if (decodedPath.includes('\0')) {
          sendText(res, 400, 'Bad request');
          return;
        }
        const relPath = decodedPath === '/' ? '/index.html' : decodedPath;
        const segments = relPath.split('/').filter(Boolean);
        if (segments.some((s) => s.startsWith('.') || s === '..')) {
          sendText(res, 403, 'Forbidden');
          return;
        }
        const fullPath = path.resolve(PUBLIC_DIR, ...segments);
        const relativeCheck = path.relative(PUBLIC_DIR, fullPath);
        if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
          sendText(res, 403, 'Forbidden');
          return;
        }
        const publicReal = await publicRealPromise;
        await serveStaticFile(req, res, fullPath, publicReal);
        return;
      }

      sendText(res, 405, 'Method not allowed', { Allow: 'GET, HEAD, POST' });
    } catch {
      sendText(res, 500, 'Internal server error');
    }
  });

  // Restore sane timeouts for regular HTTP requests (SSE disables socket timeout per-connection)
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 15_000;

  server.on('close', () => {
    clearInterval(slewTimer);
    clearInterval(pruneTimer);
    for (const room of rooms.values()) {
      if (room.broadcastTimer) clearTimeout(room.broadcastTimer);
      for (const res of room.sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      room.sseClients.clear();
    }
  });

  return { server, clock, roomState, devices, rooms };
}

// Run directly when executed as entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8789);
  const { server } = createSyncServer({ host });
  server.listen(port, host, () => {
    console.log(`\nDAZ Radio Multi-Device Sync Prototype running:`);
    console.log(`  Bound:   http://${host}:${port}`);
    if (host === '0.0.0.0') {
      for (const { iface, address } of getLanAddresses()) {
        console.log(`  LAN (${iface}): http://${address}:${port}`);
      }
    }
    console.log('');
  });
}
