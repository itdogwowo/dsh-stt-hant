import { test } from 'node:test'
import assert from 'node:assert/strict'
import { padWaveTail } from '../lib/wav-tail.js'

/** One canonical 16 kHz mono PCM16 WAV, the shape the remote mic helper writes. */
function wave(samples = 800) {
  const data = samples * 2
  const buf = Buffer.alloc(44 + data)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + data, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(data, 40)
  return buf
}

test('appending silence repairs both WAV lengths without touching the original', () => {
  const input = wave(800)
  const before = Buffer.from(input)
  const out = padWaveTail(input)

  assert.equal(out.byteLength, input.byteLength + 1600, '50 ms at 16 kHz mono PCM16')
  assert.deepEqual(input, before, 'the stored recording is left intact')
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  assert.equal(view.getUint32(4, true), out.byteLength - 8, 'RIFF size')
  assert.equal(view.getUint32(40, true), 1600 + 1600, 'data chunk size')
  assert.equal(view.getUint16(22, true), 1, 'still mono')
  assert.equal(view.getUint32(24, true), 16000, 'still 16 kHz')
  assert.ok(out.subarray(out.length - 1600).every((byte) => byte === 0), 'a zero-filled tail')
})

test('a non-canonical WAV is returned as-is', () => {
  const bad = Buffer.from('not a wav')
  assert.equal(padWaveTail(bad), bad)
  const trailing = wave(100)
  const withExtraChunk = Buffer.concat([trailing, Buffer.from('JUNK')])
  assert.equal(padWaveTail(withExtraChunk), withExtraChunk, 'data must be the last chunk to append safely')
})
