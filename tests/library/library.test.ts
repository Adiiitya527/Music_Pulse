import { describe, expect, it } from 'vitest'
import type { AnalysisResult } from '../../src/analysis/pipeline.ts'
import { MemoryStore } from '../../src/library/db.ts'
import { sha256Hex } from '../../src/library/hash.ts'
import { ANALYSIS_VERSION, bestFor, Library } from '../../src/library/library.ts'

/** Just enough of an analysis result for the library (it stores it opaquely, plus the BPM). */
const fakeAnalysis = (bpm: number) =>
  ({ bpm, beats: Float32Array.from([0.5, 1, 1.5]), duration: 60 }) as unknown as AnalysisResult

function setup() {
  let clock = 1000
  const store = new MemoryStore()
  const lib = new Library(store, () => clock)
  return { store, lib, tick: (ms = 1000) => (clock += ms) }
}

const song = (id: string, name: string, bpm = 120) => ({
  id,
  name,
  file: new Blob([new Uint8Array(100)]),
  duration: 180,
  analysis: fakeAnalysis(bpm),
  generated: null,
  seed: 1,
})

describe('song library', () => {
  it('saves a song and returns its cached analysis (typed arrays intact)', async () => {
    const { lib } = setup()
    await lib.saveSong(song('a', 'Song A', 128))
    const c = await lib.getCache('a')
    expect(c?.analysis.bpm).toBe(128)
    expect(Array.from(c!.analysis.beats)).toEqual([0.5, 1, 1.5])
    expect((await lib.getMeta('a'))?.bpm).toBe(128)
    expect((await lib.getFile('a'))?.size).toBe(100)
  })

  it('ignores a cache from another analysis version (forces re-analysis after an update)', async () => {
    const { lib, store } = setup()
    await lib.saveSong(song('a', 'Song A'))
    const c = (await store.getCache('a'))!
    await store.putCache({ ...c, version: ANALYSIS_VERSION - 1 })
    expect(await lib.getCache('a')).toBeUndefined()
  })

  it('tracks attempts and the best progress per seed (bests never go down)', async () => {
    const { lib } = setup()
    await lib.saveSong(song('a', 'Song A'))
    await lib.recordAttempt('a', 1, 0.4)
    await lib.recordAttempt('a', 1, 0.25)
    await lib.recordAttempt('a', 2, 0.9)
    const m = await lib.getMeta('a')
    expect(m?.attempts).toBe(3)
    expect(bestFor(m, 1)).toBe(0.4)
    expect(bestFor(m, 2)).toBe(0.9)
    expect(bestFor(m, 3)).toBe(0)
  })

  it('lists songs most recently played first', async () => {
    const { lib, tick } = setup()
    await lib.saveSong(song('a', 'Song A'))
    tick()
    await lib.saveSong(song('b', 'Song B'))
    tick()
    await lib.touch('a')
    expect((await lib.list()).map((m) => m.name)).toEqual(['Song A', 'Song B'])
  })

  it('re-saving a known song (e.g. after an update) keeps its play history', async () => {
    const { lib } = setup()
    await lib.saveSong(song('a', 'Song A'))
    await lib.recordAttempt('a', 1, 0.5)
    await lib.saveSong(song('a', 'Song A (renamed)'))
    const m = await lib.getMeta('a')
    expect(m?.attempts).toBe(1)
    expect(bestFor(m, 1)).toBe(0.5)
    expect(m?.name).toBe('Song A (renamed)')
  })

  it('saveLevel updates the cached level and the current seed', async () => {
    const { lib } = setup()
    await lib.saveSong(song('a', 'Song A'))
    await lib.saveLevel('a', fakeAnalysis(120), null, 7)
    expect((await lib.getMeta('a'))?.seed).toBe(7)
    expect((await lib.getCache('a'))?.seed).toBe(7)
  })

  it('delete removes the song, its file and its cache', async () => {
    const { lib } = setup()
    await lib.saveSong(song('a', 'Song A'))
    await lib.delete('a')
    expect(await lib.list()).toEqual([])
    expect(await lib.getFile('a')).toBeUndefined()
    expect(await lib.getCache('a')).toBeUndefined()
  })
})

describe('content hash', () => {
  it('SHA-256 matches the standard test vector for "abc"', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('identical bytes → identical id; a one-byte change → a different id', async () => {
    const a = new Uint8Array(1000).fill(7)
    const b = a.slice()
    b[500] = 8
    expect(await sha256Hex(a)).toBe(await sha256Hex(a.slice()))
    expect(await sha256Hex(a)).not.toBe(await sha256Hex(b))
  })
})
