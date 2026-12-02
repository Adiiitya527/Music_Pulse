import type { Spectrogram } from './onset.ts'

/**
 * Harmonic/percussive source separation by median filtering (Fitzgerald, 2010).
 *
 * In a spectrogram, sustained sounds (a held chord, a bass note, a sung vowel) are horizontal
 * lines: steady in time at a few frequencies. Hits (kick, snare) are vertical lines: a short
 * burst across many frequencies. So:
 *
 *   Mₕ = median of each bin over ±hT frames    keeps horizontal lines, erases short spikes
 *   Mₚ = median of each frame over ±hF bins    keeps vertical lines, erases narrow peaks
 *
 * and soft (Wiener-style) masks split every time-frequency cell between the two:
 *
 *   H = Mₕ² / (Mₕ² + Mₚ²),   P = 1 − H,   harmonic = X·H,   percussive = X·P
 *
 * Why it matters here: distorted guitars and sustained bass notes put steady energy in exactly
 * the bands where kicks and snares live. Drum detection on the percussive part no longer sees that
 * steady energy, and the pitch trackers (bass, vocals) on the harmonic part no longer see drums.
 *
 * Medians are computed with a sliding sorted window: each step inserts one value and removes
 * one, O(window) instead of re-sorting, so a 5-minute song takes a fraction of a second.
 */
export interface HpssParams {
  /** Half-width of the time median, in frames (±6 frames ≈ ±70 ms). */
  timeHalf: number
  /** Half-width of the frequency median, in bins (±6 bins ≈ ±140 Hz). */
  freqHalf: number
}

export const DEFAULT_HPSS: HpssParams = { timeHalf: 6, freqHalf: 6 }

export function hpss(spec: Spectrogram, params: HpssParams = DEFAULT_HPSS): { harmonic: Spectrogram; percussive: Spectrogram } {
  const { frames: T, bins: K, data } = spec
  const mh = new Float32Array(T * K)
  const mp = new Float32Array(T * K)

  // Time median, per bin (stride K through the data).
  const win = new Float64Array(2 * params.timeHalf + 2)
  for (let k = 0; k < K; k++) slidingMedian(data, k, K, T, params.timeHalf, mh, win)
  // Frequency median, per frame (stride 1 within a row).
  const winF = new Float64Array(2 * params.freqHalf + 2)
  for (let t = 0; t < T; t++) slidingMedian(data, t * K, 1, K, params.freqHalf, mp, winF)

  const harmonic = new Float32Array(T * K)
  const percussive = new Float32Array(T * K)
  for (let i = 0; i < T * K; i++) {
    const h2 = mh[i]! * mh[i]!
    const p2 = mp[i]! * mp[i]!
    const sum = h2 + p2
    const hMask = sum > 0 ? h2 / sum : 0.5
    harmonic[i] = data[i]! * hMask
    percussive[i] = data[i]! * (1 - hMask)
  }
  return { harmonic: { ...spec, data: harmonic }, percussive: { ...spec, data: percussive } }
}

/**
 * Median of src[start + j·stride] over a window of ±half around each j (clipped at the edges),
 * written to dst at the same positions. `win` is scratch space of length ≥ 2·half + 1.
 */
function slidingMedian(src: Float32Array, start: number, stride: number, n: number, half: number, dst: Float32Array, win: Float64Array): void {
  let len = 0
  const insert = (v: number) => {
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (win[mid]! < v) lo = mid + 1
      else hi = mid
    }
    for (let i = len; i > lo; i--) win[i] = win[i - 1]!
    win[lo] = v
    len++
  }
  const remove = (v: number) => {
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (win[mid]! < v) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < len - 1; i++) win[i] = win[i + 1]!
    len--
  }
  for (let j = 0; j <= Math.min(half, n - 1); j++) insert(src[start + j * stride]!)
  for (let j = 0; j < n; j++) {
    dst[start + j * stride] = len % 2 ? win[len >> 1]! : 0.5 * (win[(len >> 1) - 1]! + win[len >> 1]!)
    const add = j + half + 1
    const drop = j - half
    if (add < n) insert(src[start + add * stride]!)
    if (drop >= 0) remove(src[start + drop * stride]!)
  }
}

/**
 * Log-compressed, half-wave-rectified spectral flux for one band of a stored spectrogram, in the
 * SuperFlux form (Böck & Widmer, 2013): each bin is compared not with the same bin one frame
 * earlier, but with the *maximum over ±`maxBins` neighbouring bins, `lag` frames earlier*:
 *
 *     d[t,k] = max(0, L[t,k] − max_{|j|≤maxBins} L[t−lag, k+j]),   L = log(1 + γ·|X|)
 *
 * Steady sounds whose energy wobbles between neighbouring bins (vibrato, or the frame-to-frame
 * interference ripple between a low drone's closely spaced harmonics) never rise above their own
 * recent neighbourhood, so they stop producing false onsets; a real attack rises above
 * everything nearby. With lag = 1 and maxBins = 0 this is exactly the plain flux in onset.ts.
 * Frames whose STFT window overlaps the zero padding at either end get zero flux (see onset.ts).
 */
export function bandFlux(
  spec: Spectrogram,
  loHz: number,
  hiHz: number,
  gamma: number,
  firstValid: number,
  lastValid: number,
  lag = 1,
  maxBins = 0,
): Float32Array {
  const { frames: T, bins: K, data } = spec
  const lo = Math.max(1, Math.ceil(loHz / spec.binHz))
  const hi = Math.min(K - 1, Math.floor(hiHz / spec.binHz))
  const out = new Float32Array(T)
  if (hi < lo) return out
  for (let t = Math.max(lag, firstValid); t <= Math.min(T - 1, lastValid); t++) {
    let sum = 0
    for (let k = lo; k <= hi; k++) {
      let ref = 0
      for (let j = Math.max(0, k - maxBins); j <= Math.min(K - 1, k + maxBins); j++) ref = Math.max(ref, data[(t - lag) * K + j]!)
      const d = Math.log1p(gamma * data[t * K + k]!) - Math.log1p(gamma * ref)
      if (d > 0) sum += d
    }
    out[t] = sum / (hi - lo + 1)
  }
  return out
}
