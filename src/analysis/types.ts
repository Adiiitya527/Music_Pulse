import type { GenInput } from '../levelgen/events.ts'
import type { GenParams, GeneratedLevel } from '../levelgen/generate.ts'
import type { AnalysisParams, AnalysisResult } from './pipeline.ts'

/** main thread → worker: analyse a song, then generate its level. */
export interface AnalyzeRequest {
  type: 'analyze'
  /** Mono samples. Transferred, not copied: the main thread loses access after posting. */
  samples: Float32Array
  /** The side signal (L−R)/2, or null for mono files. Also transferred. */
  side: Float32Array | null
  sampleRate: number
  params: AnalysisParams
  gen: GenParams
}

/** main thread → worker: generate a level from an existing analysis (re-roll, new δ). */
export interface GenerateRequest {
  type: 'generate'
  input: GenInput
  gen: GenParams
}

export type WorkerRequest = AnalyzeRequest | GenerateRequest

/** worker → main thread */
export type WorkerResponse =
  | { type: 'progress'; stage: string; fraction: number }
  | {
      type: 'done'
      result: AnalysisResult
      /** null if generation failed; the analysis is still usable (genError says why). */
      generated: GeneratedLevel | null
      genError?: string
      elapsedMs: number
    }
  | { type: 'generated'; generated: GeneratedLevel | null; genError?: string }
  | { type: 'error'; message: string }
