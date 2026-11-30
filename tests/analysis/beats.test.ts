import { describe, expect, it } from 'vitest'
import { refineBpm } from '../../src/analysis/beats.ts'
import { DEFAULT_STFT } from '../../src/analysis/stft.ts'
import { analyze, beatFMeasure } from '../helpers/analysis.ts'
import { addNoise, clickTrack, drumLoop } from '../helpers/signals.ts'

describe('beat tracking', () => {
  it.each([44100, 48000])('click track: every beat within ±1 hop (sr=%i)', (sr) => {
    const { signal, clickTimes } = clickTrack({ bpm: 128, durationSec: 20, sampleRate: sr })
    addNoise(signal, 0.01, 2)
    const { f, errors } = beatFMeasure(analyze(signal, sr).beats, clickTimes)
    expect(f).toBeGreaterThanOrEqual(0.98)
    for (const e of errors) expect(Math.abs(e)).toBeLessThanOrEqual(DEFAULT_STFT.hopSize / sr)
  })

  it.each([100, 150])('drum loop with hats at %i BPM: F-measure ≥ 0.95, unbiased', (bpm) => {
    const { signal, beatTimes } = drumLoop({ bpm, durationSec: 30, sampleRate: 44100, hats: true, seed: bpm })
    addNoise(signal, 0.01, 5)
    const { f, errors } = beatFMeasure(analyze(signal, 44100).beats, beatTimes)
    expect(f).toBeGreaterThanOrEqual(0.95)
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length
    expect(Math.abs(mean)).toBeLessThan(0.0015)
  })

  it('fills gaps: with 30% of hits removed, beats still land on the true beats', () => {
    const { signal, beatTimes } = drumLoop({ bpm: 120, durationSec: 30, sampleRate: 44100, dropout: 0.3, seed: 11 })
    addNoise(signal, 0.01, 6)
    expect(beatFMeasure(analyze(signal, 44100).beats, beatTimes).f).toBeGreaterThanOrEqual(0.95)
  })

  it('trims beats out of a silent intro and outro', () => {
    const loop = drumLoop({ bpm: 120, durationSec: 20, sampleRate: 44100, offsetSec: 0.25, seed: 3 })
    const signal = new Float32Array(30 * 44100)
    signal.set(loop.signal, 5 * 44100) // 5 s silence, 20 s drums, 5 s silence
    const beats = analyze(signal, 44100).beats
    expect(beats[0]).toBeGreaterThan(5)
    expect(beats[beats.length - 1]).toBeLessThan(25.1)
  })

  it('refineBpm: least-squares period, robust to a skipped beat', () => {
    const times = Float32Array.from({ length: 40 }, (_, i) => 1 + i * 0.5).filter((_, i) => i !== 17)
    expect(refineBpm(times, 0.5)).toBeCloseTo(120, 3)
  })
})
