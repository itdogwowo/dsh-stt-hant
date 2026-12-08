import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_INJECT_CHARS,
  createTextinBridge,
  parseHelperOutput,
  provisionTextinHelper,
  textinSupportFor,
} from '../lib/textin-bridge.js'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const WORK = join(ROOT, '.tmp-test-textin')

function freshWork() {
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(WORK, { recursive: true })
  return WORK
}

/** A child-process double: emits the helper's stdout/stderr, then closes. */
function makeSpawn(behaviour, hooks = {}) {
  const calls = []
  const spawn = (helper, args, options) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => { child.killed = true; child.emit('close', null) }
    const textFile = args[args.indexOf('--text-file') + 1]
    let text = null
    try { text = readFileSync(textFile, 'utf8') } catch { text = null }
    const answer = behaviour({ helper, args, text }) ?? {}
    calls.push({ helper, args, options, text })
    hooks.onSpawn?.(calls.length)
    setTimeout(() => {
      if (answer.stdout) child.stdout.emit('data', answer.stdout)
      if (answer.stderr) child.stderr.emit('data', answer.stderr)
      child.emit('close', answer.code ?? 0)
      hooks.onClose?.(calls.length)
    }, answer.delay ?? 0)
    return child
  }
  return { spawn, calls }
}

const OK_ANSWER = JSON.stringify({
  ok: true, method: 'paste', clipboardRestored: true, pasteMs: 12.5, restoreMs: 7.5, detail: '剪貼簿貼上（剪貼簿已還原）',
})

test('parseHelperOutput takes the last JSON line and ignores noise', () => {
  assert.deepEqual(parseHelperOutput(`${OK_ANSWER}\n`), JSON.parse(OK_ANSWER))
  assert.deepEqual(parseHelperOutput(`[warn] something\n${OK_ANSWER}\n`), JSON.parse(OK_ANSWER))
  assert.equal(parseHelperOutput('no json here'), null)
  assert.equal(parseHelperOutput('{"broken":'), null)
  assert.equal(parseHelperOutput(''), null)
})

test('platform support is explicit: Windows and macOS, Linux never', () => {
  assert.equal(textinSupportFor('win32'), 'supported')
  assert.equal(textinSupportFor('darwin'), 'supported')
  assert.equal(textinSupportFor('linux'), 'unsupported')
})

test('each platform ships the helper source it compiles', async () => {
  const windows = readFileSync(new URL('../native/textin.cs', import.meta.url), 'utf8')
  assert.match(windows, /SendInput/)
  assert.match(windows, /KEYEVENTF_UNICODE/)
  const mac = readFileSync(new URL('../native/textin.swift', import.meta.url), 'utf8')
  assert.match(mac, /CGEventPost|\bdown\.post\(tap:/)
  assert.match(mac, /NSPasteboard/)
  assert.match(mac, /AXIsProcessTrusted/)
  await assert.rejects(
    () => provisionTextinHelper({ platform: 'linux', sourcePath: null, cacheDir: freshWork() }),
    /不支援的平台/,
  )
})

test('macOS compiles the Swift helper with the module cache inside its slot', async () => {
  const work = freshWork()
  const sourcePath = join(work, 'textin.swift')
  writeFileSync(sourcePath, '// fake swift source', 'utf8')
  const calls = []
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options })
    // swiftc writes the -o path; the provisioning code renames it into place.
    writeFileSync(args[args.indexOf('-o') + 1], '#!/bin/sh\n', 'utf8')
    callback(null, '', '')
  }
  const path = await provisionTextinHelper({
    platform: 'darwin',
    sourcePath,
    cacheDir: join(work, 'cache'),
    execFile,
    clock: () => 7,
    swiftcPath: '/usr/bin/swiftc',
  })
  assert.match(path, /textin$/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, '/usr/bin/swiftc')
  const moduleCache = calls[0].args[calls[0].args.indexOf('-module-cache-path') + 1]
  assert.ok(moduleCache.startsWith(join(work, 'cache')), 'the module cache stays inside the slot')
  assert.ok(calls[0].args.includes(sourcePath), 'compiles the shipped source')
})

test('a Swift compile failure names the toolchain and the override', async () => {
  const work = freshWork()
  const sourcePath = join(work, 'textin.swift')
  writeFileSync(sourcePath, '// fake swift source', 'utf8')
  const execFile = (file, args, options, callback) => {
    callback(new Error('swiftc failed'), '', "textin.swift:1:1: error: cannot find 'NSPasteboard' in scope")
  }
  await assert.rejects(
    () => provisionTextinHelper({
      platform: 'darwin', sourcePath, cacheDir: join(work, 'cache'), execFile, clock: () => 7, swiftcPath: '/usr/bin/swiftc',
    }),
    /文字注入小幫手編譯失敗.*NSPasteboard.*DSH_STT_HANT_TEXTIN/s,
  )
})

test('a prebuilt helper next to the source wins over compiling', async () => {
  const work = freshWork()
  const sourcePath = join(work, 'textin.cs')
  writeFileSync(sourcePath, '// fake source', 'utf8')
  writeFileSync(join(work, 'textin.exe'), 'MZ fake', 'utf8')
  let compiled = 0
  const path = await provisionTextinHelper({
    platform: 'win32',
    sourcePath,
    cacheDir: join(work, 'cache'),
    execFile: () => { compiled += 1 },
    clock: () => 1,
  })
  assert.equal(path, join(work, 'textin.exe'))
  assert.equal(compiled, 0, 'no compiler run when a prebuilt binary exists')
})

test('inject writes the text as UTF-8, runs the helper once, and cleans up', async () => {
  const work = freshWork()
  const { spawn, calls } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 }))
  const bridge = createTextinBridge({
    platform: 'win32',
    cacheDir: work,
    provision: async () => 'C:/fake/textin.exe',
    spawn,
    clock: () => 1700000000000,
  })

  const result = await bridge.inject('繁體注入 ✅', { mode: 'paste', restoreDelayMs: 400 })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'paste')
  assert.equal(result.clipboardRestored, true)
  assert.equal(result.chars, 6)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, '繁體注入 ✅', 'the helper receives the exact transcript')
  assert.deepEqual(calls[0].args.slice(2), ['--mode', 'paste', '--restore-delay', '400'])
  assert.equal(calls[0].options.windowsHide, true)

  const textFile = calls[0].args[1]
  assert.throws(() => readFileSync(textFile), 'the inbox file is removed after the run')
  assert.equal(bridge.status().last.ok, true)
})

test('macOS injections go through the same helper contract', async () => {
  const work = freshWork()
  const { spawn, calls } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 }))
  const bridge = createTextinBridge({
    platform: 'darwin', cacheDir: work, provision: async () => '/fake/textin', spawn, clock: () => 1,
  })
  const result = await bridge.inject('廣東話測試', { mode: 'auto' })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'paste')
  assert.equal(result.chars, 5)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].helper, '/fake/textin')
  assert.equal(calls[0].text, '廣東話測試')
})

test('warming compiles once, in the background, before the first paste', async () => {
  const work = freshWork()
  let compiles = 0
  const { spawn, calls } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 }))
  const bridge = createTextinBridge({
    platform: 'darwin',
    cacheDir: work,
    provision: async () => { compiles += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return '/fake/textin' },
    spawn,
    clock: () => 1,
  })
  assert.equal(bridge.status().provisioning, false, 'idle before the warm starts')
  const warming = bridge.warm()
  const first = await bridge.inject('你好')
  const helper = await warming
  assert.equal(helper, '/fake/textin')
  assert.equal(compiles, 1, 'the inject reuses the compile in flight instead of starting a second one')
  assert.equal(first.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(bridge.status().helper, '/fake/textin')
  assert.equal(bridge.status().provisioning, false)
})

test('a warm failure is reported in status and never thrown at startup', async () => {
  const work = freshWork()
  const bridge = createTextinBridge({
    platform: 'darwin',
    cacheDir: work,
    provision: async () => { throw new Error('找不到 swiftc：先裝 Command Line Tools') },
    spawn: makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 })).spawn,
    clock: () => 1,
  })
  assert.equal(await bridge.warm(), null, 'warming never rejects')
  assert.match(bridge.status().error, /找不到 swiftc/)
  await assert.rejects(() => bridge.inject('測試'), /找不到 swiftc/, 'the same reason comes back on use')
})

test('an unsupported platform is never warmed', async () => {
  const bridge = createTextinBridge({
    platform: 'linux',
    cacheDir: freshWork(),
    provision: async () => { throw new Error('should not run') },
    spawn: () => { throw new Error('should not spawn') },
    clock: () => 1,
  })
  assert.equal(await bridge.warm(), null)
  assert.equal(bridge.status().helper, null)
})

test('a helper that reports failure rejects with its detail', async () => {
  const work = freshWork()
  const failure = JSON.stringify({ ok: false, method: null, detail: '寫入剪貼簿失敗（可能被其他程式獨占）' })
  const { spawn } = makeSpawn(() => ({ stdout: `${failure}\n`, code: 1 }))
  const bridge = createTextinBridge({
    platform: 'win32', cacheDir: work, provision: async () => 'C:/fake/textin.exe', spawn, clock: () => 1,
  })
  await assert.rejects(() => bridge.inject('測試'), /寫入剪貼簿失敗/)
  assert.equal(bridge.status().last.ok, false)
  assert.match(bridge.status().error, /寫入剪貼簿失敗/)
})

test('a helper that prints nothing rejects instead of claiming success', async () => {
  const work = freshWork()
  const { spawn } = makeSpawn(() => ({ stderr: 'Unhandled Exception\n', code: 1 }))
  const bridge = createTextinBridge({
    platform: 'win32', cacheDir: work, provision: async () => 'C:/fake/textin.exe', spawn, clock: () => 1,
  })
  await assert.rejects(() => bridge.inject('測試'), /沒有回報結果/)
})

test('injections are serialised so two pastes never share the clipboard', async () => {
  const work = freshWork()
  let running = 0
  let maxRunning = 0
  const { spawn } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0, delay: 10 }), {
    onSpawn: () => { running += 1; maxRunning = Math.max(maxRunning, running) },
    onClose: () => { running -= 1 },
  })
  const bridge = createTextinBridge({
    platform: 'win32', cacheDir: work, provision: async () => 'C:/fake/textin.exe', spawn, clock: () => 1,
  })
  const results = await Promise.all([bridge.inject('一'), bridge.inject('二'), bridge.inject('三')])
  assert.equal(results.length, 3)
  assert.equal(maxRunning, 1, 'one helper at a time')
})

test('empty, oversized and unsupported inputs are refused before spawning', async () => {
  const work = freshWork()
  const { spawn, calls } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 }))
  const bridge = createTextinBridge({
    platform: 'win32', cacheDir: work, provision: async () => 'C:/fake/textin.exe', spawn, clock: () => 1,
  })
  await assert.rejects(() => bridge.inject('   '), /沒有可注入的文字/)
  await assert.rejects(() => bridge.inject('x'.repeat(MAX_INJECT_CHARS + 1)), /文字太長/)
  assert.equal(calls.length, 0)

  const linux = createTextinBridge({
    platform: 'linux', cacheDir: work, provision: async () => 'nope', spawn, clock: () => 1,
  })
  await assert.rejects(() => linux.inject('測試'), /不支援文字注入/)
  assert.equal(calls.length, 0)
})

test('mode and restore delay fall back to safe defaults', async () => {
  const work = freshWork()
  const { spawn, calls } = makeSpawn(() => ({ stdout: `${OK_ANSWER}\n`, code: 0 }))
  const bridge = createTextinBridge({
    platform: 'win32', cacheDir: work, provision: async () => 'C:/fake/textin.exe', spawn, clock: () => 1,
  })
  await bridge.inject('測試', { mode: 'bogus', restoreDelayMs: 99999 })
  assert.deepEqual(calls[0].args.slice(2), ['--mode', 'auto', '--restore-delay', '5000'])
})
