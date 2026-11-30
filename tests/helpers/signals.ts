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

/** Adds one drum hit at `t` seconds into `signal`, in place. */
function addHit(
  signal: Float32Array,
  sampleRate: number,
  t: number,
  kind: 'kick' | 'snare' | 'hat',
  amp: number,
  g: () => number,
): void {
  const start = Math.round(t * sampleRate)
  const len = Math.round((kind === 'hat' ? 0.05 : 0.2) * sampleRate)
  for (let i = 0; i < len && start + i < signal.length; i++) {
    if (start + i < 0) continue
    const s = i / sampleRate
    let v: number
    if (kind === 'kick') {
      // Pitch drops from ~120 Hz to ~50 Hz, like a real kick.
      const phase = 2 * Math.PI * (50 * s + 70 * 0.03 * (1 - Math.exp(-s / 0.03)))
      v = Math.exp(-s / 0.08) * Math.sin(phase) + 0.3 * Math.exp(-s / 0.004) * g()
    } else if (kind === 'snare') {
      v = 0.6 * Math.exp(-s / 0.06) * g() + 0.4 * Math.exp(-s / 0.05) * Math.sin(2 * Math.PI * 190 * s)
    } else {
      // Crude high-pass: difference of white noise, so most energy sits up high.
      v = Math.exp(-s / 0.012) * (g() - g()) * 0.5
    }
    signal[start + i] += amp * v
  }
}

/**
 * A rock-ish drum loop: kick on beats 1 and 3, snare on 2 and 4, optional hats on 8th notes.
 * `jitterSec` humanises every hit by a uniform random offset in ±jitter, and `dropout` removes
 * that fraction of hits at random (to test that beat tracking fills gaps).
 * `beatTimes` are the true quarter-note times, unaffected by jitter or dropouts.
 */
export function drumLoop(opts: {
  bpm: number
  durationSec: number
  sampleRate: number
  offsetSec?: number
  hats?: boolean
  jitterSec?: number
  dropout?: number
  amp?: number
  seed?: number
}): { signal: Float32Array; beatTimes: number[] } {
  const { bpm, durationSec, sampleRate, offsetSec = 0.4, hats = false, jitterSec = 0, dropout = 0, amp = 0.5 } = opts
  const rand = mulberry32(opts.seed ?? 1)
  const g = gaussian(mulberry32((opts.seed ?? 1) + 1000))
  const signal = new Float32Array(Math.round(durationSec * sampleRate))
  const period = 60 / bpm
  const beatTimes: number[] = []
  const jitter = () => (rand() * 2 - 1) * jitterSec
  for (let i = 0; offsetSec + i * period < durationSec - 0.3; i++) {
    const t = offsetSec + i * period
    beatTimes.push(t)
    if (rand() >= dropout) addHit(signal, sampleRate, t + jitter(), i % 2 === 0 ? 'kick' : 'snare', amp, g)
    if (hats) {
      addHit(signal, sampleRate, t + jitter(), 'hat', amp * 0.35, g)
      addHit(signal, sampleRate, t + period / 2 + jitter(), 'hat', amp * 0.35, g)
    }
  }
  return { signal, beatTimes }
}

/** Mixes `b` into `a` starting at sample `at`, scaled by `gain`, in place. */
export function mixInto(a: Float32Array, b: Float32Array, at = 0, gain = 1): Float32Array {
  for (let i = 0; i < b.length && at + i < a.length; i++) a[at + i] += gain * b[i]
  return a
}

/** A crude "distorted guitar": hard-clipped sawtooth chord, rich in harmonics across the mids. */
export function powerChord(durationSec: number, sampleRate: number, rootHz: number, amp: number): Float32Array {
  const out = new Float32Array(Math.round(durationSec * sampleRate))
  for (let i = 0; i < out.length; i++) {
    const t = i / sampleRate
    const saw = (f: number) => 2 * ((t * f) % 1) - 1
    const x = 3 * (saw(rootHz) + saw(rootHz * 1.5) + 0.5 * saw(rootHz * 2))
    out[i] = amp * Math.tanh(x)
  }
  return out
}

/**
 * A synthetic song built from parts at one tempo. 'verse': soft drums + clean low pad.
 * 'chorus': loud drums with hats + distorted chord. Returns the true part boundaries.
 */
export function syntheticSong(opts: {
  parts: ('verse' | 'chorus')[]
  partSec: number
  bpm: number
  sampleRate: number
  seed?: number
}): { signal: Float32Array; boundaries: number[]; beatTimes: number[] } {
  const { parts, partSec, bpm, sampleRate } = opts
  const total = parts.length * partSec
  const signal = new Float32Array(Math.round(total * sampleRate))
  const period = 60 / bpm
  // One beat grid for the whole song, so part changes don't shift the tempo phase.
  const { beatTimes } = drumLoop({ bpm, durationSec: total, sampleRate, offsetSec: 0.4 })
  parts.forEach((kind, p) => {
    const start = p * partSec
    const firstBeat = Math.ceil((start - 0.4) / period - 1e-9)
    const offset = 0.4 + firstBeat * period - start
    const drums = drumLoop({
      bpm,
      durationSec: partSec + 0.3,
      sampleRate,
      offsetSec: offset,
      hats: kind === 'chorus',
      amp: kind === 'chorus' ? 0.5 : 0.18,
      seed: (opts.seed ?? 1) + p,
    }).signal
    mixInto(signal, drums, Math.round(start * sampleRate))
    const pad = kind === 'chorus' ? powerChord(partSec, sampleRate, 82.4, 0.25) : sine(partSec, sampleRate, 220, 0.05)
    mixInto(signal, pad, Math.round(start * sampleRate))
  })
  const boundaries = parts.map((_, p) => p * partSec).slice(1)
  return { signal, boundaries, beatTimes }
}
