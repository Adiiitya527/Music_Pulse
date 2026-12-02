/**
 * Game feel and physics constants. Units: lengths in blocks (1 block = the cube's size),
 * physics in per-step units (1 step = 1/240 s) so the integrator needs no dt multiplications.
 *
 * Exactness by construction. The integrator is semi-implicit Euler, per step:
 *     vy ← vy − g          (g = GRAVITY_STEP, blocks/step²)
 *     y  ← y + vy
 * Starting a jump with vy = v0 from y = 0, after k steps:
 *     y_k = k·v0 − g·k(k+1)/2
 * Choosing v0 = g·(N+1)/2 makes y_N = 0 exactly: the jump lasts exactly N steps. The apex is at
 * k = (N+1)/2 (N odd), with height
 *     H = g·(N+1)(N−1)/8.
 * We also pick g = 3/2048, a *dyadic* rational. Then v0 and every y_k are whole multiples of
 * 1/2048, which IEEE doubles represent exactly, so nothing is ever rounded: the jump lands on
 * y = 0 exactly (not 1e-17), and lands exactly on block tops at whole or half-block heights.
 */

/** Physics steps per second. */
export const STEP_RATE = 240

/** Horizontal run speed in blocks per second. Time maps to x: x = SPEED · t. */
export const SPEED = 10

/** Horizontal distance per step. (x is always computed as step·DX, never accumulated.) */
export const DX = SPEED / STEP_RATE

/** g in blocks/step². 3·2⁻¹¹, dyadic, so the jump arithmetic is exact. ≈ 84.4 blocks/s². */
export const GRAVITY_STEP = 3 / 2048

/** N: steps a jump from flat ground stays in the air. Odd, so the apex falls on a whole step. */
export const JUMP_STEPS = 107

/** v0 = g·(N+1)/2 in blocks/step (≈ 19 blocks/s). */
export const JUMP_VELOCITY_STEP = (GRAVITY_STEP * (JUMP_STEPS + 1)) / 2

/** H = g·(N+1)(N−1)/8 ≈ 2.10 blocks. */
export const JUMP_HEIGHT = (GRAVITY_STEP * (JUMP_STEPS + 1) * (JUMP_STEPS - 1)) / 8

/** Seconds in the air for a jump from flat ground (≈ 0.446 s). */
export const JUMP_DURATION = JUMP_STEPS / STEP_RATE

/** Horizontal distance covered by one jump (≈ 4.46 blocks). */
export const JUMP_DISTANCE = JUMP_STEPS * DX

/** The cube is 1×1 block. */
export const PLAYER_SIZE = 1

/**
 * Spikes are drawn as a full-cell triangle but only kill inside this smaller box (fractions of
 * the cell). Hitboxes smaller than the art are standard in the genre: deaths you didn't see coming
 * feel unfair, near-misses feel great.
 */
export const SPIKE_HITBOX = { x0: 0.3, x1: 0.7, y0: 0, y1: 0.55 }

// ── Ship mode ────────────────────────────────────────────────────────────────────────────────
// Hold to thrust up, release to fall. Per step: vy ← clamp(vy ± SHIP_ACCEL, ±SHIP_MAX_VY),
// y ← y + vy. Both constants are dyadic (multiples of 1/1024), so like the cube, every ship
// position and velocity is exact in floating point and replays are bit-identical.

/** Vertical acceleration per step², both thrusting (held) and falling (released). ≈ 57.6 blocks/s². */
export const SHIP_ACCEL = 1 / 1024

/** Maximum vertical speed in blocks/step (= 11.25 blocks/s). Reached after 48 steps (0.2 s). */
export const SHIP_MAX_VY = 3 / 64

/** In ship mode the play area is bounded: floor at y = 0, ceiling at y = SHIP_CEILING (both safe to slide on). */
export const SHIP_CEILING = 7

// ── Phase 2 obstacles ────────────────────────────────────────────────────────────────────────

/**
 * Jump pads launch the cube with the same exact construction as a jump, but longer: the launch
 * lasts PAD_STEPS steps from flat ground, so v = g·(N+1)/2 and the apex is g(N+1)(N−1)/8 (all
 * multiples of 1/2048, exact).
 */
export const PAD_STEPS = 139
export const PAD_VELOCITY_STEP = (GRAVITY_STEP * (PAD_STEPS + 1)) / 2
/** = 57960/16384 ≈ 3.54 blocks. */
export const PAD_HEIGHT = (GRAVITY_STEP * (PAD_STEPS + 1) * (PAD_STEPS - 1)) / 8
/** A pad is a thin slab on the ground (or on a block top). */
export const PAD_THICKNESS = 0.25

/** Jump orbs: a fresh press while touching one gives a mid-air jump with the normal jump velocity. */
export const ORB_SIZE = 1

/**
 * Over a pit there's no ground. A cube is over solid ground unless its "feet" — the middle half of
 * its bottom edge, [x + 0.25, x + 0.75] — are entirely over the pit, so a cube can step past a
 * pit's edge by a quarter block either way (forgiving, like the spike hitboxes). Fall below
 * this depth and you're dead.
 */
export const FOOT_INSET = 0.25
export const PIT_DEATH_DEPTH = 1

/**
 * How far past an obstacle's right edge a player can still be in the air, by obstacle kind:
 * after clearing a spike/block/pit, at most one jump; after a pad, a pad launch (≈ 5.8 blocks,
 * rounded up); after an orb, an orb jump from high up (≈ 5.4 from a jump's apex, more from a pad
 * launch; 7 covers both). Used where the code must be sure every surviving path has landed
 * (verifier segments, checkpoints), so levels without pads or orbs keep their old, tighter gaps.
 */
export const MAX_AIR_DISTANCE = 7
export function airReach(kind: string): number {
  if (kind === 'orb') return MAX_AIR_DISTANCE
  if (kind === 'pad') return 6.5
  return JUMP_DISTANCE
}
