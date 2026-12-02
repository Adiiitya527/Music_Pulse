import type { Spectrogram } from './onset.ts'

/**
 * Frame-by-frame pitch (fundamental frequency, f0) by subharmonic summation.
 *
 * A pitched note at f0 has energy at its harmonics f0, 2f0, 3f0, … So score every candidate f0
 * by adding up the spectrum at its harmonics:
 *
 *     S(f0) = Σₕ wₕ · |X(h·f0)|^0.5,   wₕ = 0.85^(h−1)
 *
 * reading |X| between bins by linear interpolation, and pick the best candidate. Summing
 * harmonics matters for bass: at 48 kHz an FFT bin is 23 Hz wide, about four semitones at
 * 55 Hz, so the fundamental alone can't place a bass note, but its 4th–6th harmonics sit in
 * bins narrow enough (relative to their frequency) to pin it down. The square root keeps a
 * single loud harmonic from dominating the sum, and the decaying weights stop f0/2 (which also
 * "explains" every second harmonic) from winning.
 *
 * Candidates are on a quarter-semitone grid in MIDI note numbers (69 = A4 = 440 Hz), refined by
 * parabolic interpolation. Confidence = how far the best score stands above the average
 * candidate, (best − mean) / best, in 0…1: high for a clear single pitch, low for noise or chords.
 */
export interface PitchParams {
  minHz: number
  maxHz: number
  harmonics: number
  /** Harmonics below this frequency are skipped (e.g. to keep bass and kick out of vocal pitch). */
  minHarmonicHz: number
  stepsPerSemitone: number
}

export interface PitchTrack {
  /** MIDI note number per frame (fractional), or NaN where there's no candidate. */
  midi: Float32Array
  /** 0…1 per frame: how clearly one pitch stands out. */
  confidence: Float32Array
  /** The best candidate's raw score per frame (a loudness-like strength of the pitch). */
  strength: Float32Array
}

export const hzToMidi = (hz: number) => 69 + 12 * Math.log2(hz / 440)
export const midiToHz = (m: number) => 440 * 2 ** ((m - 69) / 12)

export function trackPitch(spec: Spectrogram, p: PitchParams): PitchTrack {
  const { frames: T, bins: K, data, binHz } = spec
  const m0 = hzToMidi(p.minHz)
  const m1 = hzToMidi(p.maxHz)
  const nCand = Math.floor((m1 - m0) * p.stepsPerSemitone) + 1

  // Precompute, for every candidate and harmonic, where to read the spectrum and with what weight.
  const idx: number[][] = []
  const frac: number[][] = []
  const wts: number[][] = []
  for (let c = 0; c < nCand; c++) {
    const f0 = midiToHz(m0 + c / p.stepsPerSemitone)
    const ii: number[] = []
    const ff: number[] = []
    const ww: number[] = []
    for (let h = 1; h <= p.harmonics; h++) {
      const f = h * f0
      if (f < p.minHarmonicHz) continue
      const pos = f / binHz
      if (pos >= K - 1) break
      ii.push(Math.floor(pos))
      ff.push(pos - Math.floor(pos))
      ww.push(0.85 ** (h - 1))
    }
    idx.push(ii)
    frac.push(ff)
    wts.push(ww)
  }

  const midi = new Float32Array(T).fill(NaN)
  const confidence = new Float32Array(T)
  const strength = new Float32Array(T)
  const scores = new Float64Array(nCand)
  const root = new Float32Array(K)
  for (let t = 0; t < T; t++) {
    const base = t * K
    for (let k = 0; k < K; k++) root[k] = Math.sqrt(data[base + k]!)
    let best = -1
    let bestScore = 0
    let total = 0
    for (let c = 0; c < nCand; c++) {
      const ii = idx[c]!
      const ff = frac[c]!
      const ww = wts[c]!
      let s = 0
      for (let j = 0; j < ii.length; j++) {
        const i = ii[j]!
        s += ww[j]! * (root[i]! * (1 - ff[j]!) + root[i + 1]! * ff[j]!)
      }
      scores[c] = s
      total += s
      if (s > bestScore) {
        bestScore = s
        best = c
      }
    }
    if (best < 0 || bestScore <= 0) continue
    // Parabolic refinement between neighbouring candidates.
    let offset = 0
    if (best > 0 && best < nCand - 1) {
      const a = scores[best - 1]!
      const b = scores[best]!
      const c = scores[best + 1]!
      const den = a - 2 * b + c
      if (den < 0) offset = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den))
    }
    midi[t] = m0 + (best + offset) / p.stepsPerSemitone
    const mean = total / nCand
    confidence[t] = (bestScore - mean) / bestScore
    strength[t] = bestScore
  }
  return { midi, confidence, strength }
}

export interface Note {
  start: number
  end: number
  /** MIDI note number (rounded to the nearest semitone). */
  midi: number
}

/**
 * Turns a frame-wise pitch track into notes: runs of voiced frames whose pitch stays within
 * `toleranceSemis` of the run's running mean, at least `minDurSec` long. A jump in pitch starts
 * a new note; the note's pitch is the run's mean, rounded to the nearest semitone. `attacks` (frame
 * indices, ascending) also start a new note, so a repeated note (E, E) is two notes, not one.
 */
export function segmentNotes(
  track: PitchTrack,
  voiced: (t: number) => boolean,
  frameDuration: number,
  toleranceSemis = 0.7,
  minDurSec = 0.06,
  attacks: number[] = [],
): Note[] {
  const attackSet = new Set(attacks)
  const notes: Note[] = []
  let start = -1
  let sum = 0
  let n = 0
  const flush = (endT: number) => {
    if (start >= 0 && (endT - start) * frameDuration >= minDurSec && n > 0) {
      notes.push({ start: start * frameDuration, end: endT * frameDuration, midi: Math.round(sum / n) })
    }
    start = -1
    sum = 0
    n = 0
  }
  for (let t = 0; t < track.midi.length; t++) {
    const m = track.midi[t]!
    if (!voiced(t) || Number.isNaN(m)) {
      flush(t)
      continue
    }
    if (start >= 0 && (Math.abs(m - sum / n) > toleranceSemis || attackSet.has(t))) flush(t)
    if (start < 0) start = t
    sum += m
    n++
  }
  flush(track.midi.length)
  return notes
}
