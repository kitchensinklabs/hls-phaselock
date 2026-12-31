import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateStreamUrl,
  sanitizeStreamKey,
  sanitizeMetadataText,
  sanitizeExtinfTitle,
  parseId3v2Metadata,
  slugifyPresetName,
  resolvePresetByQuery,
  buildShareableStreamUrl,
  MAX_STREAM_URL_LENGTH,
} from '../public/lib/stream-url.js';

test('validateStreamUrl accepts public HTTPS URLs, strips fragments, and derives token-free streamKey & displayLabel', () => {
  const res = validateStreamUrl('  https://Radio.Example.ORG/live/stream.m3u8?token=secret123#frag  ', {
    allowCustom: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.url, 'https://radio.example.org/live/stream.m3u8?token=secret123');
  assert.equal(res.origin, 'https://radio.example.org');
  assert.equal(res.hostname, 'radio.example.org');
  assert.equal(res.streamKey, 'https://radio.example.org/live/stream.m3u8');
  assert.equal(res.displayLabel, 'radio.example.org/live/stream.m3u8');
  assert.ok(!res.streamKey.includes('secret123'), 'streamKey must never contain query tokens');
  assert.ok(!res.displayLabel.includes('secret123'), 'displayLabel must never contain query tokens');

  // Public IPv4 and public IPv6 (outside blocked ranges) are allowed
  assert.equal(validateStreamUrl('https://1.1.1.1/live.m3u8', { allowCustom: true }).ok, true);
  assert.equal(validateStreamUrl('https://100.63.255.255/live.m3u8', { allowCustom: true }).ok, true);
  assert.equal(validateStreamUrl('https://100.128.0.1/live.m3u8', { allowCustom: true }).ok, true);
  assert.equal(
    validateStreamUrl('https://[2606:4700:4700::1111]/live.m3u8', { allowCustom: true }).ok,
    true,
  );
});

test('validateStreamUrl rejects non-HTTPS, userinfo, oversized URLs, single-label hosts, and local domains', () => {
  const rejected = [
    null,
    '',
    'not a url',
    'http://stream.example.org/live.m3u8',
    'javascript:alert(1)',
    'data:text/plain,hello',
    'file:///etc/passwd',
    'https://user:pass@stream.example.org/live.m3u8',
    'https://user@stream.example.org/live.m3u8',
    `https://stream.example.org/${'a'.repeat(MAX_STREAM_URL_LENGTH)}.m3u8`,
    'https://intranet/live.m3u8',
    'https://localhost/live.m3u8',
    'https://sub.localhost/live.m3u8',
    'https://printer.local/live.m3u8',
    'https://metadata.internal/live.m3u8',
    'https://router.home.arpa/live.m3u8',
    'https://box.lan/live.m3u8',
    'https://host.tailnet.ts.net/live.m3u8',
    'https://node.ts.net/live.m3u8',
  ];
  for (const candidate of rejected) {
    const r = validateStreamUrl(candidate, { allowCustom: true });
    assert.equal(r.ok, false, `expected rejection for ${String(candidate).slice(0, 60)}`);
  }
});

test('validateStreamUrl blocks loopback, RFC 1918, link-local, 0/8, CGNAT/Tailscale 100.64/10, and alternate IPv4 encodings', () => {
  const blockedIpv4 = [
    'https://0.0.0.0/live.m3u8',
    'https://0.1.2.3/live.m3u8',
    'https://10.0.0.1/live.m3u8',
    'https://10.255.255.254/live.m3u8',
    'https://100.64.0.1/live.m3u8', // CGNAT / Tailscale start
    'https://100.100.100.100/live.m3u8', // Tailscale MagicDNS IP
    'https://100.127.255.254/live.m3u8', // CGNAT / Tailscale end
    'https://127.0.0.1/live.m3u8',
    'https://127.0.0.1./live.m3u8', // trailing dot
    'https://169.254.169.254/latest/meta-data/', // AWS IMDS
    'https://172.16.0.1/live.m3u8',
    'https://172.31.255.254/live.m3u8',
    'https://192.168.0.1/live.m3u8',
    'https://224.0.0.1/live.m3u8',
    'https://255.255.255.255/live.m3u8',
    // Alternate numeric encodings normalized by new URL()
    'https://2130706433/live.m3u8', // decimal 127.0.0.1
    'https://0177.0.0.1/live.m3u8', // octal 127.0.0.1
    'https://0x7f000001/live.m3u8', // hex 127.0.0.1
    'https://127.1/live.m3u8', // shorthand 127.0.0.1
    'https://0x64400001/live.m3u8', // hex 100.64.0.1 (CGNAT)
    'https://2852039166/live.m3u8', // decimal 169.254.169.254 (IMDS)
  ];
  for (const url of blockedIpv4) {
    const r = validateStreamUrl(url, { allowCustom: true });
    assert.equal(r.ok, false, `expected IPv4 block for ${url}`);
  }
});

test('validateStreamUrl blocks private, loopback, link-local, ULA, NAT64, and all IPv4-mapped ::ffff:* IPv6 literals', () => {
  const blockedIpv6 = [
    'https://[::]/live.m3u8',
    'https://[::1]/live.m3u8',
    'https://[fc00::1]/live.m3u8',
    'https://[fd12:3456:789a::1]/live.m3u8',
    'https://[fe80::1]/live.m3u8',
    'https://[febf::1]/live.m3u8',
    'https://[ff02::1]/live.m3u8',
    'https://[::ffff:127.0.0.1]/live.m3u8',
    'https://[::ffff:100.64.0.1]/live.m3u8',
    'https://[::ffff:169.254.169.254]/live.m3u8',
    'https://[::ffff:1.1.1.1]/live.m3u8', // ALL ::ffff:* blocked per guardrail
    'https://[::ffff:7f00:1]/live.m3u8',
    'https://[64:ff9b::10.0.0.1]/live.m3u8',
    'https://[2001:db8::1]/live.m3u8',
  ];
  for (const url of blockedIpv6) {
    const r = validateStreamUrl(url, { allowCustom: true });
    assert.equal(r.ok, false, `expected IPv6 block for ${url}`);
  }
});

test('validateStreamUrl enforces allowCustom=false policy and sanitizeStreamKey rejects queries/fragments', () => {
  const denied = validateStreamUrl('https://other.radio.org/live.m3u8', {
    allowCustom: false,
    allowedUrls: ['https://stream.daz.radio/live/playlist.m3u8'],
  });
  assert.equal(denied.ok, false);

  const allowedPreset = validateStreamUrl('https://stream.daz.radio/live/playlist.m3u8', {
    allowCustom: false,
    allowedUrls: ['https://stream.daz.radio/live/playlist.m3u8'],
  });
  assert.equal(allowedPreset.ok, true);

  assert.equal(
    sanitizeStreamKey('https://stream.daz.radio/live/playlist.m3u8'),
    'https://stream.daz.radio/live/playlist.m3u8',
  );
  assert.equal(sanitizeStreamKey('https://stream.daz.radio/live/playlist.m3u8?token=abc'), null);
  assert.equal(sanitizeStreamKey('http://stream.daz.radio/live/playlist.m3u8'), null);
  assert.equal(sanitizeStreamKey('not-a-url'), null);
});

test('sanitizeMetadataText strips control chars/caps length and parseId3v2Metadata decodes TIT2, TPE1, and TXXX safely', () => {
  const dirty = '  Artist\u0000\u0007\n\tName \u001b[31m' + 'x'.repeat(250);
  const clean = sanitizeMetadataText(dirty, 200);
  assert.equal(clean.length, 200);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(clean));
  assert.ok(clean.startsWith('Artist Name [31m'));

  // Helper to build a minimal ID3v2.3 tag with given frames
  function buildId3(frames) {
    const chunks = [];
    for (const { id, encoding, data } of frames) {
      const payload = new Uint8Array(1 + data.length);
      payload[0] = encoding;
      payload.set(data, 1);
      const header = new Uint8Array(10);
      for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
      const sz = payload.length;
      header[4] = (sz >>> 24) & 0xff;
      header[5] = (sz >>> 16) & 0xff;
      header[6] = (sz >>> 8) & 0xff;
      header[7] = sz & 0xff;
      chunks.push(header, payload);
    }
    const bodyLen = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(10 + bodyLen);
    out[0] = 0x49; // I
    out[1] = 0x44; // D
    out[2] = 0x33; // 3
    out[3] = 3; // v2.3
    out[6] = (bodyLen >>> 21) & 0x7f;
    out[7] = (bodyLen >>> 14) & 0x7f;
    out[8] = (bodyLen >>> 7) & 0x7f;
    out[9] = bodyLen & 0x7f;
    let off = 10;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  const enc = new TextEncoder();
  const tag1 = buildId3([
    { id: 'TPE1', encoding: 3, data: enc.encode('Boards of Canada\u0000') },
    { id: 'TIT2', encoding: 3, data: enc.encode('Roygbiv\u0007') },
  ]);
  const parsed1 = parseId3v2Metadata(tag1);
  assert.equal(parsed1.text, 'Boards of Canada - Roygbiv');

  // TXXX StreamTitle (ISO-8859-1)
  const txxxBytes = enc.encode('StreamTitle\0Midnight Ambient Mix');
  const tag2 = buildId3([{ id: 'TXXX', encoding: 0, data: txxxBytes }]);
  const parsed2 = parseId3v2Metadata(tag2);
  assert.equal(parsed2.text, 'Midnight Ambient Mix');

  // Invalid magic returns null
  assert.equal(parseId3v2Metadata(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])), null);

  // #EXTINF title wrapper extraction & sanitization (e.g. KQED)
  assert.equal(
    sanitizeExtinfTitle('title="Business Daily-BBC World Service"'),
    'Business Daily-BBC World Service',
  );
  assert.equal(sanitizeExtinfTitle("title='Morning Edition\u0007'"), 'Morning Edition');
  assert.equal(sanitizeExtinfTitle('  Plain Show Title  '), 'Plain Show Title');
  assert.equal(sanitizeExtinfTitle('no desc'), '');
  assert.equal(sanitizeExtinfTitle(' No Description '), '');
  assert.equal(sanitizeExtinfTitle('N/A'), '');
  assert.equal(sanitizeExtinfTitle(null), '');
});

test('slugifyPresetName, resolvePresetByQuery, and buildShareableStreamUrl support direct stream links', () => {
  assert.equal(slugifyPresetName('Radio France · FIP (HiFi)'), 'radio-france-fip-hifi');
  assert.equal(slugifyPresetName('Café & Noël!'), 'cafe-noel');
  assert.equal(slugifyPresetName('   '), '');
  assert.equal(slugifyPresetName(null), '');

  const presets = [
    {
      name: 'DAZ Radio',
      slug: 'daz-radio',
      url: 'https://stream.daz.radio/live/playlist.m3u8',
      isDaz: true,
    },
    {
      name: 'KQED Public Radio',
      slug: 'kqed-public-radio',
      url: 'https://hls.kqed.org/kqed-iheart/playlist.m3u8',
      isDaz: false,
    },
    {
      name: 'Radio France · FIP (HiFi)',
      slug: 'radio-france-fip-hifi',
      url: 'https://stream.radiofrance.fr/fip/fip_hifi.m3u8',
      isDaz: false,
    },
    {
      name: 'BBC Radio 6 Music',
      slug: 'bbc-radio-6-music',
      url: 'https://as-hls-ww-live.akamaized.net/pool_81827798/live/ww/bbc_6music/bbc_6music.isml/bbc_6music-audio=96000.m3u8',
      isDaz: false,
    },
    {
      name: 'BBC World Service',
      slug: 'bbc-world-service',
      url: 'https://as-hls-ww-live.akamaized.net/pool_87948813/live/ww/bbc_world_service/bbc_world_service.isml/bbc_world_service-audio=96000.m3u8',
      isDaz: false,
    },
  ];

  // Exact slug match & unique shorthand matches
  assert.equal(resolvePresetByQuery('radio-france-fip-hifi', presets)?.name, 'Radio France · FIP (HiFi)');
  assert.equal(resolvePresetByQuery('FIP', presets)?.name, 'Radio France · FIP (HiFi)');
  assert.equal(resolvePresetByQuery('kqed', presets)?.name, 'KQED Public Radio');
  assert.equal(resolvePresetByQuery('world-service', presets)?.name, 'BBC World Service');
  assert.equal(resolvePresetByQuery('6-music', presets)?.name, 'BBC Radio 6 Music');

  // Ambiguous or unknown queries return null
  assert.equal(resolvePresetByQuery('bbc', presets), null);
  assert.equal(resolvePresetByQuery('nonexistent', presets), null);
  assert.equal(resolvePresetByQuery('', presets), null);
  assert.equal(resolvePresetByQuery('fip', []), null);

  // Shareable URLs: preset without room, preset with room, default DAZ, custom URL with & without query token
  assert.deepEqual(
    buildShareableStreamUrl({
      origin: 'https://example.org/',
      streamUrl: 'https://stream.radiofrance.fr/fip/fip_hifi.m3u8',
      presets,
    }),
    {
      url: 'https://example.org/?preset=radio-france-fip-hifi',
      hasQueryParams: false,
    },
  );

  assert.deepEqual(
    buildShareableStreamUrl({
      origin: 'https://example.org',
      roomId: 'livingroom',
      streamUrl: 'https://hls.kqed.org/kqed-iheart/playlist.m3u8',
      presets,
    }),
    {
      url: 'https://example.org/?room=livingroom&preset=kqed-public-radio',
      hasQueryParams: false,
    },
  );

  assert.deepEqual(
    buildShareableStreamUrl({
      origin: 'https://example.org',
      roomId: 'livingroom',
      streamUrl: 'https://stream.daz.radio/live/playlist.m3u8',
      presets,
    }),
    {
      url: 'https://example.org/?room=livingroom',
      hasQueryParams: false,
    },
  );

  const customWithToken = buildShareableStreamUrl({
    origin: 'https://example.org',
    roomId: 'studio',
    streamUrl: 'https://cdn.example.net/live/audio.m3u8?token=abc123',
    presets,
  });
  assert.equal(customWithToken.hasQueryParams, true);
  assert.equal(
    customWithToken.url,
    'https://example.org/?room=studio&stream=https%3A%2F%2Fcdn.example.net%2Flive%2Faudio.m3u8%3Ftoken%3Dabc123',
  );
});
