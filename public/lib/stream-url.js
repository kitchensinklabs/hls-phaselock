/**
 * Strict URL validation, token-free streamKey derivation, and untrusted metadata
 * sanitization shared between server.mjs (authoritative security control) and
 * public/app.js (client UX validation).
 *
 * Security notes:
 * - Always validates the PARSED URL (`new URL()`), never raw strings.
 * - Rejects non-HTTPS, userinfo (`user:pass@`), single-label hosts, lengths > 2048,
 *   loopback, RFC 1918, link-local, 0.0.0.0/8, CGNAT/Tailscale 100.64.0.0/10,
 *   IPv6 ::/::1, ULA fc00::/7, link-local fe80::/10, multicast, and all IPv4-mapped
 *   `::ffff:*` addresses. `new URL()` also normalizes decimal/octal/hex IPv4 forms.
 * - Token hygiene: `streamKey` and `displayLabel` use only `origin + pathname` /
 *   `hostname + pathname`, never query strings or fragments.
 */

export const MAX_STREAM_URL_LENGTH = 2048;
export const MAX_STREAM_KEY_LENGTH = 240;

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.lan',
  '.ts.net',
];

function isPrivateOrSpecialIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

/**
 * Parse a normalized bracketed IPv6 literal (e.g. "[::1]", "[::ffff:7f00:1]")
 * into 8 16-bit unsigned integers, or null if malformed.
 */
function parseIpv6Groups(rawInner) {
  let inner = rawInner.toLowerCase();
  // Strip any zone index (%eth0) — reject any zoned literal anyway as link-local
  if (inner.includes('%')) return null;

  // Handle embedded IPv4 tail if present (e.g. ::ffff:127.0.0.1)
  const lastColon = inner.lastIndexOf(':');
  if (lastColon !== -1 && inner.slice(lastColon + 1).includes('.')) {
    const v4 = inner.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
    if (!m) return null;
    const o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (o.some((n) => n > 255)) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    inner = `${inner.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = inner.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;

  const groups = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function isPrivateOrSpecialIpv6(bracketedHost) {
  const inner = bracketedHost.slice(1, -1);
  const g = parseIpv6Groups(inner);
  if (!g) return true; // Malformed -> reject safely

  const isZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified ::/128 and loopback ::1/128
  if (isZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // ALL IPv4-mapped ::ffff:0:0/96 (and IPv4-compatible ::/96, IPv4-translated ::ffff:0:0:0/96)
  if (isZeroPrefix6 && (g[5] === 0xffff || g[5] === 0)) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return true;
  }
  // NAT64 well-known prefix 64:ff9b::/96 (could reach private IPv4 targets)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }
  // Unique Local Addresses fc00::/7 (fc00..fdff)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // Link-local unicast fe80::/10 (fe80..febf)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  return false;
}

/**
 * Derive token-free streamKey (`origin + pathname`, capped) from a parsed URL.
 */
export function streamKeyFromUrl(parsedUrl) {
  return `${parsedUrl.origin.toLowerCase()}${parsedUrl.pathname}`.slice(0, MAX_STREAM_KEY_LENGTH);
}

/**
 * Derive token-free display label (`hostname + pathname`) from a parsed URL.
 */
export function displayLabelFromUrl(parsedUrl) {
  const pathPart = parsedUrl.pathname && parsedUrl.pathname !== '/' ? parsedUrl.pathname : '';
  return `${parsedUrl.hostname.toLowerCase()}${pathPart}`.slice(0, 160);
}

/**
 * Validate a candidate HLS stream URL strictly via `new URL()`.
 *
 * @param {string} raw
 * @param {object} [opts]
 * @param {boolean} [opts.allowCustom=false] Whether arbitrary public HTTPS URLs are allowed
 * @param {Set<string>|string[]} [opts.allowedUrls] Exact URLs allowed even when allowCustom=false
 * @param {Set<string>|string[]} [opts.allowedHosts] Hostnames allowed even when allowCustom=false
 * @returns {{ ok: true, url: string, origin: string, hostname: string, streamKey: string, displayLabel: string } | { ok: false, error: string }}
 */
export function validateStreamUrl(raw, opts = {}) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Stream URL must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Stream URL is required' };
  }
  if (trimmed.length > MAX_STREAM_URL_LENGTH) {
    return { ok: false, error: `Stream URL exceeds ${MAX_STREAM_URL_LENGTH} characters` };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Stream URL must use https://' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'Stream URL must not include userinfo credentials' };
  }

  // Strip fragment (never needed for media fetches)
  parsed.hash = '';

  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  if (!host) {
    return { ok: false, error: 'Stream URL is missing a hostname' };
  }

  const isIpv6 = host.startsWith('[') && host.endsWith(']');
  if (isIpv6) {
    if (isPrivateOrSpecialIpv6(host)) {
      return { ok: false, error: 'Private, loopback, or mapped IPv6 hosts are not allowed' };
    }
  } else {
    // Reject single-label hosts (no dot) and localhost / local-only domains
    if (!host.includes('.')) {
      return { ok: false, error: 'Single-label hostnames are not allowed' };
    }
    if (
      host === 'localhost' ||
      BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
      return { ok: false, error: 'Local or internal hostnames are not allowed' };
    }
    // Note: `new URL()` already normalizes decimal, octal, hex, and shorthand IPv4 into dotted-quad.
    // Still guard against any all-numeric/hex-only labels or canonical private IPv4 ranges.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      if (isPrivateOrSpecialIpv4(host)) {
        return { ok: false, error: 'Private, loopback, link-local, or CGNAT/Tailscale IPs are not allowed' };
      }
    }
  }

  const normalizedUrl = parsed.href;
  const allowCustom = Boolean(opts.allowCustom);
  if (!allowCustom) {
    const urlSet =
      opts.allowedUrls instanceof Set ? opts.allowedUrls : new Set(opts.allowedUrls ?? []);
    const hostSet =
      opts.allowedHosts instanceof Set
        ? opts.allowedHosts
        : new Set((opts.allowedHosts ?? []).map((h) => String(h).toLowerCase()));
    if (!urlSet.has(normalizedUrl) && !hostSet.has(host)) {
      return { ok: false, error: 'Custom stream URLs are disabled on this server' };
    }
  }

  return {
    ok: true,
    url: normalizedUrl,
    origin: parsed.origin.toLowerCase(),
    hostname: host,
    streamKey: streamKeyFromUrl(parsed),
    displayLabel: displayLabelFromUrl(parsed),
  };
}

/**
 * Sanitize untrusted streamKey telemetry values (`origin + pathname`, no query/hash/control chars).
 */
export function sanitizeStreamKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_STREAM_KEY_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return null;
    }
    return streamKeyFromUrl(parsed);
  } catch {
    return null;
  }
}

/**
 * Sanitize untrusted ID3/stream metadata text: strip C0/C1 control characters,
 * collapse whitespace, and cap length. Always render via `textContent` only.
 */
export function sanitizeMetadataText(raw, maxLen = 200) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

const PLACEHOLDER_EXTINF_TITLES = new Set([
  'no desc',
  'no description',
  'none',
  'n/a',
  'untitled',
  '-',
  '--',
]);

/**
 * Sanitize `#EXTINF` segment title strings (e.g. KQED's `title="Show Name"`),
 * ignoring packager placeholders such as BBC USP's `no desc`.
 */
export function sanitizeExtinfTitle(raw, maxLen = 200) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  const m = /^title\s*=\s*"([^"]+)"/i.exec(s) ?? /^title\s*=\s*'([^']+)'/i.exec(s);
  if (m) s = m[1];
  const cleaned = sanitizeMetadataText(s, maxLen);
  if (!cleaned || PLACEHOLDER_EXTINF_TITLES.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

/**
 * Convert a human-readable station preset name into a clean URL slug
 * (e.g. "Radio France · FIP (HiFi)" -> "radio-france-fip-hifi").
 */
export function slugifyPresetName(name) {
  if (typeof name !== 'string') return '';
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * Resolve a `?preset=<slug>` query value against configured presets.
 * Prefers exact slug match; falls back to a unique substring match (e.g. "fip",
 * "kqed", "world-service") and returns null if empty or ambiguous (e.g. "bbc").
 */
export function resolvePresetByQuery(rawQuery, presets = []) {
  if (typeof rawQuery !== 'string' || !Array.isArray(presets) || presets.length === 0) return null;
  const q = slugifyPresetName(rawQuery);
  if (!q) return null;
  const indexed = presets.map((p) => ({
    preset: p,
    slug: typeof p?.slug === 'string' && p.slug ? p.slug : slugifyPresetName(p?.name ?? ''),
  }));
  const exact = indexed.find((item) => item.slug === q);
  if (exact) return exact.preset;
  const matches = indexed.filter((item) => item.slug && item.slug.includes(q));
  return matches.length === 1 ? matches[0].preset : null;
}

/**
 * Build a clean shareable Sync Lab URL for a given stream & optional room.
 * Uses `?preset=<slug>` for configured presets and `?stream=<url>` for custom URLs.
 */
export function buildShareableStreamUrl({ origin, roomId = '', streamUrl = '', presets = [] }) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (roomId && /^[a-zA-Z0-9_-]{1,32}$/.test(roomId)) {
    params.set('room', roomId);
  }
  const matchingPreset = Array.isArray(presets)
    ? presets.find((p) => p?.url === streamUrl)
    : null;
  let hasQueryParams = false;
  if (matchingPreset) {
    // Omit redundant ?preset= for the default station unless a room isn't set? Keep explicit for non-DAZ presets.
    if (!matchingPreset.isDaz) {
      const slug =
        typeof matchingPreset.slug === 'string' && matchingPreset.slug
          ? matchingPreset.slug
          : slugifyPresetName(matchingPreset.name ?? '');
      if (slug) params.set('preset', slug);
    }
  } else if (typeof streamUrl === 'string' && streamUrl) {
    try {
      const parsed = new URL(streamUrl);
      hasQueryParams = Boolean(parsed.search);
    } catch {
      // ignore
    }
    params.set('stream', streamUrl);
  }
  const qs = params.toString();
  return {
    url: qs ? `${base}/?${qs}` : `${base}/`,
    hasQueryParams,
  };
}

/**
 * Extract safe, sanitized song/artist text from raw ID3v2 tag bytes carried in
 * HLS `FRAG_PARSING_METADATA` samples (supports TIT2, TPE1, and TXXX/StreamTitle).
 *
 * @param {Uint8Array} bytes
 * @returns {{ title: string, artist: string, text: string } | null}
 */
export function parseId3v2Metadata(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 10) return null;
  // Check "ID3" magic header
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;
  const version = bytes[3];
  if (version !== 3 && version !== 4) return null;

  const tagSize =
    ((bytes[6] & 0x7f) << 21) |
    ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) |
    (bytes[9] & 0x7f);
  const end = Math.min(bytes.length, 10 + tagSize);

  const decodeText = (encoding, slice) => {
    if (!slice.length) return '';
    try {
      if (encoding === 0) {
        // ISO-8859-1
        let s = '';
        for (let i = 0; i < slice.length; i++) {
          if (slice[i] === 0) break;
          s += String.fromCharCode(slice[i]);
        }
        return s;
      }
      if (encoding === 3) {
        return new TextDecoder('utf-8', { fatal: false }).decode(slice);
      }
      if (encoding === 1) {
        // UTF-16 with BOM
        if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
          return new TextDecoder('utf-16be', { fatal: false }).decode(slice.subarray(2));
        }
        const start = slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe ? 2 : 0;
        return new TextDecoder('utf-16le', { fatal: false }).decode(slice.subarray(start));
      }
      if (encoding === 2) {
        return new TextDecoder('utf-16be', { fatal: false }).decode(slice);
      }
    } catch {
      return '';
    }
    return '';
  };

  let offset = 10;
  let title = '';
  let artist = '';
  let streamTitle = '';

  while (offset + 10 <= end) {
    const id = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    if (!/^[A-Z0-9]{4}$/.test(id)) break;

    const frameSize =
      version === 4
        ? ((bytes[offset + 4] & 0x7f) << 21) |
          ((bytes[offset + 5] & 0x7f) << 14) |
          ((bytes[offset + 6] & 0x7f) << 7) |
          (bytes[offset + 7] & 0x7f)
        : (bytes[offset + 4] << 24) |
          (bytes[offset + 5] << 16) |
          (bytes[offset + 6] << 8) |
          bytes[offset + 7];

    offset += 10;
    if (frameSize <= 0 || offset + frameSize > end) break;

    const payload = bytes.subarray(offset, offset + frameSize);
    offset += frameSize;

    if (payload.length < 2) continue;
    const encoding = payload[0];
    const body = payload.subarray(1);

    if (id === 'TIT2') {
      title = sanitizeMetadataText(decodeText(encoding, body), 200);
    } else if (id === 'TPE1') {
      artist = sanitizeMetadataText(decodeText(encoding, body), 200);
    } else if (id === 'TXXX') {
      // Description \0 Value (single null for enc 0/3, double null for UTF-16)
      const isUtf16 = encoding === 1 || encoding === 2;
      let sep = -1;
      if (isUtf16) {
        for (let i = 0; i + 1 < body.length; i += 2) {
          if (body[i] === 0 && body[i + 1] === 0) {
            sep = i;
            break;
          }
        }
      } else {
        sep = body.indexOf(0);
      }
      if (sep !== -1) {
        const desc = sanitizeMetadataText(decodeText(encoding, body.subarray(0, sep)), 60).toLowerCase();
        const val = sanitizeMetadataText(
          decodeText(encoding, body.subarray(sep + (isUtf16 ? 2 : 1))),
          200,
        );
        if (val && (desc === 'streamtitle' || desc === 'title' || desc === 'nowplaying')) {
          streamTitle = val;
        }
      }
    }
  }

  const combined =
    artist && title
      ? sanitizeMetadataText(`${artist} - ${title}`, 200)
      : title || streamTitle || artist;
  if (!combined) return null;
  return { title: title || streamTitle, artist, text: combined };
}
