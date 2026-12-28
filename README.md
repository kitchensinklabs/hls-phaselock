# hls-phaselock

Multi-device, millisecond-accurate live HLS audio synchronization in standard web browsers — built for decentralized internet radio (originally prototyped for [daz.radio](https://daz.radio)).

Play the same live HLS stream across laptops, desktops, and phones in different rooms with **< 5 ms house spread** and **zero long-term drift** — without modifying the audio stream, requiring native apps, or needing local NTP daemons on client devices.

---

## How It Works

1. **4-Timestamp SNTP Clock Sync (`public/lib/clock-sync.js` + `GET /api/time`)**
   - Estimates each browser's monotonic `performance.now()` offset against a high-resolution `process.hrtime.bigint()` server clock (`MonotonicWallClock`).
   - Uses minimum-RTT filtering (35% lowest-RTT subset with recency tie-breaker), MAD outlier rejection, Theil-Sen pairwise crystal-skew estimation, and smooth post-lock offset slewing (`2 ms/s` max) so TCP/Wi-Fi queueing spikes never jerk the audio timeline.
2. **Exact HLS Program-Time Extraction (`public/lib/hls-clock.js`)**
   - Interpolates exact UTC playback time from existing `#EXT-X-PROGRAM-DATE-TIME` tags and MPEG-TS 90 kHz PTS via `frag.programDateTime + (audio.currentTime - frag.start) * 1000` (with fallback to `hls.playingDate` and Safari's native `audio.getStartDate()`).
3. **Error-Adaptive PI Phase-Locked Loop (`public/lib/sync-pll.js`)**
   - Driven by a background-safe 20 Hz Web Worker (`public/lib/ticker-worker.js`) so tabs stay locked even when unfocused.
   - **Coarse seek (`|err| > 900 ms`)** with adaptive per-device seek-resume latency lead (`seekLeadMs`) so slow-seeking mobile/PipeWire pipelines land near `0 ms` on the very first seek instead of seek-looping.
   - **5-sample median pre-filter + symmetric EMA** rejects OS/PipeWire audio hiccups without peak-rectification bias.
   - **Continuous piecewise-linear P + anti-windup I** pulls large offsets in fast (`±4%`), holds steady inside `±12 ms` at inaudible rates (`< 0.15%`), and learns each device's hardware crystal skew (`±200 ppm`).
4. **iOS Ballistic Zero-Skip Controller (`public/lib/ios-ballistic.js`)**
   - On iOS (both `hls.js` `ManagedMediaSource` and Safari Native `AVPlayer`), every write to `audio.playbackRate` flushes CoreAudio / Bluetooth A2DP (~25–250 ms audible skip).
   - Instead of continuous micro-nudging, `IosBallisticController` holds a single constant rate (`4%` fast / `1.5%` fine) with **zero rate writes**, schedules a sub-millisecond predictive stop snap at `-landingFlushMs` so the stop flush lands right on `0 ms`, and uses **Schmitt-trigger hysteresis** (`±3.0 ms` acquire / `±4.5 ms` cruise hold for `2.5 s`) with separate fast/fine flush calibration and automatic Bluetooth route-change detection.
5. **Hardware & Bluetooth Latency Calibration**
   - Per-device **Manual Latency Compensation** (`-500 ms` to `+500 ms`, persisted in `localStorage`) + optional `AudioContext` `outputLatency` auto-latch + a **1 Hz synchronized Click Test** (`public/lib/click-test.js`) to align speakers and Bluetooth headphones by ear.
6. **Live Sync Lab Dashboard & Optional WebGL2 Audio Scope**
   - Real-time 10 fps Canvas 2D phase error history chart (`±6 ms` green lock zone), live multi-device SSE fleet table with **House Spread Δ**, and an opt-in GPU-accelerated **Broadcast Audio Scope** (spectrum, waterfall spectrogram, M/S stereo goniometer, PNG export) powered by `whitehatgl` from [whitehatrf](https://github.com/jstockdale/whitehatrf).

---

## Real-World Browser Findings Solved Here

Building and measuring this across Linux Chrome, Linux Firefox, and iOS Safari (with and without Bluetooth A2DP headphones) surfaced several subtle browser engine traps that `hls-phaselock` handles automatically:

- **Chromium WSOLA `±1100 ppm` deadzone:** When `audio.preservesPitch = true`, Chromium's `AudioRendererAlgorithm` (WSOLA) quantizes small speed offsets (`|playbackRate - 1.0| < ~0.0011`) straight to `1.0000×`, freezing fine lock at `±8–10 ms`. Setting `preservesPitch = false` routes through `SincResampler` with double-precision tracking down to sub-millisecond lock. Even in `Auto` / `Always` pitch-preservation modes, `hls-phaselock` automatically bypasses WSOLA below `±0.20%` (`< 3.5 cents`, inaudible).
- **Direct `<audio>` by default (zero underruns):** Unconditionally piping `<audio>` through `AudioContext({ latencyHint: 'interactive' })` causes PipeWire/ALSA micro-dropouts and ~42 ms cross-browser latency skew. `hls-phaselock` plays pure direct `<audio>` by default and only creates a `'playback'`-hinted `AudioContext` when **Audio Scope**, **Click Test**, or **Auto OS Latency** is enabled.
- **Browser-aware rate write throttling:** Chrome/Edge accept smooth `40 ppm / 250 ms` updates cleanly; Firefox's `AudioSink::SetPlaybackRate` stays smoother with `120 ppm / 500 ms`; iOS uses the 2-write ballistic controller.
- **iOS Native HLS live-edge holdback:** Apple's native `AVPlayer` enforces RFC 8216's 3–4 segment live-edge holdback (`12–16 s` behind live), whereas `hls.js` (`ManagedMediaSource` on iOS 17.1+) locks cleanly at `16 s`. For pre-17.1 Native HLS fallback, set shared target latency to `20 s` or `24 s`.

---

## Quick Start

Requires **Node.js ≥ 22** (zero runtime server dependencies beyond vendored `hls.js`).

```bash
npm install
npm start
```

By default, the server binds strictly to **`127.0.0.1:8789`** for safe local use and reverse-proxy deployment (e.g. Tailscale Serve HTTPS):

```bash
# Optional: expose securely across your Tailnet with TLS termination
tailscale serve --bg --https=8789 http://127.0.0.1:8789
```

To bind directly on your LAN instead:

```bash
HOST=0.0.0.0 PORT=8789 npm start
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`127.0.0.1` for reverse proxy / Tailscale Serve, `0.0.0.0` for direct LAN) |
| `PORT` | `8789` | Listening port |
| `ALLOWED_HOSTS` | *(none)* | Comma-separated extra hostnames allowed in `Host` / `X-Forwarded-Host` (loopback and `*.ts.net` are allowed by default) |
| `CORS_TIME_ORIGIN` | *(none)* | Optional explicit `Access-Control-Allow-Origin` for cross-origin `/api/time` consumers (no wildcard CORS) |

### Multi-Device Test Steps

1. Open the app URL on two or more devices (desktops, laptops, phones).
2. Name each device in the top-right box and hit **▶ Play Live** on each.
3. Within ~2–15 seconds, devices converge into the `±6 ms` green **LOCKED** band and appear in **Connected House Devices** with live **House Spread Δ**.
4. *(Optional acoustic trim)* For Bluetooth speakers or headphones, turn on **Click Test: ON (1 Hz)** on two devices and nudge **Manual Latency Compensation (+)** until the clicks merge into a single crisp tick.

---

## Automated Tests

```bash
npm test
```

Runs 20 deterministic unit, closed-loop simulation, HTTP/SSE integration, and security tests across:
- `test/clock-sync.test.mjs` — SNTP min-RTT spike rejection, Theil-Sen oscillator skew recovery, smooth slewing.
- `test/sync-pll.test.mjs` — 10-minute opposite `±80 ppm` crystal skew + Bluetooth latency + `25 ms` quantization lock, Firefox `±18 ms` jitter immunity, background-tab lock & 10s freeze recovery, 650 ms iOS seek-stall 1-seek lock.
- `test/ios-ballistic.test.mjs` — Bluetooth `240 ms / 188 ms` asymmetric flush lock (`≤ 4` writes), separate fast/fine calibration, Schmitt-trigger `±3.0 / ±4.5 ms` cruise hold, `maxFinePasses` cap, and mid-session Bluetooth route changes.
- `test/server.test.mjs` & `test/security.test.mjs` — `/api/time`, `/api/room`, `/api/telemetry`, SSE, Host/DNS-rebinding `421`, CSRF `403`/`415`, strict CSP & security headers, HMAC public IDs, rate limits, and static realpath containment.

---

## Integrating Into an Existing Web Player (e.g. SvelteKit + `hls.js`)

The core sync modules in `public/lib/` are standalone zero-dependency ES modules:

- [`public/lib/clock-sync.js`](public/lib/clock-sync.js) — `ClockSync` (4-timestamp SNTP client)
- [`public/lib/sync-pll.js`](public/lib/sync-pll.js) — `SyncPLL` (error-adaptive PI PLL)
- [`public/lib/ios-ballistic.js`](public/lib/ios-ballistic.js) — `IosBallisticController` (iOS zero-skip 2-write lock)
- [`public/lib/hls-clock.js`](public/lib/hls-clock.js) — `getHlsPlayingDateMs` / `getHlsWindowInfo` / `setPreservesPitch`

### 1. Minimal `/api/time` Server Endpoint

Host this on a real persistent server (Node/Go/Rust/SvelteKit Node adapter — avoid stateless Cloudflare Workers, which freeze `Date.now()` between I/O calls):

```ts
// Example SvelteKit endpoint: src/routes/api/time/+server.ts
const bootWallMs = Date.now();
const bootHrNs = process.hrtime.bigint();
const serverNowMs = () => bootWallMs + Number(process.hrtime.bigint() - bootHrNs) / 1e6;

export function GET() {
  const t1 = serverNowMs();
  const t2 = serverNowMs();
  return new Response(JSON.stringify({ t1, t2 }), {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store, no-cache, must-revalidate',
    },
  });
}
```

### 2. Recommended `hls.js` Configuration

Prefer `Hls.isSupported()` before `canPlayType('application/vnd.apple.mpegurl')` so iOS 17.1+ (`ManagedMediaSource`) uses the same PDT/PTS pipeline as desktop browsers, and disable `hls.js`'s own live-sync rate chasing so it never fights your PLL:

```js
new Hls({
  enableWorker: true,
  lowLatencyMode: false,
  liveSyncDuration: 16,
  liveMaxLatencyDuration: 36,
  maxLiveSyncPlaybackRate: 1,
  maxBufferLength: 30,
  maxMaxBufferLength: 60,
  backBufferLength: 30,
});
```

---

## Security Hardening

- Binds to `127.0.0.1` by default (never exposes LAN/Tailnet interfaces in API responses).
- Strict `Host` / `X-Forwarded-Host` allowlist (`421 Misdirected Request` blocks DNS rebinding).
- Same-origin CSRF checks (`Origin`, `Sec-Fetch-Site`, strict `Content-Type: application/json`) on all state-changing endpoints; no wildcard CORS.
- Strict Content Security Policy (no `'unsafe-inline'`), `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `CORP`/`COOP: same-origin`.
- Client device IDs are HMAC-SHA256 hashed server-side before broadcast so peers cannot spoof or hijack each other's rows; all telemetry values are clamped and control/BiDi characters stripped.
- Bounded device map, SSE client cap, SSE outbound backpressure drop, per-IP sliding-window rate limits, and `fs.realpath` static file containment.

---

## License

BSD 3-Clause License — see [LICENSE](LICENSE).

Includes vendored builds of:
- [`hls.js`](https://github.com/video-dev/hls.js) (Apache-2.0)
- `whitehatgl` from [`whitehatrf`](https://github.com/jstockdale/whitehatrf) (BSD-3-Clause)
