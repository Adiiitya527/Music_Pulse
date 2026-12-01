import { spikeHitbox } from '../game/collision.ts'
import { JUMP_STEPS, PLAYER_SIZE } from '../game/constants.ts'
import { forEachObstacleIn, type Level } from '../game/level.ts'
import type { PlayerState } from '../game/player.ts'

/**
 * Canvas 2D renderer. Draws one frame from the last two physics states and an interpolation
 * factor; it never changes game state. Only what's on screen is drawn: obstacles are looked up
 * by x-range (binary search), so the cost per frame doesn't grow with level length.
 *
 * Camera: the cube sits ~28% from the left, the ground near the bottom. The view is 9 blocks
 * tall at any window size, so the game looks the same on every screen.
 */

const VIEW_HEIGHT_BLOCKS = 9
const GROUND_FROM_BOTTOM_BLOCKS = 1.6
const PLAYER_SCREEN_X = 0.28

const COLORS = {
  skyTop: '#141726',
  skyBottom: '#0b0c12',
  grid: 'rgba(255,255,255,0.035)',
  ground: '#151824',
  groundLine: '#b38cff',
  blockFill: '#1d2336',
  blockStroke: '#7aa2ff',
  spikeFill: '#11131b',
  spikeStroke: '#ff6b5e',
  player: '#f5b83d',
  playerInner: '#120c1f',
  hitbox: 'rgba(255,80,80,0.8)',
}

export interface FrameView {
  prev: PlayerState
  state: PlayerState
  alpha: number
  level: Level
  /** 0…1 strength of the red death flash. */
  flash: number
  showHitboxes: boolean
}

export class Renderer {
  private readonly canvas: HTMLCanvasElement
  private readonly g: CanvasRenderingContext2D
  private skyGradient: CanvasGradient | null = null

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    this.g = canvas.getContext('2d', { alpha: false })!
    new ResizeObserver(() => this.resize()).observe(canvas)
    this.resize()
  }

  private resize(): void {
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr))
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
      this.skyGradient = null
    }
  }

  draw(v: FrameView): void {
    const { g } = this
    const { width: W, height: H } = this.canvas
    const ppb = H / VIEW_HEIGHT_BLOCKS // pixels per block
    const a = v.alpha
    const px = v.prev.x + (v.state.x - v.prev.x) * a
    const py = v.prev.y + (v.state.y - v.prev.y) * a

    // Camera: world → screen. Follow the player up if they climb high.
    const camX = px - (PLAYER_SCREEN_X * W) / ppb
    const camY = Math.max(0, py - 4.5)
    const groundScreenY = H - GROUND_FROM_BOTTOM_BLOCKS * ppb
    const sx = (x: number) => (x - camX) * ppb
    const sy = (y: number) => groundScreenY - (y - camY) * ppb

    // Sky
    if (!this.skyGradient) {
      this.skyGradient = g.createLinearGradient(0, 0, 0, H)
      this.skyGradient.addColorStop(0, COLORS.skyTop)
      this.skyGradient.addColorStop(1, COLORS.skyBottom)
    }
    g.fillStyle = this.skyGradient
    g.fillRect(0, 0, W, H)

    // Background grid (1 block), scrolling with the world: the main sense of speed.
    g.strokeStyle = COLORS.grid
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

    // Ground
    const gy = sy(0)
    g.fillStyle = COLORS.ground
    g.fillRect(0, gy, W, H - gy)
    g.fillStyle = COLORS.groundLine
    g.fillRect(0, gy - 1, W, Math.max(2, ppb * 0.04))

    // Finish line
    if (sx(v.level.length) < W) {
      g.fillStyle = 'rgba(122,255,196,0.25)'
      g.fillRect(sx(v.level.length), 0, ppb * 0.3, gy)
    }

    // Obstacles in view
    const lw = Math.max(1.5, ppb * 0.06)
    forEachObstacleIn(v.level, camX - 1, camX + W / ppb + 1, (o) => {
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
        g.beginPath()
        g.moveTo(sx(o.x) + lw / 2, sy(o.y))
        g.lineTo(sx(o.x + o.w / 2), sy(o.y + o.h) + lw)
        g.lineTo(sx(o.x + o.w) - lw / 2, sy(o.y))
        g.closePath()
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

    // Player: rotates 180° per full jump while airborne, rests on a face when grounded.
    const air = v.state.onGround ? 0 : v.prev.airSteps + (v.state.airSteps - v.prev.airSteps) * a
    const angle = ((v.state.onGround ? v.state.quarterTurns : v.prev.quarterTurns) * Math.PI) / 2 + (air * Math.PI) / JUMP_STEPS
    const size = PLAYER_SIZE * ppb
    g.save()
    g.translate(sx(px + PLAYER_SIZE / 2), sy(py + PLAYER_SIZE / 2))
    g.rotate(angle)
    g.fillStyle = v.state.dead ? '#ff6b5e' : COLORS.player
    g.fillRect(-size / 2, -size / 2, size, size)
    g.fillStyle = COLORS.playerInner
    const inner = size * 0.42
    g.fillRect(-inner / 2, -inner / 2, inner, inner)
    g.restore()
    if (v.showHitboxes) {
      g.strokeStyle = COLORS.hitbox
      g.lineWidth = 1
      g.strokeRect(sx(px), sy(py + PLAYER_SIZE), size, size)
    }

    // Death flash
    if (v.flash > 0) {
      g.fillStyle = `rgba(255,70,70,${0.35 * v.flash})`
      g.fillRect(0, 0, W, H)
    }
  }
}
