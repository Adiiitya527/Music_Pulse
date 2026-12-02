/// Analysis Web Worker: runs the DSP and the level generator off the main thread, so the UI never freezes.
import { genInputFrom } from '../levelgen/events.ts'
import { generateLevel, type GenParams, type GeneratedLevel } from '../levelgen/generate.ts'
import type { GenInput } from '../levelgen/events.ts'
import { analyzeSong } from './pipeline.ts'
import type { WorkerRequest, WorkerResponse } from './types.ts'

// tsconfig uses the DOM lib (the WebWorker lib conflicts with it), so describe the bits of the
// worker global scope we use by hand.
interface WorkerScope {
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
}
const scope = self as unknown as WorkerScope

function tryGenerate(input: GenInput, gen: GenParams): { generated: GeneratedLevel | null; genError?: string } {
  try {
    return { generated: generateLevel(input, gen) }
  } catch (err) {
    return { generated: null, genError: err instanceof Error ? err.message : String(err) }
  }
}

scope.onmessage = (event) => {
  const req = event.data
  try {
    if (req.type === 'generate') {
      scope.postMessage({ type: 'generated', ...tryGenerate(req.input, req.gen) })
      return
    }
    const t0 = performance.now()
    let lastPosted = -1
    const post = (stage: string, fraction: number) => {
      // Throttle to whole percents: postMessage is cheap but not free.
      const pct = Math.floor(fraction * 100)
      if (pct !== lastPosted) {
        lastPosted = pct
        scope.postMessage({ type: 'progress', stage, fraction })
      }
    }
    // Analysis takes the first 90% of the bar, level generation the rest.
    const result = analyzeSong(req.samples, req.sampleRate, req.params, (stage, f) => post(stage, f * 0.9), req.side)
    post('Building level', 0.92)
    const gen = tryGenerate(genInputFrom(result), req.gen)
    const elapsedMs = performance.now() - t0

    // Transfer the big arrays instead of structured-cloning them.
    const transfer: Transferable[] = [result.envelope.buffer, result.beats.buffer]
    for (const b of result.onsets.bands) transfer.push(b.flux.buffer, b.threshold.buffer, b.times.buffer, b.strengths.buffer)
    transfer.push(result.sections.novelty.buffer, result.sections.segmentTimes.buffer)
    const inst = result.instruments
    transfer.push(inst.bass.midi.buffer, inst.guitar.activity.buffer, inst.guitar.accents.buffer, inst.vocals.presence.buffer, inst.vocals.midi.buffer)
    scope.postMessage({ type: 'done', result, ...gen, elapsedMs }, transfer)
  } catch (err) {
    scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
