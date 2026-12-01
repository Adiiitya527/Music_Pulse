import { overlaps, obstacleBox, spikeHitbox, type Box } from './collision.ts'
import { DX, GRAVITY_STEP, JUMP_STEPS, JUMP_VELOCITY_STEP, PLAYER_SIZE } from './constants.ts'
import { forEachObstacleIn, type Level, type Obstacle } from './level.ts'
import { initialState, type PlayerState } from './player.ts'

/**
 * How far below a block's top the cube's bottom may have been on the previous step and still
 * count as landing on it rather than crashing into its side. Rewards a landing that clips the
 * corner by a hair. A multiple of 1/2048, so exactness is preserved.
 */
export const LAND_TOLERANCE = 205 / 2048 // ≈ 0.1 block

/**
 * One physics step (1/240 s). Pure: returns a new state and never reads a clock, the DOM or
 * Math.random, so the same (state, held, level) always gives the same result. The game loop and
 * the level verifier both call exactly this function.
 *
 * `held`: whether the jump button is down during this step.
 *
 * Order within a step:
 *   1. jump if on the ground and the button is held (holding = re-jump on every landing)
 *   2. gravity, then move:  vy ← vy − g,  y ← y + vy,  x ← (step + 1)·DX
 *   3. blocks: landing on top snaps y to the top; any other overlap (side, underside) kills
 *   4. ground: y ≤ 0 → y = 0
 *   5. spikes: overlap with a spike's hitbox kills
 *   6. reaching level.length finishes the level
 */
export function step(s: PlayerState, held: boolean, level: Level): PlayerState {
  if (s.dead || s.finished) return s

  let vy = s.vy
  let onGround = s.onGround
  if (onGround && held) {
    vy = JUMP_VELOCITY_STEP
    onGround = false
  }

  vy -= GRAVITY_STEP
  let y = s.y + vy
  const nextStep = s.step + 1
  const x = nextStep * DX // computed from the step count, never accumulated → no drift
  const prevY = s.y
  onGround = false
  let dead = false

  // Blocks, phase 1: find the highest block we can land on.
  const blocks: Obstacle[] = []
  const spikes: Obstacle[] = []
  forEachObstacleIn(level, x, x + PLAYER_SIZE, (o) => (o.kind === 'block' ? blocks : spikes).push(o))
  let box: Box = { x0: x, x1: x + PLAYER_SIZE, y0: y, y1: y + PLAYER_SIZE }
  for (const b of blocks) {
    const bb = obstacleBox(b)
    if (!overlaps(box, bb)) continue
    if (vy <= 0 && prevY >= bb.y1 - LAND_TOLERANCE && bb.y1 > y) {
      y = bb.y1
      vy = 0
      onGround = true
      box = { x0: x, x1: x + PLAYER_SIZE, y0: y, y1: y + PLAYER_SIZE }
    }
  }
  // Blocks, phase 2: after snapping onto the best top, any remaining overlap is a crash.
  for (const b of blocks) if (overlaps(box, obstacleBox(b))) dead = true

  if (y <= 0) {
    y = 0
    vy = 0
    onGround = true
    box = { x0: x, x1: x + PLAYER_SIZE, y0: y, y1: y + PLAYER_SIZE }
  }

  for (const sp of spikes) if (overlaps(box, spikeHitbox(sp))) dead = true

  // Visual rotation bookkeeping: 180° per full jump; land on the nearest face.
  let airSteps = s.airSteps
  let quarterTurns = s.quarterTurns
  if (onGround) {
    if (airSteps > 0) quarterTurns = (quarterTurns + Math.round((2 * airSteps) / JUMP_STEPS)) % 4
    airSteps = 0
  } else {
    airSteps++
  }

  return {
    step: nextStep,
    x,
    y,
    vy,
    onGround,
    dead,
    finished: !dead && x >= level.length,
    mode: s.mode,
    airSteps,
    quarterTurns,
  }
}

/** A press or release of the jump button, at a physics step. */
export interface InputEvent {
  step: number
  down: boolean
}

export interface SimResult {
  final: PlayerState
  /** Step at which the player died, or null. */
  deathStep: number | null
  finished: boolean
}

/**
 * Runs a whole attempt headless: no audio, no frames, just steps. Inputs must be sorted by step;
 * an event at step s takes effect from step s on (the same rule the live loop uses).
 */
export function simulate(level: Level, inputs: InputEvent[], maxSteps = Infinity): SimResult {
  let s = initialState()
  let held = false
  let next = 0
  while (!s.dead && !s.finished && s.step < maxSteps) {
    while (next < inputs.length && inputs[next]!.step <= s.step) held = inputs[next++]!.down
    s = step(s, held, level)
  }
  return { final: s, deathStep: s.dead ? s.step : null, finished: s.finished }
}

/** Converts jump times (seconds) to press/release events: press at t, release 2 steps later. */
export function tapsToInputs(times: number[], stepRate: number): InputEvent[] {
  const events: InputEvent[] = []
  for (const t of times) {
    const s = Math.floor(t * stepRate)
    events.push({ step: s, down: true }, { step: s + 2, down: false })
  }
  return events.sort((a, b) => a.step - b.step)
}
