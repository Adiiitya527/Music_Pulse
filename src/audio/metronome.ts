/**
 * A synthesised click track, so the test level can be played with no song file at all (and
 * nothing copyrighted is involved). Accented click on beat 1 of each bar, a soft hi-hat-ish tick
 * on the off-beats, and a low pulse under every beat so it feels like something to jump to.
 */
export function makeMetronome(ctx: BaseAudioContext, bpm: number, durationSec: number): AudioBuffer {
  const sr = ctx.sampleRate
  const buf = ctx.createBuffer(1, Math.ceil(durationSec * sr), sr)
  const data = buf.getChannelData(0)
  const beat = 60 / bpm
  let seed = 12345
  const noise = () => {
    seed = (seed * 1103515245 + 12345) >>> 0
    return seed / 2147483648 - 1
  }
  const add = (t0: number, len: number, fn: (s: number) => number) => {
    const start = Math.round(t0 * sr)
    for (let i = 0; i < len * sr && start + i < data.length; i++) data[start + i] += fn(i / sr)
  }

  for (let i = 0; i * beat < durationSec; i++) {
    const t = i * beat
    const accent = i % 4 === 0
    // Click: decaying sine, higher and louder on the downbeat.
    add(t, 0.06, (s) => (accent ? 0.5 : 0.3) * Math.exp(-s / 0.012) * Math.sin(2 * Math.PI * (accent ? 1760 : 1320) * s))
    // Low pulse (a soft kick).
    add(t, 0.25, (s) => 0.45 * Math.exp(-s / 0.07) * Math.sin(2 * Math.PI * (55 + 60 * Math.exp(-s / 0.02)) * s))
    // Off-beat tick.
    add(t + beat / 2, 0.04, (s) => 0.08 * Math.exp(-s / 0.008) * noise())
  }
  return buf
}
