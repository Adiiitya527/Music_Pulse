import { describe, expect, it } from 'vitest'
import { binFrequency, frameCount, hannWindow, stft } from '../../src/analysis/stft.ts'
import { sine } from '../helpers/signals.ts'

const SR = 44100

describe('STFT', () => {
  it('produces floor(len/hop)+1 frames of N/2+1 bins', () => {
    const signal = new Float32Array(SR) // 1 s
    const frames = stft(signal, { frameSize: 2048, hopSize: 512 })
    expect(frames.length).toBe(frameCount(SR, 512))
    expect(frames.length).toBe(Math.floor(44100 / 512) + 1)
    expect(frames[0]!.length).toBe(1025)
  })

  it('periodic Hann window: zero at n=0, 1 at the centre, sums to N/2', () => {
    const w = hannWindow(2048)
    expect(w[0]).toBe(0)
    expect(w[1024]).toBeCloseTo(1, 12)
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1024, 9)
  })

  it('puts a bin-centred sine in the right bin with magnitude ≈ amplitude', () => {
    const n = 2048
    const k0 = 100
    const freq = binFrequency(k0, n, SR) // ≈ 2153 Hz, exactly on bin 100
    const amp = 0.5
    const frames = stft(sine(1, SR, freq, amp), { frameSize: n, hopSize: 512 })
    const mid = frames[Math.floor(frames.length / 2)]!
    let peak = 0
    for (let k = 1; k < mid.length; k++) if (mid[k]! > mid[peak]!) peak = k
    expect(peak).toBe(k0)
    expect(mid[k0]).toBeCloseTo(amp, 4)
    // Hann main lobe is ±2 bins wide; the immediate neighbours hold half the peak.
    expect(mid[k0 + 1]).toBeCloseTo(amp / 2, 4)
    // Far from the peak, leakage is tiny.
    expect(mid[k0 + 20]!).toBeLessThan(1e-4)
  })

  it('places an impulse in the frame centred on it (frame t is centred at t·hop)', () => {
    const hop = 512
    const signal = new Float32Array(SR)
    const t0 = 40
    signal[t0 * hop] = 1
    const frames = stft(signal, { frameSize: 2048, hopSize: hop })
    const energy = frames.map((f) => f.reduce((a, b) => a + b, 0))
    let best = 0
    for (let t = 1; t < energy.length; t++) if (energy[t]! > energy[best]!) best = t
    expect(best).toBe(t0)
  })
})
