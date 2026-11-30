import { describe, expect, it } from 'vitest'
import { bandBins, DEFAULT_ONSET, detectOnsets, pickPeaks } from '../../src/analysis/onset.ts'
import { DEFAULT_STFT } from '../../src/analysis/stft.ts'
import { addNoise, clickTrack, mulberry32, sine, syntheticSong } from '../helpers/signals.ts'

const SR = 44100
const HOP_SEC = DEFAULT_STFT.hopSize / SR

/** For each detected time, distance to the nearest true click (seconds). */
function nearestErrors(detected: Float32Array, truth: number[]): number[] {
  return Array.from(detected, (t) => Math.min(...truth.map((c) => Math.abs(c - t))))
}

describe('onset detection: synthetic click track', () => {
  it.each([44100, 48000])('finds every click in every band, within ±1 hop (sr=%i)', (sr) => {
    const { signal, clickTimes } = clickTrack({ bpm: 120, durationSec: 10, sampleRate: sr })
    addNoise(signal, 0.02, 9)
    const result = detectOnsets(signal, sr, DEFAULT_STFT, DEFAULT_ONSET)
    for (const band of result.bands) {
      expect(band.times.length, `${band.name} count`).toBe(clickTimes.length)
      for (const err of nearestErrors(band.times, clickTimes)) {
        expect(err).toBeLessThanOrEqual(DEFAULT_STFT.hopSize / sr)
      }
    }
  })

  it('is unbiased: mean timing error under 1 ms across many random click tracks', () => {
    const rand = mulberry32(5)
    const errors: Record<string, number[]> = {}
    for (let trial = 0; trial < 10; trial++) {
      const { signal, clickTimes } = clickTrack({
        bpm: 97 + trial * 7,
        durationSec: 6,
        sampleRate: SR,
        offsetSec: 0.3 + rand() * 0.2,
        seed: trial,
      })
      addNoise(signal, 0.02, 100 + trial)
      for (const band of detectOnsets(signal, SR, DEFAULT_STFT, DEFAULT_ONSET).bands) {
        const signed = Array.from(band.times, (t) => {
          const c = clickTimes.reduce((best, x) => (Math.abs(x - t) < Math.abs(best - t) ? x : best))
          return t - c
        })
        ;(errors[band.name] ??= []).push(...signed)
      }
    }
    for (const [name, errs] of Object.entries(errors)) {
      const mean = errs.reduce((a, b) => a + b, 0) / errs.length
      expect(Math.abs(mean), `${name} mean bias`).toBeLessThan(0.001)
      expect(Math.max(...errs.map(Math.abs)), `${name} worst case`).toBeLessThan(0.005)
    }
  })

  it('does not depend on input level: the same track at −20 dB gives the same onsets', () => {
    const { signal, clickTimes } = clickTrack({ bpm: 140, durationSec: 8, sampleRate: SR })
    addNoise(signal, 0.02, 4)
    const quiet = signal.map((x) => x * 0.1)
    const result = detectOnsets(quiet, SR, DEFAULT_STFT, DEFAULT_ONSET)
    for (const band of result.bands) expect(band.times.length, band.name).toBe(clickTimes.length)
  })
})

describe('onset detection: no false onsets', () => {
  it.each([0.01, 0.05])('sine + white noise (σ=%f) gives zero onsets in every band', (sigma) => {
    const signal = addNoise(sine(20, SR, 440, 0.5), sigma, 3)
    for (const band of detectOnsets(signal, SR, DEFAULT_STFT, DEFAULT_ONSET).bands) {
      expect(Array.from(band.times), band.name).toEqual([])
    }
  })

  it('digital silence gives zero onsets', () => {
    for (const band of detectOnsets(new Float32Array(SR * 5), SR, DEFAULT_STFT, DEFAULT_ONSET).bands) {
      expect(band.times.length).toBe(0)
    }
  })
})

describe('onset helpers', () => {
  it('maps band edges in Hz to the bins whose centres lie inside the band', () => {
    // bin width = 44100 / 2048 ≈ 21.53 Hz → 40 Hz → bin 2 (43 Hz), 150 Hz → bin 6 (129 Hz)
    expect(bandBins(40, 150, 2048, 44100)).toEqual([2, 6])
    expect(() => bandBins(100, 105, 2048, 44100)).toThrow(RangeError)
  })

  it('pickPeaks: local max, threshold, minimum gap, one onset per plateau', () => {
    const flux = Float32Array.from([0, 1, 0, 0, 3, 3, 0, 0, 2, 0, 5, 0])
    const threshold = new Float32Array(flux.length).fill(0.5)
    // maxHalfWindow 1, minGap 1: peaks at 1, 4 (first of plateau), 8, 10
    expect(pickPeaks(flux, threshold, 1, 1)).toEqual([1, 4, 8, 10])
    // minGap 3: 1, 4 survive; 8 is 4 after 4 → ok; 10 is only 2 after 8 → dropped
    expect(pickPeaks(flux, threshold, 1, 3)).toEqual([1, 4, 8])
    // higher threshold removes the small ones
    expect(pickPeaks(flux, threshold.fill(2.5), 1, 1)).toEqual([4, 10])
  })

  it('reports frame timing consistent with the hop size', () => {
    const r = detectOnsets(new Float32Array(SR), SR, DEFAULT_STFT, DEFAULT_ONSET)
    expect(r.frameDuration).toBeCloseTo(HOP_SEC, 12)
    expect(r.bands.map((b) => b.name)).toEqual(['low', 'mid', 'high'])
  })
})

describe('onset detection: quiet sections of a loud song', () => {
  it('keeps the snares of a verse ~14 dB quieter than the chorus (γ must reach the quiet parts)', () => {
    const bpm = 138
    const partSec = 16
    const { signal, beatTimes } = syntheticSong({ parts: ['verse', 'chorus', 'verse'], partSec, bpm, sampleRate: SR })
    const result = detectOnsets(signal, SR, DEFAULT_STFT, DEFAULT_ONSET)
    // Each part restarts its drum loop on a kick, so snares are the odd beats *within* a part.
    const verseSnares = [0, 2].flatMap((p) =>
      beatTimes.filter((t) => t >= p * partSec && t < (p + 1) * partSec).filter((_, j) => j % 2 === 1),
    )
    for (const name of ['mid', 'high'] as const) {
      const times = Array.from(result.bands.find((b) => b.name === name)!.times)
      const hits = verseSnares.filter((s) => times.some((t) => Math.abs(t - s) <= 0.02)).length
      expect(hits / verseSnares.length, `${name} verse snares found`).toBeGreaterThanOrEqual(0.9)
    }
  })
})
