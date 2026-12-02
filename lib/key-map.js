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
 * @returns {{key: string, code: string} | null} null when either name is unknown.
 */
export function mapRawKey(raw) {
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
 * @returns {number | null}
 */
export function virtualKeyFor(binding) {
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
 * @returns {number | null}
 */
export function pollVirtualKeyFor(binding) {
  if (binding === null || typeof binding !== 'object') return null
  const code = typeof binding.code === 'string' ? binding.code : ''
  if (MODIFIER_CODES[code] !== undefined) return MODIFIER_CODES[code]
  const key = typeof binding.key === 'string' ? binding.key : ''
  return MODIFIER_KEY_NAMES[key] ?? null
}

/**
 * The browser `{key, code}` a hotkey (or watched-key) notification stands for.
 *
 * Only the virtual key survives registration, so letters come back unshifted
 * (the same shape the page reports for a plain press) and every other name is
 * shared with the scancode tables where the two agree. Modifier keys come back
 * named by side, because the remote's button is one specific side.
 * @param {number} vk - Windows virtual-key code.
 * @returns {{key: string, code: string} | null}
 */
export function mapVirtualKey(vk) {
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
    return { key: named[0] === 'Space' ? ' ' : named[0], code: named[0] }
  }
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
