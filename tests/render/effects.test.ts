import { describe, expect, it } from 'vitest'
import { effectsAt, envelope, lastIndexAtOrBefore, metronomeCues, type MusicCues } from '../../src/render/effects.ts'
import { ParticlePool } from '../../src/render/particles.ts'

const cues: MusicCues = {
  beats: Float32Array.from([1, 1.5, 2, 2.5]),
  kicks: Float32Array.from([1, 2]),
  sections: [
    { start: 0, end: 2, label: 'A', highEnergy: false },
    { start: 2, end: 10, label: 'B', highEnergy: true },
  ],
}

describe('beat envelopes', () => {
  it('peak at 1 on a beat and decay exponentially until the next', () => {
    expect(envelope(cues.beats, 1.5, 0.12)).toBe(1)
    expect(envelope(cues.beats, 1.5 + 0.12, 0.12)).toBeCloseTo(Math.exp(-1), 6)
    expect(envelope(cues.beats, 0.5, 0.12)).toBe(0) // before the first beat
  })

  it('binary search finds the latest event at or before t', () => {
    expect(lastIndexAtOrBefore(cues.beats, 0.9)).toBe(-1)
    expect(lastIndexAtOrBefore(cues.beats, 1)).toBe(0)
    expect(lastIndexAtOrBefore(cues.beats, 2.49)).toBe(2)
    expect(lastIndexAtOrBefore(cues.beats, 99)).toBe(3)
  })
})

describe('effects frame', () => {
  it('is a pure function of song time: same t → same frame (shake included)', () => {
    expect(effectsAt(cues, 2.03, false)).toEqual(effectsAt(cues, 2.03, false))
  })

  it('shakes on kicks, and not at all with reduced motion (pulses halved)', () => {
    const full = effectsAt(cues, 2.01, false)
    const reduced = effectsAt(cues, 2.01, true)
    expect(Math.hypot(full.shakeX, full.shakeY)).toBeGreaterThan(0.01)
    expect(reduced.shakeX).toBe(0)
    expect(reduced.shakeY).toBe(0)
    expect(reduced.beat).toBeCloseTo(full.beat / 2, 9)
  })

  it('reports the current section for tinting', () => {
    expect(effectsAt(cues, 1, false).section).toEqual({ label: 'A', highEnergy: false })
    expect(effectsAt(cues, 3, false).section).toEqual({ label: 'B', highEnergy: true })
  })

  it('no cues → a neutral frame', () => {
    expect(effectsAt(null, 5, false)).toEqual({ beat: 0, kick: 0, shakeX: 0, shakeY: 0, section: null })
  })

  it('metronome cues: a beat (and kick) every 60/bpm s', () => {
    const m = metronomeCues(120, 4)
    expect(Array.from(m.beats)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4])
  })
})

describe('particle pool', () => {
  const opts = { speed: [1, 2] as [number, number], angle: [0, 1] as [number, number], life: [0.5, 0.5] as [number, number], size: [0.1, 0.1] as [number, number], color: 0 }

  it('never holds more than its capacity (oldest slots are reused)', () => {
    const p = new ParticlePool(50)
    p.burst(0, 0, 120, opts, () => 0.5)
    expect(p.alive).toBe(50)
  })

  it('particles expire after their life and move with their velocity and gravity', () => {
    const p = new ParticlePool(10)
    p.emit({ x: 0, y: 0, vx: 2, vy: 0, life: 0.3, size: 0.1, color: 1, gravity: 10 })
    p.update(0.1)
    expect(p.x[0]).toBeCloseTo(0.2, 6)
    expect(p.vy[0]).toBeCloseTo(-1, 6)
    p.update(0.25)
    expect(p.alive).toBe(0)
  })
})
