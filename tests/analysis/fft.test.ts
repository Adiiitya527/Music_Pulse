import { describe, expect, it } from 'vitest'
import { FFT, RealFFT } from '../../src/analysis/fft.ts'
import { mulberry32 } from '../helpers/signals.ts'

/** Reference O(N²) DFT straight from the definition, computed in float64. */
function naiveDft(re: Float64Array, im: Float64Array): [Float64Array, Float64Array] {
  const n = re.length
  const outRe = new Float64Array(n)
  const outIm = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    let sr = 0
    let si = 0
    for (let t = 0; t < n; t++) {
      // Reduce k·t mod n first so the angle stays small and accurate.
      const angle = (-2 * Math.PI * ((k * t) % n)) / n
      const c = Math.cos(angle)
      const s = Math.sin(angle)
      sr += re[t] * c - im[t] * s
      si += re[t] * s + im[t] * c
    }
    outRe[k] = sr
    outIm[k] = si
  }
  return [outRe, outIm]
}

function randomComplex(n: number, seed: number): [Float64Array, Float64Array] {
  const rand = mulberry32(seed)
  const re = new Float64Array(n)
  const im = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    re[i] = rand() * 2 - 1
    im[i] = rand() * 2 - 1
  }
  return [re, im]
}

/** max_k |A[k] − B[k]| / max_k |B[k]| — error relative to the spectrum's scale. */
function maxRelativeError(aRe: Float64Array, aIm: Float64Array, bRe: Float64Array, bIm: Float64Array): number {
  let maxErr = 0
  let maxMag = 0
  for (let i = 0; i < aRe.length; i++) {
    maxErr = Math.max(maxErr, Math.hypot(aRe[i] - bRe[i], aIm[i] - bIm[i]))
    maxMag = Math.max(maxMag, Math.hypot(bRe[i], bIm[i]))
  }
  return maxErr / maxMag
}

describe('FFT', () => {
  it.each([2, 4, 8, 16, 64, 256, 1024, 2048])('matches the naive DFT for N=%i (rel. error < 1e-6)', (n) => {
    const [re, im] = randomComplex(n, n)
    const [refRe, refIm] = naiveDft(re, im)
    new FFT(n).forward(re, im)
    expect(maxRelativeError(re, im, refRe, refIm)).toBeLessThan(1e-6)
  })

  it('round-trips: inverse(forward(x)) ≈ x', () => {
    const n = 2048
    const [re, im] = randomComplex(n, 42)
    const origRe = re.slice()
    const origIm = im.slice()
    const fft = new FFT(n)
    fft.forward(re, im)
    fft.inverse(re, im)
    expect(maxRelativeError(re, im, origRe, origIm)).toBeLessThan(1e-12)
  })

  it("satisfies Parseval's theorem: Σ|x|² = (1/N)·Σ|X|²", () => {
    const n = 1024
    const [re, im] = randomComplex(n, 7)
    let timeEnergy = 0
    for (let i = 0; i < n; i++) timeEnergy += re[i] ** 2 + im[i] ** 2
    new FFT(n).forward(re, im)
    let freqEnergy = 0
    for (let i = 0; i < n; i++) freqEnergy += re[i] ** 2 + im[i] ** 2
    expect(freqEnergy / n).toBeCloseTo(timeEnergy, 9)
  })

  it('puts a pure cosine at exactly bins k and N−k', () => {
    const n = 256
    const k0 = 13
    const re = new Float64Array(n)
    const im = new Float64Array(n)
    for (let t = 0; t < n; t++) re[t] = Math.cos((2 * Math.PI * k0 * t) / n)
    new FFT(n).forward(re, im)
    for (let k = 0; k < n; k++) {
      const mag = Math.hypot(re[k], im[k])
      const expected = k === k0 || k === n - k0 ? n / 2 : 0
      expect(mag).toBeCloseTo(expected, 9)
    }
  })

  it('rejects sizes that are not powers of two', () => {
    expect(() => new FFT(1000)).toThrow(RangeError)
    expect(() => new FFT(1)).toThrow(RangeError)
  })
})

describe('RealFFT', () => {
  it.each([4, 8, 64, 1024, 2048])('matches the complex FFT on real input, bins 0…N/2 (N=%i)', (n) => {
    const rand = mulberry32(n + 1)
    const x = Float64Array.from({ length: n }, () => rand() * 2 - 1)
    const re = x.slice()
    const im = new Float64Array(n)
    new FFT(n).forward(re, im)
    const outRe = new Float64Array(n / 2 + 1)
    const outIm = new Float64Array(n / 2 + 1)
    new RealFFT(n).forward(x, outRe, outIm)
    expect(maxRelativeError(outRe, outIm, re.slice(0, n / 2 + 1), im.slice(0, n / 2 + 1))).toBeLessThan(1e-12)
  })
})
