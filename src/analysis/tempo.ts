import { autocorrelation, sampleAt } from './autocorr.ts'

/**
 * Global tempo from the autocorrelation of the onset envelope.
 *
 * 1. r[τ] = autocorrelation of the envelope, normalised so r[0] = 1. A beat every P frames
 *    gives peaks at τ = P, 2P, 3P, …
 *
 * 2. Harmonic score for a candidate tempo with period τ (in frames, can be fractional):
 *        S(τ) = (1/H) Σ_{k=1..H} r(k·τ)
 *    using r at fractional lags (linear interpolation). Why sum the multiples: one frame is
 *    ~11 ms, so at 150 BPM (τ ≈ 37.5 frames) a single peak only pins the tempo down to about
 *    ±2 BPM. The 4th multiple sits at 4τ ≈ 150 frames, where one frame is a 0.7% error,
 *    so summing the multiples gives roughly 4× finer resolution.
 *
 * 3. Prior: a period that is a multiple of the true one (2P, 3P…) also lines up with every
 *    multiple, so S alone can't tell 60 BPM from 120. A log-Gaussian prior centred on 120 BPM,
 *        w(bpm) = exp(−½ · (log2(bpm / 120) / σ)²),   σ in octaves,
 *    breaks the tie toward musically plausible tempi. It's log-scaled because "twice as fast"
 *    should cost the same at any tempo.
 *
 * 4. Half/double handling (explicit, since it's the classic failure). Two facts drive the rule:
 *    - At double the true tempo, only every other harmonic lands on a hit, so
 *      S(2·bpm) ≈ 0.5·S(bpm) is the baseline with *no* evidence for the faster pulse.
 *    - In real drum patterns S is biased toward the *slower* octave: lag 2τ compares kick with
 *      kick (very similar), while lag τ compares kick with snare. So a true 175 BPM loop often
 *      wins at 87.5, with S(175)/S(87.5) ≈ 0.9; a true 90 BPM loop with 8th-note hats has
 *      S(180)/S(90) ≈ 0.5–0.8 (log compression makes quiet hats nearly as strong as kicks).
 *      Measured gap: ≤ 0.77 for true-tempo loops with hats, ≥ 0.92 for true-175 loops → 0.85.
 *    Rule, with the preferred (rock) range [lo, hi] and 5% tolerance at its edges:
 *      a) winner above hi           → halve it (the half-tempo always has full support)
 *      b) S(2x)/S(x) ≥ foldUpRatio, and 2x still ≤ hi → double it (strong faster pulse)
 *      c) winner below lo, S(2x)/S(x) ≥ 0.5           → double it (too slow for rock)
 *      d) otherwise keep the winner.
 */
export interface TempoParams {
  minBpm: number
  maxBpm: number
  priorCenterBpm: number
  priorOctaves: number
  harmonics: number
  gridStepBpm: number
  preferredLoBpm: number
  preferredHiBpm: number
  /** Ratio S(2x)/S(x) above which the faster octave counts as clearly present. */
  foldUpRatio: number
}

export const DEFAULT_TEMPO: TempoParams = {
  minBpm: 40,
  maxBpm: 240,
  priorCenterBpm: 120,
  priorOctaves: 1,
  harmonics: 4,
  gridStepBpm: 0.05,
  preferredLoBpm: 90,
  preferredHiBpm: 180,
  foldUpRatio: 0.85,
}

export interface TempoCandidate {
  bpm: number
  /** Raw harmonic score S (no prior), in units of r[0]. */
  score: number
}

export interface TempoResult {
  bpm: number
  /** Beat period in envelope frames (fractional). */
  periodFrames: number
  /** The winner before folding and its half/double alternatives, for the debug display. */
  candidates: TempoCandidate[]
  /** Whether the half/double rule changed the prior-weighted winner. */
  folded: boolean
}

export function estimateTempo(envelope: Float32Array, frameDuration: number, params: TempoParams): TempoResult {
  const fr = 1 / frameDuration // frames per second
  const maxLag = Math.ceil((60 / params.minBpm) * fr * params.harmonics) + 2
  const r = autocorrelation(envelope, maxLag)
  const r0 = r[0] || 1
  for (let i = 0; i < r.length; i++) r[i] /= r0

  const score = (bpm: number) => {
    const tau = (60 / bpm) * fr
    let s = 0
    for (let k = 1; k <= params.harmonics; k++) s += sampleAt(r, k * tau)
    return s / params.harmonics
  }
  const prior = (bpm: number) => Math.exp(-0.5 * (Math.log2(bpm / params.priorCenterBpm) / params.priorOctaves) ** 2)

  let best = params.minBpm
  let bestWeighted = -Infinity
  const steps = Math.round((params.maxBpm - params.minBpm) / params.gridStepBpm)
  for (let i = 0; i <= steps; i++) {
    const bpm = params.minBpm + i * params.gridStepBpm
    const w = score(bpm) * prior(bpm)
    if (w > bestWeighted) {
      bestWeighted = w
      best = bpm
    }
  }

  // Polish on a 10× finer grid around the winner.
  let polished = best
  let polishedScore = score(best) * prior(best)
  for (let d = -params.gridStepBpm; d <= params.gridStepBpm; d += params.gridStepBpm / 10) {
    const bpm = best + d
    const w = score(bpm) * prior(bpm)
    if (w > polishedScore) {
      polishedScore = w
      polished = bpm
    }
  }
  best = polished

  const candidates: TempoCandidate[] = [best / 2, best, best * 2].map((bpm) => ({ bpm, score: score(bpm) }))
  const upRatio = candidates[2]!.score / Math.max(1e-9, candidates[1]!.score)
  const lo = params.preferredLoBpm * 0.95
  const hi = params.preferredHiBpm * 1.05
  let chosen = best
  if (best > hi) chosen = best / 2
  else if (best * 2 <= hi && upRatio >= params.foldUpRatio) chosen = best * 2
  else if (best < lo && upRatio >= 0.5) chosen = best * 2

  return { bpm: chosen, periodFrames: (60 / chosen) * fr, candidates, folded: chosen !== best }
}
