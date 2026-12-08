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

test('the remote’s extra buttons — TV and menu — can be global recording keys too', () => {
  // The key test recorded the remote's TV button as Backquote (key "`") and its
  // menu button as ContextMenu; both are ordinary Windows keys, so both can be
  // registered as a hotkey instead of being refused.
  assert.equal(virtualKeyFor({ key: '`', code: 'Backquote' }), 0xc0)
  assert.equal(virtualKeyFor({ key: 'ContextMenu', code: 'ContextMenu' }), 0x5d)
  // A hotkey notification has to name the same thing the page would have seen,
  // or the binding would never match the event.
  assert.deepEqual(mapVirtualKey(0xc0), { key: '`', code: 'Backquote' })
  assert.deepEqual(mapVirtualKey(0x5d), { key: 'ContextMenu', code: 'ContextMenu' })
})

test('keys the OS keeps for itself are watched by their virtual key', () => {
  // Windows swallows these before any window sees a keydown, so the page can
  // never learn them; the helper asks the OS about the one key instead.
  assert.equal(pollVirtualKeyFor({ key: 'AudioVolumeUp', code: 'AudioVolumeUp' }), 0xaf)
  assert.equal(pollVirtualKeyFor({ key: 'AudioVolumeDown', code: 'AudioVolumeDown' }), 0xae)
  assert.equal(pollVirtualKeyFor({ key: 'AudioVolumeMute', code: 'AudioVolumeMute' }), 0xad)
  assert.equal(pollVirtualKeyFor({ key: 'BrowserBack', code: 'BrowserBack' }), 0xa6)
  // They are not hotkeys: RegisterHotKey cannot take a media key.
  assert.equal(virtualKeyFor({ key: 'AudioVolumeUp', code: 'AudioVolumeUp' }), null)
  // A watched key event comes back named so the stored binding matches it.
  assert.deepEqual(mapVirtualKey(0xaf), { key: 'AudioVolumeUp', code: 'AudioVolumeUp' })
  assert.deepEqual(mapVirtualKey(0xa6), { key: 'BrowserBack', code: 'BrowserBack' })
})

test('macOS: the remote’s right Ctrl keeps its side, from a Carbon key code', () => {
  assert.deepEqual(mapRawKey({ vk: 0x3e, ctrl: true }, 'darwin'), { key: 'Control', code: 'ControlRight' })
  assert.deepEqual(mapRawKey({ vk: 0x3b, ctrl: true }, 'darwin'), { key: 'Control', code: 'ControlLeft' })
  assert.deepEqual(mapRawKey({ vk: 0x38, shift: true }, 'darwin'), { key: 'Shift', code: 'ShiftLeft' })
  assert.deepEqual(mapRawKey({ vk: 0x3c, shift: true }, 'darwin'), { key: 'Shift', code: 'ShiftRight' })
})

test('macOS: function keys, letters and digits follow the browser’s naming', () => {
  assert.deepEqual(mapRawKey({ vk: 0x64 }, 'darwin'), { key: 'F8', code: 'F8' })
  assert.deepEqual(mapRawKey({ vk: 0x00 }, 'darwin'), { key: 'a', code: 'KeyA' })
  assert.deepEqual(mapRawKey({ vk: 0x00, shift: true }, 'darwin'), { key: 'A', code: 'KeyA' })
  assert.deepEqual(mapRawKey({ vk: 0x12 }, 'darwin'), { key: '1', code: 'Digit1' })
  assert.deepEqual(mapRawKey({ vk: 0x12, shift: true }, 'darwin'), { key: '!', code: 'Digit1' })
  assert.deepEqual(mapRawKey({ vk: 0x31 }, 'darwin'), { key: ' ', code: 'Space' })
  assert.deepEqual(mapRawKey({ vk: 0x7e }, 'darwin'), { key: 'ArrowUp', code: 'ArrowUp' })
})

test('the two platforms do not share a numbering', () => {
  // 0x65 is VK_NUMPAD5 on Windows and kVK_F9 on macOS.
  assert.deepEqual(mapVirtualKey(0x65), { key: '5', code: 'Numpad5' })
  assert.deepEqual(mapVirtualKey(0x65, 'darwin'), { key: 'F9', code: 'F9' })
  // 0x3e is not a Windows hotkey at all, and KeyA is key code 0 on macOS.
  assert.equal(mapVirtualKey(0x3e), null)
  assert.deepEqual(mapVirtualKey(0x3e, 'darwin'), { key: 'Control', code: 'ControlRight' })
  assert.deepEqual(mapVirtualKey(0x00, 'darwin'), { key: 'a', code: 'KeyA' })
})

test('macOS bindings become Carbon key codes, modifiers included', () => {
  assert.equal(virtualKeyFor({ key: 'F9', code: 'F9' }, 'darwin'), 0x65)
  assert.equal(virtualKeyFor({ key: 'a', code: 'KeyA' }, 'darwin'), 0x00)
  assert.equal(virtualKeyFor({ key: 'Control', code: 'ControlRight' }, 'darwin'), 0x3e)
  assert.equal(virtualKeyFor({ key: 'Shift', code: 'ShiftLeft' }, 'darwin'), 0x38)
  assert.equal(virtualKeyFor({ key: 'F9' }, 'darwin'), 0x65, 'a binding stored without a code still resolves')
  assert.equal(virtualKeyFor({ code: 'NotAKey' }, 'darwin'), null)
  // Nothing is polled on macOS: the tap reports both edges for every key.
  assert.equal(pollVirtualKeyFor({ key: 'Control', code: 'ControlRight' }, 'darwin'), null)
})

test('macOS: an unknown Carbon key code is reported as unknown', () => {
  assert.equal(mapRawKey({ vk: 0xff }, 'darwin'), null)
  assert.equal(mapVirtualKey(-1, 'darwin'), null)
})
