import type { AnalysisResult } from '../analysis/pipeline.ts'
import type { GeneratedLevel } from '../levelgen/generate.ts'

/** What the menu lists: small, so listing the library is fast even with many songs. */
export interface SongMeta {
  /** SHA-256 of the file. */
  id: string
  name: string
  size: number
  duration: number
  bpm: number
  addedAt: number
  lastPlayed: number
  /** Total attempts (all seeds). */
  attempts: number
  /** Seed of the current level. */
  seed: number
  /** Best progress (0…1) per seed: each seed is a different level. */
  bestBySeed: Record<number, number>
}

/** The expensive part, cached so a replay skips analysis and generation. */
export interface SongCache {
  id: string
  /** Analysis/generator version that produced this; a mismatch means "re-analyse". */
  version: number
  analysis: AnalysisResult
  generated: GeneratedLevel | null
  seed: number
}

/**
 * Storage behind the library. Three tables: metadata (listed), files (the audio, only read
 * when playing), and cache (analysis + level). Two implementations: IndexedDB in the browser,
 * and in-memory for tests, so the library logic is tested without adding a fake-IndexedDB package.
 */
export interface LibraryStore {
  listMeta(): Promise<SongMeta[]>
  getMeta(id: string): Promise<SongMeta | undefined>
  putMeta(meta: SongMeta): Promise<void>
  getFile(id: string): Promise<Blob | undefined>
  putFile(id: string, file: Blob): Promise<void>
  getCache(id: string): Promise<SongCache | undefined>
  putCache(cache: SongCache): Promise<void>
  delete(id: string): Promise<void>
}

/** In-memory store. Values are structured-cloned in and out, like IndexedDB does. */
export class MemoryStore implements LibraryStore {
  private meta = new Map<string, SongMeta>()
  private files = new Map<string, Blob>()
  private cache = new Map<string, SongCache>()
  async listMeta() {
    return [...this.meta.values()].map((m) => structuredClone(m))
  }
  async getMeta(id: string) {
    const m = this.meta.get(id)
    return m && structuredClone(m)
  }
  async putMeta(meta: SongMeta) {
    this.meta.set(meta.id, structuredClone(meta))
  }
  async getFile(id: string) {
    return this.files.get(id)
  }
  async putFile(id: string, file: Blob) {
    this.files.set(id, file)
  }
  async getCache(id: string) {
    const c = this.cache.get(id)
    return c && structuredClone(c)
  }
  async putCache(cache: SongCache) {
    this.cache.set(cache.id, structuredClone(cache))
  }
  async delete(id: string) {
    this.meta.delete(id)
    this.files.delete(id)
    this.cache.delete(id)
  }
}

const DB_NAME = 'pulse'
const DB_VERSION = 1
const STORES = ['meta', 'files', 'cache'] as const

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

/** IndexedDB store. Use `IdbStore.open()`; it rejects where IndexedDB is unavailable (some private windows). */
export class IdbStore implements LibraryStore {
  private readonly db: IDBDatabase
  private constructor(db: IDBDatabase) {
    this.db = db
  }

  static open(): Promise<IdbStore> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB is not available'))
      const r = indexedDB.open(DB_NAME, DB_VERSION)
      r.onupgradeneeded = () => {
        for (const name of STORES) if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name, { keyPath: 'id' })
      }
      r.onsuccess = () => resolve(new IdbStore(r.result))
      r.onerror = () => reject(r.error ?? new Error('Could not open IndexedDB'))
      r.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'))
    })
  }

  private store(name: (typeof STORES)[number], mode: IDBTransactionMode): IDBObjectStore {
    return this.db.transaction(name, mode).objectStore(name)
  }

  listMeta() {
    return req(this.store('meta', 'readonly').getAll()) as Promise<SongMeta[]>
  }
  getMeta(id: string) {
    return req(this.store('meta', 'readonly').get(id)) as Promise<SongMeta | undefined>
  }
  async putMeta(meta: SongMeta) {
    await req(this.store('meta', 'readwrite').put(meta))
  }
  async getFile(id: string) {
    const row = (await req(this.store('files', 'readonly').get(id))) as { id: string; file: Blob } | undefined
    return row?.file
  }
  async putFile(id: string, file: Blob) {
    await req(this.store('files', 'readwrite').put({ id, file }))
  }
  getCache(id: string) {
    return req(this.store('cache', 'readonly').get(id)) as Promise<SongCache | undefined>
  }
  async putCache(cache: SongCache) {
    await req(this.store('cache', 'readwrite').put(cache))
  }
  async delete(id: string) {
    const tx = this.db.transaction([...STORES], 'readwrite')
    for (const name of STORES) tx.objectStore(name).delete(id)
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }
}
