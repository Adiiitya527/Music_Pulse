import { DEFAULT_BEATS, trackBeats, type BeatParams } from './beats.ts'
import { DEFAULT_ENVELOPE, onsetEnvelope, type EnvelopeParams } from './envelope.ts'
import { computeFrameData, DEFAULT_ONSET, pickBandOnsets, type OnsetParams, type OnsetResult } from './onset.ts'
import { DEFAULT_SECTIONS, detectSections, type SectionParams, type SectionResult } from './sections.ts'
import { DEFAULT_STFT, type StftParams } from './stft.ts'
import { DEFAULT_TEMPO, estimateTempo, type TempoParams, type TempoResult } from './tempo.ts'

export interface AnalysisParams {
  stft: StftParams
  onset: OnsetParams
  envelope: EnvelopeParams
  tempo: TempoParams
  beats: BeatParams
  sections: SectionParams
}

export const DEFAULT_ANALYSIS: AnalysisParams = {
  stft: DEFAULT_STFT,
  onset: DEFAULT_ONSET,
  envelope: DEFAULT_ENVELOPE,
  tempo: DEFAULT_TEMPO,
  beats: DEFAULT_BEATS,
  sections: DEFAULT_SECTIONS,
}

export interface AnalysisResult {
  duration: number
  onsets: OnsetResult
  /** Combined onset-strength envelope used for tempo and beats (one value per frame). */
  envelope: Float32Array
  tempo: TempoResult
  /** Final tempo, refined from the tracked beats. */
  bpm: number
  beats: Float32Array
  sections: SectionResult
  /** Milliseconds spent per stage. */
  timings: Record<string, number>
}

/**
 * The whole analysis: STFT → band flux + energies → onsets → envelope → tempo → beats → sections.
 * Pure and deterministic: same samples and params → same result.
 */
export function analyzeSong(
  signal: Float32Array,
  sampleRate: number,
  params: AnalysisParams,
  onProgress?: (stage: string, fraction: number) => void,
): AnalysisResult {
  const timings: Record<string, number> = {}
  let mark = performance.now()
  const lap = (name: string) => {
    const now = performance.now()
    timings[name] = now - mark
    mark = now
  }
  const frameDuration = params.stft.hopSize / sampleRate
  const duration = signal.length / sampleRate

  // The STFT pass is ~95% of the work, so it owns most of the progress bar.
  const frames = computeFrameData(signal, sampleRate, params.stft, params.onset, (f) =>
    onProgress?.('Spectral analysis', f * 0.9),
  )
  lap('stft+flux')

  onProgress?.('Onsets', 0.9)
  const onsets: OnsetResult = {
    frameDuration,
    numFrames: frames.flux[0]?.length ?? 0,
    bands: params.onset.bands.map((spec, b) => pickBandOnsets(frames.flux[b]!, spec, params.onset, frameDuration)),
  }
  lap('onsets')

  onProgress?.('Tempo', 0.93)
  const envelope = onsetEnvelope(frames.flux, frameDuration, params.envelope)
  const tempo = estimateTempo(envelope, frameDuration, params.tempo)
  lap('tempo')

  onProgress?.('Beats', 0.95)
  const beats = trackBeats(envelope, frameDuration, tempo.periodFrames, params.beats)
  lap('beats')

  onProgress?.('Sections', 0.97)
  const sections = detectSections(frames.energy, envelope, beats.times, frameDuration, duration, params.sections)
  lap('sections')
  onProgress?.('Done', 1)

  return { duration, onsets, envelope, tempo, bpm: beats.bpm, beats: beats.times, sections, timings }
}
