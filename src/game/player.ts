/**
 * Player state. Everything the physics needs, nothing else, and only numbers and booleans,
 * so a state can be copied, compared bit-for-bit in tests, and interpolated for rendering.
 *
 * Modes: 'cube' (jumps) and 'ship' (flies while held). Portals in the level switch between
 * them; physics.step branches on the mode.
 */
export type PlayerMode = 'cube' | 'ship'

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
  /** Whether the button was down during the last step, so a *fresh* press can be told from a hold. */
  held: boolean
  /** x of the last jump orb used; an orb can only be used once (orbs further right are still fresh). */
  lastOrbX: number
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
    held: false,
    lastOrbX: -1e9,
  }
}
