import { SPEED } from './constants.ts'
import type { InputEvent } from './physics.ts'
import type { PlayerMode } from './player.ts'

/**
 * A level is a list of obstacles in world units (blocks), sorted by x. The ground is y = 0.
 * Because the player runs at constant speed, x = SPEED · t: an obstacle at x is reached at
 * song time x / SPEED.
 */
/**
 * 'deco' is visual only: drawn, but ignored by the physics.
 * 'portal' doesn't collide either; passing through it switches the player to `mode`.
 * 'pit' is a gap in the floor over [x, x + w]: no ground there (y and h are ignored).
 * 'pad' is a jump pad: a thin slab at y that launches a cube touching it.
 * 'orb' is a jump orb: a fresh press while touching it gives a mid-air jump (once per orb).
 */
export type ObstacleKind = 'spike' | 'block' | 'deco' | 'portal' | 'pit' | 'pad' | 'orb'

export interface Obstacle {
  kind: ObstacleKind
  /** Left edge. */
  x: number
  /** Bottom edge. */
  y: number
  w: number
  h: number
  /** Portals only: the mode the player switches to. */
  mode?: PlayerMode
  /** Spikes only: hanging from above (points down; the hitbox is at the top of the cell). */
  flip?: boolean
}

export interface Level {
  /** Sorted by x. */
  obstacles: Obstacle[]
  /** x at which the level is complete. */
  length: number
  /** Widest obstacle, so a query by x knows how far back to look. */
  maxWidth: number
  /** Optional known-good jump times (seconds) for autoplay and tests (cube-only levels). */
  solution?: number[]
  /** Optional known-good input events (presses and releases by step): covers ship flying too. */
  solutionEvents?: InputEvent[]
  /** x ranges flown in ship mode (between a ship portal and the next cube portal), for drawing. */
  shipSpans?: [number, number][]
}

export function makeLevel(obstacles: Obstacle[], length: number, solution?: number[]): Level {
  const sorted = [...obstacles].sort((a, b) => a.x - b.x || a.y - b.y)
  const maxWidth = sorted.reduce((m, o) => Math.max(m, o.w), 0)
  const level: Level = { obstacles: sorted, length, maxWidth, solution }
  const spans = shipSpansOf(sorted)
  if (spans.length) level.shipSpans = spans
  return level
}

/** Pairs each ship portal with the next cube portal (or the level end). */
export function shipSpansOf(sorted: Obstacle[]): [number, number][] {
  const spans: [number, number][] = []
  let start: number | null = null
  for (const o of sorted) {
    if (o.kind !== 'portal') continue
    if (o.mode === 'ship' && start === null) start = o.x
    else if (o.mode === 'cube' && start !== null) {
      spans.push([start, o.x + o.w])
      start = null
    }
  }
  if (start !== null) spans.push([start, Infinity])
  return spans
}

/** Index of the first obstacle that could overlap [x0, ∞): binary search on x − maxWidth. */
export function firstObstacleFrom(level: Level, x0: number): number {
  const target = x0 - level.maxWidth
  const obs = level.obstacles
  let lo = 0
  let hi = obs.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (obs[mid]!.x < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Calls `fn` for every obstacle whose x-extent overlaps (x0, x1). */
export function forEachObstacleIn(level: Level, x0: number, x1: number, fn: (o: Obstacle) => void): void {
  const obs = level.obstacles
  for (let i = firstObstacleFrom(level, x0); i < obs.length; i++) {
    const o = obs[i]!
    if (o.x >= x1) break
    if (o.x + o.w > x0) fn(o)
  }
}

// ── The hand-written test level ─────────────────────────────────────────────────────────────

/** The test level is laid out on a 120 BPM grid (a beat every 0.5 s = 5 blocks). */
export const TEST_BPM = 120
const BEAT = (60 / TEST_BPM) * SPEED // blocks per beat

/**
 * One "move": obstacles placed relative to a beat, and the beats (relative) to jump on.
 * Obstacles sit 2 blocks after the beat, so jumping *on* the beat puts the cube's apex over them:
 * the level asks you to jump in time with the music.
 */
interface Move {
  name: string
  beats: number // how many beats the move occupies
  make: (x: number) => Obstacle[]
  jumps: number[]
}

const spike = (x: number, y = 0): Obstacle => ({ kind: 'spike', x, y, w: 1, h: 1 })
const block = (x: number, y: number, w: number, h: number): Obstacle => ({ kind: 'block', x, y, w, h })

const MOVES: Move[] = [
  { name: 'single spike', beats: 2, make: (x) => [spike(x + 2)], jumps: [0] },
  { name: 'double spike', beats: 2, make: (x) => [spike(x + 2), spike(x + 3)], jumps: [0] },
  { name: 'step up', beats: 2, make: (x) => [block(x + 2, 0, 6, 1)], jumps: [0] },
  {
    name: 'staircase',
    beats: 4,
    make: (x) => [block(x + 2, 0, 5, 1), block(x + 7, 0, 5, 2)],
    jumps: [0, 1],
  },
  {
    name: 'spike after landing',
    beats: 3,
    // Block runs past the second beat (x + BEAT) so that jump is taken from its top, not mid-fall.
    make: (x) => [block(x + 2, 0, 4, 1), spike(x + BEAT + 3)],
    jumps: [0, 1],
  },
  { name: 'triple spike run', beats: 4, make: (x) => [spike(x + 2), spike(x + BEAT + 2), spike(x + 2 * BEAT + 2)], jumps: [0, 1, 2] },
]

/**
 * Builds the test level for a song of `durationSec`: 4 beats of lead-in, then the moves in order
 * with a beat of rest between them, repeated until shortly before the song ends.
 */
export function testLevel(durationSec: number): Level {
  const obstacles: Obstacle[] = []
  const solution: number[] = []
  const endX = Math.max(0, durationSec - 1) * SPEED
  let beat = 4
  for (let i = 0; ; i++) {
    const move = MOVES[i % MOVES.length]!
    const x = beat * BEAT
    if (x + (move.beats + 1) * BEAT > endX) break
    obstacles.push(...move.make(x))
    for (const j of move.jumps) solution.push(((beat + j) * BEAT) / SPEED)
    beat += move.beats + 1
  }
  return makeLevel(obstacles, endX, solution)
}
