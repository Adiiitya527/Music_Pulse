import { DX, JUMP_DISTANCE, PLAYER_SIZE, SHIP_MAX_VY, STEP_RATE } from '../game/constants.ts'
import { firstObstacleFrom, type Level } from '../game/level.ts'
import { availableOrb, step, type InputEvent } from '../game/physics.ts'
import { initialState, type PlayerState } from '../game/player.ts'

/**
 * Beatability verifier: an exhaustive search over the player's choices, using the game's own
 * physics.step(), so "the verifier says yes" means "the game will play out exactly like that".
 *
 * ── Why the search is small ───────────────────────────────────────────────────────────────
 * The only real decision is "jump now or not" while on the ground: holding the button in the
 * air does nothing until the landing, and the landing is again a grounded state. So we search
 * over *grounded* states, keyed by (step, height). From each one:
 *   walk:  one step without the button (or, walking off a ledge, the whole fall until landing)
 *   jump:  press for one step, then simulate until landing or death
 * Equal keys merge (the coarse grid from the plan), so the graph has about one node per step per
 * platform height. Jumps are only tried with an obstacle within reach: on open ground, a jump
 * lands back on the same ground that walking reaches anyway.
 *
 * ── Alive, chains and windows ─────────────────────────────────────────────────────────────
 * Backward pass: a node is *alive* if some edge leads to an alive node or past the finish.
 * A *chain* is a run of nodes linked by walk edges. Where the walk stops being alive (a spike or
 * wall ahead) the player must have jumped somewhere earlier on that chain. The *window* is the
 * longest run of consecutive takeoff steps whose jump is alive and lands past that hazard: how
 * many 1/240 s ticks of timing slack the player has, with the rest of the level still beatable.
 *
 * The solution takes off in the middle of each window, which is the most forgiving timing and
 * also what autoplay uses. Fairness is judged along that solution path: every required jump on
 * it must have a window of at least `minWindowSteps`.
 *
 * ── Jump orbs: decisions in mid-air ──────────────────────────────────────────────────────
 * Orbs add the one decision a cube can make off the ground: press while touching one. So while
 * settling a jump or fall, a state that touches an unused orb (physics.availableOrb, the same
 * rule the physics uses) becomes a node too, with walk = "don't press" (one step on) and
 * jump = "press now". Consecutive orb nodes along one trajectory form a chain, exactly like
 * grounded walking, so the timing-window code above measures orb presses too, and holds them
 * to the same minimum. Cube nodes merge only when every field the physics reads is equal
 * (height, speed, grounded, button state, last orb used), so merging stays exact.
 *
 * ── Ship mode: a coarse state grid ────────────────────────────────────────────────────────
 * A ship decides every step (hold or release) and its height and speed are continuous, so an
 * exhaustive search would explode. Instead:
 *   - decisions every SHIP_DECISION_STEPS (12 steps = 50 ms: a corridor must be flyable with
 *     inputs that change at most 20 times a second), each edge simulated exactly with physics.step()
 *   - a coarse grid (height in quarter blocks × 9 velocity buckets) bounds how many ship states
 *     are kept per step: exactly equal states merge (heights and speeds are dyadic, so equality
 *     is exact and equal states really do behave identically); otherwise up to SHIP_CELL_CAP
 *     distinct states per cell are kept, and later arrivals in a full cell are *pruned*.
 *     (Tuned on hard hand-made corridors: a coarser grid, or one state per cell, lost real
 *     paths and made the generator thrash on repairs; this setting finds them all.)
 * Pruning, not merging-into-a-representative, is what keeps this sound. (A first version pointed
 * the edge at the cell's existing state, which is a *different* state: the search then carried
 * on from somewhere the player wasn't, and a replay of the "solution" crashed. The replay check
 * caught it.) Now every edge in the graph is real physics from a real state, so every path is a
 * real trajectory and "beatable" is a proof. Pruning can only lose paths: rarely a level that
 * needs finer control than the grid is called unbeatable, which only makes levels easier. Requiring control at 50 ms granularity
 * is also the ship's fairness rule, alongside the generator's minimum gap heights.
 */

/** Ship decisions are made every this many steps (50 ms). */
export const SHIP_DECISION_STEPS = 12
/** Ship grid: height cells per block, and velocity buckets per side (so 2·n + 1 in total). */
const SHIP_GRID_Y = 4
const SHIP_GRID_VY = 4
export interface VerifyParams {
  /** Minimum timing window per required jump, in steps (60 ms at 240 Hz = 15 steps). */
  minWindowSteps: number
}

export const DEFAULT_VERIFY: VerifyParams = { minWindowSteps: Math.ceil(0.06 * STEP_RATE) }

export interface JumpWindow {
  /** Step of the chosen takeoff (centre of the window). */
  takeoffStep: number
  /** x of the hazard that forces the jump (front of the cube where walking would die). */
  hazardX: number
  /** Window size in steps. */
  windowSteps: number
}

export interface VerifyResult {
  /** Beatable *and* every required jump on the solution path has a wide-enough window. */
  ok: boolean
  beatable: boolean
  /** Required jumps along the solution path, in order. */
  jumps: JumpWindow[]
  /** Jumps whose window is below the minimum. */
  narrow: JumpWindow[]
  /** If not beatable: the furthest x any surviving path reached (front of the cube). */
  deadEndX: number | null
  /** Press/release events that finish the level (replayable through simulate()). */
  solution: InputEvent[]
  stats: { nodes: number; stepCalls: number; ms: number }
}

const FINISH = -2
const DEAD = -1
const NOT_TRIED = -3
/** A ship edge whose result fell into a full grid cell: not explored (never alive). */
const PRUNED = -4
/** Distinct ship states kept per grid cell. */
const SHIP_CELL_CAP = 2

/**
 * Cube nodes are grounded cubes: `walk` = don't jump, `jump` = jump now.
 * Ship nodes: `walk` = release for SHIP_DECISION_STEPS, `jump` = hold for SHIP_DECISION_STEPS.
 * `holdExit`: if the hold edge left the ship through a cube portal mid-way, the step at which
 * the button must be released (the cube then settles with it up), else −1.
 */
interface Node {
  state: PlayerState
  walk: number
  jump: number
  holdExit: number
}

/** Farthest ahead (in blocks) an obstacle can be and still matter to a jump taken now. */
const JUMP_REACH = JUMP_DISTANCE + 2 * PLAYER_SIZE

/**
 * `startStep`: verify from a grounded cube at this step (default 0, the level start). Used to
 * check one segment of a level in isolation; see generate.ts for why that's exact.
 */
export function verifyLevel(level: Level, params: VerifyParams = DEFAULT_VERIFY, startStep = 0): VerifyResult {
  const t0 = performance.now()
  let stepCalls = 0
  const nodes: Node[] = []
  const buckets = new Map<number, number[]>() // step → node ids (grounded states at that step)

  // Ship grid cells, one small table per step. States only move forward in time, so a step's
  // table is dropped once that step has been processed: memory stays flat over a long song.
  const shipCells = new Map<number, Map<number, number[]>>()
  const addNode = (state: PlayerState): number => {
    let ids = buckets.get(state.step)
    if (!ids) buckets.set(state.step, (ids = []))
    if (state.mode === 'ship') {
      // Numeric key (step, height cell, velocity bucket): building strings here cost more than the physics.
      const yCell = Math.floor(state.y * SHIP_GRID_Y)
      const vCell = Math.round((state.vy / SHIP_MAX_VY) * SHIP_GRID_VY) + SHIP_GRID_VY
      const key = yCell * 16 + vCell
      let cells = shipCells.get(state.step)
      if (!cells) shipCells.set(state.step, (cells = new Map()))
      let cell = cells.get(key)
      if (!cell) cells.set(key, (cell = []))
      for (const id of cell) {
        const n = nodes[id]!.state
        if (n.y === state.y && n.vy === state.vy) return id // exactly the same state: merge
      }
      if (cell.length >= SHIP_CELL_CAP) return PRUNED
      cell.push(nodes.length)
    } else {
      for (const id of ids) {
        const n = nodes[id]!.state
        if (
          n.mode === 'cube' &&
          n.y === state.y &&
          n.vy === state.vy &&
          n.onGround === state.onGround &&
          n.held === state.held &&
          n.lastOrbX === state.lastOrbX
        ) {
          return id
        }
      }
    }
    nodes.push({ state, walk: NOT_TRIED, jump: NOT_TRIED, holdExit: -1 })
    ids.push(nodes.length - 1)
    return nodes.length - 1
  }

  /**
   * Runs physics from `s` with the button up until the next decision point: a grounded cube, a
   * cube touching an unused jump orb (press or not), or a portal turning it into a ship. Or until
   * it dies or finishes.
   */
  const settle = (s: PlayerState): number => {
    while (true) {
      if (s.finished) return FINISH
      if (s.dead) return DEAD
      if (s.mode === 'ship' || s.onGround || availableOrb(level, s)) return addNode(s)
      s = step(s, false, level)
      stepCalls++
    }
  }

  /** One ship decision: hold or release for SHIP_DECISION_STEPS steps (or until a cube portal). */
  const flyShip = (s: PlayerState, held: boolean): { to: number; exit: number } => {
    for (let k = 0; k < SHIP_DECISION_STEPS; k++) {
      s = step(s, held, level)
      stepCalls++
      if (s.finished) return { to: FINISH, exit: -1 }
      if (s.dead) return { to: DEAD, exit: -1 }
      if (s.mode === 'cube') return { to: settle(s), exit: s.step }
    }
    return { to: addNode(s), exit: -1 }
  }

  const obstacleAhead = (x: number): boolean => {
    const obs = level.obstacles
    for (let i = firstObstacleFrom(level, x); i < obs.length && obs[i]!.x < x + JUMP_REACH; i++) {
      const o = obs[i]!
      if (o.kind !== 'deco' && o.x + o.w > x) return true
    }
    return false
  }

  // ── Forward pass: build the graph in step order. Edges always go forward in time. ──
  const root = addNode({ ...initialState(), step: startStep, x: startStep * DX })
  // Every path finishes or dies by the time x passes level.length; 1 s of margin for safety.
  const maxStep = Math.ceil(level.length / DX) + STEP_RATE
  let lastStep = 0
  for (let s = startStep; s <= maxStep; s++) {
    const ids = buckets.get(s)
    if (!ids) continue
    lastStep = s
    shipCells.delete(s) // nothing can arrive at step s any more
    for (const id of ids) {
      const node = nodes[id]!
      const st = node.state
      if (st.mode === 'ship') {
        node.walk = flyShip(st, false).to
        const hold = flyShip(st, true)
        node.jump = hold.to
        node.holdExit = hold.exit
        continue
      }
      const w = step(st, false, level)
      stepCalls++
      node.walk = settle(w)
      if (!st.onGround) {
        // A mid-air orb node: pressing now is the decision.
        node.jump = settle(step(st, true, level))
        stepCalls++
        continue
      }
      if (obstacleAhead(st.x)) {
        const j = step(st, true, level)
        stepCalls++
        node.jump = settle(j)
      }
    }
  }

  // ── Backward pass: alive = some edge reaches the finish. Children have larger steps. ──
  const alive = new Uint8Array(nodes.length)
  const isAlive = (e: number) => e === FINISH || (e >= 0 && alive[e] === 1)
  for (let s = lastStep; s >= 0; s--) {
    const ids = buckets.get(s)
    if (!ids) continue
    for (const id of ids) {
      const n = nodes[id]!
      if (isAlive(n.walk) || isAlive(n.jump)) alive[id] = 1
    }
  }

  const beatable = alive[root] === 1
  if (!beatable) {
    let far = 0
    for (const n of nodes) far = Math.max(far, n.state.x + PLAYER_SIZE)
    return {
      ok: false,
      beatable,
      jumps: [],
      narrow: [],
      deadEndX: far,
      solution: [],
      stats: { nodes: nodes.length, stepCalls, ms: performance.now() - t0 },
    }
  }

  // ── Solution path + windows. From the current node, follow the walk chain; if walking stays
  //    alive all the way, we're done. Otherwise the first node whose walk is not alive marks the
  //    hazard; pick the longest run of good takeoffs before it and jump from its centre. ──
  const jumps: JumpWindow[] = []
  const solution: InputEvent[] = []
  let cur = root
  let held = false
  for (let guard = 0; guard < 1_000_000; guard++) {
    const here = nodes[cur]!
    if (here.state.mode === 'ship') {
      // Keep doing what we were doing while it stays alive (fewer, steadier inputs), else switch.
      const keep: number = held ? here.jump : here.walk
      const want: boolean = isAlive(keep) ? held : !held
      if (want !== held) {
        solution.push({ step: here.state.step, down: want })
        held = want
      }
      const next = want ? here.jump : here.walk
      if (want && here.holdExit >= 0) {
        solution.push({ step: here.holdExit, down: false })
        held = false
      }
      if (next === FINISH) break
      cur = next
      continue
    }
    if (held) {
      // Arriving on a grounded cube with the button down would re-jump: release first.
      solution.push({ step: here.state.step, down: false })
      held = false
    }

    const chain: number[] = []
    let id = cur
    let hazard = -1
    let toShip = -1
    while (true) {
      chain.push(id)
      const n = nodes[id]!
      if (n.walk === FINISH) break
      if (!isAlive(n.walk)) {
        hazard = chain.length - 1
        break
      }
      if (nodes[n.walk]!.state.mode === 'ship') {
        toShip = n.walk // walking into a ship portal: the ship takes over from there
        break
      }
      id = n.walk
    }
    if (hazard < 0 && toShip >= 0) {
      cur = toShip
      continue
    }
    if (hazard < 0) break // walking finishes the level from here

    const hazardStep = nodes[chain[hazard]!]!.state.step
    let bestStart = -1
    let bestLen = 0
    let runStart = -1
    let prevStep = -2
    for (let i = 0; i <= hazard; i++) {
      const n = nodes[chain[i]!]!
      // A good takeoff: its jump is alive and clears the hazard (lands after it).
      const good = isAlive(n.jump) && (n.jump === FINISH || nodes[n.jump]!.state.step > hazardStep)
      // Runs must be consecutive steps (a fall off a ledge inside a chain breaks the run).
      const contiguous = n.state.step === prevStep + 1
      prevStep = n.state.step
      if (good) {
        if (runStart < 0 || !contiguous) runStart = i
        const len = i - runStart + 1
        if (len > bestLen) {
          bestLen = len
          bestStart = runStart
        }
      } else {
        runStart = -1
      }
    }
    // Alive guarantees at least one good takeoff exists before the hazard.
    const takeoff = chain[bestStart + Math.floor((bestLen - 1) / 2)]!
    const tn = nodes[takeoff]!
    jumps.push({
      takeoffStep: tn.state.step,
      hazardX: nodes[chain[hazard]!]!.state.x + PLAYER_SIZE,
      windowSteps: bestLen,
    })
    solution.push({ step: tn.state.step, down: true }, { step: tn.state.step + 1, down: false })
    if (tn.jump === FINISH) break
    cur = tn.jump
  }

  const narrow = jumps.filter((j) => j.windowSteps < params.minWindowSteps)
  return {
    ok: narrow.length === 0,
    beatable,
    jumps,
    narrow,
    deadEndX: null,
    solution,
    stats: { nodes: nodes.length, stepCalls, ms: performance.now() - t0 },
  }
}
