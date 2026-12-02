/**
 * SHA-256 of a file's bytes, as hex. Identifies a song by its content, so the library recognises
 * it again even if it's renamed or dropped from a different folder. Uses the browser's built-in
 * crypto.subtle (fast, native; available on localhost and https pages such as GitHub Pages).
 */
export async function sha256Hex(data: ArrayBuffer | ArrayBufferView): Promise<string> {
  const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data)
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
