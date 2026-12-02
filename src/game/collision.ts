import { SPIKE_HITBOX } from './constants.ts'
import type { Obstacle } from './level.ts'

/** Axis-aligned box: [x0, x1] × [y0, y1]. */
export interface Box {
  x0: number
  x1: number
  y0: number
  y1: number
}

/**
 * Strict overlap: boxes that only *touch* (share an edge) don't overlap. That's what lets the
 * cube run along a block's top (its bottom equals the block's top) or slide past a block's side
 * without counting as a hit.
 */
export function overlaps(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
}

export function obstacleBox(o: Obstacle): Box {
  return { x0: o.x, x1: o.x + o.w, y0: o.y, y1: o.y + o.h }
}

/**
 * The lethal part of a spike: a narrower, shorter box in the middle of its cell, at the bottom
 * for a normal spike and at the top for a hanging (flipped) one.
 */
export function spikeHitbox(o: Obstacle): Box {
  const lo = o.flip ? 1 - SPIKE_HITBOX.y1 : SPIKE_HITBOX.y0
  const hi = o.flip ? 1 - SPIKE_HITBOX.y0 : SPIKE_HITBOX.y1
  return {
    x0: o.x + SPIKE_HITBOX.x0 * o.w,
    x1: o.x + SPIKE_HITBOX.x1 * o.w,
    y0: o.y + lo * o.h,
    y1: o.y + hi * o.h,
  }
}
