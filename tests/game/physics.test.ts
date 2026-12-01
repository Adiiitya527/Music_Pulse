import { describe, expect, it } from 'vitest'
import {
  DX,
  GRAVITY_STEP,
  JUMP_HEIGHT,
  JUMP_STEPS,
  STEP_RATE,
} from '../../src/game/constants.ts'
import { makeLevel, testLevel, type Obstacle } from '../../src/game/level.ts'
import { initialState, type PlayerState } from '../../src/game/player.ts'
import { simulate, step, tapsToInputs } from '../../src/game/physics.ts'

const empty = makeLevel([], 1e9)

/** Runs `n` steps, holding the button for the first `holdSteps`, and returns every state. */
function run(n: number, holdSteps: number, level = empty): PlayerState[] {
  const out: PlayerState[] = []
  let s = initialState()
  for (let i = 0; i < n; i++) {
    s = step(s, i < holdSteps, level)
    out.push(s)
  }
  return out
}

describe('jump arc (exact)', () => {
  it(`stays in the air exactly N = ${JUMP_STEPS} steps and lands on y = 0 exactly`, () => {
    const states = run(JUMP_STEPS + 5, 1)
    for (let k = 0; k < JUMP_STEPS - 1; k++) expect(states[k]!.onGround, `step ${k + 1}`).toBe(false)
    const landing = states[JUMP_STEPS - 1]!
    expect(landing.step).toBe(JUMP_STEPS)
    expect(landing.y).toBe(0) // exactly, not approximately
    expect(landing.onGround).toBe(true)
  })

  it('matches the closed form y_k = k·v0 − g·k(k+1)/2 at every step, bit for bit', () => {
    const v0 = (GRAVITY_STEP * (JUMP_STEPS + 1)) / 2
    run(JUMP_STEPS, 1).forEach((s, i) => {
      const k = i + 1
      expect(s.y).toBe(k * v0 - (GRAVITY_STEP * k * (k + 1)) / 2)
    })
  })

  it('reaches the apex H = g(N+1)(N−1)/8 exactly, at step (N+1)/2', () => {
    const states = run(JUMP_STEPS, 1)
    const apex = Math.max(...states.map((s) => s.y))
    expect(apex).toBe(JUMP_HEIGHT)
    expect(states[(JUMP_STEPS + 1) / 2 - 1]!.y).toBe(JUMP_HEIGHT)
    expect(JUMP_HEIGHT).toBe(34344 / 16384) // = 3·108·106 / (2048·8) ≈ 2.0962 blocks
  })

  it('is repeatable: identical runs give bit-identical states', () => {
    expect(run(500, 300)).toEqual(run(500, 300))
  })

  it('holding the button re-jumps on every landing, every N steps', () => {
    const states = run(4 * JUMP_STEPS + 10, Infinity)
    const landings = states.filter((s) => s.onGround).map((s) => s.step)
    expect(landings.slice(0, 3)).toEqual([JUMP_STEPS, 2 * JUMP_STEPS, 3 * JUMP_STEPS])
  })

  it('x is step·DX exactly (no accumulated drift), even after 100k steps', () => {
    const states = run(100_000, 0)
    expect(states.at(-1)!.x).toBe(100_000 * DX)
  })
})

describe('collisions', () => {
  const at = (obstacles: Obstacle[]) => makeLevel(obstacles, 1e9)

  it('a spike ahead kills a cube that does not jump', () => {
    const r = simulate(at([{ kind: 'spike', x: 5, y: 0, w: 1, h: 1 }]), [])
    expect(r.deathStep).not.toBeNull()
    // Dies when its right edge reaches the hitbox (x + 0.3), i.e. x_player > 4.3.
    expect(r.final.x).toBeGreaterThan(4.3)
    expect(r.final.x).toBeLessThan(4.3 + 2 * DX)
  })

  it('a jump on time clears the spike', () => {
    const level = at([{ kind: 'spike', x: 5, y: 0, w: 1, h: 1 }])
    // Jump 2 blocks before the spike → apex over it.
    const r = simulate(level, tapsToInputs([0.3], STEP_RATE), 2000)
    expect(r.deathStep).toBeNull()
  })

  it('lands exactly on a block top and runs along it', () => {
    const level = at([{ kind: 'block', x: 3, y: 0, w: 10, h: 1 }])
    const r = simulate(level, tapsToInputs([0.1], STEP_RATE), Math.round(1.0 * STEP_RATE))
    expect(r.deathStep).toBeNull()
    expect(r.final.y).toBe(1)
    expect(r.final.onGround).toBe(true)
  })

  it('running into the side of a block kills', () => {
    const r = simulate(at([{ kind: 'block', x: 3, y: 0, w: 2, h: 1 }]), [])
    expect(r.deathStep).not.toBeNull()
  })

  it('walking off a block falls back to the ground', () => {
    const level = at([{ kind: 'block', x: 3, y: 0, w: 3, h: 1 }])
    const r = simulate(level, tapsToInputs([0.1], STEP_RATE), Math.round(1.5 * STEP_RATE))
    expect(r.deathStep).toBeNull()
    expect(r.final.y).toBe(0)
  })

  it('hitting the underside of a block kills', () => {
    // A low ceiling: block from y = 1.5 up; jumping into it from below must kill.
    const r = simulate(at([{ kind: 'block', x: 2, y: 1.5, w: 6, h: 1 }]), tapsToInputs([0.15], STEP_RATE), 600)
    expect(r.deathStep).not.toBeNull()
  })
})

describe('test level', () => {
  const level = testLevel(60)

  it('is beatable: its own solution finishes it', () => {
    const r = simulate(level, tapsToInputs(level.solution!, STEP_RATE))
    expect(r.deathStep).toBeNull()
    expect(r.finished).toBe(true)
  })

  it('is not trivial: no input dies early', () => {
    const r = simulate(level, [])
    expect(r.deathStep).not.toBeNull()
  })

  it.each([-0.04, 0.04])('forgives timing: jumping %f s off the beat still finishes (window measured ≈ ±45 ms)', (offset) => {
    const r = simulate(level, tapsToInputs(level.solution!.map((t) => t + offset), STEP_RATE))
    expect(r.finished).toBe(true)
  })
})
