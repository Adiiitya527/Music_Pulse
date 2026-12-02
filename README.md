# Pulse

**A browser rhythm-platformer that builds its levels from your music.** Drop in a song (rock works best: distorted guitars, loud drums) and Pulse listens to it, finds the beat, the kicks and snares and the verse/chorus structure, and generates a level you play to that song. Obstacles land on the drums, the visuals pulse with the beat, choruses can turn into ship-flying corridors, and **every level is proven beatable before you see it**.

**▶ Play it: [adiiitya527.github.io/Music_Pulse](https://adiiitya527.github.io/Music_Pulse/)** (desktop browser; your audio never leaves your machine)

<p align="center">
  <img src="docs/img/game-cube.png" alt="Cube mode: the cube mid-jump over a spike, with landing dust and beat-pulsing outlines" width="49%">
  <img src="docs/img/game-ship.png" alt="Ship mode: the ship flying through a gap between floor and ceiling pillars, trailing exhaust" width="49%">
</p>

Everything that matters is written from scratch in TypeScript, with no runtime dependencies: the FFT, onset detection, tempo and beat tracking, section detection, the deterministic physics, the level generator and the beatability verifier. The only things borrowed from the platform are the browser's audio decoder, Canvas 2D and IndexedDB.

## Playing

- **Space / ↑ / W / click / tap** to jump. Hold to keep jumping, or to fly in a ship.
- **A** autoplay (watch the intended line) · **H** hitboxes · **M** reduced motion · **Q** quality · **D** analysis view · **Esc** menu.
- **Checkpoints** (on by default, **C** to toggle): a crash respawns you at the last checkpoint you reached, with a one-second musical run-up. They sit in obstacle-free stretches where the verifier has proven the rest of the level beatable from that exact spot. Only full runs from the start count toward your best %.
- Songs you play are kept in a local **library** (in your browser's IndexedDB): replays skip the analysis and remember your best progress per level. You can **re-roll** a song's level with a new seed from the analysis view.

## Running it locally

```sh
npm install
npm run dev        # http://localhost:5173
npm test           # 163 tests: DSP, physics, verifier, generator, checkpoints, library
npm run typecheck
npm run build      # static site in dist/
npm run plots      # regenerate the figures below (docs/img/*.svg)
```

Requires Node 22.12+ (developed on Node 26). Audio files are never committed (see `.gitignore`); put test songs in `music/`.

---

## How it works

```
audio file ─▶ decode (Web Audio) ─▶ mono samples
   └─▶ [Web Worker]  STFT ─▶ multi-band spectral flux ─▶ onsets (kick / snare / hats)
                                    └─▶ onset envelope ─▶ tempo ─▶ beats ─▶ sections
                     beats + onsets + sections ─▶ level generator ⇄ verifier (game physics) ─▶ level
   └─▶ game: audio clock ─▶ fixed 240 Hz physics ─▶ Canvas 2D
```

Analysis and level generation run in a Web Worker, so the page never freezes. A 5-minute song takes about **2–5 s** in total on the development laptop (roughly half analysis, half building and verifying the level), with a progress bar.

### 1. Spectrum: FFT and STFT

An iterative radix-2 Cooley–Tukey FFT: a bit-reversal permutation, then log₂N butterfly stages combining `X[k] = E[k] + Wᵏ·O[k]` and `X[k+N/2] = E[k] − Wᵏ·O[k]`, with twiddle factors precomputed. Because audio is real, a **real-input FFT** packs N real samples into an N/2-point complex FFT (`z[m] = x[2m] + i·x[2m+1]`) and untangles the even and odd spectra using conjugate symmetry: half the work. Tests check it against an O(N²) DFT (relative error < 1e-6) and against the complex FFT (< 1e-12).

The STFT uses 2048-sample Hann windows with a hop of 512 (≈ 11 ms), frames centred on `t·hop` so frame times need no correction, and magnitudes scaled so a full-scale sine reads 1.0.

### 2. Onsets: multi-band spectral flux

One spectral-flux curve fails on rock: distorted guitars spread energy over the whole spectrum and bury the drums. So the flux is computed in **three bands** where each drum dominates (low 40–150 Hz for the kick, mid 150–2500 Hz for the snare body, high 5–12 kHz for snare crack and hats):

- **Log compression**, `L = log(1 + γ|X|)`, makes flux depend on *ratios* of magnitude, so a loud guitar's wobble doesn't outweigh a quieter snare's attack. The song is first scaled to a fixed RMS level and γ is chosen so quiet verses still sit in the logarithmic regime. (An earlier γ lost the snares in quiet verses entirely; a regression test now guards it.)
- **Flux** = the mean over the band's bins of the positive frame-to-frame increase.
- **Peak picking**: a local maximum, above an adaptive threshold (moving median + δ), at least 50 ms after the previous onset; sub-frame timing by parabolic interpolation, then a per-band offset calibrated on synthetic clicks (mean timing error under 1 ms).

![Multi-band onset detection](docs/img/onsets.svg)

### 3. Tempo: autocorrelation with a prior

The three bands are combined into one **onset envelope**. Its autocorrelation (computed with the FFT: `r = IFFT(|FFT(x)|²)`, zero-padded so the circular result equals the linear one) peaks at the beat period and its multiples. Each candidate tempo gets a **harmonic score**, the mean of r at 1, 2, 3 and 4 periods, which pins the period down about 4× more finely than one lag alone. A **log-Gaussian prior** centred on 120 BPM breaks the tie between octaves.

Half/double-tempo errors are handled explicitly. Drum patterns bias the score toward the *slower* octave (kick-to-kick correlates better than kick-to-snare), so the faster octave is preferred when its score is at least 85% of the winner's and stays in the rock range of 90–180 BPM. That threshold was measured on synthetic loops, not guessed.

![Tempo from autocorrelation](docs/img/tempo.svg)

### 4. Beats: dynamic programming

Beat tracking follows Ellis (2007): choose beat times that land on strong onsets *and* stay close to the tempo period, by maximising

`Σ O(bᵢ) − α · Σ (log((bᵢ − bᵢ₋₁) / P))²`

with dynamic programming over the envelope. In a drum break the cheapest path just keeps stepping at the period, so beats continue through gaps. The final BPM is a least-squares fit over all tracked beats (±0.05 BPM on the synthetic tests).

![Beat tracking](docs/img/beats.svg)

### 5. Sections: self-similarity and novelty

For each beat, a feature vector of 8 log-spaced band energies plus onset strength (z-scored, smoothed over a bar). The **self-similarity matrix** of those vectors shows sections as blocks on the diagonal and repeats as off-diagonal blocks. A Gaussian-tapered **checkerboard kernel** slid along the diagonal (Foote 2000) gives a novelty curve that peaks at boundaries. Sections that sound alike share a letter; loud ones (★) become chorus and ship-mode candidates.

![Section detection](docs/img/sections.svg)

### 6. Deterministic physics on the audio clock

- **Fixed 240 Hz steps**, with rendering interpolated between them. `x` is always `step × Δx`, never accumulated, so it never drifts.
- **Exact arithmetic by design.** Gravity is 3/2048 blocks/step² and the jump velocity is `g(N+1)/2`, so every height in a jump is a whole multiple of 1/2048, which floating point represents exactly. The jump lands on `y = 0` exactly, after exactly 107 steps, and replays are bit-identical. The ship uses dyadic constants too.
- **Audio is the master clock.** Each frame reads the song position you are *hearing* (`AudioContext.getOutputTimestamp`, which includes output latency) and runs physics up to it. Key presses are placed at the physics step when they happened, using the event's own timestamp. Tests show identical outcomes at 30, 60 and 144 Hz and with random frame stalls.

![The jump arc](docs/img/jump.svg)

### 7. Levels: generator and verifier

**Generating.** Drum hits are snapped to the beat grid (beats and half-beats). A subset becomes **jump moments**: strong hits first, never closer than a jump allows, denser in loud sections. Each gets a pattern (spike, double spike, platform…) placed so that **jumping on the hit clears it**: you jump on the kick. Up to three choruses become **ship corridors** whose gaps sit low on kicks and high on snares. Weaker hits become ground lights. A seeded PRNG makes it deterministic: same song + same seed, same level.

**Verifying.** A level is shown only once it's proven beatable, using the game's own `step()`:

- **Cube:** the only real decision is "jump now?" while on the ground, so the verifier searches over grounded states keyed by (step, height), with walk and jump edges simulated by the real physics. A backward pass marks which states can still reach the finish.
- **Fairness:** for each required jump, the **timing window** is how many 1/240 s ticks of takeoff work with the rest of the level still beatable. It must be at least **60 ms**, and it matches brute force exactly.
- **Ship:** continuous flight would explode the search, so decisions are made every 50 ms and states are limited by a coarse grid. The first version *merged* nearby states into one representative, and the generator's replay check caught it producing "solutions" that crash. Merging substitutes a different state, which isn't sound. The fix keeps only exactly-equal merges and *prunes* the rest, so every path in the graph is real physics and "beatable" is a proof again.
- **Speed:** the level is split into independent segments at long obstacle-free stretches (where every surviving path must be back on the ground), so repairs only re-check their own segment. The combined solution is then replayed through `simulate()` over the whole level as an end-to-end check.
- **Repair:** when something fails, the generator downgrades the pattern at fault, moves it half a beat, or removes it, and logs every change in the analysis view.

![Timing windows vs brute force](docs/img/windows.svg)

### 8. Feel and visuals

Effects are pure functions of song time and the analysis (exponential envelopes on beats and kicks, a section-tinted sky, glow, camera shake from a hash of the kick index), so they can't affect gameplay. Particles live in a fixed typed-array pool, so there are no garbage-collection stutters. Glow is a second additive stroke rather than `shadowBlur`, the canvas resolution is capped, and quality drops automatically if the frame rate does, to hold 60 fps on integrated GPUs. The OS "reduce motion" setting turns off shake and halves the pulses.

## Testing

163 tests, synthetic signals first: click tracks and drum loops at known tempos (tempo within ±1 BPM, onsets and beats within one hop), sine-plus-noise (no false onsets), quiet-verse/loud-chorus songs (sections within ±1 s), FFT against the DFT, physics exactness bit for bit, replay determinism across frame rates, the verifier against brute force (soundness and completeness on random levels, including ship corridors), generator determinism, and the library logic. Gameplay, feel and detection quality on real songs are judged by playing and listening; the analysis view (D) plays clicks on the detected onsets and beats for exactly that.

## Known limitations

- **One global tempo:** songs that change tempo partway aren't followed. The beat tracker handles drift, not jumps.
- **Kicks under a sustained bass note** at the same pitch can be masked in the low band.
- **Half/double tempo** is inherently ambiguous for some songs (half-time choruses, very fast punk). The analysis view shows the alternatives.
- **Fast songs (over 160 BPM)** give sparser cube sections, because a jump physically lasts 0.45 s.
- **Timing figures** above come from one laptop and vary between runs; slower machines take longer (the UI stays responsive either way).

## License

[MIT](LICENSE)
