import { describe, expect, it } from 'vitest'
import { hpss } from '../../src/analysis/hpss.ts'
import { analyzeInstruments, DEFAULT_INSTRUMENTS } from '../../src/analysis/instruments.ts'
import { computeFrameData, DEFAULT_ONSET, levelGain, type Spectrogram } from '../../src/analysis/onset.ts'
import { analyzeSong, DEFAULT_ANALYSIS } from '../../src/analysis/pipeline.ts'
import { hzToMidi, trackPitch } from '../../src/analysis/pitch.ts'
import { decimate } from '../../src/analysis/resample.ts'
import { DEFAULT_STFT, stft } from '../../src/analysis/stft.ts'
import { addNoise, clickTrack, sine, syntheticSong } from '../helpers/signals.ts'
import { stereoRockSong } from '../helpers/stereo.ts'

const SR = 48000

function layersOf(song: ReturnType<typeof stereoRockSong>, mono: boolean) {
  const fd = computeFrameData(song.mid, SR, DEFAULT_STFT, DEFAULT_ONSET, undefined, DEFAULT_INSTRUMENTS.maxHz)
  const { layers } = analyzeInstruments(fd.spectrum!, mono ? null : song.side, song.mid, SR, 2048, levelGain(song.mid, DEFAULT_ONSET.targetRms))
  return { layers, dt: fd.spectrum!.frameDuration }
}

describe('building blocks', () => {
  it('decimate: keeps a 200 Hz tone, removes a 5 kHz tone that would alias (48 kHz → 6 kHz)', () => {
    const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length)
    const keep = decimate(sine(1, SR, 200, 0.5), 8)
    const alias = decimate(sine(1, SR, 5000, 0.5), 8) // above the new 3 kHz Nyquist
    expect(rms(keep.slice(100, -100))).toBeCloseTo(0.5 / Math.SQRT2, 2)
    expect(20 * Math.log10(rms(alias.slice(100, -100)) / (0.5 / Math.SQRT2))).toBeLessThan(-40)
  })

  it('pitch tracker: a harmonic tone is found within a quarter semitone', () => {
    for (const f0 of [82.4, 110, 196, 330]) {
      const x = new Float32Array(SR)
      for (let i = 0; i < x.length; i++) for (let h = 1; h <= 6; h++) x[i] += Math.sin((2 * Math.PI * f0 * h * i) / SR) / h
      const frames = stft(x, { frameSize: 4096, hopSize: 1024 })
      const K = 800
      const data = new Float32Array(frames.length * K)
      frames.forEach((f, t) => data.set(f.subarray(0, K), t * K))
      const spec: Spectrogram = { data, frames: frames.length, bins: K, frameDuration: 1024 / SR, binHz: SR / 4096 }
      const tr = trackPitch(spec, { minHz: 40, maxHz: 500, harmonics: 6, minHarmonicHz: 0, stepsPerSemitone: 4 })
      expect(Math.abs(tr.midi[Math.floor(frames.length / 2)]! - hzToMidi(f0)), `${f0} Hz`).toBeLessThan(0.25)
    }
  })

  it('HPSS: a sustained tone goes to the harmonic part, clicks to the percussive part', () => {
    const { signal, clickTimes } = clickTrack({ bpm: 120, durationSec: 6, sampleRate: SR })
    const tone = sine(6, SR, 440, 0.3)
    for (let i = 0; i < signal.length; i++) signal[i] += tone[i]!
    const fd = computeFrameData(signal, SR, DEFAULT_STFT, DEFAULT_ONSET, undefined, 4000)
    const spec = fd.spectrum!
    const { harmonic, percussive } = hpss(spec)
    const toneBin = Math.round(440 / spec.binHz)
    // At the tone's bin, between clicks: almost all harmonic.
    const quiet = Math.round((clickTimes[2]! + 0.25) / spec.frameDuration)
    const h = harmonic.data[quiet * spec.bins + toneBin]!
    const p = percussive.data[quiet * spec.bins + toneBin]!
    expect(h / (h + p)).toBeGreaterThan(0.9)
    // At a click, away from the tone (2–3 kHz): mostly percussive.
    const click = Math.round(clickTimes[3]! / spec.frameDuration) + 1
    let hs = 0
    let ps = 0
    for (let k = Math.round(2000 / spec.binHz); k < Math.round(3000 / spec.binHz); k++) {
      hs += harmonic.data[click * spec.bins + k]!
      ps += percussive.data[click * spec.bins + k]!
    }
    expect(ps / (hs + ps)).toBeGreaterThan(0.7)
  })
})

describe('instrument layers on a synthetic stereo rock song', () => {
  const song = stereoRockSong({ sampleRate: SR })
  const { layers, dt } = layersOf(song, false)

  it('bass: every note found with the right pitch and start (±60 ms), few extras', () => {
    const found = song.bassNotes.filter((n) => layers.bass.notes.some((d) => Math.abs(d.start - n.t) < 0.06 && d.midi === n.midi))
    expect(found.length).toBe(song.bassNotes.length)
    expect(layers.bass.notes.length).toBeLessThanOrEqual(song.bassNotes.length * 1.1)
  })

  it('vocals: present while singing, absent between phrases, pitch within a semitone', () => {
    let inOn = 0, inN = 0, outOn = 0, outN = 0, ok = 0, n = 0
    for (let t = 0; t < layers.vocals.presence.length; t++) {
      const time = t * dt
      const note = song.vocalNotes.find((v) => time >= v.t + 0.05 && time <= v.t + v.dur - 0.05)
      const far = !song.vocalNotes.some((v) => time >= v.t - 0.15 && time <= v.t + v.dur + 0.15)
      if (note) {
        inN++
        if (layers.vocals.presence[t]! >= 0.5) inOn++
        const m = layers.vocals.midi[t]!
        if (!Number.isNaN(m)) {
          n++
          if (Math.abs(m - note.midi) <= 1) ok++
        }
      }
      if (far) {
        outN++
        if (layers.vocals.presence[t]! >= 0.5) outOn++
      }
    }
    expect(inOn / inN).toBeGreaterThan(0.9)
    expect(outOn / outN).toBeLessThan(0.1)
    expect(ok / n).toBeGreaterThan(0.9)
    expect(layers.vocals.phrases.length).toBe(song.vocalNotes.length / 4)
  })

  it('guitar: the wide double-tracked stabs are found from the side signal, with no false accents', () => {
    const acc = Array.from(layers.guitar.accents)
    expect(layers.guitar.source).toBe('stereo')
    expect(song.guitarHits.filter((h) => acc.some((a) => Math.abs(a - h) < 0.03)).length).toBeGreaterThanOrEqual(song.guitarHits.length * 0.9)
    expect(acc.filter((a) => !song.guitarHits.some((h) => Math.abs(a - h) < 0.05)).length).toBeLessThanOrEqual(2)
    expect(layers.stereoWidth).toBeGreaterThan(0.05)
  })
})

describe('instrument layers on a mono mix', () => {
  const song = stereoRockSong({ sampleRate: SR, mono: true })
  const { layers } = layersOf(song, true)

  it('reports mono, keeps bass and vocals, and gives no guitar accents rather than wrong ones', () => {
    expect(layers.stereoWidth).toBe(0)
    expect(layers.guitar.source).toBe('mono-fallback')
    expect(layers.guitar.accents.length).toBe(0)
    expect(song.bassNotes.filter((n) => layers.bass.notes.some((d) => Math.abs(d.start - n.t) < 0.06 && d.midi === n.midi)).length).toBe(song.bassNotes.length)
    expect(layers.vocals.phrases.length).toBe(song.vocalNotes.length / 4)
  })
})

describe('drums from the percussive part (lag-2 flux)', () => {
  // Harmonics of a steady tone at the given pitch, at constant amplitude (a true drone).
  const drone = (len: number, f: number, amp: number) => {
    const x = new Float32Array(len)
    for (let i = 0; i < len; i++) for (let h = 1; h <= 6; h++) x[i] += (amp * Math.sin((2 * Math.PI * f * h * i) / SR)) / h
    return x
  }

  it('pipeline onsets stay unbiased in every band (within 1.5 ms on click tracks)', () => {
    const errs: Record<string, number[]> = {}
    for (let trial = 0; trial < 6; trial++) {
      const { signal, clickTimes } = clickTrack({ bpm: 100 + trial * 11, durationSec: 8, sampleRate: SR, offsetSec: 0.3 + trial * 0.03, seed: trial })
      addNoise(signal, 0.02, 100 + trial)
      for (const b of analyzeSong(signal, SR, DEFAULT_ANALYSIS).onsets.bands) {
        for (const t of b.times) {
          const c = clickTimes.reduce((p, x) => (Math.abs(x - t) < Math.abs(p - t) ? x : p))
          if (Math.abs(t - c) < 0.03) (errs[b.name] ??= []).push(t - c)
        }
      }
    }
    for (const [name, e] of Object.entries(errs)) expect(Math.abs(e.reduce((a, v) => a + v, 0) / e.length), name).toBeLessThan(0.0015)
  })

  it('a constant low drone no longer drags the tempo off (raw-mix flux gave 135 BPM for 120)', () => {
    const { signal } = clickTrack({ bpm: 120, durationSec: 12, sampleRate: SR })
    const d = drone(signal.length, 41.2, 0.5)
    for (let i = 0; i < signal.length; i++) signal[i] += d[i]!
    addNoise(signal, 0.005, 3)
    expect(Math.abs(analyzeSong(signal, SR, DEFAULT_ANALYSIS).bpm - 120)).toBeLessThanOrEqual(1)
  })

  it('kicks under a distorted power-chord chorus: far more found than with raw-mix flux', () => {
    const s = syntheticSong({ parts: ['verse', 'chorus', 'verse', 'chorus'], partSec: 16, bpm: 138, sampleRate: SR })
    const kicks = s.beatTimes.filter((t, i) => {
      const p = Math.floor(t / 16)
      const first = s.beatTimes.findIndex((b) => b >= p * 16)
      return (i - first) % 2 === 0 && (p === 1 || p === 3)
    })
    const found = (params: typeof DEFAULT_ANALYSIS) => {
      const low = Array.from(analyzeSong(s.signal, SR, params).onsets.bands[0]!.times)
      return kicks.filter((c) => low.some((t) => Math.abs(t - c) < 0.03)).length
    }
    const raw = structuredClone(DEFAULT_ANALYSIS)
    raw.instruments.drumsFromPercussive = false
    const before = found(raw)
    const after = found(DEFAULT_ANALYSIS)
    expect(after).toBeGreaterThanOrEqual(before + 10) // measured: 3 → 20 of 37
  })
})
