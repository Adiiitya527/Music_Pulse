import { airReach, JUMP_DISTANCE, SHIP_CEILING, SPEED, STEP_RATE } from '../game/constants.ts'
import { makeLevel, type Level, type Obstacle } from '../game/level.ts'
import { simulate, type InputEvent } from '../game/physics.ts'
import { extractHits, type GenInput, type Hit } from './events.ts'
import { accentInFlight, bassRestAt, bassRiseAt, guitarBusy, jumpPosition, makeCues, phraseStartNear, vocalGapCenter } from './cues.ts'
import { buildGate, buildPattern, DOWNGRADE, GATE_GAP, type PatternExtra, type PatternKind } from './patterns.ts'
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
 *  3b. Ship mode: some high-energy sections (★, long enough; seeded choice) become ship
 *     corridors. A portal on the first beat of the section turns the cube into a ship, a portal on
 *     its last beat turns it back. The section's chosen hits become *gates*: pillars from the
 *     floor and ceiling with a 3-block gap, low on kicks and high on snares, so you fly up and
 *     down with the drums. Cube jumps right around the portals are dropped to keep the
 *     transitions clean.
 *  3c. Instruments (phase 3; cues.ts says when each layer can be trusted). Drums stay the backbone:
 *     every jump is still a kick or snare. The other instruments decide what that jump looks like,
 *     and add things between jumps:
 *       bass rests at a jump              → a pit ("the floor drops out with the bass")
 *       bass steps up ≥ 3 semitones       → a raised platform lasting as long as that bass note
 *       guitar accent mid-flight          → a pit too wide to jump, with an orb where you are on
 *                                           the accent: you tap on the guitar hit
 *       vocal phrase starts at a jump     → a jump pad launching you over spikes as the singer comes in
 *       busy guitar over a long gap       → an overhang to stay under (hanging spikes in choruses)
 *       vocal melody in a ship corridor   → gate gaps follow the sung pitch
 *     plus a variety rule: never the same pattern three times in a row.
 *  4. Decorations: hits that didn't become jumps are drawn as ground lights (no collision).
 *  5. Verify and repair, segment by segment (see below), then verify the whole level once more.
 *     Repairs, in order: downgrade the pattern at fault (double → spike, platform → spike),
 *     move it half a beat later if that slot is free, remove it. Every change is logged.
 *
 * Segments: split the level wherever the obstacle-free gap covers
 *     airReach        (every path that left the ground at the last obstacle, by a jump, a pad
 *                      launch or an orb jump, has landed: further past pads and orbs)
 *   + JUMP_REACH      (the approach run-up the next obstacles can need)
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
  // Drum-only picks (when no instrument cue applies). Pads and orb pits need room after them;
  // the pattern loop checks that and falls back to a spike when there is none.
  // Quiet sections stay easy, but not plain: pads launch you by themselves and a pit is no
  // harder than a spike. (Verses are often quiet, and choruses often fly as a ship, so without
  // these most songs showed hardly any of the new obstacles.)
  quiet: { gapBeats: 2, onBeatOnly: true, keep: 0.75, patterns: { spike: 0.6, pit: 0.2, padSpikes: 0.2 } },
  normal: { gapBeats: 1, onBeatOnly: true, keep: 0.9, patterns: { spike: 0.4, double: 0.15, step: 0.12, pit: 0.13, padSpikes: 0.12, pitOrb: 0.08 } },
  high: {
    gapBeats: 0.5,
    onBeatOnly: false,
    keep: 1,
    patterns: { spike: 0.22, double: 0.2, step: 0.14, stepSpike: 0.12, pit: 0.1, padSpikes: 0.1, pitOrb: 0.12 },
  },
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
  /** Chance that a long-enough high-energy section becomes a ship corridor. */
  shipChance: number
  /** Minimum section length for a ship corridor. */
  shipMinSec: number
  /**
   * Maximum corridor length: a longer chorus flies for this long, then continues as a cube. Keeps
   * the ship search (the expensive part of verification) bounded, and mixes both modes.
   */
  shipMaxSec: number
  /** At most this many ship corridors per song: keeps ship mode special, and bounds verification time. */
  shipMaxCount: number
  /** Use the bass/guitar/vocal layers (phase 3). Off = drums only, as before. */
  instrumentFeatures: boolean
  /**
   * Minimum time between orb pits. Orbs are a highlight, and each one is the verifier's most
   * expensive pattern (~70–110 ms, 20× a pit: every takeoff that reaches the orb branches again at every step it
   * touches it), so this also bounds generation time on long, guitar-heavy songs.
   */
  orbMinGapSec: number
}

export const DEFAULT_GEN: GenParams = {
  seed: 1,
  minGapSec: 0.5,
  leadInSec: 2,
  endPadSec: 1.5,
  minStrength: 0.6,
  verify: DEFAULT_VERIFY,
  maxRepairs: 500,
  shipChance: 0.6,
  shipMinSec: 6,
  shipMaxSec: 12,
  shipMaxCount: 3,
  instrumentFeatures: true,
  orbMinGapSec: 25,
}

/** Gap centres for ship gates: low on kicks, high on snares (heights in blocks, ceiling at 7). */
const GATE_CENTER = { kick: 2, snare: SHIP_CEILING - 2.5 }

export interface PlacedJump {
  /** Jump time in seconds (on the music grid). */
  time: number
  /** 'consumed' = this jump's obstacle is part of the previous pattern (stepSpike). Gates are ship-mode obstacles. */
  pattern: PatternKind | 'consumed'
  /** Gates only: centre height of the gap. */
  gapCenter?: number
  /** Pattern placement data from the music (platform length, orb position). */
  extra?: PatternExtra
  /** Which instrument shaped this jump, if not just the drums. */
  cue?: 'bass' | 'guitar' | 'vocals'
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
  /** Ship corridors as [start, end] times in seconds. */
  shipSpans: [number, number][]
  /** Overhangs / hanging-spike runs placed between jumps (from busy guitar). */
  fillers: Filler[]
  stats: { hits: number; jumps: number; decorations: number; segments: number; ms: number }
}

/** Something placed *between* jumps rather than at one: an overhang or a run of hanging spikes. */
export interface Filler {
  kind: 'roof' | 'hanging'
  /** Start and end, in blocks. */
  x0: number
  x1: number
  time: number
}

function buildFiller(f: Filler): Obstacle[] {
  if (f.kind === 'roof') return [{ kind: 'block', x: f.x0, y: 1.6, w: f.x1 - f.x0, h: 1 }]
  const out: Obstacle[] = []
  for (let x = f.x0; x + 1 <= f.x1; x += 1) out.push({ kind: 'spike', x, y: 1.3, w: 1, h: 1, flip: true })
  return out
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
  const cues = params.instrumentFeatures ? makeCues(input.instruments, input.frameDuration ?? 0.01) : null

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

  let jumps: PlacedJump[] = chosen.map((hit) => ({ time: hit.time, pattern: 'spike', hit, tier: tiers[hit.section] ?? 'normal', moved: false }))

  // ── 3b. Ship corridors (chosen before cube patterns, so platforms never run into a portal) ──
  const shipSpans: [number, number][] = []
  input.sections.forEach((sec, i) => {
    if (tiers[i] !== 'high' || sec.end - sec.start < params.shipMinSec) return
    if (shipSpans.length >= params.shipMaxCount) return
    if (!rng.chance(params.shipChance)) return
    const inside = Array.from(input.beats).filter((b) => b >= sec.start && b <= sec.end)
    const ts = inside[0]
    const te = ts === undefined ? undefined : inside.filter((b) => b <= ts + params.shipMaxSec).at(-1)
    if (ts === undefined || te === undefined || ts < params.leadInSec + 1 || te > input.duration - params.endPadSec - 1) return
    if (te - ts < params.shipMinSec - 1) return
    shipSpans.push([ts, te])
  })
  if (shipSpans.length) {
    jumps = jumps.filter((j) => {
      for (const [ts, te] of shipSpans) {
        if (j.time > ts - 0.8 && j.time < ts + 1) return false // run-up to and settling after the entry portal
        if (j.time > te - 0.6 && j.time < te + 1) return false // around the exit portal and the landing
        if (j.time >= ts + 1 && j.time <= te - 0.6) {
          j.pattern = 'gate'
          // Follow the vocal melody where someone is singing, else low on kicks, high on snares.
          const sung = cues ? vocalGapCenter(cues, j.time) : null
          j.gapCenter = sung ?? GATE_CENTER[j.hit.kind]
          if (sung !== null) j.cue = 'vocals'
        }
      }
      return true
    })
  }
  const isGate = (j: PlacedJump | undefined) => j?.pattern === 'gate' || j?.pattern === 'gateWide'
  const portalXs = shipSpans.map(([ts]) => ts * SPEED)

  // ── 3. Cube patterns (drums pick the moment; instruments, when trusted, pick the shape) ──
  const recent: string[] = []
  let lastOrbTime = -Infinity
  /**
   * Pads and orb pits keep the cube in the air longer than a jump, so the next jump has to wait.
   * Rather than requiring an empty stretch after the drum hit (rock rarely leaves one: a jump
   * every 0.25–1 s), the pattern may take over up to 3 following drum hits: they become lights,
   * and the pad's lift or the orb tap is the rhythmic action there instead. Never over a gate or
   * near a ship portal. Returns how many jumps to take over, or −1 if there's no room.
   */
  const roomAfter = (i: number, needSec: number): number => {
    const t = jumps[i]!.time
    const x = t * SPEED
    if (portalXs.some((p) => p > x - 2 && p < x + 14)) return -1
    let k = i + 1
    while (jumps[k] && jumps[k]!.time - t < needSec) {
      if (isGate(jumps[k]) || jumps[k]!.pattern === 'consumed') return -1
      k++
    }
    const n = k - i - 1
    return n <= 3 ? n : -1
  }
  /** Where to put the orb for a drum-picked orb pit: on the next drum hit in reach, else mid-arc. */
  const orbTimeFor = (t: number): number => hits.find((h) => h.time - t >= 0.18 && h.time - t <= 0.35)?.time ?? t + 0.25
  const PAD_ROOM = 0.8
  const ORB_ROOM = 1.0
  // The previous jump lands 0.446 s after its takeoff; landing on the pad itself is fine (it
  // launches), so 0.35 s is enough. The verifier checks every case.
  const MIN_BEFORE = 0.35
  for (let i = 0; i < jumps.length; i++) {
    const j = jumps[i]!
    if (j.pattern === 'consumed' || isGate(j)) continue
    const prev = jumps[i - 1]
    const gapBefore = prev ? j.time - prev.time : Infinity
    // Pads and orbs assume a takeoff from the floor. A platform just before can reach over where
    // a pad would go (the cube walks off it past the pad), and a jump from on top of one passes
    // a block above the orb: neither straight after a platform.
    const flatGround = !(prev && ['step', 'stepSpike', 'consumed'].includes(prev.pattern) && gapBefore < 1.2)
    let kind: PatternKind | null = null
    let takeOver = 0
    if (cues) {
      // One draw per rule, always in the same order, so the RNG sequence is deterministic.
      const rPad = rng.next()
      const rOrb = rng.next()
      const rRise = rng.next()
      const rPit = rng.next()
      const accent = accentInFlight(cues, j.time)
      const rise = bassRiseAt(cues, j.time)
      const padRoom = roomAfter(i, PAD_ROOM)
      const orbRoom = roomAfter(i, ORB_ROOM)
      if (phraseStartNear(cues, j.time) && flatGround && padRoom >= 0 && gapBefore >= MIN_BEFORE && rPad < (cues.vocalsMono ? 0.35 : 0.7)) {
        kind = 'padSpikes'
        takeOver = padRoom
        j.cue = 'vocals'
      } else if (accent !== null && j.tier !== 'quiet' && flatGround && orbRoom >= 0 && gapBefore >= MIN_BEFORE && j.time - lastOrbTime >= params.orbMinGapSec && rOrb < 0.6) {
        const pos = jumpPosition(accent - j.time, SPEED)
        kind = 'pitOrb'
        takeOver = orbRoom
        lastOrbTime = j.time
        j.extra = { orbDx: pos.dx, orbY: pos.y }
        j.cue = 'guitar'
      } else if (rise && rRise < 0.6) {
        kind = 'step'
        j.extra = { stepLen: Math.max(3, (rise.end - j.time) * SPEED - 2) }
        j.cue = 'bass'
      } else if (bassRestAt(cues, j.time) && rPit < 0.6) {
        kind = 'pit'
        j.cue = 'bass'
      }
    }
    if (!kind) {
      // Only offer pads and orb pits where they fit, so they keep their share of the picks
      // (replacing an unfit pick with a spike made them vanish from fast songs).
      const weights = { ...TIERS[j.tier].patterns }
      const padRoom = roomAfter(i, PAD_ROOM)
      const orbRoom = roomAfter(i, ORB_ROOM)
      const airOk = gapBefore >= MIN_BEFORE && flatGround
      if (!(airOk && padRoom >= 0)) delete weights.padSpikes
      if (!(airOk && orbRoom >= 0 && j.time - lastOrbTime >= params.orbMinGapSec)) delete weights.pitOrb
      kind = rng.weighted(weights as Record<PatternKind, number>)
      // Variety: never the same pattern three times in a row.
      if (recent.length >= 2 && recent.every((p) => p === kind)) kind = kind === 'spike' ? 'double' : 'spike'
      if (kind === 'padSpikes') takeOver = padRoom
      if (kind === 'pitOrb') {
        takeOver = orbRoom
        const pos = jumpPosition(orbTimeFor(j.time) - j.time, SPEED)
        j.extra = { orbDx: pos.dx, orbY: pos.y }
        lastOrbTime = j.time
      }
    }
    // The drum hits a pad or orb pit takes over leave the jump list (they become lights).
    if (takeOver > 0) jumps.splice(i + 1, takeOver)
    const after = jumps[i + 1]
    const closeNext = after !== undefined && !isGate(after) && (after.time - j.time) * SPEED < 12
    if (kind === 'stepSpike' && !closeNext) kind = 'step'
    j.pattern = kind
    if (kind === 'stepSpike') after!.pattern = 'consumed'
    recent.push(kind)
    if (recent.length > 2) recent.shift()
  }

  // ── 3d. Fillers between jumps: a long gap gets a roof (or hanging spikes in a chorus); much
  //    more often where the guitar is busy and sustained over that gap. ──
  const fillers: Filler[] = []
  for (let i = 0; i + 1 < jumps.length; i++) {
    const a = jumps[i]!
    const b = jumps[i + 1]!
    if (isGate(a) || isGate(b)) continue
    if (!['spike', 'double', 'pit'].includes(a.pattern)) continue // not after platforms, pads or orbs
    if (b.time - a.time < 1.3) continue
    const r = rng.next()
    const busy = cues !== null && guitarBusy(cues, a.time, b.time)
    if (r >= (busy ? 0.5 : 0.2)) continue
    const x0 = a.time * SPEED + 6.5 // after the jump over a's obstacle has landed
    const x1 = b.time * SPEED - 0.5 // before b's takeoff rises into it
    if (x1 - x0 < 3) continue
    if (portalXs.some((p) => p > x0 - 3 && p < x1 + 3)) continue
    fillers.push({ kind: a.tier === 'high' ? 'hanging' : 'roof', x0, x1, time: x0 / SPEED })
  }

  // ── 4. Decorations: chosen-but-not-jump hits light up the ground under the cube's centre. ──
  const jumpSet = new Set(jumps.map((j) => j.time))
  const decorations: Obstacle[] = hits
    .filter((h) => !jumpSet.has(h.time) && h.time > 0.5 && h.time < input.duration - 1)
    .map((h) => ({ kind: 'deco' as const, x: h.time * SPEED + 0.5, y: 0, w: 0.3, h: Math.min(0.6, 0.15 + 0.1 * h.strength) }))

  const build = (): Obstacle[] => {
    const obs: Obstacle[] = []
    for (const [ts, te] of shipSpans) {
      obs.push({ kind: 'portal', x: ts * SPEED, y: 0, w: 1, h: SHIP_CEILING, mode: 'ship' })
      obs.push({ kind: 'portal', x: te * SPEED, y: 0, w: 1, h: SHIP_CEILING, mode: 'cube' })
    }
    for (let i = 0; i < jumps.length; i++) {
      const j = jumps[i]!
      const x = j.time * SPEED
      if (j.pattern === 'consumed') continue
      if (j.pattern === 'gate' || j.pattern === 'gateWide') {
        obs.push(...buildGate(x, j.gapCenter ?? 3, GATE_GAP[j.pattern]))
        continue
      }
      // A platform must end before the next ship portal (a block kills a ship).
      const nextPortal = portalXs.find((p) => p > x) ?? Infinity
      const nextX = Math.min(jumps[i + 1] ? jumps[i + 1]!.time * SPEED : Infinity, nextPortal - 3)
      obs.push(...buildPattern(j.pattern, x, nextX, j.extra))
    }
    for (const f of fillers) obs.push(...buildFiller(f))
    return obs
  }

  // ── 5. Verify + repair, by segments ──
  const changes: Change[] = []
  let segmentsChecked = 0
  let level: Level
  let verify: VerifyResult
  /** Repairs at culpritX. If no jump is left to change there, a ship corridor is the problem: drop it. */
  const fix = (culpritX: number, reason: string) => {
    // A filler (roof / hanging spikes) at the problem spot goes first: it's the extra layer.
    const fi = fillers.findIndex((f) => culpritX > f.x0 - 3 && culpritX < f.x1 + 6)
    if (fi >= 0) {
      const [f] = fillers.splice(fi, 1)
      changes.push({ time: f!.time, action: 'remove', detail: f!.kind === 'roof' ? 'overhang removed' : 'hanging spikes removed', reason })
      return
    }
    if (repair(jumps, culpritX, reason, beat, changes)) return
    const k = shipSpans.findIndex(([, te]) => te * SPEED + 8 > culpritX - 1)
    const idx = k >= 0 ? k : shipSpans.length - 1
    if (idx < 0) throw new Error('Level generator: nothing left to repair')
    const [ts] = shipSpans.splice(idx, 1)[0]!
    portalXs.splice(idx, 1)
    jumps = jumps.filter((j) => !(j.pattern === 'gate' || j.pattern === 'gateWide') || j.time < ts! || shipSpans.some(([a, b]) => j.time >= a && j.time <= b))
    changes.push({ time: ts!, action: 'remove', detail: 'ship corridor removed', reason })
  }
  // Segments untouched by a repair have identical obstacles: reuse their verification.
  const cache = new Map<string, VerifyResult>()
  for (let repairs = 0; ; repairs++) {
    if (repairs > params.maxRepairs) throw new Error('Level generator: too many repairs')
    const obstacles = build()
    const seg = verifySegments(obstacles, levelEnd, params.verify, cache)
    segmentsChecked = seg.segments
    if (seg.culpritX !== null) {
      fix(seg.culpritX, seg.reason)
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
    fix(verify.beatable ? verify.narrow[0]!.hazardX : verify.deadEndX!, 'full-level check')
  }
  level.solution = verify.jumps.map((j) => (j.takeoffStep + 0.5) / STEP_RATE)
  level.solutionEvents = verify.solution

  return {
    level,
    jumps,
    changes,
    verify,
    tiers,
    shipSpans,
    fillers,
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
/** Obstacle-free gap that splits two segments past ordinary obstacles (see the comment at the top). */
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
    let airEnd = end + airReach(sorted[i]!.kind)
    let inShip = sorted[i]!.kind === 'portal' && sorted[i]!.mode === 'ship'
    let k = i + 1
    // Extend while obstacles are close, and always across a ship span (between its portals):
    // each segment's verification assumes it starts with a grounded cube.
    while (k < sorted.length && (inShip || sorted[k]!.x < airEnd + 1 + JUMP_REACH + 1)) {
      const o = sorted[k]!
      end = Math.max(end, o.x + o.w)
      airEnd = Math.max(airEnd, o.x + o.w + airReach(o.kind))
      if (o.kind === 'portal') inShip = o.mode === 'ship'
      k++
    }
    const segObs = sorted.slice(i, k)
    // Start one run-up before the first obstacle, end once every path has landed after the last.
    const startX = Math.max(0, segObs[0]!.x - JUMP_REACH - 1)
    const startStep = Math.floor((startX * STEP_RATE) / SPEED)
    const segLevel = makeLevel(segObs, Math.min(levelEnd, airEnd + 1))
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
/** Returns false if there was no jump to change (nothing at or after culpritX). */
function repair(jumps: PlacedJump[], culpritX: number, reason: string, beat: number, changes: Change[]): boolean {
  // The pattern at fault: the first one whose obstacles (x + 2 … about x + 7) reach past culpritX − 1.
  let idx = jumps.findIndex((j) => j.pattern !== 'consumed' && j.time * SPEED + 8 > culpritX - 1)
  if (idx < 0) return false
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
    return true
  }
  const later = j.time + beat / 2
  const free = jumps.every((o, k) => k === idx || Math.abs(o.time - later) >= 0.5)
  // Gates are never moved: half a beat later could put them outside their ship corridor.
  if (!j.moved && free && pattern !== 'gate' && pattern !== 'gateWide') {
    j.time = later
    j.moved = true
    jumps.sort((a, b) => a.time - b.time)
    changes.push({ time: at, action: 'move', detail: `${pattern} moved +½ beat`, reason })
    return true
  }
  jumps.splice(idx, 1)
  changes.push({ time: at, action: 'remove', detail: `${pattern} removed`, reason })
  return true
}
