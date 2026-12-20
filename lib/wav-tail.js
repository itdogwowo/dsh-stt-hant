/**
 * Give the recognizer a little silence after the last syllable.
 *
 * A remote push-to-talk clip ends the moment the button is released, so the
 * WAV usually has no trailing silence. Silero VAD then closes its last segment
 * at the final speech frame and the decoder loses the tail of the last word:
 * replaying the 2026-12-18 clips, "做什麼" came out as "做什" and a 0.6 s
 * "了" as "鳥". Appending 0.05 s of silence made both decode correctly again
 * and left 16 of the 20 local clips textually unchanged (the rest differed
 * only in punctuation or a pronunciation choice).
 *
 * Only the copy passed to the recognizer is padded; the stored WAV is intact.
 *
 * @param {Uint8Array} audio - input bytes.
 * @param {number} [seconds] - seconds of silence to append.
 * @returns {Uint8Array} a new buffer, or the same input when it is not a
 *   canonical 16-bit PCM WAV whose data chunk is the last thing in the file.
 */
export function padWaveTail(audio, seconds = 0.05) {
  if (!(audio instanceof Uint8Array) || audio.byteLength < 44) return audio
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
  const tag = (offset) => String.fromCharCode(
    view.getUint8(offset), view.getUint8(offset + 1),
    view.getUint8(offset + 2), view.getUint8(offset + 3),
  )
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return audio
  let offset = 12
  let fmt = null
  let dataOffset = -1
  let dataSize = 0
  while (offset + 8 <= audio.byteLength) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: view.getUint16(offset + 8, true),
        channels: view.getUint16(offset + 10, true),
        sampleRate: view.getUint32(offset + 12, true),
        bits: view.getUint16(offset + 22, true),
      }
    }
    if (id === 'data') { dataOffset = offset + 8; dataSize = size; break }
    offset += 8 + size + (size % 2)
  }
  if (fmt === null || dataOffset < 0) return audio
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1 || fmt.sampleRate < 1) return audio
  // We only append; that is valid WAV only when the data chunk is the end.
  if (dataOffset + dataSize !== audio.byteLength) return audio
  const extra = Math.round(seconds * fmt.sampleRate) * fmt.channels * 2
  if (!(extra > 0)) return audio
  const out = new Uint8Array(audio.byteLength + extra)
  out.set(audio)
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength)
  outView.setUint32(4, out.byteLength - 8, true)
  outView.setUint32(dataOffset - 4, dataSize + extra, true)
  return out
}
