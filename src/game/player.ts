/**
 * Player state. Everything the physics needs, nothing else, and only numbers and booleans,
 * so a state can be copied, compared bit-for-bit in tests, and interpolated for rendering.
 *
 * Modes: only 'cube' exists in Milestone 3. The field is here so ship mode (Milestone 5) can
 * be added as another branch in physics.step without changing the state shape.
 */
export type PlayerMode = 'cube'

export interface PlayerState {
  /** Physics steps completed. The state describes time step / STEP_RATE. */
  step: number
  /** Left edge (x = step · DX). */
  x: number
  /** Bottom edge. */
  y: number
  /** Vertical velocity in blocks per step. */
  vy: number
  onGround: boolean
  dead: boolean
  finished: boolean
  mode: PlayerMode
  /** Steps since leaving the ground (visual rotation only). */
  airSteps: number
  /** Resting orientation in quarter turns (visual only): the cube lands on a face, not a corner. */
  quarterTurns: number
}

export function initialState(): PlayerState {
  return {
    step: 0,
    x: 0,
    y: 0,
    vy: 0,
    onGround: true,
    dead: false,
    finished: false,
    mode: 'cube',
    airSteps: 0,
    quarterTurns: 0,
  }
}
