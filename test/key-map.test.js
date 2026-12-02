import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  describeRawKey,
  mapRawKey,
  mapVirtualKey,
  pollVirtualKeyFor,
  rawKeyCode,
  rawKeyName,
  virtualKeyFor,
} from '../lib/key-map.js'

test('a bare right Ctrl — the Xiaomi remote’s voice button — maps to the browser’s own names', () => {
  const mapped = mapRawKey({ vk: 0x11, scan: 0x1d, e0: true, shift: false, ctrl: true })
  assert.deepEqual(mapped, { key: 'Control', code: 'ControlRight' })
})

test('left and right Ctrl stay distinct, because the page distinguishes them by code', () => {
  assert.equal(rawKeyCode({ scan: 0x1d, e0: false }), 'ControlLeft')
  assert.equal(rawKeyCode({ scan: 0x1d, e0: true }), 'ControlRight')
  // Both report the same virtual key, so `key` alone cannot tell them apart.
  assert.equal(rawKeyName({ vk: 0x11 }), 'Control')
})

test('function keys, arrows and numpad keys keep their browser codes', () => {
  assert.deepEqual(mapRawKey({ vk: 0x78, scan: 0x43 }), { key: 'F9', code: 'F9' })
  assert.deepEqual(mapRawKey({ vk: 0x7b, scan: 0x58 }), { key: 'F12', code: 'F12' })
  assert.deepEqual(mapRawKey({ vk: 0x26, scan: 0x48, e0: true }), { key: 'ArrowUp', code: 'ArrowUp' })
  assert.deepEqual(mapRawKey({ vk: 0x2e, scan: 0x53, e0: true }), { key: 'Delete', code: 'Delete' })
  assert.deepEqual(mapRawKey({ vk: 0x0d, scan: 0x1c, e0: true }), { key: 'Enter', code: 'NumpadEnter' })
  assert.deepEqual(mapRawKey({ vk: 0x0d, scan: 0x1c }), { key: 'Enter', code: 'Enter' })
})

test('letters and digits follow the shift state, exactly like event.key', () => {
  assert.deepEqual(mapRawKey({ vk: 0x41, scan: 0x1e, shift: false }), { key: 'a', code: 'KeyA' })
  assert.deepEqual(mapRawKey({ vk: 0x41, scan: 0x1e, shift: true }), { key: 'A', code: 'KeyA' })
  assert.deepEqual(mapRawKey({ vk: 0x31, scan: 0x02 }), { key: '1', code: 'Digit1' })
  assert.deepEqual(mapRawKey({ vk: 0x31, scan: 0x02, shift: true }), { key: '!', code: 'Digit1' })
  // Numpad digits do not turn into symbols when Shift is held.
  assert.deepEqual(mapRawKey({ vk: 0x61, scan: 0x4f, shift: true }), { key: '1', code: 'Numpad1' })
})

test('an unknown key is reported as unknown instead of being guessed', () => {
  assert.equal(mapRawKey({ vk: 0x00, scan: 0x00 }), null)
  assert.equal(mapRawKey({ vk: 0xff, scan: 0x99 }), null)
  assert.equal(rawKeyCode({ scan: 0x99 }), null)
  assert.equal(rawKeyName({ vk: 0xfe }), null)
  assert.equal(mapRawKey(null), null)
})

test('the diagnostics line names the raw fields', () => {
  const text = describeRawKey({ vk: 0x11, scan: 0x1d, e0: true, ctrl: true })
  assert.match(text, /vk=0x11/)
  assert.match(text, /scan=0x1d/)
  assert.match(text, /E0/)
  assert.equal(describeRawKey(null), '—')
})

test('a stored binding turns into the virtual key Windows can register', () => {
  assert.equal(virtualKeyFor({ key: 'F9', code: 'F9' }), 0x78)
  assert.equal(virtualKeyFor({ key: 'F12', code: 'F12' }), 0x7b)
  assert.equal(virtualKeyFor({ key: 'a', code: 'KeyA' }), 0x41)
  assert.equal(virtualKeyFor({ key: '1', code: 'Digit1' }), 0x31)
  assert.equal(virtualKeyFor({ key: '1', code: 'Numpad1' }), 0x61)
  assert.equal(virtualKeyFor({ key: 'ArrowUp', code: 'ArrowUp' }), 0x26)
  assert.equal(virtualKeyFor({ key: ' ', code: 'Space' }), 0x20)
})

test('a lone modifier cannot be a hotkey, and is refused instead of guessed', () => {
  assert.equal(virtualKeyFor({ key: 'Control', code: 'ControlRight' }), null)
  assert.equal(virtualKeyFor({ key: 'Shift', code: 'ShiftLeft' }), null)
  assert.equal(virtualKeyFor(null), null)
  assert.equal(virtualKeyFor({}), null)
})

test('a lone modifier is watched by its own virtual key, side included', () => {
  assert.equal(pollVirtualKeyFor({ key: 'Control', code: 'ControlRight' }), 0xa3)
  assert.equal(pollVirtualKeyFor({ key: 'Control', code: 'ControlLeft' }), 0xa2)
  assert.equal(pollVirtualKeyFor({ key: 'Shift', code: 'ShiftRight' }), 0xa1)
  assert.equal(pollVirtualKeyFor({ key: 'Alt', code: 'AltRight' }), 0xa5)
  assert.equal(pollVirtualKeyFor({ key: 'Meta', code: 'MetaRight' }), 0x5c)
  // A binding stored with only `key` still has to resolve to one side.
  assert.equal(pollVirtualKeyFor({ key: 'Control' }), 0xa2)
  // Anything that is already a hotkey is not watched.
  assert.equal(pollVirtualKeyFor({ key: 'F9', code: 'F9' }), null)
  assert.equal(pollVirtualKeyFor(null), null)
})

test('a watched key comes back named by side, so the release matches the binding', () => {
  assert.deepEqual(mapVirtualKey(0xa3), { key: 'Control', code: 'ControlRight' })
  assert.deepEqual(mapVirtualKey(0xa2), { key: 'Control', code: 'ControlLeft' })
  assert.deepEqual(mapVirtualKey(0xa0), { key: 'Shift', code: 'ShiftLeft' })
  assert.deepEqual(mapVirtualKey(0xa5), { key: 'Alt', code: 'AltRight' })
  assert.deepEqual(mapVirtualKey(0x5c), { key: 'Meta', code: 'MetaRight' })
})

test('a hotkey notification names the same key the page would have seen', () => {
  assert.deepEqual(mapVirtualKey(0x78), { key: 'F9', code: 'F9' })
  assert.deepEqual(mapVirtualKey(0x41), { key: 'a', code: 'KeyA' })
  assert.deepEqual(mapVirtualKey(0x31), { key: '1', code: 'Digit1' })
  assert.deepEqual(mapVirtualKey(0x61), { key: '1', code: 'Numpad1' })
  assert.deepEqual(mapVirtualKey(0x26), { key: 'ArrowUp', code: 'ArrowUp' })
  assert.deepEqual(mapVirtualKey(0x20), { key: ' ', code: 'Space' })
  assert.equal(mapVirtualKey(0x00), null)
})
