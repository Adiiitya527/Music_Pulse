import './style.css'
import { analyzeInWorker, generateInWorker } from './analysis/client.ts'
import { pickBandOnsets, type BandOnsets } from './analysis/onset.ts'
import { DEFAULT_ANALYSIS, type AnalysisParams, type AnalysisResult } from './analysis/pipeline.ts'
import { decodeFile } from './audio/decode.ts'
import { makeMetronome } from './audio/metronome.ts'
import { makeClickSound, Player } from './audio/playback.ts'
import { TEST_BPM, testLevel } from './game/level.ts'
import { STEP_RATE } from './game/constants.ts'
import { genInputFrom } from './levelgen/events.ts'
import { DEFAULT_GEN, type GeneratedLevel } from './levelgen/generate.ts'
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

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <header class="top">
    <h1>Pulse</h1>
    <span class="tag">Milestone 5a · ship mode</span>
  </header>

  <label class="dropzone" id="dropzone" tabindex="0">
    <input type="file" id="file-input" accept="audio/*" hidden />
    <strong>Drop a song here</strong>
    <span>or click to choose a file · mp3, ogg, flac, wav, m4a</span>
  </label>

  <div id="menu" class="menu">
    <button id="play-test" class="primary" type="button">▶ Play the test level</button>
    <span class="muted">A hand-made level on a 120 BPM metronome. Or drop a song above: Pulse analyses it
      and builds a level on its kicks and snares, proven beatable before you play it.</span>
  </div>

  <div id="progress" hidden></div>
  <p id="error" class="error" hidden></p>

  <section id="game" class="game" hidden></section>

  <section id="debug" hidden>
    <div class="view-switch">
      <span class="muted">Analysis view</span>
      <button id="to-game" class="secondary" type="button">▶ Back to the game (D)</button>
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
`

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const progress = new ProgressBar($('progress'))
const debugView = new DebugView($<HTMLCanvasElement>('plot'), $<HTMLCanvasElement>('overview'))

let ctx: AudioContext | null = null
let player: Player | null = null
let analysis: AnalysisResult | null = null
const params: AnalysisParams = structuredClone(DEFAULT_ANALYSIS)
const clickEnabled: Record<string, boolean> = { low: false, mid: false, high: false, beats: true }
let loading = false
type Mode = 'menu' | 'game' | 'debug'
let mode: Mode = 'menu'
let song: { buffer: AudioBuffer; title: string; generated: GeneratedLevel | null } | null = null
let seed = 1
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
  $('menu').hidden = next !== 'menu'
  $('game').hidden = next !== 'game'
  $('debug').hidden = next !== 'debug'
  $('dropzone').classList.toggle('compact', next !== 'menu')
  // A focused button would also react to Space, which is the jump key.
  ;(document.activeElement as HTMLElement | null)?.blur()
  if (next === 'game' && ctx && song) {
    const level = song.generated?.level ?? testLevel(song.buffer.duration)
    const title = song.generated ? `${song.title} · seed ${seed}` : song.title
    game.start({ ctx, buffer: song.buffer, level, title })
  }
}

$('play-test').addEventListener('click', () => {
  ctx ??= new AudioContext({ latencyHint: 'interactive' })
  const duration = 64
  song = { buffer: makeMetronome(ctx, TEST_BPM, duration), title: `Test level · ${TEST_BPM} BPM metronome`, generated: null }
  analysis = null
  setMode('game')
})
$('to-game').addEventListener('click', () => setMode('game'))

setupDropzone($('dropzone'), $<HTMLInputElement>('file-input'), (file) => void loadFile(file))

async function loadFile(file: File): Promise<void> {
  if (loading) return
  loading = true
  $('error').hidden = true
  player?.pause()
  try {
    // Created on first use. Dropping a file may not count as a user gesture, so the context
    // can start "suspended"; Player.play() resumes it on the Play click.
    ctx ??= new AudioContext({ latencyHint: 'interactive' })
    progress.show(`Decoding ${file.name}`, null)
    const decoded = await decodeFile(file, ctx)
    progress.show('Spectral analysis', 0)
    const { result, generated, genError, elapsedMs } = await analyzeInWorker(
      decoded.mono, // transferred to the worker; don't touch it afterwards
      decoded.sampleRate,
      params,
      { ...DEFAULT_GEN, seed },
      (stage, fraction) => progress.show(stage, fraction),
    )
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

    $('song-name').textContent = file.name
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
      `<span title="${timings}">analysis ${(elapsedMs / 1000).toFixed(2)} s</span>`,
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
    song = { buffer: decoded.buffer, title: file.name, generated }
    showLevel(generated)
    updatePlayButton()
    setMode('game')
  } catch (err) {
    progress.hide()
    const msg = err instanceof Error ? err.message : String(err)
    $('error').textContent = `Couldn't load "${file.name}": ${msg}`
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
  $('level-stats').textContent = [
    `${g.jumps.length} jumps (${Object.entries(pats)
      .map(([k, v]) => `${v} ${k === 'consumed' ? 'platform spike' : k}`)
      .join(', ')})`,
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
  player.setClickTracks(tracks)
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
      const updated = pickBandOnsets(onsets.bands[i]!.flux, spec, params.onset, onsets.frameDuration)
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
