import { analyzeSong, DEFAULT_ANALYSIS, type AnalysisResult } from '../../src/analysis/pipeline.ts'

export function analyze(signal: Float32Array, sampleRate: number): AnalysisResult {
  return analyzeSong(signal, sampleRate, DEFAULT_ANALYSIS)
}

/**
 * Beat-tracking F-measure: a detected beat is a hit if it's within `tol` seconds of a
 * not-yet-matched true beat. F = 2·hits / (detected + true).
 */
export function beatFMeasure(detected: ArrayLike<number>, truth: number[], tol = 0.07): { f: number; errors: number[] } {
  const used = new Set<number>()
  const errors: number[] = []
  for (let i = 0; i < detected.length; i++) {
    const d = detected[i]!
    let best = -1
    let bestErr = Infinity
    truth.forEach((t, j) => {
      if (!used.has(j) && Math.abs(t - d) < bestErr) {
        bestErr = Math.abs(t - d)
        best = j
      }
    })
    if (best >= 0 && bestErr <= tol) {
      used.add(best)
      errors.push(d - truth[best]!)
    }
  }
  return { f: (2 * used.size) / (detected.length + truth.length), errors }
}
