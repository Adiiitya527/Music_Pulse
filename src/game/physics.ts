import { overlaps, obstacleBox, spikeHitbox } from './collision.ts'
import {
  DX,
  GRAVITY_STEP,
  JUMP_STEPS,
  JUMP_VELOCITY_STEP,
  PLAYER_SIZE,
  SHIP_ACCEL,
  SHIP_CEILING,
  SHIP_MAX_VY,
  FOOT_INSET,
  PAD_THICKNESS,
  PAD_VELOCITY_STEP,
  PIT_DEATH_DEPTH,
} from './constants.ts'
import { firstObstacleFrom, type Level, type Obstacle } from './level.ts'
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
 * `held`: whether the button is down during this step. A *press* is held now but not last step.
 *
 * Cube:
 *   1. jump if on the ground and the button is held (holding = re-jump on every landing);
 *      in the air, a press while touching an unused jump orb jumps again (once per orb)
 *   2. gravity, then move:  vy ← vy − g,  y ← y + vy,  x ← (step + 1)·DX
 *   3. blocks: landing on top snaps y to the top; any other overlap (side, underside) kills
 *   4. ground: y ≤ 0 → y = 0, unless the cube's feet are over a pit: then it keeps falling,
 *      and dies below −PIT_DEATH_DEPTH (or on hitting the pit's far wall)
 *   5. jump pads: a falling or resting cube touching one is launched (PAD_VELOCITY_STEP)
 * Ship:
 *   1. vy ← clamp(vy ± SHIP_ACCEL, ±SHIP_MAX_VY)  (+ while held, − while released), y ← y + vy
 *   2. floor (y = 0, except over pits) and ceiling (y = SHIP_CEILING − 1) stop the ship; sliding
 *      along them is safe
 *   3. any overlap with a block kills (no landing on platforms in a ship)
 * Both:
 *   6. spikes (standing or hanging): overlap with the hitbox kills
 *   7. portals: overlapping one switches the mode, effective from the next step
 *   8. reaching level.length finishes the level
 */
export function step(s: PlayerState, held: boolean, level: Level): PlayerState {
  if (s.dead || s.finished) return s

  const nextStep = s.step + 1
  const x = nextStep * DX // computed from the step count, never accumulated → no drift
  const x1 = x + PLAYER_SIZE

  // Obstacles that can touch the player this step: obs[first … end) (sorted by x). Iterated
  // directly, with no arrays or closures, because the level verifier calls this millions of times.
  // Decorations ('deco') are visual only and skipped everywhere.
  const obs = level.obstacles
  const first = firstObstacleFrom(level, x)
  let end = first
  while (end < obs.length && obs[end]!.x < x1) end++

  let vy = s.vy
  let y: number
  let onGround = false
  let dead = false
  let lastOrbX = s.lastOrbX
  const prevY = s.y
  const pit = overPit(obs, first, end, x)

  if (s.mode === 'ship') {
    vy += held ? SHIP_ACCEL : -SHIP_ACCEL
    if (vy > SHIP_MAX_VY) vy = SHIP_MAX_VY
    if (vy < -SHIP_MAX_VY) vy = -SHIP_MAX_VY
    y = s.y + vy
    if (y <= 0) {
      if (!pit) {
        if (prevY < 0) dead = true // flew into the pit's far wall
        y = 0
        if (vy < 0) vy = 0
        onGround = true
      } else if (y < -PIT_DEATH_DEPTH) dead = true
    }
    const top = SHIP_CEILING - PLAYER_SIZE
    if (y >= top) {
      y = top
      if (vy > 0) vy = 0
    }
    for (let i = first; i < end; i++) {
      const b = obs[i]!
      if (b.kind === 'block' && overlaps({ x0: x, x1, y0: y, y1: y + PLAYER_SIZE }, obstacleBox(b))) dead = true
    }
  } else {
    if (s.onGround && held) {
      vy = JUMP_VELOCITY_STEP
    } else if (!s.onGround && held && !s.held) {
      const orb = availableOrb(level, s)
      if (orb) {
        vy = JUMP_VELOCITY_STEP
        lastOrbX = orb.x
      }
    }
    vy -= GRAVITY_STEP
    y = s.y + vy

    // Blocks, phase 1: find the highest block we can land on.
    for (let i = first; i < end; i++) {
      const b = obs[i]!
      if (b.kind !== 'block' || b.x + b.w <= x) continue
      const top = b.y + b.h
      if (!(y < top && y + PLAYER_SIZE > b.y)) continue // no vertical overlap
      if (vy <= 0 && prevY >= top - LAND_TOLERANCE && top > y) {
        y = top
        vy = 0
        onGround = true
      }
    }
    // Blocks, phase 2: after snapping onto the best top, any remaining overlap is a crash.
    for (let i = first; i < end; i++) {
      const b = obs[i]!
      if (b.kind === 'block' && overlaps({ x0: x, x1, y0: y, y1: y + PLAYER_SIZE }, obstacleBox(b))) dead = true
    }

    if (y <= 0) {
      if (!pit) {
        // Over solid ground: land, unless we were already below ground level (inside a pit),
        // in which case we've just run into the pit's far wall.
        if (prevY < 0) dead = true
        y = 0
        vy = 0
        onGround = true
      } else if (y < -PIT_DEATH_DEPTH) {
        dead = true
      }
    }

    // Jump pads launch a falling or resting cube that touches them.
    if (!dead && vy <= 0) {
      for (let i = first; i < end; i++) {
        const p = obs[i]!
        if (p.kind === 'pad' && overlaps({ x0: x, x1, y0: y, y1: y + PLAYER_SIZE }, { x0: p.x, x1: p.x + p.w, y0: p.y, y1: p.y + PAD_THICKNESS })) {
          vy = PAD_VELOCITY_STEP
          onGround = false
          break
        }
      }
    }
  }

  let mode = s.mode
  for (let i = first; i < end; i++) {
    const o = obs[i]!
    if (o.kind === 'spike' && overlaps({ x0: x, x1, y0: y, y1: y + PLAYER_SIZE }, spikeHitbox(o))) dead = true
    else if (o.kind === 'portal' && o.mode && o.x + o.w > x) mode = o.mode
  }
  if (mode === 'ship' && s.mode === 'cube') {
    // Entering a ship: keep the vertical speed, but within the ship's limits.
    vy = Math.max(-SHIP_MAX_VY, Math.min(SHIP_MAX_VY, vy))
  }

  // Visual rotation bookkeeping: 180° per full jump; land on the nearest face.
  let airSteps = s.airSteps
  let quarterTurns = s.quarterTurns
  if (onGround || mode === 'ship') {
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
    // A cube that just left a ship is airborne until it lands.
    onGround: mode === 'cube' && s.mode === 'ship' ? onGround && y === 0 && vy === 0 : onGround,
    dead,
    finished: !dead && x >= level.length,
    mode,
    airSteps,
    quarterTurns,
    held,
    lastOrbX,
  }
}

/** True if the cube's feet ([x + FOOT_INSET, x + 1 − FOOT_INSET]) are entirely over one pit. */
function overPit(obs: Level['obstacles'], first: number, end: number, x: number): boolean {
  const f0 = x + FOOT_INSET
  const f1 = x + PLAYER_SIZE - FOOT_INSET
  for (let i = first; i < end; i++) {
    const p = obs[i]!
    if (p.kind === 'pit' && p.x <= f0 && f1 <= p.x + p.w) return true
  }
  return false
}

/**
 * The jump orb a press would use from state `s`, if any: a cube in the air, overlapping an orb
 * further right than the last one it used. The verifier uses this same function to know where
 * mid-air decisions exist, so physics and verifier can't disagree.
 */
export function availableOrb(level: Level, s: PlayerState): Obstacle | null {
  if (s.mode !== 'cube' || s.onGround || s.dead || s.finished) return null
  const obs = level.obstacles
  for (let i = firstObstacleFrom(level, s.x); i < obs.length && obs[i]!.x < s.x + PLAYER_SIZE; i++) {
    const o = obs[i]!
    if (o.kind !== 'orb' || o.x <= s.lastOrbX) continue
    if (overlaps({ x0: s.x, x1: s.x + PLAYER_SIZE, y0: s.y, y1: s.y + PLAYER_SIZE }, obstacleBox(o))) return o
  }
  return null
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
export function simulate(level: Level, inputs: InputEvent[], maxSteps = Infinity, start: PlayerState = initialState()): SimResult {
  let s = start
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
