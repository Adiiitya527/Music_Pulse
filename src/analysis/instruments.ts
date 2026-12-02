import { bandFlux, DEFAULT_HPSS, hpss, type HpssParams } from './hpss.ts'
import { adaptiveThreshold, parabolicOffset, pickPeaks, type Spectrogram } from './onset.ts'
import { segmentNotes, trackPitch, type Note, type PitchTrack } from './pitch.ts'
import { decimate } from './resample.ts'
import { stftMagnitudes } from './stft.ts'

/**
 * Instrument layers: approximate bass, guitar and vocal cues from a mixed song.
 *
 * A mix is one signal, so there is no true separation without machine-learning models (which
 * this project rules out). These are classic, from-scratch DSP cues instead, and each one says
 * how it was measured so the level generator can decide how far to trust it:
 *
 *  1. Harmonic/percussive separation (hpss.ts) on the mid (L+R)/2 spectrum: sustained sounds
 *     (guitar, bass, voice) vs hits (drums).
 *  2. Bass: pitch tracking (pitch.ts) in 40–250 Hz → notes. The main spectrum can't do this: its
 *     bins are 23 Hz wide, while bass semitones are 2–4 Hz apart. So the bass gets its own
 *     high-resolution analysis: the signal is low-passed and downsampled to ~6 kHz (resample.ts),
 *     then analysed with 1024-sample frames, giving 5.9 Hz bins (a 170 ms window) with a ~21 ms
 *     hop, cheaply, because the signal is 8× shorter. HPSS on that spectrum removes the kick's
 *     pitch sweep before tracking.
 *  3. Guitar: rock mixes usually pan rhythm guitars left and right (often double-tracked), so
 *     they dominate the side signal (L−R)/2, while vocals, bass, kick and snare sit in the centre
 *     and cancel out of it. Guitar activity = side energy in 200–2500 Hz; guitar accents = onsets
 *     in the side spectrum. For a mono file (no side signal) it falls back to mid-range changes in
 *     the harmonic part, which is less specific.
 *  4. Vocals: "centre minus side" spectral subtraction, C = max(0, H − β·S), suppresses the wide
 *     guitars from the harmonic spectrum, then pitch tracking in 110–880 Hz (harmonics below
 *     250 Hz skipped to keep bass out). Voiced frames are confident, reasonably loud pitch;
 *     phrases are runs of them. The weakest layer: a centred lead guitar also looks like a voice.
 */
export interface InstrumentParams {
  /** Highest frequency kept for the instrument analysis. */
  maxHz: number
  hpss: HpssParams
  /** Use the percussive part for the low and mid drum bands (less masking by sustained bass/guitar). */
  drumsFromPercussive: boolean
  /** Drum-band flux compares with this many frames back (SuperFlux lag; 1 = plain flux). */
  drumFluxLag: number
  /** …and with the max over ±this many neighbouring bins (0 = same bin). */
  drumFluxMaxBins: number
  /**
   * Added to the low and mid bands' calibrated time offsets when they come from the percussive
   * lag-2 flux, which peaks right at the attack (the plain flux peaks early; its offsets cancel that).
   * Measured on click tracks at 44.1 and 48 kHz.
   */
  drumTimeShiftSec: { low: number; mid: number }
  bass: { minHz: number; maxHz: number; minConfidence: number; minStrength: number; attackDelta: number }
  vocals: { minHz: number; maxHz: number; minConfidence: number; minEnergy: number; sideWeight: number }
  guitar: { delta: number }
  /** Side/mid RMS ratio below which the song counts as mono (no stereo cues). */
  monoWidth: number
}

export const DEFAULT_INSTRUMENTS: InstrumentParams = {
  maxHz: 4000,
  hpss: DEFAULT_HPSS,
  drumsFromPercussive: true,
  drumFluxLag: 2,
  drumFluxMaxBins: 0,
  drumTimeShiftSec: { low: -0.007, mid: -0.0063 },
  bass: { minHz: 38, maxHz: 260, minConfidence: 0.35, minStrength: 0.2, attackDelta: 0.05 },
  vocals: { minHz: 110, maxHz: 880, minConfidence: 0.3, minEnergy: 0.15, sideWeight: 1 },
  guitar: { delta: 0.12 },
  monoWidth: 0.05,
}

export interface InstrumentLayers {
  /** RMS(side) / RMS(mid): ~0 for mono files, typically 0.15–0.5 for studio rock. */
  stereoWidth: number
  bass: {
    /** MIDI pitch per frame, NaN where no bass note is detected. */
    midi: Float32Array
    notes: Note[]
  }
  guitar: {
    /** 0…1 per frame: how much (wide) guitar is playing. */
    activity: Float32Array
    /** Accent times in seconds: guitar attacks (chugs, stabs, chord hits). */
    accents: Float32Array
    source: 'stereo' | 'mono-fallback'
  }
  vocals: {
    /** 0…1 per frame: smoothed "someone is singing" estimate. */
    presence: Float32Array
    /** MIDI pitch per frame where voiced, else NaN. */
    midi: Float32Array
    phrases: { start: number; end: number }[]
    source: 'stereo' | 'mono-fallback'
  }
}

export interface InstrumentResult {
  layers: InstrumentLayers
  /** The percussive part of the stored spectrum (for the drum bands). */
  percussive: Spectrogram
}

export function analyzeInstruments(
  mid: Spectrogram,
  side: Float32Array | null,
  midSignal: Float32Array,
  sampleRate: number,
  frameSize: number,
  gain: number,
  params: InstrumentParams = DEFAULT_INSTRUMENTS,
): InstrumentResult {
  const T = mid.frames
  const K = mid.bins
  const dt = mid.frameDuration
  const { harmonic: H, percussive: P } = hpss(mid, params.hpss)

  // ── Stereo width ──
  const stereoWidth = side ? rms(side) / Math.max(1e-12, rms(midSignal)) : 0
  const stereo = side !== null && stereoWidth >= params.monoWidth

  // ── Side spectrum at half the frame rate (hop = frame/2), held to the mid frames ──
  let S: Spectrogram | null = null
  if (stereo && side) {
    const hop = frameSize / 2
    const frames2 = Math.floor(side.length / hop) + 1
    const data = new Float32Array(frames2 * K)
    stftMagnitudes(side, { frameSize, hopSize: hop }, (t, mag) => {
      for (let k = 0; k < K; k++) data[t * K + k] = mag[k]! * gain
    })
    S = { data, frames: frames2, bins: K, frameDuration: hop / sampleRate, binHz: mid.binHz }
  }
  const sideAt = (t: number, k: number): number => {
    if (!S) return 0
    const s = Math.min(S.frames - 1, Math.round((t * dt) / S.frameDuration))
    return S.data[s * K + k]!
  }

  // ── Bass: its own high-resolution spectrum (see the comment at the top) ──
  const D = Math.max(1, Math.floor(sampleRate / 6000))
  const low = decimate(midSignal, D)
  const srL = sampleRate / D
  const frameL = 1024
  // Hop ≈ 2 main frames (~21 ms): bass notes rarely last under 160 ms, and note starts are snapped
  // to detected attacks anyway. Bins up to 500 Hz: six harmonics of every note up to ~83 Hz.
  const hopL = Math.max(1, Math.round(2 * dt * srL))
  const KL = Math.min(frameL / 2, Math.ceil((500 * frameL) / srL) + 1)
  const framesL = Math.floor(low.length / hopL) + 1
  const bData = new Float32Array(framesL * KL)
  stftMagnitudes(low, { frameSize: frameL, hopSize: hopL }, (t, mag) => {
    for (let k = 0; k < KL; k++) bData[t * KL + k] = mag[k]! * gain
  })
  const B: Spectrogram = { data: bData, frames: framesL, bins: KL, frameDuration: hopL / srL, binHz: srL / frameL }
  const BH = hpss(B, params.hpss).harmonic
  const bassTrack = trackPitch(BH, { minHz: params.bass.minHz, maxHz: params.bass.maxHz, harmonics: 6, minHarmonicHz: 0, stepsPerSemitone: 4 })
  const bassStrengthRef = percentile(bassTrack.strength, 0.95) || 1
  const bassVoiced = (t: number) =>
    bassTrack.confidence[t]! >= params.bass.minConfidence && bassTrack.strength[t]! >= params.bass.minStrength * bassStrengthRef
  // Bass attacks: onsets in the high-resolution harmonic spectrum (30–300 Hz). They split repeated
  // notes, and give each note an accurate start (the long window "hears" a note ~40 ms early).
  const bassFlux = bandFlux(BH, 30, 300, 300, 3, framesL - 4)
  // A real re-pluck is preceded by a dip in the bass's own energy (the string is damped); a kick
  // landing mid-note isn't. So an attack only counts if the energy just before it fell below
  // 60% of the note's recent peak. That keeps repeated notes (E, E) apart without kicks
  // chopping long notes into fragments.
  const bassEnergy = new Float32Array(framesL)
  const eLo = Math.ceil(30 / B.binHz)
  const eHi = Math.min(KL - 1, Math.floor(300 / B.binHz))
  for (let t = 0; t < framesL; t++) {
    let sum = 0
    for (let k = eLo; k <= eHi; k++) sum += BH.data[t * KL + k]!
    bassEnergy[t] = sum
  }
  const dipBefore = (a: number) => {
    const near = Math.max(1, Math.round(0.06 / B.frameDuration))
    const far = Math.max(near + 1, Math.round(0.3 / B.frameDuration))
    let minNear = Infinity
    let maxFar = 0
    for (let t = Math.max(0, a - near); t < a; t++) minNear = Math.min(minNear, bassEnergy[t]!)
    for (let t = Math.max(0, a - far); t < a; t++) maxFar = Math.max(maxFar, bassEnergy[t]!)
    return maxFar === 0 || minNear < 0.6 * maxFar
  }
  const bassAttackFrames = pickPeaks(
    bassFlux,
    adaptiveThreshold(bassFlux, Math.max(1, Math.round(0.15 / B.frameDuration)), 1, params.bass.attackDelta),
    Math.max(1, Math.round(0.04 / B.frameDuration)),
    Math.max(1, Math.round(0.1 / B.frameDuration)),
  ).filter(dipBefore)
  const attackTimes = bassAttackFrames.map((t) => (t + parabolicOffset(bassFlux, t)) * B.frameDuration)
  const bassNotes = segmentNotes(bassTrack, bassVoiced, B.frameDuration, 0.7, 0.06, bassAttackFrames).map((n) => {
    // Snap the start to the nearest attack within ±80 ms.
    let best = n.start
    for (const a of attackTimes) if (Math.abs(a - n.start) < 0.08 && Math.abs(a - n.start) < Math.abs(best - n.start)) best = a
    return { ...n, start: best }
  })
  // Bass pitch on the main frame grid, by time.
  const bassOwn = maskTrack(bassTrack, bassVoiced)
  const bassMidi = new Float32Array(T)
  for (let t = 0; t < T; t++) bassMidi[t] = bassOwn[Math.min(framesL - 1, Math.round((t * dt) / B.frameDuration))]!

  // ── Guitar ──
  let activity: Float32Array
  let accents: Float32Array
  if (S) {
    const lo = Math.ceil(200 / S.binHz)
    const hi = Math.min(K - 1, Math.floor(2500 / S.binHz))
    const e = new Float32Array(T)
    for (let t = 0; t < T; t++) {
      let sum = 0
      for (let k = lo; k <= hi; k++) sum += sideAt(t, k)
      e[t] = sum / (hi - lo + 1)
    }
    activity = normalise(e)
    const flux = bandFlux(S, 200, 4000, 300, 2, S.frames - 3)
    accents = pickAccents(flux, S.frameDuration, params.guitar.delta)
  } else {
    // Mono: mid-range energy and changes in the harmonic part (less specific: includes vocals).
    const lo = Math.ceil(200 / H.binHz)
    const hi = Math.min(K - 1, Math.floor(2500 / H.binHz))
    const e = new Float32Array(T)
    for (let t = 0; t < T; t++) {
      let sum = 0
      for (let k = lo; k <= hi; k++) sum += H.data[t * K + k]!
      e[t] = sum / (hi - lo + 1)
    }
    activity = normalise(e)
    // Without stereo, a guitar stab's attack looks like a drum hit to HPSS, and every band tried
    // gave mostly false accents (synthetic test: 0–3 of 21 found, 14–25 false). Wrong accents
    // would put obstacles in wrong places, so in mono they are reported as unavailable.
    accents = new Float32Array(0)
  }

  // ── Vocals: centre minus side, then pitch ──
  const C: Spectrogram = { ...H, data: new Float32Array(T * K) }
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < K; k++) {
      const v = H.data[t * K + k]! - params.vocals.sideWeight * sideAt(t, k)
      C.data[t * K + k] = v > 0 ? v : 0
    }
  }
  const vTrack = trackPitch(C, { minHz: params.vocals.minHz, maxHz: params.vocals.maxHz, harmonics: 6, minHarmonicHz: 250, stepsPerSemitone: 4 })
  const vLo = Math.ceil(300 / C.binHz)
  const vHi = Math.min(K - 1, Math.floor(3000 / C.binHz))
  const vEnergy = new Float32Array(T)
  for (let t = 0; t < T; t++) {
    let sum = 0
    for (let k = vLo; k <= vHi; k++) sum += C.data[t * K + k]!
    vEnergy[t] = sum
  }
  const vRef = percentile(vEnergy, 0.95) || 1
  const vVoiced = (t: number) => vTrack.confidence[t]! >= params.vocals.minConfidence && vEnergy[t]! >= params.vocals.minEnergy * vRef
  const raw = new Float32Array(T)
  for (let t = 0; t < T; t++) raw[t] = vVoiced(t) ? 1 : 0
  const presence = movingAverage(raw, Math.round(0.08 / dt))
  const phrases = runs(presence, 0.5, dt, 0.3, 0.25)

  return {
    layers: {
      stereoWidth,
      bass: { midi: bassMidi, notes: bassNotes },
      guitar: { activity, accents, source: stereo ? 'stereo' : 'mono-fallback' },
      vocals: { presence, midi: maskTrack(vTrack, vVoiced), phrases, source: stereo ? 'stereo' : 'mono-fallback' },
    },
    percussive: P,
  }
}

function pickAccents(flux: Float32Array, frameDuration: number, delta: number): Float32Array {
  // Normalise by a robust scale so δ means the same for every song.
  const scale = percentile(flux, 0.9) || 1
  const f = flux.map((v) => v / scale)
  const thr = adaptiveThreshold(f, Math.max(1, Math.round(0.15 / frameDuration)), 1, delta * 10)
  const peaks = pickPeaks(f, thr, Math.max(1, Math.round(0.03 / frameDuration)), Math.max(1, Math.round(0.08 / frameDuration)))
  return Float32Array.from(peaks, (t) => (t + parabolicOffset(f, t)) * frameDuration)
}

function maskTrack(track: PitchTrack, voiced: (t: number) => boolean): Float32Array {
  const out = new Float32Array(track.midi.length)
  for (let t = 0; t < out.length; t++) out[t] = voiced(t) ? track.midi[t]! : NaN
  return out
}

function rms(x: Float32Array): number {
  let s = 0
  for (let i = 0; i < x.length; i++) s += x[i]! * x[i]!
  return Math.sqrt(s / Math.max(1, x.length))
}

function percentile(x: Float32Array, p: number): number {
  if (!x.length) return 0
  const s = Float32Array.from(x).sort()
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!
}

/** Scales to 0…1 by the 95th percentile (clipped), so one loud moment doesn't flatten the rest. */
function normalise(x: Float32Array): Float32Array {
  const ref = percentile(x, 0.95) || 1
  return x.map((v) => Math.min(1, v / ref))
}

function movingAverage(x: Float32Array, half: number): Float32Array {
  const out = new Float32Array(x.length)
  let sum = 0
  let n = 0
  for (let i = 0; i < Math.min(half, x.length); i++) {
    sum += x[i]!
    n++
  }
  for (let t = 0; t < x.length; t++) {
    const add = t + half
    const drop = t - half - 1
    if (add < x.length) {
      sum += x[add]!
      n++
    }
    if (drop >= 0) {
      sum -= x[drop]!
      n--
    }
    out[t] = sum / n
  }
  return out
}

/** Runs where x ≥ thr, at least minSec long, merging runs separated by gaps shorter than gapSec. */
function runs(x: Float32Array, thr: number, dt: number, minSec: number, gapSec: number): { start: number; end: number }[] {
  const raw: { start: number; end: number }[] = []
  let s = -1
  for (let t = 0; t <= x.length; t++) {
    const on = t < x.length && x[t]! >= thr
    if (on && s < 0) s = t
    if (!on && s >= 0) {
      raw.push({ start: s * dt, end: t * dt })
      s = -1
    }
  }
  const merged: { start: number; end: number }[] = []
  for (const r of raw) {
    const last = merged[merged.length - 1]
    if (last && r.start - last.end < gapSec) last.end = r.end
    else merged.push({ ...r })
  }
  return merged.filter((r) => r.end - r.start >= minSec)
}
