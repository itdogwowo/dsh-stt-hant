import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUiSettings, normalizeUiSettings } from '../lib/ui-settings.js'

test('the sidebar entry starts inside More, and its position survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-stt-hant-ui-'))
  try {
    const settings = createUiSettings({ cacheDir: dir })
    await settings.load()
    assert.deepEqual(settings.snapshot(), { sidebarPlacement: 'more' })

    assert.deepEqual(await settings.update({ sidebarPlacement: 'sidebar' }), { sidebarPlacement: 'sidebar' })
    assert.match(await readFile(join(dir, 'ui-settings.json'), 'utf8'), /"sidebarPlacement": "sidebar"/)

    const reopened = createUiSettings({ cacheDir: dir })
    await reopened.load()
    assert.deepEqual(reopened.snapshot(), { sidebarPlacement: 'sidebar' })

    await reopened.update({ sidebarPlacement: 'more' })
    assert.deepEqual(reopened.snapshot(), { sidebarPlacement: 'more' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an invalid placement falls back instead of throwing', () => {
  const warnings = []
  const fallback = { sidebarPlacement: 'more' }
  assert.deepEqual(normalizeUiSettings(undefined, fallback), fallback)
  assert.deepEqual(normalizeUiSettings({ sidebarPlacement: 'sidebar' }, fallback), { sidebarPlacement: 'sidebar' })
  assert.deepEqual(normalizeUiSettings({ sidebarPlacement: 'left' }, fallback, (message) => warnings.push(message)), fallback)
  assert.equal(warnings.length, 1)
})
