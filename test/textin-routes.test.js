import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerInjectRoutes, HOST_VERSION } from '../index.js'

/** Collect the routes a fake web server receives. */
function createScope() {
  const routes = []
  const scope = {
    webServer: {
      register(route) { routes.push(route); return () => undefined },
    },
    effect(run) { return run() },
  }
  return { scope, routes }
}

/** Minimal node:http request/response doubles, with an optional JSON body. */
function call(route, { method = 'GET', url = route.path, headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const response = {
      headersSent: false,
      writeHead(code, values) { this.code = code; this.headers = values },
      end(payload) { resolve({ code: this.code, headers: this.headers, body: payload }) },
    }
    const listeners = new Map()
    const request = {
      method,
      url,
      headers: { host: '127.0.0.1:3080', ...headers },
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
}

function createBridge(overrides = {}) {
  const calls = []
  const bridge = {
    status: () => ({ platform: 'win32', support: 'supported', helper: 'C:/cache/textin.exe', error: null, last: null }),
    inject: async (text, settings) => {
      calls.push({ text, settings })
      return {
        ok: true, method: 'paste', clipboardRestored: true, pasteMs: 12, restoreMs: 8, detail: '剪貼簿貼上（剪貼簿已還原）', chars: text.length, ms: 40,
      }
    },
    dispose() {},
    ...overrides,
  }
  return { bridge, calls }
}

const parse = (response) => JSON.parse(String(response.body))

test('the inject route answers status on GET and injects on POST', async () => {
  const { scope, routes } = createScope()
  const { bridge, calls } = createBridge()
  registerInjectRoutes(scope, bridge, () => {})
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/stt-hant/inject')

  const status = await call(routes[0])
  assert.equal(status.code, 200)
  assert.equal(parse(status).support, 'supported')
  assert.equal(parse(status).hostVersion, HOST_VERSION)

  const injected = await call(routes[0], { method: 'POST', body: { text: '繁體注入 ✅', mode: 'type', restoreDelayMs: 300 } })
  assert.equal(injected.code, 200)
  const answer = parse(injected)
  assert.equal(answer.ok, true)
  assert.equal(answer.method, 'paste')
  assert.equal(answer.chars, 6)
  assert.equal(answer.support, 'supported')
  assert.deepEqual(calls, [{ text: '繁體注入 ✅', settings: { mode: 'type', restoreDelayMs: 300 } }])
})

test('the inject route refuses empty text, wrong methods, and foreign origins', async () => {
  const { scope, routes } = createScope()
  const { bridge, calls } = createBridge()
  registerInjectRoutes(scope, bridge, () => {})
  const route = routes[0]

  const empty = await call(route, { method: 'POST', body: { text: '   ' } })
  assert.equal(empty.code, 400)
  assert.match(parse(empty).error, /text is required/)

  const missing = await call(route, { method: 'POST', body: {} })
  assert.equal(missing.code, 400)

  const wrong = await call(route, { method: 'PUT', body: { text: 'x' } })
  assert.equal(wrong.code, 405)

  const foreign = await call(route, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { text: 'x' } })
  assert.equal(foreign.code, 403)
  assert.equal(calls.length, 0, 'nothing is injected for a rejected request')
})

test('a failing injection answers 502 with the helper detail', async () => {
  const { scope, routes } = createScope()
  const { bridge } = createBridge({
    inject: async () => { throw new Error('寫入剪貼簿失敗（可能被其他程式獨占）') },
    status: () => ({ platform: 'win32', support: 'supported', helper: null, error: '寫入剪貼簿失敗（可能被其他程式獨占）', last: null }),
  })
  const warnings = []
  registerInjectRoutes(scope, bridge, (line) => warnings.push(line))
  const failed = await call(routes[0], { method: 'POST', body: { text: '測試' } })
  assert.equal(failed.code, 502)
  assert.equal(parse(failed).ok, false)
  assert.match(parse(failed).error, /寫入剪貼簿失敗/)
  assert.ok(warnings.some((line) => line.includes('文字注入失敗')))
})

test('the inject route defaults mode and restore delay', async () => {
  const { scope, routes } = createScope()
  const { bridge, calls } = createBridge()
  registerInjectRoutes(scope, bridge, () => {})
  await call(routes[0], { method: 'POST', body: { text: '測試', mode: 'bogus', restoreDelayMs: 'x' } })
  assert.deepEqual(calls[0].settings, { mode: 'auto', restoreDelayMs: 250 })
})
