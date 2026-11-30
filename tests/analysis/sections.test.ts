import { describe, expect, it } from 'vitest'
import { analyze } from '../helpers/analysis.ts'
import { addNoise, drumLoop, syntheticSong } from '../helpers/signals.ts'

const SR = 44100

describe('sections', () => {
  it('quiet → loud → quiet: boundaries within ±1 s, loud part flagged high-energy', () => {
    const { signal, boundaries } = syntheticSong({ parts: ['verse', 'chorus', 'verse'], partSec: 20, bpm: 120, sampleRate: SR })
    const { sections } = analyze(signal, SR).sections
    expect(sections.length).toBe(3)
    sections.slice(1).forEach((s, i) => expect(Math.abs(s.start - boundaries[i]!)).toBeLessThanOrEqual(1))
    expect(sections.map((s) => s.highEnergy)).toEqual([false, true, false])
  })

  it('verse/chorus/verse/chorus: repeated parts share a label', () => {
    const { signal, boundaries } = syntheticSong({
      parts: ['verse', 'chorus', 'verse', 'chorus'],
      partSec: 16,
      bpm: 140,
      sampleRate: SR,
    })
    const { sections } = analyze(signal, SR).sections
    expect(sections.map((s) => s.label).join('')).toBe('ABAB')
    sections.slice(1).forEach((s, i) => expect(Math.abs(s.start - boundaries[i]!)).toBeLessThanOrEqual(1))
    expect(sections.map((s) => s.highEnergy)).toEqual([false, true, false, true])
  })

  it('a uniform loop is a single section', () => {
    const { signal } = drumLoop({ bpm: 128, durationSec: 60, sampleRate: SR, hats: true })
    addNoise(signal, 0.01, 1)
    const { sections } = analyze(signal, SR).sections
    expect(sections.length).toBe(1)
    expect(sections[0]!.highEnergy).toBe(false)
  })
})
