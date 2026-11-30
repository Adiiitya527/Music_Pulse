import { describe, expect, it } from 'vitest'
import { autocorrelation, autocorrelationNaive, sampleAt } from '../../src/analysis/autocorr.ts'
import { mulberry32 } from '../helpers/signals.ts'

describe('autocorrelation', () => {
  it.each([7, 100, 1000, 3001])('FFT version matches the direct sum (n=%i)', (n) => {
    const rand = mulberry32(n)
    const x = Float32Array.from({ length: n }, () => rand() * 2 - 1)
    const maxLag = Math.min(n - 1, 400)
    const fast = autocorrelation(x, maxLag)
    const slow = autocorrelationNaive(x, maxLag)
    expect(fast.length).toBe(maxLag + 1)
    for (let i = 0; i <= maxLag; i++) expect(fast[i]).toBeCloseTo(slow[i]!, 6)
  })

  it('peaks at the period of a pulse train', () => {
    const x = new Float32Array(1000)
    for (let i = 0; i < x.length; i += 37) x[i] = 1
    const r = autocorrelation(x, 100)
    let best = 1
    for (let k = 2; k <= 100; k++) if (r[k]! > r[best]!) best = k
    expect(best).toBe(37)
  })

  it('sampleAt interpolates linearly between lags', () => {
    const r = Float64Array.from([4, 2, 0])
    expect(sampleAt(r, 0.5)).toBeCloseTo(3)
    expect(sampleAt(r, 1.25)).toBeCloseTo(1.5)
    expect(sampleAt(r, 5)).toBe(0)
  })
})
