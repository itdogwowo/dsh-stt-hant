import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  createGlobalKeyBridge,
  defaultGlobalKeyBinaryName,
  defaultGlobalKeyScriptFor,
  defaultGlobalKeySourceFor,
  globalKeySupportFor,
  normalizeLaunch,
  parseHelperLine,
  preferScriptedRuntime,
  provisionScriptedHelper,
  quarantineMarkerPath,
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
  child.stdin = {
    end: () => { child.stdinEnded = true },
    write: (text) => { child.written.push(String(text)) },
  }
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
    // No failover unless a test asks for it: otherwise the real provisioning
    // would go looking for a Python on the machine running the tests.
    provisionFallback: async () => null,
    // Tests must not depend on (or create) the real quarantine marker.
    preferScripted: () => false,
    rememberQuarantine: async () => {},
    spawn: () => child,
    log: () => {},
    ...overrides.options,
  })
  return { bridge, child }
}

test('platform support is explicit', () => {
  assert.equal(globalKeySupportFor('win32'), 'supported')
  assert.equal(globalKeySupportFor('darwin'), 'supported')
  assert.equal(globalKeySupportFor('linux'), 'unsupported')
})

test('an unsupported platform refuses to start instead of pretending', async () => {
  const bridge = createGlobalKeyBridge({ platform: 'linux', provision: async () => 'x' })
  await assert.rejects(() => bridge.start(), /不支援/)
  assert.equal(bridge.status().running, false)
})

test('each platform names its own helper source, binary and script', () => {
  assert.match(defaultGlobalKeySourceFor('darwin'), /global-key\.swift$/)
  assert.equal(defaultGlobalKeyBinaryName('darwin'), 'global-key')
  assert.equal(defaultGlobalKeyScriptFor('darwin'), null, 'macOS has no interpreter fallback')
  assert.match(defaultGlobalKeySourceFor('win32'), /global-key\.cs$/)
  assert.equal(defaultGlobalKeyBinaryName('win32'), 'global-key.exe')
  assert.match(defaultGlobalKeyScriptFor('win32'), /global-key\.py$/)
})

test('macOS runs the tap helper: tap mode, --tap on the command line', async () => {
  const spawned = []
  const child = createFakeChild()
  const bridge = createGlobalKeyBridge({
    platform: 'darwin',
    cacheDir: '/tmp/cache',
    provision: async () => '/tmp/cache/native/hash/global-key',
    preferScripted: () => false,
    spawn: (command, args) => {
      spawned.push({ command, args })
      return child
    },
    log: () => {},
  })
  await bridge.start()
  assert.deepEqual(spawned, [{ command: '/tmp/cache/native/hash/global-key', args: ['--tap'] }])
  child.say(JSON.stringify({ t: 'ready', version: 1, platform: 'darwin', mode: 'tap', devices: [] }))
  const status = bridge.status()
  assert.equal(status.support, 'supported')
  assert.equal(status.mode, 'tap')
  assert.equal(status.running, true)
})

test('a macOS tap event is mapped with Carbon key codes, both edges included', async () => {
  const { bridge, child } = createBridge({
    options: { platform: 'darwin', provision: async () => '/tmp/cache/global-key' },
  })
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', mode: 'tap', devices: [] }))
  // 0x64 is kVK_F8, 0x3e is kVK_RightControl — the remote's own button.
  child.say(JSON.stringify({ t: 'key', down: true, vk: 0x64, scan: 0, shift: false }))
  child.say(JSON.stringify({ t: 'key', down: false, vk: 0x64, scan: 0 }))
  child.say(JSON.stringify({ t: 'key', down: true, vk: 0x3e, scan: 0, ctrl: true }))
  const recent = bridge.status().recent
  assert.equal(recent[2].key, 'F8')
  assert.equal(recent[2].code, 'F8')
  assert.equal(recent[1].down, false, 'the release arrives too, so push-to-talk works')
  assert.equal(recent[0].key, 'Control')
  assert.equal(recent[0].code, 'ControlRight')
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
  await new Promise((resolve) => setImmediate(resolve))
  const status = bridge.status()
  assert.equal(status.running, false)
  assert.match(status.error, /端點防護/)
  assert.match(status.error, /白名單/)
})

test('a compiled helper killed at launch fails over to the scripted helper', async () => {
  // The managed-machine shape: global-key.exe is deleted the moment it starts,
  // so the compiled helper never reaches "ready". python.exe is already trusted.
  const first = createFakeChild()
  const second = createFakeChild()
  const children = [first, second]
  const spawned = []
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: 'C:\\tmp\\cache',
    provision: async () => 'C:\\cache\\global-key.exe',
    provisionFallback: async () => ({ command: 'C:\\Python\\python.exe', args: ['-u', 'global-key.py'], runtime: 'python' }),
    preferScripted: () => false,
    rememberQuarantine: async () => {},
    spawn: (command, args) => {
      spawned.push({ command, args })
      return children.shift()
    },
    log: () => {},
  })
  await bridge.start()
  assert.equal(bridge.status().runtime, 'binary')
  first.emit('close', 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(spawned[1], { command: 'C:\\Python\\python.exe', args: ['-u', 'global-key.py', '--hotkeys'] })
  second.say(JSON.stringify({ t: 'ready', version: 1, devices: [] }))
  const status = bridge.status()
  assert.equal(status.running, true)
  assert.equal(status.error, null)
  assert.equal(status.runtime, 'python')
  assert.equal(status.helper, 'C:\\Python\\python.exe')
})

test('failing over happens once, and a second death is reported as an error', async () => {
  const first = createFakeChild()
  const second = createFakeChild()
  const children = [first, second]
  let fallbackCalls = 0
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: 'C:\\tmp\\cache',
    provision: async () => 'C:\\cache\\global-key.exe',
    provisionFallback: async () => {
      fallbackCalls += 1
      return { command: 'C:\\Python\\python.exe', args: [], runtime: 'python' }
    },
    preferScripted: () => false,
    rememberQuarantine: async () => {},
    spawn: () => children.shift(),
    log: () => {},
  })
  await bridge.start()
  first.emit('close', 1)
  await new Promise((resolve) => setImmediate(resolve))
  second.emit('close', 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fallbackCalls, 1)
  assert.equal(bridge.status().running, false)
  assert.match(bridge.status().error, /一啟動就結束/)
})

test('the scripted helper runs the shipped .py through the interpreter', async () => {
  const scriptPath = 'C:\\plugin\\native\\global-key.py'
  const plan = await provisionScriptedHelper({
    platform: 'win32',
    scriptPath,
    env: {},
    pathValue: 'C:\\Python314',
    exists: (path) => path === scriptPath || path === 'C:\\Python314\\python.exe',
  })
  assert.deepEqual(plan, {
    command: 'C:\\Python314\\python.exe',
    args: ['-u', scriptPath],
    runtime: 'python',
  })
})

test('the scripted helper honours DSH_STT_HANT_PYTHON and skips missing pieces', async () => {
  const scriptPath = 'C:\\plugin\\native\\global-key.py'
  const explicit = await provisionScriptedHelper({
    platform: 'win32',
    scriptPath,
    env: { DSH_STT_HANT_PYTHON: 'D:\\tools\\python.exe' },
    pathValue: 'C:\\Python314',
    exists: (path) => path === scriptPath || path === 'D:\\tools\\python.exe',
  })
  assert.equal(explicit.command, 'D:\\tools\\python.exe')
  const noScript = await provisionScriptedHelper({
    platform: 'win32', scriptPath, env: {}, exists: () => false,
  })
  assert.equal(noScript, null)
  const noInterpreter = await provisionScriptedHelper({
    platform: 'win32',
    scriptPath,
    env: {},
    pathValue: 'C:\\nowhere',
    exists: (path) => path === scriptPath,
  })
  assert.equal(noInterpreter, null)
})

test('a launch plan is either a bare path or a command with args', () => {
  assert.deepEqual(normalizeLaunch('C:\\a\\b.exe'), { command: 'C:\\a\\b.exe', args: [], runtime: 'binary' })
  assert.deepEqual(
    normalizeLaunch({ command: 'python.exe', args: ['-u', 'x.py'], runtime: 'python' }),
    { command: 'python.exe', args: ['-u', 'x.py'], runtime: 'python' },
  )
  assert.throws(() => normalizeLaunch(null), /啟動方式無效/)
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

test('the helper is started in hotkey mode, which never sees other keys', async () => {
  const spawned = []
  const child = createFakeChild()
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: 'C:\\tmp\\cache',
    provision: async () => 'C:\\cache\\global-key.exe',
    preferScripted: () => false,
    spawn: (command, args) => {
      spawned.push({ command, args })
      return child
    },
    log: () => {},
  })
  await bridge.start()
  assert.deepEqual(spawned[0].args, ['--hotkeys'])
  assert.equal(bridge.status().mode, 'hotkeys')
})

test('a helper still waiting for its permission is replaced, never joined by a second one', async () => {
  // The macOS helper stays alive while the Input Monitoring grant is missing. A
  // retry must take that one down first: two live taps would report every press
  // twice.
  const first = createFakeChild()
  const second = createFakeChild()
  const children = [first, second]
  const bridge = createGlobalKeyBridge({
    platform: 'darwin',
    cacheDir: '/tmp/cache',
    provision: async () => '/tmp/cache/global-key',
    preferScripted: () => false,
    spawn: () => children.shift(),
    log: () => {},
  })
  await bridge.start()
  first.say(JSON.stringify({ t: 'error', detail: 'macOS 要「輸入監控」權限' }))
  await bridge.start()
  assert.equal(bridge.status().starting, true, 'the replacement is on its way')
  assert.equal(first.killed, true, 'the waiting helper is taken down before another starts')
  assert.equal(second.killed, false)
})

test('binding a key writes the registration commands the helper understands', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, mode: 'hotkeys', devices: [] }))
  bridge.bind([{ id: 'toggle', vk: 0x78 }, { id: 'stop', vk: 0x77 }])
  const written = child.written.join('')
  assert.match(written, /clear/)
  assert.match(written, /bind toggle 120/)
  assert.match(written, /bind stop 119/)
  assert.match(written, /commit/)
  // The helper answers with what it actually registered.
  child.say(JSON.stringify({ t: 'bound', mode: 'hotkeys', keys: [{ id: 'toggle', vk: 120 }], failed: [] }))
  assert.deepEqual(bridge.status().bindings, [{ id: 'toggle', vk: 120, poll: false }])
  assert.equal(bridge.status().bindError, null)
})

test('a lone modifier is watched instead of registered as a hotkey', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, mode: 'hotkeys', devices: [] }))
  bridge.bind([{ id: 'toggle', vk: 0x78 }, { id: 'remote', vk: 0xa3, poll: true }])
  const written = child.written.join('')
  assert.match(written, /bind toggle 120/)
  assert.match(written, /watch remote 163/)
  // A watched key reports press and release, which is what push-to-talk needs
  // for the remote's own button.
  child.say(JSON.stringify({ t: 'bound', mode: 'hotkeys', keys: [
    { id: 'toggle', vk: 120 },
    { id: 'remote', vk: 163, poll: true },
  ], failed: [] }))
  assert.deepEqual(bridge.status().bindings, [
    { id: 'toggle', vk: 120, poll: false },
    { id: 'remote', vk: 163, poll: true },
  ])
  child.say(JSON.stringify({ t: 'hotkey', id: 'remote', vk: 0xa3, down: true, poll: true }))
  child.say(JSON.stringify({ t: 'hotkey', id: 'remote', vk: 0xa3, down: false, poll: true }))
  const events = bridge.status().recent.filter((entry) => entry.kind === 'key')
  assert.deepEqual(events.map((entry) => [entry.code, entry.down, entry.poll]), [
    ['ControlRight', false, true],
    ['ControlRight', true, true],
  ])
})

test('a bind made before the helper is up is sent when it says ready', async () => {
  const { bridge, child } = createBridge()
  bridge.bind([{ id: 'toggle', vk: 0x78 }])
  assert.equal(child.written.length, 0, 'nothing to write to yet')
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, mode: 'hotkeys', devices: [] }))
  assert.match(child.written.join(''), /bind toggle 120/)
})

test('a hotkey press becomes the same key event the page would produce', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, mode: 'hotkeys', devices: [] }))
  child.say(JSON.stringify({ t: 'hotkey', id: 'toggle', vk: 0x78 }))
  const entry = bridge.status().recent[0]
  assert.equal(entry.kind, 'key')
  assert.equal(entry.down, true)
  assert.equal(entry.key, 'F9')
  assert.equal(entry.code, 'F9')
  assert.equal(entry.hotkey, 'toggle')
})

test('a key Windows refuses to register is reported, not silently dropped', async () => {
  const { bridge, child } = createBridge()
  await bridge.start()
  child.say(JSON.stringify({ t: 'ready', version: 1, mode: 'hotkeys', devices: [] }))
  child.say(JSON.stringify({
    t: 'bound', mode: 'hotkeys', keys: [], failed: [{ id: 'toggle', vk: 120, error: 1409 }],
  }))
  const status = bridge.status()
  assert.deepEqual(status.bindings, [])
  assert.match(status.bindError, /1409/)
  assert.match(status.bindError, /佔用/)
})

test('after a quarantine the next start never launches an executable again', async () => {
  let provisioned = 0
  const spawned = []
  const child = createFakeChild()
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: 'C:\\tmp\\cache',
    provision: async () => {
      provisioned += 1
      return 'C:\\cache\\global-key.exe'
    },
    provisionFallback: async () => ({ command: 'C:\\Python\\python.exe', args: ['-u', 'x.py'], runtime: 'python' }),
    preferScripted: () => true,
    spawn: (command, args) => {
      spawned.push({ command, args })
      return child
    },
    log: () => {},
  })
  await bridge.start()
  assert.equal(provisioned, 0, 'the compiled helper is not even compiled')
  assert.deepEqual(spawned[0].args, ['-u', 'x.py', '--hotkeys'])
  assert.equal(bridge.status().runtime, 'python')
})

test('a compiled helper that dies at launch is remembered for later starts', async () => {
  const remembered = []
  const first = createFakeChild()
  const second = createFakeChild()
  const children = [first, second]
  const bridge = createGlobalKeyBridge({
    platform: 'win32',
    cacheDir: 'C:\\tmp\\cache',
    provision: async () => 'C:\\cache\\global-key.exe',
    provisionFallback: async () => ({ command: 'python.exe', args: [], runtime: 'python' }),
    preferScripted: () => false,
    rememberQuarantine: async (death) => { remembered.push(death) },
    spawn: () => children.shift(),
    log: () => {},
  })
  await bridge.start()
  first.emit('close', 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(remembered.length, 1, 'the marker is written once the scripted helper works')
})

test('the runtime can be forced, and the marker path is stable', () => {
  const script = { DSH_STT_HANT_GLOBAL_KEY_RUNTIME: 'script' }
  const exe = { DSH_STT_HANT_GLOBAL_KEY_RUNTIME: 'exe' }
  assert.equal(preferScriptedRuntime({ env: script, cacheDir: 'C:\\c', exists: () => false }), true)
  assert.equal(preferScriptedRuntime({ env: exe, cacheDir: 'C:\\c', exists: () => true }), false)
  const marker = quarantineMarkerPath('C:\\c')
  assert.match(marker, /global-key\.no-exe$/)
  assert.equal(preferScriptedRuntime({ env: {}, cacheDir: 'C:\\c', exists: (path) => path === marker }), true)
  assert.equal(preferScriptedRuntime({ env: {}, cacheDir: 'C:\\c', exists: () => false }), false)
})

test('helper noise is ignored and only JSON lines count', () => {
  assert.equal(parseHelperLine('not json'), null)
  assert.equal(parseHelperLine(''), null)
  assert.deepEqual(parseHelperLine('{"t":"key"}'), { t: 'key' })
})
