export interface DecodedAudio {
  /** The original (possibly stereo) buffer, used for playback. */
  buffer: AudioBuffer
  /** Mono mix-down used for analysis: the mid signal (L+R)/2. */
  mono: Float32Array
  /**
   * The side signal (L−R)/2: what differs between the speakers. Centred sounds (vocals, bass,
   * kick, snare) cancel out of it, so it mostly holds wide-panned guitars. null for mono files.
   */
  side: Float32Array | null
  sampleRate: number
  duration: number
}

/**
 * Decodes any format the browser supports (mp3, ogg, flac, wav, m4a…).
 *
 * Sample rate: decodeAudioData always resamples to the AudioContext's rate (usually 48 kHz on
 * Windows), and there is no way to ask it for the file's native rate. That's fine: the
 * analysis takes the sample rate as a parameter, and analysing at the playback rate means
 * the analysis and the audio clock share exactly the same timebase.
 */
export async function decodeFile(file: Blob, ctx: BaseAudioContext): Promise<DecodedAudio> {
  return decodeBytes(await file.arrayBuffer(), ctx)
}

/**
 * Same, from raw bytes. Note: decodeAudioData takes ownership of (detaches) the buffer, so hash
 * or copy the bytes first if you still need them.
 */
export async function decodeBytes(bytes: ArrayBuffer, ctx: BaseAudioContext): Promise<DecodedAudio> {
  const buffer = await ctx.decodeAudioData(bytes)
  return { buffer, mono: mixToMono(buffer), side: sideSignal(buffer), sampleRate: buffer.sampleRate, duration: buffer.duration }
}

/** (L − R) / 2 from the first two channels, or null for a mono file. */
export function sideSignal(buffer: AudioBuffer): Float32Array | null {
  if (buffer.numberOfChannels < 2) return null
  const l = buffer.getChannelData(0)
  const r = buffer.getChannelData(1)
  const out = new Float32Array(buffer.length)
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * (l[i]! - r[i]!)
  return out
}

/** Average of all channels. (Out-of-phase stereo content cancels, which is rare in mastered rock.) */
export function mixToMono(buffer: AudioBuffer): Float32Array {
  const n = buffer.length
  const channels = buffer.numberOfChannels
  const out = new Float32Array(n)
  if (channels === 1) {
    buffer.copyFromChannel(out, 0)
    return out
  }
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < n; i++) out[i] += data[i]
  }
  const scale = 1 / channels
  for (let i = 0; i < n; i++) out[i] *= scale
  return out
}
