import { Player } from '../audio/playback.ts'
import { checkpointState, findCheckpoints, type Checkpoint } from '../game/checkpoints.ts'
import { PLAYER_SIZE, SPEED, STEP_RATE } from '../game/constants.ts'
import { attachJumpInput } from '../game/input.ts'
import type { Level } from '../game/level.ts'
import { GameLoop } from '../game/loop.ts'
import type { PlayerState } from '../game/player.ts'
import { effectsAt, type MusicCues } from '../render/effects.ts'
import { ParticlePool } from '../render/particles.ts'
import { Renderer } from '../render/renderer.ts'
import { formatTime } from './debug.ts'

/**
 * The play screen: owns one Player (audio + clock), one GameLoop per attempt, the renderer, and
 * the attempt flow:
 *
 *   ready ──press──▶ playing ──crash──▶ dead ──0.7 s──▶ playing (attempt + 1, from the last
 *                                                         checkpoint reached, or from 0)
 *                      │  ▲
 *               tab hidden └─press── paused
 *                      └──reach end──▶ finished ──press──▶ playing (attempt 1)
 *
 * Each frame: read the *heard* song time from the audio clock, advance physics to it, draw.
 * Effects and particles are computed from song time and from changes in player state between
 * frames; they're visual only and never feed back into the game.
 */
type Phase = 'ready' | 'playing' | 'paused' | 'dead' | 'finished'

const RESPAWN_MS = 700
/** On a checkpoint respawn the song restarts this long before the checkpoint, cube waiting. */
const CHECKPOINT_PREROLL_SEC = 1
const CHECKPOINTS_KEY = 'pulse:checkpoints'
/** Auto-quality: drop to 'low' if the frame rate stays under this for LOW_FPS_WINDOWS × 0.5 s. */
const LOW_FPS = 50
const LOW_FPS_WINDOWS = 4

export interface GameStartOptions {
  ctx: AudioContext
  buffer: AudioBuffer
  level: Level
  title: string
  /** Beats, kicks and sections for the beat-reactive visuals. */
  cues: MusicCues | null
  /** Best progress so far on this level (0…1). */
  best: number
  /**
   * Called when an attempt ends (crash or finish), except autoplay runs. `countsForBest` is false
   * for attempts resumed from a checkpoint: only full runs from the start set a best.
   */
  onAttemptEnd?: (progress: number, finished: boolean, countsForBest: boolean) => void
}

export class GameScreen {
  private readonly canvas: HTMLCanvasElement
  private readonly overlay: HTMLElement
  private readonly hud: {
    attempt: HTMLElement
    progress: HTMLElement
    best: HTMLElement
    time: HTMLElement
    fps: HTMLElement
    title: HTMLElement
  }
  private readonly renderer: Renderer
  private readonly particles = new ParticlePool(600)
  private player: Player | null = null
  private level: Level | null = null
  private loop: GameLoop | null = null
  private cues: MusicCues | null = null
  private onAttemptEnd: GameStartOptions['onAttemptEnd']
  private phase: Phase = 'ready'
  private attempt = 0
  private best = 0
  private newBest = false
  private deathAt = 0
  private detachInput: (() => void) | null = null
  private raf = 0
  private autoplay = false
  /** Autoplay was on at some point this attempt: don't count it as a real run. */
  private autoplayUsed = false
  private autoplayNext = 0
  private showHitboxes = false
  private reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  private lastFrame = 0
  private seen: PlayerState | null = null
  private fpsFrames = 0
  private fpsSince = 0
  private slowWindows = 0
  private checkpoints: Checkpoint[] = []
  /** Index of the latest checkpoint reached in the current run (−1: none yet). */
  private cpIndex = -1
  /** This attempt started from a checkpoint (practice): it can't set a best. */
  private fromCheckpoint = false
  private useCheckpoints = readFlag(CHECKPOINTS_KEY, true)
  private readonly onVisibility = () => {
    if (document.hidden && this.phase === 'playing') this.pause()
  }
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.code === 'KeyA') {
      this.autoplay = !this.autoplay
      if (this.autoplay) this.autoplayUsed = true
      this.updateOverlay()
    } else if (e.code === 'KeyH') {
      this.showHitboxes = !this.showHitboxes
    } else if (e.code === 'KeyM') {
      this.reduceMotion = !this.reduceMotion
      this.updateOverlay()
    } else if (e.code === 'KeyC') {
      this.useCheckpoints = !this.useCheckpoints
      writeFlag(CHECKPOINTS_KEY, this.useCheckpoints)
      this.updateOverlay()
    } else if (e.code === 'KeyQ') {
      this.renderer.setQuality(this.renderer.getQuality() === 'high' ? 'low' : 'high')
      this.slowWindows = 0
    }
  }

  constructor(root: HTMLElement) {
    root.innerHTML = `
      <div class="game-bar">
        <span class="game-title"></span>
        <span class="hud-attempt"></span>
        <div class="hud-progress" aria-label="Level progress"><div class="fill"></div><div class="best" title="Best"></div></div>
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
      progress: root.querySelector('.hud-progress > .fill')!,
      best: root.querySelector('.hud-progress > .best')!,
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
    this.cues = opts.cues
    this.best = opts.best
    this.onAttemptEnd = opts.onAttemptEnd
    this.attempt = 0
    this.phase = 'ready'
    this.seen = null
    this.checkpoints = findCheckpoints(opts.level, SPEED)
    this.cpIndex = -1
    this.particles.clear()
    this.hud.title.textContent = opts.title
    this.detachInput = attachJumpInput(this.canvas.parentElement!, {
      onPress: (t) => this.onPress(t),
      onRelease: (t) => this.onRelease(t),
    })
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('keydown', this.onKey)
    this.updateOverlay()
    this.fpsSince = this.lastFrame = performance.now()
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
        this.cpIndex = -1 // a fresh run starts from the beginning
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

  /**
   * Starts an attempt: from the latest checkpoint reached (if checkpoints are on and one was
   * reached), else from the start. From a checkpoint, physics resumes from the checkpoint's exact
   * respawn state, and the song is rewound CHECKPOINT_PREROLL_SEC earlier: the cube waits (song
   * time is before its step, so the loop doesn't advance) and you get a run-up in time with the music.
   */
  private async startAttempt(): Promise<void> {
    if (!this.player || !this.level) return
    this.attempt++
    if (!this.useCheckpoints) this.cpIndex = -1
    const cp = this.cpIndex >= 0 ? this.checkpoints[this.cpIndex]! : null
    this.fromCheckpoint = cp !== null
    this.loop = new GameLoop(this.level, cp ? checkpointState(cp) : undefined)
    this.autoplayNext = cp ? this.firstAutoplayIndexFrom(cp.step) : 0
    this.autoplayUsed = this.autoplay
    this.newBest = false
    this.seen = null
    this.phase = 'playing'
    this.updateOverlay()
    await this.player.seek(cp ? Math.max(0, cp.step / STEP_RATE - CHECKPOINT_PREROLL_SEC) : 0)
    await this.player.play()
  }

  private firstAutoplayIndexFrom(step: number): number {
    const level = this.level
    if (!level) return 0
    if (level.solutionEvents) {
      const i = level.solutionEvents.findIndex((e) => e.step >= step)
      return i < 0 ? level.solutionEvents.length : i
    }
    const sol = level.solution ?? []
    const i = sol.findIndex((t) => t * STEP_RATE >= step)
    return i < 0 ? sol.length : i
  }

  private pause(): void {
    this.player?.pause()
    this.phase = 'paused'
    this.updateOverlay()
  }

  /** Records the end of an attempt: best progress, "new best", and the callback for the library. */
  private endAttempt(progress: number, finished: boolean): void {
    if (this.autoplayUsed) return
    const counts = !this.fromCheckpoint
    if (counts && progress > this.best + 1e-9) {
      this.newBest = this.best > 0 || progress > 0.05
      this.best = progress
    }
    this.onAttemptEnd?.(progress, finished, counts)
  }

  private frame(): void {
    const player = this.player
    const loop = this.loop
    const level = this.level
    if (!player || !loop || !level) return
    const now = performance.now()
    const dt = Math.min(0.05, (now - this.lastFrame) / 1000)
    this.lastFrame = now
    const t = player.currentTime()

    if (this.phase === 'playing') {
      if (this.autoplay) this.feedAutoplay(loop, level, t)
      loop.advanceTo(t)
      if (loop.state.dead) {
        player.pause()
        this.phase = 'dead'
        this.deathAt = now
        this.endAttempt(Math.min(1, loop.state.x / level.length), false)
        this.updateOverlay()
      } else if (loop.state.finished || (!player.isPlaying && t >= player.duration - 0.05)) {
        player.pause()
        this.phase = 'finished'
        this.endAttempt(1, true)
        this.updateOverlay()
      }
    } else if (this.phase === 'dead' && now - this.deathAt > RESPAWN_MS) {
      void this.startAttempt()
    }

    // Checkpoints reached this frame light up (and are where the next crash respawns).
    while (
      this.useCheckpoints &&
      this.phase === 'playing' &&
      this.cpIndex + 1 < this.checkpoints.length &&
      loop.state.step >= this.checkpoints[this.cpIndex + 1]!.step &&
      !loop.state.dead
    ) {
      const c = this.checkpoints[++this.cpIndex]!
      this.particles.burst(c.x + 0.5, 1.2, 18, { speed: [2, 5], angle: [0, 2 * Math.PI], life: [0.3, 0.6], size: [0.08, 0.16], color: 2 }, Math.random)
    }
    this.spawnParticles(loop.state)
    this.particles.update(dt)

    const flash = this.phase === 'dead' ? Math.max(0, 1 - (now - this.deathAt) / RESPAWN_MS) : 0
    const alpha = this.phase === 'playing' ? loop.alpha(t) : 1
    const fx = effectsAt(this.cues, this.phase === 'playing' ? t : -1, this.reduceMotion)
    this.renderer.draw({
      prev: loop.prev,
      state: loop.state,
      alpha,
      level,
      flash,
      showHitboxes: this.showHitboxes,
      fx,
      particles: this.particles,
      attempt: this.fromCheckpoint ? 0 : this.attempt,
      checkpoints: this.useCheckpoints ? this.checkpoints.map((c, i) => ({ x: c.x, reached: i <= this.cpIndex })) : [],
    })

    // HUD
    this.hud.attempt.textContent = `Attempt ${Math.max(1, this.attempt)}`
    const progress = Math.min(1, loop.state.x / level.length)
    this.hud.progress.style.width = `${(progress * 100).toFixed(1)}%`
    this.hud.best.style.left = `${(this.best * 100).toFixed(1)}%`
    this.hud.best.hidden = this.best <= 0
    const cpText = this.useCheckpoints && this.checkpoints.length ? ` · checkpoint ${this.cpIndex + 1}/${this.checkpoints.length}` : ''
    this.hud.time.textContent = `${formatTime(Math.max(0, loop.state.step / STEP_RATE))} · ${Math.round(progress * 100)}% · best ${Math.round(this.best * 100)}%${cpText}`
    this.fpsFrames++
    if (now - this.fpsSince >= 500) {
      const fps = (this.fpsFrames * 1000) / (now - this.fpsSince)
      // Auto-quality: only judge while actually playing (menus and pauses idle the GPU).
      if (this.phase === 'playing' && this.renderer.getQuality() === 'high') {
        this.slowWindows = fps < LOW_FPS ? this.slowWindows + 1 : 0
        if (this.slowWindows >= LOW_FPS_WINDOWS) this.renderer.setQuality('low')
      }
      this.hud.fps.textContent = `${Math.round(fps)} fps${this.renderer.getQuality() === 'low' ? ' · low quality (Q)' : ''}`
      this.fpsFrames = 0
      this.fpsSince = now
    }
  }

  /** Particles from what changed since the last frame: jumps, landings, portals, the ship, death. */
  private spawnParticles(s: PlayerState): void {
    const prev = this.seen
    this.seen = s
    const p = this.particles
    const r = Math.random
    const cx = s.x + PLAYER_SIZE / 2
    if (!prev || prev.step > s.step) return // a new attempt started
    if (s.dead && !prev.dead) {
      // Shatter: the cube bursts into its own colour, plus a few red sparks.
      p.burst(cx, s.y + 0.5, 28, { speed: [2, 9], angle: [0, 2 * Math.PI], life: [0.4, 0.9], size: [0.12, 0.3], color: 0, gravity: 18 }, r)
      p.burst(cx, s.y + 0.5, 12, { speed: [4, 12], angle: [0, 2 * Math.PI], life: [0.2, 0.5], size: [0.06, 0.12], color: 3 }, r)
      return
    }
    if (s.dead) return
    if (s.finished && !prev.finished) {
      p.burst(cx, s.y + 1, 40, { speed: [3, 10], angle: [0.3, Math.PI - 0.3], life: [0.6, 1.4], size: [0.08, 0.2], color: 4, gravity: 10 }, r)
    }
    if (s.mode !== prev.mode) {
      p.burst(cx, s.y + 0.5, 20, { speed: [2, 6], angle: [0, 2 * Math.PI], life: [0.3, 0.6], size: [0.08, 0.16], color: 2 }, r)
    }
    if (s.mode === 'cube') {
      if (prev.onGround && !s.onGround && s.vy > 0) {
        // Jump: a puff of dust kicked backwards from the feet.
        p.burst(s.x + 0.3, s.y, 8, { speed: [1, 3.5], angle: [Math.PI * 0.55, Math.PI * 0.95], life: [0.2, 0.45], size: [0.08, 0.16], color: 1, gravity: 6 }, r)
      } else if (!prev.onGround && s.onGround) {
        // Landing: dust to both sides.
        p.burst(cx, s.y, 10, { speed: [1, 4], angle: [0.05, Math.PI - 0.05], life: [0.2, 0.4], size: [0.06, 0.14], color: 1, gravity: 8 }, r)
      }
    } else if (this.phase === 'playing') {
      // Ship exhaust: particles stay put in the world while the ship flies on, forming a trail.
      p.emit({ x: s.x + 0.05, y: s.y + 0.5 + (r() - 0.5) * 0.25, vx: -1 - r() * 2, vy: (r() - 0.5) * 1.5, life: 0.35, size: 0.12, color: 0 })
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
    const auto = this.autoplay ? '<p class="tagline">Autoplay on (A to toggle) · not counted for best</p>' : ''
    const onOff = (on: boolean) => `<b class="${on ? 'on' : 'off'}">${on ? 'on' : 'off'}</b>`
    const key = (k: string, what: string) => `<span class="key"><kbd>${k}</kbd>${what}</span>`
    const msg: Record<Phase, string> = {
      ready: `<p class="eyebrow">Get ready</p><h2>Ready?</h2>
              <p class="lead"><kbd>Space</kbd> <kbd>↑</kbd> or click to start. Same keys to jump; hold to keep jumping or to fly.</p>
              ${this.best > 0 ? `<p class="best-chip">Best ${Math.round(this.best * 100)}%</p>` : ''}
              <p class="muted">${this.useCheckpoints ? 'Checkpoints on: a crash respawns at the last one reached. Only full runs set a best.' : 'Checkpoints off: every crash restarts the song. Runs count for best.'}</p>
              <p class="keys">${key('C', `checkpoints ${onOff(this.useCheckpoints)}`)}${key('A', 'autoplay')}${key('H', 'hitboxes')}${key('M', `reduced motion ${onOff(this.reduceMotion)}`)}${key('Q', 'quality')}${key('D', 'analysis')}${key('Esc', 'menu')}</p>${auto}`,
      playing: auto,
      paused: `<p class="eyebrow">Paused</p><h2>Paused</h2><p class="lead">Press to resume.</p>`,
      dead: this.newBest ? `<h2 class="new-best">New best · ${Math.round(this.best * 100)}%</h2>` : '',
      finished: this.fromCheckpoint
        ? `<p class="eyebrow">Practice run</p><h2>Level complete (from a checkpoint)</h2><p class="lead">${this.attempt} attempt${this.attempt === 1 ? '' : 's'}. Now try it in one go: press <kbd>C</kbd> to turn checkpoints off, then press to play.</p>`
        : `<p class="eyebrow">Cleared</p><h2 class="win">Level complete!</h2><p class="lead">${this.attempt} attempt${this.attempt === 1 ? '' : 's'}. Press to play again.</p>`,
    }
    this.overlay.innerHTML = msg[this.phase]
    this.overlay.classList.toggle('visible', msg[this.phase] !== '' && msg[this.phase] !== auto)
    this.overlay.classList.toggle('subtle', this.phase === 'playing' && this.autoplay)
  }
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    /* storage blocked: the setting just isn't remembered */
  }
}
