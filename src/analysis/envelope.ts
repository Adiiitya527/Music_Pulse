/**
 * One onset-strength envelope for tempo and beat tracking, built from the band fluxes.
 *
 *   e[t] = Σ_b w_b · F_b[t]                 weighted sum of band fluxes
 *   h[t] = max(0, e[t] − mean of e over ±W)  remove the slowly varying level, keep only peaks
 *   O[t] = h[t] / rms(h)                     unit scale, so the beat tracker's α means the same for every song
 *
 * Mid gets a lower weight because in rock it's where distorted guitar lives: guitar flux is
 * rhythmic too, but less reliably on the beat than kick and snare.
 *
 * The local-mean subtraction matters for autocorrelation: without it, the envelope's average
 * (its DC level) correlates with itself at every lag and adds a big, featureless bump that
 * hides the periodic peaks we're looking for.
 */
export interface EnvelopeParams {
  /** Weights per onset band, in band order (low, mid, high). */
  weights: number[]
  /** Half-width of the moving mean that gets subtracted, in seconds. */
  meanHalfWindowSec: number
}

export const DEFAULT_ENVELOPE: EnvelopeParams = {
  weights: [1, 0.5, 1],
  meanHalfWindowSec: 0.5,
}

export function onsetEnvelope(fluxes: Float32Array[], frameDuration: number, params: EnvelopeParams): Float32Array {
  const n = fluxes[0]?.length ?? 0
  const e = new Float64Array(n)
  fluxes.forEach((f, b) => {
    const w = params.weights[b] ?? 1
    for (let t = 0; t < n; t++) e[t] += w * f[t]
  })

  // Moving mean with a running sum: O(n) regardless of window size.
  const half = Math.max(1, Math.round(params.meanHalfWindowSec / frameDuration))
  const prefix = new Float64Array(n + 1)
  for (let t = 0; t < n; t++) prefix[t + 1] = prefix[t] + e[t]
  const out = new Float32Array(n)
  let sumSq = 0
  for (let t = 0; t < n; t++) {
    const lo = Math.max(0, t - half)
    const hi = Math.min(n, t + half + 1)
    const mean = (prefix[hi] - prefix[lo]) / (hi - lo)
    const v = Math.max(0, e[t] - mean)
    out[t] = v
    sumSq += v * v
  }
  const rms = Math.sqrt(sumSq / Math.max(1, n))
  if (rms > 0) for (let t = 0; t < n; t++) out[t] /= rms
  return out
}
