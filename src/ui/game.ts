import { Player } from '../audio/playback.ts'
import { STEP_RATE } from '../game/constants.ts'
import { attachJumpInput } from '../game/input.ts'
import type { Level } from '../game/level.ts'
import { GameLoop } from '../game/loop.ts'
import { Renderer } from '../render/renderer.ts'
import { formatTime } from './debug.ts'

/**
 * The play screen: owns one Player (audio + clock), one GameLoop per attempt, the renderer, and
 * the attempt flow:
 *
 *   ready ──press──▶ playing ──crash──▶ dead ──0.7 s──▶ playing (attempt + 1, song from 0)
 *                      │  ▲
 *               tab hidden └─press── paused
 *                      └──reach end──▶ finished ──press──▶ playing (attempt 1)
 *
 * Each frame: read the *heard* song time from the audio clock, advance physics to it, draw.
 */
type Phase = 'ready' | 'playing' | 'paused' | 'dead' | 'finished'

const RESPAWN_MS = 700

export interface GameStartOptions {
  ctx: AudioContext
  buffer: AudioBuffer
  level: Level
  title: string
}

export class GameScreen {
  private readonly canvas: HTMLCanvasElement
  private readonly overlay: HTMLElement
  private readonly hud: { attempt: HTMLElement; progress: HTMLElement; time: HTMLElement; fps: HTMLElement; title: HTMLElement }
  private readonly renderer: Renderer
  private player: Player | null = null
  private level: Level | null = null
  private loop: GameLoop | null = null
  private phase: Phase = 'ready'
  private attempt = 0
  private deathAt = 0
  private detachInput: (() => void) | null = null
  private raf = 0
  private autoplay = false
  private autoplayNext = 0
  private showHitboxes = false
  private fpsFrames = 0
  private fpsSince = 0
  private readonly onVisibility = () => {
    if (document.hidden && this.phase === 'playing') this.pause()
  }
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.code === 'KeyA') {
      this.autoplay = !this.autoplay
      this.updateOverlay()
    } else if (e.code === 'KeyH') {
      this.showHitboxes = !this.showHitboxes
    }
  }

  constructor(root: HTMLElement) {
    root.innerHTML = `
      <div class="game-bar">
        <span class="game-title"></span>
        <span class="hud-attempt"></span>
        <div class="hud-progress" aria-label="Level progress"><div></div></div>
        <span class="hud-time"></span>
        <span class="hud-fps muted"></span>
      </div>
      <div class="game-stage">
        <canvas class="game-canvas"></canvas>
        <div class="game-overlay"></div>
      </div>`
    this.canvas = root.querySelector('.game-canvas')!
    this.overlay = root.querySelector('.game-overlay')!
    this.hud = {
      title: root.querySelector('.game-title')!,
      attempt: root.querySelector('.hud-attempt')!,
      progress: root.querySelector('.hud-progress > div')!,
      time: root.querySelector('.hud-time')!,
      fps: root.querySelector('.hud-fps')!,
    }
    this.renderer = new Renderer(this.canvas)
  }

  start(opts: GameStartOptions): void {
    this.stop()
    this.player = new Player(opts.ctx, opts.buffer)
    this.player.setClickTracks([])
    this.level = opts.level
    this.loop = new GameLoop(opts.level)
    this.attempt = 0
    this.phase = 'ready'
    this.hud.title.textContent = opts.title
    this.detachInput = attachJumpInput(this.canvas.parentElement!, {
      onPress: (t) => this.onPress(t),
      onRelease: (t) => this.onRelease(t),
    })
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('keydown', this.onKey)
    this.updateOverlay()
    this.fpsSince = performance.now()
    const frame = () => {
      this.frame()
      this.raf = requestAnimationFrame(frame)
    }
    this.raf = requestAnimationFrame(frame)
  }

  stop(): void {
    cancelAnimationFrame(this.raf)
    this.player?.pause()
    this.player = null
    this.detachInput?.()
    this.detachInput = null
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('keydown', this.onKey)
  }

  private onPress(perfMs: number): void {
    if (!this.player || !this.loop) return
    switch (this.phase) {
      case 'ready':
      case 'finished':
        if (this.phase === 'finished') this.attempt = 0
        void this.startAttempt()
        break
      case 'paused':
        this.phase = 'playing'
        void this.player.play()
        this.updateOverlay()
        break
      case 'playing':
        if (!this.autoplay) this.loop.input(this.player.songTimeAt(perfMs), true)
        break
    }
  }

  private onRelease(perfMs: number): void {
    if (this.phase === 'playing' && this.player && this.loop && !this.autoplay) {
      this.loop.input(this.player.songTimeAt(perfMs), false)
    }
  }

  private async startAttempt(): Promise<void> {
    if (!this.player || !this.level) return
    this.attempt++
    this.loop = new GameLoop(this.level)
    this.autoplayNext = 0
    this.phase = 'playing'
    this.updateOverlay()
    await this.player.seek(0)
    await this.player.play()
  }

  private pause(): void {
    this.player?.pause()
    this.phase = 'paused'
    this.updateOverlay()
  }

  private frame(): void {
    const player = this.player
    const loop = this.loop
    const level = this.level
    if (!player || !loop || !level) return
    const now = performance.now()
    const t = player.currentTime()

    if (this.phase === 'playing') {
      if (this.autoplay) this.feedAutoplay(loop, level, t)
      loop.advanceTo(t)
      if (loop.state.dead) {
        player.pause()
        this.phase = 'dead'
        this.deathAt = now
        this.updateOverlay()
      } else if (loop.state.finished || (!player.isPlaying && t >= player.duration - 0.05)) {
        player.pause()
        this.phase = 'finished'
        this.updateOverlay()
      }
    } else if (this.phase === 'dead' && now - this.deathAt > RESPAWN_MS) {
      void this.startAttempt()
    }

    const flash = this.phase === 'dead' ? Math.max(0, 1 - (now - this.deathAt) / RESPAWN_MS) : 0
    const alpha = this.phase === 'playing' ? loop.alpha(t) : 1
    this.renderer.draw({ prev: loop.prev, state: loop.state, alpha, level, flash, showHitboxes: this.showHitboxes })

    // HUD
    this.hud.attempt.textContent = `Attempt ${Math.max(1, this.attempt)}`
    const progress = Math.min(1, loop.state.x / level.length)
    this.hud.progress.style.width = `${(progress * 100).toFixed(1)}%`
    this.hud.time.textContent = `${formatTime(Math.max(0, loop.state.step / STEP_RATE))} · ${Math.round(progress * 100)}%`
    this.fpsFrames++
    if (now - this.fpsSince >= 500) {
      this.hud.fps.textContent = `${Math.round((this.fpsFrames * 1000) / (now - this.fpsSince))} fps`
      this.fpsFrames = 0
      this.fpsSince = now
    }
  }

  /**
   * Autoplay: replays the verifier's known-good inputs (presses and releases, so ship flying works
   * too), or for hand-made levels taps at each solution time. Lets you watch and hear the sync.
   */
  private feedAutoplay(loop: GameLoop, level: Level, t: number): void {
    if (level.solutionEvents) {
      const events = level.solutionEvents
      while (this.autoplayNext < events.length && events[this.autoplayNext]!.step / STEP_RATE <= t) {
        const e = events[this.autoplayNext++]!
        loop.input((e.step + 0.5) / STEP_RATE, e.down)
      }
      return
    }
    const solution = level.solution ?? []
    while (this.autoplayNext < solution.length && solution[this.autoplayNext]! <= t) {
      const jt = solution[this.autoplayNext++]!
      loop.input(jt, true)
      loop.input(jt + 2 / STEP_RATE, false)
    }
  }

  private updateOverlay(): void {
    const auto = this.autoplay ? '<p class="tagline">Autoplay on (A to toggle)</p>' : ''
    const msg: Record<Phase, string> = {
      ready: `<h2>Ready?</h2><p>Space / ↑ / click to start. Jump with the same keys; hold to keep jumping.</p>
              <p class="muted">A: autoplay · H: hitboxes · D: analysis view · Esc: menu</p>${auto}`,
      playing: auto,
      paused: `<h2>Paused</h2><p>Press to resume.</p>`,
      dead: '',
      finished: `<h2>Level complete!</h2><p>${this.attempt} attempt${this.attempt === 1 ? '' : 's'}. Press to play again.</p>`,
    }
    this.overlay.innerHTML = msg[this.phase]
    this.overlay.classList.toggle('visible', msg[this.phase] !== '' && msg[this.phase] !== auto)
    this.overlay.classList.toggle('subtle', this.phase === 'playing' && this.autoplay)
  }
}
