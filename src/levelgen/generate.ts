import { JUMP_DISTANCE, SPEED, STEP_RATE } from '../game/constants.ts'
import { makeLevel, type Level, type Obstacle } from '../game/level.ts'
import { simulate, type InputEvent } from '../game/physics.ts'
import { extractHits, type GenInput, type Hit } from './events.ts'
import { buildPattern, DOWNGRADE, type PatternKind } from './patterns.ts'
import { Rng } from './rng.ts'
import { DEFAULT_VERIFY, verifyLevel, type VerifyParams, type VerifyResult } from './verify.ts'

/**
 * Song analysis → a level that is proven beatable.
 *
 *  1. Hits: kick/snare onsets snapped to beats and half-beats (events.ts).
 *  2. Choose jump moments. Each section gets a tier from its energy:
 *       quiet   at most every 2 beats, on-beat only, single spikes
 *       normal  at most every beat, on-beat only, some double spikes and platforms
 *       high ★  half-beats allowed, all patterns
 *     and never closer than minGapSec (a jump lasts 0.446 s). Strong hits are chosen first;
 *     weaker ones fill in when there's room.
 *  3. Patterns per jump, chosen with the seeded RNG (patterns.ts).
 *  4. Decorations: hits that didn't become jumps are drawn as ground lights (no collision).
 *  5. Verify and repair, segment by segment (see below), then verify the whole level once more.
 *     Repairs, in order: downgrade the pattern at fault (double → spike, platform → spike),
 *     move it half a beat later if that slot is free, remove it. Every change is logged.
 *
 * Segments: split the level wherever the obstacle-free gap is at least
 *     JUMP_DISTANCE  (every path that jumped over the last obstacle has landed)
 *   + JUMP_REACH     (the approach run-up the next obstacles can need)
 *   + margin.
 * On that stretch every surviving path is walking on the ground, and paths at the same step
 * and height are the *same* physics state. So the next segment's possibilities can't depend on
 * how you got there, and each segment can be verified on its own, exactly. A repair then only
 * re-verifies its own segment, and the segment results combine into the whole level's result,
 * which is double-checked end to end by replaying the combined solution through simulate().
 */
export type Tier = 'quiet' | 'normal' | 'high'

interface TierRules {
  gapBeats: number
  onBeatOnly: boolean
  keep: number
  patterns: Partial<Record<PatternKind, number>>
}

const TIERS: Record<Tier, TierRules> = {
  quiet: { gapBeats: 2, onBeatOnly: true, keep: 0.75, patterns: { spike: 1 } },
  normal: { gapBeats: 1, onBeatOnly: true, keep: 0.9, patterns: { spike: 0.65, double: 0.2, step: 0.15 } },
  high: { gapBeats: 0.5, onBeatOnly: false, keep: 1, patterns: { spike: 0.35, double: 0.3, step: 0.2, stepSpike: 0.15 } },
}

export interface GenParams {
  seed: number
  /** Minimum time between jumps. A jump lasts 0.446 s; this leaves a moment on the ground. */
  minGapSec: number
  /** No obstacles in the first seconds (time to get into the music). */
  leadInSec: number
  /** No obstacles in the last seconds. */
  endPadSec: number
  /** Hits weaker than this (1 = a typical hit) never become jumps. */
  minStrength: number
  verify: VerifyParams
  maxRepairs: number
}

export const DEFAULT_GEN: GenParams = {
  seed: 1,
  minGapSec: 0.5,
  leadInSec: 2,
  endPadSec: 1.5,
  minStrength: 0.6,
  verify: DEFAULT_VERIFY,
  maxRepairs: 500,
}

export interface PlacedJump {
  /** Jump time in seconds (on the music grid). */
  time: number
  /** 'consumed' = this jump's obstacle is part of the previous pattern (stepSpike). */
  pattern: PatternKind | 'consumed'
  hit: Hit
  tier: Tier
  moved: boolean
}

export interface Change {
  time: number
  action: 'downgrade' | 'move' | 'remove'
  detail: string
  reason: string
}

export interface GeneratedLevel {
  level: Level
  jumps: PlacedJump[]
  changes: Change[]
  verify: VerifyResult
  tiers: Tier[]
  stats: { hits: number; jumps: number; decorations: number; segments: number; ms: number }
}

export function tierOf(section: { energy: number; highEnergy: boolean } | undefined): Tier {
  if (!section) return 'normal'
  if (section.highEnergy) return 'high'
  return section.energy < -0.5 ? 'quiet' : 'normal'
}

export function generateLevel(input: GenInput, params: GenParams = DEFAULT_GEN): GeneratedLevel {
  const t0 = performance.now()
  const rng = new Rng(params.seed)
  const beat = 60 / Math.max(1, input.bpm)
  const tiers = input.sections.map(tierOf)
  const hits = extractHits(input)
  const levelEnd = Math.max(0, input.duration - 1) * SPEED

  // ── 2. Choose jump moments ──
  // Keep/skip decisions are drawn in time order so the RNG sequence doesn't depend on sorting.
  const candidates = hits.filter((h) => {
    const rules = TIERS[tiers[h.section] ?? 'normal']
    const keep = rng.chance(rules.keep)
    return (
      keep &&
      h.strength >= params.minStrength &&
      h.time >= params.leadInSec &&
      h.time <= input.duration - params.endPadSec &&
      (h.onBeat || !rules.onBeatOnly)
    )
  })
  const gapFor = (h: Hit) => Math.max(params.minGapSec, TIERS[tiers[h.section] ?? 'normal'].gapBeats * beat - 0.02)
  const byStrength = [...candidates].sort((a, b) => b.strength - a.strength || a.time - b.time)
  const chosenTimes: number[] = []
  const chosen: Hit[] = []
  for (const h of byStrength) {
    const gap = gapFor(h)
    if (chosenTimes.every((t) => Math.abs(t - h.time) >= gap)) {
      chosenTimes.push(h.time)
      chosen.push(h)
    }
  }
  chosen.sort((a, b) => a.time - b.time)

  // ── 3. Patterns ──
  const jumps: PlacedJump[] = chosen.map((hit) => ({ time: hit.time, pattern: 'spike', hit, tier: tiers[hit.section] ?? 'normal', moved: false }))
  for (let i = 0; i < jumps.length; i++) {
    const j = jumps[i]!
    if (j.pattern === 'consumed') continue
    let kind = rng.weighted(TIERS[j.tier].patterns as Record<PatternKind, number>)
    const next = jumps[i + 1]
    const closeNext = next !== undefined && (next.time - j.time) * SPEED < 12
    if (kind === 'stepSpike' && !closeNext) kind = 'step'
    j.pattern = kind
    if (kind === 'stepSpike') next!.pattern = 'consumed'
  }

  // ── 4. Decorations: chosen-but-not-jump hits light up the ground under the cube's centre. ──
  const jumpSet = new Set(jumps.map((j) => j.time))
  const decorations: Obstacle[] = hits
    .filter((h) => !jumpSet.has(h.time) && h.time > 0.5 && h.time < input.duration - 1)
    .map((h) => ({ kind: 'deco' as const, x: h.time * SPEED + 0.5, y: 0, w: 0.3, h: Math.min(0.6, 0.15 + 0.1 * h.strength) }))

  const build = (): Obstacle[] => {
    const obs: Obstacle[] = []
    for (let i = 0; i < jumps.length; i++) {
      const j = jumps[i]!
      if (j.pattern === 'consumed') continue
      const nextX = jumps[i + 1] ? jumps[i + 1]!.time * SPEED : Infinity
      obs.push(...buildPattern(j.pattern, j.time * SPEED, nextX))
    }
    return obs
  }

  // ── 5. Verify + repair, by segments ──
  const changes: Change[] = []
  let segmentsChecked = 0
  let level: Level
  let verify: VerifyResult
  // Segments untouched by a repair have identical obstacles: reuse their verification.
  const cache = new Map<string, VerifyResult>()
  for (let repairs = 0; ; repairs++) {
    if (repairs > params.maxRepairs) throw new Error('Level generator: too many repairs')
    const obstacles = build()
    const seg = verifySegments(obstacles, levelEnd, params.verify, cache)
    segmentsChecked = seg.segments
    if (seg.culpritX !== null) {
      repair(jumps, seg.culpritX, seg.reason, beat, changes)
      continue
    }
    level = makeLevel([...obstacles, ...decorations], levelEnd)
    verify = seg.combined
    // End-to-end proof: the combined solution must finish the *whole* level in the real physics.
    // If it ever didn't (it shouldn't, by the argument above), fall back to verifying the whole
    // level in one piece and repairing from that.
    if (simulate(level, verify.solution).finished) break
    verify = verifyLevel(level, params.verify)
    if (verify.ok) break
    repair(jumps, verify.beatable ? verify.narrow[0]!.hazardX : verify.deadEndX!, 'full-level check', beat, changes)
  }
  level.solution = verify.jumps.map((j) => (j.takeoffStep + 0.5) / STEP_RATE)

  return {
    level,
    jumps,
    changes,
    verify,
    tiers,
    stats: {
      hits: hits.length,
      jumps: jumps.length,
      decorations: decorations.length,
      segments: segmentsChecked,
      ms: performance.now() - t0,
    },
  }
}

/** Run-up a jump can need: an obstacle this far ahead can matter to a takeoff now. */
const JUMP_REACH = JUMP_DISTANCE + 2
/** Obstacle-free gap that splits two segments (see the comment at the top). */
export const SEGMENT_GAP = JUMP_DISTANCE + JUMP_REACH + 2

/**
 * Splits obstacles into independent segments and verifies them in order. Returns the x of the
 * first problem (dead end or too-narrow window), or, if all pass, the combined result.
 */
export function verifySegments(
  obstacles: Obstacle[],
  levelEnd: number,
  params: VerifyParams,
  cache?: Map<string, VerifyResult>,
): { culpritX: number | null; reason: string; segments: number; combined: VerifyResult } {
  const combined: VerifyResult = {
    ok: true,
    beatable: true,
    jumps: [],
    narrow: [],
    deadEndX: null,
    solution: [] as InputEvent[],
    stats: { nodes: 0, stepCalls: 0, ms: 0 },
  }
  const sorted = [...obstacles].sort((a, b) => a.x - b.x)
  let segments = 0
  let i = 0
  while (i < sorted.length) {
    let end = sorted[i]!.x + sorted[i]!.w
    let k = i + 1
    while (k < sorted.length && sorted[k]!.x < end + SEGMENT_GAP) {
      end = Math.max(end, sorted[k]!.x + sorted[k]!.w)
      k++
    }
    const segObs = sorted.slice(i, k)
    // Start one run-up before the first obstacle, end once every path has landed after the last.
    const startX = Math.max(0, segObs[0]!.x - JUMP_REACH - 1)
    const startStep = Math.floor((startX * STEP_RATE) / SPEED)
    const segLevel = makeLevel(segObs, Math.min(levelEnd, end + JUMP_DISTANCE + 1))
    const key = `${startStep}|${segLevel.length}|${segObs.map((o) => `${o.kind}${o.x},${o.y},${o.w},${o.h}`).join(";")}`
    let v = cache?.get(key)
    if (!v) {
      v = verifyLevel(segLevel, params, startStep)
      cache?.set(key, v)
    }
    segments++
    combined.stats.nodes += v.stats.nodes
    combined.stats.stepCalls += v.stats.stepCalls
    combined.stats.ms += v.stats.ms
    if (!v.beatable) return { culpritX: v.deadEndX!, reason: 'unbeatable', segments, combined }
    if (!v.ok) {
      const n = v.narrow[0]!
      const reason = `window ${((n.windowSteps / STEP_RATE) * 1000).toFixed(0)} ms < ${((params.minWindowSteps / STEP_RATE) * 1000).toFixed(0)} ms`
      return { culpritX: n.hazardX, reason, segments, combined }
    }
    combined.jumps.push(...v.jumps)
    combined.solution.push(...v.solution)
    i = k
  }
  return { culpritX: null, reason: '', segments, combined }
}

/** Downgrade → move half a beat later → remove, for the jump whose obstacles cause the failure. */
function repair(jumps: PlacedJump[], culpritX: number, reason: string, beat: number, changes: Change[]): void {
  // The pattern at fault: the first one whose obstacles (x + 2 … about x + 7) reach past culpritX − 1.
  let idx = jumps.findIndex((j) => j.pattern !== 'consumed' && j.time * SPEED + 8 > culpritX - 1)
  if (idx < 0) idx = jumps.length - 1
  // A 'consumed' jump belongs to the previous stepSpike: repair that instead.
  while (idx > 0 && jumps[idx]!.pattern === 'consumed') idx--
  const j = jumps[idx]!
  const at = j.time
  const pattern = j.pattern as PatternKind

  const down = DOWNGRADE[pattern]
  if (down) {
    if (pattern === 'stepSpike' && jumps[idx + 1]?.pattern === 'consumed') jumps[idx + 1]!.pattern = 'spike'
    j.pattern = down
    changes.push({ time: at, action: 'downgrade', detail: `${pattern} → ${down}`, reason })
    return
  }
  const later = j.time + beat / 2
  const free = jumps.every((o, k) => k === idx || Math.abs(o.time - later) >= 0.5)
  if (!j.moved && free) {
    j.time = later
    j.moved = true
    jumps.sort((a, b) => a.time - b.time)
    changes.push({ time: at, action: 'move', detail: `spike moved +½ beat`, reason })
    return
  }
  jumps.splice(idx, 1)
  changes.push({ time: at, action: 'remove', detail: `${pattern} removed`, reason })
}
