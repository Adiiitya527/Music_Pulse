import { describe, expect, it } from 'vitest'
import { PLAYER_SIZE, SHIP_ACCEL, SHIP_CEILING, SHIP_MAX_VY, STEP_RATE } from '../../src/game/constants.ts'
import { makeLevel, type Obstacle } from '../../src/game/level.ts'
import { simulate, step, type InputEvent } from '../../src/game/physics.ts'
import { initialState, type PlayerState } from '../../src/game/player.ts'

const open = makeLevel([], 1e9)
const shipAt = (y = 0, vy = 0): PlayerState => ({ ...initialState(), mode: 'ship', y, vy, onGround: y === 0 })
const portal = (x: number, mode: 'cube' | 'ship'): Obstacle => ({ kind: 'portal', x, y: 0, w: 1, h: SHIP_CEILING, mode })

function fly(s: PlayerState, held: (k: number) => boolean, n: number, level = open): PlayerState[] {
  const out: PlayerState[] = []
  for (let k = 0; k < n; k++) out.push((s = step(s, held(k), level)))
  return out
}

describe('ship physics (exact)', () => {
  it('holding from the floor: vy = k·a and y = a·k(k+1)/2 exactly, until max speed', () => {
    const states = fly(shipAt(), () => true, 48)
    states.forEach((s, i) => {
      const k = i + 1
      expect(s.vy).toBe(k * SHIP_ACCEL)
      expect(s.y).toBe((SHIP_ACCEL * k * (k + 1)) / 2)
    })
    expect(states.at(-1)!.vy).toBe(SHIP_MAX_VY) // 48 steps = 0.2 s to full speed
  })

  it('vertical speed is clamped to ±SHIP_MAX_VY', () => {
    const up = fly(shipAt(1), () => true, 80)
    expect(Math.max(...up.map((s) => s.vy))).toBe(SHIP_MAX_VY)
    const down = fly(shipAt(5.5, 0), () => false, 60)
    expect(Math.min(...down.map((s) => s.vy))).toBeGreaterThanOrEqual(-SHIP_MAX_VY)
  })

  it('the ceiling and floor stop the ship safely (sliding is not death)', () => {
    const up = fly(shipAt(), () => true, 400)
    expect(up.at(-1)!.y).toBe(SHIP_CEILING - PLAYER_SIZE)
    expect(up.at(-1)!.vy).toBe(0)
    expect(up.some((s) => s.dead)).toBe(false)
    const down = fly(up.at(-1)!, () => false, 400)
    expect(down.at(-1)!.y).toBe(0)
    expect(down.some((s) => s.dead)).toBe(false)
  })

  it('any block contact kills a ship (no landing on platforms)', () => {
    const level = makeLevel([{ kind: 'block', x: 5, y: 0, w: 2, h: 1 }], 1e9)
    const states = fly(shipAt(), () => false, 200, level)
    expect(states.some((s) => s.dead)).toBe(true)
  })

  it('is repeatable bit for bit under an arbitrary hold pattern', () => {
    const pattern = (k: number) => Math.sin(k * 0.37) + Math.sin(k * 0.05) > 0
    expect(fly(shipAt(2), pattern, 2000)).toEqual(fly(shipAt(2), pattern, 2000))
  })
})

describe('portals', () => {
  it('switch cube → ship → cube, and the cube lands after leaving the ship', () => {
    const level = makeLevel([portal(5, 'ship'), portal(30, 'cube')], 60)
    // Hold from 1 s to 2 s (inside the ship span: x = 10…20), release otherwise.
    const events: InputEvent[] = [
      { step: STEP_RATE, down: true },
      { step: 2 * STEP_RATE, down: false },
    ]
    const r = simulate(level, events)
    expect(r.finished).toBe(true)
    expect(r.final.mode).toBe('cube')
    expect(r.final.y).toBe(0)
    expect(r.final.onGround).toBe(true)
  })

  it('the ship really flies between the portals', () => {
    const level = makeLevel([portal(5, 'ship'), portal(30, 'cube')], 60)
    let s = initialState()
    let maxY = 0
    let sawShip = false
    for (let k = 0; k < 3 * STEP_RATE; k++) {
      s = step(s, k > STEP_RATE && k < 2 * STEP_RATE, level)
      if (s.mode === 'ship') sawShip = true
      maxY = Math.max(maxY, s.y)
    }
    expect(sawShip).toBe(true)
    expect(maxY).toBeGreaterThan(3)
  })

  it('shipSpans pairs each ship portal with the next cube portal', () => {
    const level = makeLevel([portal(5, 'ship'), portal(30, 'cube'), portal(50, 'ship'), portal(70, 'cube')], 100)
    expect(level.shipSpans).toEqual([
      [5, 31],
      [50, 71],
    ])
  })
})
