/// Analysis Web Worker: runs the DSP off the main thread so the UI never freezes.
import { detectOnsets } from './onset.ts'
import type { AnalyzeRequest, AnalyzeResponse } from './types.ts'

// tsconfig uses the DOM lib (the WebWorker lib conflicts with it), so describe the bits of the
// worker global scope we use by hand.
interface WorkerScope {
  postMessage(message: AnalyzeResponse, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<AnalyzeRequest>) => void) | null
}
const scope = self as unknown as WorkerScope

scope.onmessage = (event) => {
  const req = event.data
  if (req.type !== 'analyze') return
  try {
    const t0 = performance.now()
    let lastPosted = -1
    const onsets = detectOnsets(req.samples, req.sampleRate, req.stft, req.onset, (fraction) => {
      // Throttle to whole percents: postMessage is cheap but not free.
      const pct = Math.floor(fraction * 100)
      if (pct !== lastPosted) {
        lastPosted = pct
        scope.postMessage({ type: 'progress', stage: 'Onset detection', fraction })
      }
    })
    const elapsedMs = performance.now() - t0

    // Transfer the result arrays instead of structured-cloning them.
    const transfer: Transferable[] = []
    for (const b of onsets.bands) transfer.push(b.flux.buffer, b.threshold.buffer, b.times.buffer, b.strengths.buffer)
    scope.postMessage({ type: 'done', onsets, elapsedMs }, transfer)
  } catch (err) {
    scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
