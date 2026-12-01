import { describe, expect, it } from 'vitest'
import { makeLevel, testLevel, type Obstacle } from '../../src/game/level.ts'
import { simulate, type InputEvent } from '../../src/game/physics.ts'
import { verifyLevel } from '../../src/levelgen/verify.ts'
import { mulberry32 } from '../helpers/signals.ts'

const spike = (x: number, y = 0): Obstacle => ({ kind: 'spike', x, y, w: 1, h: 1 })
const block = (x: number, y: number, w: number, h: number): Obstacle => ({ kind: 'block', x, y, w, h })
const tap = (s: number): InputEvent[] => [
  { step: s, down: true },
  { step: s + 1, down: false },
]

/** Brute force: every single-tap takeoff step that finishes the level. */
function bruteForceSingleTaps(obstacles: Obstacle[], length: number): number[] {
  const level = makeLevel(obstacles, length)
  const ok: number[] = []
  for (let s = 0; s < length * 24; s++) if (simulate(level, tap(s)).finished) ok.push(s)
  return ok
}

describe('verifier vs brute force (one required jump)', () => {
  it.each([
    ['single spike', [spike(10)], 60],
    ['double spike', [spike(10), spike(11)], 36],
    ['triple spike', [spike(10), spike(11), spike(12)], 12],
    ['step up onto a block', [block(10, 0, 6, 1)], 80],
  ] as [string, Obstacle[], number][])('%s: window = %i steps, exactly the brute-force count', (_, obs, expected) => {
    const v = verifyLevel(makeLevel(obs, 22))
    const brute = bruteForceSingleTaps(obs, 22)
    expect(v.beatable).toBe(true)
    expect(v.jumps.map((j) => j.windowSteps)).toEqual([expected])
    expect(brute.length).toBe(expected)
    // …and the brute-force successes are one contiguous run.
    expect(brute.at(-1)! - brute[0]! + 1).toBe(expected)
  })

  it('flags a window under 60 ms (triple spike: 12 steps = 50 ms) as not ok', () => {
    const v = verifyLevel(makeLevel([spike(10), spike(11), spike(12)], 22))
    expect(v.beatable).toBe(true)
    expect(v.ok).toBe(false)
    expect(v.narrow).toHaveLength(1)
  })
})

describe('verifier: unbeatable levels', () => {
  it.each([
    ['a 3-high spike wall', [spike(10), spike(10, 1), spike(10, 2)]],
    ['a low ceiling over a spike', [spike(10), block(8, 1.6, 6, 1)]],
    ['a 3-high wall of blocks', [block(10, 0, 1, 3)]],
  ] as [string, Obstacle[]][])('%s', (_, obs) => {
    const v = verifyLevel(makeLevel(obs, 22))
    expect(v.beatable).toBe(false)
    expect(v.deadEndX).toBeGreaterThan(8)
    expect(v.deadEndX).toBeLessThan(11)
  })
})

describe('verifier on the hand-made test level', () => {
  it('beatable, every jump ≥ 150 ms of slack, and the solution replays to the finish', () => {
    const level = testLevel(60)
    const v = verifyLevel(level)
    expect(v.ok).toBe(true)
    expect(Math.min(...v.jumps.map((j) => j.windowSteps))).toBeGreaterThanOrEqual(36)
    expect(simulate(level, v.solution).finished).toBe(true)
  })
})

/** Random short levels of spikes and blocks, some beatable, some not. */
function randomLevel(seed: number) {
  const rand = mulberry32(seed)
  const obs: Obstacle[] = []
  let x = 6
  while (x < 40) {
    const r = rand()
    if (r < 0.45) obs.push(spike(x))
    else if (r < 0.6) obs.push(spike(x), spike(x + 1))
    else if (r < 0.8) obs.push(block(x, 0, 2 + Math.floor(rand() * 4), 1 + Math.floor(rand() * 2)))
    else obs.push(spike(x, 1), block(x - 1, 0, 3, 1))
    x += 2 + rand() * 6
  }
  return makeLevel(obs, 46)
}

describe('verifier: soundness and completeness on random levels', () => {
  it('soundness: every "beatable" comes with a solution that simulate() confirms', () => {
    let beatable = 0
    for (let seed = 1; seed <= 150; seed++) {
      const level = randomLevel(seed)
      const v = verifyLevel(level)
      if (!v.beatable) continue
      beatable++
      expect(simulate(level, v.solution).finished, `seed ${seed}`).toBe(true)
    }
    expect(beatable).toBeGreaterThan(20) // the test must actually exercise both outcomes
    expect(beatable).toBeLessThan(150)
  })

  it('completeness: if a sloppy random player finishes a level, the verifier says beatable', () => {
    const rand = mulberry32(99)
    let found = 0
    for (let seed = 1; seed <= 150; seed++) {
      const level = randomLevel(seed)
      const v = verifyLevel(level)
      for (let attempt = 0; attempt < 300; attempt++) {
        // Tap a random 0.5–4 blocks before each obstacle (skipping some), like a human would.
        const events: InputEvent[] = []
        let last = -100
        for (const o of level.obstacles) {
          if (rand() < 0.15) continue
          const s = Math.floor(((o.x - 0.5 - rand() * 3.5) * 240) / 10)
          if (s > last + 1) {
            events.push(...tap(s))
            last = s + 1
          }
        }
        if (simulate(level, events).finished) {
          found++
          expect(v.beatable, `seed ${seed}: random tapping finished but verifier said no`).toBe(true)
          break
        }
      }
    }
    expect(found).toBeGreaterThan(10)
  })
})
