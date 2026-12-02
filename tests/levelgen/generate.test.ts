import { describe, expect, it } from 'vitest'
import { SPEED, STEP_RATE } from '../../src/game/constants.ts'
import { simulate, tapsToInputs } from '../../src/game/physics.ts'
import { genInputFrom, type GenInput } from '../../src/levelgen/events.ts'
import { DEFAULT_GEN, generateLevel } from '../../src/levelgen/generate.ts'
import { verifyLevel } from '../../src/levelgen/verify.ts'
import { analyze } from '../helpers/analysis.ts'
import { syntheticSong } from '../helpers/signals.ts'

const SR = 44100
const PART = 16

/** Analyse each synthetic song once; generation is what's under test. */
const inputs = new Map<number, GenInput>()
function songInput(bpm: number): GenInput {
  if (!inputs.has(bpm)) {
    const { signal } = syntheticSong({ parts: ['verse', 'chorus', 'verse', 'chorus'], partSec: PART, bpm, sampleRate: SR })
    inputs.set(bpm, genInputFrom(analyze(signal, SR)))
  }
  return inputs.get(bpm)!
}

describe('generated levels are proven beatable', () => {
  it.each([100, 138, 170])('%i BPM, seeds 1–10: verified, fair, and the solution replays to the finish', (bpm) => {
    for (let seed = 1; seed <= 10; seed++) {
      const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed })
      expect(g.verify.ok, `seed ${seed}`).toBe(true)
      expect(Math.min(...g.verify.jumps.map((j) => j.windowSteps))).toBeGreaterThanOrEqual(DEFAULT_GEN.verify.minWindowSteps)
      expect(simulate(g.level, g.verify.solution).finished, `seed ${seed}`).toBe(true)
      expect(g.jumps.length).toBeGreaterThan(20)
    }
  })

  it('tapping on the music beats the level: every drum jump, orbs on their beat, never on a pad', () => {
    // Cube levels only: ship gates are flown through, not tapped. A pad launches the cube by
    // itself (tapping there would jump over the pad, into its spikes); an orb pit needs a second
    // tap, on the hit the orb was placed for (the orb sits where the cube is at that moment).
    for (const bpm of [100, 138, 170]) {
      for (let seed = 1; seed <= 5; seed++) {
        const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed, shipChance: 0 })
        const taps: number[] = []
        for (const j of g.jumps) {
          if (j.pattern === 'padSpikes') continue
          taps.push(j.time)
          if (j.pattern === 'pitOrb') taps.push(j.time + j.extra!.orbDx! / SPEED)
        }
        const r = simulate(g.level, tapsToInputs(taps.map((t) => t + 0.5 / STEP_RATE), STEP_RATE))
        expect(r.finished, `${bpm} BPM seed ${seed}: died at x=${r.final.x.toFixed(1)}`).toBe(true)
      }
    }
  })

  it('segment-by-segment verification agrees with verifying the whole level at once', () => {
    for (const bpm of [100, 170]) {
      for (let seed = 1; seed <= 5; seed++) {
        const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed })
        const full = verifyLevel(g.level)
        expect(full.ok).toBe(true)
        expect(full.jumps.map((j) => [j.takeoffStep, j.windowSteps])).toEqual(
          g.verify.jumps.map((j) => [j.takeoffStep, j.windowSteps]),
        )
      }
    }
  })

  it('every level uses the new obstacles, even with quiet verses and ship choruses', () => {
    // Regression: verses were 'quiet' (spikes only) and choruses flew as a ship, so real songs
    // showed almost none of the new obstacles. Now pits and pads appear in every level.
    for (const bpm of [100, 138, 170]) {
      for (let seed = 1; seed <= 5; seed++) {
        const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed })
        const cube = g.jumps.filter((j) => !['gate', 'gateWide', 'consumed'].includes(j.pattern))
        const fresh = cube.filter((j) => ['pit', 'pitOrb', 'padSpikes'].includes(j.pattern))
        const label = `${bpm} BPM seed ${seed}`
        expect(fresh.length / cube.length, label).toBeGreaterThanOrEqual(0.12)
        expect(cube.some((j) => j.pattern === 'padSpikes'), label).toBe(true)
        expect(cube.some((j) => j.pattern === 'pit'), label).toBe(true)
      }
    }
  })
})

describe('generated levels follow the music', () => {
  it('every jump sits on a beat or half-beat (within one physics step)', () => {
    const input = songInput(138)
    const grid: number[] = []
    for (let i = 0; i < input.beats.length; i++) {
      grid.push(input.beats[i]!)
      if (i + 1 < input.beats.length) grid.push((input.beats[i]! + input.beats[i + 1]!) / 2)
    }
    const g = generateLevel(input, { ...DEFAULT_GEN, seed: 3 })
    for (const j of g.jumps) {
      const d = Math.min(...grid.map((t) => Math.abs(t - j.time)))
      expect(d).toBeLessThanOrEqual(1 / STEP_RATE)
    }
  })

  it('choruses (high energy) get more cube jumps than verses', () => {
    // Cube density only: a chorus that becomes a ship corridor trades jumps for gates and drops
    // the jumps around its portals, so it's compared with ship mode off (corridors have own tests).
    for (const bpm of [100, 138, 170]) {
      const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed: 1, shipChance: 0 })
      const per = [0, 1, 2, 3].map((p) => g.jumps.filter((j) => j.time >= p * PART && j.time < (p + 1) * PART).length)
      expect(per[1]! + per[3]!, `${bpm} BPM: ${per.join('/')}`).toBeGreaterThan(per[0]! + per[2]!)
    }
  })

  it('no obstacles in the lead-in', () => {
    const g = generateLevel(songInput(138), DEFAULT_GEN)
    const first = g.level.obstacles.find((o) => o.kind !== 'deco')!
    expect(first.x).toBeGreaterThanOrEqual(DEFAULT_GEN.leadInSec * 10)
  })
})

describe('seeded determinism', () => {
  it('same input + same seed → identical level', () => {
    const a = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 42 })
    const b = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 42 })
    expect(b.level).toEqual(a.level)
    expect(b.changes).toEqual(a.changes)
  })

  it('a different seed → a different level for the same song', () => {
    const a = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 1 })
    const b = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 2 })
    expect(b.level.obstacles).not.toEqual(a.level.obstacles)
  })
})

describe('repair loop', () => {
  /** Strong hits on every 8th note at 200 BPM in a high-energy section: far too dense as-is. */
  function crowdedInput(): GenInput {
    const beatSec = 60 / 200
    const beats = Float32Array.from({ length: 45 }, (_, i) => 1 + i * beatSec)
    const times = Float32Array.from({ length: 89 }, (_, i) => 1 + (i * beatSec) / 2)
    return {
      duration: 15,
      bpm: 200,
      beats,
      bands: [{ name: 'low', times, strengths: new Float32Array(times.length).fill(3) }],
      sections: [{ start: 0, end: 15, label: 'A', loudnessDb: 0, density: 1, energy: 2, highEnergy: true }],
    }
  }

  it('repairs an over-dense level until it passes, and logs every change', () => {
    // minGapSec 0.3 lets jumps through that physics can't chain (a jump lasts 0.446 s).
    // (With the default 0.5 s gap this same input needs no repairs at all.)
    const g = generateLevel(crowdedInput(), { ...DEFAULT_GEN, seed: 7, minGapSec: 0.3 })
    expect(g.changes.length).toBeGreaterThan(0)
    expect(g.verify.ok).toBe(true)
    expect(simulate(g.level, g.verify.solution).finished).toBe(true)
    for (const c of g.changes) {
      expect(['downgrade', 'move', 'remove']).toContain(c.action)
      expect(c.reason.length).toBeGreaterThan(0)
    }
  }, 30_000)

  it('with the default spacing, the same crowded input needs no repairs', () => {
    expect(generateLevel(crowdedInput(), { ...DEFAULT_GEN, seed: 7 }).changes).toEqual([])
  })
})

describe('ship corridors', () => {
  it.each([100, 138, 170])('%i BPM: a chorus becomes a verified ship corridor whose solution replays', (bpm) => {
    for (let seed = 1; seed <= 4; seed++) {
      const g = generateLevel(songInput(bpm), { ...DEFAULT_GEN, seed, shipChance: 1 })
      expect(g.shipSpans.length, `seed ${seed}`).toBeGreaterThan(0)
      expect(g.verify.ok).toBe(true)
      expect(simulate(g.level, g.level.solutionEvents!).finished, `seed ${seed}`).toBe(true)
      // Two portals per corridor, and the game sees the same spans.
      const portals = g.level.obstacles.filter((o) => o.kind === 'portal')
      expect(portals).toHaveLength(2 * g.shipSpans.length)
      expect(g.level.shipSpans).toHaveLength(g.shipSpans.length)
    }
  })

  it('gates sit inside the corridor, and no platform crosses a ship portal', () => {
    const g = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 2, shipChance: 1 })
    for (const j of g.jumps.filter((j) => j.pattern.startsWith('gate'))) {
      expect(g.shipSpans.some(([a, b]) => j.time >= a && j.time <= b)).toBe(true)
    }
    for (const [ts] of g.shipSpans) {
      const px = ts * 10
      const crossing = g.level.obstacles.filter((o) => o.kind === 'block' && o.y === 0 && o.x < px && o.x + o.w > px)
      expect(crossing).toEqual([])
    }
  })

  it('without instrument cues, the gap follows the drums: low on kicks, high on snares', () => {
    const g = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 1, shipChance: 1, instrumentFeatures: false })
    const gates = g.jumps.filter((j) => j.pattern === 'gate')
    expect(gates.length).toBeGreaterThan(5)
    for (const j of gates) expect(j.gapCenter).toBe(j.hit.kind === 'kick' ? 2 : 4.5)
  })

  it('same seed → same corridors (determinism holds with ship mode)', () => {
    const a = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 9, shipChance: 1 })
    const b = generateLevel(songInput(138), { ...DEFAULT_GEN, seed: 9, shipChance: 1 })
    expect(b.level).toEqual(a.level)
  })
})
