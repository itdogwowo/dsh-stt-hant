/**
 * Host-side manager for the global recording-key helper.
 *
 * The recording keys are bound in the page, so without this helper they only
 * fire while the DSH window has focus. The helper listens with Raw Input on a
 * hidden window and reports every key the OS sees, wherever the focus is; the
 * host maps the raw numbers to browser key names (lib/key-map.js) and pushes the
 * result to the renderer over SSE, which feeds the very same matcher the
 * in-window listener uses.
 *
 * The helper is a long-lived child on purpose: a global listener has to stay
 * registered, and restarting it per keystroke would miss the first key. It is
 * still owned by the host — stdin EOF is its normal shutdown, and the plugin
 * disposes it on unload.
 *
 * Windows is supported today. macOS needs the Accessibility/Input Monitoring
 * permission and is deliberately left unimplemented; the host answers with a
 * clear error instead of pretending to work.
 */
import { spawn as spawnProcess, execFile as execFileProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultCacheDir, findCsc } from './native-bridge.js'
import { mapRawKey } from './key-map.js'

/** How much of this platform the plugin can support today. */
export const GLOBAL_KEY_SUPPORT = Object.freeze({
  win32: 'supported',
  darwin: 'planned',
})

/** What each platform compiles: source file and the binary name it produces. */
const HELPER = Object.freeze({
  win32: { source: '../native/global-key.cs', binary: 'global-key.exe' },
})

/** How many key events the status keeps for the panel's diagnostics log. */
const RECENT_LIMIT = 8

/** How long "stop" waits for the helper to exit before killing it. */
const STOP_GRACE_MS = 1_500

/** @returns 'supported' | 'planned' | 'unsupported' for one platform id. */
export function globalKeySupportFor(platform) {
  return GLOBAL_KEY_SUPPORT[platform] ?? 'unsupported'
}

/** The helper source shipped for one platform, or null when there is none. */
export function defaultGlobalKeySourceFor(platform) {
  const entry = HELPER[platform]
  return entry === undefined ? null : fileURLToPath(new URL(entry.source, import.meta.url))
}

/** The executable name the helper compiles to on one platform. */
export function defaultGlobalKeyBinaryName(platform) {
  return HELPER[platform]?.binary ?? 'global-key'
}

/** True when the path exists and is a non-empty file. */
async function isFile(path) {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * Compile the C# helper with the in-box csc.exe. Like the injection helper it
 * only calls user32, so no WinRT metadata is needed.
 */
async function provisionWindows({ sourcePath, cacheDir, execFile, clock, cscPath }) {
  const prebuilt = process.env.DSH_STT_HANT_GLOBAL_KEY || join(dirname(sourcePath), 'global-key.exe')
  if (await isFile(prebuilt)) return prebuilt

  const source = await readFile(sourcePath, 'utf8')
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16)
  const binDir = join(cacheDir, 'native', hash)
  const binPath = join(binDir, 'global-key.exe')
  if (await isFile(binPath)) return binPath

  await mkdir(binDir, { recursive: true })
  const csc = cscPath ?? await findCsc()
  const tmp = `${binPath}.tmp-${process.pid}-${clock()}`
  const args = ['/nologo', '/target:exe', '/codepage:65001', `/out:${tmp}`, sourcePath]
  await new Promise((resolve, reject) => {
    execFile(csc, args, { timeout: 300_000, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).split('\n').slice(0, 6).join(' ')
        reject(new Error(
          `全域按鍵小幫手編譯失敗：${detail}`
          + '（若被端點防護攔截，可把插件 cache 目錄加入白名單，或用 DSH_STT_HANT_GLOBAL_KEY 指向事先編好的執行檔。）',
        ))
      } else resolve()
    })
  })
  await rename(tmp, binPath)
  return binPath
}

/**
 * Compile the global-key helper into a content-addressed cache slot.
 * @param {object} options - platform, paths and injected process helpers.
 * @returns {Promise<string>} absolute path to an executable helper.
 */
export async function provisionGlobalKeyHelper(options) {
  const { platform } = options
  if (platform === 'win32') return await provisionWindows(options)
  if (platform === 'darwin') {
    throw new Error('macOS 的全域按鍵要「輸入監控／輔助使用」權限，尚未實作；目前只有 Windows 支援。')
  }
  throw new Error(`不支援的平台：${platform}`)
}

/** Parse one helper line into an object, or null for noise. */
export function parseHelperLine(line) {
  const text = String(line ?? '').trim()
  if (!text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

/**
 * Create one global-key manager. Tests inject `platform`, `provision`, `spawn`,
 * `clock`, `cacheDir` and `execFile`; production uses the real ones.
 * @param {object} [options]
 * @returns {object} manager with status/start/stop/subscribe/dispose.
 */
export function createGlobalKeyBridge(options = {}) {
  const platform = options.platform ?? process.platform
  const support = globalKeySupportFor(platform)
  const cacheDir = options.cacheDir ?? defaultCacheDir()
  const sourcePath = options.sourcePath ?? defaultGlobalKeySourceFor(platform)
  const execFile = options.execFile ?? execFileProcess
  const spawnImpl = options.spawn ?? spawnProcess
  const clock = options.clock ?? Date.now
  const log = options.log ?? (() => {})
  const provision = options.provision ?? (() => provisionGlobalKeyHelper({ platform, sourcePath, cacheDir, execFile, clock }))

  const state = {
    platform,
    support,
    helper: null,
    pid: null,
    running: false,
    starting: false,
    error: null,
    devices: [],
    recent: [],
    seq: 0,
    startedAt: null,
    spawnedAt: null,
    readySeen: false,
  }
  const listeners = new Set()
  let child = null
  let buffer = ''
  let startPromise = null

  function notify() {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* a subscriber must not break the reader */ }
    }
  }

  function status() {
    return {
      platform: state.platform,
      support: state.support,
      helper: state.helper,
      pid: state.pid,
      running: state.running,
      starting: state.starting,
      error: state.error,
      devices: state.devices,
      recent: state.recent,
      seq: state.seq,
      startedAt: state.startedAt,
      hostVersion: null,
    }
  }

  /**
   * Push one entry onto the recent list with a monotonic id. The id is what the
   * client uses to deliver each key event exactly once across reconnects.
   */
  function remember(entry) {
    state.seq += 1
    const withId = { ...entry, id: state.seq }
    state.recent = [withId, ...state.recent].slice(0, RECENT_LIMIT)
    return withId
  }

  /** One parsed helper line: ready / key / error. */
  function handleLine(line) {
    const message = parseHelperLine(line)
    if (message === null) return
    if (message.t === 'ready') {
      state.running = true
      state.starting = false
      state.readySeen = true
      state.error = null
      state.startedAt = clock()
      state.devices = Array.isArray(message.devices) ? message.devices : []
      remember({ at: clock(), kind: 'ready', devices: state.devices.length })
      log(`全域按鍵已啟動（${state.devices.length} 個鍵盤裝置）`)
      notify()
      return
    }
    if (message.t === 'error') {
      state.error = String(message.detail ?? '全域按鍵小幫手回報錯誤')
      state.running = false
      state.starting = false
      remember({ at: clock(), kind: 'error', detail: state.error })
      log(`全域按鍵錯誤：${state.error}`)
      notify()
      return
    }
    if (message.t !== 'key') return
    const mapped = mapRawKey(message)
    const entry = {
      at: clock(),
      kind: 'key',
      down: message.down === true,
      repeat: message.repeat === true,
      key: mapped === null ? null : mapped.key,
      code: mapped === null ? null : mapped.code,
      raw: {
        vk: Number(message.vk) || 0,
        scan: Number(message.scan) || 0,
        e0: message.e0 === true,
        shift: message.shift === true,
        ctrl: message.ctrl === true,
        alt: message.alt === true,
        meta: message.meta === true,
      },
    }
    remember(entry)
    // Unmapped keys are still forwarded: the panel shows the raw numbers, which
    // is how a user finds out that the remote sends something unexpected.
    notify()
  }

  function readChunk(chunk) {
    buffer += String(chunk)
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handleLine(line)
      index = buffer.indexOf('\n')
    }
    // A helper that never emits a newline must not grow the buffer forever.
    if (buffer.length > 64 * 1024) buffer = ''
  }

  function attach(instance) {
    child = instance
    state.pid = typeof instance.pid === 'number' ? instance.pid : null
    state.spawnedAt = clock()
    state.readySeen = false
    instance.stdout?.on('data', readChunk)
    instance.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') log(`全域按鍵小幫手：${text.split('\n').slice(-2).join(' ')}`)
    })
    instance.on('error', (error) => {
      state.error = `無法啟動全域按鍵小幫手：${error.message}`
      state.running = false
      state.starting = false
      remember({ at: clock(), kind: 'error', detail: state.error })
      notify()
    })
    instance.on('close', (code) => {
      const wasRunning = state.running
      const neverReady = state.spawnedAt !== null && state.readySeen !== true
      child = null
      state.pid = null
      state.running = false
      state.starting = false
      if (wasRunning && state.error === null) {
        state.error = `全域按鍵小幫手已結束（exit ${code ?? '?'}）`
        remember({ at: clock(), kind: 'error', detail: state.error })
      } else if (neverReady && state.error === null) {
        // The helper never even said "ready": on a managed machine this is
        // almost always endpoint protection killing a process that reads the
        // whole keyboard. Say so instead of leaving a bare exit code.
        state.error = `全域按鍵小幫手一啟動就結束（exit ${code ?? '?'}）。`
          + '最常見原因是端點防護（EDR）把它當成 keylogger 隔離——請把插件 cache 目錄'
          + '（~/.dsh/cache/dsh-stt-hant）加入白名單，或先關閉全域按鍵。'
        remember({ at: clock(), kind: 'error', detail: state.error })
      }
      notify()
    })
  }

  async function startOnce() {
    if (support !== 'supported') {
      const error = new Error(platform === 'darwin'
        ? 'macOS 的全域按鍵要「輸入監控」權限，尚未實作。'
        : `這個平台不支援全域按鍵：${platform}`)
      state.error = error.message
      throw error
    }
    if (state.running || state.starting) return status()
    state.starting = true
    state.error = null
    notify()
    try {
      const helper = state.helper ?? await provision()
      state.helper = helper
      const instance = spawnImpl(helper, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      attach(instance)
      log(`全域按鍵小幫手已啟動：${helper}`)
      return status()
    } catch (error) {
      state.starting = false
      state.running = false
      state.error = error instanceof Error ? error.message : String(error)
      remember({ at: clock(), kind: 'error', detail: state.error })
      notify()
      throw error
    }
  }

  return {
    status,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Start the helper once; concurrent calls share the same attempt. */
    async start() {
      if (startPromise !== null) return await startPromise
      startPromise = startOnce().finally(() => { startPromise = null })
      return await startPromise
    },
    /** Close stdin (the helper's normal shutdown), then make sure it is gone. */
    async stop() {
      const instance = child
      child = null
      state.running = false
      state.starting = false
      state.pid = null
      if (instance !== null) {
        try { instance.stdin?.end() } catch { /* already closed */ }
        const closed = await new Promise((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            resolve(true)
          }
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            resolve(false)
          }, STOP_GRACE_MS)
          timer.unref?.()
          instance.once('close', finish)
        })
        if (!closed) {
          try { instance.kill() } catch { /* already gone */ }
        }
      }
      state.error = null
      notify()
      return status()
    },
    dispose() {
      listeners.clear()
      try { child?.stdin?.end() } catch { /* already closed */ }
      try { child?.kill() } catch { /* already gone */ }
      child = null
      state.running = false
      state.starting = false
      state.pid = null
    },
  }
}
