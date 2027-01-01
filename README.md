# hls-phaselock

[![CI](https://github.com/kitchensinklabs/hls-phaselock/actions/workflows/ci.yml/badge.svg)](https://github.com/kitchensinklabs/hls-phaselock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/kitchensinklabs/hls-phaselock?color=f97316)](https://github.com/kitchensinklabs/hls-phaselock/releases)

Multi-device, millisecond-accurate live HLS audio synchronization in standard web browsers — built for decentralized internet radio (originally prototyped for [daz.radio](https://daz.radio)).

Play the same live HLS stream across laptops, desktops, and phones in different rooms with **< 5 ms house spread** and **zero long-term drift** — without modifying the audio stream, requiring native apps, or needing peer-to-peer discovery.

![hls-phaselock overview](docs/hero-illustration.svg)

---

## How It Works

Every browser locks **independently** to one shared UTC reference clock (`GET /api/time`) and aligns its HLS stream to the same target program time (`serverNowMs - 20000`). Devices in the same house never need to discover or talk to each other directly — and over the open internet, two devices on the same home Wi-Fi share the same ISP path so uplink/downlink ISP asymmetry cancels out automatically.

1. **4-Timestamp SNTP Clock Sync (`public/lib/clock-sync.js` + `GET /api/time`)**
   - Estimates each browser's monotonic `performance.now()` offset against a high-resolution `process.hrtime.bigint()` server clock (`MonotonicWallClock`).
   - Uses minimum-RTT filtering (35% lowest-RTT subset with recency tie-breaker), MAD outlier rejection, Theil-Sen pairwise crystal-skew estimation, jittered WAN-friendly maintenance polling (`12 s ± 20%`), and smooth post-lock offset slewing (`2 ms/s` max).
2. **Exact HLS Program-Time Extraction & Auto-PDT Smoothing (`public/lib/hls-clock.js`)**
   - Interpolates exact UTC playback time from existing `#EXT-X-PROGRAM-DATE-TIME` tags and MPEG-TS 90 kHz PTS via `frag.programDateTime + (audio.currentTime - frag.start) * 1000` (with fallback to `hls.playingDate` and Safari's native `audio.getStartDate()`).
   - Includes `StreamEpochEstimator`, which stays completely **off** (zero-lag exact passthrough) on clean monotonic-PDT streams, and automatically engages only when a packager injects noisy wall-clock PDT jumps across segments — locking playback to continuous MPEG-TS PTS via a shared linear trimmed-mean epoch EMA (`tau = 65 s`) with **velocity feed-forward** into `SyncPLL`, resetting cleanly on `#EXT-X-DISCONTINUITY`.
3. **Headless Drop-In Controller (`public/lib/phaselock.js` → `HlsPhaselock`)**
   - Single zero-dependency class combining `ClockSync`, `SyncPLL`, `IosBallisticController`, `StreamEpochEstimator`, adaptive `seekLeadMs`, Chromium WSOLA deadzone protection, browser-aware rate throttling, `PAUSED`/`STALLED` playback health detection, 20 Hz background heartbeat ticker, and `visibilitychange` failsafes.
4. **Error-Adaptive PI Phase-Locked Loop (`public/lib/sync-pll.js`)**
   - Coarse seek (`|err| > 900 ms`) with adaptive per-device seek-resume latency lead (`seekLeadMs`) so slow decoders land near `0 ms` on Seek #1.
   - 5-sample median pre-filter + symmetric EMA rejects OS/PipeWire audio hiccups without peak-rectification bias.
   - Continuous piecewise-linear P (`±4%` pull-in, `< 0.15%` inside `±12 ms`) + anti-windup crystal-skew I (`±200 ppm`).
5. **iOS Ballistic Zero-Skip Controller (`public/lib/ios-ballistic.js`)**
   - On iOS (both `hls.js` `ManagedMediaSource` and Safari Native `AVPlayer`), every write to `audio.playbackRate` flushes CoreAudio / Bluetooth A2DP (~25–250 ms audible skip).
   - Holds a single constant rate (`4%` fast / `1.5%` fine) with **zero rate writes**, fires a predictive sub-millisecond stop snap at `-landingFlushMs`, uses **Schmitt-trigger hysteresis** (`±3.0 ms` acquire / `±4.5 ms` cruise hold for `2.5 s`), calibrates fast vs. fine flushes separately, and auto-adapts on mid-session Bluetooth route changes.
6. **Optional Sync Lab Dashboard & Private Rooms (`server.mjs` + `public/`)**
   - Live 10 fps Canvas 2D phase error chart (`±6 ms` green lock zone), per-device **Manual Latency Compensation** + **1 Hz Click Test**, opt-in `whitehatgl` WebGL2 **Broadcast Audio Scope**, and optional private room scoping (`/?room=party42`) for multi-device house status.

### Signal & Control Architecture

```mermaid
flowchart LR
  subgraph Origin["Broadcast & Time Origin"]
    HLS["Live HLS Stream<br/>(#EXT-X-PROGRAM-DATE-TIME + 90 kHz PTS)"]
    TIME["GET /api/time<br/>(MonotonicWallClock · 4-ts SNTP)"]
    LAB["Optional Sync Lab Server<br/>(server.mjs · SSE ?room= telemetry)"]
  end

  subgraph Browser["Each Browser Independently (HlsPhaselock)"]
    CLK["ClockSync<br/>Min-RTT subset + MAD + Theil-Sen skew"]
    EST["StreamEpochEstimator<br/>Auto-OFF on clean PDT;<br/>PTS linear EMA + velocity FF on noisy PDT"]
    ERR["Phase Error<br/>(serverNow - targetLatency + hwTrim) - playingDate"]
    PLL["Desktop: SyncPLL<br/>5-sample median + PI + FF<br/>(SincResampler · WSOLA bypass)"]
    IOS["iOS: IosBallisticController<br/>2-write zero-skip pull-in +<br/>±3.0 / ±4.5 ms Schmitt cruise"]
    AUD["Direct HTML5 Audio Output<br/>(locked to same UTC acoustic instant)"]
  end

  TIME -- "t0, t1, t2, t3<br/>(ISP asymmetry cancels)" --> CLK
  HLS -- "fragments + currentTime" --> EST
  CLK -- "serverNowMs" --> ERR
  EST -- "playingDateMs" --> ERR
  EST -. "epoch velocity FF" .-> PLL
  ERR --> PLL
  ERR --> IOS
  PLL -- "throttled playbackRate / coarse seek" --> AUD
  IOS -- "2-write ballistic rate + predictive stop" --> AUD
  PLL -. "optional telemetry / SSE" .-> LAB
```

---

## Real-World Browser Findings Solved Here

- **Chromium WSOLA `±1100 ppm` deadzone:** When `audio.preservesPitch = true`, Chromium's `AudioRendererAlgorithm` (WSOLA) quantizes `|playbackRate - 1.0| < ~0.0011` straight to `1.0000×`, freezing fine lock at `±8–10 ms`. Setting `preservesPitch = false` routes through `SincResampler` down to sub-millisecond lock. Even in `Auto` / `Always` pitch-preservation modes, `HlsPhaselock` automatically bypasses WSOLA below `±0.20%` (`< 3.5 cents`, inaudible).
- **Direct `<audio>` by default (zero underruns):** Unconditionally piping `<audio>` through `AudioContext({ latencyHint: 'interactive' })` causes PipeWire/ALSA micro-dropouts and ~42 ms cross-browser latency skew. Default playback stays on pure direct `<audio>`; a `'playback'`-hinted `AudioContext` is created only when Audio Scope, Click Test, or Auto OS Latency is enabled.
- **Browser-aware rate write throttling:** Chrome/Edge accept smooth `40 ppm / 250 ms` updates cleanly; Firefox's `AudioSink::SetPlaybackRate` stays smoother with `120 ppm / 500 ms`; iOS uses the 2-write ballistic controller.
- **iOS Native HLS live-edge holdback:** Apple's native `AVPlayer` enforces RFC 8216's 3–4 segment live-edge holdback (`12–16 s` behind live), whereas `hls.js` (`ManagedMediaSource` on iOS 17.1+) locks cleanly at `16 s`. For pre-17.1 Native HLS fallback, use `20 s` or `24 s` target latency.
- **Noisy wall-clock `#EXT-X-PROGRAM-DATE-TIME` packagers:** Some HLS encoders/archive players stamp wall-clock segment emit time into `#EXT-X-PROGRAM-DATE-TIME` (`±150–680 ms` jumps per 4 s segment plus slow `±250 ms` drift waves) even while the underlying 90 kHz MPEG-TS PTS is exact to `0.001 ms`. `StreamEpochEstimator` detects `> 15 ms` spread / `> 10 ms` adjacent segment jumps automatically, switches to continuous PTS + shared linear trimmed-mean epoch tracking (`tau = 65 s`, guaranteeing exact exponential cross-device convergence), feeds epoch slew velocity forward into `SyncPLL` to eliminate common-mode lag and `driftPpm` windup, and auto-disengages once the stream returns to clean monotonic timestamps.

---

## Using `hls-phaselock` on Your Radio Site (Works With Any Hosting)

### Option A — Static / Edge Frontend (Cloudflare Pages, Vercel, Netlify) + VPS `/api/time`

Edge runtimes like Cloudflare Workers freeze `Date.now()` across non-I/O execution (Spectre mitigation), which breaks sub-ms SNTP timestamps. Host the frontend anywhere you like, and run our tiny zero-dependency `/api/time` server on your stream/radio VPS (e.g. `https://time.daz.radio/api/time`):

```bash
HOST=127.0.0.1 PORT=8790 \
  ALLOWED_HOSTS=time.daz.radio \
  CORS_TIME_ORIGIN=https://daz.radio \
  npm run start:time
```

Then point your player at `timeUrl: 'https://time.daz.radio/api/time'`.

### Option B — Persistent Node Frontend (e.g. SvelteKit `adapter-node`)

Drop [`examples/sveltekit-time-endpoint.ts`](examples/sveltekit-time-endpoint.ts) into `src/routes/api/time/+server.ts`, and wire [`HlsPhaselock`](public/lib/phaselock.js) into your player as shown in [`examples/sveltekit-player.ts`](examples/sveltekit-player.ts):

```bash
npm install github:kitchensinklabs/hls-phaselock#v0.1.0
```

Package exports:
- `hls-phaselock` — `HlsPhaselock`, `ClockSync`, `SyncPLL`, `IosBallisticController`, `StreamEpochEstimator`, `AudioRouteRecovery`, `detectBrowserProfile`, `getRecommendedHlsConfig`, `getHlsPlayingDateMs`, `getHlsWindowInfo`, `setPreservesPitch`, `SyncClickTest`
- `hls-phaselock/time-server` — standalone zero-dependency `/api/time` micro-server (`createTimeServer`)
- `hls-phaselock/sync-server` — full Sync Lab + private `?room=` telemetry/SSE server (`createSyncServer`)

```ts
import Hls from 'hls.js';
import { HlsPhaselock, getRecommendedHlsConfig } from 'hls-phaselock';

const phaselock = new HlsPhaselock({
  timeUrl: '/api/time', // or 'https://time.daz.radio/api/time'
  targetLatencyMs: 20000,
});
phaselock.start();

const hls = new Hls(getRecommendedHlsConfig(20000));
hls.loadSource('https://stream.daz.radio/live/playlist.m3u8');
hls.attachMedia(audio);
phaselock.attach({ audio, hls, engine: 'hlsjs' });
```

---

## Running the Sync Lab Demo Locally

The built-in Sync Lab dashboard gives you a live `±6 ms` phase-error trace, crystal-skew readout, automatic `PDT smoothed` indicator, 1 Hz Click Test, and a real-time Connected House Devices table:

![DAZ Radio Sync Lab locked at -0.3 ms](docs/sync-lab-screenshot.png)

Requires **Node.js ≥ 22**.

```bash
npm install
npm start
```

Binds strictly to **`127.0.0.1:8789`** by default (safe for reverse proxies such as Tailscale Serve):

```bash
tailscale serve --bg --https=8789 http://127.0.0.1:8789
```

Or bind directly on your LAN:

```bash
HOST=0.0.0.0 PORT=8789 npm start
```

Append an optional private room token (e.g. `/?room=livingroom`) to isolate the Connected House Devices table and shared latency setting per household.

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`127.0.0.1` for reverse proxy / Tailscale Serve, `0.0.0.0` for LAN) |
| `PORT` | `8789` (`8790` for `time-server.mjs`) | Listening port |
| `ALLOWED_HOSTS` | *(none)* | Comma-separated extra hostnames allowed in `Host` / `X-Forwarded-Host` (loopback and `*.ts.net` allowed by default) |
| `CORS_TIME_ORIGIN` | *(none)* | Optional explicit `Access-Control-Allow-Origin` for cross-origin `/api/time` consumers (never wildcard) |
| `TARGET_LATENCY_MS` | `20000` | Default target latency behind live (`ms`, clamped `4000–180000`) for `server.mjs` and `time-server.mjs` |
| `DEFAULT_STREAM_URL` | `https://stream.daz.radio/live/playlist.m3u8` | Default HLS stream URL for all rooms (and locked stream for the default `/` room) |
| `ALLOW_CUSTOM_STREAMS` | `false` | Opt-in (`true`) to allow custom `https://` HLS streams in private `?room=` sessions; when enabled, `server.mjs` widens **only** `media-src` and `connect-src` in `HTML_CSP` to `https:` (keeping `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'` strict) |
| `STREAM_PRESETS` | *(none)* | Optional JSON array of operator presets (`[{"name":"Radio France · FIP (HiFi)","url":"https://stream.radiofrance.fr/fip/fip_hifi.m3u8"}]`); validated at startup, assigned a URL `slug`, listed beneath the default station in the dropdown (with Custom URL last), and added to CSP |

### Multi-Stream Rooms, Direct Links, Room Volume, PDT-less (`SEQ`) Mode & Security Notes

- **Direct shareable stream links (`?preset=` / `?stream=`):** Share a preset (`/?preset=fip` or `/?room=livingroom&preset=kqed`) or any allowed custom HTTPS HLS URL (`/?stream=https%3A%2F%2F...`), or click **Copy Link** in *Room & Stream Settings*. Honoring Model 2, opening a direct link **never** auto-fetches a third-party stream or auto-mutates `/api/room` on `GET`: solo links display the station/hostname and wait for **▶ Play Live**; links into an existing `?room=` that is on a different stream show a clear banner offering **Load for Room & Play** or **Play Locally Only**.
- **Room-wide volume control (opt-in):** In private `?room=` sessions, *Room & Stream Settings* exposes a shared **Room Volume** slider and **Mute** toggle (`roomVolume`, clamped `[0, 1]`, monotonic `roomVolumeVersion`, disabled with `403` on the default `/` room). **Follow room volume** starts **OFF** by default on every device (`localStorage`), never blasts quiet devices on fresh room load or server restart, and still lets you adjust local volume freely. *(Note: iOS Safari locks direct `<audio>` volume to hardware buttons; Mute/0% still silences playback, and enabling **Audio Scope** routes through WebAudio `GainNode` for full software gain.)*
- **Model 2 switching:** Switching a stream in a private `?room=` shows a manual confirmation banner (naming the target hostname) on other playing tabs by default — no silent third-party fetches. Devices can opt in locally to **Follow room stream switches** (`localStorage`, default off), which still displays a visible toast naming the new hostname on every switch.
- **UTC-relative Auto-Latency (`4–180 s`):** Some HLS streams lag significantly behind real UTC (e.g. a 60 s playlist window lagging ~25 s behind live UTC). In private rooms, Sync Lab automatically computes a safe target latency inside `[minAge, maxAge]` using real `serverNowMs` when the current latency falls outside the stream window, and provides an **Auto** button plus a `4–180 s` custom latency input.
- **PDT-less streams (`SEQ` room-relative mode):** Streams without `#EXT-X-PROGRAM-DATE-TIME` tags automatically fall back (in `hls.js`) to room-relative sequence synchronization (`SEQ`): the first valid player publishes a room-scoped `(streamKey, streamVersion, cc)` anchor keyed by canonical segment filename or `frag.sn`, accumulating real `frag.duration` (never `sn * targetduration`), rolling forward monotonically only from a `LOCKED` client on the current `streamVersion`, and resetting cleanly on `#EXT-X-DISCONTINUITY` or sequence rollback. Every `LOCKED` badge and spread pill explicitly labels `PDT` vs `SEQ` (`LOCKED · SEQ (room)`, `Room Spread Δ (SEQ · room-relative)`), and `SEQ` figures are never mixed with `PDT` figures. Pre-17.1 Safari Native HLS (which exposes no `frag.sn`) shows a clear unsynced notice.
- **Non-DAZ metadata:** AzuraCast now-playing polling runs only for the DAZ preset; other streams display sanitized in-band ID3 metadata or `#EXTINF` titles, falling back to `hostname/pathname`.
- **Rooms are capabilities, not access control:** Anyone with a `?room=` link can switch that room's stream, target latency, and room volume (the default `/` room stays locked to `DEFAULT_STREAM_URL` and rejects room volume writes with `403`).
- **Room state is in memory:** A server restart resets every room's stream, latency, volume, and anchor (connected clients detect the restart via `serverBootId`, display a clear room-reset notice, and avoid blasting quiet devices with the default volume).
- **URL guardrails & honest limits:** Server-side `new URL()` validation rejects non-HTTPS, userinfo, single-label hosts, `.local`/`.internal`/`.home.arpa`/`.lan`/`.ts.net` suffixes, loopback, RFC 1918, link-local (`169.254/16`), `0.0.0.0/8`, CGNAT/Tailscale (`100.64.0.0/10`), IPv6 `::1`/ULA/link-local, and all IPv4-mapped `::ffff:*` literals. Hostname checks alone cannot stop a public DNS name resolving to a LAN IP or HTTP redirects — HTTPS with valid certificates, Chrome's Private Network Access, `credentials: "omit"` / `referrerPolicy: "no-referrer"`, and Model 2's no-auto-fetch default are what bound that risk.
- **Token hygiene:** Raw stream URLs are never logged or persisted in `localStorage`; telemetry and `House Spread Δ` use only `streamKey` (`origin + pathname`). The full URL (query tokens included) lives only in the room's stream payload broadcast over SSE to members of that room.

---

## Automated Tests & Coverage

```bash
npm run check          # Syntax check all server & library modules
npm test               # Run all 77 unit, simulation, WAN, room, multi-stream, SEQ, iOS, route-recovery, and security tests
npm run test:coverage  # Enforce coverage thresholds (>=85% lines, >=75% branches, >=80% funcs)
```

Test suites:
- `test/clock-sync.test.mjs` — SNTP min-RTT spike rejection, Theil-Sen oscillator skew recovery, smooth slewing, WAN ISP-asymmetry cancellation between same-house devices, malformed response rejection, and lifecycle polling.
- `test/sync-pll.test.mjs` — 10-minute opposite `±80 ppm` crystal skew + Bluetooth delay + `25 ms` quantization lock, Firefox `±18 ms` jitter immunity, background-tab lock & 10 s pause recovery, 650 ms iOS seek-stall 1-seek lock.
- `test/ios-ballistic.test.mjs` — Bluetooth `240 ms / 188 ms` asymmetric flush lock (`≤ 4` writes), separate fast/fine calibration, Schmitt-trigger `±3.0 / ±4.5 ms` cruise hold, `maxFinePasses` cap, and mid-session Bluetooth route changes.
- `test/hls-clock.test.mjs` — Exact fragment PDT containment, boundary fallback, `hls.playingDate`, Safari Native `getStartDate()`, window bounds, and `StreamEpochEstimator` (clean passthrough, auto-activation/deactivation on `±340 ms` noisy PDT, 2-browser closed-loop convergence, `±270 ms` wandering-PDT velocity feed-forward, and `#EXT-X-DISCONTINUITY` reset).
- `test/phaselock.test.mjs` — End-to-end headless `HlsPhaselock` tests: browser profiling, Chromium WSOLA deadzone bypass, adaptive `seekLeadMs`, Firefox vs. Chrome throttling, iOS `freezeIntegral`, `PAUSED`/`STALLED` health reporting, window warnings, and `visibilitychange` failsafe.
- `test/stream-url.test.mjs` — Strict `new URL()` validation (HTTPS-only, userinfo, single-label hosts, loopback, RFC 1918, link-local, CGNAT/Tailscale `100.64/10`, decimal/octal/hex IPv4, IPv6 ULA/link-local/`::ffff:*`), token-free `streamKey`, untrusted metadata sanitization, ID3v2 text frame parsing, and direct stream link helpers (`slugifyPresetName`, `resolvePresetByQuery`, `buildShareableStreamUrl`).
- `test/server.test.mjs`, `test/time-server.test.mjs`, `test/security.test.mjs` — `/api/time`, standalone `time-server.mjs`, private `?room=` isolation, multi-stream `ALLOW_CUSTOM_STREAMS` CSP & server-owned `streamVersion` (`409` stale guard), preset `slug` exposure, private-room `roomVolume` validation/clamping/monotonic versions (`403` on default room), per-room stream-switch rate limits, `streamKey`-scoped `maxSpreadMs`, `PAUSED`/`STALLED` spread exclusion, `pdtSmoothed` telemetry, SSE live discovery, DNS-rebinding `421`, CSRF `403`/`415`, strict CSP & security headers, HMAC public IDs, rate limits, and `fs.realpath` static containment.

---

## License

BSD 3-Clause License — see [LICENSE](LICENSE).

Includes vendored builds of:
- [`hls.js`](https://github.com/video-dev/hls.js) (Apache-2.0)
- `whitehatgl` from [`whitehatrf`](https://github.com/jstockdale/whitehatrf) (BSD-3-Clause)
