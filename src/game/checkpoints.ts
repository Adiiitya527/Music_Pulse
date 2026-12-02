import { airReach, DX, JUMP_DISTANCE, PLAYER_SIZE } from './constants.ts'
import type { Level } from './level.ts'
import { initialState, type PlayerState } from './player.ts'

/**
 * Checkpoints: places a crashed player can respawn from instead of the level start.
 *
 * They go in long obstacle-free stretches, at the point where every surviving path has
 * certainly landed. The argument is the same one the level generator uses to verify segments
 * independently (see levelgen/generate.ts):
 *
 *   - Let `airEnd` be the furthest point any obstacle so far can keep a player airborne to:
 *     max over obstacles of (right edge + airReach(kind)), i.e. one jump past a spike, block or
 *     pit, further past a pad or orb. Falls off platforms are shorter still. So at
 *     x = airEnd + 1, every
 *     surviving player is a cube walking on the ground (y = 0, vy = 0) unless they chose to jump
 *     again in empty space, and the respawn state can simply be that walking state.
 *   - The physics doesn't care how you got there: same step, on the ground, same mode → the same
 *     state. So respawning is exactly equivalent to having walked there.
 *   - The next obstacle must be at least JUMP_REACH + 1 further on (the generator's segment rule),
 *     so the checkpoint sits at or before the start of the next verified segment,
 *     whose verification starts from exactly this kind of grounded cube. So the rest of a
 *     generated level is proven beatable from every checkpoint (a test checks this too).
 *
 * Ship corridors never get checkpoints: the stretch must be cube mode on both sides.
 */
export const JUMP_REACH = JUMP_DISTANCE + 2 * PLAYER_SIZE
/** Don't clutter: at least this many seconds between consecutive checkpoints. */
export const MIN_CHECKPOINT_SPACING_SEC = 4

export interface Checkpoint {
  /** Physics step the player respawns at. */
  step: number
  /** x position (= step · DX). */
  x: number
}

export function findCheckpoints(level: Level, speed: number): Checkpoint[] {
  const obs = level.obstacles.filter((o) => o.kind !== 'deco')
  const spans = level.shipSpans ?? []
  const inShip = (x: number) => spans.some(([a, b]) => x >= a && x <= b)
  const out: Checkpoint[] = []
  let end = -Infinity
  let airEnd = -Infinity
  for (const o of obs) {
    const x = airEnd + 1
    if (end > -Infinity && o.x - x >= JUMP_REACH + 1) {
      const last = out[out.length - 1]
      if (!inShip(x) && !inShip(end) && (!last || x - last.x >= MIN_CHECKPOINT_SPACING_SEC * speed)) {
        const step = Math.ceil(x / DX)
        out.push({ step, x: step * DX })
      }
    }
    end = Math.max(end, o.x + o.w)
    airEnd = Math.max(airEnd, o.x + o.w + airReach(o.kind))
  }
  return out.filter((c) => c.x < level.length - 2)
}

/** The state a player respawns in at a checkpoint: a cube walking on the ground. */
export function checkpointState(c: Checkpoint): PlayerState {
  return { ...initialState(), step: c.step, x: c.x }
}
