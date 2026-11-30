import type { OnsetParams, OnsetResult } from './onset.ts'
import type { StftParams } from './stft.ts'
import type { AnalyzeRequest, AnalyzeResponse } from './types.ts'

/**
 * Runs one analysis in a fresh worker and resolves with the result. `samples` is transferred
 * to the worker, so the caller must not use it afterwards.
 */
export function analyzeInWorker(
  samples: Float32Array,
  sampleRate: number,
  stft: StftParams,
  onset: OnsetParams,
  onProgress: (stage: string, fraction: number) => void,
): Promise<{ onsets: OnsetResult; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (event: MessageEvent<AnalyzeResponse>) => {
      const msg = event.data
      if (msg.type === 'progress') {
        onProgress(msg.stage, msg.fraction)
      } else {
        worker.terminate()
        if (msg.type === 'done') resolve({ onsets: msg.onsets, elapsedMs: msg.elapsedMs })
        else reject(new Error(msg.message))
      }
    }
    worker.onerror = (event) => {
      worker.terminate()
      reject(new Error(event.message || 'Analysis worker crashed'))
    }
    const req: AnalyzeRequest = { type: 'analyze', samples, sampleRate, stft, onset }
    worker.postMessage(req, [samples.buffer])
  })
}
