import type { OnsetParams, OnsetResult } from './onset.ts'
import type { StftParams } from './stft.ts'

/** main thread → worker */
export interface AnalyzeRequest {
  type: 'analyze'
  /** Mono samples. Transferred, not copied: the main thread loses access after posting. */
  samples: Float32Array
  sampleRate: number
  stft: StftParams
  onset: OnsetParams
}

/** worker → main thread */
export type AnalyzeResponse =
  | { type: 'progress'; stage: string; fraction: number }
  | { type: 'done'; onsets: OnsetResult; elapsedMs: number }
  | { type: 'error'; message: string }
