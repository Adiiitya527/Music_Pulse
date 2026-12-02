import { STEP_RATE } from './constants.ts'
import type { Level } from './level.ts'
import { step, type InputEvent } from './physics.ts'
import { initialState, type PlayerState } from './player.ts'

/**
 * The game loop's core, with no DOM and no clock of its own. The caller passes in song time
 * (seconds, from the audio clock), and the loop runs physics steps until it has caught up:
 *
 *     target = floor(songTime · STEP_RATE)
 *     while state.step < target: apply due inputs, step()
 *
 * So time comes only from the audio. A slow frame just runs more steps on the next frame; a fast
 * monitor runs fewer per frame. Either way the *same steps* happen with the *same inputs*, so
 * the outcome can't depend on frame rate (tests/game/loop.test.ts checks exactly that).
 *
 * Inputs are stamped with the song time of the actual key/touch event and applied at the step
 * that time falls in, not at the next frame. If an event arrives for a step that has already been
 * simulated (clock jitter), it applies at the next step instead. Every applied event is recorded
 * with its effective step, so `recorded` replayed through `simulate()` reproduces the run exactly.
 *
 * Rendering: `prev` and `state` are the last two steps, and `alpha` says how far song time is
 * between them, so drawing lerp(prev, state, alpha) moves smoothly at any refresh rate. (This
 * shows the world one step, ~4 ms, behind the audio, which is too little to perceive.)
 */
export class GameLoop {
  readonly level: Level
  state: PlayerState
  prev: PlayerState
  /** Applied inputs with the step they took effect at: a replay of this attempt. */
  readonly recorded: InputEvent[] = []
  private pending: InputEvent[] = []
  private held = false

  /** Safety valve: never run more than this many steps in one call (10 s of game time). */
  static readonly MAX_STEPS_PER_ADVANCE = 10 * STEP_RATE

  /** `start`: the state to begin from (the level start, or a checkpoint's respawn state). */
  constructor(level: Level, start: PlayerState = initialState()) {
    this.level = level
    this.state = start
    this.prev = start
  }

  get done(): boolean {
    return this.state.dead || this.state.finished
  }

  /** Queue a press/release that happened at `songTime`. */
  input(songTime: number, down: boolean): void {
    if (this.done) return
    const s = Math.max(this.state.step, Math.floor(songTime * STEP_RATE))
    this.pending.push({ step: s, down })
    // Keep pending sorted by step; stable for equal steps so press/release order survives.
    this.pending.sort((a, b) => a.step - b.step)
  }

  /** Run physics up to `songTime`. Returns the number of steps run. */
  advanceTo(songTime: number): number {
    const target = Math.floor(songTime * STEP_RATE)
    let n = 0
    while (!this.done && this.state.step < target && n < GameLoop.MAX_STEPS_PER_ADVANCE) {
      while (this.pending.length && this.pending[0]!.step <= this.state.step) {
        const ev = this.pending.shift()!
        this.held = ev.down
        this.recorded.push({ step: this.state.step, down: ev.down })
      }
      this.prev = this.state
      this.state = step(this.state, this.held, this.level)
      n++
    }
    return n
  }

  /** Interpolation factor for rendering at `songTime`, in [0, 1]. */
  alpha(songTime: number): number {
    if (this.done) return 1
    // state is at time step/240 and prev one step earlier; after advanceTo, songTime·240 lies in
    // [step, step + 1), so this fraction places the drawn frame at songTime − 1 step.
    return Math.max(0, Math.min(1, songTime * STEP_RATE - this.state.step))
  }
}
