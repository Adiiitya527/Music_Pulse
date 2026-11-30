/** Synthetic test signals. Everything is seeded so tests are deterministic. */

/** Small, fast, seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Standard normal samples via Box–Muller. */
export function gaussian(rand: () => number): () => number {
  return () => {
    const u = 1 - rand() // (0, 1] so log(u) is finite
    const v = rand()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
}

export function sine(durationSec: number, sampleRate: number, freq: number, amp = 1): Float32Array {
  const out = new Float32Array(Math.round(durationSec * sampleRate))
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate)
  return out
}

/** Adds white Gaussian noise of standard deviation `sigma`, in place. */
export function addNoise(signal: Float32Array, sigma: number, seed: number): Float32Array {
  const g = gaussian(mulberry32(seed))
  for (let i = 0; i < signal.length; i++) signal[i] += sigma * g()
  return signal
}

/**
 * A drum-like click track: at each beat, a decaying 60 Hz "kick" tone plus a short
 * decaying white-noise burst (broadband, like a snare/hat transient). Every band
 * therefore sees a sharp onset exactly at the beat time.
 */
export function clickTrack(opts: {
  bpm: number
  durationSec: number
  sampleRate: number
  offsetSec?: number
  seed?: number
}): { signal: Float32Array; clickTimes: number[] } {
  const { bpm, durationSec, sampleRate, offsetSec = 0.5, seed = 1 } = opts
  const signal = new Float32Array(Math.round(durationSec * sampleRate))
  const g = gaussian(mulberry32(seed))
  const period = 60 / bpm
  const clickTimes: number[] = []
  const len = Math.round(0.15 * sampleRate)
  for (let t = offsetSec; t < durationSec - 0.2; t += period) {
    clickTimes.push(t)
    const start = Math.round(t * sampleRate)
    for (let i = 0; i < len && start + i < signal.length; i++) {
      const s = i / sampleRate
      const kick = 0.6 * Math.exp(-s / 0.05) * Math.sin(2 * Math.PI * 60 * s)
      const noise = 0.5 * Math.exp(-s / 0.03) * g()
      signal[start + i] += kick + noise
    }
  }
  return { signal, clickTimes }
}
