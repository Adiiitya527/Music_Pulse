/**
 * Beat-reactive visual effects, computed as pure functions of song time and the analysis.
 * Nothing here touches physics or game state, so effects can never change an outcome, and the
 * same moment of the song always looks the same (including in replays).
 *
 * Envelopes: each beat or kick starts an exponential decay, e^(−Δt/τ), where Δt is the time
 * since the most recent one (binary search, so cost doesn't grow with song length). A short τ
 * gives a crisp "hit"; brightness changes are kept small, see the photosensitivity note below.
 *
 * Camera shake: on each kick the camera is nudged in a direction derived from the kick's
 * *index* (a hash, not Math.random), decaying with the kick envelope. Deterministic, and zero
 * when reduced motion is on.
 *
 * Photosensitivity: pulses change brightness by at most ~12% and colour only gently. Flashes
 * that are both large and high-contrast are what's risky (WCAG 2.3.1: no more than 3 per
 * second), and these are neither. The OS "reduce motion" setting turns shake off and halves pulses.
 */
export interface MusicCues {
  /** Beat times, seconds, ascending. */
  beats: Float32Array
  /** Kick (low-band onset) times, seconds, ascending. */
  kicks: Float32Array
  /** Sections with their label (for the colour tint) and whether they're high-energy. */
  sections: { start: number; end: number; label: string; highEnergy: boolean }[]
}

export interface EffectFrame {
  /** 0…1, peaks on each beat. */
  beat: number
  /** 0…1, peaks on each kick. */
  kick: number
  /** Camera offset in blocks. */
  shakeX: number
  shakeY: number
  /** Current section's label and energy, for tinting. */
  section: { label: string; highEnergy: boolean } | null
}

const BEAT_TAU = 0.12
const KICK_TAU = 0.08
const SHAKE_BLOCKS = 0.09

export function lastIndexAtOrBefore(times: Float32Array, t: number): number {
  let lo = 0
  let hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (times[mid]! <= t) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

/** e^(−Δt/τ) since the most recent event at or before t (0 if none yet). */
export function envelope(times: Float32Array, t: number, tau: number): number {
  const i = lastIndexAtOrBefore(times, t)
  if (i < 0) return 0
  return Math.exp(-(t - times[i]!) / tau)
}

/** Deterministic pseudo-random unit vector for the k-th kick (integer hash, no Math.random). */
function kickDirection(k: number): [number, number] {
  let h = Math.imul(k + 1, 0x9e3779b1) >>> 0
  h ^= h >>> 15
  h = Math.imul(h, 0x85ebca6b) >>> 0
  const angle = (h / 4294967296) * 2 * Math.PI
  return [Math.cos(angle), Math.sin(angle)]
}

export function effectsAt(cues: MusicCues | null, t: number, reduceMotion: boolean): EffectFrame {
  if (!cues) return { beat: 0, kick: 0, shakeX: 0, shakeY: 0, section: null }
  const scale = reduceMotion ? 0.5 : 1
  const beat = envelope(cues.beats, t, BEAT_TAU) * scale
  const k = lastIndexAtOrBefore(cues.kicks, t)
  const kick = k < 0 ? 0 : Math.exp(-(t - cues.kicks[k]!) / KICK_TAU) * scale
  let shakeX = 0
  let shakeY = 0
  if (!reduceMotion && k >= 0) {
    const [dx, dy] = kickDirection(k)
    shakeX = dx * SHAKE_BLOCKS * kick
    shakeY = dy * SHAKE_BLOCKS * kick
  }
  let section: EffectFrame['section'] = null
  for (const s of cues.sections) {
    if (t >= s.start && t < s.end) {
      section = { label: s.label, highEnergy: s.highEnergy }
      break
    }
  }
  return { beat, kick, shakeX, shakeY, section }
}

/** Cues for the metronome test level: a beat every 60/bpm s, a kick on every beat. */
export function metronomeCues(bpm: number, durationSec: number): MusicCues {
  const n = Math.floor((durationSec * bpm) / 60) + 1
  const beats = Float32Array.from({ length: n }, (_, i) => (i * 60) / bpm)
  return { beats, kicks: beats, sections: [{ start: 0, end: durationSec, label: 'A', highEnergy: false }] }
}
