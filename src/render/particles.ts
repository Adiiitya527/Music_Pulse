/**
 * A fixed-size particle pool in typed arrays: no objects are allocated per particle, so there's
 * no garbage-collector stutter mid-run (which would show up as dropped frames on a thin laptop).
 * When the pool is full, the oldest slot is reused (a ring buffer), which is invisible in
 * practice because old particles have nearly faded anyway.
 *
 * Particles are visual only. They're updated with the real frame time (not the physics clock)
 * because they don't affect anything.
 */
export class ParticlePool {
  readonly capacity: number
  readonly x: Float32Array
  readonly y: Float32Array
  readonly vx: Float32Array
  readonly vy: Float32Array
  /** Remaining life in seconds; ≤ 0 means the slot is free. */
  readonly life: Float32Array
  readonly maxLife: Float32Array
  readonly size: Float32Array
  /** Index into the colour palette passed to draw(). */
  readonly color: Uint8Array
  /** Gravity in blocks/s² (per particle, so dust can fall and sparks float). */
  readonly gravity: Float32Array
  private next = 0

  constructor(capacity = 600) {
    this.capacity = capacity
    this.x = new Float32Array(capacity)
    this.y = new Float32Array(capacity)
    this.vx = new Float32Array(capacity)
    this.vy = new Float32Array(capacity)
    this.life = new Float32Array(capacity)
    this.maxLife = new Float32Array(capacity)
    this.size = new Float32Array(capacity)
    this.color = new Uint8Array(capacity)
    this.gravity = new Float32Array(capacity)
  }

  /** Number of live particles (for tests and the debug readout). */
  get alive(): number {
    let n = 0
    for (let i = 0; i < this.capacity; i++) if (this.life[i]! > 0) n++
    return n
  }

  emit(p: {
    x: number
    y: number
    vx: number
    vy: number
    life: number
    size: number
    color: number
    gravity?: number
  }): void {
    const i = this.next
    this.next = (this.next + 1) % this.capacity
    this.x[i] = p.x
    this.y[i] = p.y
    this.vx[i] = p.vx
    this.vy[i] = p.vy
    this.life[i] = p.life
    this.maxLife[i] = p.life
    this.size[i] = p.size
    this.color[i] = p.color
    this.gravity[i] = p.gravity ?? 0
  }

  /** A burst of `count` particles from (x, y), spread over `angle0…angle1` radians. */
  burst(
    x: number,
    y: number,
    count: number,
    opts: { speed: [number, number]; angle: [number, number]; life: [number, number]; size: [number, number]; color: number; gravity?: number },
    rand: () => number,
  ): void {
    for (let n = 0; n < count; n++) {
      const a = opts.angle[0] + rand() * (opts.angle[1] - opts.angle[0])
      const s = opts.speed[0] + rand() * (opts.speed[1] - opts.speed[0])
      this.emit({
        x,
        y,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        life: opts.life[0] + rand() * (opts.life[1] - opts.life[0]),
        size: opts.size[0] + rand() * (opts.size[1] - opts.size[0]),
        color: opts.color,
        gravity: opts.gravity,
      })
    }
  }

  update(dt: number): void {
    for (let i = 0; i < this.capacity; i++) {
      if (this.life[i]! <= 0) continue
      this.life[i] -= dt
      this.vy[i] -= this.gravity[i]! * dt
      this.x[i] += this.vx[i]! * dt
      this.y[i] += this.vy[i]! * dt
    }
  }

  clear(): void {
    this.life.fill(0)
  }
}
