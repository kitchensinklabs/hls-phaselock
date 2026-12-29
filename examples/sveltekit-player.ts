/**
 * Example browser integration (e.g. inside a SvelteKit radio player component).
 *
 * Every listener who presses Play automatically locks to the same UTC stream
 * timestamp (serverNowMs - 16000) with zero room codes or peer discovery.
 */

import Hls from 'hls.js';
import { HlsPhaselock, getRecommendedHlsConfig } from 'hls-phaselock';

export function createSyncedRadioPlayer(audio: HTMLAudioElement, streamUrl: string) {
  const targetLatencyMs = 16000;
  let hls: Hls | null = null;

  const phaselock = new HlsPhaselock({
    // Point at same-origin '/api/time' OR your dedicated VPS time server (e.g. 'https://time.daz.radio/api/time')
    timeUrl: '/api/time',
    targetLatencyMs,
    // Optional per-device Bluetooth / speaker trim (ms), persisted in localStorage
    hardwareLatencyMs: Number(localStorage.getItem('radio-trim-ms') ?? 0),
    onTick: ({ result, appliedPlaybackRate, pdtSmoothing }) => {
      // Optional: update a subtle "Synced" indicator in your player UI
      void result;
      void appliedPlaybackRate;
      void pdtSmoothing;
    },
  });

  // Start SNTP clock warmup immediately so time is locked before the user clicks Play
  phaselock.start();

  function play() {
    if (Hls.isSupported()) {
      // Prefer hls.js everywhere (including iOS 17.1+ ManagedMediaSource)
      hls = new Hls(getRecommendedHlsConfig(targetLatencyMs));
      hls.loadSource(streamUrl);
      hls.attachMedia(audio);
      phaselock.attach({ audio, hls, engine: 'hlsjs' });
    } else if (audio.canPlayType('application/vnd.apple.mpegurl')) {
      // Pre-iOS-17.1 Native HLS fallback (use 20s target latency for AVPlayer live-edge margin)
      phaselock.setTargetLatencyMs(20000);
      audio.src = streamUrl;
      phaselock.attach({ audio, hls: null, engine: 'native' });
    }
    return audio.play();
  }

  function stop() {
    phaselock.detach();
    hls?.destroy();
    hls = null;
    audio.pause();
  }

  function setTrimMs(ms: number) {
    localStorage.setItem('radio-trim-ms', String(ms));
    phaselock.setHardwareLatencyMs(ms);
  }

  function destroy() {
    stop();
    phaselock.destroy();
  }

  return { play, stop, setTrimMs, phaselock, destroy };
}
