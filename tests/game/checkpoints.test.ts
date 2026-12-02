import { describe, expect, it } from 'vitest'
import { SPEED, STEP_RATE } from '../../src/game/constants.ts'
import { checkpointState, findCheckpoints, MIN_CHECKPOINT_SPACING_SEC } from '../../src/game/checkpoints.ts'
import { testLevel, type Level } from '../../src/game/level.ts'
import { GameLoop } from '../../src/game/loop.ts'
import { simulate, step } from '../../src/game/physics.ts'
import { genInputFrom } from '../../src/levelgen/events.ts'
import { DEFAULT_GEN, generateLevel } from '../../src/levelgen/generate.ts'
import { DEFAULT_VERIFY, verifyLevel } from '../../src/levelgen/verify.ts'
import { analyze } from '../helpers/analysis.ts'
import { syntheticSong } from '../helpers/signals.ts'

const { signal } = syntheticSong({ parts: ['verse', 'chorus', 'verse', 'chorus'], partSec: 16, bpm: 120, sampleRate: 44100 })
const input = genInputFrom(analyze(signal, 44100))
const levels: [string, Level][] = [
  ['test level', testLevel(64)],
  ['generated, cube only', generateLevel(input, { ...DEFAULT_GEN, seed: 1, shipChance: 0 }).level],
  ['generated, with ship corridors', generateLevel(input, { ...DEFAULT_GEN, seed: 3, shipChance: 1 }).level],
]

describe('checkpoints', () => {
  it.each(levels)('%s: has checkpoints, increasing, at least 4 s apart, never inside a ship corridor', (_, level) => {
    const cps = findCheckpoints(level, SPEED)
    expect(cps.length).toBeGreaterThan(1)
    for (let i = 1; i < cps.length; i++) expect(cps[i]!.x - cps[i - 1]!.x).toBeGreaterThanOrEqual(MIN_CHECKPOINT_SPACING_SEC * SPEED)
    for (const c of cps) for (const [a, b] of level.shipSpans ?? []) expect(c.x < a || c.x > b).toBe(true)
  })

  it.each(levels)('%s: the rest of the level is proven beatable from every checkpoint', (_, level) => {
    for (const c of findCheckpoints(level, SPEED)) {
      const v = verifyLevel(level, DEFAULT_VERIFY, c.step)
      expect(v.beatable, `checkpoint at x=${c.x.toFixed(1)}`).toBe(true)
      expect(v.ok, `checkpoint at x=${c.x.toFixed(1)}: fair windows`).toBe(true)
    }
  })

  it.each(levels.slice(1))('%s: the verified solution passes each checkpoint in exactly the respawn state', (_, level) => {
    const events = verifyLevel(level).solution
    for (const c of findCheckpoints(level, SPEED)) {
      const r = simulate(level, events, c.step)
      const want = checkpointState(c)
      // Everything the physics reads (visual-only rotation fields aside) is identical.
      expect({ step: r.final.step, x: r.final.x, y: r.final.y, vy: r.final.vy, onGround: r.final.onGround, mode: r.final.mode, dead: r.final.dead }).toEqual({
        step: want.step,
        x: want.x,
        y: want.y,
        vy: want.vy,
        onGround: want.onGround,
        mode: want.mode,
        dead: want.dead,
      })
    }
  })

  it('a run resumed from a checkpoint finishes and replays bit for bit', () => {
    const level = levels[2]![1]
    const events = verifyLevel(level).solution
    const cp = findCheckpoints(level, SPEED)[1]!
    const after = events.filter((e) => e.step >= cp.step)
    // Live: a GameLoop started at the checkpoint, fed the remaining inputs at their song times.
    const loop = new GameLoop(level, checkpointState(cp))
    for (const e of after) loop.input((e.step + 0.5) / STEP_RATE, e.down)
    // advanceTo runs at most 10 s of physics per call (a safety valve), so advance like frames do.
    for (let t = cp.step / STEP_RATE; t <= level.length / SPEED + 2 && !loop.done; t += 1 / 60) loop.advanceTo(t)
    expect(loop.state.finished).toBe(true)
    // Headless replay from the same checkpoint gives the identical final state.
    expect(simulate(level, loop.recorded, Infinity, checkpointState(cp)).final).toEqual(loop.state)
  })

  it('respawn state is a grounded cube that stays put on the ground', () => {
    const level = levels[1]![1]
    const c = findCheckpoints(level, SPEED)[0]!
    const s = step(checkpointState(c), false, level)
    expect(s.y).toBe(0)
    expect(s.onGround).toBe(true)
    expect(s.dead).toBe(false)
  })
})
