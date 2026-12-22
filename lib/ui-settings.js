/**
 * Panel-owned UI preferences. The sidebar entry is the first one: the console
 * is a low-frequency surface, so its launcher defaults to the sidebar's More
 * menu and the panel can put it back in the main list. DSH's own pin state is
 * memory-only, so this preference lives next to the conversion settings and
 * survives a plugin reload.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Where the console may put its sidebar launcher. */
export const SIDEBAR_PLACEMENTS = Object.freeze(['more', 'sidebar'])

/**
 * Validate one UI-settings object, falling back per field.
 * @param raw - stored or posted settings.
 * @param fallback - current settings used for invalid/missing fields.
 * @param warn - receives one message per dropped value.
 * @returns validated settings.
 */
export function normalizeUiSettings(raw, fallback, warn = () => {}) {
  const base = { ...fallback }
  if (raw === undefined || raw === null) return base
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn('[dsh-stt-hant] UI 設定必須是物件，已忽略')
    return base
  }
  const placement = raw.sidebarPlacement === undefined ? base.sidebarPlacement : raw.sidebarPlacement
  if (SIDEBAR_PLACEMENTS.includes(placement)) return { sidebarPlacement: placement }
  if (raw.sidebarPlacement !== undefined) {
    warn('[dsh-stt-hant] sidebarPlacement 必須是 "more" 或 "sidebar"，已忽略')
  }
  return { sidebarPlacement: base.sidebarPlacement }
}

/**
 * Own the persisted UI preferences.
 * @param options - storage and diagnostics.
 * @returns manager with load/snapshot/update.
 */
export function createUiSettings(options = {}) {
  const warn = options.warn ?? (() => {})
  const cacheDir = options.cacheDir ?? join(homedir(), '.dsh', 'cache', 'dsh-stt-hant')
  const settingsPath = options.settingsPath ?? join(cacheDir, 'ui-settings.json')
  const defaults = normalizeUiSettings(options.defaults ?? {}, { sidebarPlacement: 'more' }, warn)

  let current = defaults
  let loading = null

  /** Load persisted overrides once; the default stays in effect until then. */
  const load = async () => {
    if (loading !== null) return await loading
    loading = (async () => {
      try {
        const parsed = JSON.parse(await readFile(settingsPath, 'utf8'))
        current = normalizeUiSettings(parsed, current, warn)
      } catch { /* first run: keep the default */ }
    })()
    await loading
  }

  /** Current validated settings, safe to serialize. */
  const snapshot = () => ({ ...current })

  /** Merge and persist one partial update. */
  const update = async (patch) => {
    const next = normalizeUiSettings(patch, current, warn)
    current = next
    try {
      await mkdir(dirname(settingsPath), { recursive: true })
      await writeFile(settingsPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
    } catch (error) {
      warn(`[dsh-stt-hant] 無法儲存 UI 設定：${error instanceof Error ? error.message : String(error)}`)
    }
    return snapshot()
  }

  return { load, snapshot, update }
}
