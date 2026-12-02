import { spikeHitbox } from '../game/collision.ts'
import { DX, JUMP_STEPS, PAD_THICKNESS, PLAYER_SIZE, SHIP_CEILING, SHIP_MAX_VY } from '../game/constants.ts'
import { forEachObstacleIn, type Level } from '../game/level.ts'
import type { PlayerState } from '../game/player.ts'
import type { EffectFrame } from './effects.ts'
import type { ParticlePool } from './particles.ts'

/**
 * Canvas 2D renderer. Draws one frame from the last two physics states and an interpolation
 * factor; it never changes game state. Only what's on screen is drawn: obstacles are looked up
 * by x-range (binary search), so the cost per frame doesn't grow with level length.
 *
 * Camera: the cube sits ~28% from the left, the ground near the bottom. The view is 9 blocks
 * tall at any window size, so the game looks the same on every screen.
 *
 * Performance on an integrated GPU (Arc 130V): what costs time in Canvas 2D is pixels filled,
 * not shapes drawn. So the canvas resolution is capped (at most 2× device pixels and about
 * 4 million pixels in total), glow is a second stroke with additive blending ('lighter') instead
 * of shadowBlur (which blurs every pixel and is far slower), and 'low' quality (picked
 * automatically if the frame rate drops) renders at 1× and skips the glow pass.
 */

const VIEW_HEIGHT_BLOCKS = 9
const GROUND_FROM_BOTTOM_BLOCKS = 1.6
const PLAYER_SCREEN_X = 0.28
const MAX_CANVAS_PIXELS = 2560 * 1600

const COLORS = {
  skyTop: [20, 23, 38],
  skyBottom: '#0b0c12',
  ground: '#151824',
  groundLine: '#b38cff',
  blockFill: '#1d2336',
  blockStroke: '#7aa2ff',
  spikeFill: '#11131b',
  spikeStroke: '#ff6b5e',
  player: '#f5b83d',
  playerInner: '#120c1f',
  hitbox: 'rgba(255,80,80,0.8)',
  shipLine: '#4cc2ff',
}

/** Section tint colours by label (A, B, C …), as RGB. Same hues as the analysis view. */
const SECTION_RGB: [number, number, number][] = [
  [122, 162, 255],
  [255, 122, 184],
  [122, 255, 196],
  [255, 210, 122],
  [195, 139, 255],
  [122, 232, 255],
]

/** Particle palette, indexed by ParticlePool.color. */
export const PARTICLE_COLORS = ['245,184,61', '179,140,255', '76,194,255', '255,107,94', '255,255,255']

export type Quality = 'high' | 'low'

export interface FrameView {
  prev: PlayerState
  state: PlayerState
  alpha: number
  level: Level
  /** 0…1 strength of the red death flash. */
  flash: number
  showHitboxes: boolean
  fx: EffectFrame
  particles: ParticlePool | null
  /** Shown as a big "Attempt N" in the world at the start of the level (0 = don't show). */
  attempt: number
  /** Checkpoint markers: x, and whether this run has reached it. */
  checkpoints: { x: number; reached: boolean }[]
}

export class Renderer {
  private readonly canvas: HTMLCanvasElement
  private readonly g: CanvasRenderingContext2D
  /** Smoothed camera height (visual only): eases between cube follow and the fixed ship view. */
  private camYSmooth = 0
  private quality: Quality = 'high'

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    this.g = canvas.getContext('2d', { alpha: false })!
    new ResizeObserver(() => this.resize()).observe(canvas)
    this.resize()
  }

  setQuality(q: Quality): void {
    if (q === this.quality) return
    this.quality = q
    this.resize()
  }

  getQuality(): Quality {
    return this.quality
  }

  private resize(): void {
    let dpr = Math.min(window.devicePixelRatio || 1, this.quality === 'high' ? 2 : 1)
    const cw = Math.max(1, this.canvas.clientWidth)
    const ch = Math.max(1, this.canvas.clientHeight)
    if (cw * ch * dpr * dpr > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (cw * ch))
    const w = Math.max(1, Math.round(cw * dpr))
    const h = Math.max(1, Math.round(ch * dpr))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
  }

  draw(v: FrameView): void {
    const { g } = this
    const { width: W, height: H } = this.canvas
    const ppb = H / VIEW_HEIGHT_BLOCKS // pixels per block
    const a = v.alpha
    const fx = v.fx
    const glow = this.quality === 'high'
    const px = v.prev.x + (v.state.x - v.prev.x) * a
    const py = v.prev.y + (v.state.y - v.prev.y) * a

    // Camera. Cube: follow the player up when they climb high. Ship: hold the whole corridor
    // (floor to ceiling) in view. Eased per frame so a portal doesn't make the camera jump.
    // Shake (kick-driven, zero with reduced motion) is added on top.
    const camTarget = v.state.mode === 'ship' ? 0 : Math.max(0, py - 4.5)
    this.camYSmooth += (camTarget - this.camYSmooth) * 0.12
    if (Math.abs(camTarget - this.camYSmooth) < 0.001) this.camYSmooth = camTarget
    const camX = px - (PLAYER_SCREEN_X * W) / ppb + fx.shakeX
    const camY = this.camYSmooth + fx.shakeY
    const groundScreenY = H - GROUND_FROM_BOTTOM_BLOCKS * ppb
    const sx = (x: number) => (x - camX) * ppb
    const sy = (y: number) => groundScreenY - (y - camY) * ppb

    // Sky: tinted by the current section (stronger in high-energy sections), brightened slightly
    // on each beat. Small changes on purpose: see the photosensitivity note in effects.ts.
    const tint = fx.section ? SECTION_RGB[(fx.section.label.charCodeAt(0) - 65) % SECTION_RGB.length]! : null
    const mix = fx.section ? (fx.section.highEnergy ? 0.16 : 0.08) : 0
    const top = COLORS.skyTop.map((c, i) => Math.round(c * (1 - mix) + (tint ? tint[i]! : c) * mix))
    const sky = g.createLinearGradient(0, 0, 0, H)
    sky.addColorStop(0, `rgb(${top[0]},${top[1]},${top[2]})`)
    sky.addColorStop(1, COLORS.skyBottom)
    g.fillStyle = sky
    g.fillRect(0, 0, W, H)
    if (tint && fx.beat > 0.01) {
      g.save()
      g.globalCompositeOperation = 'lighter'
      g.fillStyle = `rgba(${tint[0]},${tint[1]},${tint[2]},${0.05 * fx.beat})`
      g.fillRect(0, 0, W, H)
      g.restore()
    }

    // Background grid (1 block), scrolling with the world: the main sense of speed. Pulses on beats.
    g.strokeStyle = `rgba(255,255,255,${0.035 + 0.045 * fx.beat})`
    g.lineWidth = 1
    g.beginPath()
    for (let x = Math.floor(camX); x < camX + W / ppb + 1; x++) {
      const X = Math.round(sx(x)) + 0.5
      g.moveTo(X, 0)
      g.lineTo(X, sy(0))
    }
    for (let y = 1; y < VIEW_HEIGHT_BLOCKS + camY; y++) {
      const Y = Math.round(sy(y)) + 0.5
      g.moveTo(0, Y)
      g.lineTo(W, Y)
    }
    g.stroke()

    // Ground, with a kick-driven glow on its edge.
    const gy = sy(0)
    const edge = Math.max(2, ppb * 0.04)
    g.fillStyle = COLORS.ground
    g.fillRect(0, gy, W, H - gy)
    g.fillStyle = COLORS.groundLine
    g.fillRect(0, gy - 1, W, edge)
    if (glow && fx.kick > 0.02) {
      g.save()
      g.globalCompositeOperation = 'lighter'
      g.fillStyle = `rgba(179,140,255,${0.35 * fx.kick})`
      g.fillRect(0, gy - edge * 3, W, edge * 6)
      g.restore()
    }

    // Ship corridors: the ceiling band across each span.
    for (const [x0, x1] of v.level.shipSpans ?? []) {
      const a0 = Math.max(sx(x0), 0)
      const a1 = Math.min(sx(x1 === Infinity ? camX + W / ppb + 1 : x1), W)
      if (a1 <= a0) continue
      const cy = sy(SHIP_CEILING)
      g.fillStyle = COLORS.ground
      g.fillRect(a0, 0, a1 - a0, Math.max(0, cy))
      g.fillStyle = COLORS.shipLine
      g.fillRect(a0, cy - edge + 1, a1 - a0, edge)
    }

    // "Attempt N" written into the world near the start, scrolling away as you go.
    if (v.attempt > 0 && sx(3) < W && sx(16) > 0) {
      g.font = `700 ${Math.round(ppb * 0.85)}px system-ui, sans-serif`
      g.fillStyle = 'rgba(232,233,238,0.85)'
      g.fillText(`Attempt ${v.attempt}`, sx(3), sy(4.2))
    }

    // Checkpoints: a pole with a diamond, lit once reached.
    for (const c of v.checkpoints) {
      const X = sx(c.x + 0.5)
      if (X < -ppb || X > W + ppb) continue
      const top = sy(1.6)
      g.fillStyle = c.reached ? 'rgba(122,255,196,0.9)' : 'rgba(232,233,238,0.35)'
      g.fillRect(X - 1, top, 2, gy - top)
      g.beginPath()
      const d = ppb * 0.22
      g.moveTo(X, top - d)
      g.lineTo(X + d, top)
      g.lineTo(X, top + d)
      g.lineTo(X - d, top)
      g.closePath()
      g.fill()
    }

    // Finish line
    if (sx(v.level.length) < W) {
      g.fillStyle = 'rgba(122,255,196,0.25)'
      g.fillRect(sx(v.level.length), 0, ppb * 0.3, gy)
    }

    // Obstacles in view
    const lw = Math.max(1.5, ppb * 0.06)
    const x0 = camX - 1
    const x1 = camX + W / ppb + 1
    forEachObstacleIn(v.level, x0, x1, (o) => {
      if (o.kind === 'deco') {
        // Ground light on a drum hit that isn't a jump. It sits under the cube's centre at the
        // hit's time, so it flares exactly as you hear the hit. Additive blending = cheap glow.
        const d = Math.abs(px + PLAYER_SIZE / 2 - o.x)
        const flare = Math.max(0, 1 - d / 1.2)
        g.save()
        g.globalCompositeOperation = 'lighter'
        g.fillStyle = `rgba(179,140,255,${0.25 + 0.6 * flare})`
        const w = o.w * ppb * (1 + flare)
        const h = o.h * ppb * (1 + 1.5 * flare)
        g.fillRect(sx(o.x) - w / 2, sy(0) - h, w, h)
        g.restore()
        return
      }
      if (o.kind === 'pit') {
        // A gap cut into the ground, with warning edges.
        g.fillStyle = COLORS.skyBottom
        g.fillRect(sx(o.x), gy - 1, o.w * ppb, H - gy + 1)
        g.fillStyle = COLORS.spikeStroke
        g.fillRect(sx(o.x), gy - 1, Math.max(2, ppb * 0.05), H - gy + 1)
        g.fillRect(sx(o.x + o.w) - Math.max(2, ppb * 0.05), gy - 1, Math.max(2, ppb * 0.05), H - gy + 1)
        return
      }
      if (o.kind === 'pad') {
        // A glowing yellow slab: touch it and it throws you up.
        const top = sy(o.y + PAD_THICKNESS)
        g.fillStyle = '#f5d33d'
        g.fillRect(sx(o.x) + ppb * 0.05, top, o.w * ppb - ppb * 0.1, PAD_THICKNESS * ppb)
        if (glow) {
          g.save()
          g.globalCompositeOperation = 'lighter'
          g.fillStyle = `rgba(245,211,61,${0.25 + 0.25 * fx.beat})`
          g.fillRect(sx(o.x), top - ppb * 0.6, o.w * ppb, ppb * 0.6)
          g.restore()
        }
        return
      }
      if (o.kind === 'orb') {
        // A ring in mid-air: tap while touching it to jump again. Dim once used.
        const used = v.state.lastOrbX >= o.x
        const cx = sx(o.x + o.w / 2)
        const cy = sy(o.y + o.h / 2)
        const r = ppb * 0.42
        g.save()
        if (glow && !used) {
          g.globalCompositeOperation = 'lighter'
          g.fillStyle = `rgba(245,211,61,${0.18 + 0.2 * fx.beat})`
          g.beginPath()
          g.arc(cx, cy, r * 1.6, 0, 2 * Math.PI)
          g.fill()
          g.globalCompositeOperation = 'source-over'
        }
        g.strokeStyle = used ? 'rgba(245,211,61,0.3)' : '#f5d33d'
        g.lineWidth = Math.max(2, ppb * 0.1)
        g.beginPath()
        g.arc(cx, cy, r, 0, 2 * Math.PI)
        g.stroke()
        g.fillStyle = used ? 'rgba(245,211,61,0.1)' : 'rgba(245,211,61,0.35)'
        g.beginPath()
        g.arc(cx, cy, r * 0.55, 0, 2 * Math.PI)
        g.fill()
        g.restore()
        return
      }
      if (o.kind === 'portal') {
        // A tall glowing gate: cyan into a ship, amber back to a cube.
        const color = o.mode === 'ship' ? '76,194,255' : '245,184,61'
        g.save()
        g.globalCompositeOperation = 'lighter'
        g.fillStyle = `rgba(${color},${0.18 + 0.12 * fx.beat})`
        g.fillRect(sx(o.x) - ppb * 0.4, sy(o.y + o.h), (o.w + 0.8) * ppb, o.h * ppb)
        g.fillStyle = `rgba(${color},0.85)`
        g.fillRect(sx(o.x + o.w / 2) - ppb * 0.08, sy(o.y + o.h), ppb * 0.16, o.h * ppb)
        g.restore()
        return
      }
      if (o.kind === 'block') {
        g.fillStyle = COLORS.blockFill
        g.strokeStyle = COLORS.blockStroke
        g.lineWidth = lw
        g.fillRect(sx(o.x), sy(o.y + o.h), o.w * ppb, o.h * ppb)
        g.strokeRect(sx(o.x) + lw / 2, sy(o.y + o.h) + lw / 2, o.w * ppb - lw, o.h * ppb - lw)
      } else {
        g.fillStyle = COLORS.spikeFill
        g.strokeStyle = COLORS.spikeStroke
        g.lineWidth = lw
        // A hanging spike points down: its base is the top of the cell.
        if (o.flip) spikePath(g, sx(o.x), sy(o.y + o.h), sx(o.x + o.w), sy(o.y), lw)
        else spikePath(g, sx(o.x), sy(o.y), sx(o.x + o.w), sy(o.y + o.h), lw)
        g.fill()
        g.stroke()
        if (v.showHitboxes) {
          const hb = spikeHitbox(o)
          g.strokeStyle = COLORS.hitbox
          g.lineWidth = 1
          g.strokeRect(sx(hb.x0), sy(hb.y1), (hb.x1 - hb.x0) * ppb, (hb.y1 - hb.y0) * ppb)
        }
      }
    })

    // Glow pass: the same outlines again, wider and additive, pulsing with the beat.
    if (glow) {
      g.save()
      g.globalCompositeOperation = 'lighter'
      g.lineWidth = lw * 3
      const alpha = 0.12 + 0.22 * fx.beat
      forEachObstacleIn(v.level, x0, x1, (o) => {
        if (o.kind === 'block') {
          g.strokeStyle = `rgba(122,162,255,${alpha})`
          g.strokeRect(sx(o.x), sy(o.y + o.h), o.w * ppb, o.h * ppb)
        } else if (o.kind === 'spike') {
          g.strokeStyle = `rgba(255,107,94,${alpha})`
          if (o.flip) spikePath(g, sx(o.x), sy(o.y + o.h), sx(o.x + o.w), sy(o.y), lw)
          else spikePath(g, sx(o.x), sy(o.y), sx(o.x + o.w), sy(o.y + o.h), lw)
          g.stroke()
        }
      })
      g.restore()
    }

    // Particles (behind the player): additive squares that fade with their remaining life.
    const pp = v.particles
    if (pp) {
      g.save()
      g.globalCompositeOperation = 'lighter'
      for (let i = 0; i < pp.capacity; i++) {
        const life = pp.life[i]!
        if (life <= 0) continue
        const s = pp.size[i]! * ppb
        g.fillStyle = `rgba(${PARTICLE_COLORS[pp.color[i]!]},${Math.min(1, life / pp.maxLife[i]!)})`
        g.fillRect(sx(pp.x[i]!) - s / 2, sy(pp.y[i]!) - s / 2, s, s)
      }
      g.restore()
    }

    const size = PLAYER_SIZE * ppb
    if (v.state.dead) {
      // The cube has shattered into particles: draw nothing where it was.
    } else {
      g.save()
      g.translate(sx(px + PLAYER_SIZE / 2), sy(py + PLAYER_SIZE / 2))
      if (glow) {
        g.save()
        g.globalCompositeOperation = 'lighter'
        g.fillStyle = `rgba(245,184,61,${0.12 + 0.25 * fx.kick})`
        const gs = size * (1.5 + 0.3 * fx.kick)
        g.fillRect(-gs / 2, -gs / 2, gs, gs)
        g.restore()
      }
      if (v.state.mode === 'ship') {
        // Ship: an arrow pointing along its flight path, tilted by its vertical speed.
        const vy = v.prev.vy + (v.state.vy - v.prev.vy) * a
        g.rotate(-Math.atan2(vy, DX) * Math.min(1, 0.8 / Math.atan2(SHIP_MAX_VY, DX)))
        g.fillStyle = COLORS.player
        g.beginPath()
        g.moveTo(size * 0.55, 0)
        g.lineTo(-size * 0.5, -size * 0.42)
        g.lineTo(-size * 0.3, 0)
        g.lineTo(-size * 0.5, size * 0.42)
        g.closePath()
        g.fill()
        g.fillStyle = COLORS.playerInner
        g.fillRect(-size * 0.15, -size * 0.1, size * 0.3, size * 0.2)
      } else {
        // Cube: rotates 180° per full jump while airborne, rests on a face when grounded.
        const air = v.state.onGround ? 0 : v.prev.airSteps + (v.state.airSteps - v.prev.airSteps) * a
        const angle =
          ((v.state.onGround ? v.state.quarterTurns : v.prev.quarterTurns) * Math.PI) / 2 + (air * Math.PI) / JUMP_STEPS
        g.rotate(angle)
        g.fillStyle = COLORS.player
        g.fillRect(-size / 2, -size / 2, size, size)
        g.fillStyle = COLORS.playerInner
        const inner = size * 0.42
        g.fillRect(-inner / 2, -inner / 2, inner, inner)
      }
      g.restore()
    }
    if (v.showHitboxes) {
      g.strokeStyle = COLORS.hitbox
      g.lineWidth = 1
      g.strokeRect(sx(px), sy(py + PLAYER_SIZE), size, size)
    }

    // Death flash
    if (v.flash > 0) {
      g.fillStyle = `rgba(255,70,70,${0.3 * v.flash})`
      g.fillRect(0, 0, W, H)
    }
  }
}

/** Triangle with its base along y = `base` and its apex at y = `apex` (screen coordinates). */
function spikePath(g: CanvasRenderingContext2D, left: number, base: number, right: number, apex: number, lw: number): void {
  g.beginPath()
  g.moveTo(left + lw / 2, base)
  g.lineTo((left + right) / 2, apex + Math.sign(base - apex) * lw)
  g.lineTo(right - lw / 2, base)
  g.closePath()
}
