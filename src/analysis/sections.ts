/**
 * Section boundaries (verse → chorus …) from a self-similarity matrix.
 *
 * 1. Segments: one per beat (or fixed 0.5 s windows if beat tracking found too few beats).
 *    Measuring per beat makes the features line up with the music, so 4 beats are 4 "cells"
 *    whatever the tempo.
 * 2. Features per segment: mean log-energy in 8 log-spaced bands (a coarse timbre: how bassy,
 *    how bright, how loud) plus mean onset strength (how busy). Each feature is then
 *    z-scored across the song, so all count equally, and smoothed over ±2 segments, so the
 *    kick-beat/snare-beat alternation within a bar doesn't look like constant change.
 * 3. Self-similarity matrix: S[i][j] = cosine similarity of segments i and j. A section is
 *    a block of high similarity on the diagonal; a repeated chorus shows up as an off-diagonal block.
 * 4. Novelty (Foote 2000): slide a checkerboard kernel along the diagonal,
 *        K(i, j) = sgn(i)·sgn(j)·g(i)·g(j),   i, j ∈ [−h, h),   g = Gaussian taper
 *    "within the past" and "within the future" count +, "past vs future" counts −. The sum
 *    Σ K·S is large exactly where the past is self-similar, the future is self-similar, and the
 *    two differ: a boundary.
 * 5. Boundaries: greedily take the highest novelty peaks, keeping sections ≥ minSectionSec.
 * 6. Per section: loudness, busy-ness, an A/B/C label (sections with similar mean features
 *    share a letter), and an energy score = z-score of loudness across sections. High-energy
 *    sections are chorus candidates (ship mode). Busy-ness (density) is reported but not used for
 *    energy: onset flux is level-independent by design, so a quiet verse can look as "busy" as a
 *    loud chorus. Loudness is the reliable cue.
 *
 * The fallback the plan mentioned (plain energy change) comes for free: if the timbre barely
 * changes, novelty stays under the absolute threshold and the song is one section.
 */
export interface SectionParams {
  /** Half-width h of the checkerboard kernel, in seconds. */
  kernelHalfSec: number
  minSectionSec: number
  /** Novelty peaks below this (in units of a perfect block change = 1) are ignored. */
  minNovelty: number
  /** Feature smoothing half-width, in segments. */
  smoothSegments: number
  /** Two sections get the same label if their mean feature vectors' cosine similarity exceeds this. */
  labelSimilarity: number
  /** Sections whose loudness z-score exceeds this are flagged high-energy. */
  highEnergyZ: number
  /** Also return the self-similarity matrix (for figures and debugging; off in the app). */
  keepMatrix?: boolean
}

export const DEFAULT_SECTIONS: SectionParams = {
  kernelHalfSec: 6,
  minSectionSec: 8,
  minNovelty: 0.3,
  smoothSegments: 2,
  labelSimilarity: 0.8,
  highEnergyZ: 0.5,
}

export interface Section {
  start: number
  end: number
  /** Letter label: sections with the same letter sound alike. */
  label: string
  /** Mean loudness relative to the song's mean, in dB. */
  loudnessDb: number
  /** Mean onset strength (busy-ness), in envelope units. */
  density: number
  /** z-score of loudness across sections. */
  energy: number
  highEnergy: boolean
}

export interface SectionResult {
  sections: Section[]
  /** Segment start times (s) and their novelty, for the debug plot. */
  segmentTimes: Float32Array
  novelty: Float32Array
  /** Only with params.keepMatrix: the B×B cosine similarity matrix, row-major. */
  matrix?: { size: number; values: Float64Array }
}

export function detectSections(
  energy: Float32Array[],
  envelope: Float32Array,
  beatTimes: Float32Array,
  frameDuration: number,
  duration: number,
  params: SectionParams,
): SectionResult {
  // 1. Segment boundaries (in seconds).
  let bounds: number[]
  if (beatTimes.length >= 16) {
    bounds = [0, ...Array.from(beatTimes).filter((t) => t > 0.05 && t < duration - 0.05), duration]
  } else {
    bounds = []
    for (let t = 0; t < duration; t += 0.5) bounds.push(t)
    bounds.push(duration)
  }
  const B = bounds.length - 1
  if (B < 4) return single(duration, envelope, frameDuration)

  // 2. Features: per segment, mean of each energy band and of the envelope.
  const dims = energy.length + 1
  const raw: Float64Array[] = []
  const loud = new Float64Array(B)
  const dens = new Float64Array(B)
  for (let s = 0; s < B; s++) {
    const f0 = Math.max(0, Math.round(bounds[s]! / frameDuration))
    const f1 = Math.max(f0 + 1, Math.min(envelope.length, Math.round(bounds[s + 1]! / frameDuration)))
    const v = new Float64Array(dims)
    let power = 0
    for (let f = f0; f < f1; f++) {
      let p = 0
      for (let e = 0; e < energy.length; e++) {
        v[e] += energy[e]![f]
        p += 10 ** energy[e]![f]
      }
      power += p
      v[dims - 1] += envelope[f]
    }
    const len = f1 - f0
    for (let d = 0; d < dims; d++) v[d] /= len
    raw.push(v)
    loud[s] = 10 * Math.log10(1e-12 + power / len)
    dens[s] = v[dims - 1]!
  }

  // z-score each dimension, then smooth over neighbouring segments.
  const z = zscoreColumns(raw)
  const feats = smoothRows(z, params.smoothSegments)

  // 3. Self-similarity matrix (cosine).
  const S = cosineSimilarityMatrix(feats)

  // 4. Foote novelty with a Gaussian-tapered checkerboard kernel.
  const segDur = duration / B
  const h = Math.max(2, Math.round(params.kernelHalfSec / segDur))
  const taper = new Float64Array(2 * h)
  for (let k = -h; k < h; k++) taper[k + h] = Math.exp(-0.5 * ((k + 0.5) / (h / 2)) ** 2)
  const novelty = new Float32Array(B)
  for (let n = 0; n < B; n++) {
    let sum = 0
    let weight = 0
    for (let i = -h; i < h; i++) {
      const a = n + i
      if (a < 0 || a >= B) continue
      for (let j = -h; j < h; j++) {
        const b = n + j
        if (b < 0 || b >= B) continue
        const k = taper[i + h]! * taper[j + h]!
        const sign = (i < 0) === (j < 0) ? 1 : -1
        sum += sign * k * S[a * B + b]!
        weight += k
      }
    }
    // Normalised so a perfect change (S = +1 within, −1 across) scores 1. Near the song's
    // edges the kernel is cut off; at n = 0 there is no past at all, so novelty is 0.
    novelty[n] = n > 0 && weight > 0 ? sum / weight : 0
  }

  // 5. Greedy peak picking: strongest first, enforce minimum section length.
  const segStart = (s: number) => bounds[s]!
  const order = Array.from({ length: B }, (_, i) => i).sort((a, b) => novelty[b]! - novelty[a]!)
  const chosen: number[] = []
  for (const s of order) {
    if (novelty[s]! < params.minNovelty) break
    const t = segStart(s)
    if (t < params.minSectionSec || duration - t < params.minSectionSec) continue
    if (chosen.every((c) => Math.abs(segStart(c) - t) >= params.minSectionSec)) chosen.push(s)
  }
  chosen.sort((a, b) => a - b)
  const edges = [0, ...chosen, B]

  // 6. Describe each section.
  const songLoud = 10 * Math.log10(mean(Array.from(loud, (l) => 10 ** (l / 10))) || 1e-12)
  const secs = edges.slice(0, -1).map((a, i) => {
    const b = edges[i + 1]!
    const centroid = new Float64Array(dims)
    let l = 0
    let d = 0
    for (let s = a; s < b; s++) {
      for (let k = 0; k < dims; k++) centroid[k] += z[s]![k]! / (b - a)
      l += 10 ** (loud[s]! / 10) / (b - a)
      d += dens[s]! / (b - a)
    }
    return { start: segStart(a), end: i + 1 === edges.length - 1 ? duration : segStart(b), centroid, loudnessDb: 10 * Math.log10(l || 1e-12) - songLoud, density: d }
  })

  const zl = zscore(secs.map((s) => s.loudnessDb))
  const reps: { label: string; centroid: Float64Array }[] = []
  const sections: Section[] = secs.map((s, i) => {
    let label = reps.find((r) => cosine(r.centroid, s.centroid) >= params.labelSimilarity)?.label
    if (!label) {
      label = String.fromCharCode(65 + reps.length)
      reps.push({ label, centroid: s.centroid })
    }
    const e = zl[i]!
    return {
      start: s.start,
      end: s.end,
      label,
      loudnessDb: s.loudnessDb,
      density: s.density,
      energy: e,
      highEnergy: secs.length > 1 && e > params.highEnergyZ,
    }
  })

  const result: SectionResult = { sections, segmentTimes: Float32Array.from(bounds.slice(0, -1)), novelty }
  if (params.keepMatrix) result.matrix = { size: B, values: S }
  return result
}

/** S[i][j] = cosine similarity of feature rows i and j (row-major B×B). */
export function cosineSimilarityMatrix(feats: Float64Array[]): Float64Array {
  const B = feats.length
  const dims = feats[0]?.length ?? 0
  const norms = feats.map((v) => Math.hypot(...v) || 1)
  const S = new Float64Array(B * B)
  for (let i = 0; i < B; i++) {
    for (let j = i; j < B; j++) {
      let dot = 0
      for (let d = 0; d < dims; d++) dot += feats[i]![d]! * feats[j]![d]!
      const c = dot / (norms[i]! * norms[j]!)
      S[i * B + j] = c
      S[j * B + i] = c
    }
  }
  return S
}

function single(duration: number, envelope: Float32Array, frameDuration: number): SectionResult {
  const n = Math.min(envelope.length, Math.round(duration / frameDuration))
  let d = 0
  for (let i = 0; i < n; i++) d += envelope[i]
  return {
    sections: [{ start: 0, end: duration, label: 'A', loudnessDb: 0, density: n ? d / n : 0, energy: 0, highEnergy: false }],
    segmentTimes: new Float32Array(0),
    novelty: new Float32Array(0),
  }
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
}

function zscore(xs: number[]): number[] {
  const m = mean(xs)
  const sd = Math.sqrt(mean(xs.map((x) => (x - m) ** 2)))
  return xs.map((x) => (sd > 1e-9 ? (x - m) / sd : 0))
}

function zscoreColumns(rows: Float64Array[]): Float64Array[] {
  const dims = rows[0]?.length ?? 0
  const out = rows.map(() => new Float64Array(dims))
  for (let d = 0; d < dims; d++) {
    const col = zscore(rows.map((r) => r[d]!))
    col.forEach((v, i) => (out[i]![d] = v))
  }
  return out
}

function smoothRows(rows: Float64Array[], half: number): Float64Array[] {
  const n = rows.length
  const dims = rows[0]?.length ?? 0
  return rows.map((_, i) => {
    const v = new Float64Array(dims)
    const lo = Math.max(0, i - half)
    const hi = Math.min(n - 1, i + half)
    for (let k = lo; k <= hi; k++) for (let d = 0; d < dims; d++) v[d] += rows[k]![d]! / (hi - lo + 1)
    return v
  })
}

function cosine(a: Float64Array, b: Float64Array): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}
