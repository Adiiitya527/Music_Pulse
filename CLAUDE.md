# Pulse — project guide for Claude Code

## What we're building
**Pulse** is a browser rhythm-platformer in the spirit of Geometry Dash. The player drops in
any audio file (mostly **rock**: distorted guitars, loud drums), the game analyses it, and it
generates a level synced to the music: obstacles on drum hits, visuals pulsing with the bass,
game-mode changes at section boundaries (verse → chorus). Every generated level must be
**provably beatable**.

The point of the project is technical depth. The interesting parts (FFT, onset detection,
tempo/beat tracking, deterministic physics, the level generator) are written **from scratch**.

## Hard constraints (do not break these without asking me)
- **Stack:** Vite + TypeScript (`strict: true`), plain HTML Canvas 2D for rendering, Web Audio API
  for decoding/playback, Vitest for tests.
- **No runtime dependencies.** No game engines (Phaser, Pixi, etc.), no audio-analysis libraries
  (Meyda, Essentia, aubio, etc.), no FFT packages. Dev dependencies are fine. Ask before adding any package.
- **Target hardware:** thin laptop with Intel Core Ultra 5 228V + Arc 130V integrated GPU.
  The game must hold a steady 60 fps there. Analysis of a 5-minute song must take under ~5 s, with a
  progress bar, and must run in a **Web Worker** so the UI never freezes.
- **Determinism:** the physics uses a fixed timestep (240 Hz), with rendering interpolated between
  steps. The same song and the same inputs must always give the same result. The level generator
  must reuse the **exact same physics code** as the game.
- **Audio is the master clock.** Game time comes from `AudioContext.currentTime` (corrected
  for `outputLatency`/`baseLatency`), never from `requestAnimationFrame` deltas. Physics steps catch up to the audio
  clock each frame, so the game can't drift out of sync.
- **Never commit audio files** (they're copyrighted). `*.mp3`, `*.wav`, `*.flac`, `*.ogg` stay in `.gitignore`.
  Put test songs in `/music` (gitignored).

## Architecture (suggested; propose changes if you see a better split)
```
src/
  audio/      decode.ts (file → mono Float32Array + sampleRate), playback.ts (clock, latency)
  analysis/   fft.ts (iterative radix-2 Cooley-Tukey), stft.ts (Hann window, hop size),
              onset.ts, tempo.ts, beats.ts, sections.ts, worker.ts
  levelgen/   generate.ts (song analysis → obstacle list), verify.ts (beatability check)
  game/       physics.ts, player.ts (modes: cube, ship), collision.ts, level.ts, loop.ts
  render/     renderer.ts, effects.ts (beat-reactive pulses, particles, camera shake)
  ui/         dropzone.ts, progress.ts, debug.ts (analysis plots overlay)
tests/        mirrors src/
```

## The analysis pipeline (the core of the project)
1. **Decode:** mix down to mono and keep the native sample rate.
2. **STFT:** frame size 2048, hop 512 (~11.6 ms at 44.1 kHz), Hann window. Our own FFT,
   checked against a naive O(N²) DFT in tests (max error < 1e-6 relative).
3. **Onset detection:** use **multi-band spectral flux**, because a single band fails on rock:
   distorted guitars smear energy across the whole spectrum and drown out the drums.
   - Bands, roughly: low 40–150 Hz (kick), mid 150–2500 Hz (snare body, guitar attacks),
     high 5–12 kHz (snare crack, hats, cymbals). Tune these against real songs.
   - Log-compress the magnitudes (`log(1 + γ·|X|)`), take the half-wave-rectified frame-to-frame
     difference for each band, and normalise each band.
   - Peak-pick with an **adaptive threshold** (local median plus a margin), a minimum gap between
     onsets, and local-maximum checks. Keep the per-band onsets separate, since the level generator
     uses them differently.
4. **Tempo:** autocorrelation of the onset-strength envelope, with a log-Gaussian prior centred
   around ~120 BPM. Rock is typically 90–180 BPM; handle half/double-tempo errors explicitly.
5. **Beat tracking:** dynamic programming (Ellis 2007 style): beats that line up with strong
   onsets and stay spaced near the tempo period.
6. **Sections:** a novelty curve from a self-similarity matrix of coarse features (band energies over
   ~1 s windows), or plain energy changes as a fallback. These mark section boundaries; high-energy sections
   (choruses) become candidates for switching to ship mode.

## Level generation rules
- The player auto-runs at a constant horizontal speed, so **time maps directly to x position**.
- Kick/snare onsets on or near beats → obstacles (spikes, blocks). Weaker onsets → decoration only.
- Density scales with section energy. Choruses get the hardest parts or a mode switch.
- **Verifier:** for every obstacle, simulate the reachable states with the real physics
  (jump/no-jump at each decision point; prune with a coarse state grid). If any segment is unbeatable,
  move or remove obstacles and re-verify. A level is only shown once it passes. Log what was changed.
- Same song + same seed → same level.

## Verification habits
- **Test with synthetic signals first:** a generated click track at a known BPM must return the right
  tempo (±1 BPM) and onsets within ±1 hop. Also test with a sine-plus-noise signal, where there
  should be no false onsets.
- **Check by ear:** the debug mode plays the song with clicks overlaid on the detected onsets and beats.
  Build this early, because it's the fastest way to judge detection quality by listening.
- **Debug overlay:** draw the onset-strength curves for each band, the thresholds, picked peaks, beats
  and section boundaries over the song timeline.
- Physics tests: jump arc height and duration are exact and repeatable; replaying recorded inputs gives
  an identical outcome.

## Milestones (each one ends playable or testable)
1. **Foundations:** project tooling, file drop, decoding, FFT + STFT with tests, multi-band onset
   detection in a worker, debug plot, click-overlay playback. *Done when the clicks land on the
   drums of a real rock song when I listen.*
2. **Rhythm:** tempo + beat tracking + sections, with synthetic tests passing and beats/sections
   shown in the debug overlay.
3. **Game core:** fixed-timestep physics, cube mode (jump, gravity, spikes/blocks), audio-clock-driven
   loop, collision, death/restart, and a hand-written test level.
4. **Generator:** analysis → level, the beatability verifier, and seeded determinism.
5. **Feel & visuals:** ship mode on choruses, beat-reactive background and glow (cheap tricks like
   additive blending, no heavy blur), particles, camera shake on kicks, attempt counter, progress bar.
   **Song library:** songs the player has dropped in are remembered in the browser (IndexedDB: the file
   plus its cached analysis, keyed by a content hash), so replays start instantly with no re-analysis.
   Show each song's BPM, length and best attempt. Standard browser APIs only.
   (Streaming services like Spotify/Apple Music are not an option: their web SDKs play DRM-protected
   audio the page can't read, so there are no samples to analyse.)
6. **Ship it:** GitHub Pages deploy via Actions, and a README with analysis plots and an explanation of
   the techniques.

## How I want you to work
- **Plan first** at the start of each milestone: list files, approach and risks, then wait for my go-ahead.
- Work in small steps. Run `npm run typecheck` and `npm test` before saying anything is done.
- **Explain every change you make** and why, especially in the DSP code. I want to understand
  the maths, not just get working code.
- One commit per logical step, with conventional commit messages (`feat:`, `fix:`, `test:`).
- When something can only be judged by playing or listening, say so and tell me exactly what
  to check.
- If a constraint above seems wrong, argue with me instead of quietly working around it.
