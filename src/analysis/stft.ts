import { RealFFT } from './fft.ts'

/**
 * Short-time Fourier transform: slide a window along the signal and FFT each slice.
 *
 * Framing convention ("centred" frames, like librosa's center=true):
 *   frame t covers samples [t·hop − N/2, t·hop + N/2), so its centre is exactly t·hop.
 *   → time of frame t = t·hop / sampleRate, with no half-window offset to remember later.
 *   Samples before 0 or past the end are treated as zero.
 *
 * Window: periodic Hann, w[n] = 0.5·(1 − cos(2πn/N)). It tapers each slice to zero at the
 * edges, so the FFT doesn't see a hard cut, which would smear energy into every bin
 * ("spectral leakage"). With hop = N/4 the windows overlap 75%.
 *
 * Magnitude scaling: |X[k]| is divided by Σw/2 = N/4. A full-scale sine (amplitude 1)
 * that falls exactly on a bin then reads 1.0, so magnitudes don't depend on N.
 * That matters for log compression in the onset detector: log(1 + γ·|X|) needs |X| on
 * a known scale for γ to mean the same thing at any frame size.
 */
export interface StftParams {
  frameSize: number
  hopSize: number
}

export const DEFAULT_STFT: StftParams = { frameSize: 2048, hopSize: 512 }

export function frameCount(numSamples: number, hopSize: number): number {
  return Math.floor(numSamples / hopSize) + 1
}

export function hannWindow(n: number): Float64Array {
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n))
  return w
}

/** Centre frequency of FFT bin k in Hz. */
export function binFrequency(k: number, frameSize: number, sampleRate: number): number {
  return (k * sampleRate) / frameSize
}

/**
 * Streams magnitude spectra frame by frame, without storing the whole spectrogram
 * (5 min × 1025 bins × 4 bytes ≈ 100 MB, which we don't need).
 *
 * `onFrame(t, mag)` receives N/2+1 magnitudes (DC … Nyquist). The `mag` buffer is reused
 * between calls, so copy it if you need to keep it.
 */
export function stftMagnitudes(
  signal: Float32Array,
  params: StftParams,
  onFrame: (t: number, mag: Float32Array) => void,
): number {
  const { frameSize: n, hopSize } = params
  const fft = new RealFFT(n)
  const window = hannWindow(n)
  const frame = new Float64Array(n)
  const re = new Float64Array(n / 2 + 1)
  const im = new Float64Array(n / 2 + 1)
  const bins = n / 2 + 1
  const mag = new Float32Array(bins)
  const scale = 1 / (n / 4) // 1 / (Σw / 2) for a periodic Hann window
  const half = n / 2
  const frames = frameCount(signal.length, hopSize)

  for (let t = 0; t < frames; t++) {
    const start = t * hopSize - half
    // Fast path: frame entirely inside the signal (the normal case).
    if (start >= 0 && start + n <= signal.length) {
      for (let i = 0; i < n; i++) frame[i] = signal[start + i] * window[i]
    } else {
      for (let i = 0; i < n; i++) {
        const s = start + i
        frame[i] = s >= 0 && s < signal.length ? signal[s] * window[i] : 0
      }
    }
    fft.forward(frame, re, im)
    // sqrt(re² + im²) rather than Math.hypot: hypot guards against overflow we can't hit here
    // and is several times slower in V8. This loop runs ~30 million times per song.
    for (let k = 0; k < bins; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale
    onFrame(t, mag)
  }
  return frames
}

/** Convenience for tests and small signals: the whole magnitude spectrogram, frames × bins. */
export function stft(signal: Float32Array, params: StftParams = DEFAULT_STFT): Float32Array[] {
  const out: Float32Array[] = []
  stftMagnitudes(signal, params, (_t, mag) => out.push(mag.slice()))
  return out
}
