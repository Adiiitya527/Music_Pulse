/**
 * Song playback, the master clock, and the click overlay.
 *
 * ── The clock ──────────────────────────────────────────────────────────────────────────────
 * AudioContext.currentTime is the time of the *next sample the context will render*, not of
 * the sample coming out of the speakers right now. The gap is the output latency (OS mixer +
 * driver buffers, typically 10–50 ms on Windows, and much more on Bluetooth). Visuals must
 * follow what you *hear*, so:
 *
 *   1. Preferred: ctx.getOutputTimestamp() returns a pair {contextTime, performanceTime}:
 *      "the sample at contextTime was leaving the speakers at performanceTime". It already
 *      includes the output latency. We extrapolate it to now with performance.now(),
 *      which is also smoother than currentTime (that only advances in audio-buffer-sized steps).
 *   2. Fallback: currentTime − (outputLatency || baseLatency).
 *
 *   songTime = heardContextTime − contextTimeAtStart + songOffsetAtStart + userOffset
 *
 * ── The clicks ─────────────────────────────────────────────────────────────────────────────
 * Clicks are scheduled *inside the same AudioContext* as the music, at exact sample times
 * (source.start(when)). Both go through the same output path, so they reach your ears with the
 * same latency and need no latency correction. If a click sounds early or late against the
 * drum, that is detection error, not latency.
 *
 * Scheduling uses the standard look-ahead pattern: a timer wakes every 25 ms and schedules
 * every click in the next 150 ms. Timer jitter therefore can't affect click timing; it only
 * needs to wake up before the look-ahead runs out.
 */

export interface ClickTrack {
  /** Onset times in song seconds, ascending. */
  times: Float32Array
  enabled: boolean
  /** Index of the next onset to schedule. */
  next: number
  sound: AudioBuffer
  /** Optional per-event sounds (e.g. each bass note at its own pitch); falls back to `sound`. */
  sounds?: AudioBuffer[]
  gain: GainNode
}

const LOOKAHEAD_SEC = 0.15
const SCHEDULER_INTERVAL_MS = 25

export class Player {
  readonly ctx: AudioContext
  readonly buffer: AudioBuffer
  private readonly musicGain: GainNode
  private readonly clickBus: GainNode
  private source: AudioBufferSourceNode | null = null
  private clickTracks: ClickTrack[] = []
  private scheduledClicks = new Set<AudioBufferSourceNode>()
  private schedulerTimer: number | null = null

  private playing = false
  /** Context time at which song position `startSongTime` was rendered. */
  private startCtxTime = 0
  private startSongTime = 0
  private pausedAt = 0
  /** Manual visual offset in seconds (positive = playhead later). */
  userOffset = 0
  onEnded: (() => void) | null = null

  constructor(ctx: AudioContext, buffer: AudioBuffer) {
    this.ctx = ctx
    this.buffer = buffer
    this.musicGain = new GainNode(ctx, { gain: 0.8 })
    this.clickBus = new GainNode(ctx, { gain: 0.6 })
    this.musicGain.connect(ctx.destination)
    this.clickBus.connect(ctx.destination)
  }

  get duration(): number {
    return this.buffer.duration
  }

  get isPlaying(): boolean {
    return this.playing
  }

  setMusicVolume(v: number): void {
    this.musicGain.gain.value = v
  }

  setClickVolume(v: number): void {
    this.clickBus.gain.value = v
  }

  /** Replaces the click tracks (e.g. after re-picking onsets with a new δ). */
  setClickTracks(tracks: { times: Float32Array; enabled: boolean; sound: AudioBuffer; sounds?: AudioBuffer[] }[]): void {
    for (const t of this.clickTracks) t.gain.disconnect()
    this.clickTracks = tracks.map((t) => {
      const gain = new GainNode(this.ctx, { gain: t.enabled ? 1 : 0 })
      gain.connect(this.clickBus)
      return { times: t.times, enabled: t.enabled, sound: t.sound, sounds: t.sounds, gain, next: 0 }
    })
    if (this.playing) this.rescheduleClicks()
  }

  setClickEnabled(index: number, enabled: boolean): void {
    const track = this.clickTracks[index]
    if (!track) return
    track.enabled = enabled
    // Mute immediately (already-scheduled clicks included) without cancelling anything.
    track.gain.gain.value = enabled ? 1 : 0
  }

  async play(): Promise<void> {
    if (this.playing) return
    if (this.ctx.state === 'suspended') await this.ctx.resume()
    const from = this.pausedAt >= this.duration ? 0 : this.pausedAt
    const source = new AudioBufferSourceNode(this.ctx, { buffer: this.buffer })
    source.connect(this.musicGain)
    // Start a little in the future so the start time is exact rather than "as soon as possible".
    const when = this.ctx.currentTime + 0.05
    source.start(when, from)
    source.onended = () => {
      if (this.source === source) {
        this.stopInternal()
        this.pausedAt = this.duration
        this.onEnded?.()
      }
    }
    this.source = source
    this.startCtxTime = when
    this.startSongTime = from
    this.playing = true
    this.rescheduleClicks()
    this.schedulerTimer = window.setInterval(() => this.scheduleClicks(), SCHEDULER_INTERVAL_MS)
  }

  pause(): void {
    if (!this.playing) return
    this.pausedAt = Math.max(0, Math.min(this.duration, this.renderedSongTime()))
    this.stopInternal()
  }

  async seek(songTime: number): Promise<void> {
    const wasPlaying = this.playing
    if (wasPlaying) this.stopInternal()
    this.pausedAt = Math.max(0, Math.min(this.duration, songTime))
    if (wasPlaying) await this.play()
  }

  /** The song position you are *hearing* right now. Use this for anything visual. */
  currentTime(): number {
    return this.songTimeAt(performance.now())
  }

  /**
   * The song position that was being *heard* at performance-clock time `perfMs`. Input events
   * carry `event.timeStamp` on this same clock, so a key press can be placed on the song timeline
   * exactly when it happened, not when the next frame got around to reading it.
   */
  songTimeAt(perfMs: number): number {
    if (!this.playing) return this.pausedAt
    return this.heardContextTime(perfMs) - this.startCtxTime + this.startSongTime + this.userOffset
  }

  /** Output latency estimate in seconds, for display. */
  latencyInfo(): { output: number; base: number; viaTimestamp: boolean } {
    const ts = this.ctx.getOutputTimestamp?.()
    return {
      output: this.ctx.outputLatency ?? 0,
      base: this.ctx.baseLatency ?? 0,
      viaTimestamp: !!ts && !!ts.contextTime && !!ts.performanceTime,
    }
  }

  private heardContextTime(perfMs: number): number {
    const ts = this.ctx.getOutputTimestamp?.()
    if (ts && ts.contextTime && ts.performanceTime) {
      return ts.contextTime + (perfMs - ts.performanceTime) / 1000
    }
    const latency = this.ctx.outputLatency || this.ctx.baseLatency || 0
    return this.ctx.currentTime - latency - (performance.now() - perfMs) / 1000
  }

  /** Song position at the context's render head (where scheduling happens). */
  private renderedSongTime(): number {
    return this.ctx.currentTime - this.startCtxTime + this.startSongTime
  }

  private stopInternal(): void {
    if (this.source) {
      this.source.onended = null
      this.source.stop()
      this.source.disconnect()
      this.source = null
    }
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
    this.cancelScheduledClicks()
    this.playing = false
  }

  private cancelScheduledClicks(): void {
    for (const s of this.scheduledClicks) {
      try {
        s.stop()
      } catch {
        /* already finished */
      }
    }
    this.scheduledClicks.clear()
  }

  /** Points every track at the first onset not yet played, then schedules. */
  private rescheduleClicks(): void {
    this.cancelScheduledClicks()
    const from = Math.max(this.startSongTime, this.renderedSongTime())
    for (const track of this.clickTracks) track.next = lowerBound(track.times, from)
    this.scheduleClicks()
  }

  private scheduleClicks(): void {
    if (!this.playing) return
    const horizon = this.renderedSongTime() + LOOKAHEAD_SEC
    for (const track of this.clickTracks) {
      while (track.next < track.times.length && track.times[track.next] < horizon) {
        const songT = track.times[track.next]
        const buffer = track.sounds?.[track.next] ?? track.sound
        track.next++
        const when = this.startCtxTime + (songT - this.startSongTime)
        if (when < this.ctx.currentTime) continue // too late, skip rather than play it late
        const src = new AudioBufferSourceNode(this.ctx, { buffer })
        src.connect(track.gain)
        src.start(when)
        this.scheduledClicks.add(src)
        src.onended = () => {
          src.disconnect()
          this.scheduledClicks.delete(src)
        }
      }
    }
  }
}

/** First index i with arr[i] ≥ x (binary search). */
export function lowerBound(arr: Float32Array, x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Pre-renders a short click: a decaying sine with a 1 ms fade-in (to avoid a pop of its own).
 * Rendering once and reusing the buffer is cheaper than building oscillator graphs per click.
 */
export function makeClickSound(ctx: BaseAudioContext, freq: number, decaySec: number, amp = 0.8): AudioBuffer {
  const sr = ctx.sampleRate
  const len = Math.ceil(decaySec * 5 * sr)
  const buf = ctx.createBuffer(1, len, sr)
  const data = buf.getChannelData(0)
  const attack = 0.001 * sr
  for (let i = 0; i < len; i++) {
    const env = Math.min(1, i / attack) * Math.exp(-i / (decaySec * sr))
    data[i] = amp * env * Math.sin((2 * Math.PI * freq * i) / sr)
  }
  return buf
}
