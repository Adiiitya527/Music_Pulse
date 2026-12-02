import { SPEED } from './constants.ts'
import { makeLevel, type Level, type Obstacle } from './level.ts'

/**
 * A hand-made level that introduces each obstacle type, on a 120 BPM metronome grid like the
 * test level (a beat every 5 blocks). Each move is placed so that acting *on the beat* works:
 * jumps on the beat, orb taps on the following half beat. The level is proven beatable and fair
 * by the verifier (tests/game/obstacles.test.ts), which also supplies autoplay's inputs.
 */
export const SHOWCASE_BPM = 120
const BEAT = (60 / SHOWCASE_BPM) * SPEED

interface Move {
  name: string
  beats: number
  make: (x: number) => Obstacle[]
}

const spike = (x: number, y = 0): Obstacle => ({ kind: 'spike', x, y, w: 1, h: 1 })
const hanging = (x: number, y: number): Obstacle => ({ kind: 'spike', x, y, w: 1, h: 1, flip: true })
const block = (x: number, y: number, w: number, h: number): Obstacle => ({ kind: 'block', x, y, w, h })
const pit = (x: number, w: number): Obstacle => ({ kind: 'pit', x, y: 0, w, h: 0 })
const pad = (x: number, y = 0): Obstacle => ({ kind: 'pad', x, y, w: 1, h: 0.25 })
const orb = (x: number, y: number): Obstacle => ({ kind: 'orb', x, y, w: 1, h: 1 })

export const SHOWCASE_MOVES: Move[] = [
  { name: 'pit', beats: 2, make: (x) => [pit(x + 2, 2)] },
  // Walk onto the pad: its launch (≈ 3.5 blocks high, ≈ 5.8 long) carries you over the spikes.
  { name: 'jump pad over spikes', beats: 3, make: (x) => [pad(x + 1), spike(x + 3), spike(x + 4)] },
  // A roof you must stay under, then a spike to jump once you're clear of it.
  { name: 'overhang, then jump', beats: 3, make: (x) => [block(x + 1, 1.6, 5, 1), spike(x + BEAT + 4)] },
  { name: 'hanging spikes, then jump', beats: 3, make: (x) => [hanging(x + 1, 1.3), hanging(x + 2, 1.3), hanging(x + 3, 1.3), hanging(x + 4, 1.3), spike(x + BEAT + 4)] },
  { name: 'terrain up and down', beats: 4, make: (x) => [block(x + 2, 0, 5, 1), block(x + 7, 0, 6, 2), block(x + 13, 0, 4, 1)] },
  { name: 'orb over a wide pit', beats: 3, make: (x) => [pit(x + 2, 7), orb(x + 5, 1.6)] },
]

export function showcaseLevel(durationSec: number): Level {
  const obstacles: Obstacle[] = []
  const endX = Math.max(0, durationSec - 1) * SPEED
  let beat = 4
  for (let i = 0; ; i++) {
    const move = SHOWCASE_MOVES[i % SHOWCASE_MOVES.length]!
    const x = beat * BEAT
    if (x + (move.beats + 1) * BEAT > endX) break
    obstacles.push(...move.make(x))
    beat += move.beats + 1
  }
  return makeLevel(obstacles, endX)
}
