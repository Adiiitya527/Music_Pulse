import './style.css'
import { analyzeInWorker } from './analysis/client.ts'
import { DEFAULT_ONSET, pickBandOnsets, type BandOnsets, type OnsetParams, type OnsetResult } from './analysis/onset.ts'
import { DEFAULT_STFT } from './analysis/stft.ts'
import { decodeFile } from './audio/decode.ts'
import { makeClickSound, Player } from './audio/playback.ts'
import { DebugView, formatTime, type DebugBand } from './ui/debug.ts'
import { setupDropzone } from './ui/dropzone.ts'
import { ProgressBar } from './ui/progress.ts'

/** Per-band presentation: plot colour and the click you hear for that band. */
const BAND_STYLE: Record<string, { color: string; clickHz: number; clickDecay: number }> = {
  low: { color: '#ff6b5e', clickHz: 110, clickDecay: 0.03 },
  mid: { color: '#f5b83d', clickHz: 880, clickDecay: 0.015 },
  high: { color: '#4cc2ff', clickHz: 3500, clickDecay: 0.008 },
}

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <header class="top">
    <h1>Pulse</h1>
    <span class="tag">Milestone 1 · onset debug</span>
  </header>

  <label class="dropzone" id="dropzone" tabindex="0">
    <input type="file" id="file-input" accept="audio/*" hidden />
    <strong>Drop a song here</strong>
    <span>or click to choose a file · mp3, ogg, flac, wav, m4a</span>
  </label>

  <div id="progress" hidden></div>
  <p id="error" class="error" hidden></p>

  <section id="debug" hidden>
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
    <p class="hint">Space: play/pause · ←/→: ±5 s · wheel on plot: zoom · click plot or strip: seek ·
      drop another file to replace</p>
  </section>
`

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const progress = new ProgressBar($('progress'))
const debugView = new DebugView($<HTMLCanvasElement>('plot'), $<HTMLCanvasElement>('overview'))

let ctx: AudioContext | null = null
let player: Player | null = null
let analysis: OnsetResult | null = null
const params: OnsetParams = structuredClone(DEFAULT_ONSET)
const clickEnabled: Record<string, boolean> = { low: true, mid: true, high: true }
let loading = false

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
    progress.show('Onset detection', 0)
    const { onsets, elapsedMs } = await analyzeInWorker(
      decoded.mono, // transferred to the worker; don't touch it afterwards
      decoded.sampleRate,
      DEFAULT_STFT,
      params,
      (stage, fraction) => progress.show(stage, fraction),
    )
    analysis = onsets

    player = new Player(ctx, decoded.buffer)
    player.setMusicVolume(Number($<HTMLInputElement>('music-vol').value))
    player.setClickVolume(Number($<HTMLInputElement>('click-vol').value))
    player.userOffset = Number($<HTMLInputElement>('offset').value) / 1000
    player.onEnded = updatePlayButton

    $('song-name').textContent = file.name
    $('duration').textContent = formatTime(decoded.duration)
    const lat = player.latencyInfo()
    $('stats').innerHTML = [
      `analysis ${(elapsedMs / 1000).toFixed(2)} s`,
      `${decoded.sampleRate} Hz · hop ${((DEFAULT_STFT.hopSize / decoded.sampleRate) * 1000).toFixed(1)} ms`,
      `output latency ${(lat.output * 1000).toFixed(0)} ms (base ${(lat.base * 1000).toFixed(0)} ms)`,
    ]
      .map((s) => `<span>${s}</span>`)
      .join('')

    buildBandControls()
    debugView.setData(debugBands(), onsets.frameDuration, decoded.duration)
    debugView.onSeek = (t) => void player?.seek(t)
    progress.hide()
    $('dropzone').classList.add('compact')
    $('debug').hidden = false
    updatePlayButton()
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
  return analysis.bands.map((b) => ({
    name: b.name,
    label: `${b.name} ${b.loHz}–${b.hiHz} Hz`,
    color: BAND_STYLE[b.name]?.color ?? '#ccc',
    flux: b.flux,
    threshold: b.threshold,
    times: b.times,
  }))
}

function updateClickTracks(): void {
  if (!analysis || !player || !ctx) return
  const audioCtx = ctx
  player.setClickTracks(
    analysis.bands.map((b) => {
      const style = BAND_STYLE[b.name]!
      return {
        times: b.times,
        enabled: clickEnabled[b.name] ?? true,
        sound: makeClickSound(audioCtx, style.clickHz, style.clickDecay),
      }
    }),
  )
}

/** One card per band: click toggle, δ slider (re-picks peaks live), onset count. */
function buildBandControls(): void {
  if (!analysis) return
  const container = $('band-controls')
  container.innerHTML = ''
  analysis.bands.forEach((band, i) => {
    const spec = params.bands[i]!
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
      const updated = pickBandOnsets(analysis.bands[i]!.flux, spec, params, analysis.frameDuration)
      analysis.bands[i] = updated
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

window.addEventListener('keydown', (e) => {
  if (!player || (e.target instanceof HTMLInputElement && e.target.type !== 'range')) return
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
  if (player && !$('debug').hidden) {
    const t = player.currentTime()
    debugView.draw(t)
    $('time').textContent = formatTime(Math.max(0, t))
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
