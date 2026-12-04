import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const ROOT = new URL('..', import.meta.url)
const source = readFileSync(new URL('client.js', ROOT), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8'))

/**
 * Run the browser bundle enough to reach its factory: the file only touches
 * `window.__ModuleLoader__.load`, so a bare sandbox with that hook is enough.
 * @returns the module record the loader received.
 */
function loadRecord() {
  let record
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { record = value } } },
    console,
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(record, 'the bundle calls window.__ModuleLoader__.load')
  return record
}

/**
 * React stand-in: enough hooks to call the components once, without a DOM.
 * @param {Array<{type: string, props: object, children: unknown[]}>} [records]
 *   When given, every host element the components create is appended, so a test
 *   can assert on rendered text and attributes.
 */
function createReact(records, options = {}) {
  const noop = () => undefined
  // Effects are noops by default: the smoke tests only need the render pass.
  // A test that needs the polling runtime can ask for them to run once.
  const cleanups = []
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor(props) { this.props = props } },
    createElement(type, props, ...children) {
      // Render function components so a reference error in the panel body fails
      // the smoke test; class components (the error boundary) are skipped.
      if (typeof type === 'function' && !(type.prototype instanceof React.Component)) return type(props)
      if (typeof type === 'string' && records) records.push({ type, props: props ?? {}, children })
      return null
    },
    useCallback: (fn) => fn,
    useEffect: options.effects ? (fn) => { cleanups.push(fn()) } : noop,
    useRef: () => ({ current: undefined }),
    useState: (value) => [typeof value === 'function' ? value() : value, noop],
    useMemo: (fn) => fn(),
  }
  React.cleanups = cleanups
  return React
}

/** Fake Client context that records every registration instead of mounting it. */
function createContext(speech) {
  const state = { locale: 'zh', dictionaries: {}, slots: [], injected: [], speech }
  const effect = (fn) => (typeof fn === 'function' ? fn() : undefined)
  const ctx = {
    effect,
    inject(deps, callback) {
      state.injected.push(deps)
      const scope = { remote: { speech: state.speech }, effect }
      return callback(scope) ?? (() => undefined)
    },
    locale: {
      register(namespace, dicts) { state.dictionaries[namespace] = dicts; return () => undefined },
      bind(namespace) {
        return (key, params) => {
          const dict = state.dictionaries[namespace]?.[state.locale] ?? {}
          let text = dict[key] ?? key
          if (params) text = text.replace(/\{(\w+)\}/g, (whole, name) => (params[name] === undefined ? whole : String(params[name])))
          return text
        }
      },
    },
    remote: {},
    slots: {
      inject(owner, callback) {
        state.slots.push({ owner })
        const result = callback()
        return typeof result === 'function' ? result : () => undefined
      },
      register(entry, component) {
        state.slots.push({ entry, component })
        return () => undefined
      },
    },
  }
  return { ctx, state }
}

test('the bundle declares the package name the loader registers', () => {
  const record = loadRecord()
  assert.equal(record.id, manifest.name)
})

test('activate registers the dictionaries, the speech namespace, and both slots', () => {
  const record = loadRecord()
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact()
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(Array.from(plugin.inject), ['remote', 'slots', 'locale'])

  const { ctx, state } = createContext({ marker: true })
  plugin.apply(ctx)

  // Dictionaries: one namespace, both locales, identical key sets.
  const dicts = state.dictionaries['stt-hant']
  assert.ok(dicts, 'registers the stt-hant locale namespace')
  assert.deepEqual([...Object.keys(dicts)].sort(), ['en', 'zh'])
  const zhKeys = Object.keys(dicts.zh)
  const enKeys = Object.keys(dicts.en)
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), 'zh and en expose the same keys')
  for (const key of zhKeys) {
    assert.equal(typeof dicts.zh[key], 'string')
    assert.notEqual(dicts.zh[key], '', `zh.${key} is not empty`)
    assert.equal(typeof dicts.en[key], 'string')
    assert.notEqual(dicts.en[key], '', `en.${key} is not empty`)
  }

  // Optional services are injected contextually: the speech Remote namespace and
  // the layout service used to open the console from the composer control.
  const injected = JSON.parse(JSON.stringify(state.injected))
  assert.ok(injected.some((deps) => deps.length === 1 && deps[0] === 'remote.speech'), 'injects remote.speech')
  assert.ok(injected.some((deps) => deps.length === 1 && deps[0] === 'layout'), 'injects layout')

  const sidebar = state.slots.find((row) => row.entry?.name === 'sidebar.panellist')
  assert.ok(sidebar, 'registers the sidebar entry')
  assert.equal(sidebar.entry.id, 'stt-hant')
  assert.equal(sidebar.entry.locale, 'stt-hant')
  assert.equal(sidebar.entry.order, 40)
  assert.equal(typeof sidebar.entry.label, 'function')
  assert.equal(sidebar.entry.label(), '語音輸入')

  state.locale = 'en'
  assert.equal(sidebar.entry.label(), 'Traditional Chinese voice', 'label follows the active locale')

  const panel = state.slots.find((row) => row.entry?.name === 'main')
  assert.ok(panel, 'registers the main panel')
  assert.equal(panel.entry.key, 'stt-hant')
  assert.equal(panel.entry.locale, 'stt-hant')
  assert.equal(typeof panel.component, 'function')

  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  assert.ok(composer, 'registers the composer control')
  assert.equal(composer.entry.id, 'stt-hant-remote-voice')
  assert.equal(composer.entry.locale, 'stt-hant')
  assert.equal(typeof composer.component, 'function')
})

test('the console and composer render with the shared recording-key runtime', () => {
  const record = loadRecord()
  const panelElements = []
  const composerElements = []
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact(panelElements)
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext({ marker: true })
  plugin.apply(ctx)

  const panel = state.slots.find((row) => row.entry?.name === 'main')
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  assert.ok(panel && composer)
  assert.doesNotThrow(() => panel.component({ t: (key) => key }))
  const zh = state.dictionaries['stt-hant'].zh

  // The console carries the recording-key card, and the card names the input
  // device the keys will record from — a microphone alone is a full setup.
  assert.ok(
    panelElements.some((element) => element.children.includes(zh['recordingKeys.title'])),
    'the console renders the recording-key card',
  )
  assert.ok(
    panelElements.some((element) => String(element.children.join('')).includes(zh['mic.default'])),
    'the recording-key card shows the current input device',
  )
  assert.ok(
    panelElements.some((element) => element.children.includes(zh['recordingKeys.output'])),
    'the recording-key card offers the output target',
  )
  assert.ok(
    panelElements.some((element) => element.children.includes(zh['recordingKeys.outputDraft'])),
    'the output target lists the draft',
  )
  assert.ok(
    panelElements.some((element) => element.children.includes(zh['recordingKeys.outputFocused'])),
    'the output target lists the focused window',
  )
  assert.ok(
    panelElements.some((element) => element.children.includes(zh['recordingKeys.injectTest'])),
    'the recorder card offers the injection test',
  )

  // Re-run the composer with its own recorder: the control must report the
  // device and the key in its tooltip instead of a remote binding state.
  const composerPlugin = record.factory((name) => {
    if (name === 'react') return createReact(composerElements)
    throw new Error(`unexpected require: ${name}`)
  })
  const composerContext = createContext({ marker: true })
  composerPlugin.apply(composerContext.ctx)
  const composerEntry = composerContext.state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  assert.ok(composerEntry)
  assert.doesNotThrow(() => composerEntry.component({
    t: (key) => key,
    inputActions: { captureInsertion: () => null, insertText: () => true },
  }))

  const button = composerElements.find((element) => element.type === 'button' && element.props.className === 'stt-btn')
  assert.ok(button, 'the composer renders its control button')
  assert.match(button.props.title, new RegExp(zh['mic.default'].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the tooltip names the input device')
  assert.ok(String(button.props.title).includes('{') === false, 'no placeholder is left unreplaced')
})

test('the console is split into Use, Settings and Advanced areas', () => {
  const record = loadRecord()
  const elements = []
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact(elements)
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext({ marker: true })
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  assert.ok(panel)
  panel.component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  // Three tabs, one area open at a time. The inactive areas stay mounted so
  // switching tabs loses neither state nor the fetch already in flight.
  const tabs = elements.filter((element) => element.props?.role === 'tab')
  assert.deepEqual(
    tabs.map((element) => element.children[0]),
    [zh['tab.use'], zh['tab.settings'], zh['tab.advanced']],
  )
  assert.equal(tabs[0].props['aria-selected'], 'true', 'Use is the default area')
  assert.equal(tabs[1].props['aria-selected'], 'false')

  const panels = elements.filter((element) => element.props?.role === 'tabpanel')
  assert.equal(panels.length, 3)
  assert.equal(panels[0].props.hidden, false, 'the Use panel is visible')
  assert.equal(panels[1].props.hidden, true, 'the Settings panel is hidden')
  assert.equal(panels[2].props.hidden, true, 'the Advanced panel is hidden')

  // The Settings area is grouped into four cards, each with its own heading.
  for (const title of ['recordingKeys.title', 'output.title', 'section.providers', 'section.convert']) {
    assert.ok(
      elements.some((element) => element.children.includes(zh[title])),
      `the Settings area renders ${zh[title]}`,
    )
  }
  // Advanced keeps the optional remote and the diagnostics out of the way.
  for (const title of ['binding.title', 'remoteMic.title', 'panel.diagnostics', 'advanced.about']) {
    assert.ok(
      elements.some((element) => element.children.includes(zh[title])),
      `the Advanced area renders ${zh[title]}`,
    )
  }
  // The summary strip answers "what is set up right now" in four nodes.
  const summary = elements.filter((element) => element.props?.className === 'stt-summary-node')
  assert.equal(summary.length, 4, 'microphone, recording key, output and region')
})

test('the conversion region is chosen by plain-language names', () => {
  const record = loadRecord()
  const elements = []
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact(elements)
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext({ marker: true })
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (key) => key })
  const zh = state.dictionaries['stt-hant'].zh

  const options = elements.filter((element) => element.props?.role === 'radio')
  assert.equal(options.length, 4, 'one option per conversion variant')
  assert.deepEqual(options.map((element) => element.props.title), [
    zh['convert.variant.s2hk'],
    zh['convert.variant.s2twp'],
    zh['convert.variant.s2tw'],
    zh['convert.variant.s2t'],
  ])
  assert.equal(options[0].props['aria-checked'], 'true', 'Hong Kong is the default')
  assert.equal(options[1].props['aria-checked'], 'false')
})

test('every static dictionary lookup in the bundle has a zh entry', () => {
  const record = loadRecord()
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact()
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext(undefined)
  plugin.apply(ctx)
  const zh = state.dictionaries['stt-hant'].zh

  const keys = new Set()
  for (const match of source.matchAll(/(?<![\w$.])(?:say|t)\(\s*'([^']+)'/g)) keys.add(match[1])
  assert.ok(keys.size > 40, `found ${keys.size} static lookups`)
  for (const key of keys) assert.ok(key in zh, `missing zh.${key}`)

  // Dynamic families are built from template literals; the fixed vocabularies must exist.
  for (const phase of ['ready', 'standby', 'waking', 'unprepared', 'downloading', 'checking', 'loading', 'cancelling', 'cancelled', 'failed']) {
    assert.ok(`phase.${phase}` in zh, `missing phase.${phase}`)
  }
  for (const step of ['check', 'model', 'vad', 'verify', 'load']) assert.ok(`step.${step}` in zh, `missing step.${step}`)
  for (const language of ['auto', 'zh', 'yue', 'en', 'ja', 'ko']) assert.ok(`language.${language}` in zh, `missing language.${language}`)
  for (const kind of ['permission', 'unavailable', 'empty', 'cancelled', 'interrupted', 'deviceMissing']) {
    assert.ok(`error.${kind}` in zh, `missing error.${kind}`)
  }
})

test('the bundle leaves no debug globals behind', () => {
  assert.doesNotMatch(source, /__sttProbe|__sttCall|window\.__stt/)
  assert.doesNotMatch(source, /console\.log\(/)
})

test('disposers returned by the registration effects are callable', () => {
  const record = loadRecord()
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact()
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx } = createContext({ marker: true })
  const disposers = []
  const originalEffect = ctx.effect
  ctx.effect = (fn) => {
    const dispose = originalEffect(fn)
    disposers.push(dispose)
    return dispose
  }
  plugin.apply(ctx)
  for (const dispose of disposers.reverse()) {
    if (typeof dispose === 'function') assert.doesNotThrow(() => dispose())
  }
})

/**
 * Run the bundle in a vm with a fake window/document, as a real page would:
 * localStorage, window listeners and a fake speech namespace.
 * @returns the plugin factory plus the listeners the page installed.
 */
function loadSandbox({ storage = {}, speech, reactRecords, reactEffects, fetchImpl, EventSource, userAgent = '' } = {}) {
  let record
  const listeners = new Map()
  const window = {
    __ModuleLoader__: { load(value) { record = value } },
    localStorage: {
      getItem: (name) => (name in storage ? storage[name] : null),
      setItem: (name, value) => { storage[name] = String(value) },
      removeItem: (name) => { delete storage[name] },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(listener)
    },
    removeEventListener: (type, listener) => { listeners.get(type)?.delete(listener) },
  }
  const sandbox = {
    window,
    document: { visibilityState: 'visible', hidden: false, addEventListener: () => {}, removeEventListener: () => {} },
    navigator: { userAgent, mediaDevices: { enumerateDevices: async () => [] } },
    performance: { now: () => Date.now() },
    fetch: fetchImpl,
    EventSource,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
    AbortController,
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(record, 'the bundle calls window.__ModuleLoader__.load')
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact(reactRecords, { effects: reactEffects === true })
    throw new Error(`unexpected require: ${name}`)
  })
  return { record, plugin, listeners, storage }
}

/** A speech namespace whose catalog answers once, with a ready provider. */
function createSpeech() {
  const speech = {
    catalogCalls: 0,
    async catalog() {
      speech.catalogCalls += 1
      return {
        ok: true,
        value: {
          providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
          selection: { providerId: 'sensevoice-local', language: 'auto' },
          maxDurationSeconds: 30,
          maxAudioBytes: 0,
        },
      }
    },
  }
  return speech
}

test('a bound recording key starts the microphone path even without a remote', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify(key) }
  const speech = createSpeech()
  const { plugin, listeners } = loadSandbox({ storage, speech })
  const { ctx } = createContext(speech)
  // `createContext` builds its own fake window-independent context; pass the
  // speech namespace through its inject hook so publishSpeech sees it.
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)

  const down = [...(listeners.get('keydown') ?? [])]
  assert.equal(down.length, 1, 'installs one global keydown listener')
  const event = {
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null,
    preventDefault() {}, stopPropagation() {},
  }
  down[0](event)
  // The listener starts micSession asynchronously; one microtask turn is enough
  // to reach the fake catalog before Recording reports "unavailable".
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 1, 'the key starts the shared microphone session')
})

test('the remote’s bare right Ctrl can be bound and then triggers recording', async () => {
  const storage = {}
  const speech = createSpeech()
  const panelElements = []
  const { plugin, listeners } = loadSandbox({ storage, speech, reactRecords: panelElements })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)

  const zh = state.dictionaries['stt-hant'].zh
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  assert.ok(panel, 'registers the console')
  panel.component({ t: (key) => key })
  const bindButton = panelElements.find(
    (element) => element.type === 'button' && element.children.includes(zh['remote.bind']),
  )
  assert.ok(bindButton, 'the recording-key card renders a bind button')
  bindButton.props.onClick()

  const down = [...(listeners.get('keydown') ?? [])]
  assert.equal(down.length, 1)
  const press = {
    key: 'Control', code: 'ControlRight', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null,
    preventDefault() {}, stopPropagation() {},
  }
  down[0](press)
  const stored = JSON.parse(storage['dsh-stt-hant.remote.start'])
  assert.equal(stored.length, 1, 'one binding is stored')
  assert.equal(stored[0].key, 'Control', 'the lone modifier is stored')
  assert.equal(stored[0].code, 'ControlRight', 'left and right Ctrl stay distinct')

  // Matching ignores the modifier flags for a lone modifier, because a
  // platform may report Ctrl down or up on the Control keydown itself.
  down[0]({ ...press, ctrlKey: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 1, 'the lone modifier starts the shared microphone session')
})

test('a keyboard key and the remote button can both trigger the same action', async () => {
  const keyboard = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const remote = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify([keyboard, remote]) }
  const speech = createSpeech()
  const { plugin, listeners } = loadSandbox({ storage, speech })
  const { ctx } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const down = [...(listeners.get('keydown') ?? [])]
  const press = (key, code, extra = {}) => ({
    key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null,
    preventDefault() {}, stopPropagation() {}, ...extra,
  })

  // The keyboard key starts a recording.
  down[0](press('F9', 'F9'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 1, 'the keyboard binding works')
  // The fake microphone always fails, so the session ends in `error` and the
  // next trigger starts a new attempt: a second catalog call proves the remote
  // binding was recognised by the same matcher.
  down[0](press('Control', 'ControlRight', { ctrlKey: true }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 2, 'the remote binding is recognised too')
})

test('the remote microphone carries its own recording key, separate from the microphone keys', () => {
  const rightCtrl = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify(rightCtrl) }
  const speech = createSpeech()
  const elements = []
  const { plugin, listeners } = loadSandbox({ storage, speech, reactRecords: elements })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)

  const zh = state.dictionaries['stt-hant'].zh
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (key) => key })
  // The remote microphone's card renders its own key row, below the shared one.
  const labelIndex = elements.findIndex((element) => element.children.includes(zh['remoteMic.key']))
  assert.ok(labelIndex >= 0, 'the remote microphone card has a recording-key row')
  const bindButton = elements.slice(labelIndex).find(
    (element) => element.type === 'button' && element.children.includes(zh['remote.bind']),
  )
  assert.ok(bindButton, 'that row can bind a key')
  bindButton.props.onClick()

  const down = [...(listeners.get('keydown') ?? [])]
  assert.equal(down.length, 1)
  down[0]({
    key: 'Control', code: 'ControlRight', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  const stored = JSON.parse(storage['dsh-stt-hant.remote.voice'])
  assert.equal(stored.length, 1, 'the remote key is stored in its own slot')
  assert.equal(stored[0].code, 'ControlRight', 'the remote’s own button is the key')
  // One key serves one slot, so the microphone keys no longer claim it.
  assert.equal(storage['dsh-stt-hant.remote.start'], undefined, 'the microphone slot drops the key')
})

test('the remote microphone’s key falls back to the selected microphone while ATVV is off', async () => {
  const rightCtrl = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const storage = { 'dsh-stt-hant.remote.voice': JSON.stringify([rightCtrl]) }
  const speech = createSpeech()
  const { plugin, listeners } = loadSandbox({ storage, speech })
  const { ctx } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)

  const down = [...(listeners.get('keydown') ?? [])]
  down[0]({
    key: 'Control', code: 'ControlRight', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 1, 'without ATVV the key records with the selected microphone')
})

test('while ATVV is connected the remote microphone’s key does not also record the system microphone', async () => {
  const rightCtrl = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const storage = { 'dsh-stt-hant.remote.voice': JSON.stringify([rightCtrl]) }
  const speech = createSpeech()
  const fetchImpl = async (path) => {
    const body = String(path).includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: true, phase: 'ready', device: 'RC003', seq: 1 }
      : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const { plugin, listeners } = loadSandbox({ storage, speech, reactEffects: true, fetchImpl })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  // Mounting the composer control starts the shared host-status runtime, which
  // is what tells the key routing that the remote microphone is connected.
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  assert.ok(composer, 'registers the composer control')
  composer.component({ t: (key) => key, inputActions: { captureInsertion: () => null, insertText: () => true } })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  const down = [...(listeners.get('keydown') ?? [])]
  down[0]({
    key: 'Control', code: 'ControlRight', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 0, 'the remote’s own microphone owns the press')
})

test('a global key from the host stream triggers the same recording path', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify([key]), 'dsh-stt-hant.global.keys': '1' }
  const speech = createSpeech()
  // The panel starts the helper and subscribes to its stream on mount.
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; sources.push(this) }
    close() { this.closed = true }
  }
  const requests = []
  const fetchImpl = async (path, init = {}) => {
    const url = String(path)
    requests.push({
      url,
      method: init.method ?? 'GET',
      body: init.body === undefined ? null : JSON.parse(String(init.body)),
    })
    const body = url.includes('/stt-hant/keys/start')
      ? { ok: true, platform: 'win32', support: 'supported', running: true, starting: false, recent: [], seq: 0 }
      : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const elements = []
  const { plugin, listeners } = loadSandbox({
    storage, speech, reactRecords: elements, reactEffects: true, fetchImpl, EventSource: FakeEventSource,
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (key) => key })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sources.length, 2, 'the panel subscribes to the remote-mic and global-key streams')
  const keyStream = sources.find((source) => source.url.includes('/keys/events'))
  assert.ok(keyStream, 'the global key stream is opened')
  // Hotkey mode: Windows only reports the keys that were registered, so the
  // panel must hand its bindings to the host instead of matching everything.
  const bindCall = requests.find((entry) => entry.url.includes('/stt-hant/keys/bind'))
  assert.ok(bindCall, 'the panel tells the host which keys to register')
  assert.deepEqual(bindCall.body.keys, [{ slot: 'toggle', key: 'F9', code: 'F9' }])
  // Mounting the panel refreshes the catalog itself, so count from here.
  const baseline = speech.catalogCalls

  // One key frame from the host, exactly as the helper reported it.
  keyStream.onmessage({
    data: JSON.stringify({
      platform: 'win32', support: 'supported', running: true, recent: [{
        id: 1, kind: 'key', down: true, repeat: false, key: 'F9', code: 'F9',
        raw: { vk: 0x78, scan: 0x43, e0: false, shift: false, ctrl: false, alt: false, meta: false },
      }], seq: 1,
    }),
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, baseline + 1, 'the global key starts the shared microphone session')

  // The page's own listener must stay out of the way: the helper already saw it.
  const down = [...(listeners.get('keydown') ?? [])]
  down[0]({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, baseline + 1, 'the same press is not handled twice')
})

test('the remote microphone’s own button is offered to the host as a global key', async () => {
  // Right Ctrl is the Xiaomi remote's voice button: a lone modifier, so the host
  // watches it rather than registering a hotkey. The page still has to send it,
  // otherwise the button only works while DSH has the focus.
  const remoteKey = {
    key: 'Control', code: 'ControlRight', ctrl: false, alt: false, shift: false, meta: false,
    label: 'Control · ControlRight',
  }
  const storage = {
    'dsh-stt-hant.remote.voice': JSON.stringify([remoteKey]),
    'dsh-stt-hant.global.keys': '1',
  }
  const speech = createSpeech()
  const requests = []
  const fetchImpl = async (path, init = {}) => {
    const url = String(path)
    requests.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? null : JSON.parse(String(init.body)) })
    return { ok: true, status: 200, json: async () => ({ running: true, mode: 'hotkeys', recent: [], seq: 0 }) }
  }
  class FakeEventSource {
    constructor(url) { this.url = url }
    close() {}
  }
  const { plugin } = loadSandbox({ storage, speech, fetchImpl, EventSource: FakeEventSource, reactEffects: true })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (key) => key })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  const bindCall = requests.find((entry) => entry.url.includes('/stt-hant/keys/bind'))
  assert.ok(bindCall, 'the panel tells the host which keys to register')
  assert.deepEqual(bindCall.body.keys, [{ slot: 'remote', key: 'Control', code: 'ControlRight' }])
})

test('binding a recording key turns global keys on by default on Windows', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify([key]) }
  const requests = []
  const fetchImpl = async (path, init = {}) => {
    requests.push({ url: String(path), method: init.method ?? 'GET' })
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, mode: 'hotkeys', running: true, recent: [], seq: 0 }),
    }
  }
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage,
    speech,
    reactEffects: true,
    fetchImpl,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  // The composer control is always mounted, so the switch must not be the only
  // way in: a bound key is enough to start the helper.
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  composer.component({ t: (name) => name, inputActions: { captureInsertion: () => null, insertText: () => true } })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(
    requests.some((entry) => entry.url.includes('/stt-hant/keys/start')),
    'the helper starts without opening the panel',
  )
  assert.equal(storage['dsh-stt-hant.global.keys'], undefined, 'the default is not persisted as a choice')
})

test('with global keys on, an untouched output setting points at the focused window', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify([key]) }
  const elements = []
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage,
    speech,
    reactRecords: elements,
    reactEffects: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, running: true, recent: [], seq: 0 }) }),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (name) => name })
  const outputSelect = elements.find(
    (element) => element.type === 'select' && ['draft', 'focused'].includes(element.props?.value),
  )
  assert.ok(outputSelect, 'the output select is rendered')
  assert.equal(outputSelect.props.value, 'focused', 'text follows the user to the focused window')
})

test('an explicit output choice is not overridden by the global-key default', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = {
    'dsh-stt-hant.remote.start': JSON.stringify([key]),
    'dsh-stt-hant.output.mode': 'draft',
  }
  const elements = []
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage,
    speech,
    reactRecords: elements,
    reactEffects: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, running: true, recent: [], seq: 0 }) }),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (name) => name })
  const outputSelect = elements.find(
    (element) => element.type === 'select' && ['draft', 'focused'].includes(element.props?.value),
  )
  assert.equal(outputSelect.props.value, 'draft', 'the user’s choice wins')
})

test('an explicit “off” keeps global keys off even when a key is bound', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = {
    'dsh-stt-hant.remote.start': JSON.stringify([key]),
    'dsh-stt-hant.global.keys': '0',
  }
  const requests = []
  const fetchImpl = async (path) => {
    requests.push({ url: String(path) })
    return { ok: true, status: 200, json: async () => ({ ok: true, running: true, recent: [], seq: 0 }) }
  }
  const speech = createSpeech()
  const { plugin } = loadSandbox({ storage, speech, reactEffects: true, fetchImpl, userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  composer.component({ t: (name) => name, inputActions: { captureInsertion: () => null, insertText: () => true } })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(
    !requests.some((entry) => entry.url.includes('/stt-hant/keys/start')),
    'an explicit off is honoured',
  )
})

test('every stt- class the components use is defined in the stylesheet', () => {
  // Tolerate CRLF: a Windows checkout (core.autocrlf=true) keeps the source's
  // line endings, and the template literal still ends with a newline.
  const cssMatch = source.match(/const CSS = `([\s\S]*?)`\r?\n/)
  assert.ok(cssMatch, 'the bundle carries a stylesheet')
  const css = cssMatch[1]
  const defined = new Set()
  for (const match of css.matchAll(/\.(stt-[a-z0-9-]+)/g)) defined.add(match[1])

  const used = new Set()
  for (const match of source.matchAll(/className: '([^']+)'/g)) {
    for (const name of match[1].split(/\s+/)) if (name.startsWith('stt-')) used.add(name)
  }
  assert.ok(used.size > 20, `found ${used.size} styled classes in use`)
  for (const name of used) assert.ok(defined.has(name), `class ${name} is used but not styled`)
})
