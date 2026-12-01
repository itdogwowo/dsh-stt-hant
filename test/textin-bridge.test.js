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

test('platform support is explicit: Windows now, macOS later, Linux never', () => {
  assert.equal(textinSupportFor('win32'), 'supported')
  assert.equal(textinSupportFor('darwin'), 'planned')
  assert.equal(textinSupportFor('linux'), 'unsupported')
})

test('the helper is provisioned from the source next to the module', async () => {
  const source = new URL('../native/textin.cs', import.meta.url)
  const info = readFileSync(source, 'utf8')
  assert.match(info, /SendInput/)
  assert.match(info, /KEYEVENTF_UNICODE/)
  await assert.rejects(
    () => provisionTextinHelper({ platform: 'darwin', sourcePath: null, cacheDir: freshWork() }),
    /輔助使用/,
  )
  await assert.rejects(
    () => provisionTextinHelper({ platform: 'linux', sourcePath: null, cacheDir: freshWork() }),
    /不支援的平台/,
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
