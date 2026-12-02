import type { GenInput } from '../levelgen/events.ts'
import type { GenParams, GeneratedLevel } from '../levelgen/generate.ts'
import type { AnalysisParams, AnalysisResult } from './pipeline.ts'
import type { WorkerRequest, WorkerResponse } from './types.ts'

function runWorker<T>(
  req: WorkerRequest,
  transfer: Transferable[],
  onMessage: (msg: WorkerResponse, resolve: (v: T) => void, reject: (e: Error) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    const done = (fn: () => void) => {
      worker.terminate()
      fn()
    }
    worker.onmessage = (event: MessageEvent<WorkerResponse>) =>
      onMessage(
        event.data,
        (v) => done(() => resolve(v)),
        (e) => done(() => reject(e)),
      )
    worker.onerror = (event) => done(() => reject(new Error(event.message || 'Analysis worker crashed')))
    worker.postMessage(req, transfer)
  })
}

export interface AnalyzeOutcome {
  result: AnalysisResult
  generated: GeneratedLevel | null
  genError?: string
  elapsedMs: number
}

/**
 * Analyses a song and generates its level in a fresh worker. `samples` is transferred to the
 * worker, so the caller must not use it afterwards.
 */
export function analyzeInWorker(
  samples: Float32Array,
  side: Float32Array | null,
  sampleRate: number,
  params: AnalysisParams,
  gen: GenParams,
  onProgress: (stage: string, fraction: number) => void,
): Promise<AnalyzeOutcome> {
  const transfer: Transferable[] = side ? [samples.buffer, side.buffer] : [samples.buffer]
  return runWorker<AnalyzeOutcome>({ type: 'analyze', samples, side, sampleRate, params, gen }, transfer, (msg, resolve, reject) => {
    if (msg.type === 'progress') onProgress(msg.stage, msg.fraction)
    else if (msg.type === 'done') resolve({ result: msg.result, generated: msg.generated, genError: msg.genError, elapsedMs: msg.elapsedMs })
    else if (msg.type === 'error') reject(new Error(msg.message))
  })
}

/** Generates a level from an existing analysis (re-roll with a new seed, or after changing δ). */
export function generateInWorker(input: GenInput, gen: GenParams): Promise<GeneratedLevel> {
  return runWorker<GeneratedLevel>({ type: 'generate', input, gen }, [], (msg, resolve, reject) => {
    if (msg.type === 'generated') {
      if (msg.generated) resolve(msg.generated)
      else reject(new Error(msg.genError ?? 'Level generation failed'))
    } else if (msg.type === 'error') reject(new Error(msg.message))
  })
}
