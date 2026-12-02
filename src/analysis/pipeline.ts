import { DEFAULT_BEATS, trackBeats, type BeatParams } from './beats.ts'
import { DEFAULT_ENVELOPE, onsetEnvelope, type EnvelopeParams } from './envelope.ts'
import { bandFlux } from './hpss.ts'
import { analyzeInstruments, DEFAULT_INSTRUMENTS, type InstrumentLayers, type InstrumentParams } from './instruments.ts'
import { computeFrameData, DEFAULT_ONSET, levelGain, pickBandOnsets, type BandSpec, type OnsetParams, type OnsetResult } from './onset.ts'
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
  instruments: InstrumentParams
}

export const DEFAULT_ANALYSIS: AnalysisParams = {
  stft: DEFAULT_STFT,
  onset: DEFAULT_ONSET,
  envelope: DEFAULT_ENVELOPE,
  tempo: DEFAULT_TEMPO,
  beats: DEFAULT_BEATS,
  sections: DEFAULT_SECTIONS,
  instruments: DEFAULT_INSTRUMENTS,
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
  /** Approximate bass, guitar and vocal cues (see instruments.ts). */
  instruments: InstrumentLayers
  /** Milliseconds spent per stage. */
  timings: Record<string, number>
}

/**
 * The whole analysis: STFT → band flux + energies → instrument layers (harmonic/percussive split,
 * bass, guitar, vocals) → onsets → envelope → tempo → beats → sections.
 * Pure and deterministic: same samples and params → same result.
 *
 * `signal` is the mid (L+R)/2 mix; `side` the (L−R)/2 difference, or null for mono files.
 */
export function analyzeSong(
  signal: Float32Array,
  sampleRate: number,
  params: AnalysisParams,
  onProgress?: (stage: string, fraction: number) => void,
  side: Float32Array | null = null,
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
  const frames = computeFrameData(
    signal,
    sampleRate,
    params.stft,
    params.onset,
    (f) => onProgress?.('Spectral analysis', f * 0.8),
    params.instruments.maxHz,
  )
  lap('stft+flux')

  onProgress?.('Instruments', 0.8)
  const gain = levelGain(signal, params.onset.targetRms)
  const inst = analyzeInstruments(frames.spectrum!, side, signal, sampleRate, params.stft.frameSize, gain, params.instruments)
  if (params.instruments.drumsFromPercussive) {
    // Kick and snare bands from the percussive part, so sustained bass notes and guitar drones
    // mask fewer drum hits; flux against two frames back (SuperFlux-style lag) so the
    // frame-to-frame interference ripple of a low drone stops reading as onsets. Measured on
    // drones: kicks under a power-chord chorus 3/37 → 20/37, and a constant-drone tempo error
    // (135 BPM for 120) fixed. (The high band, above the kept spectrum, is unchanged.)
    const { frameSize, hopSize } = params.stft
    const firstValid = Math.ceil(frameSize / (2 * hopSize)) + 1
    const lastValid = Math.floor((signal.length - frameSize / 2) / hopSize)
    params.onset.bands.forEach((band, b) => {
      if (band.hiHz <= params.instruments.maxHz) {
        const { drumFluxLag: lag, drumFluxMaxBins: maxBins } = params.instruments
        frames.flux[b] = bandFlux(inst.percussive, band.loHz, band.hiHz, params.onset.gamma, firstValid, lastValid, lag, maxBins)
      }
    })
  }
  frames.spectrum = undefined // let the big arrays go
  lap('instruments')

  onProgress?.('Onsets', 0.9)
  const onsets: OnsetResult = {
    frameDuration,
    numFrames: frames.flux[0]?.length ?? 0,
    bands: params.onset.bands.map((_, b) => pickBandOnsets(frames.flux[b]!, bandSpecFor(params, b), params.onset, frameDuration)),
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

  return { duration, onsets, envelope, tempo, bpm: beats.bpm, beats: beats.times, sections, instruments: inst.layers, timings }
}

/**
 * The onset band spec as the pipeline uses it: when a band's flux comes from the percussive
 * lag-2 flux, its timing correction differs (see InstrumentParams.drumTimeShiftSec). Anything
 * that re-picks onsets from the pipeline's flux (the analysis view's δ sliders) must use this.
 */
export function bandSpecFor(params: AnalysisParams, b: number): BandSpec {
  const spec = params.onset.bands[b]!
  if (!params.instruments.drumsFromPercussive || spec.hiHz > params.instruments.maxHz) return spec
  const shift = spec.name === 'low' ? params.instruments.drumTimeShiftSec.low : spec.name === 'mid' ? params.instruments.drumTimeShiftSec.mid : 0
  return { ...spec, timeOffsetSec: spec.timeOffsetSec + shift }
}
