/**
 * Raw Input → browser key names.
 *
 * The native helper deliberately reports raw virtual-key and scancode numbers
 * (that is all Raw Input gives it), while a recording key is stored the way the
 * page saw it: `{ key: 'Control', code: 'ControlRight' }`. This module is the
 * single translation layer, kept on the host so one table serves every platform
 * helper and it can be unit-tested without a keyboard.
 *
 * Two rules matter:
 * - `code` comes from the *scancode* (+ the E0 prefix), because that is the
 *   physical key the page reports, so left and right Ctrl stay distinct.
 * - `key` comes from the *virtual key*, with Shift applied the way a browser
 *   would (Shift+A is 'A', Shift+1 is '!'), because a binding stores what the
 *   user actually pressed.
 */

/** Physical key per scancode; `e0` names the extended variant. */
const SCAN_CODES = {
  0x01: 'Escape',
  0x02: 'Digit1',
  0x03: 'Digit2',
  0x04: 'Digit3',
  0x05: 'Digit4',
  0x06: 'Digit5',
  0x07: 'Digit6',
  0x08: 'Digit7',
  0x09: 'Digit8',
  0x0a: 'Digit9',
  0x0b: 'Digit0',
  0x0c: 'Minus',
  0x0d: 'Equal',
  0x0e: 'Backspace',
  0x0f: 'Tab',
  0x10: 'KeyQ',
  0x11: 'KeyW',
  0x12: 'KeyE',
  0x13: 'KeyR',
  0x14: 'KeyT',
  0x15: 'KeyY',
  0x16: 'KeyU',
  0x17: 'KeyI',
  0x18: 'KeyO',
  0x19: 'KeyP',
  0x1a: 'BracketLeft',
  0x1b: 'BracketRight',
  0x1c: 'Enter',
  0x1d: 'ControlLeft',
  0x1e: 'KeyA',
  0x1f: 'KeyS',
  0x20: 'KeyD',
  0x21: 'KeyF',
  0x22: 'KeyG',
  0x23: 'KeyH',
  0x24: 'KeyJ',
  0x25: 'KeyK',
  0x26: 'KeyL',
  0x27: 'Semicolon',
  0x28: 'Quote',
  0x29: 'Backquote',
  0x2a: 'ShiftLeft',
  0x2b: 'Backslash',
  0x2c: 'KeyZ',
  0x2d: 'KeyX',
  0x2e: 'KeyC',
  0x2f: 'KeyV',
  0x30: 'KeyB',
  0x31: 'KeyN',
  0x32: 'KeyM',
  0x33: 'Comma',
  0x34: 'Period',
  0x35: 'Slash',
  0x36: 'ShiftRight',
  0x37: 'NumpadMultiply',
  0x38: 'AltLeft',
  0x39: 'Space',
  0x3a: 'CapsLock',
  0x3b: 'F1',
  0x3c: 'F2',
  0x3d: 'F3',
  0x3e: 'F4',
  0x3f: 'F5',
  0x40: 'F6',
  0x41: 'F7',
  0x42: 'F8',
  0x43: 'F9',
  0x44: 'F10',
  0x45: 'NumLock',
  0x46: 'ScrollLock',
  0x47: 'Numpad7',
  0x48: 'Numpad8',
  0x49: 'Numpad9',
  0x4a: 'NumpadSubtract',
  0x4b: 'Numpad4',
  0x4c: 'Numpad5',
  0x4d: 'Numpad6',
  0x4e: 'NumpadAdd',
  0x4f: 'Numpad1',
  0x50: 'Numpad2',
  0x51: 'Numpad3',
  0x52: 'Numpad0',
  0x53: 'NumpadDecimal',
  0x56: 'IntlBackslash',
  0x57: 'F11',
  0x58: 'F12',
  0x64: 'F13',
  0x65: 'F14',
  0x66: 'F15',
  0x67: 'F16',
  0x68: 'F17',
  0x69: 'F18',
  0x6a: 'F19',
  0x6b: 'F20',
  0x6c: 'F21',
  0x6d: 'F22',
  0x6e: 'F23',
  0x76: 'F24',
}

/** Scancodes whose E0 form is a different physical key. */
const SCAN_CODES_E0 = {
  0x1c: 'NumpadEnter',
  0x1d: 'ControlRight',
  0x35: 'NumpadDivide',
  0x37: 'PrintScreen',
  0x38: 'AltRight',
  0x47: 'Home',
  0x48: 'ArrowUp',
  0x49: 'PageUp',
  0x4b: 'ArrowLeft',
  0x4d: 'ArrowRight',
  0x4f: 'End',
  0x50: 'ArrowDown',
  0x51: 'PageDown',
  0x52: 'Insert',
  0x53: 'Delete',
  0x5b: 'MetaLeft',
  0x5c: 'MetaRight',
  0x5d: 'ContextMenu',
}

/** `key` per virtual-key code, for everything that is not a letter or digit. */
const VIRTUAL_KEYS = {
  0x08: 'Backspace',
  0x09: 'Tab',
  0x0d: 'Enter',
  0x10: 'Shift',
  0x11: 'Control',
  0x12: 'Alt',
  0x13: 'Pause',
  0x14: 'CapsLock',
  0x1b: 'Escape',
  0x20: ' ',
  0x21: 'PageUp',
  0x22: 'PageDown',
  0x23: 'End',
  0x24: 'Home',
  0x25: 'ArrowLeft',
  0x26: 'ArrowUp',
  0x27: 'ArrowRight',
  0x28: 'ArrowDown',
  0x2c: 'PrintScreen',
  0x2d: 'Insert',
  0x2e: 'Delete',
  0x5b: 'Meta',
  0x5c: 'Meta',
  0x5d: 'ContextMenu',
  0x6a: '*',
  0x6b: '+',
  0x6d: '-',
  0x6e: '.',
  0x6f: '/',
  0x90: 'NumLock',
  0x91: 'ScrollLock',
  0xba: ';',
  0xbb: '=',
  0xbc: ',',
  0xbd: '-',
  0xbe: '.',
  0xbf: '/',
  0xc0: '`',
  0xdb: '[',
  0xdc: '\\',
  0xdd: ']',
  0xde: "'",
}

/** Unshifted / shifted characters for the number row and the punctuation keys. */
const SHIFTED = {
  0x30: ['0', ')'],
  0x31: ['1', '!'],
  0x32: ['2', '@'],
  0x33: ['3', '#'],
  0x34: ['4', '$'],
  0x35: ['5', '%'],
  0x36: ['6', '^'],
  0x37: ['7', '&'],
  0x38: ['8', '*'],
  0x39: ['9', '('],
  0xba: [';', ':'],
  0xbb: ['=', '+'],
  0xbc: [',', '<'],
  0xbd: ['-', '_'],
  0xbe: ['.', '>'],
  0xbf: ['/', '?'],
  0xc0: ['`', '~'],
  0xdb: ['[', '{'],
  0xdc: ['\\', '|'],
  0xdd: [']', '}'],
  0xde: ["'", '"'],
}

/**
 * macOS: browser `code` → Carbon virtual key code (HIToolbox Events.h).
 *
 * The macOS helper reports Carbon key codes, the same numbers the page's
 * `KeyboardEvent` would not show but that every input API on the platform uses,
 * so one table serves both directions: a binding becomes a key code to watch and
 * an event becomes the browser's `{key, code}`. Modifiers are ordinary keys
 * here — a listen-only tap reports press and release for them too, which is how
 * the remote's lone right Ctrl keeps its push-to-talk behaviour.
 */
const MAC_CODES = Object.freeze({
  KeyA: 0x00,
  KeyS: 0x01,
  KeyD: 0x02,
  KeyF: 0x03,
  KeyH: 0x04,
  KeyG: 0x05,
  KeyZ: 0x06,
  KeyX: 0x07,
  KeyC: 0x08,
  KeyV: 0x09,
  KeyB: 0x0b,
  KeyQ: 0x0c,
  KeyW: 0x0d,
  KeyE: 0x0e,
  KeyR: 0x0f,
  KeyY: 0x10,
  KeyT: 0x11,
  Digit1: 0x12,
  Digit2: 0x13,
  Digit3: 0x14,
  Digit4: 0x15,
  Digit6: 0x16,
  Digit5: 0x17,
  Equal: 0x18,
  Digit9: 0x19,
  Digit7: 0x1a,
  Minus: 0x1b,
  Digit8: 0x1c,
  Digit0: 0x1d,
  BracketRight: 0x1e,
  KeyO: 0x1f,
  KeyU: 0x20,
  BracketLeft: 0x21,
  KeyI: 0x22,
  KeyP: 0x23,
  Enter: 0x24,
  KeyL: 0x25,
  KeyJ: 0x26,
  Quote: 0x27,
  KeyK: 0x28,
  Semicolon: 0x29,
  Backslash: 0x2a,
  Comma: 0x2b,
  Slash: 0x2c,
  KeyN: 0x2d,
  KeyM: 0x2e,
  Period: 0x2f,
  Tab: 0x30,
  Space: 0x31,
  Backquote: 0x32,
  Backspace: 0x33,
  Escape: 0x35,
  MetaRight: 0x36,
  MetaLeft: 0x37,
  ShiftLeft: 0x38,
  CapsLock: 0x39,
  AltLeft: 0x3a,
  ControlLeft: 0x3b,
  ShiftRight: 0x3c,
  AltRight: 0x3d,
  ControlRight: 0x3e,
  F17: 0x40,
  NumpadDecimal: 0x41,
  NumpadMultiply: 0x43,
  NumpadAdd: 0x45,
  NumpadDivide: 0x4b,
  NumpadEnter: 0x4c,
  NumpadSubtract: 0x4e,
  F18: 0x4f,
  F19: 0x50,
  Numpad0: 0x52,
  Numpad1: 0x53,
  Numpad2: 0x54,
  Numpad3: 0x55,
  Numpad4: 0x56,
  Numpad5: 0x57,
  Numpad6: 0x58,
  Numpad7: 0x59,
  F20: 0x5a,
  Numpad8: 0x5b,
  Numpad9: 0x5c,
  F5: 0x60,
  F6: 0x61,
  F7: 0x62,
  F3: 0x63,
  F8: 0x64,
  F9: 0x65,
  F11: 0x67,
  F13: 0x69,
  F16: 0x6a,
  F14: 0x6b,
  F10: 0x6d,
  ContextMenu: 0x6e,
  F12: 0x6f,
  F15: 0x71,
  Insert: 0x72,
  Home: 0x73,
  PageUp: 0x74,
  Delete: 0x75,
  F4: 0x76,
  End: 0x77,
  F2: 0x78,
  PageDown: 0x79,
  F1: 0x7a,
  ArrowLeft: 0x7b,
  ArrowRight: 0x7c,
  ArrowDown: 0x7d,
  ArrowUp: 0x7e,
})

/** Reverse of {@link MAC_CODES}: Carbon key code → browser `code`. */
const MAC_CODES_BY_KEY_CODE = Object.freeze(
  Object.fromEntries(Object.entries(MAC_CODES).map(([code, keyCode]) => [keyCode, code])),
)

/** Shifted characters on the macOS keys that carry two, keyed by browser code. */
const MAC_SHIFTED = Object.freeze({
  Digit1: '!',
  Digit2: '@',
  Digit3: '#',
  Digit4: '$',
  Digit5: '%',
  Digit6: '^',
  Digit7: '&',
  Digit8: '*',
  Digit9: '(',
  Digit0: ')',
  Minus: '_',
  Equal: '+',
  BracketLeft: '{',
  BracketRight: '}',
  Backslash: '|',
  Semicolon: ':',
  Quote: '"',
  Comma: '<',
  Period: '>',
  Slash: '?',
  Backquote: '~',
})

/** Non-letter, non-digit `key` names for a browser `code`, unshifted. */
const MAC_KEY_NAMES = Object.freeze({
  Space: ' ',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  CapsLock: 'CapsLock',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  NumpadDecimal: '.',
  NumpadMultiply: '*',
  NumpadAdd: '+',
  NumpadSubtract: '-',
  NumpadDivide: '/',
  ControlLeft: 'Control',
  ControlRight: 'Control',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  ContextMenu: 'ContextMenu',
})

/** The browser `key` for one macOS `code`, with Shift applied like the page. */
function macKeyNameForCode(code, shifted) {
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter !== null) return shifted ? letter[1] : letter[1].toLowerCase()
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit !== null) return shifted ? MAC_SHIFTED[code] : digit[1]
  const numpad = /^Numpad([0-9])$/.exec(code)
  if (numpad !== null) return numpad[1]
  const functionKey = /^F([0-9]{1,2})$/.exec(code)
  if (functionKey !== null) return code
  if (shifted && MAC_SHIFTED[code] !== undefined) return MAC_SHIFTED[code]
  return MAC_KEY_NAMES[code] ?? null
}

/**
 * The Carbon key code that would trigger a stored binding, or null when the
 * binding is not a key macOS can watch.
 *
 * Unlike Windows, a modifier is a fine answer: the tap reports press and
 * release for it, so a lone right Ctrl is registered like any other key.
 * @param {{key?: string, code?: string}} binding
 * @returns {number | null}
 */
export function macVirtualKeyFor(binding) {
  if (binding === null || typeof binding !== 'object') return null
  const code = typeof binding.code === 'string' ? binding.code : ''
  if (MAC_CODES[code] !== undefined) return MAC_CODES[code]
  const key = typeof binding.key === 'string' ? binding.key : ''
  if (/^[a-zA-Z]$/.test(key)) return MAC_CODES[`Key${key.toUpperCase()}`] ?? null
  if (/^[0-9]$/.test(key)) return MAC_CODES[`Digit${key}`] ?? null
  const functionKey = /^F([0-9]{1,2})$/.exec(key)
  if (functionKey !== null) return MAC_CODES[key] ?? null
  const named = Object.entries(MAC_KEY_NAMES).find(([, name]) => name === key)
  if (named !== undefined) return MAC_CODES[named[0]] ?? null
  return null
}

/**
 * The browser `{key, code}` one macOS key code stands for.
 * @param {number} keyCode - Carbon virtual key code.
 * @param {boolean} [shifted] - whether Shift was held (letters and digits only).
 * @returns {{key: string, code: string} | null}
 */
export function mapMacKeyCode(keyCode, shifted = false) {
  const value = Number(keyCode)
  if (!Number.isInteger(value) || value < 0) return null
  const code = MAC_CODES_BY_KEY_CODE[value]
  if (code === undefined) return null
  const key = macKeyNameForCode(code, shifted)
  if (key === null) return null
  return { key, code }
}

/**
 * Translate one macOS helper event into the browser's names.
 *
 * The helper reports a Carbon key code rather than a scancode, so the physical
 * key comes from that (it already names one side of each modifier); `key` then
 * follows Shift the way `KeyboardEvent.key` does.
 * @param {object} raw - `{vk, shift, ...}` from the helper.
 * @returns {{key: string, code: string} | null}
 */
export function mapMacRawKey(raw) {
  if (raw === null || typeof raw !== 'object') return null
  return mapMacKeyCode(raw.vk, raw.shift === true)
}

/** The physical `code` for one raw event, or null when the key is unknown. */
export function rawKeyCode(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const scan = Number(raw.scan)
  if (!Number.isFinite(scan) || scan <= 0) return null
  const extended = raw.e0 === true
  const mapped = extended ? SCAN_CODES_E0[scan] : undefined
  if (mapped !== undefined) return mapped
  // E0 also prefixes some keys that keep their identity (e.g. the right Ctrl
  // scancode is already named ControlLeft, so the table above wins first).
  return SCAN_CODES[scan] ?? null
}

/** The logical `key` for one raw event, or null when the key is unknown. */
export function rawKeyName(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const vk = Number(raw.vk)
  if (!Number.isFinite(vk) || vk <= 0) return null
  const shifted = raw.shift === true
  // Letters: the browser reports the character the modifier produces.
  if (vk >= 0x41 && vk <= 0x5a) {
    const letter = String.fromCharCode(vk)
    return shifted ? letter : letter.toLowerCase()
  }
  // Number row: digits and their shifted symbols.
  if (vk >= 0x30 && vk <= 0x39) {
    const pair = SHIFTED[vk]
    return pair === undefined ? String.fromCharCode(vk) : pair[shifted ? 1 : 0]
  }
  // Numpad digits keep their value regardless of Shift.
  if (vk >= 0x60 && vk <= 0x69) return String.fromCharCode(0x30 + (vk - 0x60))
  if (vk >= 0x70 && vk <= 0x87) return `F${vk - 0x6f}`
  const pair = SHIFTED[vk]
  if (pair !== undefined) return pair[shifted ? 1 : 0]
  return VIRTUAL_KEYS[vk] ?? null
}

/**
 * Translate one raw helper event into the shape the recording-key matcher uses.
 * @param {object} raw - `{vk, scan, e0, shift, ctrl, alt, meta}` from the helper.
 * @param {string} [platform] - `win32` (scancode + virtual key) or `darwin`
 *   (Carbon key code); the two helpers report different numbering.
 * @returns {{key: string, code: string} | null} null when either name is unknown.
 */
export function mapRawKey(raw, platform = 'win32') {
  if (platform === 'darwin') return mapMacRawKey(raw)
  const code = rawKeyCode(raw)
  if (code === null) return null
  const key = rawKeyName(raw)
  if (key === null) return null
  return { key, code }
}

/**
 * Named (non letter/digit) `code`s that can also be registered as a hotkey,
 * with the virtual-key code Windows expects for each.
 */
const HOTKEY_CODES = {
  Escape: 0x1b,
  Tab: 0x09,
  Space: 0x20,
  Enter: 0x0d,
  Backspace: 0x08,
  Insert: 0x2d,
  Delete: 0x2e,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  NumpadEnter: 0x0d,
  NumpadAdd: 0x6b,
  NumpadSubtract: 0x6d,
  NumpadMultiply: 0x6a,
  NumpadDivide: 0x6f,
  NumpadDecimal: 0x6e,
  PrintScreen: 0x2c,
  Pause: 0x13,
  CapsLock: 0x14,
  NumLock: 0x90,
  ScrollLock: 0x91,
  // The remote's own extra buttons arrive as ordinary keys with unusual
  // scancodes: its TV button is Backquote, its menu button is ContextMenu
  // (verified with the key test). Windows registers both like any other key, so
  // they can be recording keys too as soon as the map knows them.
  ContextMenu: 0x5d,
  Backquote: 0xc0,
  Minus: 0xbd,
  Equal: 0xbb,
  BracketLeft: 0xdb,
  BracketRight: 0xdd,
  Backslash: 0xdc,
  Semicolon: 0xba,
  Quote: 0xde,
  Comma: 0xbc,
  Period: 0xbe,
  Slash: 0xbf,
}

/**
 * The character keys Windows names by scancode keep their browser `key` (the
 * character the key prints), because a binding stores what the page reported:
 * a Backquote binding is `{ key: '`', code: 'Backquote' }`.
 */
const PUNCT_KEY_NAMES = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
}

/**
 * Keys the operating system keeps for itself: they never reach the page as a
 * `keydown`, so they cannot be *learned* by pressing them — but Windows still
 * tracks their state, and the helper's watched-key path asks the OS about one
 * specific key at a time. That is the only way to use them as a recording key
 * on Windows short of reading the HID device itself.
 */
const MEDIA_WATCH = {
  AudioVolumeMute: 0xad,
  AudioVolumeDown: 0xae,
  AudioVolumeUp: 0xaf,
  BrowserBack: 0xa6,
  BrowserForward: 0xa7,
  MediaPlayPause: 0xb3,
  MediaTrackNext: 0xb0,
  MediaTrackPrevious: 0xb1,
  MediaStop: 0xb2,
}

/** Virtual-key code names Windows can register as a hotkey. */
const HOTKEY_KEY_NAMES = {
  Escape: 0x1b,
  Tab: 0x09,
  Space: 0x20,
  Enter: 0x0d,
  Backspace: 0x08,
  Insert: 0x2d,
  Delete: 0x2e,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  PrintScreen: 0x2c,
  Pause: 0x13,
  CapsLock: 0x14,
  NumLock: 0x90,
  ScrollLock: 0x91,
}

/**
 * The virtual-key code that would trigger a stored binding, or null when the
 * binding cannot be registered as a system hotkey.
 *
 * A hotkey is a subscription to one key: Windows never shows the helper any
 * other key, so the whole-keyboard listener is not needed while DSH is in the
 * background. The price is that Windows only reports "pressed", never release,
 * and that it swallows the key for everyone.
 *
 * `code` decides (it names the physical key), with `key` as the fallback.
 * @param {{key?: string, code?: string}} binding
 * @param {string} [platform] - `darwin` returns a Carbon key code and also
 *   accepts lone modifiers, which a tap can watch.
 * @returns {number | null}
 */
export function virtualKeyFor(binding, platform = 'win32') {
  if (platform === 'darwin') return macVirtualKeyFor(binding)
  if (binding === null || typeof binding !== 'object') return null
  const code = typeof binding.code === 'string' ? binding.code : ''
  const key = typeof binding.key === 'string' ? binding.key : ''
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter !== null) return letter[1].charCodeAt(0)
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit !== null) return 0x30 + Number(digit[1])
  const numpad = /^Numpad([0-9])$/.exec(code)
  if (numpad !== null) return 0x60 + Number(numpad[1])
  // Older bindings may only carry `key`; the numpad check above has already
  // claimed "Numpad1", so a bare "1" here is the number row.
  const letterKey = /^[a-zA-Z]$/.exec(key)
  if (letterKey !== null) return letterKey[0].toUpperCase().charCodeAt(0)
  const digitKey = /^[0-9]$/.exec(key)
  if (digitKey !== null) return 0x30 + Number(digitKey[0])
  const functionKey = /^F([0-9]{1,2})$/.exec(code) ?? /^F([0-9]{1,2})$/.exec(key)
  if (functionKey !== null) {
    const number = Number(functionKey[1])
    if (number >= 1 && number <= 24) return 0x6f + number
  }
  const named = HOTKEY_CODES[code] ?? HOTKEY_KEY_NAMES[key] ?? null
  return named
}

/**
 * Modifier keys, which can never be a Windows hotkey: a hotkey is
 * MOD_* + one ordinary key, so "right Ctrl alone" is simply not expressible.
 *
 * They can still be *watched*: the helper asks the OS about those few keys
 * (never about the rest of the keyboard) and reports press and release. That is
 * what makes the remote's own button work from any window, and unlike a hotkey
 * it does not swallow the key.
 */
const MODIFIER_CODES = {
  ShiftLeft: 0xa0,
  ShiftRight: 0xa1,
  ControlLeft: 0xa2,
  ControlRight: 0xa3,
  AltLeft: 0xa4,
  AltRight: 0xa5,
  MetaLeft: 0x5b,
  MetaRight: 0x5c,
}

/** Bare `key` names for a binding stored without a physical `code`. */
const MODIFIER_KEY_NAMES = { Shift: 0xa0, Control: 0xa2, Alt: 0xa4, Meta: 0x5b }

/** The `{key, code}` a watched (polled) virtual key stands for. */
const MODIFIER_BY_VK = {
  0xa0: { key: 'Shift', code: 'ShiftLeft' },
  0xa1: { key: 'Shift', code: 'ShiftRight' },
  0xa2: { key: 'Control', code: 'ControlLeft' },
  0xa3: { key: 'Control', code: 'ControlRight' },
  0xa4: { key: 'Alt', code: 'AltLeft' },
  0xa5: { key: 'Alt', code: 'AltRight' },
  0x5b: { key: 'Meta', code: 'MetaLeft' },
  0x5c: { key: 'Meta', code: 'MetaRight' },
}

/**
 * The virtual-key code to *watch* for a binding, or null when the binding is
 * not a lone modifier.
 *
 * `virtualKeyFor` answers the hotkey question; this answers the other half: the
 * remote's own button is a modifier, so the helper polls just that key and both
 * press and release reach the page (which keeps push-to-talk working).
 * @param {{key?: string, code?: string}} binding
 * @param {string} [platform] - macOS never polls: its tap reports both edges for
 *   every watched key, so there is nothing to poll and this answers null.
 * @returns {number | null}
 */
export function pollVirtualKeyFor(binding, platform = 'win32') {
  if (platform === 'darwin') return null
  if (binding === null || typeof binding !== 'object') return null
  const code = typeof binding.code === 'string' ? binding.code : ''
  if (MODIFIER_CODES[code] !== undefined) return MODIFIER_CODES[code]
  // The keys the OS keeps for itself never arrive as a keydown, so watching is
  // the only way to see them.
  if (MEDIA_WATCH[code] !== undefined) return MEDIA_WATCH[code]
  const key = typeof binding.key === 'string' ? binding.key : ''
  if (MEDIA_WATCH[key] !== undefined) return MEDIA_WATCH[key]
  return MODIFIER_KEY_NAMES[key] ?? null
}

/**
 * The browser `{key, code}` a hotkey (or watched-key) notification stands for.
 *
 * Only the virtual key survives registration, so letters come back unshifted
 * (the same shape the page reports for a plain press) and every other name is
 * shared with the scancode tables where the two agree. Modifier keys come back
 * named by side, because the remote's button is one specific side.
 * @param {number} vk - Windows virtual-key code, or a Carbon key code on macOS.
 * @param {string} [platform] - which numbering `vk` uses.
 * @returns {{key: string, code: string} | null}
 */
export function mapVirtualKey(vk, platform = 'win32') {
  if (platform === 'darwin') return mapMacKeyCode(vk)
  const value = Number(vk)
  if (!Number.isFinite(value) || value <= 0) return null
  const modifier = MODIFIER_BY_VK[value]
  if (modifier !== undefined) return { ...modifier }
  if (value >= 0x41 && value <= 0x5a) {
    const letter = String.fromCharCode(value)
    return { key: letter.toLowerCase(), code: `Key${letter}` }
  }
  if (value >= 0x30 && value <= 0x39) {
    const digit = String.fromCharCode(value)
    return { key: digit, code: `Digit${digit}` }
  }
  if (value >= 0x60 && value <= 0x69) {
    const digit = String.fromCharCode(0x30 + (value - 0x60))
    return { key: digit, code: `Numpad${digit}` }
  }
  if (value >= 0x70 && value <= 0x87) {
    const name = `F${value - 0x6f}`
    return { key: name, code: name }
  }
  const named = Object.entries(HOTKEY_CODES).find(([, code]) => code === value)
  if (named !== undefined) {
    const punctuation = PUNCT_KEY_NAMES[named[0]]
    return {
      key: punctuation ?? (named[0] === 'Space' ? ' ' : named[0]),
      code: named[0],
    }
  }
  // Watched media keys come back named by their browser identifier, which is
  // also what a stored binding carries.
  const media = Object.entries(MEDIA_WATCH).find(([, code]) => code === value)
  if (media !== undefined) return { key: media[0], code: media[0] }
  return null
}

/** Human-readable raw fields, for the panel's diagnostics log. */
export function describeRawKey(raw) {
  if (raw === null || typeof raw !== 'object') return '—'
  const parts = [`vk=0x${Number(raw.vk ?? 0).toString(16)}`, `scan=0x${Number(raw.scan ?? 0).toString(16)}`]
  if (raw.e0 === true) parts.push('E0')
  if (raw.shift === true) parts.push('shift')
  if (raw.ctrl === true) parts.push('ctrl')
  if (raw.alt === true) parts.push('alt')
  if (raw.meta === true) parts.push('meta')
  return parts.join(' ')
}
