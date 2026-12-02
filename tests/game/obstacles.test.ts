import { describe, expect, it } from 'vitest'
import { checkpointState, findCheckpoints } from '../../src/game/checkpoints.ts'
import { GRAVITY_STEP, PAD_HEIGHT, PAD_STEPS, PAD_VELOCITY_STEP, SPEED, STEP_RATE } from '../../src/game/constants.ts'
import { makeLevel, type Obstacle } from '../../src/game/level.ts'
import { simulate, step, type InputEvent } from '../../src/game/physics.ts'
import { initialState, type PlayerState } from '../../src/game/player.ts'
import { showcaseLevel } from '../../src/game/showcase.ts'
import { DEFAULT_VERIFY, verifyLevel } from '../../src/levelgen/verify.ts'
import { mulberry32 } from '../helpers/signals.ts'

const spike = (x: number, y = 0, flip = false): Obstacle => ({ kind: 'spike', x, y, w: 1, h: 1, flip })
const block = (x: number, y: number, w: number, h: number): Obstacle => ({ kind: 'block', x, y, w, h })
const pit = (x: number, w: number): Obstacle => ({ kind: 'pit', x, y: 0, w, h: 0 })
const pad = (x: number, y = 0): Obstacle => ({ kind: 'pad', x, y, w: 1, h: 0.25 })
const orb = (x: number, y: number): Obstacle => ({ kind: 'orb', x, y, w: 1, h: 1 })
const tap = (s: number): InputEvent[] => [
  { step: s, down: true },
  { step: s + 1, down: false },
]

function trace(level: ReturnType<typeof makeLevel>, held: (k: number) => boolean, n: number, start: PlayerState = initialState()): PlayerState[] {
  const out: PlayerState[] = []
  let s = start
  for (let k = 0; k < n && !s.dead; k++) out.push((s = step(s, held(k), level)))
  return out
}

describe('jump pads', () => {
  it(`launch exactly: apex ${PAD_HEIGHT} blocks after (N+1)/2 steps, landing after N = ${PAD_STEPS}`, () => {
    const level = makeLevel([pad(5)], 1e9)
    const states = trace(level, () => false, 600)
    const launch = states.findIndex((s) => s.vy === PAD_VELOCITY_STEP)
    expect(launch).toBeGreaterThan(0)
    const flight = states.slice(launch + 1, launch + 1 + PAD_STEPS)
    flight.forEach((s, i) => {
      const k = i + 1
      expect(s.y).toBe(k * PAD_VELOCITY_STEP - (GRAVITY_STEP * k * (k + 1)) / 2)
    })
    expect(Math.max(...flight.map((s) => s.y))).toBe(PAD_HEIGHT)
    expect(flight.at(-1)!.y).toBe(0)
    expect(PAD_HEIGHT).toBe(57960 / 16384) // = 3·140·138 / (2048·8) ≈ 3.5376 blocks
  })

  it('a pad on a block top launches from there', () => {
    const states = trace(makeLevel([block(3, 0, 12, 1), pad(8, 1)], 1e9), (k) => k < 1, 700)
    expect(states.some((s) => s.dead)).toBe(false)
    expect(Math.max(...states.map((s) => s.y))).toBe(1 + PAD_HEIGHT)
  })
})

describe('pits', () => {
  it('walking into a pit is death; jumping it on time is not', () => {
    const level = makeLevel([pit(10, 2.5)], 30)
    expect(simulate(level, []).deathStep).not.toBeNull()
    const v = verifyLevel(level)
    expect(v.beatable).toBe(true)
    expect(simulate(level, v.solution).finished).toBe(true)
  })

  it('landing short, inside the pit, means hitting its far wall', () => {
    // Jump far too early: the cube comes down in the pit, then runs into the far edge.
    const r = simulate(makeLevel([pit(10, 4)], 30), tap(Math.round(4.5 * 24)))
    expect(r.deathStep).not.toBeNull()
    expect(r.final.y).toBeLessThan(0)
  })

  it("feet rule: a quarter-block of ground under the cube's feet still holds it", () => {
    // Pit edge at 10: with x = 9.6 the feet span 9.85…10.35, part over ground → supported.
    const level = makeLevel([pit(10, 3)], 1e9)
    const at = { ...initialState(), step: Math.round(9.6 * 24), x: Math.round(9.6 * 24) / 24 }
    const s = step(at, false, level)
    expect(s.y).toBe(0)
    expect(s.onGround).toBe(true)
  })
})

describe('hanging spikes', () => {
  it('are safe to walk under and deadly to jump into', () => {
    const level = makeLevel([spike(10, 1.3, true)], 30)
    expect(simulate(level, []).finished).toBe(true)
    expect(simulate(level, tap(Math.round(8 * 24))).deathStep).not.toBeNull()
  })
})

describe('jump orbs', () => {
  // A pit far too wide to jump (7 blocks vs a 4.5-block jump), with an orb above its middle.
  const level = makeLevel([pit(12, 7), orb(15, 1.6)], 40)
  const v = verifyLevel(level)

  it('a wide pit is impossible without the orb and beatable with it', () => {
    expect(verifyLevel(makeLevel([pit(12, 7)], 40)).beatable).toBe(false)
    expect(v.beatable).toBe(true)
    expect(v.ok).toBe(true)
    expect(simulate(level, v.solution).finished).toBe(true)
  })

  it('needs a fresh press: holding the button through the orb does nothing', () => {
    const takeoff = v.solution[0]!.step
    const held: InputEvent[] = [{ step: takeoff, down: true }] // never released
    expect(simulate(level, held).deathStep).not.toBeNull()
  })

  it('works once: a second press on the same orb does nothing', () => {
    const [press1, press2] = [v.solution[0]!.step, v.solution[2]!.step]
    const once = simulate(level, [...tap(press1), ...tap(press2)], press2 + 40).final
    const twice = simulate(level, [...tap(press1), ...tap(press2), ...tap(press2 + 4)], press2 + 40).final
    expect(twice.y).toBe(once.y)
    expect(twice.vy).toBe(once.vy)
  })

  it("the orb press window equals brute force over every press step (with the solution's takeoff)", () => {
    const takeoff = v.solution[0]!.step
    let ok = 0
    for (let p = takeoff + 2; p < takeoff + 200; p++) if (simulate(level, [...tap(takeoff), ...tap(p)]).finished) ok++
    const orbWindow = v.jumps[1]!.windowSteps
    expect(orbWindow).toBe(ok)
    expect(orbWindow).toBeGreaterThanOrEqual(DEFAULT_VERIFY.minWindowSteps)
  })
})

/** Random short levels mixing every obstacle type. */
function randomLevel(seed: number) {
  const rand = mulberry32(seed)
  const obs: Obstacle[] = []
  let x = 8
  while (x < 50) {
    const r = rand()
    if (r < 0.2) obs.push(spike(x))
    else if (r < 0.35) obs.push(pit(x, 1.5 + rand() * 3))
    else if (r < 0.45) obs.push(pad(x), spike(x + 2 + Math.floor(rand() * 3)))
    else if (r < 0.6) obs.push(pit(x, 5 + rand() * 3), orb(x + 2 + rand() * 2, 1 + rand() * 1.5))
    else if (r < 0.75) obs.push(block(x, 1.4 + rand(), 3, 1), spike(x + 4 + Math.floor(rand() * 3)))
    else if (r < 0.88) obs.push(spike(x, 1.2 + rand() * 0.6, true))
    else obs.push(block(x, 0, 2 + Math.floor(rand() * 4), 1 + Math.floor(rand() * 2)))
    x += 4 + rand() * 7
  }
  return makeLevel(obs, 58)
}

describe('verifier with the new obstacles', () => {
  it('soundness: every "beatable" replays to the finish', () => {
    let beatable = 0
    for (let seed = 1; seed <= 120; seed++) {
      const level = randomLevel(seed)
      const v = verifyLevel(level)
      if (!v.beatable) continue
      beatable++
      expect(simulate(level, v.solution).finished, `seed ${seed}`).toBe(true)
    }
    expect(beatable).toBeGreaterThan(15)
  })

  it('completeness: if a sloppy random player finishes, the verifier says beatable', () => {
    const rand = mulberry32(77)
    let found = 0
    for (let seed = 1; seed <= 120; seed++) {
      const level = randomLevel(seed)
      const v = verifyLevel(level)
      for (let attempt = 0; attempt < 200; attempt++) {
        const events: InputEvent[] = []
        let last = -100
        for (const o of level.obstacles) {
          if (rand() < 0.2) continue
          // Tap a little before each obstacle (orbs: around where you'd reach them).
          const s = Math.floor(((o.x - (o.kind === 'orb' ? 0.5 : 0.5 + rand() * 3.5)) * STEP_RATE) / SPEED)
          if (s > last + 1) {
            events.push(...tap(s))
            last = s + 1
          }
        }
        if (simulate(level, events).finished) {
          found++
          expect(v.beatable, `seed ${seed}`).toBe(true)
          break
        }
      }
    }
    expect(found).toBeGreaterThan(5)
  })
})

describe('the showcase level', () => {
  const level = showcaseLevel(64)

  it('uses every new obstacle type, and is proven beatable and fair', () => {
    const kinds = new Set<string>(level.obstacles.map((o) => (o.kind === 'spike' && o.flip ? 'hanging' : o.kind)))
    for (const k of ['pit', 'pad', 'orb', 'hanging', 'block', 'spike']) expect(kinds.has(k), k).toBe(true)
    const v = verifyLevel(level)
    expect(v.ok).toBe(true)
    expect(simulate(level, v.solution).finished).toBe(true)
  })

  it('every checkpoint is proven beatable and fair', () => {
    const cps = findCheckpoints(level, SPEED)
    expect(cps.length).toBeGreaterThan(1)
    for (const c of cps) {
      expect(verifyLevel(level, DEFAULT_VERIFY, c.step).ok, `checkpoint x=${c.x.toFixed(1)}`).toBe(true)
      expect(step(checkpointState(c), false, level).dead).toBe(false)
    }
  })
})
