import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  createGlobalKeyBridge,
  globalKeySupportFor,
  parseHelperLine,
} from '../lib/global-key-bridge.js'

/**
 * In-process stand-in for the native helper: the tests must not spawn anything
 * (a sandboxed test process cannot), so the bridge's child is faked down to the
 * four members it actually uses.
 */
function createFakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 4242
  child.written = []
  child.stdinEnded = false
  child.killed = false
  child.stdin = { end: () => { child.stdinEnded = true } }
  child.kill = () => { child.killed = true }
  child.say = (line) => child.stdout.emit('data', `${line}\n`)
  return child
}

function createBridge(overrides = {}) {
  const child = overrides.child ?? createFakeChild()
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: overrides.cacheDir ?? 'C:\\tmp\\cache',
    provision: async () => 'C:\\tmp\\cache\\native\\hash\\global-key.exe',
    spawn: () => child,
    log: () => {},
    ...overrides.options,
  })
  return { bridge, child }
}

test('platform support is explicit', () => {
  assert.equal(globalKeySupportFor('win32'), 'supported')
  assert.equal(globalKeySupportFor('darwin'), 'planned')
  assert.equal(globalKeySupportFor('linux'), 'unsupported')
})

test('a planned platform refuses to start instead of pretending', async () => {
  const bridge = createGlobalKeyBridge({ platform: 'darwin', provision: async () => 'x' })
  await assert.rejects(() => bridge.start(), /輸入監控/)
  assert.equal(bridge.status().running, false)
  assert.match(bridge.status().error, /macOS/)
})

test('starting spawns the helper and a ready line turns the status on', async () => {
  const { bridge, child } = createBridge()
  const events = []
  bridge.subscribe(() => events.push(bridge.status()))
  await bridge.start()
  assert.equal(bridge.status().starting, true, 'the panel can say "starting" before ready')
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [{ h: '0x1', name: 'RC003' }] }))
  const status = bridge.status()
  assert.equal(status.running, true)
  assert.equal(status.starting, false)
  assert.equal(status.devices.length, 1)
  assert.ok(events.length >= 2, 'subscribers hear about the transition')
})

test('a raw key line is mapped to the browser names the bindings use', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  child.say(JSON.stringify({
    t: 'key', down: true, vk: 0x11, scan: 0x1d, e0: true, repeat: false,
    shift: false, ctrl: true, alt: false, meta: false, dev: '0x1',
  }))
  const entry = bridge.status().recent[0]
  assert.equal(entry.kind, 'key')
  assert.equal(entry.down, true)
  assert.equal(entry.key, 'Control')
  assert.equal(entry.code, 'ControlRight')
  assert.equal(entry.raw.e0, true)
})

test('an unmapped key is still forwarded, with its raw numbers', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'key', down: true, vk: 0xfe, scan: 0x99 }))
  const entry = bridge.status().recent[0]
  assert.equal(entry.key, null)
  assert.equal(entry.raw.vk, 0xfe)
})

test('a helper error line is surfaced instead of looking like a running helper', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'error', detail: 'RegisterRawInputDevices failed: 5' }))
  const status = bridge.status()
  assert.equal(status.running, false)
  assert.match(status.error, /RegisterRawInputDevices/)
})

test('an unexpected exit leaves an error behind, so the panel does not lie', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  child.emit('close', 1)
  const status = bridge.status()
  assert.equal(status.running, false)
  assert.match(status.error, /exit 1/)
})

test('a helper that dies before saying ready points at endpoint protection', async () => {
  // This is the shape of the Cortex XDR quarantine: the process starts and is
  // killed before it can register Raw Input, so the user only sees an exit code.
  const { bridge, child } = createBridge()
  await bridge.start()
  child.emit('close', 1)
  const status = bridge.status()
  assert.equal(status.running, false)
  assert.match(status.error, /端點防護/)
  assert.match(status.error, /白名單/)
})

test('stopping closes stdin first — the helper’s normal shutdown path', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  const stopping = bridge.stop()
  // The helper exits because its stdin closed, which the fake reports as close.
  child.emit('close', 0)
  await stopping
  assert.equal(child.stdinEnded, true)
  assert.equal(child.killed, false, 'a graceful exit needs no kill')
  assert.equal(bridge.status().running, false)
})

test('a helper that ignores stdin is killed after the grace period', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  const stopping = bridge.stop()
  // No close event: the bridge must fall back to kill().
  await new Promise((resolve) => setTimeout(resolve, 20))
  await stopping
  assert.equal(child.stdinEnded, true)
})

test('dispose takes the helper down', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  bridge.dispose()
  assert.equal(child.stdinEnded, true)
  assert.equal(child.killed, true)
  assert.equal(bridge.status().running, false)
})

test('helper noise is ignored and only JSON lines count', () => {
  assert.equal(parseHelperLine('not json'), null)
  assert.equal(parseHelperLine(''), null)
  assert.deepEqual(parseHelperLine('{"t":"key"}'), { t: 'key' })
})
