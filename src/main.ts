import './style.css'
import { analyzeInWorker, generateInWorker } from './analysis/client.ts'
import { pickBandOnsets, type BandOnsets } from './analysis/onset.ts'
import { bandSpecFor, DEFAULT_ANALYSIS, type AnalysisParams, type AnalysisResult } from './analysis/pipeline.ts'
import { decodeBytes } from './audio/decode.ts'
import { makeMetronome } from './audio/metronome.ts'
import { makeClickSound, Player } from './audio/playback.ts'
import { TEST_BPM, testLevel, type Level } from './game/level.ts'
import { SHOWCASE_BPM, showcaseLevel } from './game/showcase.ts'
import { verifyLevel } from './levelgen/verify.ts'
import { STEP_RATE } from './game/constants.ts'
import { genInputFrom } from './levelgen/events.ts'
import { DEFAULT_GEN, type GeneratedLevel } from './levelgen/generate.ts'
import { IdbStore } from './library/db.ts'
import { sha256Hex } from './library/hash.ts'
import { bestFor, Library } from './library/library.ts'
import { metronomeCues, type MusicCues } from './render/effects.ts'
import { GameScreen } from './ui/game.ts'
import { DebugView, formatTime, sectionColor, type DebugBand } from './ui/debug.ts'
import { setupDropzone } from './ui/dropzone.ts'
import { ProgressBar } from './ui/progress.ts'

/** Per-band presentation: plot colour and the click you hear for that band. */
const BAND_STYLE: Record<string, { color: string; clickHz: number; clickDecay: number }> = {
  low: { color: '#ff6b5e', clickHz: 110, clickDecay: 0.03 },
  mid: { color: '#f5b83d', clickHz: 880, clickDecay: 0.015 },
  high: { color: '#4cc2ff', clickHz: 3500, clickDecay: 0.008 },
}
/** The beat track: plotted as the combined envelope, heard as a woodblock-ish tock. */
const BEAT_STYLE = { color: '#c9a6ff', clickHz: 1500, clickDecay: 0.02 }
/**
 * Instrument layers: plot colour and how each is heard. Bass notes play at their detected pitch
 * (a wrong note sounds wrong, the fastest way to judge the pitch tracker); guitar accents are a
 * bright tick; vocal phrases get a chime where each phrase starts.
 */
const LAYER_STYLE = {
  bass: { color: '#7affc4', decay: 0.18 },
  guitar: { color: '#ff7ab8', clickHz: 2600, decay: 0.012 },
  vocals: { color: '#e8e9ee', clickHz: 1320, decay: 0.09 },
}
const LAYERS = ['bass', 'guitar', 'vocals'] as const

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <div class="backdrop" aria-hidden="true"><i></i><i></i><i></i></div>

  <header class="top">
    <a class="brand" href="./" aria-label="Pulse: back to the start">
      <svg class="logo" viewBox="0 0 64 64" aria-hidden="true">
        <defs>
          <linearGradient id="logo-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#c7a6ff" /><stop offset="1" stop-color="#ff7ab8" />
          </linearGradient>
        </defs>
        <rect x="17" y="13" width="30" height="30" rx="5" fill="#f5b83d" />
        <rect x="26" y="22" width="12" height="12" rx="1.5" fill="#120c1f" />
        <polyline points="3,51 17,51 23,40 29,59 35,35 41,51 61,51" fill="none" stroke="url(#logo-g)"
          stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span class="wordmark">Pulse</span>
    </a>
    <span class="tag">Rhythm platformer · levels built from your music</span>
    <span class="spacer"></span>
    <button id="to-menu" class="ghost not-menu" type="button" title="Back to the menu (Esc)">← Menu <kbd>Esc</kbd></button>
  </header>

  <section class="hero menu-only">
    <h1>Play your <span class="grad">music</span>.</h1>
    <p>Drop in a song. Pulse listens to the drums, bass, guitar and vocals, then builds a level on the
      beat, proven beatable before you play it.</p>
  </section>

  <label class="dropzone" id="dropzone" tabindex="0">
    <input type="file" id="file-input" accept="audio/*" hidden />
    <span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
    <span class="dz-text">
      <strong>Drop a song here</strong>
      <span>or click to choose a file · mp3, ogg, flac, wav, m4a</span>
    </span>
  </label>

  <div id="menu" class="menu">
    <button id="play-test" class="primary" type="button">▶ Play the test level</button>
    <button id="play-showcase" class="secondary" type="button">Try the new obstacles</button>
  </div>

  <div id="progress" hidden></div>
  <p id="error" class="error" hidden></p>

  <section id="library" class="library" hidden>
    <div class="library-head">
      <h2>Your songs</h2>
      <span id="storage" class="muted"></span>
    </div>
    <ul id="song-list" class="song-list"></ul>
  </section>

  <ul class="features menu-only">
    <li><span class="feat-icon" style="--c: #7aa2ff">≋</span><strong>Listens</strong>
      <span>FFT, onset detection, beat tracking and instrument layers, all written from scratch.</span></li>
    <li><span class="feat-icon" style="--c: #ff7ab8">▲</span><strong>Builds</strong>
      <span>Spikes on the kicks and snares; pads, orbs and pits from the bass, guitar and voice.</span></li>
    <li><span class="feat-icon" style="--c: #7affc4">✓</span><strong>Proves</strong>
      <span>Every level is checked beatable with the game's own physics before you see it.</span></li>
  </ul>

  <section id="game" class="game" hidden></section>

  <section id="debug" hidden>
    <div class="view-switch">
      <span class="eyebrow">Analysis view</span>
      <button id="to-game" class="secondary" type="button">▶ Back to the game <kbd>D</kbd></button>
    </div>
    <div class="transport">
      <button id="play" class="play" type="button" aria-label="Play">▶</button>
      <div class="now">
        <div id="song-name" class="song-name"></div>
        <div class="time"><span id="time">0:00</span> / <span id="duration">0:00</span></div>
      </div>
      <div id="stats" class="stats"></div>
    </div>

    <canvas id="overview" class="overview"></canvas>
    <canvas id="plot" class="plot"></canvas>
    <div id="sections" class="sections"></div>

    <div id="level-panel" class="level-panel">
      <div class="level-head">
        <strong>Level</strong>
        <span id="level-stats" class="muted"></span>
        <span class="spacer"></span>
        <label class="seed">Seed <input id="seed" type="number" min="1" step="1" value="1" /></label>
        <button id="regen" class="secondary" type="button" title="Rebuild with this seed and the current δ settings">Rebuild</button>
        <button id="reroll" class="secondary" type="button" title="Next seed: a different level for the same song">↻ Re-roll</button>
      </div>
      <details id="level-log"><summary>Verifier changes</summary><ol></ol></details>
    </div>

    <div class="controls">
      <div id="band-controls" class="bands"></div>
      <div class="mix">
        <label>Music <input id="music-vol" type="range" min="0" max="1" step="0.01" value="0.8" /></label>
        <label>Clicks <input id="click-vol" type="range" min="0" max="1.5" step="0.01" value="0.6" /></label>
        <label title="Shifts the playhead only. Clicks are sample-accurate and never need this.">
          Visual offset <output id="offset-val">0 ms</output>
          <input id="offset" type="range" min="-150" max="150" step="1" value="0" />
        </label>
      </div>
    </div>
    <p class="hint">Space: play/pause · ←/→: ±5 s · wheel on plot: zoom · click plot, strip or a section: seek ·
      drop another file to replace. Beat clicks start on; tick a band's “clicks” to hear its onsets.</p>
  </section>

  <footer class="foot menu-only">
    Everything is built from scratch in TypeScript: FFT, onset detection, beat tracking, a deterministic
    240 Hz physics engine and a level verifier. Your songs never leave this browser.
  </footer>
`
document.body.dataset.mode = 'menu'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const progress = new ProgressBar($('progress'))
const debugView = new DebugView($<HTMLCanvasElement>('plot'), $<HTMLCanvasElement>('overview'))

let ctx: AudioContext | null = null
let player: Player | null = null
let analysis: AnalysisResult | null = null
const params: AnalysisParams = structuredClone(DEFAULT_ANALYSIS)
const clickEnabled: Record<string, boolean> = { low: false, mid: false, high: false, beats: true, bass: false, guitar: false, vocals: false }
let loading = false
type Mode = 'menu' | 'game' | 'debug'
let mode: Mode = 'menu'
/** id: the song's SHA-256 (library key), or null for the metronome test level. */
/**
 * id: the song's SHA-256 (library key), or null for the built-in levels. `fixedLevel`: a
 * built-in level (test level, showcase), with `bestKey` for remembering its best in localStorage.
 */
let song: {
  id: string | null
  buffer: AudioBuffer
  title: string
  generated: GeneratedLevel | null
  cues: MusicCues
  fixedLevel?: Level
  bestKey?: string
} | null = null
let seed = 1
/** The song library, or null where IndexedDB isn't available (then the game works without it). */
let library: Library | null = null
IdbStore.open()
  .then((store) => {
    library = new Library(store)
    void refreshLibrary()
  })
  .catch(() => {
    library = null
  })

function readBest(key: string): number {
  try {
    return Number(localStorage.getItem(key)) || 0
  } catch {
    return 0
  }
}
function writeBest(key: string, v: number): void {
  try {
    localStorage.setItem(key, String(v))
  } catch {
    /* storage blocked: best just isn't remembered */
  }
}

/** Beats, kicks and sections from the analysis, for the beat-reactive visuals. */
function cuesFrom(r: AnalysisResult): MusicCues {
  return {
    beats: r.beats,
    kicks: r.onsets.bands.find((b) => b.name === 'low')?.times ?? new Float32Array(0),
    sections: r.sections.sections.map((x) => ({ start: x.start, end: x.end, label: x.label, highEnergy: x.highEnergy })),
  }
}
const game = new GameScreen($('game'))

/** Switches screens. Only one thing may play audio at a time, so leaving a screen stops it. */
function setMode(next: Mode): void {
  if (next === 'debug' && !analysis) return
  if (mode === 'game') game.stop()
  if (mode === 'debug') {
    player?.pause()
    updatePlayButton()
  }
  mode = next
  // CSS shows or hides the menu-only parts (hero, features) and pauses menu animations in play.
  document.body.dataset.mode = next
  $('menu').hidden = next !== 'menu'
  $('game').hidden = next !== 'game'
  $('debug').hidden = next !== 'debug'
  $('dropzone').classList.toggle('compact', next !== 'menu')
  // A focused button would also react to Space, which is the jump key.
  ;(document.activeElement as HTMLElement | null)?.blur()
  if (next === 'game' && ctx && song) void startGame()
  if (next === 'menu') void refreshLibrary()
}

async function startGame(): Promise<void> {
  if (!ctx || !song) return
  const current = song
  const level = current.generated?.level ?? current.fixedLevel ?? testLevel(current.buffer.duration)
  const title = current.generated ? `${current.title} · seed ${seed}` : current.title
  const id = current.id
  const bestKey = current.bestKey ?? 'pulse:best:test-level'
  const best = id && library ? bestFor(await library.getMeta(id), seed) : id ? 0 : readBest(bestKey)
  const levelSeed = seed
  game.start({
    ctx,
    buffer: current.buffer,
    level,
    title,
    cues: current.cues,
    best,
    onAttemptEnd: (progress, _finished, countsForBest) => {
      if (!id) {
        if (countsForBest && progress > readBest(bestKey)) writeBest(bestKey, progress)
        return
      }
      // Practice attempts (from a checkpoint) still count as attempts, but never set a best.
      void library?.recordAttempt(id, levelSeed, countsForBest ? progress : 0)
    },
  })
}

/** The menu's song list: most recently played first, with BPM, length, best and attempts. */
async function refreshLibrary(): Promise<void> {
  const lib = library
  const section = $('library')
  if (!lib) {
    section.hidden = true
    return
  }
  const songs = await lib.list()
  section.hidden = songs.length === 0
  const list = $('song-list')
  list.innerHTML = ''
  for (const m of songs) {
    const li = document.createElement('li')
    li.className = 'song'
    const best = bestFor(m, m.seed)
    // A per-song hue from its hash, so each card has its own colour (and keeps it).
    li.style.setProperty('--hue', String(Math.round((parseInt(m.id.slice(0, 4), 16) / 0xffff) * 360)))
    const pct = Math.round(best * 100)
    li.innerHTML = `
      <button type="button" class="song-play" title="Play" aria-label="Play">
        <span class="song-bpm">${m.bpm.toFixed(0)}</span><span class="song-bpm-unit">BPM</span><span class="song-play-icon">▶</span>
      </button>
      <div class="song-info">
        <div class="song-title"></div>
        <div class="muted song-meta">${formatTime(m.duration)} · ${m.attempts} attempt${m.attempts === 1 ? '' : 's'} · ${timeAgo(m.lastPlayed)}</div>
        <div class="song-best" title="Best: ${pct}%"><div class="song-best-bar"><i style="width: ${pct}%"></i></div><span>${pct === 100 ? '★ 100%' : `best ${pct}%`}</span></div>
      </div>
      <button type="button" class="song-delete" title="Remove from library" aria-label="Remove from library">✕</button>`
    li.querySelector('.song-title')!.textContent = m.name
    li.querySelector('.song-play')!.addEventListener('click', async () => {
      const blob = await lib.getFile(m.id)
      if (blob) void loadFile(blob, m.name)
    })
    li.querySelector('.song-delete')!.addEventListener('click', async () => {
      if (!confirm(`Remove "${m.name}" from your library? (The file on your disk is not touched.)`)) return
      await lib.delete(m.id)
      void refreshLibrary()
    })
    list.append(li)
  }
  const est = await navigator.storage?.estimate?.().catch(() => undefined)
  $('storage').textContent = est?.usage ? `${(est.usage / 1e6).toFixed(1)} MB used in this browser` : ''
}

function timeAgo(t: number): string {
  const s = (Date.now() - t) / 1000
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} days ago`
}

$('play-test').addEventListener('click', () => {
  ctx ??= new AudioContext({ latencyHint: 'interactive' })
  const duration = 64
  song = {
    id: null,
    buffer: makeMetronome(ctx, TEST_BPM, duration),
    title: `Test level · ${TEST_BPM} BPM metronome`,
    generated: null,
    cues: metronomeCues(TEST_BPM, duration),
  }
  analysis = null
  setMode('game')
})
$('play-showcase').addEventListener('click', () => {
  ctx ??= new AudioContext({ latencyHint: 'interactive' })
  const duration = 72
  const level = showcaseLevel(duration)
  // Autoplay replays the verifier's proven solution (covers orb taps).
  level.solutionEvents = verifyLevel(level).solution
  song = {
    id: null,
    buffer: makeMetronome(ctx, SHOWCASE_BPM, duration),
    title: `New obstacles · ${SHOWCASE_BPM} BPM metronome`,
    generated: null,
    cues: metronomeCues(SHOWCASE_BPM, duration),
    fixedLevel: level,
    bestKey: 'pulse:best:showcase',
  }
  analysis = null
  setMode('game')
})
$('to-game').addEventListener('click', () => setMode('game'))
$('to-menu').addEventListener('click', () => setMode('menu'))

setupDropzone($('dropzone'), $<HTMLInputElement>('file-input'), (file) => void loadFile(file, file.name))

/**
 * Loads a song: hash → library cache? → decode → (analyse + generate, if not cached) → play.
 * A song from the library (or the same file dropped again) skips the analysis entirely.
 */
async function loadFile(file: Blob, name: string): Promise<void> {
  if (loading) return
  loading = true
  $('error').hidden = true
  player?.pause()
  try {
    // Created on first use. Dropping a file may not count as a user gesture, so the context
    // can start "suspended"; Player.play() resumes it on the Play click.
    ctx ??= new AudioContext({ latencyHint: 'interactive' })
    progress.show(`Reading ${name}`, null)
    const bytes = await file.arrayBuffer()
    // Hash before decoding: decodeAudioData takes ownership of (detaches) the buffer.
    const id = await sha256Hex(bytes)
    const cached = library ? await library.getCache(id).catch(() => undefined) : undefined
    progress.show(`Decoding ${name}`, null)
    const decoded = await decodeBytes(bytes, ctx)

    let result: AnalysisResult
    let generated: GeneratedLevel | null
    let genError: string | undefined
    let elapsedMs = 0
    if (cached) {
      result = cached.analysis
      generated = cached.generated
      seed = cached.seed
    } else {
      seed = (await library?.getMeta(id))?.seed ?? 1
      progress.show('Spectral analysis', 0)
      ;({ result, generated, genError, elapsedMs } = await analyzeInWorker(
        decoded.mono, // transferred to the worker (with the side signal); don't touch them afterwards
        decoded.side,
        decoded.sampleRate,
        params,
        { ...DEFAULT_GEN, seed },
        (stage, fraction) => progress.show(stage, fraction),
      ))
      if (library) {
        await library
          .saveSong({ id, name, file, duration: decoded.duration, analysis: result, generated, seed })
          .catch((e) => console.warn('Library: could not save song', e))
        // Ask the browser not to evict the library under storage pressure (it may say no).
        void navigator.storage?.persist?.().catch(() => false)
      }
    }
    await library?.touch(id).catch(() => undefined)
    analysis = result
    if (genError) {
      $('error').textContent = `Level generation failed (${genError}); playing the test level instead.`
      $('error').hidden = false
    }

    player = new Player(ctx, decoded.buffer)
    player.setMusicVolume(Number($<HTMLInputElement>('music-vol').value))
    player.setClickVolume(Number($<HTMLInputElement>('click-vol').value))
    player.userOffset = Number($<HTMLInputElement>('offset').value) / 1000
    player.onEnded = updatePlayButton

    $('song-name').textContent = name
    $('duration').textContent = formatTime(decoded.duration)
    const lat = player.latencyInfo()
    const alt = result.tempo.candidates
      .filter((c) => Math.abs(c.bpm - result.tempo.bpm) > 1)
      .map((c) => c.bpm.toFixed(0))
      .join(' / ')
    const timings = Object.entries(result.timings)
      .map(([k, v]) => `${k} ${v.toFixed(0)} ms`)
      .join(', ')
    $('stats').innerHTML = [
      `<strong>${result.bpm.toFixed(1)} BPM</strong>${result.tempo.folded ? ' (folded)' : ''} · alt ${alt}`,
      `${result.beats.length} beats · ${result.sections.sections.length} sections`,
      cached ? 'analysis: from library' : `<span title="${timings}">analysis ${(elapsedMs / 1000).toFixed(2)} s</span>`,
      `${decoded.sampleRate} Hz · hop ${((params.stft.hopSize / decoded.sampleRate) * 1000).toFixed(1)} ms`,
      `output latency ${(lat.output * 1000).toFixed(0)} ms (base ${(lat.base * 1000).toFixed(0)} ms)`,
    ]
      .map((s) => `<span>${s}</span>`)
      .join('')

    buildBandControls()
    debugView.setData(debugBands(), result.onsets.frameDuration, decoded.duration)
    debugView.setRhythm(result.beats, result.sections.sections)
    buildSectionList()
    debugView.onSeek = (t) => void player?.seek(t)
    progress.hide()
    song = { id, buffer: decoded.buffer, title: name, generated, cues: cuesFrom(result) }
    showLevel(generated)
    updatePlayButton()
    setMode('game')
  } catch (err) {
    progress.hide()
    const msg = err instanceof Error ? err.message : String(err)
    $('error').textContent = `Couldn't load "${name}": ${msg}`
    $('error').hidden = false
  } finally {
    loading = false
  }
}

function debugBands(): DebugBand[] {
  if (!analysis) return []
  const rows: DebugBand[] = analysis.onsets.bands.map((b) => ({
    name: b.name,
    label: `${b.name} ${b.loHz}–${b.hiHz} Hz`,
    color: BAND_STYLE[b.name]?.color ?? '#ccc',
    flux: b.flux,
    threshold: b.threshold,
    times: b.times,
  }))
  rows.push({
    name: 'beats',
    label: `beat envelope · ${analysis.bpm.toFixed(1)} BPM`,
    color: BEAT_STYLE.color,
    flux: analysis.envelope,
    times: analysis.beats,
  })
  const inst = analysis.instruments
  // Pitch rows fit the notes this song actually has (±3 semitones), so a riff isn't squashed flat.
  const pitchRange = (m: Float32Array, lo: number, hi: number): [number, number] => {
    let a = Infinity
    let b = -Infinity
    for (const v of m) if (!Number.isNaN(v)) [a, b] = [Math.min(a, v), Math.max(b, v)]
    return a === Infinity ? [lo, hi] : [Math.floor(a) - 3, Math.ceil(b) + 3]
  }
  rows.push(
    {
      name: 'bass',
      label: 'bass · pitch and notes',
      color: LAYER_STYLE.bass.color,
      flux: inst.bass.midi,
      times: Float32Array.from(inst.bass.notes, (n) => n.start),
      yRange: pitchRange(inst.bass.midi, 26, 54),
    },
    {
      name: 'guitar',
      label: `guitar · activity and accents${inst.guitar.source === 'stereo' ? '' : ' (mono: accents unavailable)'}`,
      color: LAYER_STYLE.guitar.color,
      flux: inst.guitar.activity,
      times: inst.guitar.accents,
      yRange: [0, 1],
    },
    {
      name: 'vocals',
      label: `vocals · pitch and phrases${inst.vocals.source === 'stereo' ? '' : ' (mono: less reliable)'}`,
      color: LAYER_STYLE.vocals.color,
      flux: inst.vocals.midi,
      times: Float32Array.from(inst.vocals.phrases, (p) => p.start),
      yRange: pitchRange(inst.vocals.midi, 45, 81),
    },
  )
  return rows
}

/** Level panel + level row in the plot: what the generator placed and what the verifier changed. */
function showLevel(g: GeneratedLevel | null): void {
  $<HTMLInputElement>('seed').value = String(seed)
  const log = $('level-log').querySelector('ol')!
  if (!g) {
    $('level-stats').textContent = 'no generated level'
    log.innerHTML = ''
    debugView.setLevel([], [])
    return
  }
  const minWin = Math.min(...g.verify.jumps.map((j) => j.windowSteps))
  const pats: Record<string, number> = {}
  for (const j of g.jumps) pats[j.pattern] = (pats[j.pattern] ?? 0) + 1
  const cueCount: Record<string, number> = {}
  for (const j of g.jumps) if (j.cue) cueCount[j.cue] = (cueCount[j.cue] ?? 0) + 1
  const NAMES: Record<string, string> = { consumed: 'platform spike', pitOrb: 'orb pit', padSpikes: 'pad' }
  $('level-stats').textContent = [
    `${g.jumps.length} jumps (${Object.entries(pats)
      .map(([k, v]) => `${v} ${NAMES[k] ?? k}`)
      .join(', ')})`,
    `shaped by instruments: ${['bass', 'guitar', 'vocals'].map((c) => `${cueCount[c] ?? 0} ${c}`).join(', ')}`,
    `${g.fillers.length} overhang${g.fillers.length === 1 ? '' : 's'}`,
    `${g.shipSpans.length} ship corridor${g.shipSpans.length === 1 ? '' : 's'}`,
    `${g.stats.decorations} lights`,
    `narrowest window ${((minWin / STEP_RATE) * 1000).toFixed(0)} ms`,
    `${g.changes.length} verifier change${g.changes.length === 1 ? '' : 's'}`,
    `built in ${g.stats.ms.toFixed(0)} ms`,
  ].join(' · ')
  log.innerHTML = g.changes.length
    ? g.changes.map((c) => `<li><span class="mono">${formatTime(c.time, 0.1)}</span> ${c.action}: ${c.detail} <span class="muted">(${c.reason})</span></li>`).join('')
    : '<li class="muted">None: every pattern passed as generated.</li>'
  $('level-log').querySelector('summary')!.textContent = `Verifier changes (${g.changes.length})`
  debugView.setLevel(
    g.jumps.map((j) => ({ time: j.time, pattern: j.pattern })),
    g.changes.map((c) => ({ time: c.time, action: c.action })),
  )
}

/** Re-generates the level from the current analysis (current δ settings, current seed). */
async function regenerate(): Promise<void> {
  if (!analysis || !song) return
  const buttons = [$<HTMLButtonElement>('regen'), $<HTMLButtonElement>('reroll')]
  buttons.forEach((b) => (b.disabled = true))
  $('level-stats').textContent = 'building…'
  try {
    song.generated = await generateInWorker(genInputFrom(analysis), { ...DEFAULT_GEN, seed })
    showLevel(song.generated)
    if (song.id) await library?.saveLevel(song.id, analysis, song.generated, seed).catch(() => undefined)
  } catch (err) {
    $('level-stats').textContent = `generation failed: ${err instanceof Error ? err.message : String(err)}`
  } finally {
    buttons.forEach((b) => (b.disabled = false))
  }
}

$('reroll').addEventListener('click', () => {
  seed++
  void regenerate()
})
$('regen').addEventListener('click', () => {
  seed = Math.max(1, Math.floor(Number($<HTMLInputElement>('seed').value) || 1))
  void regenerate()
})

/** Clickable chips, one per section: label, time range, loudness, ★ for chorus candidates. */
function buildSectionList(): void {
  const list = $('sections')
  list.innerHTML = ''
  if (!analysis) return
  for (const sec of analysis.sections.sections) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'section-chip'
    chip.style.setProperty('--sec', sectionColor(sec.label))
    chip.innerHTML = `<strong>${sec.label}${sec.highEnergy ? ' ★' : ''}</strong>
      <span>${formatTime(sec.start)}–${formatTime(sec.end)}</span>
      <span class="muted">${sec.loudnessDb >= 0 ? '+' : ''}${sec.loudnessDb.toFixed(1)} dB · e ${sec.energy.toFixed(2)}</span>`
    chip.title = sec.highEnergy ? 'High-energy section: chorus / ship-mode candidate' : ''
    chip.addEventListener('click', () => void player?.seek(sec.start))
    list.append(chip)
  }
}

function updateClickTracks(): void {
  if (!analysis || !player || !ctx) return
  const audioCtx = ctx
  const tracks = analysis.onsets.bands.map((b) => {
    const style = BAND_STYLE[b.name]!
    return {
      times: b.times,
      enabled: clickEnabled[b.name] ?? false,
      sound: makeClickSound(audioCtx, style.clickHz, style.clickDecay),
    }
  })
  tracks.push({
    times: analysis.beats,
    enabled: clickEnabled.beats ?? true,
    sound: makeClickSound(audioCtx, BEAT_STYLE.clickHz, BEAT_STYLE.clickDecay),
  })
  // Instrument layers. Bass: one tone per note at its own pitch (buffers cached per note number).
  const inst = analysis.instruments
  const toneCache = new Map<number, AudioBuffer>()
  const bassTone = (midi: number) => {
    let b = toneCache.get(midi)
    if (!b) toneCache.set(midi, (b = makeClickSound(audioCtx, 440 * 2 ** ((midi - 69) / 12), LAYER_STYLE.bass.decay)))
    return b
  }
  const bassSounds = inst.bass.notes.map((n) => bassTone(n.midi))
  const silent = makeClickSound(audioCtx, 100, 0.001, 0)
  const layerTracks: { times: Float32Array; enabled: boolean; sound: AudioBuffer; sounds?: AudioBuffer[] }[] = [
    { times: Float32Array.from(inst.bass.notes, (n) => n.start), enabled: clickEnabled.bass ?? false, sound: bassSounds[0] ?? silent, sounds: bassSounds },
    { times: inst.guitar.accents, enabled: clickEnabled.guitar ?? false, sound: makeClickSound(audioCtx, LAYER_STYLE.guitar.clickHz, LAYER_STYLE.guitar.decay) },
    { times: Float32Array.from(inst.vocals.phrases, (p) => p.start), enabled: clickEnabled.vocals ?? false, sound: makeClickSound(audioCtx, LAYER_STYLE.vocals.clickHz, LAYER_STYLE.vocals.decay) },
  ]
  player.setClickTracks([...tracks, ...layerTracks])
}

/** One card per band: click toggle, δ slider (re-picks peaks live), onset count. */
function buildBandControls(): void {
  if (!analysis) return
  const container = $('band-controls')
  container.innerHTML = ''
  analysis.onsets.bands.forEach((band, i) => {
    const spec = params.onset.bands[i]!
    const style = BAND_STYLE[band.name]!
    const card = document.createElement('div')
    card.className = 'band'
    card.style.setProperty('--band', style.color)
    card.innerHTML = `
      <div class="band-head">
        <span class="swatch"></span>
        <strong>${band.name}</strong>
        <span class="muted">${band.loHz}–${band.hiHz} Hz</span>
        <span class="count"></span>
      </div>
      <label class="check"><input type="checkbox" ${clickEnabled[band.name] ? 'checked' : ''} /> clicks</label>
      <label class="delta">δ <output></output>
        <input type="range" min="0.02" max="2" step="0.01" value="${spec.delta}" />
      </label>`
    const count = card.querySelector<HTMLElement>('.count')!
    const out = card.querySelector('output')!
    const slider = card.querySelector<HTMLInputElement>('input[type=range]')!
    const check = card.querySelector<HTMLInputElement>('input[type=checkbox]')!
    const refresh = (b: BandOnsets) => {
      count.textContent = `${b.times.length} onsets`
      out.textContent = spec.delta.toFixed(2)
    }
    refresh(band)

    slider.addEventListener('input', () => {
      if (!analysis) return
      spec.delta = Number(slider.value)
      // Flux doesn't depend on δ, so just re-threshold and re-pick: a few ms, no re-analysis.
      const { onsets } = analysis
      // Same timing correction as the pipeline (percussive bands differ): see bandSpecFor.
      const updated = pickBandOnsets(onsets.bands[i]!.flux, bandSpecFor(params, i), params.onset, onsets.frameDuration)
      onsets.bands[i] = updated
      refresh(updated)
      debugView.updateBands(debugBands())
      updateClickTracks()
    })
    check.addEventListener('change', () => {
      clickEnabled[band.name] = check.checked
      player?.setClickEnabled(i, check.checked)
    })
    container.append(card)
  })

  // Beat card: click toggle only (beats don't depend on any δ).
  const beatIndex = analysis.onsets.bands.length
  const card = document.createElement('div')
  card.className = 'band'
  card.style.setProperty('--band', BEAT_STYLE.color)
  card.innerHTML = `
    <div class="band-head">
      <span class="swatch"></span>
      <strong>beats</strong>
      <span class="muted">${analysis.bpm.toFixed(1)} BPM</span>
      <span class="count">${analysis.beats.length} beats</span>
    </div>
    <label class="check"><input type="checkbox" ${clickEnabled.beats ? 'checked' : ''} /> clicks</label>
    <p class="muted card-note">Dynamic-programming beat tracker over the purple envelope.</p>`
  const check = card.querySelector<HTMLInputElement>('input[type=checkbox]')!
  check.addEventListener('change', () => {
    clickEnabled.beats = check.checked
    player?.setClickEnabled(beatIndex, check.checked)
  })
  container.append(card)

  // Instrument layer cards: a click toggle and what was found (and how reliable it is).
  const inst = analysis.instruments
  const info = {
    bass: `${inst.bass.notes.length} notes`,
    guitar: inst.guitar.source === 'stereo' ? `${inst.guitar.accents.length} accents` : 'mono file: accents unavailable',
    vocals: `${inst.vocals.phrases.length} phrases${inst.vocals.source === 'stereo' ? '' : ' (mono: less reliable)'}`,
  }
  const note = {
    bass: 'Clicks play each detected note at its pitch.',
    guitar: inst.guitar.source === 'stereo' ? `From the stereo side signal (width ${inst.stereoWidth.toFixed(2)}).` : 'Needs a stereo file.',
    vocals: 'Chime at the start of each sung phrase.',
  }
  LAYERS.forEach((name, i) => {
    const idx = beatIndex + 1 + i
    const c = document.createElement('div')
    c.className = 'band'
    c.style.setProperty('--band', LAYER_STYLE[name].color)
    c.innerHTML = `
      <div class="band-head">
        <span class="swatch"></span>
        <strong>${name}</strong>
        <span class="count">${info[name]}</span>
      </div>
      <label class="check"><input type="checkbox" ${clickEnabled[name] ? 'checked' : ''} /> clicks</label>
      <p class="muted card-note">${note[name]}</p>`
    const box = c.querySelector<HTMLInputElement>('input[type=checkbox]')!
    box.addEventListener('change', () => {
      clickEnabled[name] = box.checked
      player?.setClickEnabled(idx, box.checked)
    })
    container.append(c)
  })
  updateClickTracks()
}

function updatePlayButton(): void {
  const btn = $('play')
  const playing = player?.isPlaying ?? false
  btn.textContent = playing ? '❚❚' : '▶'
  btn.setAttribute('aria-label', playing ? 'Pause' : 'Play')
}

async function togglePlay(): Promise<void> {
  if (!player) return
  if (player.isPlaying) player.pause()
  else await player.play()
  updatePlayButton()
}

$('play').addEventListener('click', () => void togglePlay())
$<HTMLInputElement>('music-vol').addEventListener('input', (e) =>
  player?.setMusicVolume(Number((e.target as HTMLInputElement).value)),
)
$<HTMLInputElement>('click-vol').addEventListener('input', (e) =>
  player?.setClickVolume(Number((e.target as HTMLInputElement).value)),
)
$<HTMLInputElement>('offset').addEventListener('input', (e) => {
  const ms = Number((e.target as HTMLInputElement).value)
  $('offset-val').textContent = `${ms} ms`
  if (player) player.userOffset = ms / 1000
})

// Screen switching: D toggles game ⇄ analysis view, Esc goes back to the menu.
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return
  if (e.code === 'KeyD' && analysis && (mode === 'game' || mode === 'debug')) setMode(mode === 'game' ? 'debug' : 'game')
  else if (e.code === 'Escape' && mode !== 'menu') setMode('menu')
})

// Analysis-view transport keys (the game screen handles its own keys).
window.addEventListener('keydown', (e) => {
  if (mode !== 'debug' || !player || (e.target instanceof HTMLInputElement && e.target.type !== 'range')) return
  if (e.code === 'Space') {
    e.preventDefault()
    void togglePlay()
  } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    if (e.target instanceof HTMLInputElement) return // let range sliders use the arrows
    e.preventDefault()
    void player.seek(player.currentTime() + (e.code === 'ArrowLeft' ? -5 : 5))
  }
})

// Render loop: only *reads* the audio clock; it never drives time itself.
function frame(): void {
  if (player && mode === 'debug') {
    const t = player.currentTime()
    debugView.draw(t)
    $('time').textContent = formatTime(Math.max(0, t))
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
