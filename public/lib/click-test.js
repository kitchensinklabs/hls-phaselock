/**
 * Audible Sync Click Test:
 * Schedules crisp 12 ms metronome blips via WebAudio on exact synchronized
 * server UTC second boundaries (every 1000 ms, accented every 4000 ms),
 * compensated by hardware outputLatency + user trim.
 *
 * Lets you verify clock sync + hardware latency trim with your ears BEFORE
 * or ALONGSIDE the HLS stream: if two devices click as a single crisp tick
 * instead of a double-tap, your clock and speaker offset are locked to < 2 ms.
 */

export class SyncClickTest {
  constructor({ clock, getAudioContext, getHardwareLatencyMs, intervalMs = 1000 }) {
    this.clock = clock;
    this.getAudioContext = getAudioContext;
    this.getHardwareLatencyMs = getHardwareLatencyMs;
    this.intervalMs = intervalMs;
    this.enabled = false;
    this._timer = null;
    this._lastScheduledBeatMs = 0;
  }

  start() {
    if (this.enabled) return;
    this.enabled = true;
    this._lastScheduledBeatMs = 0;
    this._scheduleLoop();
    this._timer = setInterval(() => this._scheduleLoop(), 120);
  }

  stop() {
    this.enabled = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _scheduleLoop() {
    if (!this.enabled) return;
    const ctx = this.getAudioContext();
    if (!ctx || ctx.state !== 'running') return;

    const serverNow = this.clock.now();
    const hwLatencyMs = this.getHardwareLatencyMs() ?? 0;

    // Schedule beats occurring in the next 1200 ms of acoustic time so
    // 1 Hz background-tab timer throttling never skips a beat.
    const lookaheadMs = 1200;
    const firstBeat =
      Math.ceil((serverNow + hwLatencyMs + 30) / this.intervalMs) * this.intervalMs;

    for (
      let beatServerMs = firstBeat;
      beatServerMs <= serverNow + hwLatencyMs + lookaheadMs;
      beatServerMs += this.intervalMs
    ) {
      if (beatServerMs <= this._lastScheduledBeatMs) continue;
      this._lastScheduledBeatMs = beatServerMs;

      // To hit the speaker at beatServerMs, schedule into WebAudio hwLatencyMs earlier
      const delaySec = (beatServerMs - hwLatencyMs - serverNow) / 1000;
      if (delaySec < 0.005) continue;

      const startAt = ctx.currentTime + delaySec;
      const isDownbeat = Math.round(beatServerMs / this.intervalMs) % 4 === 0;
      this._scheduleBlip(ctx, startAt, isDownbeat ? 1320 : 880, isDownbeat ? 0.22 : 0.14);
    }
  }

  _scheduleBlip(ctx, when, freqHz, peakGain) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqHz, when);

    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(peakGain, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.018);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(when);
    osc.stop(when + 0.022);
  }
}
