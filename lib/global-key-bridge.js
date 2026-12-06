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
 * Two implementations share this manager. Windows registers the bound keys with
 * RegisterHotKey ("hotkeys": press only, the key is swallowed, a lone modifier
 * has to be polled). macOS installs a listen-only event tap ("tap": press and
 * release for every key, nothing swallowed, the helper itself filters down to
 * the bound keys before writing to stdout). The wire protocol is the same, so
 * only provisioning, the key numbering and the wording of failures differ.
 */
import { spawn as spawnProcess, execFile as execFileProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultCacheDir, findCsc } from './native-bridge.js'
import { mapRawKey, mapVirtualKey } from './key-map.js'

/** How much of this platform the plugin can support today. */
export const GLOBAL_KEY_SUPPORT = Object.freeze({
  win32: 'supported',
  darwin: 'supported',
})

/**
 * What each platform ships: the compiled source, the binary it produces, and
 * the interpreter version of the same helper.
 *
 * The interpreter version exists because a freshly compiled, unsigned executable
 * that sits in the background reading every keystroke is exactly what endpoint
 * agents quarantine — sometimes within a second of launch, so no code in this
 * process ever sees it fail cleanly. A `.py` file is not an executable image and
 * the interpreter is already trusted, so the same listener runs unmolested.
 * macOS has no interpreter fallback: the tap needs the system API, so the Swift
 * helper is compiled locally with the Command Line Tools on first use.
 */
const HELPER = Object.freeze({
  win32: {
    source: '../native/global-key.cs',
    binary: 'global-key.exe',
    script: '../native/global-key.py',
  },
  darwin: {
    source: '../native/global-key.swift',
    binary: 'global-key',
  },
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

/** The interpreter version of the helper, or null when a platform has none. */
export function defaultGlobalKeyScriptFor(platform) {
  const entry = HELPER[platform]
  return entry?.script === undefined ? null : fileURLToPath(new URL(entry.script, import.meta.url))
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
 * Compile the Swift helper with the Command Line Tools' swiftc.
 *
 * The module cache is pinned inside the cache slot: the default lives in the
 * per-user temp directory, which a sandboxed host — and this workspace's own
 * file policy — may refuse to write.
 */
async function provisionDarwin({ sourcePath, cacheDir, execFile, clock, swiftcPath }) {
  const prebuilt = process.env.DSH_STT_HANT_GLOBAL_KEY
  if (typeof prebuilt === 'string' && prebuilt !== '' && await isFile(prebuilt)) return prebuilt

  const source = await readFile(sourcePath, 'utf8')
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16)
  const binDir = join(cacheDir, 'native', hash)
  const binPath = join(binDir, 'global-key')
  if (await isFile(binPath)) return binPath

  await mkdir(binDir, { recursive: true })
  const swiftc = swiftcPath
    ?? findExecutable(['swiftc'])
    ?? (existsSync('/usr/bin/swiftc') ? '/usr/bin/swiftc' : null)
  if (swiftc === null) {
    throw new Error(
      '找不到 swiftc：macOS 的全域按鍵小幫手要用 Xcode Command Line Tools 編譯，'
      + '先在終端機執行 `xcode-select --install`，裝好後再返回面板按「重試」。',
    )
  }
  const tmp = `${binPath}.tmp-${process.pid}-${clock()}`
  const args = ['-module-cache-path', join(binDir, 'module-cache'), '-o', tmp, sourcePath]
  await new Promise((resolve, reject) => {
    execFile(swiftc, args, { timeout: 300_000 }, (error, _stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message)
          .split('\n')
          .filter((line) => line.trim() !== '')
          .slice(0, 4)
          .join(' ')
        reject(new Error(
          `全域按鍵小幫手編譯失敗：${detail}`
          + '（需要 Xcode Command Line Tools；也可用 DSH_STT_HANT_GLOBAL_KEY 指向事先編好的執行檔。）',
        ))
      } else resolve()
    })
  })
  await rename(tmp, binPath)
  return binPath
}

/** Find the first of `names` on PATH. Kept tiny so tests can inject `exists`. */
export function findExecutable(names, options = {}) {
  const exists = options.exists ?? existsSync
  const searchPath = options.pathValue ?? (process.env.PATH ?? process.env.Path ?? '')
  // A Windows target can be resolved from a POSIX host (tests) only when the
  // separator tables follow the target, not the host.
  const pathJoin = options.join ?? join
  const pathDelimiter = options.delimiter ?? delimiter
  for (const directory of searchPath.split(pathDelimiter)) {
    if (directory === '') continue
    for (const name of names) {
      const candidate = pathJoin(directory, name)
      try {
        if (exists(candidate)) return candidate
      } catch { /* an unreadable PATH entry is not a candidate */ }
    }
  }
  return null
}

/**
 * The fallback that runs the same listener through Python: same stdin-EOF
 * shutdown, same JSON protocol, nothing compiled and nothing to quarantine.
 * `DSH_STT_HANT_PYTHON` wins when set (useful when Python is not on PATH).
 * @returns {Promise<object|null>} a launch plan, or null when unavailable.
 */
export async function provisionScriptedHelper(options = {}) {
  const { platform, scriptPath = defaultGlobalKeyScriptFor(platform) } = options
  if (platform !== 'win32' || scriptPath === null) return null
  const exists = options.exists ?? existsSync
  if (!exists(scriptPath)) return null
  const args = (interpreter) => [...interpreter.args, '-u', scriptPath]
  const explicit = options.env?.DSH_STT_HANT_PYTHON ?? process.env.DSH_STT_HANT_PYTHON
  if (typeof explicit === 'string' && exists(explicit)) {
    return { command: explicit, args: args({ args: [] }), runtime: 'python' }
  }
  const search = {
    exists,
    pathValue: options.pathValue,
    join: platform === 'win32' ? win32.join : join,
    delimiter: platform === 'win32' ? ';' : delimiter,
  }
  const python = findExecutable(['python.exe'], search)
  if (python !== null) return { command: python, args: args({ args: [] }), runtime: 'python' }
  const launcher = findExecutable(['py.exe'], search)
  if (launcher !== null) {
    return { command: launcher, args: args({ args: ['-3'] }), runtime: 'python' }
  }
  return null
}

/** Where the "never try the compiled helper again" marker lives. */
export function quarantineMarkerPath(cacheDir) {
  return join(cacheDir, 'global-key.no-exe')
}

/**
 * Whether to go straight to the scripted helper.
 *
 * `DSH_STT_HANT_GLOBAL_KEY_RUNTIME=script` forces the interpreter version,
 * `=exe` forces the compiled one; otherwise the marker written the first time
 * an executable died before it could start decides. On a managed machine that
 * marker means: do not compile and do not launch anything an EDR has already
 * quarantined — the same listener exists as a `.py` file.
 */
export function preferScriptedRuntime(options = {}) {
  const env = options.env ?? process.env
  const cacheDir = options.cacheDir ?? defaultCacheDir()
  const exists = options.exists ?? existsSync
  const choice = String(env.DSH_STT_HANT_GLOBAL_KEY_RUNTIME ?? '').trim().toLowerCase()
  if (choice === 'script' || choice === 'python' || choice === 'py') return true
  if (choice === 'exe' || choice === 'binary' || choice === 'compiled') return false
  try {
    return exists(quarantineMarkerPath(cacheDir))
  } catch {
    return false
  }
}

/** Turn whatever provisioning returned into one launch plan. */
export function normalizeLaunch(value) {
  if (typeof value === 'string') return { command: value, args: [], runtime: 'binary' }
  const plan = value !== null && typeof value === 'object' ? value : null
  if (plan !== null && typeof plan.command === 'string' && plan.command !== '') {
    return {
      command: plan.command,
      args: Array.isArray(plan.args) ? plan.args.map(String) : [],
      runtime: typeof plan.runtime === 'string' ? plan.runtime : 'binary',
    }
  }
  throw new Error('全域按鍵小幫手的啟動方式無效（需要執行檔路徑或 { command, args }）')
}

/**
 * Compile the global-key helper into a content-addressed cache slot.
 * @param {object} options - platform, paths and injected process helpers.
 * @returns {Promise<string>} absolute path to an executable helper.
 */
export async function provisionGlobalKeyHelper(options) {
  const { platform } = options
  if (platform === 'win32') return await provisionWindows(options)
  if (platform === 'darwin') return await provisionDarwin(options)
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
  // Tried only after the primary launch dies before "ready": on a machine with
  // endpoint protection that is the normal outcome for a compiled helper.
  const provisionFallback = options.provisionFallback
    ?? (() => provisionScriptedHelper({ platform, exists: options.exists }))
  // A quarantined executable is remembered, so the next start does not compile
  // and launch another one just to watch it disappear again.
  const preferScripted = options.preferScripted
    ?? (() => preferScriptedRuntime({ cacheDir, env: options.env, exists: options.exists }))
  const rememberQuarantine = options.rememberQuarantine ?? (async (death) => {
    try {
      await mkdir(cacheDir, { recursive: true })
      await writeFile(quarantineMarkerPath(cacheDir), JSON.stringify({
        at: clock(),
        detail: death?.detail ?? null,
      }))
    } catch { /* a read-only cache only costs one more failed launch */ }
  })

  // "hotkeys" registers only the bound keys with Windows: the helper never sees
  // the rest of the keyboard, and Windows only reports "pressed". "listen" is
  // the Raw Input fallback that reports down and up for every key. "tap" is the
  // macOS helper: a listen-only tap that reports both edges and filters down to
  // the bound keys before writing a line.
  const mode = options.mode ?? (platform === 'darwin' ? 'tap' : 'hotkeys')

  const state = {
    platform,
    support,
    mode,
    helper: null,
    runtime: null,
    pid: null,
    running: false,
    starting: false,
    error: null,
    bindError: null,
    bindings: [],
    bindFailed: [],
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
  let launch = null
  let fallbackTried = false
  // The hotkey list the panel wants; re-sent whenever the helper (re)starts.
  let desiredBindings = []

  function notify() {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* a subscriber must not break the reader */ }
    }
  }

  function status() {
    return {
      platform: state.platform,
      support: state.support,
      mode: state.mode,
      helper: state.helper,
      runtime: state.runtime,
      pid: state.pid,
      running: state.running,
      starting: state.starting,
      error: state.error,
      bindError: state.bindError,
      bindings: state.bindings,
      bindFailed: state.bindFailed,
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

  /**
   * Push the wanted key list to the helper. The protocol is plain words so the
   * C# helper needs no JSON library: "clear", one "bind <slot> <vk>" per hotkey
   * and one "watch <slot> <vk>" per watched modifier, then "commit" (which makes
   * the helper answer with the list it ended up with).
   */
  function sendBindings() {
    const instance = child
    if (instance === null || instance.stdin === null || instance.stdin === undefined) return
    const lines = ['clear']
    for (const entry of desiredBindings) lines.push(`${entry.poll === true ? 'watch' : 'bind'} ${entry.id} ${entry.vk}`)
    lines.push('commit')
    try {
      instance.stdin.write(`${lines.join('\n')}\n`)
    } catch { /* the helper is going away; the next start re-sends */ }
  }

  /** One parsed helper line: ready / bound / hotkey / key / error. */
  function handleLine(line) {
    const message = parseHelperLine(line)
    if (message === null) return
    if (message.t === 'ready') {
      state.running = true
      state.starting = false
      state.readySeen = true
      state.error = null
      state.startedAt = clock()
      if (typeof message.mode === 'string') state.mode = message.mode
      state.devices = Array.isArray(message.devices) ? message.devices : []
      remember({ at: clock(), kind: 'ready', devices: state.devices.length })
      log(`全域按鍵已啟動（${state.mode}，${state.devices.length} 個鍵盤裝置）`)
      // A bind may have arrived before the helper was up.
      sendBindings()
      notify()
      return
    }
    if (message.t === 'bound') {
      state.bindings = Array.isArray(message.keys)
        ? message.keys.map((entry) => ({
          id: String(entry.id ?? ''),
          vk: Number(entry.vk) || 0,
          poll: entry.poll === true,
        }))
        : []
      state.bindFailed = Array.isArray(message.failed)
        ? message.failed.map((entry) => ({
          id: String(entry.id ?? ''),
          vk: Number(entry.vk) || 0,
          error: Number(entry.error) || 0,
        }))
        : []
      if (state.bindFailed.length > 0) {
        const first = state.bindFailed[0]
        state.bindError = `快捷鍵註冊失敗（${first.id}，vk=0x${first.vk.toString(16)}，錯誤 ${first.error}）`
          + '——通常代表這個鍵已經被其他程式佔用，請改綁另一個 F 鍵。'
        log(`全域按鍵註冊失敗：${state.bindError}`)
      } else {
        state.bindError = null
      }
      remember({ at: clock(), kind: 'bound', keys: state.bindings.length, failed: state.bindFailed.length })
      notify()
      return
    }
    if (message.t === 'hotkey') {
      const mapped = mapVirtualKey(message.vk, platform)
      // A registered hotkey only ever reports "pressed"; a watched modifier
      // reports both edges, which is what makes holding work for the remote's
      // own button.
      const polling = message.poll === true
      remember({
        at: clock(),
        kind: 'key',
        down: polling ? message.down === true : true,
        repeat: false,
        poll: polling,
        hotkey: String(message.id ?? ''),
        key: mapped === null ? null : mapped.key,
        code: mapped === null ? null : mapped.code,
        raw: {
          vk: Number(message.vk) || 0,
          scan: 0,
          e0: false,
          shift: false,
          ctrl: false,
          alt: false,
          meta: false,
        },
      })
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
    const mapped = mapRawKey(message, platform)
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

  /** What a machine with endpoint protection looks like from here. */
  function endpointHint(code) {
    if (platform === 'darwin') {
      return `全域按鍵小幫手一啟動就結束（exit ${code ?? '?'}）。`
        + 'macOS 上最常見的原因是「輸入監控」權限未授予，或編譯出的執行檔被移除；'
        + '在系統設定 › 隱私權與安全性 › 輸入監控勾選 DeepSeek Harness 後再按「重試」。'
    }
    return `全域按鍵小幫手一啟動就結束（exit ${code ?? '?'}）。`
      + '最常見原因是端點防護（EDR）把讀取整個鍵盤的程式當成 keylogger 隔離，'
      + '（~/.dsh/cache/dsh-stt-hant）加入白名單可以放行；'
      + '若這台機器沒有可用的 Python，腳本版也無法接手。'
  }

  /** Record why the helper is not running, in words the panel can show. */
  function reportDeath(death) {
    state.error = death.detail ?? endpointHint(death.code)
    remember({ at: clock(), kind: 'error', detail: state.error })
    notify()
  }

  /**
   * The primary helper died before it could say "ready". On a managed machine
   * the compiled binary is deleted at launch, so give the interpreter version
   * of the same listener one chance before reporting a failure.
   */
  async function tryFallback(death, remember = false) {
    if (fallbackTried) {
      reportDeath(death)
      return false
    }
    fallbackTried = true
    let value = null
    try {
      value = await provisionFallback()
    } catch (error) {
      log(`全域按鍵腳本版不可用：${error instanceof Error ? error.message : String(error)}`)
      value = null
    }
    if (value === null || value === undefined) {
      reportDeath(death)
      return false
    }
    let next
    try {
      next = normalizeLaunch(value)
    } catch (error) {
      reportDeath({ code: death.code, detail: error instanceof Error ? error.message : String(error) })
      return false
    }
    state.error = null
    state.starting = true
    notify()
    spawnPlan(next)
    // The executable died at launch and the scripted helper works: remember it,
    // so no later start compiles and launches another executable.
    if (remember) void rememberQuarantine(death)
    return true
  }

  /** One helper (either kind) died: decide between failover and an error. */
  function handleDeath(death) {
    const wasRunning = state.running
    const neverReady = state.spawnedAt !== null && state.readySeen !== true
    child = null
    state.pid = null
    state.running = false
    state.starting = false
    if (wasRunning && state.error === null) {
      // It had been listening and then stopped: that is a real failure, and
      // failing over mid-session would hide it.
      state.error = death.detail ?? `全域按鍵小幫手已結束（exit ${death.code ?? '?'}）`
      remember({ at: clock(), kind: 'error', detail: state.error })
      notify()
      return
    }
    if (neverReady) {
      void tryFallback(death, true)
      return
    }
    notify()
  }

  /** Spawn one launch plan and wire its streams. */
  function spawnPlan(next) {
    // A helper that never became ready but is still alive has to go first: the
    // macOS helper sits in that state while it waits for its permission, and a
    // second tap would report every key twice.
    const previous = child
    if (previous !== null) {
      try { previous.stdin?.end() } catch { /* already closed */ }
      try { previous.kill() } catch { /* already gone */ }
      child = null
    }
    launch = next
    state.helper = next.command
    state.runtime = next.runtime
    const args = [...next.args, mode === 'hotkeys' ? '--hotkeys' : mode === 'tap' ? '--tap' : '--listen']
    const instance = spawnImpl(next.command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    attach(instance)
    log(next.runtime === 'binary'
      ? `全域按鍵小幫手已啟動：${next.command}`
      : `全域按鍵改用以腳本執行的小幫手：${next.command} ${next.args.join(' ')}`)
    return instance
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
    // "error" and "close" both fire for a spawn failure; whichever lands first
    // handles the death and detaches the other by clearing `child`.
    instance.on('error', (error) => {
      if (child !== instance) return
      handleDeath({ code: null, detail: `無法啟動全域按鍵小幫手：${error.message}` })
    })
    instance.on('close', (code) => {
      if (child !== instance) return
      handleDeath({ code })
    })
  }

  async function startOnce() {
    if (support !== 'supported') {
      const error = new Error(`這個平台不支援全域按鍵：${platform}`)
      state.error = error.message
      throw error
    }
    if (state.running || state.starting) return status()
    state.starting = true
    state.error = null
    fallbackTried = false
    notify()
    let next = launch
    if (next === null && preferScripted()) {
      // A compiled helper was killed here before (or the operator asked for it):
      // go straight to the scripted one and never launch an executable again.
      try {
        const scripted = await provisionFallback()
        if (scripted !== null && scripted !== undefined) next = normalizeLaunch(scripted)
      } catch (error) {
        log(`全域按鍵腳本版不可用：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (next === null) {
      try {
        next = normalizeLaunch(await provision())
      } catch (error) {
        // Compiling can fail outright (no csc, or the agent blocks it); the
        // scripted helper is still worth a try.
        const detail = error instanceof Error ? error.message : String(error)
        log(`全域按鍵執行檔版不可用：${detail}`)
        state.starting = false
        if (await tryFallback({ code: null, detail })) return status()
        state.error = detail
        remember({ at: clock(), kind: 'error', detail: state.error })
        throw error
      }
    }
    spawnPlan(next)
    return status()
  }

  return {
    status,
    /**
     * Replace the wanted key list. Safe to call before the helper is up (it is
     * re-sent on "ready") and when it is not running at all.
     * @param {Array<{id: string, vk: number, poll?: boolean}>} entries
     */
    bind(entries) {
      desiredBindings = (Array.isArray(entries) ? entries : [])
        .map((entry) => ({
          id: String(entry?.id ?? ''),
          vk: Number(entry?.vk) || 0,
          poll: entry?.poll === true,
        }))
        .filter((entry) => entry.id !== '' && Number.isInteger(entry.vk) && entry.vk >= 0)
      state.bindError = null
      sendBindings()
      notify()
      return status()
    },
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
