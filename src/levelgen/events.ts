import type { InstrumentLayers } from '../analysis/instruments.ts'
import type { Section } from '../analysis/sections.ts'

/**
 * What the generator needs from the analysis. Kept small and plain so it can be posted to a
 * worker for a re-roll without re-analysing.
 */
export interface GenInput {
  duration: number
  bpm: number
  beats: Float32Array
  bands: { name: string; times: Float32Array; strengths: Float32Array }[]
  sections: Section[]
  /** Bass/guitar/vocal layers (absent for inputs built by hand, e.g. in tests). */
  instruments?: InstrumentLayers
  /** Seconds per analysis frame, for the per-frame instrument data. */
  frameDuration?: number
}

export type HitKind = 'kick' | 'snare'

/** A drum hit snapped to the rhythmic grid: a candidate moment for a jump. */
export interface Hit {
  /** Grid time (beat or half-beat), seconds. */
  time: number
  kind: HitKind
  /** Normalised strength: 1 ≈ a typical hit in its band, higher = stands out more. */
  strength: number
  onBeat: boolean
  /** Index into GenInput.sections. */
  section: number
}

export interface HitParams {
  /** An onset this close to a grid point (beat or half-beat) is snapped onto it. */
  snapSec: number
}

export const DEFAULT_HITS: HitParams = { snapSec: 0.06 }

/**
 * Turns band onsets into grid-aligned hits.
 *
 * Grid: every beat plus the midpoint between consecutive beats (8th notes). Onsets off the grid
 * (fills, flams, guitar noise) are not candidates for jumps; they can still become decorations.
 * Snapping to the beat tracker's grid rather than using raw onset times gives cleaner timing:
 * single onsets wobble by a few ms, while the beat grid is fitted across hundreds of hits.
 *
 * Kind: low band → kick; mid/high → snare (mid/high also catch hats, but on-grid hats are
 * rhythmic hits too, which is what we want).
 *
 * Strength: each band's onset strengths are divided by that band's median, so "1" means "a
 * typical hit for this band" and bands are comparable. Several onsets on one grid point merge
 * into one hit (kick wins over snare when both are present: the kick is the main pulse).
 */
export function extractHits(input: GenInput, params: HitParams = DEFAULT_HITS): Hit[] {
  const grid: { time: number; onBeat: boolean }[] = []
  const beats = input.beats
  for (let i = 0; i < beats.length; i++) {
    grid.push({ time: beats[i]!, onBeat: true })
    if (i + 1 < beats.length) grid.push({ time: (beats[i]! + beats[i + 1]!) / 2, onBeat: false })
  }
  if (grid.length === 0) return []

  const merged = new Map<number, Hit>()
  for (const band of input.bands) {
    const kind: HitKind = band.name === 'low' ? 'kick' : 'snare'
    const med = median(band.strengths) || 1
    for (let i = 0; i < band.times.length; i++) {
      const t = band.times[i]!
      const g = nearestGrid(grid, t)
      if (Math.abs(grid[g]!.time - t) > params.snapSec) continue
      const strength = band.strengths[i]! / med
      const prev = merged.get(g)
      if (!prev) {
        const p = grid[g]!
        merged.set(g, { time: p.time, kind, strength, onBeat: p.onBeat, section: sectionAt(input.sections, p.time) })
      } else {
        prev.strength = Math.max(prev.strength, strength)
        if (kind === 'kick') prev.kind = 'kick'
      }
    }
  }
  return [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([, h]) => h)
}

function nearestGrid(grid: { time: number }[], t: number): number {
  let lo = 0
  let hi = grid.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (grid[mid]!.time < t) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && Math.abs(grid[lo - 1]!.time - t) < Math.abs(grid[lo]!.time - t)) return lo - 1
  return lo
}

export function sectionAt(sections: Section[], t: number): number {
  for (let i = sections.length - 1; i >= 0; i--) if (t >= sections[i]!.start) return i
  return 0
}

function median(xs: Float32Array): number {
  if (xs.length === 0) return 0
  const s = Float32Array.from(xs).sort()
  return s[s.length >> 1]!
}

/** The generator's input, taken from a full analysis result. */
export function genInputFrom(r: {
  duration: number
  bpm: number
  beats: Float32Array
  onsets: { frameDuration: number; bands: { name: string; times: Float32Array; strengths: Float32Array }[] }
  sections: { sections: Section[] }
  instruments?: InstrumentLayers
}): GenInput {
  return {
    duration: r.duration,
    bpm: r.bpm,
    beats: r.beats,
    bands: r.onsets.bands.map((b) => ({ name: b.name, times: b.times, strengths: b.strengths })),
    sections: r.sections.sections,
    instruments: r.instruments,
    frameDuration: r.onsets.frameDuration,
  }
}
