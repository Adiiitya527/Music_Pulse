import { describe, expect, it } from 'vitest'
import { analyzeSong, DEFAULT_ANALYSIS } from '../../src/analysis/pipeline.ts'
import type { InstrumentLayers } from '../../src/analysis/instruments.ts'
import type { Note } from '../../src/analysis/pitch.ts'
import type { Section } from '../../src/analysis/sections.ts'
import { SPEED } from '../../src/game/constants.ts'
import { simulate } from '../../src/game/physics.ts'
import { jumpPosition } from '../../src/levelgen/cues.ts'
import { genInputFrom, type GenInput } from '../../src/levelgen/events.ts'
import { DEFAULT_GEN, generateLevel, type GeneratedLevel } from '../../src/levelgen/generate.ts'
import { stereoRockSong } from '../helpers/stereo.ts'

/**
 * Hand-built inputs isolate each instrument rule: 120 BPM, a kick every 2 s (2 … 38 s), so every
 * jump has room on both sides and the drums alone decide *when* to jump. The instrument layers
 * are then written directly, to check *what* each one turns the jump into.
 */
const FD = 0.01
const DURATION = 40
const FRAMES = DURATION / FD

function section(start: number, end: number, energy: number, highEnergy = false): Section {
  return { start, end, label: 'A', loudnessDb: 0, density: 1, energy, highEnergy }
}

function baseInput(sections: Section[] = [section(0, DURATION, 0)]): GenInput {
  const beats = Float32Array.from({ length: DURATION * 2 + 1 }, (_, i) => i * 0.5)
  const kicks = Float32Array.from({ length: 19 }, (_, i) => 2 + 2 * i)
  return {
    duration: DURATION,
    bpm: 120,
    beats,
    bands: [{ name: 'low', times: kicks, strengths: new Float32Array(kicks.length).fill(1) }],
    sections,
    frameDuration: FD,
  }
}

interface LayerSpec {
  bass?: Note[]
  accents?: number[]
  activity?: number
  phrases?: { start: number; end: number }[]
  vocalMidi?: (t: number) => number
  source?: 'stereo' | 'mono-fallback'
}

function layers(s: LayerSpec): InstrumentLayers {
  const source = s.source ?? 'stereo'
  const vocalMidi = new Float32Array(FRAMES).fill(NaN)
  if (s.vocalMidi) {
    for (const p of s.phrases ?? []) {
      for (let f = Math.round(p.start / FD); f < Math.round(p.end / FD) && f < FRAMES; f++) vocalMidi[f] = s.vocalMidi(f * FD)
    }
  }
  return {
    stereoWidth: source === 'stereo' ? 0.3 : 0,
    bass: { midi: new Float32Array(FRAMES).fill(NaN), notes: s.bass ?? [] },
    guitar: { activity: new Float32Array(FRAMES).fill(s.activity ?? 0), accents: Float32Array.from(s.accents ?? []), source },
    vocals: { presence: new Float32Array(FRAMES), midi: vocalMidi, phrases: s.phrases ?? [], source },
  }
}

function withLayers(spec: LayerSpec, sections?: Section[]): GenInput {
  return { ...baseInput(sections), instruments: layers(spec) }
}

function expectSound(g: GeneratedLevel, label: string): void {
  expect(g.verify.ok, label).toBe(true)
  expect(simulate(g.level, g.verify.solution).finished, label).toBe(true)
}

const SEEDS = [1, 2, 3, 4, 5, 6]
const cubeJumps = (g: GeneratedLevel) => g.jumps.filter((j) => j.pattern !== 'consumed' && j.pattern !== 'gate' && j.pattern !== 'gateWide')

describe('instrument cues shape the level (hand-built layers)', () => {
  it('no layers, or instrumentFeatures off, gives the drums-only level exactly', () => {
    const plain = generateLevel(baseInput(), DEFAULT_GEN)
    const off = generateLevel(withLayers({ accents: [3, 7], phrases: [{ start: 2, end: 4 }, { start: 6, end: 8 }] }), {
      ...DEFAULT_GEN,
      instrumentFeatures: false,
    })
    expect(off.level.obstacles).toEqual(plain.level.obstacles)
    expect(plain.jumps.some((j) => j.cue)).toBe(false)
  })

  it('drums alone already give varied levels: pits and pads appear without any instrument layer', () => {
    const kinds = new Set<string>()
    for (const seed of SEEDS) {
      const g = generateLevel(baseInput(), { ...DEFAULT_GEN, seed })
      expectSound(g, `seed ${seed}`)
      for (const j of g.jumps) kinds.add(j.pattern)
    }
    expect(kinds.has('pit')).toBe(true)
    expect(kinds.has('padSpikes')).toBe(true)
  })

  it('a sung phrase coming in just before (or on) a jump → jump pad over spikes', () => {
    // Entries a quarter-beat before the kick (a pickup), as singers often do.
    const phrases = [5.75, 13.75, 21.75, 29.75].map((t) => ({ start: t, end: t + 1.5 }))
    let pads = 0
    for (const seed of SEEDS) {
      const g = generateLevel(withLayers({ phrases }), { ...DEFAULT_GEN, seed })
      expectSound(g, `seed ${seed}`)
      for (const j of g.jumps.filter((j) => j.cue === 'vocals')) {
        expect(j.pattern).toBe('padSpikes')
        expect(phrases.some((p) => p.start >= j.time - 0.5 && p.start <= j.time + 0.15), `pad at ${j.time}`).toBe(true)
        pads++
      }
    }
    expect(pads).toBeGreaterThan(SEEDS.length) // ≈ 0.7 × 4 phrases per seed
  })

  it('a guitar accent mid-jump → wide pit with the orb exactly where the cube is on the accent', () => {
    const accents = Array.from({ length: 19 }, (_, i) => 2 + 2 * i + 0.25)
    let orbs = 0
    for (const seed of SEEDS) {
      const g = generateLevel(withLayers({ accents }), { ...DEFAULT_GEN, seed, orbMinGapSec: 0 })
      expectSound(g, `seed ${seed}`)
      const pos = jumpPosition(0.25, SPEED)
      for (const j of g.jumps.filter((j) => j.pattern === 'pitOrb')) {
        expect(j.cue).toBe('guitar')
        const orb = g.level.obstacles.find((o) => o.kind === 'orb' && Math.abs(o.x - (j.time * SPEED + pos.dx)) < 1e-6)
        expect(orb, `orb for the jump at ${j.time}`).toBeDefined()
        expect(orb!.y).toBeCloseTo(pos.y, 9)
        orbs++
      }
    }
    expect(orbs).toBeGreaterThan(SEEDS.length)
  })

  it('orb pits are spaced at least orbMinGapSec apart (they are a highlight, and the costliest to verify)', () => {
    const accents = Array.from({ length: 19 }, (_, i) => 2 + 2 * i + 0.25)
    for (const seed of SEEDS) {
      const g = generateLevel(withLayers({ accents }), { ...DEFAULT_GEN, seed })
      const times = g.jumps.filter((j) => j.pattern === 'pitOrb').map((j) => j.time)
      expect(times.length).toBeGreaterThan(0)
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(DEFAULT_GEN.orbMinGapSec)
    }
  })

  it('in a mono file the guitar layer is not trusted: the level is exactly the one without guitar', () => {
    const accents = Array.from({ length: 19 }, (_, i) => 2 + 2 * i + 0.25)
    for (const seed of SEEDS) {
      const g = generateLevel(withLayers({ accents, activity: 1, source: 'mono-fallback' }), { ...DEFAULT_GEN, seed })
      const none = generateLevel(withLayers({ source: 'mono-fallback' }), { ...DEFAULT_GEN, seed })
      expect(g.jumps.some((j) => j.cue === 'guitar')).toBe(false)
      expect(g.level.obstacles).toEqual(none.level.obstacles)
    }
  })

  it('the bass stepping up → a platform as long as the new note; the bass resting → a pit', () => {
    // Notes on every kick, alternating low/high: every other kick is a rise of 5 semitones.
    // From 22 s on, the bass stops: those jumps are candidates for pits.
    const bass: Note[] = []
    for (let i = 0; i < 10; i++) bass.push({ start: 2 + 2 * i, end: 2 + 2 * i + 1.2, midi: i % 2 ? 45 : 40 })
    let steps = 0
    let pits = 0
    for (const seed of SEEDS) {
      const g = generateLevel(withLayers({ bass }), { ...DEFAULT_GEN, seed })
      expectSound(g, `seed ${seed}`)
      for (const j of g.jumps.filter((j) => j.cue === 'bass')) {
        if (j.pattern === 'step') {
          const note = bass.find((n) => Math.abs(n.start - j.time) < 0.01)!
          expect(note.midi).toBe(45)
          expect(j.extra?.stepLen).toBeCloseTo(Math.max(3, (note.end - j.time) * SPEED - 2), 6)
          steps++
        } else {
          expect(j.pattern).toBe('pit')
          expect(j.time).toBeGreaterThan(21.5)
          pits++
        }
      }
    }
    expect(steps).toBeGreaterThan(SEEDS.length)
    expect(pits).toBeGreaterThan(SEEDS.length)
  })

  it('busy guitar over a long gap → a roof between jumps (more often than with quiet guitar)', () => {
    // Both runs make the same random draws (the guitar only changes the threshold: 0.5 busy,
    // 0.2 quiet), so every quiet-guitar roof must also be in the busy-guitar level.
    let roofs = 0
    let quietRoofs = 0
    for (const seed of SEEDS) {
      const busy = generateLevel(withLayers({ accents: [1], activity: 0.9 }), { ...DEFAULT_GEN, seed })
      expectSound(busy, `seed ${seed}`)
      for (const f of busy.fillers) {
        expect(f.kind).toBe('roof') // normal tier
        expect(f.x1 - f.x0).toBeGreaterThanOrEqual(3)
        const before = busy.jumps.filter((j) => j.time * SPEED < f.x0).at(-1)!
        const after = busy.jumps.find((j) => j.time * SPEED > f.x1)!
        expect(after.time - before.time).toBeGreaterThanOrEqual(1.3)
      }
      roofs += busy.fillers.length
      const quiet = generateLevel(withLayers({ accents: [1], activity: 0.2 }), { ...DEFAULT_GEN, seed })
      expectSound(quiet, `quiet seed ${seed}`)
      for (const f of quiet.fillers) expect(busy.fillers.some((b) => b.x0 === f.x0 && b.x1 === f.x1), `seed ${seed} roof at ${f.x0}`).toBe(true)
      quietRoofs += quiet.fillers.length
    }
    expect(roofs).toBeGreaterThan(SEEDS.length)
    expect(roofs).toBeGreaterThan(quietRoofs)
  })

  it('in a ship corridor the gate gaps follow the vocal melody (higher note, higher gap)', () => {
    const sections = [section(0, 10, 0), section(10, 30, 1.5, true), section(30, DURATION, 0)]
    const phrases = [{ start: 2, end: 9 }, { start: 10, end: 30 }]
    const spec: LayerSpec = { phrases, vocalMidi: (t) => 55 + Math.floor((t - 10) / 2) } // one semitone up every 2 s
    const g = generateLevel(withLayers(spec, sections), { ...DEFAULT_GEN, shipChance: 1 })
    expectSound(g, 'vocal gates')
    const gates = g.jumps.filter((j) => j.pattern === 'gate' || j.pattern === 'gateWide')
    expect(gates.length).toBeGreaterThan(3)
    for (const j of gates) expect(j.cue).toBe('vocals')
    for (let i = 1; i < gates.length; i++) expect(gates[i]!.gapCenter!).toBeGreaterThanOrEqual(gates[i - 1]!.gapCenter!)
    expect(gates.at(-1)!.gapCenter!).toBeGreaterThan(gates[0]!.gapCenter!)
  })

  it('drum-chosen patterns never repeat three times in a row', () => {
    for (const seed of SEEDS) {
      const kinds = cubeJumps(generateLevel(baseInput(), { ...DEFAULT_GEN, seed })).map((j) => j.pattern)
      for (let i = 2; i < kinds.length; i++) expect(kinds[i] === kinds[i - 1] && kinds[i] === kinds[i - 2], `seed ${seed} at ${i}`).toBe(false)
    }
  })

  it('same layers + same seed → the same level', () => {
    const spec: LayerSpec = {
      bass: [{ start: 2, end: 3, midi: 40 }, { start: 4, end: 5.5, midi: 45 }],
      accents: [6.25, 10.25, 14.25],
      activity: 0.9,
      phrases: [{ start: 18, end: 20 }, { start: 26, end: 28 }],
    }
    const a = generateLevel(withLayers(spec), { ...DEFAULT_GEN, seed: 7 })
    const b = generateLevel(withLayers(spec), { ...DEFAULT_GEN, seed: 7 })
    expect(b.level.obstacles).toEqual(a.level.obstacles)
    expect(b.jumps.map((j) => [j.pattern, j.cue])).toEqual(a.jumps.map((j) => [j.pattern, j.cue]))
  })
})

describe('instrument cues from a real analysis (synthetic stereo rock song)', () => {
  const SR = 44100
  const inputFor = (mono: boolean): GenInput => {
    const s = stereoRockSong({ sampleRate: SR, mono })
    return genInputFrom(analyzeSong(s.mid, SR, DEFAULT_ANALYSIS, undefined, mono ? null : s.side))
  }

  it('stereo: guitar/bass/vocal cues appear, every level is proven and replays; mono: no guitar cues', () => {
    const stereo = inputFor(false)
    const mono = inputFor(true)
    const used = new Set<string>()
    // This song's bass moves on the off-beats while the jumps sit on the kicks, so a bass cue is
    // rare here (only where a jump falls on an off-beat): 8 seeds make sure it shows up.
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const g = generateLevel(stereo, { ...DEFAULT_GEN, seed })
      expectSound(g, `stereo seed ${seed}`)
      for (const j of g.jumps) if (j.cue) used.add(j.cue)
      const m = generateLevel(mono, { ...DEFAULT_GEN, seed })
      expectSound(m, `mono seed ${seed}`)
      expect(m.jumps.some((j) => j.cue === 'guitar')).toBe(false)
      expect(m.level.obstacles.some((o) => o.kind === 'orb')).toBe(false)
    }
    expect([...used].sort()).toEqual(['bass', 'guitar', 'vocals'])
  }, 120000)
})
