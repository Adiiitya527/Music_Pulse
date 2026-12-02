/**
 * Integer-factor downsampling with an anti-aliasing low-pass filter.
 *
 * Keeping every D-th sample alone would fold everything above the new Nyquist frequency
 * (sr / 2D) back down into the kept band: a 4 kHz guitar harmonic would turn up as a fake
 * 2 kHz tone. So we low-pass first, with a windowed-sinc FIR:
 *
 *     h[n] = 2fc · sinc(2fc·(n − M/2)) · Hann[n],   fc = cutoff / sr   (normalised so Σh = 1)
 *
 * and because we only keep every D-th output, only those outputs are computed (the polyphase
 * idea): the cost is (N / D) × taps instead of N × taps.
 */
export function decimate(x: Float32Array, factor: number, cutoffFraction = 0.8, taps = 63): Float32Array {
  if (factor <= 1) return x.slice()
  // Cutoff just below the new Nyquist (0.5 / factor of the old rate).
  const fc = (0.5 / factor) * cutoffFraction
  const M = taps - 1
  const h = new Float64Array(taps)
  let sum = 0
  for (let n = 0; n < taps; n++) {
    const m = n - M / 2
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m)
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / M)
    h[n] = sinc * w
    sum += h[n]!
  }
  for (let n = 0; n < taps; n++) h[n] = h[n]! / sum

  const out = new Float32Array(Math.floor(x.length / factor))
  const half = M / 2
  for (let i = 0; i < out.length; i++) {
    const c = i * factor // centre sample (zero-phase: filter centred on it)
    let acc = 0
    const n0 = Math.max(0, half - c)
    const n1 = Math.min(taps - 1, x.length - 1 - c + half)
    for (let n = n0; n <= n1; n++) acc += h[n]! * x[c - half + n]!
    out[i] = acc
  }
  return out
}
