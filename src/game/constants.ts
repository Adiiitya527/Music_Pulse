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
