import { describe, expect, it } from 'vitest'
import { STEP_RATE } from '../../src/game/constants.ts'
import { testLevel } from '../../src/game/level.ts'
import { GameLoop } from '../../src/game/loop.ts'
import { simulate } from '../../src/game/physics.ts'
import { mulberry32 } from '../helpers/signals.ts'

const level = testLevel(60)

/** Press/release song times: each solution jump held for 80 ms, plus a few stray taps. */
function humanInputs(offsetSec: number): { t: number; down: boolean }[] {
  const out: { t: number; down: boolean }[] = []
  for (const j of level.solution!) out.push({ t: j + offsetSec, down: true }, { t: j + offsetSec + 0.08, down: false })
  return out.sort((a, b) => a.t - b.t)
}

/**
 * Drives a GameLoop the way the browser does: at each frame time F, first deliver the input
 * events that happened since the previous frame, then advance to F.
 */
function play(frameTimes: number[], inputs: { t: number; down: boolean }[]): GameLoop {
  const loop = new GameLoop(level)
  let next = 0
  for (const f of frameTimes) {
    while (next < inputs.length && inputs[next]!.t <= f) {
      loop.input(inputs[next]!.t, inputs[next]!.down)
      next++
    }
    loop.advanceTo(f)
    if (loop.done) break
  }
  return loop
}

function frames(durationSec: number, nextDelta: () => number): number[] {
  const out: number[] = []
  for (let t = 0; t < durationSec; t += nextDelta()) out.push(t)
  out.push(durationSec)
  return out
}

describe('game loop: the audio clock, not the frame rate, decides the outcome', () => {
  const duration = level.length / 10 + 1
  const rand = mulberry32(42)
  const schedules: Record<string, number[]> = {
    '60 Hz': frames(duration, () => 1 / 60),
    '144 Hz': frames(duration, () => 1 / 144),
    '30 Hz': frames(duration, () => 1 / 30),
    'jittery 4–50 ms, with stalls': frames(duration, () => (rand() < 0.02 ? 0.25 : 0.004 + rand() * 0.046)),
  }

  it.each([0, 0.025, -0.03])('identical final state and replay for every frame schedule (jump offset %f s)', (offset) => {
    const inputs = humanInputs(offset)
    const results = Object.entries(schedules).map(([name, f]) => ({ name, loop: play(f, inputs) }))
    const ref = results[0]!.loop
    for (const { name, loop } of results) {
      expect(loop.state, name).toEqual(ref.state)
      expect(loop.recorded, name).toEqual(ref.recorded)
    }
    expect(ref.state.finished).toBe(true)
  })

  it('a death happens at the same step on every schedule', () => {
    const inputs = humanInputs(0.12) // way too late: must die
    const steps = Object.values(schedules).map((f) => play(f, inputs).state)
    expect(steps[0]!.dead).toBe(true)
    for (const s of steps) expect(s).toEqual(steps[0])
  })

  it('replaying the recorded inputs headless reproduces the live run bit for bit', () => {
    const live = play(schedules['jittery 4–50 ms, with stalls']!, humanInputs(0.02))
    const replay = simulate(level, live.recorded)
    expect(replay.final).toEqual(live.state)
  })

  it('an input that arrives late (for an already-simulated step) applies at the next step', () => {
    const loop = new GameLoop(level)
    loop.advanceTo(1.0)
    loop.input(0.9, true) // 0.9 s is in the past
    loop.advanceTo(1.1)
    expect(loop.recorded[0]!.step).toBe(Math.floor(1.0 * STEP_RATE))
  })

  it('alpha interpolates within the current step', () => {
    const loop = new GameLoop(level)
    loop.advanceTo(0.5)
    const t = 0.5 + 0.5 / STEP_RATE
    expect(loop.alpha(t)).toBeCloseTo(0.5, 6)
    expect(loop.state.step).toBe(120)
  })
})
