import { describe, expect, it } from 'vitest'
import { analyze } from '../helpers/analysis.ts'
import { addNoise, clickTrack, drumLoop } from '../helpers/signals.ts'

const SR = 44100
const TEMPI = [90, 100, 120, 140, 160, 175]

describe('tempo (±1 BPM)', () => {
  it.each(TEMPI)('click track at %i BPM', (bpm) => {
    const { signal } = clickTrack({ bpm, durationSec: 30, sampleRate: SR })
    addNoise(signal, 0.01, bpm)
    expect(Math.abs(analyze(signal, SR).bpm - bpm)).toBeLessThanOrEqual(1)
  })

  it.each(TEMPI)('kick/snare loop with 8th-note hats at %i BPM → quarter-note tempo, not double', (bpm) => {
    const { signal } = drumLoop({ bpm, durationSec: 30, sampleRate: SR, hats: true, seed: bpm })
    addNoise(signal, 0.01, 3)
    expect(Math.abs(analyze(signal, SR).bpm - bpm)).toBeLessThanOrEqual(1)
  })

  it.each(TEMPI)('humanised loop (±10 ms jitter) at %i BPM', (bpm) => {
    const { signal } = drumLoop({ bpm, durationSec: 30, sampleRate: SR, hats: true, jitterSec: 0.01, seed: bpm + 1 })
    addNoise(signal, 0.01, 4)
    expect(Math.abs(analyze(signal, SR).bpm - bpm)).toBeLessThanOrEqual(1)
  })

  it('folds a 175 BPM loop up from the 87.5 BPM octave (explicit half/double handling)', () => {
    const { signal } = drumLoop({ bpm: 175, durationSec: 30, sampleRate: SR, seed: 9 })
    const r = analyze(signal, SR)
    expect(r.tempo.folded).toBe(true)
    expect(Math.abs(r.bpm - 175)).toBeLessThanOrEqual(1)
  })
})
