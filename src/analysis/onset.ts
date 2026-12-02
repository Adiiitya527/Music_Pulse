import { binFrequency, frameCount, stftMagnitudes, type StftParams } from './stft.ts'

/**
 * Multi-band spectral-flux onset detection.
 *
 * Why several bands: in rock, distorted guitars put broadband energy everywhere, so the flux
 * summed over the whole spectrum is dominated by guitar strums and the drums get lost.
 * Splitting into bands where each drum dominates (kick → lows, snare crack/hats → highs)
 * gives each drum a curve of its own.
 *
 * Per frame t and bin k:
 *   L[t,k]  = log(1 + γ·|X[t,k]|)                  log compression
 *   d[t,k]  = max(0, L[t,k] − L[t−1,k])            half-wave rectified difference
 *   F_b[t]  = mean of d[t,k] over the bins k in band b
 *
 * Log compression makes the flux depend on *ratios* of magnitudes, not absolute level:
 * when γ|X| ≫ 1, L ≈ log γ + log|X|, so a step from |X| to 3|X| adds log 3 ≈ 1.1 whether
 * the song is quiet or loud. Without it, the flux would just follow loudness, and a loud
 * guitar's small wobbles would outweigh a quieter snare's attack.
 *
 * Normalisation (this differs slightly from the plan; see the docs for the reasoning):
 * using the *mean* over the band's bins instead of the sum is the normalisation. F_b is then
 * in "log units per bin", which doesn't depend on band width or song level, so one threshold
 * scale works for every band and every song. We deliberately do NOT z-score each band (subtract
 * mean, divide by std): z-scoring stretches a band with no onsets (steady noise) until its
 * random wiggles look like real peaks, which is exactly the sine-plus-noise false-onset case.
 *
 * Peak picking at frame t (all three must hold):
 *   1. local maximum:   F[t] = max F over [t − w, t + w]
 *   2. above threshold: F[t] ≥ λ·median(F over [t − m, t + m]) + δ_b
 *      The moving median follows the slowly changing "busy-ness" (a strummed guitar raises
 *      the baseline), so only peaks that stand out from their surroundings count. The median
 *      is used rather than the mean because the peaks themselves barely move it.
 *   3. minimum gap:     at least g seconds after the previous onset in this band.
 */

export type BandName = 'low' | 'mid' | 'high'

export interface BandSpec {
  name: BandName
  loHz: number
  hiHz: number
  /** δ: how far above the local median a peak must rise, in log-units per bin. */
  delta: number
  /**
   * Added to every onset time in this band. Log-compressed flux peaks slightly *before* the
   * attack reaches the frame centre, because the biggest log jump happens as the attack enters
   * the edge of the window. The kick band is later still, since a 60 Hz attack takes most of
   * a cycle (~10 ms) to build. Calibrated on synthetic clicks (tests/analysis/onset.test.ts).
   */
  timeOffsetSec: number
}

export interface OnsetParams {
  /**
   * γ in log(1 + γ·|X|), applied *after* level normalisation (see targetRms). The log regime
   * starts where γ·|X| ≈ 1, so γ = 300 puts it ~50 dB below a full-scale sine, i.e. ~30 dB below
   * the song's average level (targetRms). Rock sections differ by ~15–20 dB, so quiet verses still
   * sit in the log regime (flux depends on ratios, not level), while a noise floor more than 30 dB
   * down stays in the linear regime and is suppressed. (γ = 100 lost the snares in quiet verses.)
   */
  gamma: number
  /**
   * The signal is (virtually) scaled so its RMS equals this before log compression. Without
   * this, a quiet master would sit in the linear part of log(1 + x), where flux shrinks with
   * level, and its kicks would fall below δ. 0.1 = −20 dBFS RMS, a bit below a loud rock master.
   */
  targetRms: number
  bands: BandSpec[]
  /** λ: multiplier on the local median. */
  lambda: number
  medianHalfWindowSec: number
  maxHalfWindowSec: number
  minGapSec: number
}

export const DEFAULT_ONSET: OnsetParams = {
  gamma: 300,
  targetRms: 0.1,
  bands: [
    // The low band has only ~5 bins, so its mean flux is noisier (spread ∝ 1/√bins) and needs a bigger δ.
    { name: 'low', loHz: 40, hiHz: 150, delta: 0.5, timeOffsetSec: 0.0078 },
    { name: 'mid', loHz: 150, hiHz: 2500, delta: 0.2, timeOffsetSec: 0.0038 },
    { name: 'high', loHz: 5000, hiHz: 12000, delta: 0.2, timeOffsetSec: 0.0034 },
  ],
  lambda: 1.0,
  medianHalfWindowSec: 0.15,
  maxHalfWindowSec: 0.03,
  minGapSec: 0.05,
}

export interface BandOnsets {
  name: BandName
  loHz: number
  hiHz: number
  /** Onset-strength envelope F_b[t], one value per STFT frame. */
  flux: Float32Array
  /** Adaptive threshold λ·median + δ per frame, kept for the debug plot. */
  threshold: Float32Array
  /** Onset times in seconds, ascending. */
  times: Float32Array
  /** F[t] − threshold[t] at each onset: how clearly the onset stood out. */
  strengths: Float32Array
}

export interface OnsetResult {
  /** Seconds per frame (hop / sampleRate). Frame t is centred at t·frameDuration. */
  frameDuration: number
  numFrames: number
  bands: BandOnsets[]
}

/** First and last FFT bin (inclusive) whose centre frequency lies in [loHz, hiHz]. */
export function bandBins(loHz: number, hiHz: number, frameSize: number, sampleRate: number): [number, number] {
  const nyquistBin = frameSize / 2
  const lo = Math.max(1, Math.ceil((loHz * frameSize) / sampleRate))
  const hi = Math.min(nyquistBin, Math.floor((hiHz * frameSize) / sampleRate))
  if (hi < lo) {
    throw new RangeError(
      `Band ${loHz}–${hiHz} Hz contains no FFT bins (bin width ${binFrequency(1, frameSize, sampleRate).toFixed(1)} Hz)`,
    )
  }
  return [lo, hi]
}

const MAX_LEVEL_GAIN = 100 // +40 dB

/** Gain that brings the signal's RMS to `targetRms`, capped at MAX_LEVEL_GAIN. */
export function levelGain(signal: Float32Array, targetRms: number): number {
  let sumSq = 0
  for (let i = 0; i < signal.length; i++) sumSq += signal[i] * signal[i]
  const rms = Math.sqrt(sumSq / Math.max(1, signal.length))
  return rms > 0 ? Math.min(MAX_LEVEL_GAIN, targetRms / rms) : 1
}

/**
 * Edges of the coarse "timbre" bands used for section detection: 8 bands, log-spaced from
 * 40 Hz to 16 kHz (each about 1.1 octaves wide). Log spacing matches how we hear pitch: an
 * octave at the bottom matters as much as an octave at the top.
 */
export const ENERGY_BAND_EDGES_HZ = [40, 85, 179, 379, 800, 1693, 3580, 7570, 16000]

/**
 * A stored slice of the magnitude spectrogram: frames × bins (row-major), bins 0 … bins−1,
 * already scaled by the level-normalisation gain (so log(1 + γ·m) means the same as in the flux).
 */
export interface Spectrogram {
  data: Float32Array
  frames: number
  bins: number
  /** Seconds per frame (hop / sampleRate). */
  frameDuration: number
  /** Hz per bin (sampleRate / frameSize). */
  binHz: number
}

export interface FrameData {
  /** Per onset band: spectral flux F_b[t]. */
  flux: Float32Array[]
  /** Only when requested (keepSpectrumHz): magnitudes up to that frequency, for the instrument layers. */
  spectrum?: Spectrogram
  /**
   * Per energy band (ENERGY_BAND_EDGES_HZ): log10 of the mean power per bin, after level
   * normalisation. Used for section detection.
   */
  energy: Float32Array[]
}

/**
 * Computes everything we need per STFT frame in a single pass: onset-band flux and coarse band
 * energies. Streams the STFT, so memory is O(frames × bands) and not O(frames × bins).
 */
export function computeFrameData(
  signal: Float32Array,
  sampleRate: number,
  stftParams: StftParams,
  params: OnsetParams,
  onProgress?: (fraction: number) => void,
  keepSpectrumHz = 0,
): FrameData {
  const { frameSize, hopSize } = stftParams
  const numFrames = frameCount(signal.length, hopSize)
  const bins = frameSize / 2 + 1
  const keepBins = keepSpectrumHz > 0 ? Math.min(bins, Math.ceil((keepSpectrumHz * frameSize) / sampleRate) + 1) : 0
  const kept = keepBins ? new Float32Array(numFrames * keepBins) : null
  const ranges = params.bands.map((b) => bandBins(b.loHz, b.hiHz, frameSize, sampleRate))
  const flux = params.bands.map(() => new Float32Array(numFrames))
  // Energy bands above Nyquist (e.g. 7.5–16 kHz at a 22 kHz sample rate) are clipped by bandBins.
  const energyRanges: [number, number][] = []
  for (let i = 0; i + 1 < ENERGY_BAND_EDGES_HZ.length; i++) {
    const lo = ENERGY_BAND_EDGES_HZ[i]!
    if ((lo * frameSize) / sampleRate >= frameSize / 2) break
    energyRanges.push(bandBins(lo, ENERGY_BAND_EDGES_HZ[i + 1]!, frameSize, sampleRate))
  }
  const energy = energyRanges.map(() => new Float32Array(numFrames))
  const gain = levelGain(signal, params.targetRms)
  const gainSq = gain * gain
  const minBin = Math.min(...ranges.map((r) => r[0]))
  const maxBin = Math.max(...ranges.map((r) => r[1]))
  let prev = new Float32Array(bins)
  let cur = new Float32Array(bins)
  // Level normalisation folded into γ: log(1 + γ·|g·X|) = log(1 + (γ·g)·|X|), so we never
  // have to copy and scale the (possibly 50 MB) signal. Gain is capped so near-silence
  // isn't amplified into a noise festival.
  const gamma = params.gamma * gain

  // Frames t ≤ N/(2·hop) overlap the zero padding before the signal starts, so they look
  // artificially quiet. The rise out of that padding is an artefact, not an onset, so those
  // frames get zero flux.
  // Likewise at the end: frames reaching past the last sample see the signal stop abruptly,
  // and a waveform cut off mid-cycle is a broadband click. That is also an artefact.
  const firstValidFrame = Math.ceil(frameSize / (2 * hopSize)) + 1
  const lastValidFrame = Math.floor((signal.length - frameSize / 2) / hopSize)
  const progressEvery = Math.max(1, Math.floor(numFrames / 50))

  stftMagnitudes(signal, stftParams, (t, mag) => {
    // Only the bins inside some band are ever read, so only those need the (costly) log.
    for (let k = minBin; k <= maxBin; k++) cur[k] = Math.log1p(gamma * mag[k])
    if (t >= firstValidFrame && t <= lastValidFrame) {
      for (let b = 0; b < ranges.length; b++) {
        const [lo, hi] = ranges[b]!
        let sum = 0
        for (let k = lo; k <= hi; k++) {
          const d = cur[k] - prev[k]
          if (d > 0) sum += d
        }
        flux[b]![t] = sum / (hi - lo + 1)
      }
    }
    for (let e = 0; e < energyRanges.length; e++) {
      const [lo, hi] = energyRanges[e]!
      let p = 0
      for (let k = lo; k <= hi; k++) p += mag[k] * mag[k]
      // 1e-10 floor = −100 dB, so digital silence gives a finite value.
      energy[e]![t] = Math.log10(1e-10 + (gainSq * p) / (hi - lo + 1))
    }
    if (kept) {
      const base = t * keepBins
      for (let k = 0; k < keepBins; k++) kept[base + k] = mag[k] * gain
    }
    const tmp = prev
    prev = cur
    cur = tmp
    if (onProgress && t % progressEvery === 0) onProgress(t / numFrames)
  })
  onProgress?.(1)
  const out: FrameData = { flux, energy }
  if (kept) {
    out.spectrum = { data: kept, frames: numFrames, bins: keepBins, frameDuration: hopSize / sampleRate, binHz: sampleRate / frameSize }
  }
  return out
}

/** Just the onset-band flux (see computeFrameData). */
export function computeBandFlux(
  signal: Float32Array,
  sampleRate: number,
  stftParams: StftParams,
  params: OnsetParams,
  onProgress?: (fraction: number) => void,
): Float32Array[] {
  return computeFrameData(signal, sampleRate, stftParams, params, onProgress).flux
}

/** Moving median over [t − half, t + half] (clipped at the edges), λ-scaled plus δ. */
export function adaptiveThreshold(flux: Float32Array, halfWindow: number, lambda: number, delta: number): Float32Array {
  const n = flux.length
  const out = new Float32Array(n)
  const buf = new Float64Array(2 * halfWindow + 1)
  for (let t = 0; t < n; t++) {
    const lo = Math.max(0, t - halfWindow)
    const hi = Math.min(n - 1, t + halfWindow)
    const len = hi - lo + 1
    for (let i = 0; i < len; i++) buf[i] = flux[lo + i]
    out[t] = lambda * median(buf, len) + delta
  }
  return out
}

/** Median of the first `len` entries of `buf` (reorders them). Quickselect: O(len) on average. */
function median(buf: Float64Array, len: number): number {
  const mid = len >> 1
  const lower = quickselect(buf, 0, len - 1, mid)
  if (len % 2 === 1) return lower
  // Even length: average with the largest value below the median (all are now in [0, mid)).
  let below = -Infinity
  for (let i = 0; i < mid; i++) if (buf[i] > below) below = buf[i]
  return (lower + below) / 2
}

function quickselect(a: Float64Array, left: number, right: number, k: number): number {
  while (left < right) {
    const pivot = a[(left + right) >> 1]
    let i = left
    let j = right
    while (i <= j) {
      while (a[i] < pivot) i++
      while (a[j] > pivot) j--
      if (i <= j) {
        const tmp = a[i]
        a[i] = a[j]
        a[j] = tmp
        i++
        j--
      }
    }
    if (k <= j) right = j
    else if (k >= i) left = i
    else break
  }
  return a[k]
}

/** Returns indices of frames that pass the three peak-picking tests. */
export function pickPeaks(
  flux: Float32Array,
  threshold: Float32Array,
  maxHalfWindow: number,
  minGapFrames: number,
): number[] {
  const peaks: number[] = []
  let last = -Infinity
  const n = flux.length
  for (let t = 0; t < n; t++) {
    const v = flux[t]
    if (v < threshold[t] || v <= 0) continue
    if (t - last < minGapFrames) continue
    let isMax = true
    const lo = Math.max(0, t - maxHalfWindow)
    const hi = Math.min(n - 1, t + maxHalfWindow)
    for (let i = lo; i <= hi; i++) {
      // Strictly greater before t, ≥ after t: a flat-topped peak yields only its first frame.
      if (i < t ? flux[i] >= v : flux[i] > v) {
        isMax = false
        break
      }
    }
    if (!isMax) continue
    peaks.push(t)
    last = t
  }
  return peaks
}

/**
 * Sub-frame peak position by fitting a parabola through (t−1, t, t+1):
 *   offset = ½·(F[t−1] − F[t+1]) / (F[t−1] − 2F[t] + F[t+1]),  in (−½, ½) for a true local max.
 * Frames are 11.6 ms apart, which is audible as "flamming" against a click, so a better
 * estimate between frames is worth having.
 */
export function parabolicOffset(flux: Float32Array, t: number): number {
  if (t <= 0 || t >= flux.length - 1) return 0
  const a = flux[t - 1]
  const b = flux[t]
  const c = flux[t + 1]
  const denom = a - 2 * b + c
  if (denom >= 0) return 0 // not concave (flat or degenerate), so keep the frame centre
  return Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom))
}

/**
 * Threshold + peak picking for one band's flux. Separate from the flux computation so the
 * debug UI can re-run it instantly while you move a δ slider (no re-analysis needed).
 */
export function pickBandOnsets(
  flux: Float32Array,
  spec: BandSpec,
  params: OnsetParams,
  frameDuration: number,
): BandOnsets {
  const medianHalf = Math.max(1, Math.round(params.medianHalfWindowSec / frameDuration))
  const maxHalf = Math.max(1, Math.round(params.maxHalfWindowSec / frameDuration))
  const minGap = Math.max(1, Math.round(params.minGapSec / frameDuration))
  const threshold = adaptiveThreshold(flux, medianHalf, params.lambda, spec.delta)
  const peaks = pickPeaks(flux, threshold, maxHalf, minGap)
  const times = new Float32Array(peaks.length)
  const strengths = new Float32Array(peaks.length)
  peaks.forEach((t, i) => {
    times[i] = Math.max(0, (t + parabolicOffset(flux, t)) * frameDuration + spec.timeOffsetSec)
    strengths[i] = flux[t] - threshold[t]
  })
  return { name: spec.name, loHz: spec.loHz, hiHz: spec.hiHz, flux, threshold, times, strengths }
}

export function detectOnsets(
  signal: Float32Array,
  sampleRate: number,
  stftParams: StftParams,
  params: OnsetParams,
  onProgress?: (fraction: number) => void,
): OnsetResult {
  const frameDuration = stftParams.hopSize / sampleRate
  const fluxes = computeBandFlux(signal, sampleRate, stftParams, params, onProgress)
  const bands = params.bands.map((spec, b) => pickBandOnsets(fluxes[b]!, spec, params, frameDuration))
  return { frameDuration, numFrames: fluxes[0]?.length ?? 0, bands }
}
