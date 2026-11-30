import type { AnalysisParams, AnalysisResult } from './pipeline.ts'

/** main thread → worker */
export interface AnalyzeRequest {
  type: 'analyze'
  /** Mono samples. Transferred, not copied: the main thread loses access after posting. */
  samples: Float32Array
  sampleRate: number
  params: AnalysisParams
}

/** worker → main thread */
export type AnalyzeResponse =
  | { type: 'progress'; stage: string; fraction: number }
  | { type: 'done'; result: AnalysisResult; elapsedMs: number }
  | { type: 'error'; message: string }
