import { parabolicOffset } from './onset.ts'

/**
 * Dynamic-programming beat tracker (Ellis 2007, "Beat Tracking by Dynamic Programming").
 *
 * We want beat times b_1 < b_2 < … that (a) land on strong onsets and (b) are spaced close to
 * the tempo period P. Score of a whole sequence:
 *
 *     Σ_i O(b_i)  −  α · Σ_i ( log((b_i − b_{i−1}) / P) )²
 *
 * The penalty is zero for a gap of exactly P, and symmetric in *ratio*: a gap of 2P costs the
 * same as P/2. α trades "follow the onsets" against "keep steady time".
 *
 * The best sequence ending at frame t only depends on the best sequence ending at its
 * predecessor, so it can be built up left to right (dynamic programming):
 *
 *     C(t) = O(t) + max( 0, max_{τ ∈ [t−2P, t−P/2]} [ C(τ) − α·(log((t−τ)/P))² ] )
 *
 * remembering the winning τ as back(t). (The max with 0 lets a chain start fresh anywhere.)
 * Then pick the best-scoring frame in the last period and follow back() to the start.
 * Cost: O(frames × P) ≈ 28k × 75 → about 2M steps for a 5-minute song.
 *
 * In a gap with no onsets (a drum break), O ≈ 0 there, so the cheapest path just keeps
 * stepping by ≈ P. That's how the tracker "fills in" beats nobody played.
 */
export interface BeatParams {
  /** α, the tightness: higher = steadier tempo, lower = follows onsets more freely. */
  tightness: number
  /** Beats at the very start/end weaker than this × RMS beat strength are trimmed (silence). */
  trimRatio: number
  /**
   * Added to every beat time. Like band onsets, the envelope peaks slightly before the attack
   * reaches the frame centre (see BandSpec.timeOffsetSec). Calibrated on synthetic drum loops.
   */
  timeOffsetSec: number
}

export const DEFAULT_BEATS: BeatParams = {
  tightness: 100,
  trimRatio: 0.5,
  timeOffsetSec: 0.0015,
}

export interface BeatResult {
  /** Beat times in seconds, ascending. */
  times: Float32Array
  /** Tempo refined from the tracked beats (more precise than the autocorrelation estimate). */
  bpm: number
}

export function trackBeats(
  envelope: Float32Array,
  frameDuration: number,
  periodFrames: number,
  params: BeatParams,
): BeatResult {
  const n = envelope.length
  const P = periodFrames
  const minGap = Math.max(1, Math.round(P / 2))
  const maxGap = Math.max(minGap, Math.round(2 * P))
  const fallbackBpm = 60 / (P * frameDuration)
  if (n === 0 || !(P > 0)) return { times: new Float32Array(0), bpm: fallbackBpm }

  // Penalty for each possible gap, computed once.
  const penalty = new Float64Array(maxGap + 1)
  for (let d = minGap; d <= maxGap; d++) penalty[d] = params.tightness * Math.log(d / P) ** 2

  const C = new Float64Array(n)
  const back = new Int32Array(n).fill(-1)
  for (let t = 0; t < n; t++) {
    let best = 0
    let arg = -1
    const lo = Math.max(0, t - maxGap)
    const hi = t - minGap
    for (let tau = lo; tau <= hi; tau++) {
      const s = C[tau] - penalty[t - tau]
      if (s > best) {
        best = s
        arg = tau
      }
    }
    C[t] = envelope[t] + best
    back[t] = arg
  }

  // End point: best cumulative score within the final period.
  let end = n - 1
  for (let t = Math.max(0, n - Math.ceil(P)); t < n; t++) if (C[t] > C[end]) end = t
  const frames: number[] = []
  for (let t = end; t >= 0; t = back[t]) frames.push(t)
  frames.reverse()

  const trimmed = trimSilentEnds(frames, envelope, params.trimRatio)
  const times = new Float32Array(trimmed.length)
  trimmed.forEach((f, i) => {
    times[i] = Math.max(0, (f + parabolicOffset(envelope, f)) * frameDuration + params.timeOffsetSec)
  })
  return { times, bpm: refineBpm(times, P * frameDuration) ?? fallbackBpm }
}

/**
 * The DP happily continues at tempo through a silent intro/outro (nothing there to say
 * otherwise). Drop leading/trailing beats whose local onset strength is weak.
 */
function trimSilentEnds(frames: number[], envelope: Float32Array, ratio: number): number[] {
  if (frames.length === 0) return frames
  const strength = frames.map((f) => {
    let m = 0
    for (let i = Math.max(0, f - 2); i <= Math.min(envelope.length - 1, f + 2); i++) m = Math.max(m, envelope[i])
    return m
  })
  const rms = Math.sqrt(strength.reduce((a, s) => a + s * s, 0) / strength.length)
  const thr = ratio * rms
  let a = 0
  let b = frames.length - 1
  while (a <= b && strength[a]! < thr) a++
  while (b >= a && strength[b]! < thr) b--
  return frames.slice(a, b + 1)
}

/**
 * Least-squares fit of beat time against beat number: time ≈ t0 + k·period. Hundreds of beats
 * pin the period down far better than any single autocorrelation lag. Each gap counts as
 * round(gap / period) beats, so a skipped beat doesn't corrupt the fit.
 * Returns BPM, or null if there are too few beats.
 */
export function refineBpm(times: Float32Array, approxPeriodSec: number): number | null {
  if (times.length < 8) return null
  const k = new Float64Array(times.length)
  for (let i = 1; i < times.length; i++) {
    k[i] = k[i - 1] + Math.max(1, Math.round((times[i] - times[i - 1]) / approxPeriodSec))
  }
  const n = times.length
  let sk = 0
  let st = 0
  for (let i = 0; i < n; i++) {
    sk += k[i]
    st += times[i]
  }
  const mk = sk / n
  const mt = st / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (k[i] - mk) * (times[i] - mt)
    den += (k[i] - mk) ** 2
  }
  return den > 0 ? 60 / (num / den) : null
}
