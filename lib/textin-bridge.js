/**
 * Host-side manager for the text injection helper.
 *
 * The panel records with the browser microphone, the host recognises and
 * converts the text, and this module types it into whatever window has the
 * focus — the "dictate into any app" half of the plugin. The helper is a
 * short-lived native program shipped as source and compiled on first use with
 * the in-box toolchain, exactly like the ATVV capture helper: no installed
 * application, no login item, nothing outside the plugin cache directory.
 *
 * The helper is one-shot on purpose. It owns the clipboard for a few dozen
 * milliseconds (back up, paste, restore) and exits, so there is no daemon to
 * supervise, no state to leak, and a crashed injection cannot wedge the next
 * one. Injections are serialised here because two concurrent pastes would
 * fight over the same clipboard.
 *
 * Windows and macOS are supported. Windows uses SendInput and a plain-text
 * clipboard backup; macOS uses CGEventPost and a full pasteboard snapshot, and
 * needs the one-time Accessibility permission (macOS attributes that grant to
 * the responsible application, which is DSH, not the helper binary — see
 * docs/DETAIL.md). Other platforms answer with a clear error instead of
 * pretending to work.
 */
import { spawn as spawnProcess, execFile as execFileProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultCacheDir, findCsc } from './native-bridge.js'
import { findExecutable } from './global-key-bridge.js'

/** How much of this platform the plugin can support today. */
export const TEXTIN_SUPPORT = Object.freeze({
  win32: 'supported',
  darwin: 'supported',
})

/** What each platform compiles: source file and the binary name it produces. */
const HELPER = Object.freeze({
  win32: { source: '../native/textin.cs', binary: 'textin.exe' },
  darwin: { source: '../native/textin.swift', binary: 'textin' },
})

/** Longest text one injection accepts; a transcript is far below this. */
export const MAX_INJECT_CHARS = 20_000

/** How long one helper run may take before it is killed. */
const INJECT_TIMEOUT_MS = 15_000

/** @returns 'supported' | 'planned' | 'unsupported' for one platform id. */
export function textinSupportFor(platform) {
  return TEXTIN_SUPPORT[platform] ?? 'unsupported'
}

/** The helper source shipped for one platform, or null when there is none. */
export function defaultTextinSourceFor(platform) {
  const entry = HELPER[platform]
  return entry === undefined ? null : fileURLToPath(new URL(entry.source, import.meta.url))
}

/** The executable name the helper compiles to on one platform. */
export function defaultTextinBinaryName(platform) {
  return HELPER[platform]?.binary ?? 'textin'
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
 * Compile the C# helper with the in-box csc.exe. Unlike the ATVV helper this
 * one needs no WinRT metadata: it only calls user32/kernel32, so the reference
 * set is empty and the compile is a few hundred milliseconds.
 */
async function provisionWindows({ sourcePath, cacheDir, execFile, clock, cscPath }) {
  const prebuilt = process.env.DSH_STT_HANT_TEXTIN || join(dirname(sourcePath), 'textin.exe')
  if (await isFile(prebuilt)) return prebuilt

  const source = await readFile(sourcePath, 'utf8')
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16)
  const binDir = join(cacheDir, 'native', hash)
  const binPath = join(binDir, 'textin.exe')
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
          `文字注入小幫手編譯失敗：${detail}`
          + '（若被端點防護攔截，可手動編譯 native/textin.cs，或用 DSH_STT_HANT_TEXTIN 指向它。）',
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
 * The module cache is pinned inside the cache slot: its default lives in the
 * per-user temp directory, which a sandboxed host — and this workspace's own
 * file policy — may refuse to write (the same reason the global-key helper does
 * it). Compilation is cached by the source hash, so editing textin.swift gets a
 * fresh binary and an untouched one is never rebuilt.
 */
async function provisionDarwin({ sourcePath, cacheDir, execFile, clock, swiftcPath }) {
  const prebuilt = process.env.DSH_STT_HANT_TEXTIN
  if (typeof prebuilt === 'string' && prebuilt !== '' && await isFile(prebuilt)) return prebuilt
  const sibling = join(dirname(sourcePath), 'textin')
  if (await isFile(sibling)) return sibling

  const source = await readFile(sourcePath, 'utf8')
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16)
  const binDir = join(cacheDir, 'native', hash)
  const binPath = join(binDir, 'textin')
  if (await isFile(binPath)) return binPath

  await mkdir(binDir, { recursive: true })
  const swiftc = swiftcPath
    ?? findExecutable(['swiftc'])
    ?? (existsSync('/usr/bin/swiftc') ? '/usr/bin/swiftc' : null)
  if (swiftc === null) {
    throw new Error(
      '找不到 swiftc：macOS 的文字注入小幫手要用 Xcode Command Line Tools 編譯，'
      + '先在終端機執行 `xcode-select --install`，裝好後再試一次。',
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
          `文字注入小幫手編譯失敗：${detail}`
          + '（需要 Xcode Command Line Tools；也可用 DSH_STT_HANT_TEXTIN 指向事先編好的執行檔。）',
        ))
      } else resolve()
    })
  })
  await rename(tmp, binPath)
  return binPath
}

/**
 * Compile the injection helper into a content-addressed cache slot.
 * @param {object} options - platform, paths and injected process helpers.
 * @returns {Promise<string>} absolute path to an executable helper.
 */
export async function provisionTextinHelper(options) {
  const { platform } = options
  if (platform === 'win32') return await provisionWindows(options)
  if (platform === 'darwin') return await provisionDarwin(options)
  throw new Error(`不支援的平台：${platform}`)
}

/** Parse the helper's one-line JSON answer; tolerate stray diagnostics. */
export function parseHelperOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue
    try {
      const parsed = JSON.parse(lines[index])
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch { /* keep looking */ }
  }
  return null
}

/**
 * Create one injection manager. Tests inject `platform`, `provision`, `spawn`,
 * `clock`, `cacheDir`, and `execFile`; production uses the real ones.
 * @param {object} [options]
 * @returns {object} manager with status/inject/dispose.
 */
export function createTextinBridge(options = {}) {
  const platform = options.platform ?? process.platform
  const support = textinSupportFor(platform)
  const cacheDir = options.cacheDir ?? defaultCacheDir()
  const inboxDir = options.inboxDir ?? join(cacheDir, 'inject')
  const sourcePath = options.sourcePath ?? defaultTextinSourceFor(platform)
  const execFile = options.execFile ?? execFileProcess
  const spawnImpl = options.spawn ?? spawnProcess
  const clock = options.clock ?? Date.now
  const log = options.log ?? (() => {})
  const provision = options.provision ?? (() => provisionTextinHelper({ platform, sourcePath, cacheDir, execFile, clock }))

  const state = {
    platform,
    support,
    helper: null,
    error: null,
    provisioning: false,
    last: null, // { at, ok, method, chars, ms }
  }

  /**
   * Compile (once) and remember the helper. A macOS compile can take tens of
   * seconds on a cold module cache, so the host warms it at startup: a paste
   * that waited for the compiler would land in whatever window is focused by
   * the time the binary exists. Concurrent callers share one compile.
   */
  let provisionPromise = null
  async function ensureHelper() {
    if (state.helper !== null) return state.helper
    if (provisionPromise === null) {
      state.provisioning = true
      provisionPromise = (async () => {
        try {
          const helper = await provision()
          state.helper = helper
          state.error = null
          return helper
        } catch (error) {
          state.error = error instanceof Error ? error.message : String(error)
          throw error
        } finally {
          state.provisioning = false
          provisionPromise = null
        }
      })()
    }
    return await provisionPromise
  }

  /** One injection at a time: two pastes would fight over the clipboard. */
  let queue = Promise.resolve()

  /** Write the text to a private file; argv is not a safe channel for UTF-8. */
  async function writeInbox(text) {
    await mkdir(inboxDir, { recursive: true })
    const path = join(inboxDir, `in-${clock()}-${process.pid}.txt`)
    await writeFile(path, text, 'utf8')
    return path
  }

  /** Run the helper once and resolve with its parsed answer. */
  function runHelper(helper, args) {
    return new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const child = spawnImpl(helper, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* already gone */ }
        finish(new Error('文字注入小幫手沒有回應（逾時）'))
      }, INJECT_TIMEOUT_MS)
      timer.unref?.()
      child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
      child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
      child.on('error', (error) => finish(new Error(`無法啟動文字注入小幫手：${error.message}`)))
      child.on('close', (code) => {
        const parsed = parseHelperOutput(stdout)
        if (parsed === null) {
          const detail = stderr.trim().split('\n').slice(-3).join(' ') || `exit ${code}`
          finish(new Error(`文字注入小幫手沒有回報結果：${detail}`))
          return
        }
        if (parsed.ok !== true) {
          finish(new Error(String(parsed.detail ?? '文字注入失敗')))
          return
        }
        finish(null, parsed)
      })
    })
  }

  async function injectOnce(text, settings) {
    const started = clock()
    const helper = await ensureHelper()
    const path = await writeInbox(text)
    try {
      const parsed = await runHelper(helper, [
        '--text-file', path,
        '--mode', settings.mode,
        '--restore-delay', String(settings.restoreDelayMs),
      ])
      const result = {
        ok: true,
        method: typeof parsed.method === 'string' ? parsed.method : 'paste',
        clipboardRestored: parsed.clipboardRestored === true,
        pasteMs: Number(parsed.pasteMs) || 0,
        restoreMs: Number(parsed.restoreMs) || 0,
        detail: typeof parsed.detail === 'string' ? parsed.detail : '',
        chars: text.length,
        ms: clock() - started,
      }
      state.error = null
      state.last = { at: clock(), ok: true, method: result.method, chars: result.chars, ms: result.ms }
      log(`文字注入成功（${result.method}，${result.chars} 字，${result.ms} ms）`)
      return result
    } finally {
      await unlink(path).catch(() => {})
    }
  }

  return {
    status() {
      return {
        platform: state.platform,
        support: state.support,
        helper: state.helper,
        provisioning: state.provisioning,
        error: state.error,
        last: state.last,
      }
    },
    /** Compile the helper before it is needed. Never throws: status carries it. */
    async warm() {
      if (support !== 'supported') return null
      try {
        return await ensureHelper()
      } catch {
        return null
      }
    },
    /**
     * Type text into the focused window.
     * @param {string} text - the finished transcript.
     * @param {{ mode?: 'auto'|'paste'|'type', restoreDelayMs?: number }} [settings]
     */
    async inject(text, settings = {}) {
      const mode = settings.mode === 'paste' || settings.mode === 'type' ? settings.mode : 'auto'
      const restoreDelayMs = Number.isFinite(settings.restoreDelayMs)
        ? Math.min(5000, Math.max(0, Math.round(settings.restoreDelayMs)))
        : 250
      const run = async () => {
        if (support !== 'supported') {
          const error = new Error(`這個平台不支援文字注入：${platform}`)
          state.error = error.message
          throw error
        }
        if (typeof text !== 'string' || text.trim() === '') throw new Error('沒有可注入的文字')
        if (text.length > MAX_INJECT_CHARS) throw new Error(`文字太長（上限 ${MAX_INJECT_CHARS} 字）`)
        try {
          return await injectOnce(text, { mode, restoreDelayMs })
        } catch (error) {
          state.error = error instanceof Error ? error.message : String(error)
          state.last = { at: clock(), ok: false, method: null, chars: text.length, ms: null }
          throw error
        }
      }
      // Chain regardless of the previous outcome, so one failure cannot wedge
      // every later injection.
      const result = queue.then(run, run)
      queue = result.then(() => undefined, () => undefined)
      return await result
    },
    dispose() {
      state.helper = null
    },
  }
}
