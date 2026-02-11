// app.js
// TakyuP Web Tuner
//
// 今回の変更点（要件反映）
// - ピッチ目盛り：黒鍵にもラベル追加（C♯/D♭ 等）※表示だけ。内部は従来どおり # ベース
// - キーボード：黒鍵の「C#」等の表示を削除（音は鳴る）
// - 音量に関する警告テキストを撤去（メーターのみ表示）
// - 状態文言を自然な日本語へ（マイク許可の導線を優先）
// - 不要な見出し/注釈を削除（HTML側）
// - 参照音の音量調整UI追加（参照音だけに効く）
// - square デフォルト音量 -6dB、sawtooth -3dB（主観的に大きいのを軽減）

/* =========================
 * 調整パラメータ（先頭に集約）
 * ========================= */
const TUNER_PARAMS = {
  // レベルゲート（dBFS）ヒステリシス
  rmsGateDbEnter: -46,
  rmsGateDbExit:  -52,

  // HOT（クリップ付近）判定（dBFS）※表示は帯だけ。テキスト警告は出さない
  peakHotDb: -3.0,

  // 信頼度（clarity）閾値
  strongThreshold: 0.86,
  weakThreshold:   0.66,

  // 連続フレーム条件
  strongEnterFrames: 2,
  unvoiceFrames: 6,

  // 粘り/弱保持
  strongHoldMs: 320,
  weakMaxMs: 650,

  // 短欠落ブリッジ
  bridgeMaxMs: 260,

  // 近い候補の採用（cents）
  centsNearThreshold: 55,

  // 表示平滑化
  emaAlpha: 0.22
};

// 参照音（キーボード）音量UI（参照音だけに効く）
// - デフォルトは控えめ（-12dB）
// - 範囲は -36dB .. 0dB
const REF_VOL = {
  minDb: -36,
  maxDb: 0,
  defaultDb: -12
};

// 内部（見た目/安全側）
const INTERNAL = {
  workletHz: 40,
  fadeOutMs: 240,
  weakAlphaBase: 0.34,
  maxJumpCentsWeak: 320,
  octaveFixMaxCents: 220
};

/* =========================
 * Utilities
 * ========================= */

function midiToFreq(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

function freqToMidi(freq, a4 = 440) {
  return 69 + 12 * Math.log2(freq / a4);
}

function midiToNameSharp(midi) {
  // 内部管理は従来どおり # ベース（互換性維持）
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const n = Math.round(midi);
  const name = names[((n % 12) + 12) % 12];
  const oct = Math.floor(n / 12) - 1;
  return `${name}${oct}`;
}

function midiToNameNatural(midi) {
  // 白鍵ラベル用（C D E ...）
  const names = ["C", null, "D", null, "E", "F", null, "G", null, "A", null, "B"];
  const n = Math.round(midi);
  const pc = ((n % 12) + 12) % 12;
  const name = names[pc];
  if (!name) return null;
  const oct = Math.floor(n / 12) - 1;
  return `${name}${oct}`;
}

function midiToLabelAccidental(midi) {
  // 黒鍵ラベル用：♯/♭ 併記（表示だけ）
  const n = Math.round(midi);
  const pc = ((n % 12) + 12) % 12;
  const map = {
    1: "C♯/D♭",
    3: "D♯/E♭",
    6: "F♯/G♭",
    8: "G♯/A♭",
    10:"A♯/B♭"
  };
  const base = map[pc];
  if (!base) return null;
  const oct = Math.floor(n / 12) - 1;
  return `${base}${oct}`;
}

function midiToSampleStem(midi) {
  // サンプルファイル名は # を s に（例：Cs4.wav）
  return midiToNameSharp(midi).replace("#", "s");
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function ampToDbFS(a) {
  if (!Number.isFinite(a) || a <= 1e-12) return -Infinity;
  return 20 * Math.log10(a);
}

function dbToGain(db) {
  return Math.pow(10, db / 20);
}

// EMA：dtに応じて係数を補正
function emaUpdate(current, target, dtSec, baseAlphaAt30Hz) {
  const a = 1 - Math.pow(1 - baseAlphaAt30Hz, dtSec * 30);
  return current + a * (target - current);
}

// 2つのMIDI差（cents）
function centsDiff(m1, m2) {
  return (m1 - m2) * 100;
}

/* =========================
 * TargetProvider
 * ========================= */

class TargetProvider {
  getTargetHz(timeSec) { return null; }
  getTargetMidi(timeSec) { return null; }
  getTargetName(timeSec) { return "—"; }
}

class KeyTargetProvider extends TargetProvider {
  constructor() {
    super();
    this.activeMidi = null;
  }
  setActiveMidi(midiOrNull) { this.activeMidi = midiOrNull; }
  getTargetHz(timeSec) { return this.activeMidi == null ? null : midiToFreq(this.activeMidi); }
  getTargetMidi(timeSec) { return this.activeMidi; }
  getTargetName(timeSec) { return this.activeMidi == null ? "—" : midiToNameSharp(this.activeMidi); }
}

/* =========================
 * Reference (Synth/Sample)
 * ========================= */

class SynthSource {
  constructor() {
    this.ctx = null;
    this.osc = null;
    this.gain = null;
    this.waveType = "sine";

    this.attack = 0.008;
    this.release = 0.05;

    // Synth内部のベースレベル（この後に waveType 補正 + master で最終音量）
    this.baseLevel = 0.22;

    // waveTypeごとの聴感調整
    // square: -6dB、sawtooth: -3dB
    this.waveGain = {
      sine: 1.0,
      triangle: 1.0,
      square: dbToGain(-6),
      sawtooth: dbToGain(-3)
    };
  }

  init(audioCtx, outputNode) {
    this.ctx = audioCtx;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = 0.0;
    this.gain.connect(outputNode);
  }

  setWaveType(type) {
    this.waveType = type;
    if (this.osc) this.osc.type = type;
  }

  _levelForWave() {
    const g = this.waveGain[this.waveType] ?? 1.0;
    return this.baseLevel * g;
  }

  start(noteHz, whenSec = 0) {
    if (!this.ctx || !this.gain) return;
    this.stop(whenSec);

    const t0 = Math.max(this.ctx.currentTime, whenSec);

    const osc = this.ctx.createOscillator();
    osc.type = this.waveType;
    osc.frequency.setValueAtTime(noteHz, t0);
    osc.connect(this.gain);

    const level = this._levelForWave();

    this.gain.gain.cancelScheduledValues(t0);
    this.gain.gain.setValueAtTime(0.0, t0);
    this.gain.gain.linearRampToValueAtTime(level, t0 + this.attack);

    osc.start(t0);
    this.osc = osc;
  }

  stop(whenSec = 0) {
    if (!this.ctx || !this.gain || !this.osc) return;
    const t0 = Math.max(this.ctx.currentTime, whenSec);

    this.gain.gain.cancelScheduledValues(t0);
    const current = this.gain.gain.value;
    this.gain.gain.setValueAtTime(current, t0);
    this.gain.gain.linearRampToValueAtTime(0.0, t0 + this.release);

    const osc = this.osc;
    this.osc = null;
    try { osc.stop(t0 + this.release + 0.02); } catch (e) {}
  }
}

class SampleSource {
  // 例：samples/C2.wav ... samples/C5.wav（#は 's': Cs2.wav）
  // 無くてもOK（Synthへフォールバック）
  constructor() {
    this.ctx = null;
    this.output = null;

    this.buffers = new Map();
    this.enabled = false;

    this.active = null;
    this.level = 0.35; // サンプルは素材次第なのでmasterで調整する前提
    this.attack = 0.004;
    this.release = 0.04;
  }

  init(audioCtx, outputNode) {
    this.ctx = audioCtx;
    this.output = outputNode;
  }
  isReady() { return this.enabled; }

  async loadAll(minMidi, maxMidi) {
    if (!this.ctx) return;
    const tasks = [];
    for (let m = minMidi; m <= maxMidi; m++) {
      tasks.push(this.#tryLoad(m, `samples/${midiToSampleStem(m)}.wav`));
    }
    await Promise.all(tasks);
    this.enabled = this.buffers.size > 0;
  }

  async #tryLoad(midi, url) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return;
      const arr = await res.arrayBuffer();
      const buf = await this.ctx.decodeAudioData(arr);
      this.buffers.set(midi, buf);
    } catch (e) {}
  }

  start(noteMidi, whenSec = 0) {
    if (!this.ctx || !this.output) return;
    const buf = this.buffers.get(noteMidi);
    if (!buf) return;

    this.stop(whenSec);

    const t0 = Math.max(this.ctx.currentTime, whenSec);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0, t0);
    g.gain.linearRampToValueAtTime(this.level, t0 + this.attack);

    src.connect(g);
    g.connect(this.output);

    src.start(t0);
    this.active = { src, gain: g };
  }

  stop(whenSec = 0) {
    if (!this.ctx || !this.active) return;

    const t0 = Math.max(this.ctx.currentTime, whenSec);
    const { src, gain } = this.active;
    this.active = null;

    gain.gain.cancelScheduledValues(t0);
    const current = gain.gain.value;
    gain.gain.setValueAtTime(current, t0);
    gain.gain.linearRampToValueAtTime(0.0, t0 + this.release);

    try { src.stop(t0 + this.release + 0.02); } catch (e) {}
  }
}

class ReferenceEngine {
  constructor() {
    this.ctx = null;

    // 参照音の「マスター音量」（UIで操作）
    // ※マイク入力・解析には一切影響しない
    this.masterGain = null;
    this.masterDb = REF_VOL.defaultDb;

    this.synth = new SynthSource();
    this.sample = new SampleSource();

    this.waveType = "sine";
    this.useSampleIfAvailable = true;
    this.currentMidi = null;
    this._initialized = false;
  }

  init(audioCtx, sampleMinMidi, sampleMaxMidi) {
    if (this._initialized) return;
    this.ctx = audioCtx;

    // 参照音専用の出力経路（masterGain → destination）
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = dbToGain(this.masterDb);
    this.masterGain.connect(this.ctx.destination);

    this.synth.init(audioCtx, this.masterGain);
    this.sample.init(audioCtx, this.masterGain);
    this.setWaveType(this.waveType);

    // サンプルは任意：無くてもSynthで必ず動く（ロードは待たない）
    this.sample.loadAll(sampleMinMidi, sampleMaxMidi).catch(() => {});
    this._initialized = true;
  }

  setWaveType(type) {
    this.waveType = type;
    this.synth.setWaveType(type);
  }

  setMasterDb(db) {
    this.masterDb = clamp(db, REF_VOL.minDb, REF_VOL.maxDb);
    if (!this.ctx || !this.masterGain) return;
    const t0 = this.ctx.currentTime;
    const g = dbToGain(this.masterDb);

    // クリック回避：短い時定数で追従
    this.masterGain.gain.cancelScheduledValues(t0);
    this.masterGain.gain.setTargetAtTime(g, t0, 0.015);
  }

  startForMidi(midi) {
    if (!this.ctx) return;
    if (this.currentMidi === midi) return;

    this.stop();
    this.currentMidi = midi;

    const t0 = this.ctx.currentTime;

    const canSample =
      this.useSampleIfAvailable &&
      this.sample.isReady() &&
      this.sample.buffers.has(midi);

    if (canSample) this.sample.start(midi, t0);
    else this.synth.start(midiToFreq(midi), t0);
  }

  stop() {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime;
    this.sample.stop(t0);
    this.synth.stop(t0);
    this.currentMidi = null;
  }
}

/* =========================
 * Pitch Estimator (Worklet)
 * ========================= */

function createPitchWorkletURL() {
  const code = `
class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frameSize = 2048;
    this.hopSize = 1024;

    this.minF0 = 60;
    this.maxF0 = 1000;

    this.ring = new Float32Array(this.frameSize);
    this.frame = new Float32Array(this.frameSize);
    this.cmndf = new Float32Array(this.frameSize / 2);

    this.writeIndex = 0;
    this.samplesSinceLast = 0;

    this.postInterval = 1 / ${INTERNAL.workletHz};
    this.lastPostTime = 0;
  }

  _copyFrame() {
    const N = this.frameSize;
    let idx = this.writeIndex;
    for (let i = 0; i < N; i++) {
      this.frame[i] = this.ring[idx];
      idx++;
      if (idx === N) idx = 0;
    }
  }

  _rmsAndPeak() {
    const x = this.frame;
    let s = 0;
    let peak = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      s += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(s / x.length);
    return { rms, peak };
  }

  _yinEstimate(sr) {
    const x = this.frame;
    const N = this.frameSize;
    const cmndf = this.cmndf;

    let minTau = Math.floor(sr / this.maxF0);
    let maxTau = Math.floor(sr / this.minF0);
    const maxAllowed = (N / 2) - 2;
    if (maxTau > maxAllowed) maxTau = maxAllowed;
    if (minTau < 2) minTau = 2;
    if (maxTau <= minTau + 2) return { f0: null, clarity: 0 };

    const half = N >> 1;

    cmndf[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let j = 0; j < half; j++) {
        const diff = x[j] - x[j + tau];
        sum += diff * diff;
      }
      cmndf[tau] = sum;
    }

    let running = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
      running += cmndf[tau];
      cmndf[tau] = (cmndf[tau] * tau) / (running + 1e-12);
    }

    const yinThreshold = 0.12;
    let tauEst = -1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau] < yinThreshold) {
        while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
        tauEst = tau;
        break;
      }
    }

    if (tauEst === -1) {
      let bestTau = minTau;
      let bestVal = cmndf[minTau];
      for (let tau = minTau + 1; tau <= maxTau; tau++) {
        const v = cmndf[tau];
        if (v < bestVal) { bestVal = v; bestTau = tau; }
      }
      tauEst = bestTau;
    }

    const t = tauEst;
    const y0 = cmndf[t - 1];
    const y1 = cmndf[t];
    const y2 = cmndf[t + 1];
    const denom = (2 * y1 - y2 - y0);
    let betterTau = t;
    if (Math.abs(denom) > 1e-12) {
      betterTau = t + (y2 - y0) / (2 * denom);
    }

    const f0 = sr / betterTau;
    if (f0 < this.minF0 || f0 > this.maxF0) return { f0: null, clarity: 0 };

    const clarity = 1 - cmndf[t];
    return { f0, clarity };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];

    if (output && output[0]) {
      const ch = output[0];
      for (let i = 0; i < ch.length; i++) ch[i] = 0;
    }
    if (!input || input.length === 0 || !input[0]) return true;

    const x = input[0];
    for (let i = 0; i < x.length; i++) {
      this.ring[this.writeIndex] = x[i];
      this.writeIndex++;
      if (this.writeIndex === this.frameSize) this.writeIndex = 0;

      this.samplesSinceLast++;
      if (this.samplesSinceLast >= this.hopSize) {
        this.samplesSinceLast = 0;

        this._copyFrame();
        const lv = this._rmsAndPeak();
        const res = this._yinEstimate(sampleRate);
        const now = currentTime;

        if (now - this.lastPostTime >= this.postInterval) {
          this.lastPostTime = now;
          this.port.postMessage({
            t: now,
            f0: res.f0,
            clarity: res.clarity,
            rms: lv.rms,
            peak: lv.peak
          });
        }
      }
    }
    return true;
  }
}
registerProcessor('pitch-processor', PitchProcessor);
`;
  const blob = new Blob([code], { type: "text/javascript" });
  return URL.createObjectURL(blob);
}

/* =========================
 * Main-thread fallback (YIN)
 * ========================= */

class MainThreadYIN {
  constructor(audioCtx) {
    this.ctx = audioCtx;
    this.frameSize = 2048;
    this.hopSize = 1024;

    this.minF0 = 60;
    this.maxF0 = 1000;

    this.ring = new Float32Array(this.frameSize);
    this.frame = new Float32Array(this.frameSize);
    this.cmndf = new Float32Array(this.frameSize / 2);

    this.writeIndex = 0;
    this.samplesSinceLast = 0;

    this.postInterval = 1 / INTERNAL.workletHz;
    this.lastPostTime = 0;

    this.node = null;
    this.ondata = null;
  }

  attach(sourceNode, dummyGain) {
    const bufSize = 1024;
    const sp = this.ctx.createScriptProcessor(bufSize, 1, 1);
    sp.onaudioprocess = (ev) => {
      const output = ev.outputBuffer.getChannelData(0);
      for (let i = 0; i < output.length; i++) output[i] = 0;
      const input = ev.inputBuffer.getChannelData(0);
      this._processBlock(input);
    };
    sourceNode.connect(sp);
    sp.connect(dummyGain);
    this.node = sp;
  }

  detach() {
    if (!this.node) return;
    try { this.node.disconnect(); } catch (e) {}
    this.node.onaudioprocess = null;
    this.node = null;
  }

  _copyFrame() {
    const N = this.frameSize;
    let idx = this.writeIndex;
    for (let i = 0; i < N; i++) {
      this.frame[i] = this.ring[idx];
      idx++;
      if (idx === N) idx = 0;
    }
  }

  _rmsAndPeak() {
    const x = this.frame;
    let s = 0;
    let peak = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      s += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(s / x.length);
    return { rms, peak };
  }

  _yinEstimate(sr) {
    const x = this.frame;
    const N = this.frameSize;
    const cmndf = this.cmndf;

    let minTau = Math.floor(sr / this.maxF0);
    let maxTau = Math.floor(sr / this.minF0);
    const maxAllowed = (N / 2) - 2;
    if (maxTau > maxAllowed) maxTau = maxAllowed;
    if (minTau < 2) minTau = 2;
    if (maxTau <= minTau + 2) return { f0: null, clarity: 0 };

    const half = N >> 1;

    cmndf[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let j = 0; j < half; j++) {
        const diff = x[j] - x[j + tau];
        sum += diff * diff;
      }
      cmndf[tau] = sum;
    }

    let running = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
      running += cmndf[tau];
      cmndf[tau] = (cmndf[tau] * tau) / (running + 1e-12);
    }

    const yinThreshold = 0.12;
    let tauEst = -1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau] < yinThreshold) {
        while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
        tauEst = tau;
        break;
      }
    }

    if (tauEst === -1) {
      let bestTau = minTau;
      let bestVal = cmndf[minTau];
      for (let tau = minTau + 1; tau <= maxTau; tau++) {
        const v = cmndf[tau];
        if (v < bestVal) { bestVal = v; bestTau = tau; }
      }
      tauEst = bestTau;
    }

    const t = tauEst;
    const y0 = cmndf[t - 1];
    const y1 = cmndf[t];
    const y2 = cmndf[t + 1];
    const denom = (2 * y1 - y2 - y0);
    let betterTau = t;
    if (Math.abs(denom) > 1e-12) {
      betterTau = t + (y2 - y0) / (2 * denom);
    }

    const f0 = sr / betterTau;
    if (f0 < this.minF0 || f0 > this.maxF0) return { f0: null, clarity: 0 };

    const clarity = 1 - cmndf[t];
    return { f0, clarity };
  }

  _processBlock(input) {
    for (let i = 0; i < input.length; i++) {
      this.ring[this.writeIndex] = input[i];
      this.writeIndex++;
      if (this.writeIndex === this.frameSize) this.writeIndex = 0;

      this.samplesSinceLast++;
      if (this.samplesSinceLast >= this.hopSize) {
        this.samplesSinceLast = 0;

        this._copyFrame();
        const lv = this._rmsAndPeak();
        const res = this._yinEstimate(this.ctx.sampleRate);
        const now = this.ctx.currentTime;

        if (now - this.lastPostTime >= this.postInterval) {
          this.lastPostTime = now;
          if (this.ondata) this.ondata({
            t: now,
            f0: res.f0,
            clarity: res.clarity,
            rms: lv.rms,
            peak: lv.peak
          });
        }
      }
    }
  }
}

/* =========================
 * UI + State
 * ========================= */

const START_MIN_MIDI = 36; // C2
const START_MAX_MIDI = 72; // C5

const NOTE_IS_BLACK = new Set([1, 3, 6, 8, 10]);

// 表示（履歴）
const HISTORY_SEC = 8.0;
const MAX_POINTS = 900;

// 縦レンジ：ターゲット中心 ±1.5半音（縦を“長く”見せる）
const ZOOM_HALF_SEMITONES = 1.5;

// ビュー追従（粘る）
const VIEW_FOLLOW_SEMI_PER_SEC = 1.6;
const VIEW_DRIFT_SEMI_PER_SEC = 0.25;
const VIEW_TARGET_BOOST = 10.0;

// ミニマップの「途切れにくさ」
const MINI_STALE_SEC = 0.30;

// DOM
const startBtn = document.getElementById("startBtn");
const statusText = document.getElementById("statusText");
const waveSelect = document.getElementById("waveSelect");

const refVol = document.getElementById("refVol");
const refVolVal = document.getElementById("refVolVal");

const errorBox = document.getElementById("errorBox");

const kbdWrap = document.getElementById("kbdWrap");
const pitchCanvas = document.getElementById("pitchCanvas");
const miniCanvas = document.getElementById("miniCanvas");
const meterCanvas = document.getElementById("meterCanvas");

const g = pitchCanvas.getContext("2d");
const gm = miniCanvas.getContext("2d");
const gl = meterCanvas.getContext("2d");

// Audio
let audioCtx = null;
let micStream = null;

let micRunning = false;
let usingWorklet = false;

let pitchNode = null;
let mainFallback = null;
let dummyGain = null;

const targetProvider = new KeyTargetProvider();
const refEngine = new ReferenceEngine();

// History buffers（描画用）
// style: 0=Strong(実線), 1=Weak/Bridge(薄い点線)
const histT = new Float32Array(MAX_POINTS);
const histMidi = new Float32Array(MAX_POINTS);
const histStyle = new Uint8Array(MAX_POINTS);
const histAlpha = new Float32Array(MAX_POINTS);

let histWrite = 0;
let histCount = 0;

// 表示状態（粘り/ブリッジ/連続判定）
const display = {
  state: "none",
  strongCandFrames: 0,
  noneFrames: 0,
  strongHoldUntil: 0,
  weakSince: 0,

  levelOk: false,

  lastT: 0,
  lastShownT: 0,
  lastShownMidi: null,
  emaMidi: null
};

// メーター状態（RMS/Peak dBFS）
const meter = {
  rmsDb: -Infinity,
  peakDb: -Infinity,
  smoothRmsDb: -Infinity,
  smoothPeakDb: -Infinity
};

// ビュー中心（ズーム）
let viewCenterMidi = 48; // C3 初期
let lastFrameMs = performance.now();

// キーボード
let keyEls = new Map();

/* =========================
 * UI helpers
 * ========================= */

function setStatus(text, kind = "normal") {
  statusText.textContent = text;
  statusText.style.color =
    kind === "error" ? "var(--err)" :
    "var(--text)";
}

function showError(err) {
  errorBox.classList.remove("hidden");
  errorBox.textContent = String(err?.stack || err?.message || err);
}

function clearError() {
  errorBox.classList.add("hidden");
  errorBox.textContent = "";
}

function pushHistory(timeSec, midiValue, style, alpha) {
  histT[histWrite] = timeSec;
  histMidi[histWrite] = midiValue == null ? -1 : midiValue;
  histStyle[histWrite] = style;
  histAlpha[histWrite] = alpha;

  histWrite = (histWrite + 1) % MAX_POINTS;
  histCount = Math.min(MAX_POINTS, histCount + 1);
}

function getNowSec() {
  if (audioCtx) return audioCtx.currentTime;
  return performance.now() / 1000;
}

function ensureReferenceAudioFromGesture() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }

  refEngine.init(audioCtx, START_MIN_MIDI, START_MAX_MIDI);
  refEngine.setWaveType(waveSelect.value);
  refEngine.setMasterDb(Number(refVol.value));

  if (!micRunning) {
    setStatus("スタートを押してマイクの許可をしてください");
  }
}

/* =========================
 * 連続性：候補整合（近いならWeak採用 / 不自然ジャンプ抑制 / オクターブ補正）
 * ========================= */

function maybeFixOctave(midiCand, refMidi) {
  if (refMidi == null || !Number.isFinite(refMidi) || !Number.isFinite(midiCand)) return midiCand;

  const d0 = Math.abs(midiCand - refMidi);
  const dUp = Math.abs((midiCand + 12) - refMidi);
  const dDn = Math.abs((midiCand - 12) - refMidi);

  let best = midiCand;
  let bestD = d0;

  if (dUp < bestD) { bestD = dUp; best = midiCand + 12; }
  if (dDn < bestD) { bestD = dDn; best = midiCand - 12; }

  if (Math.abs(best - refMidi) * 100 <= INTERNAL.octaveFixMaxCents) return best;
  return midiCand;
}

function alphaForWeakDuration(weakDurSec) {
  const weakMaxSec = TUNER_PARAMS.weakMaxMs / 1000;
  if (weakDurSec <= weakMaxSec) return 1.0;

  const fadeSec = INTERNAL.fadeOutMs / 1000;
  const u = (weakDurSec - weakMaxSec) / Math.max(1e-3, fadeSec);
  return clamp(1.0 - u, 0.0, 1.0);
}

function alphaForBridge(gapSec) {
  const bridgeSec = TUNER_PARAMS.bridgeMaxMs / 1000;
  const fadeSec = INTERNAL.fadeOutMs / 1000;

  if (gapSec <= bridgeSec) return INTERNAL.weakAlphaBase;

  const u = (gapSec - bridgeSec) / Math.max(1e-3, fadeSec);
  return INTERNAL.weakAlphaBase * clamp(1.0 - u, 0.0, 1.0);
}

// RAWレベル gate（Enter/Exitヒステリシス）
function updateLevelGate(rmsDb) {
  if (!display.levelOk) {
    if (rmsDb >= TUNER_PARAMS.rmsGateDbEnter) display.levelOk = true;
  } else {
    if (rmsDb < TUNER_PARAMS.rmsGateDbExit) display.levelOk = false;
  }
}

/* =========================
 * 3段階判定 + 粘り + unvoice連続判定 + ブリッジ
 * ========================= */

function handlePitchMessage({ t, f0, rms, peak, clarity }) {
  const dt = (display.lastT > 0) ? Math.max(1e-3, t - display.lastT) : (1 / INTERNAL.workletHz);
  display.lastT = t;

  const rmsDb = ampToDbFS(rms);
  const peakDb = ampToDbFS(peak);

  meter.rmsDb = rmsDb;
  meter.peakDb = peakDb;

  updateLevelGate(rmsDb);

  // 重要：音量に関するテキスト警告は表示しない（メーターのみで判断）

  // 候補MIDI
  let candMidi = null;
  if (f0 != null && Number.isFinite(f0)) {
    candMidi = freqToMidi(f0);
    const ref = (display.emaMidi != null) ? display.emaMidi : display.lastShownMidi;
    candMidi = maybeFixOctave(candMidi, ref);
  }

  // 直前と近い（±centsNearThreshold）
  const refMidiForNear = (display.emaMidi != null) ? display.emaMidi : display.lastShownMidi;
  const nearCents = (candMidi != null && refMidiForNear != null)
    ? Math.abs(centsDiff(candMidi, refMidiForNear))
    : Infinity;

  const isNear = nearCents <= TUNER_PARAMS.centsNearThreshold;

  const candStrong = (clarity >= TUNER_PARAMS.strongThreshold);
  const candWeak = (clarity >= TUNER_PARAMS.weakThreshold);
  const candWeakNear = (!(!display.levelOk) && candMidi != null && isNear && clarity >= (TUNER_PARAMS.weakThreshold - 0.10));

  const weakJumpTooBig =
    (candMidi != null && refMidiForNear != null && !isNear &&
     Math.abs(centsDiff(candMidi, refMidiForNear)) > INTERNAL.maxJumpCentsWeak);

  let candState = "none";
  if (display.levelOk && candMidi != null) {
    if (candStrong) candState = "strong";
    else if (candWeak && !weakJumpTooBig) candState = "weak";
    else if (candWeakNear && !weakJumpTooBig) candState = "weak";
    else candState = "none";
  } else {
    candState = "none";
  }

  if (candState === "strong") display.strongCandFrames++;
  else display.strongCandFrames = 0;

  if (candState === "none") display.noneFrames++;
  else display.noneFrames = 0;

  // 状態遷移（Strong/Weak/None）
  if (display.state !== "strong") {
    if (display.strongCandFrames >= TUNER_PARAMS.strongEnterFrames) {
      display.state = "strong";
      display.strongHoldUntil = t + (TUNER_PARAMS.strongHoldMs / 1000);
      display.weakSince = 0;
    } else {
      if (candState === "weak") {
        display.state = "weak";
        if (!display.weakSince) display.weakSince = t;
      } else {
        if (display.noneFrames >= TUNER_PARAMS.unvoiceFrames) {
          display.state = "none";
          display.weakSince = 0;
        } else {
          display.state = "weak";
          if (!display.weakSince) display.weakSince = t;
        }
      }
    }
  } else {
    if (candState === "strong") {
      display.strongHoldUntil = t + (TUNER_PARAMS.strongHoldMs / 1000);
      display.state = "strong";
      display.weakSince = 0;
    } else if (candState === "weak") {
      display.strongHoldUntil = t + (TUNER_PARAMS.strongHoldMs / 1000);
      display.state = "weak";
      if (!display.weakSince) display.weakSince = t;
    } else {
      if (t <= display.strongHoldUntil || display.noneFrames < TUNER_PARAMS.unvoiceFrames) {
        display.state = "weak";
        if (!display.weakSince) display.weakSince = t;
      } else {
        display.state = "none";
        display.weakSince = 0;
      }
    }
  }

  // 出力（描画）値：Strong/Weak/None + ブリッジ + フェード
  const haveLast = (display.lastShownT > 0 && display.lastShownMidi != null);
  const gapSec = haveLast ? (t - display.lastShownT) : Infinity;

  let outState = display.state;
  let outMidi = null;
  let outStyle = 0;
  let outAlpha = 1.0;

  if (outState === "weak") {
    if (!display.weakSince) display.weakSince = t;
    const weakDur = t - display.weakSince;
    const a = alphaForWeakDuration(weakDur);
    if (a <= 0.0) outState = "none";
    else outAlpha *= a;
  } else {
    display.weakSince = 0;
  }

  if (outState === "strong" || outState === "weak") {
    if (candMidi != null && candState !== "none") {
      const baseA = TUNER_PARAMS.emaAlpha;
      const a = (outState === "strong") ? baseA : baseA * 0.35;

      if (display.emaMidi == null || !Number.isFinite(display.emaMidi)) {
        display.emaMidi = candMidi;
      } else {
        display.emaMidi = emaUpdate(display.emaMidi, candMidi, dt, a);
      }
      outMidi = display.emaMidi;
    } else if (haveLast) {
      outMidi = display.lastShownMidi;
      outState = "weak";
      outAlpha = Math.min(outAlpha, INTERNAL.weakAlphaBase);
    } else {
      outState = "none";
    }
  }

  if (outState === "none" && haveLast) {
    const bridgeSec = TUNER_PARAMS.bridgeMaxMs / 1000;
    const fadeSec = INTERNAL.fadeOutMs / 1000;
    if (gapSec <= bridgeSec + fadeSec) {
      outState = "weak";
      outMidi = display.lastShownMidi;
      outAlpha = alphaForBridge(gapSec);
    }
  }

  if (outState === "strong") {
    outStyle = 0;
    outAlpha = 1.0;
  } else if (outState === "weak") {
    outStyle = 1;
    outAlpha = Math.min(outAlpha, INTERNAL.weakAlphaBase);
  } else {
    outStyle = 1;
    outAlpha = 0.0;
  }

  if (outState !== "none" && outMidi != null && outAlpha > 0.01) {
    pushHistory(t, outMidi, outStyle, outAlpha);
    display.lastShownT = t;
    display.lastShownMidi = outMidi;
  }
}

/* =========================
 * Keyboard UI
 * ========================= */

function buildKeyboard() {
  kbdWrap.innerHTML = "";
  keyEls.clear();

  for (let midi = START_MIN_MIDI; midi <= START_MAX_MIDI; midi++) {
    const pc = ((midi % 12) + 12) % 12;
    const isBlack = NOTE_IS_BLACK.has(pc);

    const el = document.createElement("div");
    el.className = `key ${isBlack ? "black" : "white"}`;
    el.dataset.midi = String(midi);

    // 要件：黒鍵の「C#」等の表記を削除（表示しない）
    // 白鍵は必要最小限として従来どおり表示
    el.textContent = isBlack ? "" : midiToNameNatural(midi);

    // アクセシビリティ/デバッグ用にtitleは残す（表示はしない）
    el.title = midiToNameSharp(midi);

    kbdWrap.appendChild(el);
    keyEls.set(midi, el);
  }

  function layoutKeys() {
    const wrapW = kbdWrap.clientWidth;
    const whiteMidis = [];
    for (let m = START_MIN_MIDI; m <= START_MAX_MIDI; m++) {
      const pc = ((m % 12) + 12) % 12;
      if (!NOTE_IS_BLACK.has(pc)) whiteMidis.push(m);
    }

    const whiteCount = whiteMidis.length;
    const whiteW = Math.max(22, wrapW / whiteCount);
    const blackW = whiteW * 0.62;

    let whiteIndex = 0;
    const midiToWhiteIndex = new Map();

    for (let m = START_MIN_MIDI; m <= START_MAX_MIDI; m++) {
      const pc = ((m % 12) + 12) % 12;
      const el = keyEls.get(m);
      if (!el) continue;

      if (!NOTE_IS_BLACK.has(pc)) {
        el.style.left = `${whiteIndex * whiteW}px`;
        el.style.width = `${whiteW}px`;
        el.style.zIndex = "1";
        midiToWhiteIndex.set(m, whiteIndex);
        whiteIndex++;
      }
    }

    for (let m = START_MIN_MIDI; m <= START_MAX_MIDI; m++) {
      const pc = ((m % 12) + 12) % 12;
      if (!NOTE_IS_BLACK.has(pc)) continue;

      const el = keyEls.get(m);
      if (!el) continue;

      const lowerWhiteMidi = m - 1;
      const wi = midiToWhiteIndex.get(lowerWhiteMidi);
      if (wi == null) continue;

      const left = (wi + 1) * whiteW - blackW / 2;
      el.style.left = `${left}px`;
      el.style.width = `${blackW}px`;
      el.style.zIndex = "3";
    }
  }

  layoutKeys();
  window.addEventListener("resize", layoutKeys, { passive: true });

  let pointerDown = false;
  let activeMidi = null;

  function midiFromPointerEvent(e) {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return null;
    const key = el.closest(".key");
    if (!key || !kbdWrap.contains(key)) return null;
    const midi = Number(key.dataset.midi);
    return Number.isFinite(midi) ? midi : null;
  }

  function setActiveKey(midiOrNull) {
    if (activeMidi === midiOrNull) return;

    if (activeMidi != null) {
      const oldEl = keyEls.get(activeMidi);
      if (oldEl) oldEl.classList.remove("active");
    }

    activeMidi = midiOrNull;

    if (activeMidi != null) {
      const newEl = keyEls.get(activeMidi);
      if (newEl) newEl.classList.add("active");
    }

    targetProvider.setActiveMidi(activeMidi);

    if (audioCtx) {
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      if (activeMidi != null) refEngine.startForMidi(activeMidi);
      else refEngine.stop();
    }
  }

  kbdWrap.addEventListener("pointerdown", (e) => {
    pointerDown = true;
    kbdWrap.setPointerCapture(e.pointerId);

    // Start不要で参照音だけ鳴る（ユーザー操作起点）
    ensureReferenceAudioFromGesture();

    const midi = midiFromPointerEvent(e);
    if (midi != null) setActiveKey(midi);
  });

  kbdWrap.addEventListener("pointermove", (e) => {
    if (!pointerDown) return;
    const midi = midiFromPointerEvent(e);
    if (midi != null) setActiveKey(midi);
  });

  function endPointer() {
    pointerDown = false;
    setActiveKey(null);
  }

  kbdWrap.addEventListener("pointerup", endPointer);
  kbdWrap.addEventListener("pointercancel", endPointer);
  kbdWrap.addEventListener("lostpointercapture", endPointer);
  window.addEventListener("pointerup", endPointer, { passive: true });
}

/* =========================
 * Zoom center update (sticky + target boost)
 * ========================= */

function updateViewCenter(nowSec, dtSec) {
  const tgt = targetProvider.getTargetMidi(nowSec);
  const desired = (tgt != null) ? tgt : (display.emaMidi ?? display.lastShownMidi ?? viewCenterMidi);

  // ターゲット押下中は速く追従（到達を素早く）
  const boost = (tgt != null) ? VIEW_TARGET_BOOST : 1.0;

  const innerBand = Math.max(0.1, ZOOM_HALF_SEMITONES - 0.6);
  const diff = desired - viewCenterMidi;

  const baseRate = (Math.abs(diff) <= innerBand) ? VIEW_DRIFT_SEMI_PER_SEC : VIEW_FOLLOW_SEMI_PER_SEC;
  const rate = baseRate * boost;

  const maxStep = rate * dtSec;
  viewCenterMidi += clamp(diff, -maxStep, maxStep);

  const minCenter = START_MIN_MIDI + ZOOM_HALF_SEMITONES;
  const maxCenter = START_MAX_MIDI - ZOOM_HALF_SEMITONES;
  viewCenterMidi = clamp(viewCenterMidi, minCenter, maxCenter);
}

/* =========================
 * Canvas draw
 * ========================= */

function resizeCanvasToDisplaySize(canvas, ctx) {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const w = Math.floor(rect.width * dpr);
  const h = Math.floor(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

function findLatestMidiForMini(nowSec) {
  const n = histCount;
  if (n === 0) return null;

  let idx = (histWrite - 1 + MAX_POINTS) % MAX_POINTS;
  for (let i = 0; i < n; i++) {
    const t = histT[idx];
    const m = histMidi[idx];
    if (m >= 0 && (nowSec - t) <= MINI_STALE_SEC) return m;
    idx = (idx - 1 + MAX_POINTS) % MAX_POINTS;
  }
  if (display.lastShownMidi != null && (nowSec - display.lastShownT) <= MINI_STALE_SEC) {
    return display.lastShownMidi;
  }
  return null;
}

function drawMainGraph(nowSec, dtSec) {
  resizeCanvasToDisplaySize(pitchCanvas, g);

  const W = pitchCanvas.width;
  const H = pitchCanvas.height;

  g.clearRect(0, 0, W, H);
  g.fillStyle = "rgba(0,0,0,0.18)";
  g.fillRect(0, 0, W, H);

  const padL = Math.floor(W * 0.12);
  const padR = Math.floor(W * 0.03);
  const padT = Math.floor(H * 0.07);
  const padB = Math.floor(H * 0.11);

  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const tMin = nowSec - HISTORY_SEC;
  const tMax = nowSec;

  updateViewCenter(nowSec, dtSec);

  const yMin = viewCenterMidi - ZOOM_HALF_SEMITONES;
  const yMax = viewCenterMidi + ZOOM_HALF_SEMITONES;

  function xFromT(t) {
    const u = (t - tMin) / (tMax - tMin);
    return padL + u * plotW;
  }
  function yFromMidi(m) {
    const v = (m - yMin) / (yMax - yMin);
    return padT + (1 - v) * plotH;
  }

  // grid（半音）
  g.lineWidth = 1;

  const whiteFont = `${Math.floor(H * 0.040)}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;
  const blackFont = `${Math.floor(H * 0.032)}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;

  for (let m = Math.floor(yMin) - 2; m <= Math.ceil(yMax) + 2; m++) {
    const y = yFromMidi(m);
    const pc = ((m % 12) + 12) % 12;
    const isBlack = NOTE_IS_BLACK.has(pc);

    g.strokeStyle = isBlack ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.13)";
    g.beginPath();
    g.moveTo(padL, y);
    g.lineTo(padL + plotW, y);
    g.stroke();

    // 目盛りラベル
    // - 白鍵：従来どおり（目立つ）
    // - 黒鍵：♯/♭併記（小さく薄く）
    g.textAlign = "right";
    g.textBaseline = "middle";

    if (!isBlack) {
      const label = midiToNameNatural(m);
      if (label) {
        g.fillStyle = "rgba(255,255,255,0.40)";
        g.font = whiteFont;
        g.fillText(label, padL - 8, y);
      }
    } else {
      const label = midiToLabelAccidental(m);
      if (label) {
        g.fillStyle = "rgba(255,255,255,0.22)";
        g.font = blackFont;
        g.fillText(label, padL - 8, y);
      }
    }
  }

  g.strokeStyle = "rgba(255,255,255,0.18)";
  g.lineWidth = 1.5;
  g.setLineDash([]);
  g.globalAlpha = 1.0;
  g.strokeRect(padL, padT, plotW, plotH);

  // target line（鍵盤押下中）
  const tgtMidi = targetProvider.getTargetMidi(nowSec);
  if (tgtMidi != null) {
    const y = yFromMidi(tgtMidi);
    g.strokeStyle = "rgba(154,166,255,0.95)";
    g.lineWidth = 2.2;
    g.setLineDash([]);
    g.globalAlpha = 1.0;
    g.beginPath();
    g.moveTo(padL, y);
    g.lineTo(padL + plotW, y);
    g.stroke();
  }

  // pitch contour（Strong/Weakで描き分け）
  const n = histCount;
  if (n > 1) {
    const start = (histWrite - n + MAX_POINTS) % MAX_POINTS;

    g.lineJoin = "round";
    g.lineCap = "round";

    let penDown = false;
    let curKey = -999;

    function applyStyle(style, alphaKey) {
      const alpha = clamp(alphaKey / 20, 0, 1);

      if (style === 0) {
        g.strokeStyle = "rgba(94,234,212,1)";
        g.lineWidth = 2.6;
        g.setLineDash([]);
        g.globalAlpha = 1.0;
      } else {
        g.strokeStyle = "rgba(94,234,212,1)";
        g.lineWidth = 2.0;
        g.setLineDash([8, 6]);
        g.globalAlpha = alpha;
      }
    }

    for (let i = 0; i < n; i++) {
      const idx = (start + i) % MAX_POINTS;
      const t = histT[idx];
      const m = histMidi[idx];
      const style = histStyle[idx];
      const a = histAlpha[idx];

      if (t < tMin || t > tMax) continue;
      if (m < 0) { penDown = false; curKey = -999; continue; }

      const mm = clamp(m, yMin, yMax);
      const x = xFromT(t);
      const y = yFromMidi(mm);

      const alphaKey = (style === 0) ? 20 : Math.round(clamp(a, 0, 1) * 20);
      const key = style * 100 + alphaKey;

      if (curKey !== key) {
        if (penDown) g.stroke();
        penDown = false;
        curKey = key;
        applyStyle(style, alphaKey);
      }

      if (!penDown) {
        g.beginPath();
        g.moveTo(x, y);
        penDown = true;
      } else {
        g.lineTo(x, y);
      }
    }

    if (penDown) g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1.0;
  }
}

function drawMiniMap(nowSec) {
  resizeCanvasToDisplaySize(miniCanvas, gm);

  const W = miniCanvas.width;
  const H = miniCanvas.height;

  gm.clearRect(0, 0, W, H);
  gm.fillStyle = "rgba(0,0,0,0.18)";
  gm.fillRect(0, 0, W, H);

  const pad = Math.floor(Math.min(W, H) * 0.12);
  const x0 = pad;
  const x1 = W - pad;
  const y0 = pad;
  const y1 = H - pad;

  const yMin = START_MIN_MIDI;
  const yMax = START_MAX_MIDI;

  function yFromMidi(m) {
    const v = (m - yMin) / (yMax - yMin);
    return y0 + (1 - v) * (y1 - y0);
  }

  gm.strokeStyle = "rgba(255,255,255,0.18)";
  gm.lineWidth = 1.5;
  gm.setLineDash([]);
  gm.strokeRect(x0, y0, x1 - x0, y1 - y0);

  // viewport枠（メインの縦レンジ）
  {
    const vTop = yFromMidi(viewCenterMidi + ZOOM_HALF_SEMITONES);
    const vBot = yFromMidi(viewCenterMidi - ZOOM_HALF_SEMITONES);
    gm.fillStyle = "rgba(154,166,255,0.10)";
    gm.fillRect(x0 + 1, vTop, (x1 - x0) - 2, vBot - vTop);
    gm.strokeStyle = "rgba(154,166,255,0.30)";
    gm.lineWidth = 1;
    gm.strokeRect(x0 + 1, vTop, (x1 - x0) - 2, vBot - vTop);
  }

  // 目盛り（Cの位置）
  gm.lineWidth = 1;
  for (let m = yMin; m <= yMax; m++) {
    const pc = ((m % 12) + 12) % 12;
    const isC = (pc === 0);
    const isWhite = !NOTE_IS_BLACK.has(pc);

    if (isC) {
      const y = yFromMidi(m);
      gm.strokeStyle = "rgba(255,255,255,0.14)";
      gm.beginPath();
      gm.moveTo(x0, y);
      gm.lineTo(x1, y);
      gm.stroke();

      gm.fillStyle = "rgba(255,255,255,0.42)";
      gm.font = `${Math.floor(H * 0.034)}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;
      gm.textAlign = "left";
      gm.textBaseline = "middle";
      gm.fillText(midiToNameNatural(m) ?? midiToNameSharp(m), 2, y);
    } else if (isWhite && (m % 2 === 0)) {
      const y = yFromMidi(m);
      gm.strokeStyle = "rgba(255,255,255,0.06)";
      gm.beginPath();
      gm.moveTo(x0, y);
      gm.lineTo(x1, y);
      gm.stroke();
    }
  }

  // current pitch marker（短線）
  const curMidi = findLatestMidiForMini(nowSec);
  if (curMidi != null) {
    const y = yFromMidi(clamp(curMidi, yMin, yMax));
    gm.strokeStyle = "rgba(94,234,212,0.95)";
    gm.lineWidth = 3;
    gm.setLineDash([]);
    gm.beginPath();
    gm.moveTo(x0 + 2, y);
    gm.lineTo(x1 - 2, y);
    gm.stroke();
  }

  // target marker（点線）
  const tgt = targetProvider.getTargetMidi(nowSec);
  if (tgt != null) {
    const y = yFromMidi(clamp(tgt, yMin, yMax));
    gm.strokeStyle = "rgba(154,166,255,0.95)";
    gm.lineWidth = 2;
    gm.setLineDash([4, 4]);
    gm.beginPath();
    gm.moveTo(x0 + 2, y);
    gm.lineTo(x1 - 2, y);
    gm.stroke();
    gm.setLineDash([]);
  }
}

function drawMeter(dtSec) {
  resizeCanvasToDisplaySize(meterCanvas, gl);

  const W = meterCanvas.width;
  const H = meterCanvas.height;

  gl.clearRect(0, 0, W, H);
  gl.fillStyle = "rgba(0,0,0,0.18)";
  gl.fillRect(0, 0, W, H);

  const pad = Math.floor(Math.min(W, H) * 0.12);
  const x0 = pad;
  const x1 = W - pad;
  const y0 = pad;
  const y1 = H - pad;

  const DB_MIN = -60;
  const DB_MAX = 0;

  function yFromDb(db) {
    const d = clamp(db, DB_MIN, DB_MAX);
    const v = (d - DB_MIN) / (DB_MAX - DB_MIN);
    return y0 + (1 - v) * (y1 - y0);
  }

  // 視覚スムージング
  {
    const rmsT = meter.rmsDb;
    const pkT  = meter.peakDb;

    const rmsAttack = 10;
    const rmsRelease = 6;
    const pkAttack = 18;
    const pkRelease = 10;

    function smooth(cur, target, atk, rel) {
      if (!Number.isFinite(cur)) cur = target;
      if (!Number.isFinite(target)) return cur;
      const k = (target > cur) ? atk : rel;
      const a = 1 - Math.exp(-k * dtSec);
      return cur + a * (target - cur);
    }

    meter.smoothRmsDb = smooth(meter.smoothRmsDb, rmsT, rmsAttack, rmsRelease);
    meter.smoothPeakDb = smooth(meter.smoothPeakDb, pkT, pkAttack, pkRelease);
  }

  const gateDb = TUNER_PARAMS.rmsGateDbEnter;
  const hotDb = TUNER_PARAMS.peakHotDb;

  const yGate = yFromDb(gateDb);
  const yHot = yFromDb(hotDb);

  gl.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--ng") || "rgba(255,107,107,0.14)";
  gl.fillRect(x0, yGate, x1 - x0, (y1 - yGate));

  gl.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--ok") || "rgba(94,234,212,0.10)";
  gl.fillRect(x0, yHot, x1 - x0, (yGate - yHot));

  gl.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--hot") || "rgba(255,209,102,0.14)";
  gl.fillRect(x0, y0, x1 - x0, (yHot - y0));

  gl.strokeStyle = "rgba(255,255,255,0.18)";
  gl.lineWidth = 1.5;
  gl.strokeRect(x0, y0, x1 - x0, y1 - y0);

  gl.strokeStyle = "rgba(255,255,255,0.25)";
  gl.lineWidth = 1;
  gl.setLineDash([3, 4]);
  gl.beginPath();
  gl.moveTo(x0, yGate);
  gl.lineTo(x1, yGate);
  gl.stroke();

  gl.beginPath();
  gl.moveTo(x0, yHot);
  gl.lineTo(x1, yHot);
  gl.stroke();
  gl.setLineDash([]);

  // RMSバー
  const yRms = yFromDb(meter.smoothRmsDb);
  gl.fillStyle = "rgba(94,234,212,0.55)";
  gl.fillRect(x0 + 1, yRms, (x1 - x0) - 2, (y1 - yRms));

  // Peakライン
  const yPk = yFromDb(meter.smoothPeakDb);
  gl.strokeStyle = "rgba(255,255,255,0.85)";
  gl.lineWidth = 2;
  gl.beginPath();
  gl.moveTo(x0 + 1, yPk);
  gl.lineTo(x1 - 1, yPk);
  gl.stroke();
}

/* =========================
 * Render loop
 * ========================= */

function drawLoop() {
  requestAnimationFrame(drawLoop);

  const nowMs = performance.now();
  const dtSec = Math.max(1e-3, (nowMs - lastFrameMs) / 1000);
  lastFrameMs = nowMs;

  const nowSec = getNowSec();

  drawMeter(dtSec);
  drawMiniMap(nowSec);
  drawMainGraph(nowSec, dtSec);
}

/* =========================
 * Mic Start/Stop
 * ========================= */

async function startMicAnalysis() {
  clearError();

  try {
    ensureReferenceAudioFromGesture();
    if (!audioCtx) throw new Error("AudioContext init failed.");
    if (audioCtx.state === "suspended") await audioCtx.resume();

    setStatus("マイクの許可を待っています…");

    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      },
      video: false
    });

    const src = audioCtx.createMediaStreamSource(micStream);

    dummyGain = audioCtx.createGain();
    dummyGain.gain.value = 0.0;
    dummyGain.connect(audioCtx.destination);

    usingWorklet = false;
    pitchNode = null;
    mainFallback = null;

    if (audioCtx.audioWorklet) {
      try {
        setStatus("動作中（解析を初期化中）");
        const workletURL = createPitchWorkletURL();
        await audioCtx.audioWorklet.addModule(workletURL);

        pitchNode = new AudioWorkletNode(audioCtx, "pitch-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1]
        });

        pitchNode.port.onmessage = (ev) => handlePitchMessage(ev.data);

        src.connect(pitchNode);
        pitchNode.connect(dummyGain);

        usingWorklet = true;
      } catch (e) {
        console.warn("AudioWorklet failed, fallback to main-thread:", e);
        // 画面にはエラー詳細を出す（重大例外のみ）
        showError(e);
        usingWorklet = false;
      }
    }

    if (!usingWorklet) {
      setStatus("動作中（互換モード）");
      mainFallback = new MainThreadYIN(audioCtx);
      mainFallback.ondata = (data) => handlePitchMessage(data);
      mainFallback.attach(src, dummyGain);
    }

    micRunning = true;
    startBtn.textContent = "Stop";
    setStatus("動作中");

    // 状態初期化
    display.state = "none";
    display.strongCandFrames = 0;
    display.noneFrames = 0;
    display.strongHoldUntil = 0;
    display.weakSince = 0;
    display.lastT = 0;
    display.lastShownT = 0;
    display.lastShownMidi = null;
    display.emaMidi = null;
    display.levelOk = false;

  } catch (e) {
    setStatus("エラー", "error");
    showError(e);
    await stopMicAnalysis();
  }
}

async function stopMicAnalysis() {
  micRunning = false;

  try {
    if (pitchNode) {
      pitchNode.port.onmessage = null;
      pitchNode.disconnect();
    }
  } catch (e) {}
  pitchNode = null;

  try { if (mainFallback) mainFallback.detach(); } catch (e) {}
  mainFallback = null;

  try { if (dummyGain) dummyGain.disconnect(); } catch (e) {}
  dummyGain = null;

  try { if (micStream) micStream.getTracks().forEach(t => t.stop()); } catch (e) {}
  micStream = null;

  startBtn.textContent = "Start";
  setStatus("スタートを押してマイクの許可をしてください");

  // 履歴クリア
  histWrite = 0;
  histCount = 0;

  // 状態クリア
  display.state = "none";
  display.strongCandFrames = 0;
  display.noneFrames = 0;
  display.strongHoldUntil = 0;
  display.weakSince = 0;
  display.lastT = 0;
  display.lastShownT = 0;
  display.lastShownMidi = null;
  display.emaMidi = null;
  display.levelOk = false;

  clearError();
}

async function shutdownAll() {
  try { await stopMicAnalysis(); } catch (e) {}
  try { refEngine.stop(); } catch (e) {}
  try { if (audioCtx) await audioCtx.close(); } catch (e) {}
  audioCtx = null;
  setStatus("スタートを押してマイクの許可をしてください");
}

/* =========================
 * Events / Init
 * ========================= */

startBtn.addEventListener("click", async () => {
  if (!micRunning) await startMicAnalysis();
  else await stopMicAnalysis();
});

waveSelect.addEventListener("change", () => {
  refEngine.waveType = waveSelect.value;
  if (audioCtx) refEngine.setWaveType(waveSelect.value);
});

function updateRefVolUI() {
  const v = Number(refVol.value);
  refVolVal.textContent = `${v} dB`;
  // audioCtxが未生成でも、設定値はrefEngineに保持しておく（後でinit時に反映）
  refEngine.setMasterDb(v);
}

refVol.addEventListener("input", () => {
  // ここはユーザー操作なので AudioContext を起こしてもOK（参照音だけ）
  ensureReferenceAudioFromGesture();
  updateRefVolUI();
});

// 初期値反映（AudioContextはまだ作らない）
refVol.value = String(REF_VOL.defaultDb);
refVolVal.textContent = `${REF_VOL.defaultDb} dB`;

// UI構築
buildKeyboard();
drawLoop();

window.addEventListener("pagehide", () => {
  shutdownAll();
});
