# Changelog

All notable changes to `hls-phaselock` are documented in this file.

## [0.1.0] - 2026-12-29

Initial public release of `hls-phaselock` — multi-device, millisecond-accurate live HLS audio synchronization for standard web browsers.

### Added
- **Headless browser library (`hls-phaselock`):**
  - `HlsPhaselock`: drop-in controller unifying SNTP clock sync, error-adaptive PI PLL, iOS ballistic lock, auto-PDT smoothing, Chromium WSOLA deadzone bypass (`< ±0.20%`), browser-aware rate write throttling, adaptive `seekLeadMs`, `PAUSED`/`STALLED` health detection, 20 Hz background Web Worker ticker, and `visibilitychange` failsafes.
  - `ClockSync`: 4-timestamp SNTP clock synchronization with min-RTT filtering, MAD outlier rejection, Theil-Sen pairwise crystal-skew estimation, WAN-friendly jittered polling (`12 s ± 20%`), and smooth post-lock offset slewing.
  - `SyncPLL`: critically-damped error-adaptive PI phase-locked loop with 5-sample median pre-filtering, symmetric EMA, anti-windup crystal-skew integration (`±200 ppm`), and epoch velocity feed-forward.
  - `IosBallisticController`: 2-write zero-skip ballistic controller for iOS (`hls.js` `ManagedMediaSource` and Safari Native `AVPlayer`) with separate fast/fine CoreAudio/Bluetooth flush calibration, predictive sub-ms stop snap, Schmitt-trigger hysteresis (`±3.0 ms` acquire / `±4.5 ms` cruise hold), and automatic mid-session Bluetooth route-shift adaptation.
  - `StreamEpochEstimator`: auto-activating PTS-locked epoch estimator that stays completely off on clean monotonic-PDT streams and automatically smooths noisy wall-clock `#EXT-X-PROGRAM-DATE-TIME` streams via a shared linear trimmed-mean EMA (`tau = 65 s`) + velocity feed-forward, with clean `#EXT-X-DISCONTINUITY` resets.
  - `SyncClickTest`, `detectBrowserProfile`, `getRecommendedHlsConfig`, `getHlsPlayingDateMs`, `getHlsWindowInfo`, `setPreservesPitch`.
- **Servers & Deployment:**
  - `time-server.mjs` (`hls-phaselock/time-server`): standalone zero-dependency `/api/time` micro-server for static/edge frontends (Cloudflare Pages, Vercel, Netlify).
  - `server.mjs` (`hls-phaselock/sync-server`): hardened Sync Lab server bound strictly to `127.0.0.1:8789` by default with optional private `?room=<id>` isolation, SSE live fleet updates, DNS-rebinding Host allowlist, CSRF enforcement, strict CSP, HMAC public IDs, rate limits, and `fs.realpath` static containment.
  - Sync Lab UI (`public/`): 10 fps Canvas 2D phase error chart (`±6 ms` green lock band), per-device manual latency trim + 1 Hz Click Test, Connected House Devices table, and opt-in `whitehatgl` WebGL2 Broadcast Audio Scope.
  - SvelteKit integration examples (`examples/sveltekit-time-endpoint.ts`, `examples/sveltekit-player.ts`).
- **Verification & CI:**
  - 40 automated unit, closed-loop multi-device simulation, WAN asymmetry, room isolation, and security tests (`> 92%` line coverage, `> 81%` branch coverage, `> 87%` function coverage).
  - GitHub Actions CI matrix across Node.js 22 and 24 enforcing syntax checks and coverage gates.
