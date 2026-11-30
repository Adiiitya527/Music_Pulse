import { describe, expect, it } from 'vitest'
import { analyze } from '../helpers/analysis.ts'
import { syntheticSong } from '../helpers/signals.ts'

describe('analysis pipeline', () => {
  it('is deterministic: same samples → identical result', () => {
    const { signal } = syntheticSong({ parts: ['verse', 'chorus'], partSec: 12, bpm: 132, sampleRate: 44100 })
    const a = analyze(signal, 44100)
    const b = analyze(signal.slice(), 44100)
    expect(b.bpm).toBe(a.bpm)
    expect(Array.from(b.beats)).toEqual(Array.from(a.beats))
    expect(b.sections.sections).toEqual(a.sections.sections)
    a.onsets.bands.forEach((band, i) => expect(Array.from(b.onsets.bands[i]!.times)).toEqual(Array.from(band.times)))
  })
})
