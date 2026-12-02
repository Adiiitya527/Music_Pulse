import { SHIP_CEILING } from '../game/constants.ts'
import type { Obstacle } from '../game/level.ts'

/**
 * Obstacle patterns. Each is placed relative to the x where the player is meant to jump
 * (x = SPEED · jump time). Obstacles start 2 blocks after that point: jumping *on* the hit
 * puts the cube's apex over them, so the level asks you to jump in time with the drums.
 *
 * Measured windows (verifier vs brute force, from flat ground): spike 250 ms, double spike
 * 150 ms, step-up 333 ms. A triple spike is only 50 ms and is deliberately not a pattern.
 */
export type PatternKind = 'spike' | 'double' | 'step' | 'stepSpike' | 'gate' | 'gateWide'

/** Difficulty order for downgrades during repair: harder → easier. */
export const DOWNGRADE: Record<PatternKind, PatternKind | null> = {
  double: 'spike',
  stepSpike: 'step',
  step: 'spike',
  spike: null,
  gate: 'gateWide',
  gateWide: null,
}

/** Ship gates: the gap the ship flies through, in blocks (the ship is 1 tall). */
export const GATE_GAP: Record<'gate' | 'gateWide', number> = { gate: 3, gateWide: 4 }

/**
 * A ship gate at x + 2: a pillar from the floor and one from the ceiling, leaving a gap of
 * `gap` blocks centred on `center`. Pillars thinner than half a block are left out.
 */
export function buildGate(x: number, center: number, gap: number): Obstacle[] {
  const lo = Math.max(0, center - gap / 2)
  const hi = Math.min(SHIP_CEILING, center + gap / 2)
  const out: Obstacle[] = []
  if (lo >= 0.5) out.push({ kind: 'block', x: x + 2, y: 0, w: 1, h: lo })
  if (SHIP_CEILING - hi >= 0.5) out.push({ kind: 'block', x: x + 2, y: hi, w: 1, h: SHIP_CEILING - hi })
  return out
}

const spike = (x: number): Obstacle => ({ kind: 'spike', x, y: 0, w: 1, h: 1 })
const block = (x: number, w: number): Obstacle => ({ kind: 'block', x, y: 0, w, h: 1 })

/**
 * Builds a pattern's obstacles. `x` is the jump point; `nextX` is the next jump point (or
 * Infinity), used by platforms so the next jump is taken from the platform top rather than
 * mid-fall off its edge (the bug the hand-made test level had).
 */
export function buildPattern(kind: PatternKind, x: number, nextX: number): Obstacle[] {
  switch (kind) {
    case 'spike':
      return [spike(x + 2)]
    case 'double':
      return [spike(x + 2), spike(x + 3)]
    case 'step': {
      // Platform from x+2, long enough to land on, and running past the next jump point if that
      // is close (so you jump off its top), else 4 blocks and you walk off.
      const end = nextX - x < 12 ? nextX + 1.5 : x + 6
      return [block(x + 2, Math.max(3, end - (x + 2)))]
    }
    case 'gate':
    case 'gateWide':
      throw new Error('gates are built with buildGate (they need a gap centre)')
    case 'stepSpike': {
      // Platform with a spike sitting on it: land on the platform, then jump the spike (on the
      // next hit) from its top. The platform runs past the spike so it doesn't float.
      const end = nextX - x < 12 ? nextX + 4 : x + 6
      const w = Math.max(3, end - (x + 2))
      const out: Obstacle[] = [block(x + 2, w)]
      if (nextX - x < 12) out.push({ kind: 'spike', x: nextX + 2, y: 1, w: 1, h: 1 })
      return out
    }
  }
}
