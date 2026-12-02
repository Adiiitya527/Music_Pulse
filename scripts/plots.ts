// Generates the README figures (docs/img/*.svg) from synthetic signals, using the project's own
// analysis, physics and verifier code. No audio files are read or written.
//
//   node scripts/plots.ts
//
// Each SVG is self-contained, with its own light and dark palette (prefers-color-scheme), so it
// reads on GitHub in both themes. Colours are the validated categorical slots 1–3 (blue, orange,
// aqua; checked with the dataviz palette validator, light and dark, all pairs); every series
// carries a visible text label, and text uses neutral inks, never series colours.
import { mkdirSync, writeFileSync } from 'node:fs'
import { autocorrelation, sampleAt } from '../src/analysis/autocorr.ts'
import { DEFAULT_ENVELOPE, onsetEnvelope } from '../src/analysis/envelope.ts'
import { computeFrameData, DEFAULT_ONSET, detectOnsets } from '../src/analysis/onset.ts'
import { analyzeSong, DEFAULT_ANALYSIS } from '../src/analysis/pipeline.ts'
import { DEFAULT_STFT } from '../src/analysis/stft.ts'
import { DEFAULT_TEMPO, estimateTempo } from '../src/analysis/tempo.ts'
import { DEFAULT_BEATS, trackBeats } from '../src/analysis/beats.ts'
import { GRAVITY_STEP, JUMP_HEIGHT, JUMP_STEPS, JUMP_VELOCITY_STEP, STEP_RATE } from '../src/game/constants.ts'
import { makeLevel, type Obstacle } from '../src/game/level.ts'
import { simulate, step } from '../src/game/physics.ts'
import { initialState } from '../src/game/player.ts'
import { verifyLevel } from '../src/levelgen/verify.ts'
import { addNoise, drumLoop, mixInto, powerChord, syntheticSong } from '../tests/helpers/signals.ts'

const OUT = new URL('../docs/img/', import.meta.url)
mkdirSync(OUT, { recursive: true })
const SR = 44100
const FONT = `system-ui, -apple-system, 'Segoe UI', sans-serif`

// ── A tiny SVG figure builder ─────────────────────────────────────────────────────────────────

const STYLE = `
  svg { --surface:#ffffff; --ink:#191919; --ink2:#666666; --grid:#e7e7e7; --axis:#c2c2c2;
        --s1:#257de0; --s2:#f47230; --s3:#00b894;
        --d0:#a32021; --d1:#ec4647; --d2:#f29a9a; --d3:#f6c9c9; --d4:#efefef; --d5:#b6d5f8; --d6:#6aabf1; --d7:#257de0; --d8:#0f4a96; }
  @media (prefers-color-scheme: dark) {
    svg { --surface:#191919; --ink:#efefef; --ink2:#9c9c9c; --grid:#303030; --axis:#474747;
          --s1:#338ced; --s2:#e76624; --s3:#00a888;
          --d0:#ff8a8a; --d1:#eb6263; --d2:#a8484a; --d3:#5e3436; --d4:#383838; --d5:#24406a; --d6:#1b64be; --d7:#338ced; --d8:#9dc8f7; }
  }
  text { font-family: ${FONT}; font-size: 12px; fill: var(--ink2); }
  .title { fill: var(--ink); font-size: 15px; font-weight: 600; }
  .sub { fill: var(--ink2); font-size: 12px; }
  .label { fill: var(--ink); font-size: 12px; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .axis { stroke: var(--axis); stroke-width: 1; }
`

class Fig {
  private parts: string[] = []
  readonly w: number
  readonly h: number
  constructor(w: number, h: number) {
    this.w = w
    this.h = h
  }
  add(s: string): void {
    this.parts.push(s)
  }
  text(x: number, y: number, s: string, cls = '', anchor = 'start'): void {
    this.add(`<text x="${r(x)}" y="${r(y)}" class="${cls}" text-anchor="${anchor}">${esc(s)}</text>`)
  }
  line(x1: number, y1: number, x2: number, y2: number, style: string): void {
    this.add(`<line x1="${r(x1)}" y1="${r(y1)}" x2="${r(x2)}" y2="${r(y2)}" style="${style}"/>`)
  }
  path(points: [number, number][], style: string): void {
    if (!points.length) return
    const d = points.map(([x, y], i) => `${i ? 'L' : 'M'}${r(x)} ${r(y)}`).join('')
    this.add(`<path d="${d}" style="fill:none;stroke-linejoin:round;stroke-linecap:round;${style}"/>`)
  }
  save(name: string, title: string): void {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.w} ${this.h}" width="${this.w}" height="${this.h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>${STYLE}</style>
<rect width="100%" height="100%" rx="10" style="fill:var(--surface)"/>
${this.parts.join('\n')}
</svg>
`
    writeFileSync(new URL(name, OUT), svg)
    console.log(`wrote docs/img/${name} (${(svg.length / 1024).toFixed(0)} KB)`)
  }
}

const r = (v: number) => Math.round(v * 10) / 10
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Linear scale. */
const scale = (d0: number, d1: number, r0: number, r1: number) => (v: number) => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0)

/** Max-per-pixel decimation, so dense curves stay small files and peaks survive. */
function decimate(xs: number[], ys: ArrayLike<number>, px: (x: number) => number, py: (y: number) => number): [number, number][] {
  const out: [number, number][] = []
  let lastPx = -Infinity
  let peak = -Infinity
  let peakX = 0
  for (let i = 0; i < xs.length; i++) {
    const X = Math.round(px(xs[i]!))
    if (X !== lastPx && lastPx !== -Infinity) {
      out.push([lastPx, py(peak)])
      peak = -Infinity
    }
    if (ys[i]! > peak) {
      peak = ys[i]!
      peakX = X
    }
    lastPx = X
  }
  if (peak > -Infinity) out.push([peakX, py(peak)])
  return out
}

/** X axis with second ticks along `y`. */
function timeAxis(f: Fig, x: (t: number) => number, t0: number, t1: number, y: number, stepSec: number, unit = 's'): void {
  f.line(x(t0), y, x(t1), y, 'stroke:var(--axis)')
  for (let t = Math.ceil(t0 / stepSec) * stepSec; t <= t1 + 1e-9; t += stepSec) {
    f.line(x(t), y, x(t), y + 4, 'stroke:var(--axis)')
    f.text(x(t), y + 17, `${+t.toFixed(2)}${unit}`, '', 'middle')
  }
}

// ── 1. Multi-band onsets on a drum loop under a distorted chord ──────────────────────────────

{
  const { signal } = drumLoop({ bpm: 120, durationSec: 8, sampleRate: SR, hats: true, seed: 4 })
  mixInto(signal, powerChord(8, SR, 82.4, 0.08))
  addNoise(signal, 0.01, 2)
  const r0 = detectOnsets(signal, SR, DEFAULT_STFT, DEFAULT_ONSET)
  const t0 = 2
  const t1 = 6
  const f = new Fig(760, 470)
  f.text(24, 32, 'Multi-band onset detection', 'title')
  f.text(24, 52, 'Drum loop (kick, snare, 8th-note hats) with a distorted power chord. Spectral flux per band, adaptive threshold, picked onsets.', 'sub')
  const left = 160
  const right = 736
  const x = scale(t0, t1, left, right)
  const rows = [
    { band: r0.bands[0]!, name: 'low', range: '40–150 Hz · kick', color: 'var(--s1)' },
    { band: r0.bands[1]!, name: 'mid', range: '150–2500 Hz · snare body', color: 'var(--s2)' },
    { band: r0.bands[2]!, name: 'high', range: '5–12 kHz · snare, hats', color: 'var(--s3)' },
  ]
  const rowH = 110
  rows.forEach((row, i) => {
    const top = 76 + i * (rowH + 8)
    const b = row.band
    const f0 = Math.floor(t0 / r0.frameDuration)
    const f1 = Math.ceil(t1 / r0.frameDuration)
    const flux = Array.from(b.flux.slice(f0, f1))
    const thr = Array.from(b.threshold.slice(f0, f1))
    const yMax = Math.max(...flux, ...thr) * 1.08
    const y = scale(0, yMax, top + rowH, top + 14)
    const ts = flux.map((_, k) => (f0 + k) * r0.frameDuration)
    f.line(left, top + rowH, right, top + rowH, 'stroke:var(--axis)')
    f.text(24, top + 30, row.name, 'label')
    f.text(24, top + 47, row.range)
    // threshold (dashed, neutral) and flux (series colour)
    f.path(decimate(ts, thr, x, y), 'stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:5 4')
    f.path(decimate(ts, flux, x, y), `stroke:${row.color};stroke-width:2`)
    // picked onsets: 8 px triangles at the top of the row
    for (const t of b.times) {
      if (t < t0 || t > t1) continue
      const X = x(t)
      f.add(`<path d="M${r(X - 5)} ${top + 4}L${r(X + 5)} ${top + 4}L${r(X)} ${top + 12}Z" style="fill:${row.color}"/>`)
    }
    f.text(24, top + 64, `${b.times.filter((t) => t >= t0 && t <= t1).length} onsets shown`)
  })
  timeAxis(f, x, t0, t1, 76 + 3 * (rowH + 8) - 8 + 2, 0.5)
  // legend
  const ly = 76 + 3 * (rowH + 8) + 28
  f.line(left, ly - 4, left + 22, ly - 4, 'stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:5 4')
  f.text(left + 28, ly, 'adaptive threshold (local median + δ)')
  f.add(`<path d="M${left + 300} ${ly - 9}L${left + 310} ${ly - 9}L${left + 305} ${ly - 1}Z" style="fill:var(--ink2)"/>`)
  f.text(left + 316, ly, 'picked onset')
  f.save('onsets.svg', 'Multi-band onset detection: spectral flux, thresholds and picked onsets per band')
}

// ── 2. Tempo: harmonic score and prior ──────────────────────────────────────────────────────

{
  const bpmTrue = 140
  const { signal } = drumLoop({ bpm: bpmTrue, durationSec: 30, sampleRate: SR, hats: true, seed: 7 })
  addNoise(signal, 0.01, 3)
  const fd = computeFrameData(signal, SR, DEFAULT_STFT, DEFAULT_ONSET)
  const frameDur = DEFAULT_STFT.hopSize / SR
  const env = onsetEnvelope(fd.flux, frameDur, DEFAULT_ENVELOPE)
  const p = DEFAULT_TEMPO
  const fr = 1 / frameDur
  const ac = autocorrelation(env, Math.ceil((60 / p.minBpm) * fr * p.harmonics) + 2)
  const r0v = ac[0] || 1
  for (let i = 0; i < ac.length; i++) ac[i]! /= r0v
  const S = (bpm: number) => {
    let s = 0
    for (let k = 1; k <= p.harmonics; k++) s += sampleAt(ac, k * (60 / bpm) * fr)
    return s / p.harmonics
  }
  const prior = (bpm: number) => Math.exp(-0.5 * (Math.log2(bpm / p.priorCenterBpm) / p.priorOctaves) ** 2)
  const bpms: number[] = []
  for (let b = p.minBpm; b <= p.maxBpm; b += 0.5) bpms.push(b)
  const est = estimateTempo(env, frameDur, p)
  const f = new Fig(760, 400)
  f.text(24, 32, 'Tempo from autocorrelation', 'title')
  f.text(24, 52, `30 s drum loop at ${bpmTrue} BPM with 8th-note hats. Harmonic score S(bpm) = mean autocorrelation at 1–4 beat periods.`, 'sub')
  const left = 60
  const right = 736
  const top = 90
  const bottom = 300
  const x = scale(p.minBpm, p.maxBpm, left, right)
  const yMax = Math.max(...bpms.map(S)) * 1.1
  const y = scale(0, yMax, bottom, top)
  for (let v = 0; v <= yMax; v += 0.2) {
    f.line(left, y(v), right, y(v), 'stroke:var(--grid)')
    f.text(left - 8, y(v) + 4, v.toFixed(1), '', 'end')
  }
  f.line(left, bottom, right, bottom, 'stroke:var(--axis)')
  for (let b = 40; b <= 240; b += 20) {
    f.line(x(b), bottom, x(b), bottom + 4, 'stroke:var(--axis)')
    f.text(x(b), bottom + 18, `${b}`, '', 'middle')
  }
  f.text((left + right) / 2, bottom + 40, 'tempo (BPM)', '', 'middle')
  f.path(bpms.map((b) => [x(b), y(S(b))]), 'stroke:var(--s1);stroke-width:2')
  f.path(bpms.map((b) => [x(b), y(S(b) * prior(b))]), 'stroke:var(--s2);stroke-width:2')
  // candidates: the chosen tempo, and its half / double
  for (const c of est.candidates) {
    if (c.bpm < p.minBpm || c.bpm > p.maxBpm) continue
    const chosen = Math.abs(c.bpm - est.bpm) < 0.5
    f.line(x(c.bpm), top, x(c.bpm), bottom, `stroke:var(--ink2);stroke-width:1;stroke-dasharray:${chosen ? 'none' : '3 3'}`)
    f.text(x(c.bpm) + 6, top + 12, chosen ? `chosen: ${est.bpm.toFixed(1)} BPM (beat tracking refines it to 140.0)` : `${c.bpm.toFixed(1)} (${c.bpm < est.bpm ? 'half' : 'double'})`, chosen ? 'label' : '')
  }
  const ly = 380
  f.line(left, ly - 4, left + 22, ly - 4, 'stroke:var(--s1);stroke-width:2')
  f.text(left + 28, ly, 'S(bpm): harmonic score')
  f.line(left + 210, ly - 4, left + 232, ly - 4, 'stroke:var(--s2);stroke-width:2')
  f.text(left + 238, ly, 'S × log-Gaussian prior (centred on 120 BPM, σ = 1 octave)')
  f.save('tempo.svg', 'Tempo estimation: harmonic autocorrelation score and prior-weighted score over 40–240 BPM')
}

// ── 3. Beat tracking through dropped hits ───────────────────────────────────────────────────

{
  const { signal, beatTimes } = drumLoop({ bpm: 120, durationSec: 20, sampleRate: SR, dropout: 0.3, seed: 11 })
  addNoise(signal, 0.01, 6)
  const fd = computeFrameData(signal, SR, DEFAULT_STFT, DEFAULT_ONSET)
  const frameDur = DEFAULT_STFT.hopSize / SR
  const env = onsetEnvelope(fd.flux, frameDur, DEFAULT_ENVELOPE)
  const tempo = estimateTempo(env, frameDur, DEFAULT_TEMPO)
  const beats = trackBeats(env, frameDur, tempo.periodFrames, DEFAULT_BEATS)
  const t0 = 4
  const t1 = 10
  const f = new Fig(760, 300)
  f.text(24, 32, 'Beat tracking by dynamic programming', 'title')
  f.text(24, 52, '120 BPM drum loop with 30% of hits removed. Tracked beats keep time through the gaps (Ellis 2007).', 'sub')
  const left = 40
  const right = 736
  const top = 80
  const bottom = 220
  const x = scale(t0, t1, left, right)
  const f0 = Math.floor(t0 / frameDur)
  const f1 = Math.ceil(t1 / frameDur)
  const e = Array.from(env.slice(f0, f1))
  const y = scale(0, Math.max(...e) * 1.05, bottom, top)
  for (const t of beats.times) if (t >= t0 && t <= t1) f.line(x(t), top - 6, x(t), bottom, 'stroke:var(--s2);stroke-width:2')
  f.path(decimate(e.map((_, k) => (f0 + k) * frameDur), e, x, y), 'stroke:var(--s1);stroke-width:1.5')
  for (const t of beatTimes) if (t >= t0 && t <= t1) f.add(`<circle cx="${r(x(t))}" cy="${bottom + 12}" r="4" style="fill:none;stroke:var(--ink2);stroke-width:1.5"/>`)
  timeAxis(f, x, t0, t1, bottom + 24, 1)
  const ly = 282
  f.line(left, ly - 4, left + 22, ly - 4, 'stroke:var(--s1);stroke-width:2')
  f.text(left + 28, ly, 'onset envelope')
  f.line(left + 150, ly - 10, left + 150, ly + 2, 'stroke:var(--s2);stroke-width:2')
  f.text(left + 158, ly, `tracked beat (${beats.bpm.toFixed(2)} BPM)`)
  f.add(`<circle cx="${left + 352}" cy="${ly - 4}" r="4" style="fill:none;stroke:var(--ink2);stroke-width:1.5"/>`)
  f.text(left + 362, ly, 'true beat (some with no hit)')
  f.save('beats.svg', 'Beat tracking: onset envelope, tracked beats and true beats with dropped hits')
}

// ── 4. Sections: self-similarity matrix + novelty ───────────────────────────────────────────

{
  const part = 16
  const { signal, boundaries } = syntheticSong({ parts: ['verse', 'chorus', 'verse', 'chorus'], partSec: part, bpm: 138, sampleRate: SR })
  const params = structuredClone(DEFAULT_ANALYSIS)
  params.sections.keepMatrix = true
  const res = analyzeSong(signal, SR, params)
  const m = res.sections.matrix!
  const times = Array.from(res.sections.segmentTimes)
  // Average into 4-beat (one bar) cells to keep the file small.
  const cell = 4
  const n = Math.floor(m.size / cell)
  const f = new Fig(760, 640)
  f.text(24, 32, 'Section boundaries from a self-similarity matrix', 'title')
  f.text(24, 52, 'Synthetic verse / chorus / verse / chorus at 138 BPM. Cosine similarity of per-beat timbre features; Foote novelty below.', 'sub')
  const left = 64
  const size = 380
  const top = 78
  const px = size / n
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      let s = 0
      for (let a = 0; a < cell; a++) for (let b = 0; b < cell; b++) s += m.values[(i * cell + a) * m.size + (j * cell + b)]!
      s /= cell * cell
      const level = Math.max(0, Math.min(8, Math.round((s + 1) * 4))) // −1 … 1 → d0 … d8
      f.add(`<rect x="${r(left + j * px)}" y="${r(top + i * px)}" width="${r(px + 0.4)}" height="${r(px + 0.4)}" style="fill:var(--d${level})"/>`)
    }
  }
  const tEnd = times[n * cell - 1] ?? res.duration
  const x = scale(0, tEnd, left, left + size)
  for (const b of res.sections.sections.slice(1)) {
    f.line(x(b.start), top, x(b.start), top + size, 'stroke:var(--ink);stroke-width:1;stroke-dasharray:4 3')
    f.line(left, top + (x(b.start) - left), left + size, top + (x(b.start) - left), 'stroke:var(--ink);stroke-width:1;stroke-dasharray:4 3')
  }
  // section labels along the top
  for (const s of res.sections.sections) f.text(x((s.start + Math.min(s.end, tEnd)) / 2), top - 6, `${s.label}${s.highEnergy ? ' ★' : ''}`, 'label', 'middle')
  // novelty curve under the matrix, sharing its time axis
  const nt = top + size + 40
  const nb = nt + 80
  const nov = Array.from(res.sections.novelty)
  const ny = scale(Math.min(0, ...nov), Math.max(...nov) * 1.05, nb, nt)
  f.path(nov.map((v, k) => [x(times[k]!), ny(v)] as [number, number]).filter(([X]) => X <= left + size), 'stroke:var(--s1);stroke-width:2')
  f.line(left, nb, left + size, nb, 'stroke:var(--axis)')
  for (const t of [0, 16, 32, 48, 64]) if (t <= tEnd) {
    f.line(x(t), nb, x(t), nb + 4, 'stroke:var(--axis)')
    f.text(x(t), nb + 17, `${t}s`, '', 'middle')
  }
  f.text(left - 8, nt + 12, 'novelty', 'label', 'end')
  for (const b of res.sections.sections.slice(1)) f.line(x(b.start), nt, x(b.start), nb, 'stroke:var(--ink);stroke-width:1;stroke-dasharray:4 3')
  // legend: diverging scale, and what the dashed lines mean
  const lx = 490
  f.text(lx, 110, 'Cosine similarity', 'label')
  for (let k = 0; k <= 8; k++) f.add(`<rect x="${lx + k * 26}" y="120" width="24" height="14" style="fill:var(--d${k})"/>`)
  f.text(lx, 152, '−1')
  f.text(lx + 4 * 26 + 12, 152, '0', '', 'middle')
  f.text(lx + 9 * 26 - 2, 152, '+1', '', 'end')
  f.line(lx, 186, lx + 22, 186, 'stroke:var(--ink);stroke-width:1;stroke-dasharray:4 3')
  f.text(lx + 28, 190, 'detected boundary')
  f.text(lx, 222, `True boundaries: ${boundaries.join(' s, ')} s`)
  f.text(lx, 242, `Detected: ${res.sections.sections.slice(1).map((s) => s.start.toFixed(1)).join(' s, ')} s`)
  f.text(lx, 262, 'Blocks on the diagonal are sections;')
  f.text(lx, 280, 'the off-diagonal blocks show the repeat.')
  f.text(lx, 298, '★ = high-energy (ship-mode candidate)')
  f.save('sections.svg', 'Section detection: self-similarity matrix with detected boundaries and the novelty curve')
}

// ── 5. The jump arc is exact ────────────────────────────────────────────────────────────────

{
  const level = makeLevel([], 1e9)
  let s = initialState()
  const ys: number[] = [0]
  for (let k = 0; k < JUMP_STEPS + 6; k++) {
    s = step(s, k === 0, level)
    ys.push(s.y)
  }
  const f = new Fig(760, 380)
  f.text(24, 32, 'The cube’s jump, step by step', 'title')
  f.text(24, 52, `240 Hz physics with g = 3/2048 blocks/step² (a dyadic number), so every height is exact in floating point.`, 'sub')
  const left = 60
  const right = 736
  const top = 80
  const bottom = 280
  const x = scale(0, JUMP_STEPS + 6, left, right)
  const y = scale(0, 2.4, bottom, top)
  for (let v = 0; v <= 2.4; v += 0.5) {
    f.line(left, y(v), right, y(v), 'stroke:var(--grid)')
    f.text(left - 8, y(v) + 4, v.toFixed(1), '', 'end')
  }
  f.line(left, bottom, right, bottom, 'stroke:var(--axis)')
  for (let k = 0; k <= JUMP_STEPS + 6; k += 20) {
    f.line(x(k), bottom, x(k), bottom + 4, 'stroke:var(--axis)')
    f.text(x(k), bottom + 18, `${k}`, '', 'middle')
  }
  f.text((left + right) / 2, bottom + 40, `physics step (1 step = 1/${STEP_RATE} s)`, '', 'middle')
  // continuous parabola with the same v0 and g, for comparison
  const cont: [number, number][] = []
  for (let k = 0; k <= JUMP_STEPS + 6; k += 0.5) {
    const v = k * JUMP_VELOCITY_STEP - (GRAVITY_STEP * k * k) / 2
    if (v < -0.05) break
    cont.push([x(k), y(Math.max(0, v))])
  }
  f.path(cont, 'stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:5 4')
  f.path(ys.map((v, k) => [x(k), y(v)]), 'stroke:var(--s1);stroke-width:2')
  const apexK = (JUMP_STEPS + 1) / 2
  f.add(`<circle cx="${r(x(apexK))}" cy="${r(y(JUMP_HEIGHT))}" r="5" style="fill:var(--s1);stroke:var(--surface);stroke-width:2"/>`)
  f.text(x(apexK) + 10, y(JUMP_HEIGHT) - 10, `apex ${JUMP_HEIGHT} blocks, exactly, at step ${apexK}`, 'label')
  f.add(`<circle cx="${r(x(JUMP_STEPS))}" cy="${r(y(0))}" r="5" style="fill:var(--s1);stroke:var(--surface);stroke-width:2"/>`)
  f.text(x(JUMP_STEPS) - 44, y(0.8), `lands on y = 0 exactly at step ${JUMP_STEPS}`, 'label', 'end')
  f.line(x(JUMP_STEPS) - 40, y(0.72), x(JUMP_STEPS) - 6, y(0) - 8, 'stroke:var(--ink2);stroke-width:1')
  const ly = 360
  f.line(left, ly - 4, left + 22, ly - 4, 'stroke:var(--s1);stroke-width:2')
  f.text(left + 28, ly, 'what the game simulates (semi-implicit Euler)')
  f.line(left + 330, ly - 4, left + 352, ly - 4, 'stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:5 4')
  f.text(left + 358, ly, 'continuous parabola, same v₀ and g (lands at step 108)')
  f.save('jump.svg', 'The cube jump arc per physics step compared with the continuous parabola')
}

// ── 6. Verifier timing windows vs brute force ───────────────────────────────────────────────

{
  const spike = (x: number): Obstacle => ({ kind: 'spike', x, y: 0, w: 1, h: 1 })
  const cases: { name: string; obs: Obstacle[] }[] = [
    { name: 'step up onto a block', obs: [{ kind: 'block', x: 10, y: 0, w: 6, h: 1 }] },
    { name: 'single spike', obs: [spike(10)] },
    { name: 'double spike', obs: [spike(10), spike(11)] },
    { name: 'triple spike', obs: [spike(10), spike(11), spike(12)] },
  ]
  const rows = cases.map((c) => {
    const level = makeLevel(c.obs, 22)
    const v = verifyLevel(level)
    let brute = 0
    for (let k = 0; k < 22 * 24; k++) if (simulate(level, [{ step: k, down: true }, { step: k + 1, down: false }]).finished) brute++
    return { ...c, windowMs: ((v.jumps[0]?.windowSteps ?? 0) / STEP_RATE) * 1000, bruteMs: (brute / STEP_RATE) * 1000 }
  })
  const f = new Fig(760, 320)
  f.text(24, 32, 'How much timing slack each obstacle gives', 'title')
  f.text(24, 52, 'Timing window measured by the verifier (graph search with the game’s physics) vs. brute force over every takeoff step.', 'sub')
  const left = 200
  const right = 560
  const top = 96
  const barH = 26
  const gap = 18
  const x = scale(0, 360, left, right)
  for (let v = 0; v <= 350; v += 50) {
    f.line(x(v), top - 6, x(v), top + rows.length * (barH + gap) - gap + 6, 'stroke:var(--grid)')
    f.text(x(v), top + rows.length * (barH + gap) + 12, `${v}`, '', 'middle')
  }
  f.text((left + right) / 2, top + rows.length * (barH + gap) + 34, 'takeoff window (ms)', '', 'middle')
  rows.forEach((row, i) => {
    const yy = top + i * (barH + gap)
    f.text(left - 12, yy + barH / 2 + 4, row.name, 'label', 'end')
    // bar with a 4 px rounded data end, anchored at the baseline
    const w = Math.max(2, x(row.windowMs) - left)
    f.add(`<path d="M${left} ${yy}H${r(left + w - 4)}Q${r(left + w)} ${yy} ${r(left + w)} ${yy + 4}V${yy + barH - 4}Q${r(left + w)} ${yy + barH} ${r(left + w - 4)} ${yy + barH}H${left}Z" style="fill:var(--s1)"/>`)
    const ok = row.windowMs >= 60
    const labelX = Math.max(left + w, x(60)) + 8
    f.text(labelX, yy + barH / 2 + 4, `${row.windowMs.toFixed(0)} ms (brute force: ${row.bruteMs.toFixed(0)})${ok ? '' : ' · too tight, rejected'}`, 'label')
  })
  const tx = x(60)
  f.line(tx, top - 12, tx, top + rows.length * (barH + gap) - gap + 6, 'stroke:var(--ink);stroke-width:1.5;stroke-dasharray:4 3')
  f.text(tx + 4, top - 18, 'minimum fair window: 60 ms')
  f.save('windows.svg', 'Verifier timing windows per obstacle compared with brute force, against the 60 ms minimum')
}
