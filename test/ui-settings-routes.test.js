import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerUiSettingsRoutes } from '../index.js'
import { createUiSettings } from '../lib/ui-settings.js'

const createScope = () => {
  const routes = []
  return {
    routes,
    scope: {
      webServer: { register(route) { routes.push(route); return () => undefined } },
      effect(run) { return run() },
    },
  }
}

const call = (route, { method = 'GET', body } = {}) => new Promise((resolve) => {
  const response = {
    headersSent: false,
    writeHead(code, headers) { this.code = code; this.headers = headers },
    end(payload) { resolve({ code: this.code, body: String(payload) }) },
  }
  const listeners = new Map()
  const request = {
    method,
    url: route.path,
    headers: { host: '127.0.0.1:3080' },
    resume() {},
    destroy() {},
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return this
    },
  }
  void route.handler(request, response)
  if (body !== undefined) {
    setTimeout(() => {
      for (const listener of listeners.get('data') ?? []) listener(Buffer.from(JSON.stringify(body)))
      for (const listener of listeners.get('end') ?? []) listener()
    }, 0)
  }
})

test('the UI-settings route reads and updates the sidebar placement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-stt-hant-ui-routes-'))
  try {
    const settings = createUiSettings({ cacheDir: dir })
    const { scope, routes } = createScope()
    registerUiSettingsRoutes(scope, settings, () => {})
    const route = routes.find((entry) => entry.path.endsWith('/ui-settings'))
    assert.ok(route, 'ui-settings route registered')

    const initial = await call(route)
    assert.equal(initial.code, 200)
    assert.deepEqual(JSON.parse(initial.body), { settings: { sidebarPlacement: 'more' } })

    const updated = await call(route, { method: 'POST', body: { sidebarPlacement: 'sidebar' } })
    assert.equal(updated.code, 200)
    assert.deepEqual(JSON.parse(updated.body), { settings: { sidebarPlacement: 'sidebar' } })

    const wrongMethod = await call(route, { method: 'DELETE' })
    assert.equal(wrongMethod.code, 405)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
