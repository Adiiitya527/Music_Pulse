/**
 * Iterative radix-2 Cooley–Tukey FFT, in place, on split real/imaginary arrays.
 *
 * Definition (forward):  X[k] = Σ_{n=0}^{N-1} x[n] · e^{-2πi·kn/N}
 * Inverse:               x[n] = (1/N) Σ_{k=0}^{N-1} X[k] · e^{+2πi·kn/N}
 *
 * The maths, in short. Split x into even and odd samples:
 *   X[k]       = E[k] + W^k · O[k]
 *   X[k + N/2] = E[k] − W^k · O[k]          with W = e^{-2πi/N}
 * where E and O are the N/2-point DFTs of the even/odd halves. Applying that recursively
 * gives log2(N) levels of N/2 "butterflies" → O(N log N) instead of O(N²).
 *
 * The iterative version does the recursion bottom-up:
 *  1. Reorder the input into bit-reversed index order. (Recursively splitting by even/odd
 *     index sorts element n to position reverse_bits(n); doing it up front means every
 *     stage afterwards works on contiguous blocks.)
 *  2. For block sizes 2, 4, 8, …, N: combine pairs of half-blocks with the butterfly above.
 *
 * Twiddle factors W^k and the bit-reverse permutation are precomputed once per size,
 * because the STFT calls transform() tens of thousands of times with the same N.
 */
export class FFT {
  readonly size: number
  private readonly levels: number
  private readonly rev: Uint32Array
  /** cos(2πk/N) and sin(2πk/N) for k in [0, N/2). */
  private readonly cosTable: Float64Array
  private readonly sinTable: Float64Array

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0) {
      throw new RangeError(`FFT size must be a power of two ≥ 2, got ${size}`)
    }
    this.size = size
    this.levels = Math.round(Math.log2(size))

    this.rev = new Uint32Array(size)
    for (let i = 0; i < size; i++) this.rev[i] = reverseBits(i, this.levels)

    const half = size / 2
    this.cosTable = new Float64Array(half)
    this.sinTable = new Float64Array(half)
    for (let k = 0; k < half; k++) {
      const angle = (2 * Math.PI * k) / size
      this.cosTable[k] = Math.cos(angle)
      this.sinTable[k] = Math.sin(angle)
    }
  }

  /** Forward FFT in place. `re` and `im` must both have length `size`. */
  forward(re: Float64Array, im: Float64Array): void {
    this.transform(re, im, -1)
  }

  /** Inverse FFT in place, including the 1/N scaling. */
  inverse(re: Float64Array, im: Float64Array): void {
    this.transform(re, im, +1)
    const scale = 1 / this.size
    for (let i = 0; i < this.size; i++) {
      re[i] *= scale
      im[i] *= scale
    }
  }

  /** sign = -1 → forward (e^{-iθ}), sign = +1 → inverse without scaling. */
  private transform(re: Float64Array, im: Float64Array, sign: -1 | 1): void {
    const n = this.size
    if (re.length !== n || im.length !== n) {
      throw new RangeError(`FFT expected arrays of length ${n}`)
    }

    // 1. Bit-reversal permutation (swap each pair once: only when j > i).
    const rev = this.rev
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) {
        const tr = re[i]
        re[i] = re[j]
        re[j] = tr
        const ti = im[i]
        im[i] = im[j]
        im[j] = ti
      }
    }

    // 2. Butterfly stages. At block size `size`, the twiddle for position j in the half-block
    //    is W_size^j = e^{sign·2πi·j/size} = table entry j·(N/size).
    const cosT = this.cosTable
    const sinT = this.sinTable
    for (let size = 2; size <= n; size <<= 1) {
      const halfSize = size >> 1
      const tableStep = n / size
      for (let start = 0; start < n; start += size) {
        for (let j = 0, k = 0; j < halfSize; j++, k += tableStep) {
          const wr = cosT[k]
          const wi = sign * sinT[k]
          const a = start + j
          const b = a + halfSize
          // t = W · x[b]   (complex multiply)
          const tr = wr * re[b] - wi * im[b]
          const ti = wr * im[b] + wi * re[b]
          // x[b] = x[a] − t ; x[a] = x[a] + t
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
  }
}

/**
 * FFT of a *real* signal of length N, at about half the cost of a complex FFT of length N.
 *
 * Audio is real, so a complex FFT wastes half its work multiplying zeros. Trick: pack the
 * real signal into a complex one of half the length,
 *     z[m] = x[2m] + i·x[2m+1],   m = 0 … M−1,   M = N/2,
 * and do one M-point complex FFT → Z. Even samples e[m] = x[2m] and odd samples o[m] = x[2m+1]
 * are both real, so their spectra are conjugate-symmetric (E[M−k] = conj E[k]). That lets us
 * pull them apart:
 *     E[k] = ( Z[k] + conj Z[M−k] ) / 2
 *     O[k] = ( Z[k] − conj Z[M−k] ) / 2i
 * and then do the final radix-2 step by hand (same as in the complex FFT):
 *     X[k] = E[k] + e^{−2πik/N} · O[k],   k = 0 … N/2     (with Z[M] ≡ Z[0])
 * A real signal's spectrum is symmetric, so bins 0 … N/2 are all there is to know.
 */
export class RealFFT {
  readonly size: number
  private readonly half: FFT
  private readonly zr: Float64Array
  private readonly zi: Float64Array
  private readonly cosN: Float64Array
  private readonly sinN: Float64Array

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 4 || (size & (size - 1)) !== 0) {
      throw new RangeError(`RealFFT size must be a power of two ≥ 4, got ${size}`)
    }
    this.size = size
    const m = size / 2
    this.half = new FFT(m)
    this.zr = new Float64Array(m)
    this.zi = new Float64Array(m)
    this.cosN = new Float64Array(m + 1)
    this.sinN = new Float64Array(m + 1)
    for (let k = 0; k <= m; k++) {
      this.cosN[k] = Math.cos((2 * Math.PI * k) / size)
      this.sinN[k] = Math.sin((2 * Math.PI * k) / size)
    }
  }

  /**
   * Forward transform of real `x` (length N). Writes bins 0 … N/2 into `outRe`/`outIm`
   * (length ≥ N/2 + 1).
   */
  forward(x: Float64Array, outRe: Float64Array, outIm: Float64Array): void {
    const n = this.size
    const m = n / 2
    if (x.length !== n) throw new RangeError(`RealFFT expected input of length ${n}`)
    const zr = this.zr
    const zi = this.zi
    for (let j = 0; j < m; j++) {
      zr[j] = x[2 * j]
      zi[j] = x[2 * j + 1]
    }
    this.half.forward(zr, zi)

    for (let k = 0; k <= m; k++) {
      const a = k === m ? 0 : k // Z[M] ≡ Z[0]
      const b = k === 0 ? 0 : m - k // Z[M−k], with Z[M] ≡ Z[0]
      // conj(Z[M−k])
      const cr = zr[b]
      const ci = -zi[b]
      // E = (Z[k] + conj Z[M−k]) / 2
      const er = 0.5 * (zr[a] + cr)
      const ei = 0.5 * (zi[a] + ci)
      // O = (Z[k] − conj Z[M−k]) / 2i  →  dividing by i maps (p + iq) to (q − ip)
      const dr = 0.5 * (zr[a] - cr)
      const di = 0.5 * (zi[a] - ci)
      const or = di
      const oi = -dr
      // X = E + W·O, W = e^{−2πik/N} = cos − i·sin
      const wr = this.cosN[k]
      const wi = -this.sinN[k]
      outRe[k] = er + (wr * or - wi * oi)
      outIm[k] = ei + (wr * oi + wi * or)
    }
  }
}

function reverseBits(x: number, bits: number): number {
  let r = 0
  for (let i = 0; i < bits; i++) {
    r = (r << 1) | (x & 1)
    x >>>= 1
  }
  return r
}
