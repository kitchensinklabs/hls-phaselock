import { Workspace } from '/vendor/whitehatgl.js';

export function probeWebGL2() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Optional WebGL2 Broadcast Audio Scope powered by whitehatgl.
 * Only instantiated when the user enables "Audio Scope: ON" on a WebGL2-capable browser,
 * so default playback uses pure direct <audio> with zero WebAudio/GPU overhead.
 */
export class WhitehatAudioScope {
  constructor(container, options = {}) {
    this.container = container;
    this.layout = options.layout ?? 'audio-2up'; // 'audio-2up' | 'audio-3up'
    this.colormap = options.colormap ?? 'inferno';
    this.listeners = new Set();

    this.audioConnected = false;
    this.analyserFft = null;
    this.analyserL = null;
    this.analyserR = null;
    this.gainNode = null;
    this.freqBuf = null;
    this.specOut = null;
    this.leftBuf = null;
    this.rightBuf = null;
    this.stereoOut = null;
    this.specSeq = 0;
    this.stereoSeq = 0;
    this.lastAudioDrawMs = 0;
    this.sampleRate = 48000;

    const source = {
      onAnyTap: (cb) => {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
      },
    };

    this.workspace = new Workspace(container, source);
    this.applyLayout(this.layout);
    this.workspace.start();
  }

  _emit(frame) {
    for (const cb of this.listeners) {
      cb(frame);
    }
  }

  attachAudio(audioCtx, audioEl, initialVolume = 0.85) {
    if (this.audioConnected || !audioCtx || !audioEl) return this.gainNode;
    try {
      this.sampleRate = audioCtx.sampleRate || 48000;
      const mediaSource = audioCtx.createMediaElementSource(audioEl);
      const gain = audioCtx.createGain();
      gain.gain.value = initialVolume;

      const fft = audioCtx.createAnalyser();
      fft.fftSize = 2048;
      fft.smoothingTimeConstant = 0.72;
      fft.minDecibels = -105;
      fft.maxDecibels = -15;

      const splitter = audioCtx.createChannelSplitter(2);
      const aL = audioCtx.createAnalyser();
      const aR = audioCtx.createAnalyser();
      aL.fftSize = 512;
      aR.fftSize = 512;

      mediaSource.connect(gain);
      gain.connect(fft);
      fft.connect(audioCtx.destination);

      gain.connect(splitter);
      splitter.connect(aL, 0);
      splitter.connect(aR, 1);

      audioEl.volume = 1.0;

      const nyquist = this.sampleRate / 2;
      const fullBins = fft.frequencyBinCount;
      const maxHz = Math.min(18000, nyquist);
      const shownBins = Math.max(64, Math.min(fullBins, Math.round((maxHz / nyquist) * fullBins)));

      this.gainNode = gain;
      this.analyserFft = fft;
      this.analyserL = aL;
      this.analyserR = aR;
      this.freqBuf = new Float32Array(fullBins);
      this.specOut = new Float32Array(shownBins);
      this.leftBuf = new Float32Array(aL.fftSize);
      this.rightBuf = new Float32Array(aR.fftSize);
      this.stereoOut = new Float32Array(aL.fftSize * 2);
      this.audioConnected = true;
      return gain;
    } catch {
      return null;
    }
  }

  setVolume(vol) {
    if (this.gainNode) {
      this.gainNode.gain.value = Math.max(0, Math.min(1, vol));
      return true;
    }
    return false;
  }

  applyLayout(layout) {
    this.layout = layout;
    const currentViews = this.workspace.status().views;
    const cmds = currentViews.map((v) => ({ op: 'removeView', id: v.id }));

    const spectrumView = {
      op: 'addView',
      id: 'spectrum',
      type: 'line',
      channel: 'spectrum',
      title: 'Live Broadcast Spectrum',
      colSpan: 1,
      params: {
        yAuto: false,
        yMin: -105,
        yMax: -15,
        color: '#22c55e',
        lineWidth: 1.6,
        label: 'dBFS',
      },
    };

    const waterfallView = {
      op: 'addView',
      id: 'waterfall',
      type: 'waterfall',
      channel: 'spectrum',
      title: 'Broadcast Spectrogram',
      colSpan: 1,
      params: {
        min: -100,
        max: -22,
        rows: 220,
        colormap: this.colormap,
      },
    };

    const stereoView = {
      op: 'addView',
      id: 'stereo',
      type: 'scatter',
      channel: 'stereo',
      title: 'Stereo Phase · M/S Goniometer',
      colSpan: 2,
      params: {
        scale: 1.0,
        autoScale: false,
        pointSize: 2.5,
        color: '#38bdf8',
        alpha: 0.55,
      },
    };

    if (layout === 'audio-3up') {
      cmds.push({ op: 'setLayout', columns: 2 }, spectrumView, waterfallView, stereoView);
    } else {
      cmds.push({ op: 'setLayout', columns: 2 }, spectrumView, waterfallView);
    }
    this.workspace.apply(cmds);
  }

  setColormap(name) {
    this.colormap = name;
    this.workspace.apply([{ op: 'updateView', id: 'waterfall', params: { colormap: name } }]);
  }

  tickAudio(nowMs) {
    if (!this.audioConnected) return;
    if (nowMs - this.lastAudioDrawMs < 32) return;
    this.lastAudioDrawMs = nowMs;

    const fft = this.analyserFft;
    fft.getFloatFrequencyData(this.freqBuf);
    const nBins = this.specOut.length;
    for (let i = 0; i < nBins; i++) {
      const v = this.freqBuf[i];
      this.specOut[i] = Number.isFinite(v) ? v : -110;
    }

    const binStepHz = this.sampleRate / fft.fftSize;
    this._emit({
      channel: 'spectrum',
      node: 'audio-fft',
      seq: this.specSeq++,
      index: this.specSeq,
      type: {
        dtype: 'f32',
        vlen: nBins,
        rate: 30,
        unit: 'dBFS',
        axis: { kind: 'frequency', start: 0, step: binStepHz, unit: 'Hz' },
      },
      data: new Float32Array(this.specOut),
    });

    if (this.layout === 'audio-3up') {
      this.analyserL.getFloatTimeDomainData(this.leftBuf);
      this.analyserR.getFloatTimeDomainData(this.rightBuf);
      const len = this.leftBuf.length;
      const invSqrt2 = Math.SQRT1_2;
      for (let i = 0; i < len; i++) {
        const l = this.leftBuf[i];
        const r = this.rightBuf[i];
        this.stereoOut[i * 2] = (l - r) * invSqrt2;
        this.stereoOut[i * 2 + 1] = (l + r) * invSqrt2;
      }
      this._emit({
        channel: 'stereo',
        node: 'audio-ms',
        seq: this.stereoSeq++,
        index: this.stereoSeq,
        type: {
          dtype: 'c32',
          vlen: len,
          rate: this.sampleRate,
          unit: 'amp',
        },
        data: new Float32Array(this.stereoOut),
      });
    }
  }

  capturePng(maxWidth = 1400) {
    return this.workspace.capture(maxWidth);
  }

  getStatus() {
    return this.workspace.status();
  }

  dispose() {
    this.workspace.dispose();
    this.listeners.clear();
  }
}
