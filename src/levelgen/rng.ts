/**
 * Seeded pseudo-random numbers (mulberry32): a tiny 32-bit generator with good statistical
 * quality for games. The same seed always gives the same sequence, on every browser, because it
 * uses only 32-bit integer operations (Math.imul, shifts, xor), so "same song + same seed →
 * same level" holds everywhere. Never use Math.random in the generator.
 */
export class Rng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  chance(p: number): boolean {
    return this.next() < p
  }

  /** Picks a key with probability proportional to its weight. */
  weighted<K extends string>(weights: Record<K, number>): K {
    const entries = Object.entries(weights) as [K, number][]
    const total = entries.reduce((a, [, w]) => a + w, 0)
    let r = this.next() * total
    for (const [k, w] of entries) {
      r -= w
      if (r < 0) return k
    }
    return entries[entries.length - 1]![0]
  }
}

/** FNV-1a hash of a list of numbers, for deriving a default seed from a song's analysis. */
export function hashNumbers(values: ArrayLike<number>): number {
  let h = 0x811c9dc5
  for (let i = 0; i < values.length; i++) {
    const v = Math.round(values[i]! * 1000) | 0
    for (let b = 0; b < 4; b++) {
      h ^= (v >>> (b * 8)) & 0xff
      h = Math.imul(h, 0x01000193) >>> 0
    }
  }
  return h >>> 0
}
