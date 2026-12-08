import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { registerGlobalKeyRoutes, HOST_VERSION } from '../index.js'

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

/** Minimal node:http request/response doubles. */
function call(route, { method = 'GET', url = route.path, body = null } = {}) {
  return new Promise((resolve) => {
    const response = new EventEmitter()
    response.headersSent = false
    response.writeHead = function writeHead(code, values) { this.code = code; this.headers = values }
    response.write = () => true
    response.end = (payload) => resolve({ code: response.code, headers: response.headers, body: payload })
    const request = new EventEmitter()
    request.method = method
    request.url = url
    request.headers = { host: '127.0.0.1:3080' }
    request.resume = () => {}
    request.destroy = () => {}
    void route.handler(request, response)
    if (body !== null) request.emit('data', Buffer.from(JSON.stringify(body)))
    request.emit('end')
  })
}

/** A manager double: the routes only call status/start/stop/subscribe. */
function createKeys(overrides = {}) {
  const calls = []
  const listeners = new Set()
  const keys = {
    status: () => ({
      platform: 'win32', support: 'supported', running: true, starting: false,
      helper: 'C:/cache/global-key.exe', error: null, devices: [], recent: [], seq: 1,
    }),
    start: async () => { calls.push('start'); return keys.status() },
    stop: async () => { calls.push('stop'); return keys.status() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    ...overrides,
  }
  return { keys, calls, listeners }
}

const parse = (response) => JSON.parse(String(response.body))

test('the key routes expose status, start and stop', async () => {
  const { scope, routes } = createScope()
  const { keys, calls } = createKeys()
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'win32' })
  const byPath = new Map(routes.map((route) => [route.path, route]))
  assert.deepEqual([...byPath.keys()].sort(), [
    '/stt-hant/keys/bind',
    '/stt-hant/keys/classify',
    '/stt-hant/keys/events',
    '/stt-hant/keys/start',
    '/stt-hant/keys/status',
    '/stt-hant/keys/stop',
  ])

  const status = await call(byPath.get('/stt-hant/keys/status'))
  assert.equal(status.code, 200)
  assert.equal(parse(status).support, 'supported')
  assert.equal(parse(status).hostVersion, HOST_VERSION)

  const started = await call(byPath.get('/stt-hant/keys/start'), { method: 'POST' })
  assert.equal(started.code, 200)
  assert.equal(parse(started).ok, true)
  const stopped = await call(byPath.get('/stt-hant/keys/stop'), { method: 'POST' })
  assert.equal(stopped.code, 200)
  assert.deepEqual(calls, ['start', 'stop'])
})

test('the key routes refuse the wrong methods', async () => {
  const { scope, routes } = createScope()
  const { keys, calls } = createKeys()
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'win32' })
  const byPath = new Map(routes.map((route) => [route.path, route]))

  const put = await call(byPath.get('/stt-hant/keys/status'), { method: 'PUT' })
  assert.equal(put.code, 405)
  const get = await call(byPath.get('/stt-hant/keys/start'), { method: 'GET' })
  assert.equal(get.code, 405)
  const post = await call(byPath.get('/stt-hant/keys/stop'), { method: 'GET' })
  assert.equal(post.code, 405)
  const bind = await call(byPath.get('/stt-hant/keys/bind'), { method: 'GET' })
  assert.equal(bind.code, 405)
  assert.deepEqual(calls, [], 'a refused request never starts or stops the helper')
})

test('the panel’s bindings become hotkeys, and a lone modifier is watched instead', async () => {
  const { scope, routes } = createScope()
  const bound = []
  const { keys } = createKeys({
    bind: (entries) => {
      bound.push(entries)
      return keys.status()
    },
  })
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'win32' })
  const route = routes.find((candidate) => candidate.path === '/stt-hant/keys/bind')
  const response = await call(route, {
    method: 'POST',
    body: {
      keys: [
        { slot: 'toggle', key: 'F9', code: 'F9' },
        { slot: 'stop', key: 'Control', code: 'ControlRight' },
      ],
    },
  })
  assert.equal(response.code, 200)
  const payload = parse(response)
  assert.deepEqual(payload.registered, [
    { id: 'toggle', vk: 0x78 },
    { id: 'stop', vk: 0xa3, poll: true },
  ])
  assert.deepEqual(payload.skipped, [], 'a modifier is watched, not dropped')
  assert.deepEqual(bound[0], [
    { id: 'toggle', vk: 0x78 },
    { id: 'stop', vk: 0xa3, poll: true },
  ])
})

test('the classify route answers for a key without registering anything', async () => {
  const { scope, routes } = createScope()
  const bound = []
  const { keys } = createKeys({
    bind: (entries) => {
      bound.push(entries)
      return keys.status()
    },
  })
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'win32' })
  const route = routes.find((candidate) => candidate.path === '/stt-hant/keys/classify')
  const response = await call(route, {
    method: 'POST',
    body: {
      keys: [
        { key: 'F9', code: 'F9' },
        { key: 'Control', code: 'ControlRight' },
        { key: 'AudioVolumeUp', code: 'AudioVolumeUp' },
        { key: 'Unidentified', code: 'Power' },
      ],
    },
  })
  assert.equal(response.code, 200)
  const payload = parse(response)
  assert.equal(payload.platform, 'win32')
  assert.deepEqual(payload.results, [
    // An ordinary key becomes a RegisterHotKey shortcut.
    { key: 'F9', code: 'F9', hotkey: true, vk: 0x78, poll: false },
    // A lone modifier cannot be a hotkey, but it can be watched.
    { key: 'Control', code: 'ControlRight', hotkey: false, vk: 0xa3, poll: true },
    // A key the OS keeps for itself cannot be a hotkey either, but the helper can
    // still ask Windows about its state — that is what makes it usable at all.
    { key: 'AudioVolumeUp', code: 'AudioVolumeUp', hotkey: false, vk: 0xaf, poll: true },
    // A key with no virtual key at all is reported as unreachable, not guessed.
    { key: 'Unidentified', code: 'Power', hotkey: false, vk: null, poll: false },
  ])
  assert.deepEqual(bound, [], 'classifying a key never registers it')
  assert.equal(payload.hostVersion, HOST_VERSION)
})

test('on macOS the same binding becomes a Carbon key code, and a modifier is ordinary', async () => {
  const { scope, routes } = createScope()
  const bound = []
  const { keys } = createKeys({
    bind: (entries) => {
      bound.push(entries)
      return keys.status()
    },
  })
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'darwin' })
  const route = routes.find((candidate) => candidate.path === '/stt-hant/keys/bind')
  const response = await call(route, {
    method: 'POST',
    body: {
      keys: [
        { slot: 'toggle', key: 'F9', code: 'F9' },
        { slot: 'stop', key: 'Control', code: 'ControlRight' },
      ],
    },
  })
  assert.equal(response.code, 200)
  const payload = parse(response)
  // A listen-only tap reports press *and* release for a modifier, so the right
  // Ctrl is registered like any other key instead of being polled.
  assert.deepEqual(payload.registered, [
    { id: 'toggle', vk: 0x65 },
    { id: 'stop', vk: 0x3e },
  ])
  assert.deepEqual(payload.skipped, [], 'nothing is dropped on macOS')
  assert.deepEqual(bound[0], [
    { id: 'toggle', vk: 0x65 },
    { id: 'stop', vk: 0x3e },
  ])
})

test('a helper that cannot start answers 502 with the reason', async () => {
  const { scope, routes } = createScope()
  const { keys } = createKeys({
    start: async () => { throw new Error('全域按鍵小幫手編譯失敗：被端點防護攔截') },
  })
  const warnings = []
  registerGlobalKeyRoutes(scope, keys, (line) => warnings.push(line), { platform: 'win32' })
  const start = routes.find((route) => route.path === '/stt-hant/keys/start')
  const failed = await call(start, { method: 'POST' })
  assert.equal(failed.code, 502)
  assert.equal(parse(failed).ok, false)
  assert.match(parse(failed).error, /端點防護/)
  assert.ok(warnings.some((line) => line.includes('全域按鍵啟動失敗')))
})

test('the event stream pushes the current status on connect', async () => {
  const { scope, routes } = createScope()
  const { keys, listeners } = createKeys()
  registerGlobalKeyRoutes(scope, keys, () => {}, { platform: 'win32' })
  const events = routes.find((route) => route.path === '/stt-hant/keys/events')
  const frames = []
  const response = new EventEmitter()
  response.headersSent = false
  response.writeHead = function writeHead(code, values) { this.code = code; this.headers = values }
  response.write = (chunk) => { frames.push(String(chunk)); return true }
  response.end = () => {}
  const request = { method: 'GET', url: events.path, headers: { host: '127.0.0.1:3080' }, resume() {}, destroy() {}, on() { return this } }
  void events.handler(request, response)
  assert.equal(response.code, 200)
  assert.match(response.headers['content-type'], /text\/event-stream/)
  assert.equal(frames.length, 1, 'the first frame is written immediately')
  assert.match(frames[0], /^data: /)
  assert.equal(JSON.parse(frames[0].replace(/^data: /, '')).support, 'supported')
  assert.equal(listeners.size, 1, 'the client subscribes for later key events')
  response.emit('close')
  assert.equal(listeners.size, 0, 'closing the stream unsubscribes')
})
