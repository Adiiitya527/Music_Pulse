/**
 * Debug plot: per-band onset-strength curves, adaptive thresholds, and picked onsets on a
 * scrolling timeline, plus a whole-song overview strip for seeking.
 *
 * Main view: one row per band. The window follows the playhead (playhead sits at 30% from the
 * left so you can see what's coming). Mouse wheel zooms; click to seek.
 * Overview: max flux per pixel column for each band over the whole song; click/drag to seek.
 *
 * Rhythm layer (Milestone 2): faint beat lines across every row, and sections as tinted
 * backgrounds with their label (★ = high energy) on the plot and as a strip on the overview.
 */
import type { Section } from '../analysis/sections.ts'

export interface DebugBand {
  name: string
  label: string
  color: string
  flux: Float32Array
  /** Omitted for rows without a threshold (the beat-envelope row). */
  threshold?: Float32Array
  /** Marker times: onsets for band rows, beats for the envelope row. */
  times: Float32Array
  /**
   * Fixed value range for the row (e.g. a MIDI pitch range for the bass and vocal rows) instead
   * of 0 … a high percentile. NaN values are gaps (no note detected), drawn as breaks in the line.
   */
  yRange?: [number, number]
}

/** Level markers in the debug plot, by pattern. */
export const LEVEL_COLORS: Record<string, string> = {
  spike: '#ff6b5e',
  double: '#ff3d7f',
  step: '#7aa2ff',
  stepSpike: '#7affc4',
  consumed: '#7affc4',
  gate: '#4cc2ff',
  gateWide: '#7ae8ff',
  pit: '#c38bff',
  pitOrb: '#f5d33d',
  padSpikes: '#ffb347',
}

/** One colour per section label (A, B, C …), cycling. */
const SECTION_COLORS = ['#7aa2ff', '#ff7ab8', '#7affc4', '#ffd27a', '#c38bff', '#7ae8ff']
export function sectionColor(label: string): string {
  return SECTION_COLORS[(label.charCodeAt(0) - 65) % SECTION_COLORS.length] ?? '#888'
}

const PLAYHEAD_POS = 0.3
const MIN_VIEW_SEC = 1
const MAX_VIEW_SEC = 60

export class DebugView {
  private readonly plot: HTMLCanvasElement
  private readonly overview: HTMLCanvasElement
  private bands: DebugBand[] = []
  private yMax: number[] = []
  private yMin: number[] = []
  private frameDuration = 1
  private duration = 0
  private overviewImage: HTMLCanvasElement | null = null
  private lastPlayhead = 0
  private beats: Float32Array = new Float32Array(0)
  private sections: Section[] = []
  private levelJumps: { time: number; pattern: string }[] = []
  private levelChanges: { time: number; action: string }[] = []
  viewSeconds = 6
  onSeek: ((t: number) => void) | null = null

  constructor(plot: HTMLCanvasElement, overview: HTMLCanvasElement) {
    this.plot = plot
    this.overview = overview
    new ResizeObserver(() => {
      this.resize()
      this.renderOverviewImage()
      this.draw(this.lastPlayhead)
    }).observe(plot)

    plot.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault()
        const factor = Math.exp(e.deltaY * 0.0015)
        this.viewSeconds = Math.max(MIN_VIEW_SEC, Math.min(MAX_VIEW_SEC, this.viewSeconds * factor))
        this.draw(this.lastPlayhead)
      },
      { passive: false },
    )
    plot.addEventListener('click', (e) => {
      const rect = plot.getBoundingClientRect()
      const x = (e.clientX - rect.left) / rect.width
      this.onSeek?.(this.viewStart(this.lastPlayhead) + x * this.viewSeconds)
    })

    let dragging = false
    const seekFromOverview = (e: PointerEvent) => {
      const rect = overview.getBoundingClientRect()
      const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      this.onSeek?.(x * this.duration)
    }
    overview.addEventListener('pointerdown', (e) => {
      dragging = true
      overview.setPointerCapture(e.pointerId)
      seekFromOverview(e)
    })
    overview.addEventListener('pointermove', (e) => dragging && seekFromOverview(e))
    overview.addEventListener('pointerup', () => (dragging = false))
  }

  setData(bands: DebugBand[], frameDuration: number, duration: number): void {
    this.frameDuration = frameDuration
    this.duration = duration
    this.updateBands(bands)
  }

  /** Generated level: jump moments (by pattern) and the verifier's changes, drawn in the last row. */
  setLevel(jumps: { time: number; pattern: string }[], changes: { time: number; action: string }[]): void {
    this.levelJumps = jumps
    this.levelChanges = changes
    this.draw(this.lastPlayhead)
  }

  setRhythm(beats: Float32Array, sections: Section[]): void {
    this.beats = beats
    this.sections = sections
    this.renderOverviewImage()
    this.draw(this.lastPlayhead)
  }

  /** Call after re-picking onsets (threshold/times changed; flux didn't). */
  updateBands(bands: DebugBand[]): void {
    this.bands = bands
    // Fixed y-scale per row from a high percentile, so one huge spike doesn't flatten the rest.
    this.yMax = bands.map((b) => (b.yRange ? b.yRange[1] : Math.max(percentile(b.flux, 0.995) * 1.15, (b.threshold ? maxOf(b.threshold) : 0) * 0.6, 1e-3)))
    this.yMin = bands.map((b) => (b.yRange ? b.yRange[0] : 0))
    this.resize()
    this.renderOverviewImage()
    this.draw(this.lastPlayhead)
  }

  private viewStart(playhead: number): number {
    return playhead - PLAYHEAD_POS * this.viewSeconds
  }

  private resize(): void {
    const dpr = window.devicePixelRatio || 1
    for (const c of [this.plot, this.overview]) {
      const w = Math.round(c.clientWidth * dpr)
      const h = Math.round(c.clientHeight * dpr)
      if (c.width !== w || c.height !== h) {
        c.width = w
        c.height = h
      }
    }
  }

  /** The overview never changes during playback, so render it once into an offscreen canvas. */
  private renderOverviewImage(): void {
    const { width, height } = this.overview
    if (!width || !height || !this.bands.length) return
    const img = document.createElement('canvas')
    img.width = width
    img.height = height
    const g = img.getContext('2d')!
    const dpr = window.devicePixelRatio || 1
    const stripH = this.sections.length > 1 ? Math.round(6 * dpr) : 0
    for (const sec of this.sections) {
      g.fillStyle = sectionColor(sec.label)
      g.globalAlpha = sec.highEnergy ? 0.9 : 0.45
      const x0 = Math.round((sec.start / this.duration) * width)
      const x1 = Math.round((sec.end / this.duration) * width)
      if (stripH) g.fillRect(x0, height - stripH, Math.max(1, x1 - x0 - 1), stripH)
    }
    g.globalAlpha = 1
    const rowH = (height - stripH) / this.bands.length
    this.bands.forEach((band, b) => {
      const n = band.flux.length
      g.fillStyle = band.color
      const yMax = this.yMax[b]!
      const yMin = this.yMin[b]!
      for (let x = 0; x < width; x++) {
        const f0 = Math.floor((x / width) * n)
        const f1 = Math.max(f0 + 1, Math.floor(((x + 1) / width) * n))
        let m = -Infinity
        for (let f = f0; f < f1 && f < n; f++) if (band.flux[f]! > m) m = band.flux[f]! // NaN never wins
        if (m === -Infinity) continue
        const h = Math.max(0, Math.min(1, (m - yMin) / (yMax - yMin))) * (rowH - 2)
        g.fillRect(x, (b + 1) * rowH - 1 - h, 1, h)
      }
    })
    this.overviewImage = img
  }

  draw(playhead: number): void {
    this.lastPlayhead = playhead
    this.drawOverview(playhead)
    this.drawPlot(playhead)
  }

  private drawOverview(playhead: number): void {
    const g = this.overview.getContext('2d')!
    const { width, height } = this.overview
    g.clearRect(0, 0, width, height)
    if (this.overviewImage) g.drawImage(this.overviewImage, 0, 0)
    if (!this.duration) return
    const css = getComputedStyle(this.overview)
    // Visible window
    const x0 = (this.viewStart(playhead) / this.duration) * width
    const w = (this.viewSeconds / this.duration) * width
    g.fillStyle = css.getPropertyValue('--view-window').trim() || 'rgba(255,255,255,0.1)'
    g.fillRect(x0, 0, Math.max(2, w), height)
    // Playhead
    g.fillStyle = css.getPropertyValue('--playhead').trim() || '#fff'
    g.fillRect(Math.round((playhead / this.duration) * width) - 1, 0, 2, height)
  }

  private drawPlot(playhead: number): void {
    const g = this.plot.getContext('2d')!
    const { width, height } = this.plot
    const dpr = window.devicePixelRatio || 1
    const css = getComputedStyle(this.plot)
    const gridColor = css.getPropertyValue('--grid').trim() || '#333'
    const textColor = css.getPropertyValue('--muted').trim() || '#999'
    const playheadColor = css.getPropertyValue('--playhead').trim() || '#fff'
    g.clearRect(0, 0, width, height)
    if (!this.bands.length) return

    const t0 = this.viewStart(playhead)
    const secToX = (t: number) => ((t - t0) / this.viewSeconds) * width
    const rowH = height / this.bands.length

    // Time grid: pick a step that gives roughly 8–16 lines.
    const step = niceStep(this.viewSeconds / 10)
    g.font = `${11 * dpr}px ui-monospace, SFMono-Regular, Consolas, monospace`
    g.fillStyle = textColor
    g.strokeStyle = gridColor
    g.lineWidth = 1
    g.beginPath()
    for (let t = Math.ceil(t0 / step) * step; t < t0 + this.viewSeconds; t += step) {
      const x = Math.round(secToX(t)) + 0.5
      g.moveTo(x, 0)
      g.lineTo(x, height)
      if (t >= 0) g.fillText(formatTime(t, step), x + 3 * dpr, height - 4 * dpr)
    }
    for (let b = 1; b < this.bands.length; b++) {
      const y = Math.round(b * rowH) + 0.5
      g.moveTo(0, y)
      g.lineTo(width, y)
    }
    g.stroke()

    // Sections: tinted background, boundary line, label at the top.
    const t1 = t0 + this.viewSeconds
    for (const sec of this.sections) {
      if (sec.end < t0 || sec.start > t1) continue
      const color = sectionColor(sec.label)
      const x0 = Math.max(0, secToX(sec.start))
      const x1 = Math.min(width, secToX(sec.end))
      g.fillStyle = color
      g.globalAlpha = sec.highEnergy ? 0.1 : 0.05
      g.fillRect(x0, 0, x1 - x0, height)
      g.globalAlpha = 1
      if (sec.start >= t0 && sec.start > 0) {
        g.fillRect(Math.round(secToX(sec.start)) - dpr, 0, 2 * dpr, height)
      }
      g.font = `600 ${12 * dpr}px system-ui, sans-serif`
      const text = `${sec.label}${sec.highEnergy ? ' ★' : ''}  ${sec.loudnessDb >= 0 ? '+' : ''}${sec.loudnessDb.toFixed(1)} dB`
      const tw = g.measureText(text).width
      g.fillText(text, Math.min(Math.max(x0 + 6 * dpr, 6 * dpr), x1 - tw - 6 * dpr), 14 * dpr)
    }

    // Beat grid: faint lines through every row.
    g.strokeStyle = textColor
    g.globalAlpha = 0.35
    g.lineWidth = dpr
    g.beginPath()
    for (let i = lowerBoundF32(this.beats, t0); i < this.beats.length && this.beats[i] < t1; i++) {
      const x = Math.round(secToX(this.beats[i])) + 0.5
      g.moveTo(x, 0)
      g.lineTo(x, height)
    }
    g.stroke()
    g.globalAlpha = 1

    const f0 = Math.max(0, Math.floor(t0 / this.frameDuration) - 1)
    this.bands.forEach((band, b) => {
      const top = b * rowH
      const pad = 6 * dpr
      const yScale = (rowH - 2 * pad) / (this.yMax[b]! - this.yMin[b]!)
      const yMin = this.yMin[b]!
      const valToY = (v: number) => top + rowH - pad - Math.max(0, Math.min(v - yMin, (this.yMax[b]! - yMin) * 1.05)) * yScale
      const f1 = Math.min(band.flux.length, Math.ceil((t0 + this.viewSeconds) / this.frameDuration) + 2)

      // Onset markers (behind the curve)
      g.strokeStyle = band.color
      g.globalAlpha = 0.45
      g.lineWidth = 2 * dpr
      g.beginPath()
      const tStart = t0 - 0.1
      const tEnd = t0 + this.viewSeconds + 0.1
      for (let i = lowerBoundF32(band.times, tStart); i < band.times.length && band.times[i] < tEnd; i++) {
        const x = Math.round(secToX(band.times[i]))
        g.moveTo(x, top + pad)
        g.lineTo(x, top + rowH - pad)
      }
      g.stroke()
      g.globalAlpha = 1
      // …plus a small triangle at the top of the row, so picked onsets read clearly even
      // where the marker line hides under the peak.
      g.fillStyle = band.color
      g.beginPath()
      const s = 4 * dpr
      for (let i = lowerBoundF32(band.times, tStart); i < band.times.length && band.times[i] < tEnd; i++) {
        const x = secToX(band.times[i])
        g.moveTo(x - s, top + 2 * dpr)
        g.lineTo(x + s, top + 2 * dpr)
        g.lineTo(x, top + 2 * dpr + 1.6 * s)
        g.closePath()
      }
      g.fill()

      // Threshold
      if (band.threshold) {
        g.strokeStyle = textColor
        g.lineWidth = 1 * dpr
        g.setLineDash([4 * dpr, 3 * dpr])
        this.traceCurve(g, band.threshold, f0, f1, secToX, valToY, width)
        g.stroke()
        g.setLineDash([])
      }

      // Flux
      g.strokeStyle = band.color
      g.lineWidth = 1.5 * dpr
      this.traceCurve(g, band.flux, f0, f1, secToX, valToY, width)
      g.stroke()

      // Label
      g.fillStyle = band.color
      g.font = `600 ${12 * dpr}px system-ui, sans-serif`
      g.fillText(band.label, 8 * dpr, top + (b === 0 ? 32 : 16) * dpr)
    })

    // Level: jump moments as ticks along the bottom of the last row, coloured by pattern;
    // verifier changes as orange crosses above them.
    if (this.levelJumps.length || this.levelChanges.length) {
      const bottom = height - 3 * dpr
      const tickH = 10 * dpr
      for (const j of this.levelJumps) {
        if (j.time < t0 - 0.2 || j.time > t1 + 0.2) continue
        g.fillStyle = LEVEL_COLORS[j.pattern] ?? '#ccc'
        g.fillRect(Math.round(secToX(j.time)) - 2 * dpr, bottom - tickH, 4 * dpr, tickH)
      }
      g.strokeStyle = '#ff9f43'
      g.lineWidth = 2 * dpr
      g.beginPath()
      for (const c of this.levelChanges) {
        if (c.time < t0 - 0.2 || c.time > t1 + 0.2) continue
        const x = secToX(c.time)
        const y = bottom - tickH - 8 * dpr
        g.moveTo(x - 4 * dpr, y - 4 * dpr)
        g.lineTo(x + 4 * dpr, y + 4 * dpr)
        g.moveTo(x + 4 * dpr, y - 4 * dpr)
        g.lineTo(x - 4 * dpr, y + 4 * dpr)
      }
      g.stroke()
    }

    // Playhead
    g.fillStyle = playheadColor
    g.fillRect(Math.round(PLAYHEAD_POS * width) - dpr, 0, 2 * dpr, height)
  }

  /**
   * Polyline through the frames in [f0, f1). When zoomed out (more frames than pixels),
   * draws the max per pixel column instead, so short peaks never disappear between pixels.
   */
  private traceCurve(
    g: CanvasRenderingContext2D,
    data: Float32Array,
    f0: number,
    f1: number,
    secToX: (t: number) => number,
    valToY: (v: number) => number,
    width: number,
  ): void {
    // NaN values are gaps: lift the pen and start a new segment after them.
    g.beginPath()
    const framesPerPx = (f1 - f0) / width
    let penDown = false
    if (framesPerPx <= 1.5) {
      for (let f = f0; f < f1; f++) {
        const v = data[f]!
        if (Number.isNaN(v)) {
          penDown = false
          continue
        }
        const x = secToX(f * this.frameDuration)
        const y = valToY(v)
        if (penDown) g.lineTo(x, y)
        else g.moveTo(x, y)
        penDown = true
      }
      return
    }
    for (let px = 0; px < width; px++) {
      const a = f0 + Math.floor(px * framesPerPx)
      const b = Math.min(f1, f0 + Math.floor((px + 1) * framesPerPx))
      let m = -Infinity
      for (let f = a; f < b; f++) if (data[f]! > m) m = data[f]!
      if (m === -Infinity) {
        penDown = false
        continue
      }
      const y = valToY(m)
      if (penDown) g.lineTo(px, y)
      else g.moveTo(px, y)
      penDown = true
    }
  }
}

function lowerBoundF32(arr: Float32Array, x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

function percentile(data: Float32Array, p: number): number {
  if (!data.length) return 0
  const sorted = Float32Array.from(data).sort()
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]
}

function maxOf(data: Float32Array): number {
  let m = 0
  for (let i = 0; i < data.length; i++) if (data[i] > m) m = data[i]
  return m
}

function niceStep(raw: number): number {
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60]
  return steps.find((s) => s >= raw) ?? 60
}

export function formatTime(t: number, step = 1): string {
  const decimals = step < 0.1 ? 2 : step < 1 ? 1 : 0
  // Round the *total* first: rounding only the seconds part turns 59.99 s into "0:60".
  const scale = 10 ** decimals
  const total = Math.round(Math.max(0, t) * scale) / scale
  const m = Math.floor(total / 60)
  const sStr = (total - m * 60).toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0')
  return `${m}:${sStr}`
}
