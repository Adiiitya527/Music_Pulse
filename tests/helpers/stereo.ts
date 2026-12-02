// Stereo, multi-instrument synthetic songs with known ground truth, for the instrument layers.
import { addNoise, drumLoop } from './signals.ts'

export interface ToneNote {
  t: number
  dur: number
  midi: number
}

const mtof = (m: number) => 440 * 2 ** ((m - 69) / 12)

/** Bass guitar-ish: harmonics 1–6 at 1/h, quick attack, slow decay. */
export function bassLine(notes: ToneNote[], durationSec: number, sampleRate: number, amp = 0.3): Float32Array {
  const out = new Float32Array(Math.round(durationSec * sampleRate))
  for (const n of notes) {
    const f = mtof(n.midi)
    const s0 = Math.round(n.t * sampleRate)
    const len = Math.round(n.dur * sampleRate)
    for (let i = 0; i < len && s0 + i < out.length; i++) {
      const s = i / sampleRate
      const env = Math.min(1, s / 0.005) * Math.exp(-s / 0.6) * Math.min(1, (len - i) / (0.01 * sampleRate))
      let v = 0
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f * h * s) / h
      out[s0 + i] += amp * env * v
    }
  }
  return out
}

/**
 * A crude singing voice: harmonics 1–12 shaped by two formant bumps (≈ 700 Hz and 1200 Hz, an
 * "ah"), with 5.5 Hz vibrato of ±0.4 semitone and soft attack/release.
 */
export function vocalLine(notes: ToneNote[], durationSec: number, sampleRate: number, amp = 0.12): Float32Array {
  const out = new Float32Array(Math.round(durationSec * sampleRate))
  for (const n of notes) {
    const f0 = mtof(n.midi)
    const s0 = Math.round(n.t * sampleRate)
    const len = Math.round(n.dur * sampleRate)
    let phase = 0
    for (let i = 0; i < len && s0 + i < out.length; i++) {
      const s = i / sampleRate
      const f = f0 * 2 ** ((0.4 * Math.sin(2 * Math.PI * 5.5 * s)) / 12)
      phase += (2 * Math.PI * f) / sampleRate
      const env = Math.min(1, s / 0.04) * Math.min(1, (len - i) / (0.05 * sampleRate))
      let v = 0
      for (let h = 1; h <= 12; h++) {
        const fh = f0 * h
        const formant = Math.exp(-(((fh - 700) / 300) ** 2)) + 0.7 * Math.exp(-(((fh - 1200) / 400) ** 2)) + 0.05
        v += formant * Math.sin(h * phase)
      }
      out[s0 + i] += amp * env * v
    }
  }
  return out
}

/**
 * A rock song in stereo: drums, bass and voice in the centre; a distorted power chord
 * double-tracked hard left/right (slightly different tuning and timing per side, like a real
 * double-tracked guitar). `mono: true` puts the guitar in the centre instead (a mono mix).
 * Returns left/right, mid/side, and the ground truth for every layer.
 */
export function stereoRockSong(opts: { sampleRate: number; seed?: number; mono?: boolean }) {
  const { sampleRate: sr } = opts
  const bpm = 120
  const beat = 0.5
  const durationSec = 24
  const { signal: drums } = drumLoop({ bpm, durationSec, sampleRate: sr, offsetSec: 0.5, hats: true, amp: 0.35, seed: opts.seed ?? 1 })
  // Bass: one note per beat, a little riff between E1 and B1.
  const riff = [28, 28, 31, 33, 28, 28, 35, 33]
  const bassNotes: ToneNote[] = []
  for (let i = 0; 0.5 + i * beat < durationSec - 1; i++) bassNotes.push({ t: 0.5 + i * beat, dur: beat * 0.9, midi: riff[i % riff.length]! })
  // Voice: phrases of 4 notes (one per beat) separated by 2-beat rests, around C4–G4.
  const melody = [60, 62, 64, 67, 64, 62, 60, 59]
  const vocalNotes: ToneNote[] = []
  for (let p = 0, t = 2.5; t < durationSec - 3; p++, t += 6 * beat) {
    for (let k = 0; k < 4; k++) vocalNotes.push({ t: t + k * beat, dur: beat * 0.95, midi: melody[(p * 4 + k) % melody.length]! })
  }
  // Guitar: chord stabs on the off-beats, in every other 4-beat bar (a riff), each held 0.22 s.
  const guitarHits: number[] = []
  for (let t = 0.5 + beat / 2; t < durationSec - 1; t += beat) if (Math.floor((t - 0.5) / (4 * beat)) % 2 === 1) guitarHits.push(t)
  const gL = new Float32Array(Math.round(durationSec * sr))
  const gR = new Float32Array(gL.length)
  const chord = (f: number, s: number) => {
    const saw = (x: number) => 2 * ((x * s) % 1) - 1
    return Math.tanh(3 * (saw(f) + saw(f * 1.5) + 0.5 * saw(f * 2)))
  }
  for (const h of guitarHits) {
    for (const [buf, detune, delay] of [
      [gL, 1, 0],
      [gR, 1.004, 0.012],
    ] as [Float32Array, number, number][]) {
      const s0 = Math.round((h + delay) * sr)
      const len = Math.round(0.22 * sr)
      for (let i = 0; i < len && s0 + i < buf.length; i++) {
        const s = i / sr
        buf[s0 + i] += 0.22 * Math.exp(-s / 0.15) * chord(110 * detune, s)
      }
    }
  }
  const bass = bassLine(bassNotes, durationSec, sr)
  const voice = vocalLine(vocalNotes, durationSec, sr)
  const left = new Float32Array(gL.length)
  const right = new Float32Array(gL.length)
  for (let i = 0; i < left.length; i++) {
    const centre = drums[i]! + bass[i]! + voice[i]!
    const g = opts.mono ? 0.5 * (gL[i]! + gR[i]!) : 0
    left[i] = centre + (opts.mono ? g : gL[i]!)
    right[i] = centre + (opts.mono ? g : gR[i]!)
  }
  addNoise(left, 0.003, 11)
  addNoise(right, 0.003, 12)
  const mid = left.map((l, i) => 0.5 * (l + right[i]!))
  const side = left.map((l, i) => 0.5 * (l - right[i]!))
  return { left, right, mid, side, bpm, bassNotes, vocalNotes, guitarHits, durationSec }
}
