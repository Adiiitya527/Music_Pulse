import type { AnalysisResult } from '../analysis/pipeline.ts'
import type { GeneratedLevel } from '../levelgen/generate.ts'
import type { LibraryStore, SongCache, SongMeta } from './db.ts'

/**
 * Bump whenever the analysis or the level generator changes in a way that changes results.
 * Cached entries from another version are ignored (and replaced on the next analysis), so
 * nobody plays a stale level after an update.
 */
export const ANALYSIS_VERSION = 5 // 2: instrument layers + percussive drum bands; 3: instrument-driven levels; 4: new obstacles in every level; 5: …including quiet sections

/**
 * The song library: songs the player has dropped in, remembered across visits. Pure logic over
 * a LibraryStore, so it's tested with the in-memory store and runs on IndexedDB in the browser.
 */
export class Library {
  private readonly store: LibraryStore
  private readonly now: () => number

  constructor(store: LibraryStore, now: () => number = Date.now) {
    this.store = store
    this.now = now
  }

  /** All songs, most recently played first. */
  async list(): Promise<SongMeta[]> {
    const all = await this.store.listMeta()
    return all.sort((a, b) => b.lastPlayed - a.lastPlayed || a.name.localeCompare(b.name))
  }

  getMeta(id: string): Promise<SongMeta | undefined> {
    return this.store.getMeta(id)
  }

  getFile(id: string): Promise<Blob | undefined> {
    return this.store.getFile(id)
  }

  /** Cached analysis + level, only if it was made by the current ANALYSIS_VERSION. */
  async getCache(id: string): Promise<SongCache | undefined> {
    const c = await this.store.getCache(id)
    return c && c.version === ANALYSIS_VERSION ? c : undefined
  }

  /** Stores a newly analysed song. Keeps play history (attempts, bests) if the song was known. */
  async saveSong(song: {
    id: string
    name: string
    file: Blob
    duration: number
    analysis: AnalysisResult
    generated: GeneratedLevel | null
    seed: number
  }): Promise<SongMeta> {
    const old = await this.store.getMeta(song.id)
    const t = this.now()
    const meta: SongMeta = {
      id: song.id,
      name: song.name,
      size: song.file.size,
      duration: song.duration,
      bpm: song.analysis.bpm,
      addedAt: old?.addedAt ?? t,
      lastPlayed: t,
      attempts: old?.attempts ?? 0,
      seed: song.seed,
      bestBySeed: old?.bestBySeed ?? {},
    }
    await this.store.putFile(song.id, song.file)
    await this.store.putCache({ id: song.id, version: ANALYSIS_VERSION, analysis: song.analysis, generated: song.generated, seed: song.seed })
    await this.store.putMeta(meta)
    return meta
  }

  /** After a re-roll or rebuild: the new level (and the analysis, whose δ may have changed). */
  async saveLevel(id: string, analysis: AnalysisResult, generated: GeneratedLevel | null, seed: number): Promise<void> {
    const meta = await this.store.getMeta(id)
    if (!meta) return
    await this.store.putCache({ id, version: ANALYSIS_VERSION, analysis, generated, seed })
    await this.store.putMeta({ ...meta, seed })
  }

  /** Marks a song as just played (moves it to the top of the list). */
  async touch(id: string): Promise<void> {
    const meta = await this.store.getMeta(id)
    if (meta) await this.store.putMeta({ ...meta, lastPlayed: this.now() })
  }

  /** One attempt ended at `progress` (0…1) on the level with this seed. Returns the updated meta. */
  async recordAttempt(id: string, seed: number, progress: number): Promise<SongMeta | undefined> {
    const meta = await this.store.getMeta(id)
    if (!meta) return undefined
    const best = Math.max(meta.bestBySeed[seed] ?? 0, Math.max(0, Math.min(1, progress)))
    const next: SongMeta = {
      ...meta,
      attempts: meta.attempts + 1,
      lastPlayed: this.now(),
      bestBySeed: { ...meta.bestBySeed, [seed]: best },
    }
    await this.store.putMeta(next)
    return next
  }

  delete(id: string): Promise<void> {
    return this.store.delete(id)
  }
}

export function bestFor(meta: SongMeta | undefined, seed: number): number {
  return meta?.bestBySeed[seed] ?? 0
}
