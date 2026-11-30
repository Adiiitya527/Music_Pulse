import { FFT } from './fft.ts'

/**
 * Autocorrelation r[τ] = Σ_t x[t]·x[t+τ] for τ = 0 … maxLag, via the FFT.
 *
 * Why it works (Wiener–Khinchin): correlation in time is multiplication by the complex conjugate
 * in frequency, so
 *     r = IFFT( X · conj(X) ) = IFFT( |X|² ).
 * That's O(N log N) instead of the O(N·maxLag) direct sum.
 *
 * One catch: the FFT is *circular*, so it treats x as periodic, and the end of the signal
 * would wrap around and correlate with its start. Zero-padding to length ≥ N + maxLag means
 * every wrapped product hits a zero, so the circular result equals the linear one for lags ≤ maxLag.
 */
export function autocorrelation(x: Float32Array, maxLag: number): Float64Array {
  const n = x.length
  const lags = Math.min(maxLag, n - 1)
  let size = 1
  while (size < n + lags + 1) size <<= 1
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0; i < n; i++) re[i] = x[i]
  const fft = new FFT(size)
  fft.forward(re, im)
  for (let k = 0; k < size; k++) {
    re[k] = re[k] * re[k] + im[k] * im[k] // |X[k]|²
    im[k] = 0
  }
  fft.inverse(re, im)
  return re.slice(0, lags + 1)
}

/** Direct O(N·maxLag) autocorrelation, for testing. */
export function autocorrelationNaive(x: Float32Array, maxLag: number): Float64Array {
  const lags = Math.min(maxLag, x.length - 1)
  const out = new Float64Array(lags + 1)
  for (let tau = 0; tau <= lags; tau++) {
    let s = 0
    for (let t = 0; t + tau < x.length; t++) s += x[t] * x[t + tau]
    out[tau] = s
  }
  return out
}

/** r at a fractional lag, by linear interpolation (0 outside the computed range). */
export function sampleAt(r: Float64Array, lag: number): number {
  if (lag < 0 || lag > r.length - 1) return 0
  const i = Math.floor(lag)
  const f = lag - i
  return i + 1 < r.length ? r[i] * (1 - f) + r[i + 1] * f : r[i]
}
