import type { InstrumentLayers } from '../analysis/instruments.ts'
import { GRAVITY_STEP, JUMP_VELOCITY_STEP, SHIP_CEILING, STEP_RATE } from '../game/constants.ts'

/**
 * Musical questions the level generator asks of the instrument layers (analysis/instruments.ts),
 * each gated by how far that layer can be trusted:
 *
 *   bass    reliable if at least 8 notes were found (bass lines are the most robust layer)
 *   guitar  only for stereo files: in mono, accents are unavailable by design
 *   vocals  reliable if at least 2 phrases were found; in mono the generator uses them less often
 *
 * Every answer is a pure function of the analysis, so generation stays deterministic.
 */
export interface Cues {
  layers: InstrumentLayers
  /** Seconds per analysis frame (for the per-frame guitar activity and vocal pitch). */
  frameDuration: number
  bassReliable: boolean
  guitarReliable: boolean
  vocalsReliable: boolean
  vocalsMono: boolean
  /** 10th and 90th percentile of the sung pitch (MIDI), for mapping melody to height. */
  vocalRange: [number, number] | null
}

export function makeCues(layers: InstrumentLayers | undefined, frameDuration: number): Cues | null {
  if (!layers) return null
  const voiced = Array.from(layers.vocals.midi).filter((m) => !Number.isNaN(m)).sort((a, b) => a - b)
  const vocalRange: [number, number] | null =
    voiced.length > 20 ? [voiced[Math.floor(voiced.length * 0.1)]!, voiced[Math.floor(voiced.length * 0.9)]!] : null
  return {
    layers,
    frameDuration,
    bassReliable: layers.bass.notes.length >= 8,
    guitarReliable: layers.guitar.source === 'stereo' && layers.guitar.accents.length > 0,
    vocalsReliable: layers.vocals.phrases.length >= 2,
    vocalsMono: layers.vocals.source !== 'stereo',
    vocalRange: vocalRange && vocalRange[1] - vocalRange[0] >= 2 ? vocalRange : null,
  }
}

/** The bass is silent over [t − 0.05, t + 0.35]: the floor can drop out here. */
export function bassRestAt(c: Cues, t: number): boolean {
  if (!c.bassReliable) return false
  return !c.layers.bass.notes.some((n) => n.start < t + 0.35 && n.end > t - 0.05)
}

/**
 * The bass has just stepped up: a note that started in [t − 0.3 s, t + 0.08 s], at least 3
 * semitones above the previous one, and is still ringing just after t. The window reaches back
 * because bass lines often move a little before the drum hit the jump sits on (an 8th-note
 * pickup into the downbeat); requiring the two to coincide almost never matched in rock.
 */
export function bassRiseAt(c: Cues, t: number): { end: number } | null {
  if (!c.bassReliable) return null
  const notes = c.layers.bass.notes
  for (let i = 1; i < notes.length; i++) {
    const n = notes[i]!
    if (n.start >= t - 0.3 && n.start <= t + 0.08 && n.end > t + 0.1 && n.midi >= notes[i - 1]!.midi + 3) return { end: n.end }
  }
  return null
}

/**
 * A guitar accent 0.18–0.35 s after a jump at t (the cube is near the top of its arc then): a
 * moment to put an orb, so the mid-air tap lands on the guitar hit.
 */
export function accentInFlight(c: Cues, t: number): number | null {
  if (!c.guitarReliable) return null
  for (const a of c.layers.guitar.accents) if (a - t >= 0.18 && a - t <= 0.35) return a
  return null
}

/**
 * A sung phrase started in [t − 0.5 s, t + 0.15 s]: the first jump after the singer comes in.
 * Singers often enter on a pickup, off the beat, so the phrase start and the drum hit rarely
 * line up exactly; this takes the jump that follows the entry instead.
 */
export function phraseStartNear(c: Cues, t: number): boolean {
  if (!c.vocalsReliable) return false
  return c.layers.vocals.phrases.some((p) => p.start >= t - 0.5 && p.start <= t + 0.15)
}

/** Mean guitar activity over [t0, t1] is high (≥ 0.5): busy, sustained guitar. */
export function guitarBusy(c: Cues, t0: number, t1: number): boolean {
  if (!c.guitarReliable) return false
  const a = c.layers.guitar.activity
  const f0 = Math.max(0, Math.floor(t0 / c.frameDuration))
  const f1 = Math.min(a.length, Math.ceil(t1 / c.frameDuration))
  if (f1 <= f0) return false
  let sum = 0
  for (let f = f0; f < f1; f++) sum += a[f]!
  return sum / (f1 - f0) >= 0.5
}

/**
 * Ship gate gap centre following the vocal melody: the sung pitch near t, mapped from the
 * song's vocal range to heights 1.6 … SHIP_CEILING − 1.6 (higher note, higher gap). null if
 * nobody is singing there.
 */
export function vocalGapCenter(c: Cues, t: number): number | null {
  if (!c.vocalsReliable || !c.vocalRange) return null
  const m = c.layers.vocals.midi
  const f = Math.round(t / c.frameDuration)
  for (let d = 0; d <= Math.round(0.12 / c.frameDuration); d++) {
    for (const g of [f - d, f + d]) {
      const v = m[g]
      if (v !== undefined && !Number.isNaN(v)) {
        const [lo, hi] = c.vocalRange
        const u = Math.max(0, Math.min(1, (v - lo) / (hi - lo)))
        return 1.6 + u * (SHIP_CEILING - 3.2)
      }
    }
  }
  return null
}

/** Where the cube is (relative to the takeoff point) `dtSec` after a jump from flat ground. */
export function jumpPosition(dtSec: number, speed: number): { dx: number; y: number } {
  const k = Math.round(dtSec * STEP_RATE)
  return { dx: dtSec * speed, y: k * JUMP_VELOCITY_STEP - (GRAVITY_STEP * k * (k + 1)) / 2 }
}
