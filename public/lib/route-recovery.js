/**
 * Keeps live audio playback running seamlessly across ordinary OS / browser
 * audio routing changes (Bluetooth headphone disconnect/reconnect, PipeWire /
 * PulseAudio / CoreAudio default-sink switches, USB DAC plug/unplug, and
 * AudioContext interruptions) while strictly respecting explicit user Stop.
 *
 * Recovery mechanisms:
 *   1. Unexpected `<audio>` `pause` while active -> calm escalating retries
 *      (`250 ms -> 900 ms -> 2200 ms`) so the OS finishes migrating the audio sink.
 *      If mobile autoplay policy rejects with `NotAllowedError`, surfaces a clean
 *      one-tap resume banner via `onNeedsUserGesture` instead of silently dying.
 *   2. `navigator.mediaDevices` `devicechange` -> debounced (`300 ms`), resumes
 *      suspended/interrupted `AudioContext`, notifies latency/PLL recalibration,
 *      resumes if paused, and runs a 1.8 s post-switch stall check to unstick
 *      silently wedged PipeWire/PulseAudio renderers.
 *   3. `AudioContext` `statechange` (`suspended` / `interrupted`) -> auto-resumes.
 *   4. Persistent `STALLED` watchdog (rate-limited, max 3 consecutive attempts) ->
 *      escalates from gentle play/seek nudge -> decoder recovery -> soft reload.
 *   5. `<audio>` `error` during active playback -> bounded recovery attempt.
 */

export const DEFAULT_ROUTE_RECOVERY_CONFIG = {
  retryDelaysMs: [250, 900, 2200],
  deviceChangeDebounceMs: 300,
  postSwitchStallCheckMs: 1800,
  stallCooldownMs: 12000,
  maxConsecutiveRecoveries: 3,
  suppressPauseMs: 350,
};

export class AudioRouteRecovery {
  /**
   * @param {object} options
   * @param {HTMLMediaElement} options.audio
   * @param {() => AudioContext|null} [options.getAudioContext]
   * @param {MediaDevices|null} [options.mediaDevices]
   * @param {() => number} [options.nowLocal]
   * @param {(fn: () => void, ms: number) => any} [options.setTimer]
   * @param {(id: any) => void} [options.clearTimer]
   * @param {(ev: { reason: string }) => void} [options.onRouteChanged]
   * @param {(ev: { reason: string }) => void} [options.onBeforeResume]
   * @param {(ev: { reason: string, action: string }) => void} [options.onRecovered]
   * @param {(ev: { reason: string }) => void} [options.onNeedsUserGesture]
   * @param {(ev: { reason: string, level: 'nudge'|'media'|'reload' }) => (void|Promise<void>)} [options.onHardRecover]
   * @param {object} [options.config]
   */
  constructor(options = {}) {
    this.audio = options.audio ?? null;
    this.getAudioContext = options.getAudioContext ?? (() => null);
    this.mediaDevices =
      options.mediaDevices !== undefined
        ? options.mediaDevices
        : (globalThis.navigator?.mediaDevices ?? null);
    this.nowLocal = options.nowLocal ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));

    this.onRouteChanged = options.onRouteChanged ?? null;
    this.onBeforeResume = options.onBeforeResume ?? null;
    this.onRecovered = options.onRecovered ?? null;
    this.onNeedsUserGesture = options.onNeedsUserGesture ?? null;
    this.onHardRecover = options.onHardRecover ?? null;
    this.config = { ...DEFAULT_ROUTE_RECOVERY_CONFIG, ...(options.config ?? {}) };

    this.active = false;
    this.destroyed = false;
    this.suppressPauseUntilMs = -Infinity;
    this.retryIndex = 0;
    this.retryTimer = null;
    this.deviceChangeTimer = null;
    this.postSwitchTimer = null;
    this.postSwitchBaseCt = null;
    this.ctxResumeTimer = null;
    this.consecutiveRecoveries = 0;
    this.lastHardRecoveryMs = -Infinity;
    this.lastDeviceResetMs = -Infinity;
    this.healthySinceMs = 0;
    this.pendingReason = null;
    this.awaitingUserGesture = false;
    this._attachedCtx = null;

    this._onAudioPause = () => this._handleUnexpectedPause();
    this._onAudioPlaying = () => this._handlePlaying();
    this._onAudioError = () => this._handleAudioError();
    this._onDeviceChange = () => this._handleDeviceChange();
    this._onCtxStateChange = () => this._handleAudioContextStateChange();

    if (this.audio?.addEventListener) {
      this.audio.addEventListener('pause', this._onAudioPause);
      this.audio.addEventListener('playing', this._onAudioPlaying);
      this.audio.addEventListener('error', this._onAudioError);
    }
    if (this.mediaDevices?.addEventListener) {
      this.mediaDevices.addEventListener('devicechange', this._onDeviceChange);
    }
  }

  /**
   * Bind an AudioContext so suspended/interrupted states auto-resume while playing.
   */
  attachAudioContext(ctx) {
    if (this._attachedCtx === ctx) return;
    if (this._attachedCtx?.removeEventListener) {
      this._attachedCtx.removeEventListener('statechange', this._onCtxStateChange);
    }
    this._attachedCtx = ctx ?? null;
    if (this._attachedCtx?.addEventListener) {
      this._attachedCtx.addEventListener('statechange', this._onCtxStateChange);
    }
  }

  /**
   * Mark whether playback SHOULD be active (`true` in startPlayback, `false` in stopPlayback/destroyStream).
   * Pass `{ preserveRecoveryCount: true }` during internal soft-reload recovery so a permanent
   * outage stays capped at `maxConsecutiveRecoveries` instead of looping reloads indefinitely.
   */
  setPlaying(isPlaying, { preserveRecoveryCount = false } = {}) {
    this.active = Boolean(isPlaying);
    this._clearTimers();
    this.retryIndex = 0;
    this.pendingReason = null;
    this.awaitingUserGesture = false;
    if (!this.active) {
      if (!preserveRecoveryCount) {
        this.consecutiveRecoveries = 0;
        this.lastHardRecoveryMs = -Infinity;
        this.lastDeviceResetMs = -Infinity;
      }
      this.healthySinceMs = 0;
      this.suppressPauseUntilMs = this.nowLocal() + this.config.suppressPauseMs;
    } else {
      this.healthySinceMs = this.nowLocal();
    }
  }

  /**
   * Pause background retries when an external play() call (e.g. inside onHardRecover)
   * hits mobile autoplay `NotAllowedError` and the UI shows a one-tap resume banner.
   */
  markAwaitingUserGesture() {
    this.retryIndex = 0;
    this.pendingReason = null;
    this.awaitingUserGesture = true;
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Temporarily suppress pause recovery during intentional internal transitions
   * (e.g., stream teardown or reload).
   */
  suppressPauseBriefly(ms = this.config.suppressPauseMs) {
    this.suppressPauseUntilMs = Math.max(this.suppressPauseUntilMs, this.nowLocal() + ms);
  }

  _clearTimers() {
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.deviceChangeTimer !== null) {
      this.clearTimer(this.deviceChangeTimer);
      this.deviceChangeTimer = null;
    }
    if (this.postSwitchTimer !== null) {
      this.clearTimer(this.postSwitchTimer);
      this.postSwitchTimer = null;
    }
    if (this.ctxResumeTimer !== null) {
      this.clearTimer(this.ctxResumeTimer);
      this.ctxResumeTimer = null;
    }
  }

  _resumeAudioContextIfNeeded() {
    const ctx = this.getAudioContext?.() ?? this._attachedCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try {
        Promise.resolve(ctx.resume?.()).catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  _handleAudioContextStateChange() {
    if (!this.active || this.destroyed) return;
    const ctx = this.getAudioContext?.() ?? this._attachedCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      this._resumeAudioContextIfNeeded();
      if (this.ctxResumeTimer === null) {
        this.ctxResumeTimer = this.setTimer(() => {
          this.ctxResumeTimer = null;
          if (this.active && !this.destroyed) {
            this._resumeAudioContextIfNeeded();
          }
        }, 400);
      }
    }
  }

  _handlePlaying() {
    if (!this.active || this.destroyed) return;
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryIndex = 0;
    this.pendingReason = null;
    this.awaitingUserGesture = false;
    this.healthySinceMs = this.nowLocal();
  }

  _handleUnexpectedPause() {
    if (!this.active || this.destroyed || !this.audio) return;
    if (this.audio.ended) return;
    if (this.nowLocal() < this.suppressPauseUntilMs) return;

    this.onRouteChanged?.({ reason: 'unexpected-pause' });
    this._schedulePlayRetry('unexpected-pause');
  }

  _handleDeviceChange() {
    if (!this.active || this.destroyed || !this.audio) return;
    if (this.deviceChangeTimer !== null) {
      this.clearTimer(this.deviceChangeTimer);
    }
    this.deviceChangeTimer = this.setTimer(() => {
      this.deviceChangeTimer = null;
      if (!this.active || this.destroyed || !this.audio) return;

      this.onRouteChanged?.({ reason: 'devicechange' });
      this._resumeAudioContextIfNeeded();
      // A fresh hardware devicechange (e.g. Bluetooth reconnected after being lost >15s)
      // grants a clean recovery budget instead of staying permanently capped from the outage,
      // while rate-limiting resets to once per 15s so flapping hardware stays strictly bounded.
      this.awaitingUserGesture = false;
      const now = this.nowLocal();
      if (this.consecutiveRecoveries > 0 && now - this.lastDeviceResetMs >= 15000) {
        this.consecutiveRecoveries = 0;
        this.lastDeviceResetMs = now;
      }

      if (this.audio.paused) {
        this.retryIndex = 0;
        this._schedulePlayRetry('devicechange');
        return;
      }

      // Even when audio.paused stays false, Linux Chrome + PipeWire or Bluetooth A2DP
      // can silently wedge audio.currentTime on sink switches. Verify progress after 1.8s.
      this.postSwitchBaseCt = Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : null;
      if (this.postSwitchTimer !== null) {
        this.clearTimer(this.postSwitchTimer);
      }
      this.postSwitchTimer = this.setTimer(() => {
        this.postSwitchTimer = null;
        if (!this.active || this.destroyed || !this.audio) return;
        if (this.audio.paused) {
          this.retryIndex = 0;
          this._schedulePlayRetry('devicechange');
          return;
        }
        const curCt = this.audio.currentTime;
        if (
          this.postSwitchBaseCt !== null &&
          Number.isFinite(curCt) &&
          Math.abs(curCt - this.postSwitchBaseCt) < 0.05
        ) {
          this._triggerHardRecovery('devicechange-stall');
        }
      }, this.config.postSwitchStallCheckMs);
    }, this.config.deviceChangeDebounceMs);
  }

  _handleAudioError() {
    if (!this.active || this.destroyed || !this.audio) return;
    this.onRouteChanged?.({ reason: 'audio-error' });
    this._triggerHardRecovery('audio-error');
  }

  _schedulePlayRetry(reason) {
    if (!this.active || this.destroyed || !this.audio) return;
    if (this.retryTimer !== null) return; // retry already armed
    const delays = this.config.retryDelaysMs;
    if (this.retryIndex >= delays.length) {
      this._triggerHardRecovery(reason);
      return;
    }
    const delayMs = delays[this.retryIndex];
    this.retryIndex += 1;
    this.pendingReason = reason;

    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      this._attemptResumePlay(reason);
    }, delayMs);
  }

  _attemptResumePlay(reason) {
    if (!this.active || this.destroyed || !this.audio) return;
    this._resumeAudioContextIfNeeded();
    if (!this.audio.paused) {
      this.retryIndex = 0;
      this.pendingReason = null;
      return;
    }
    try {
      this.onBeforeResume?.({ reason });
    } catch {
      // ignore hook failure
    }
    let playPromise;
    try {
      playPromise = this.audio.play();
    } catch (err) {
      this._onPlayRejected(err, reason);
      return;
    }
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(
        () => {
          if (!this.active || this.destroyed) return;
          this.retryIndex = 0;
          this.pendingReason = null;
          this.consecutiveRecoveries = 0;
          this.onRecovered?.({ reason, action: 'play' });
        },
        (err) => this._onPlayRejected(err, reason),
      );
    } else {
      this.retryIndex = 0;
      this.pendingReason = null;
      this.onRecovered?.({ reason, action: 'play' });
    }
  }

  _onPlayRejected(err, reason) {
    if (!this.active || this.destroyed) return;
    if (err?.name === 'NotAllowedError') {
      // Mobile browser autoplay policy blocked programmatic resume after BT disconnect ->
      // surface a clear one-tap resume banner instead of spinning in a loop.
      this.retryIndex = 0;
      this.pendingReason = null;
      this.awaitingUserGesture = true;
      this.onNeedsUserGesture?.({ reason });
      return;
    }
    // Transient AbortError / audio-sink-not-ready -> advance backoff or escalate
    this._schedulePlayRetry(reason);
  }

  _triggerHardRecovery(reason) {
    if (!this.active || this.destroyed) return;
    const now = this.nowLocal();
    if (now - this.lastHardRecoveryMs < this.config.stallCooldownMs) return;
    if (this.consecutiveRecoveries >= this.config.maxConsecutiveRecoveries) return;

    this.lastHardRecoveryMs = now;
    this.consecutiveRecoveries += 1;
    const level =
      this.consecutiveRecoveries === 1
        ? 'nudge'
        : this.consecutiveRecoveries === 2
          ? 'media'
          : 'reload';
    this._resumeAudioContextIfNeeded();
    this.onHardRecover?.({ reason, level });
  }

  /**
   * Periodic health check (call at ~1 Hz while playing) to recover silently wedged
   * audio sinks (e.g. PipeWire/PulseAudio default sink switch where paused stays false
   * and audio.currentTime freezes).
   */
  checkHealth({ nowMs = this.nowLocal(), isStalled = false, playingOut = false, paused = false } = {}) {
    if (!this.active || this.destroyed) return;
    if (playingOut && !isStalled && !paused) {
      if (this.healthySinceMs === 0) {
        this.healthySinceMs = nowMs;
      } else if (nowMs - this.healthySinceMs >= 2000) {
        this.consecutiveRecoveries = 0;
      }
      return;
    }
    this.healthySinceMs = 0;
    if (paused && !this.awaitingUserGesture && this.retryTimer === null && !this.audio?.ended) {
      // Audio stayed paused after fast retries exhausted (e.g. prolonged Bluetooth/sink outage) ->
      // periodically retry via bounded hard recovery until the OS sink returns.
      this._triggerHardRecovery('paused-outage');
      return;
    }
    if (isStalled && !paused) {
      this._triggerHardRecovery('stalled-output');
    }
  }

  destroy() {
    this.destroyed = true;
    this.active = false;
    this._clearTimers();
    if (this.audio?.removeEventListener) {
      this.audio.removeEventListener('pause', this._onAudioPause);
      this.audio.removeEventListener('playing', this._onAudioPlaying);
      this.audio.removeEventListener('error', this._onAudioError);
    }
    if (this.mediaDevices?.removeEventListener) {
      this.mediaDevices.removeEventListener('devicechange', this._onDeviceChange);
    }
    if (this._attachedCtx?.removeEventListener) {
      this._attachedCtx.removeEventListener('statechange', this._onCtxStateChange);
      this._attachedCtx = null;
    }
  }
}
