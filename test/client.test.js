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
    window: {
      __ModuleLoader__: { load(value) { record = value } },
      // `apply` now owns the plugin-wide microphone/key streams, so its
      // lifetime effect schedules (and clears) the same timers as a browser.
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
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

/**
 * A React stand-in that can render one component again, so a test can let an
 * async update land and then read the refreshed output. Hook values persist per
 * component and hook position, as they do in React; effects run once.
 * @returns {{ createElement: Function, render: Function }} the stand-in; `render(component, props)`
 *   clears the element log and renders the component with it.
 */
function createLiveReact(records) {
  const registry = new Map()
  const stack = []
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor(props) { this.props = props } },
    createElement(type, props, ...children) {
      if (typeof type === 'function' && !(type.prototype instanceof React.Component)) {
        let slot = registry.get(type)
        if (!slot) {
          slot = { values: [], ran: [], cursor: 0 }
          registry.set(type, slot)
        }
        slot.cursor = 0
        stack.push(slot)
        try { return type(props) } finally { stack.pop() }
      }
      // Host elements come back as their record, so a test can walk children;
      // a function component yields whatever it rendered (usually nothing).
      if (typeof type === 'string' && records) {
        const record = { type, props: props ?? {}, children }
        records.push(record)
        return record
      }
      return null
    },
    useState(initial) {
      const slot = stack.at(-1)
      const at = slot.cursor++
      if (!(at in slot.values)) slot.values[at] = typeof initial === 'function' ? initial() : initial
      return [slot.values[at], (next) => {
        slot.values[at] = typeof next === 'function' ? next(slot.values[at]) : next
      }]
    },
    useRef(initial) {
      const slot = stack.at(-1)
      const at = slot.cursor++
      if (!(at in slot.values)) slot.values[at] = { current: initial }
      return slot.values[at]
    },
    useEffect(fn) {
      const slot = stack.at(-1)
      const at = slot.cursor++
      if (!slot.ran[at]) {
        slot.ran[at] = true
        fn()
      }
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
  React.render = (component, props) => {
    records.length = 0
    return React.createElement(component, props)
  }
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

test('activate registers the dictionaries, the speech namespace, the main panel and the default More entry', () => {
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

  // The console is a low-frequency surface: it starts inside the sidebar's
  // More menu, not as a full-time row in the main panel list.
  assert.equal(state.slots.find((row) => row.entry?.name === 'sidebar.panellist'), undefined,
    'no full-time sidebar row by default')
  const moreEntry = state.slots.find((row) => row.entry?.name === 'sidebar.panellist.actions')
  assert.ok(moreEntry, 'registers a More menu row')
  assert.equal(moreEntry.entry.id, 'stt-hant:entry')
  assert.equal(moreEntry.entry.locale, 'stt-hant')
  assert.equal(moreEntry.entry.order, -10)
  assert.equal(typeof moreEntry.component, 'function')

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

test('the default More row is a menuitem that dismisses the menu and opens the console', () => {
  const elements = []
  const record = loadRecord()
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact(elements)
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext(undefined)
  let selected = ''
  let dismissals = 0
  ctx.inject = (deps, callback) => {
    if (deps.includes('layout')) {
      return callback({ layout: { selectPanel(id) { selected = id } }, effect: ctx.effect })
    }
    if (deps.includes('remote.speech')) return callback({ remote: { speech: undefined }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)

  const more = state.slots.find((row) => row.entry?.name === 'sidebar.panellist.actions')
  assert.ok(more)
  const zh = state.dictionaries['stt-hant'].zh
  more.component({
    t: (key) => zh[key] ?? key,
    onDismiss: () => { dismissals += 1 },
  })
  const button = elements.find((element) => element.type === 'button' && element.props?.role === 'menuitem')
  assert.ok(button, 'the More row has a role=menuitem button for Menu keyboard navigation')
  const label = elements.find((element) => element.props?.className === 'stt-more-row-label')
  assert.deepEqual(label?.children, [zh['panel.title']])
  button.props.onClick()
  assert.equal(dismissals, 1, 'the menu dismisses itself before navigating')
  assert.equal(selected, 'stt-hant', 'the row selects the always-registered main panel')
})

test('the entry position switch moves the launcher between More and the sidebar and persists it', async () => {
  let preference = 'more'
  const { elements, requests, zh, render, state } = mountConsole({
    respond: (url, body) => {
      if (url.includes('/stt-hant/ui-settings')) {
        if (body?.sidebarPlacement === 'sidebar' || body?.sidebarPlacement === 'more') preference = body.sidebarPlacement
        return { settings: { sidebarPlacement: preference } }
      }
      if (url.includes('/stt-hant/convert-settings')) {
        return { settings: { enabled: true, variant: 's2hk', glossary: {} } }
      }
      return {}
    },
  })
  await settle()
  render()

  const radios = () => elements.filter((element) =>
    element.props?.role === 'radio' && element.props['data-group'] === 'placement')
  assert.deepEqual(radios().map((radio) => radio.props['data-value']), ['more', 'sidebar'])
  assert.deepEqual(radios().map((radio) => radio.props['aria-checked']), ['true', 'false'],
    'the console starts tucked inside More')
  assert.ok(!state.slots.some((row) => row.entry?.name === 'sidebar.panellist'),
    'no full-time sidebar row is registered in More mode')
  assert.ok(state.slots.some((row) => row.entry?.name === 'sidebar.panellist.actions'),
    'the More row is registered in More mode')

  radios().find((radio) => radio.props['data-value'] === 'sidebar').props.onClick()
  await settle()
  assert.ok(requests.some((row) => row.method === 'POST' && row.url.includes('/stt-hant/ui-settings')
    && row.body?.sidebarPlacement === 'sidebar'), 'the switch persists through the host route')
  assert.equal(preference, 'sidebar')
  assert.ok(state.slots.some((row) => row.entry?.name === 'sidebar.panellist' && row.entry?.id === 'stt-hant'),
    'selecting In the sidebar registers the panel row')
  render()
  assert.deepEqual(radios().map((radio) => radio.props['aria-checked']), ['false', 'true'])
  assert.equal(radios().find((radio) => radio.props['data-value'] === 'sidebar').children[0].children[0],
    zh['placement.sidebar'])
  assert.ok(zh['placement.moreNote'] && zh['placement.sidebarNote'])
})

test('a saved sidebar placement is restored when the client starts', async () => {
  const { elements, render, state } = mountConsole({
    respond: (url) => (url.includes('/stt-hant/ui-settings')
      ? { settings: { sidebarPlacement: 'sidebar' } }
      : {}),
  })
  assert.ok(!state.slots.some((row) => row.entry?.name === 'sidebar.panellist'),
    'the safe More default is used until the saved preference arrives')
  await settle()
  render()
  assert.ok(state.slots.some((row) => row.entry?.name === 'sidebar.panellist'),
    'the saved sidebar placement is restored')
  const radios = elements.filter((element) =>
    element.props?.role === 'radio' && element.props['data-group'] === 'placement')
  assert.deepEqual(radios.map((radio) => radio.props['aria-checked']), ['false', 'true'])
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

  // The Features area holds one test recorder. It is the microphone's own
  // trial run: the result stays on screen, and the injection test sits with it.
  assert.ok(hasText(panelElements, zh, 'use.title'), 'the console renders the test recorder')
  assert.ok(hasText(panelElements, zh, 'use.injectTest'), 'the recorder offers the injection test')
  // "Where the text goes" is one control with all three destinations.
  const output = panelElements.find((element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode')
  assert.ok(output, 'the console renders the output choice')
  const destinations = panelElements.filter((element) => element.type === 'option'
    && ['draft', 'focused', 'clipboard'].includes(element.props.value))
  assert.deepEqual(destinations.map((element) => element.children[0]),
    [zhLabel(zh, 'output.draft'), zhLabel(zh, 'output.focused'), zhLabel(zh, 'output.clipboard')])

  // Re-run the composer with its own recorder: one fixed label, one state
  // glyph; the device and the key live in the tooltip, not in the chip.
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

  const button = composerElements.find((element) => element.type === 'button' && element.props.className === 'stt-voice')
  assert.ok(button, 'the composer renders its control button')
  assert.equal(button.props['data-state'], 'idle', 'an idle composer starts on the resting glyph')
  assert.ok(hasText(composerElements, zh, 'remoteVoice.label'), 'the chip has one constant label')
  assert.ok(!composerElements.some((element) => element.props?.className === 'stt-dot'),
    'the composer has no colour-coded status dot')
  assert.match(button.props.title, new RegExp(zhLabel(zh, 'mic.default').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the tooltip names the input device')
  assert.ok(String(button.props.title).includes('{') === false, 'no placeholder is left unreplaced')
})

test('the composer chip moves through recording, recognizing and done without changing its label', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const press = {
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  }
  const elements = []
  const react = createLiveReact(elements)
  const speech = createSpeech()
  speech.transcribe = async () => ({ ok: true, value: { text: '你好。', audioSeconds: 1, inferenceSeconds: 0 } })
  const { plugin, listeners } = loadSandbox({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]) },
    speech, react, reactEffects: true, audio: fakeAudio(),
    fetchImpl: async (path) => ({
      ok: true, status: 200,
      json: async () => (String(path).includes('/stt-hant/convert') ? { text: '你好。' } : {}),
    }),
  })
  const { ctx, state } = createContext(speech)
  plugin.apply(ctx)
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  assert.ok(composer)
  const props = {
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: () => true },
  }
  const chip = () => elements.find((element) => element.type === 'button' && element.props.className === 'stt-voice')
  const label = () => elements
    .filter((element) => element.props?.className === 'stt-voice-label')
    .map((element) => element.children[0])
  const text = state.dictionaries['stt-hant'].zh['remoteVoice.label']

  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'idle')
  assert.deepEqual(label(), [text])

  const onDown = [...(listeners.get('keydown') ?? [])][0]
  onDown(press)
  await settle()
  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'recording', 'the glyph records the recording phase')
  assert.deepEqual(label(), [text], 'the visible label does not change')

  onDown(press)
  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'working', 'the glyph shows recognition while it runs')
  assert.deepEqual(label(), [text], 'the label stays put while recognition runs')

  await settle(8)
  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'done', 'the glyph confirms the landing text')
  assert.deepEqual(label(), [text], 'the label still does not change')
})

test('the console is four areas: features, devices, settings and the key test', () => {
  const { elements, storage, zh } = mountConsole()

  // Four tabs, one area open at a time, in this order. The inactive areas
  // stay mounted (only `hidden`), so switching tabs loses neither state nor a
  // fetch already in flight. The key test comes last: it is an activity, not a
  // setting, so it never sits between the things the user has to configure.
  const tabs = elements.filter((element) => element.props?.role === 'tab')
  assert.deepEqual(tabs.map((element) => element.children[0]),
    [zh['tab.use'], zh['tab.devices'], zh['tab.settings'], zh['tab.probe']])
  assert.deepEqual(tabs.map((element) => element.props['aria-selected']), ['true', 'false', 'false', 'false'])
  // Roving tabindex: the selected tab is the single tab stop.
  assert.deepEqual(tabs.map((element) => element.props.tabIndex), [0, -1, -1, -1])

  const panels = elements.filter((element) => element.props?.role === 'tabpanel')
  assert.equal(panels.length, 4)
  assert.deepEqual(panels.map((element) => element.props.hidden), [false, true, true, true])
  assert.deepEqual(tabs.map((element) => element.props['aria-controls']), panels.map((element) => element.props.id),
    'each tab names its panel')

  // Each area holds exactly its own cards and nothing from the others.
  const cardsOf = (panel) => panel.children
    .filter((child) => child?.props?.id && /^stt-hant-(recorder|output|input-priority|device|recognizer|convert|probe)/.test(child.props.id))
    .map((child) => child.props.id)
  assert.deepEqual(cardsOf(panels[0]), ['stt-hant-recorder', 'stt-hant-output'], 'Features: the recorder and the output')
  assert.deepEqual(cardsOf(panels[1]), ['stt-hant-input-priority', 'stt-hant-device-system', 'stt-hant-device-remote'],
    'Devices: the input priority, then the system and the remote microphone')
  assert.deepEqual(cardsOf(panels[2]), ['stt-hant-recognizer', 'stt-hant-convert'],
    'Settings: the recognizer and Traditional output')
  assert.ok(panels[2].children.some((child) => child?.props?.['aria-labelledby'] === 'stt-hant-about-title'),
    'Settings ends with the versions')
  assert.deepEqual(cardsOf(panels[3]), ['stt-hant-probe'], 'Key test: the one probe card')

  // The summary strip answers "what is set up right now" in four nodes, and
  // each one jumps to the area where that thing is *changed*.
  const summary = elements.filter((element) => element.props?.className === 'stt-summary-node')
  assert.equal(summary.length, 4, 'microphone, recording key, output and region')
  const hops = summary.map((node) => {
    node.props.onClick()
    return storage['dsh-stt-hant.tab']
  })
  assert.deepEqual(hops, ['devices', 'devices', 'use', 'settings'])
})

test('a remembered area is restored, and the retired "advanced" tab lands on devices', () => {
  const panelOf = (tab) => mountConsole({ storage: { 'dsh-stt-hant.tab': tab } })
    .elements.filter((element) => element.props?.role === 'tabpanel')
    .map((element) => element.props.hidden)
  // Most of the old Advanced tab (the remote microphone and its keys) now
  // lives under Devices, so that is where its readers are sent.
  assert.deepEqual(panelOf('advanced'), [true, false, true, true])
  assert.deepEqual(panelOf('settings'), [true, true, false, true])
  assert.deepEqual(panelOf('probe'), [true, true, true, false])
  assert.deepEqual(panelOf('nonsense'), [false, true, true, true], 'an unknown value falls back to Features')
})

test('the conversion region is chosen by plain-language names', async () => {
  const { elements, requests, zh, render } = mountConsole({
    respond: (url) => (url.includes('/stt-hant/convert-settings')
      ? { settings: { enabled: true, variant: 's2hk', glossary: {} } }
      : {}),
  })
  // The region is read-only until the settings have loaded.
  assert.ok(elements.filter((element) => element.props?.role === 'radio' && element.props['data-group'] === 'region')
    .every((radio) => radio.props.disabled === true), 'nothing can be picked before the settings arrive')
  await settle()
  render()
  const options = elements.filter((element) => element.props?.role === 'radio' && element.props['data-group'] === 'region')
  assert.equal(options.length, 4, 'one option per conversion variant')
  assert.deepEqual(options.map((element) => element.children[0].children[0]), [
    zh['region.hk'],
    zh['region.tw'],
    zh['region.twGlyph'],
    zh['region.glyph'],
  ])
  // The plain name is shown; the s2xx code is only the tooltip.
  assert.deepEqual(options.map((element) => element.props.title), [
    zh['convert.variant.s2hk'],
    zh['convert.variant.s2twp'],
    zh['convert.variant.s2tw'],
    zh['convert.variant.s2t'],
  ])
  assert.deepEqual(options.map((element) => element.props['aria-checked']), ['true', 'false', 'false', 'false'])

  // Every segmented control is a radiogroup of radios with exactly one checked.
  const groups = new Map()
  for (const radio of elements.filter((element) => element.props?.role === 'radio' && element.props['data-group'])) {
    if (!groups.has(radio.props['data-group'])) groups.set(radio.props['data-group'], [])
    groups.get(radio.props['data-group']).push(radio)
  }
  assert.deepEqual([...groups.keys()].sort(), ['input-priority', 'mode', 'placement', 'region', 'scope'],
    'input priority, recording mode, listening scope, region and the sidebar entry position')
  for (const [group, radios] of groups) {
    assert.equal(radios.filter((radio) => radio.props['aria-checked'] === 'true').length, 1, `${group}: one checked option`)
    assert.ok(radios.every((radio) => radio.type === 'button' && radio.props.tabIndex !== undefined), `${group}: roving tabindex`)
  }
  const groupElements = elements.filter((element) => element.props?.role === 'radiogroup')
  // Arrow keys move the choice and the focus, as for native radio buttons.
  assert.ok(groupElements.every((element) => typeof element.props.onKeyDown === 'function'))
  assert.ok(
    groupElements.every((element) => elements.some((label) => label.props?.id === element.props['aria-labelledby'])),
    'each radiogroup is named by its visible label',
  )
  // The keyboard path: ArrowRight on the checked "Hong Kong" moves to "Taiwan",
  // which is one settings write; ArrowLeft from Hong Kong wraps to the last one.
  const region = groupElements.find((element) => element.props['aria-labelledby'] === 'stt-hant-region-label')
  const picks = () => requests
    .filter((row) => row.url.includes('/stt-hant/convert-settings') && row.method === 'POST')
    .map((row) => row.body.variant)
  region.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, currentTarget: null })
  region.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {}, currentTarget: null })
  assert.deepEqual(picks(), ['s2twp', 's2t'])
  // Other keys are left to the page.
  region.props.onKeyDown({ key: 'Enter', preventDefault() { throw new Error('must not be swallowed') }, currentTarget: null })
  assert.deepEqual(picks(), ['s2twp', 's2t'])
})

test('every dictionary key is used, and every dynamic family is complete in both locales', () => {
  const record = loadRecord()
  const plugin = record.factory((name) => {
    if (name === 'react') return createReact()
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, state } = createContext(undefined)
  plugin.apply(ctx)
  const dicts = state.dictionaries['stt-hant']
  const zh = dicts.zh
  const en = dicts.en

  // Keys built from template literals are invisible to the static test, so
  // their vocabularies are spelled out here. Every one must exist in zh and en.
  const variants = ['s2hk', 's2twp', 's2tw', 's2t']
  const families = [
    ['tab.', ['use', 'devices', 'settings', 'probe']],
    ['probe.source.', ['page', 'host', 'remote']],
    ['probe.button.', ['voice', 'ok', 'up', 'down', 'left', 'right', 'home', 'menu', 'back', 'tv', 'power', 'volumeUp', 'volumeDown']],
    ['summary.', ['mic', 'keys', 'output', 'region']],
    ['output.', ['draft', 'focused', 'clipboard']],
    ['output.hint.', ['draft', 'focused', 'clipboard']],
    ['keys.scope.', ['page', 'global']],
    ['traditional.builtin.', ['hant', 'local']],
    ['region.note.', variants],
    ['convert.variant.', variants],
    ['keys.action.', ['panel', 'last']],
    ['remoteMic.transport.', ['connecting', 'sse', 'poll']],
    ['phase.', ['ready', 'standby', 'waking', 'unprepared', 'downloading', 'checking', 'loading', 'cancelling', 'cancelled', 'failed', 'unknown']],
    ['step.', ['check', 'model', 'vad', 'verify', 'load']],
    ['language.', ['auto', 'zh', 'yue', 'en', 'ja', 'ko']],
    ['error.', ['permission', 'unavailable', 'empty', 'cancelled', 'interrupted', 'deviceMissing']],
  ]
  for (const [prefix, words] of families) {
    for (const word of words) {
      assert.ok(typeof zh[prefix + word] === 'string', `missing zh.${prefix}${word}`)
      assert.ok(typeof en[prefix + word] === 'string', `missing en.${prefix}${word}`)
    }
  }

  // One concept, one string: nothing may linger in the dictionary after its
  // control is gone. A key is in use when it is quoted in the bundle, or when
  // a `say(\`prefix.${…}\`)` family can produce it.
  const prefixes = new Set()
  for (const match of source.matchAll(/say\(`([^`$]*)\$\{/g)) prefixes.add(match[1])
  const unused = Object.keys(zh).filter((key) => !source.includes(`'${key}'`)
    && ![...prefixes].some((prefix) => key.startsWith(prefix)))
  assert.deepEqual(unused, [], 'every dictionary key is referenced by the bundle')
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
 * @param {object} [options]
 * @param {boolean} [options.reactEffects] - run each effect body once.
 * @param {object} [options.react] - a React stand-in to use instead of the default one.
 * @param {object} [options.audio] - the audio globals of `fakeAudio()`, so a key can record.
 * @param {object} [options.clipboard] - a clipboard stub with `writeText`.
 * @param {object} [options.documentStub] - extra `document` fields (focus and
 *   active element), for the tests that care where a paste would land.
 * @returns the plugin factory plus the listeners the page installed.
 */
function loadSandbox({ storage = {}, speech, reactRecords, reactEffects, fetchImpl, EventSource, userAgent = '', react, audio, clipboard, documentStub, timers } = {}) {
  let record
  const listeners = new Map()
  const window = {
    __ModuleLoader__: { load(value) { record = value } },
    localStorage: {
      getItem: (name) => (name in storage ? storage[name] : null),
      setItem: (name, value) => { storage[name] = String(value) },
      removeItem: (name) => { delete storage[name] },
    },
    // A test that wants to drive a timeout hands in an array to collect the
    // pending callbacks; everything else keeps the timer inert.
    setTimeout: timers
      ? (fn, ms) => {
          timers.push({ id: timers.length + 1, fn, ms, cleared: false })
          return timers.length
        }
      : () => 0,
    clearTimeout: timers
      ? (id) => { const entry = timers[id - 1]; if (entry) entry.cleared = true }
      : () => {},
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
    document: {
      visibilityState: 'visible',
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      ...(documentStub ?? {}),
    },
    navigator: {
      userAgent,
      mediaDevices: { enumerateDevices: async () => [], getUserMedia: audio?.getUserMedia },
      clipboard,
    },
    MediaRecorder: audio?.MediaRecorder,
    AudioContext: audio?.AudioContext,
    OfflineAudioContext: audio?.OfflineAudioContext,
    Blob,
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
  const reactInstance = react ?? createReact(reactRecords, { effects: reactEffects === true })
  const plugin = record.factory((name) => {
    if (name === 'react') return reactInstance
    throw new Error(`unexpected require: ${name}`)
  })
  return { record, plugin, listeners, storage, react }
}

/** Let pending promises (a catalog fetch, a settings POST) settle. */
async function settle(turns = 4) {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Just enough of the browser's audio API for the recording path to run in the
 * sandbox: a microphone stream that yields one second of silence, so a bound
 * key can record, stop and deliver a transcript end to end.
 */
function fakeAudio() {
  const track = { stop() {}, addEventListener() {} }
  const context = () => ({
    createAnalyser: () => ({ fftSize: 256, getFloatTimeDomainData() {} }),
    createMediaStreamSource: () => ({ connect() {} }),
    decodeAudioData: async () => ({ duration: 1 }),
    close: async () => {},
    state: 'running',
  })
  return {
    getUserMedia: async () => ({ getTracks: () => [track] }),
    MediaRecorder: class MediaRecorder {
      constructor(stream) { this.stream = stream; this.state = 'inactive'; this.mimeType = 'audio/webm' }
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['audio'], { type: this.mimeType }) })
        queueMicrotask(() => this.onstop?.())
      }
    },
    AudioContext: function AudioContext() { return context() },
    OfflineAudioContext: function OfflineAudioContext() {
      return {
        createBufferSource: () => ({ connect() {}, start() {} }),
        startRendering: async () => ({ getChannelData: () => new Float32Array(16000) }),
      }
    },
  }
}

/**
 * Plain copies of what the bundle passed to a stubbed call. Objects built inside
 * the vm sandbox carry that realm's prototypes, which a strict deep-equal on
 * test-side literals would reject.
 */
function plain(values) {
  return JSON.parse(JSON.stringify(values))
}

/** The zh text of a dictionary key; fails loudly when the key no longer exists. */
function zhLabel(zh, key) {
  assert.equal(typeof zh[key], 'string', `zh has a "${key}" entry`)
  return zh[key]
}

/** True when some rendered element shows exactly the text of this key. */
function hasText(elements, zh, key) {
  const text = zhLabel(zh, key)
  return elements.some((element) => element.children.includes(text))
}

/**
 * Mount the console the way the panel tests do: the bundle in its sandbox, a
 * stubbed speech namespace and the same three injected services. The panel can
 * be rendered again after an async update with `render()`. Every request the
 * panel makes is recorded, and `respond(url, body)` decides the JSON reply.
 */
function mountConsole({ storage = {}, speech = createSpeech(), respond, userAgent, audio, EventSource, fetchImpl: fetchOverride, timers } = {}) {
  const elements = []
  const requests = []
  const fetchImpl = fetchOverride ?? (async (path, init = {}) => {
    let body = null
    if (init.body !== undefined) {
      try { body = JSON.parse(String(init.body)) } catch { body = String(init.body) }
    }
    const url = String(path)
    requests.push({ url, method: init.method ?? 'GET', body })
    return { ok: true, status: 200, json: async () => respond?.(url, body) ?? {} }
  })
  const sandbox = loadSandbox({
    storage, speech, reactRecords: elements, reactEffects: true, fetchImpl, userAgent, audio, EventSource, timers,
    react: createLiveReact(elements),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  sandbox.plugin.apply(ctx)
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  const render = () => sandbox.react.render(panel.component, { t: (key) => key })
  render()
  return {
    elements, requests, storage: sandbox.storage, zh: state.dictionaries['stt-hant'].zh,
    speech, render, listeners: sandbox.listeners, timers, state, react: sandbox.react,
  }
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
  // The remote microphone card has its own key row, separate from the system
  // microphone's row above it. The two rows carry different labels: two rows
  // titled the same "錄音鍵" read as duplicated bindings.
  const labelIndex = elements.findIndex((element) => element.props?.id === 'stt-hant-key-remote')
  assert.ok(labelIndex >= 0, 'the remote microphone card has a recording-key row')
  assert.ok(
    elements.some((element, at) => at < labelIndex && element.props?.id === 'stt-hant-key-system'),
    'the system microphone card has its own row first',
  )
  const labelOf = (id) => {
    const label = elements.find((element) => element.props?.id === id)
    return label.children[0]
  }
  assert.equal(labelOf('stt-hant-key-system'), zh['keys.label'], 'the microphone row is the recording key')
  assert.equal(labelOf('stt-hant-key-remote'), zh['keys.row.remote'], 'the remote row is the remote voice key')
  assert.notEqual(
    labelOf('stt-hant-key-system'), labelOf('stt-hant-key-remote'),
    'and the two rows are not labelled the same',
  )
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

test('a stale storage that lists one key in two rows is normalised on load', () => {
  // An older bundle (or a hand-edited profile) could leave the same key in both
  // the microphone row and the remote microphone row; the console would then
  // show the same chip twice, which reads as a duplicate binding.
  const rightCtrl = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const storage = {
    'dsh-stt-hant.remote.start': JSON.stringify([rightCtrl]),
    'dsh-stt-hant.remote.voice': JSON.stringify([rightCtrl]),
  }
  const speech = createSpeech()
  const elements = []
  const { plugin } = loadSandbox({ storage, speech, reactRecords: elements })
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

  // `match()` claims the remote row first, so that is the row that keeps it.
  assert.equal(storage['dsh-stt-hant.remote.voice'], JSON.stringify([rightCtrl]), 'the remote row keeps the key')
  assert.equal(storage['dsh-stt-hant.remote.start'], undefined, 'the microphone row drops the key')
  assert.equal(
    elements.filter((element) => element.props?.className === 'stt-chip').length, 1,
    'the console shows the key once',
  )
  assert.ok(elements.some((element) => element.children.includes(zh['remote.unbound'])), 'and the empty row says so')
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

test('a keyboard key bound to the remote row still records while the remote microphone is ready', async () => {
  // The remote's microphone is started by the remote's own button, never by a
  // key the host sends it. So a keyboard key bound in that row has to fall back
  // to the system microphone — handing the press over would leave it doing
  // nothing at all, which reads as "the fallback path is dead".
  const f5 = { key: 'F5', code: 'F5', ctrl: false, alt: false, shift: false, meta: false, label: 'F5 · F5' }
  const storage = { 'dsh-stt-hant.remote.voice': JSON.stringify([f5]) }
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
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  composer.component({ t: (key) => key, inputActions: { captureInsertion: () => null, insertText: () => true } })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  const down = [...(listeners.get('keydown') ?? [])]
  down[0]({
    key: 'F5', code: 'F5', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(speech.catalogCalls, 1, 'the keyboard key records with the system microphone')
})

test('the input priority defaults to the remote, and choosing the system microphone stops it', async () => {
  const remoteStatus = (enabled) => ({
    support: 'supported', enabled, phase: enabled ? 'ready' : 'idle', device: 'RC003', seq: 4,
    binding: { name: 'RC003', serial: 'AA:BB' },
  })
  const { elements, requests, storage, render } = mountConsole({
    respond: (url, body) => {
      if (url.includes('/stt-hant/remote-mic/enabled')) return remoteStatus(body?.enabled !== false)
      if (url.includes('/stt-hant/remote-mic/status')) return remoteStatus(true)
      return {}
    },
  })
  await settle()
  render()

  const radiosOf = (records) => records
    .filter((element) => element.props?.role === 'radio' && element.props['data-group'] === 'input-priority')
  const radios = radiosOf(elements)
  assert.deepEqual(radios.map((radio) => radio.props['data-value']), ['remote', 'system'])
  assert.deepEqual(radios.map((radio) => radio.props['aria-checked']), ['true', 'false'],
    'the remote is preferred out of the box')

  radios.find((radio) => radio.props['data-value'] === 'system').props.onClick()
  await settle()
  assert.equal(storage['dsh-stt-hant.input.priority'], 'system', 'the choice is remembered')
  assert.ok(
    requests.some((entry) => entry.url.includes('/stt-hant/remote-mic/enabled') && entry.body?.enabled === false),
    'the remote microphone is stopped, not left armed to capture the same words',
  )

  // A reload reads the stored choice back instead of defaulting to the remote.
  const again = mountConsole({ storage: { ...storage }, respond: () => remoteStatus(false) })
  await settle()
  again.render()
  assert.deepEqual(radiosOf(again.elements).map((radio) => radio.props['aria-checked']), ['false', 'true'])
})

test('a remote recording cancels a system-microphone recording of the same moment', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() { this.closed = true }
  }
  const speech = createSpeech()
  speech.transcribeCalls = 0
  speech.transcribe = async () => {
    speech.transcribeCalls += 1
    return { ok: true, value: { text: '不應該辨識到', audioSeconds: 1, inferenceSeconds: 0 } }
  }
  const ui = mountConsole({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]) },
    speech,
    audio: fakeAudio(),
    EventSource: FakeEventSource,
    // The remote is connected but not capturing yet: the press below is the
    // one that would otherwise open the system microphone.
    respond: (url) => (url.includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: true, phase: 'ready', seq: 1 }
      : {}),
  })
  await settle()
  const press = () => {
    const down = [...(ui.listeners.get('keydown') ?? [])]
    down[0]({
      key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
      repeat: false, target: null, preventDefault() {}, stopPropagation() {},
    })
  }
  const baseline = speech.catalogCalls
  press()
  await settle()
  assert.equal(speech.catalogCalls, baseline + 1, 'the key opened the system microphone')

  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream, 'the panel listens to the remote microphone stream')
  stream.onmessage({
    data: JSON.stringify({ support: 'supported', enabled: true, phase: 'recording', seq: 2 }),
  })
  await settle()
  // The remote finished: the same key must now start a *new* recording instead
  // of stopping the one the remote already discarded.
  stream.onmessage({
    data: JSON.stringify({ support: 'supported', enabled: true, phase: 'ready', seq: 3 }),
  })
  await settle()
  press()
  await settle()
  assert.equal(speech.catalogCalls, baseline + 2, 'the cancelled session is gone, so the key starts a new one')
  assert.equal(speech.transcribeCalls, 0, 'the system copy was discarded instead of transcribed a second time')
})

test('while the remote is recording a bound key does not open the system microphone', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const { listeners, speech } = mountConsole({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]) },
    respond: (url) => (url.includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: true, phase: 'recording', seq: 3 }
      : {}),
  })
  await settle()
  const baseline = speech.catalogCalls
  const down = [...(listeners.get('keydown') ?? [])]
  down[0]({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle()
  assert.equal(speech.catalogCalls, baseline, 'one microphone at a time: the system one stays closed')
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

test('push to talk ends on the release the page still receives for a swallowed hotkey', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() {}
  }
  const speech = createSpeech()
  speech.transcribeCalls = 0
  speech.transcribe = async () => {
    speech.transcribeCalls += 1
    return { ok: true, value: { text: '你好。', audioSeconds: 1, inferenceSeconds: 0 } }
  }
  const { elements, requests, render, listeners, zh } = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '1',
      'dsh-stt-hant.remote.hold': '1',
    },
    speech,
    audio: fakeAudio(),
    EventSource: FakeEventSource,
    respond: (url) => {
      if (url.includes('/stt-hant/convert')) return { text: '你好。' }
      if (url.includes('/stt-hant/keys/')) {
        return {
          platform: 'win32', running: true, mode: 'hotkeys',
          bindings: [{ id: 'toggle', vk: 0x78, poll: false }], recent: [], seq: 0,
        }
      }
      return {}
    },
  })
  await settle()
  render()
  assert.ok(hasText(elements, zh, 'recordingKeys.holdGlobal'), 'the panel says where the release comes from')
  const baseline = speech.catalogCalls

  // A hotkey reports the press through the helper, and never the release.
  const stream = sources.find((source) => source.url.includes('/stt-hant/keys/events'))
  assert.ok(stream, 'the console listens to the helper')
  stream.onmessage({
    data: JSON.stringify({
      platform: 'win32', running: true, mode: 'hotkeys', seq: 2,
      recent: [{
        id: 2, kind: 'key', down: true, repeat: false, key: 'F9', code: 'F9', hotkey: 'toggle',
        raw: { vk: 0x78, scan: 0x43, e0: false, shift: false, ctrl: false, alt: false, meta: false },
      }],
    }),
  })
  await settle()
  assert.equal(speech.catalogCalls, baseline + 1, 'the press starts a recording')

  // ...but Windows swallows only the press: the focused window still receives
  // the release, and that is what ends the take.
  const up = [...(listeners.get('keyup') ?? [])][0]
  up({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle(8)
  assert.equal(speech.transcribeCalls, 1, 'the release stops the recording and transcribes it')
  assert.ok(requests.some((row) => row.url.includes('/stt-hant/convert')), 'the text goes through the normal delivery path')
})

test('the key-test area logs the window’s keys and keeps the recording keys quiet', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const { elements, zh, render, listeners, requests, speech } = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '0',
      'dsh-stt-hant.tab': 'probe',
    },
    audio: fakeAudio(),
    respond: (url) => {
      if (url.includes('/stt-hant/keys/classify')) {
        return { platform: 'win32', results: [{ key: 'F9', code: 'F9', hotkey: true, vk: 0x78, poll: false }] }
      }
      return {}
    },
  })
  await settle()
  render()
  const shows = (text) => elements.some((element) => element.children.includes(text))

  // The remembered area is the probe, so it is already listening.
  assert.ok(shows(zh['probe.running']), 'the probe is armed while its area is open')
  assert.ok(shows(zh['probe.empty']), 'nothing has been pressed yet')
  // Mounting the console refreshes the catalog itself, so count from here.
  const baseline = speech.catalogCalls

  const press = () => [...(listeners.get('keydown') ?? [])][0]({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  press()
  await settle()
  render()
  assert.equal(speech.catalogCalls, baseline, 'the test area never starts a recording')
  assert.ok(!shows(zh['probe.empty']), 'the key is listed')
  assert.ok(shows('↓ F9'), 'the press is in the live log')
  assert.equal(requests.filter((row) => row.url.includes('/stt-hant/keys/classify')).length, 1,
    'the host is asked about the key once')
  assert.ok(shows(zh['probe.canHotkey'].replace('{vk}', '0x78')), 'and says whether it can go system-wide')

  // Leaving the area gives the recording keys back.
  const tabs = elements.filter((element) => element.props?.role === 'tab')
  tabs.find((element) => element.children[0] === zh['tab.use']).props.onClick()
  await settle()
  render()
  assert.ok(shows(zh['probe.paused']))
  press()
  await settle()
  assert.equal(speech.catalogCalls, baseline + 1, 'the same key records again outside the test area')
})

test('the key-test area has the helper watch the keys Windows never delivers', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const timers = []
  const { requests, elements, zh, render } = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '1',
      'dsh-stt-hant.tab': 'probe',
    },
    timers,
    respond: (url) => (url.includes('/stt-hant/keys/')
      ? { platform: 'win32', running: true, mode: 'hotkeys', recent: [], seq: 0 }
      : {}),
  })
  await settle()
  render()
  const binds = () => requests.filter((row) => row.url.includes('/stt-hant/keys/bind'))
  const watched = () => (binds().at(-1)?.body?.keys ?? []).filter((entry) => String(entry.slot).startsWith('probe:'))
  assert.deepEqual(watched().map((entry) => entry.key), [
    'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute', 'BrowserBack', 'BrowserForward', 'MediaPlayPause',
  ], 'the probe asks the helper to watch the keys the OS keeps to itself')

  // Leaving the area drops the extra watches: they are a test, not a setting.
  elements.filter((element) => element.props?.role === 'tab')
    .find((element) => element.children[0] === zh['tab.use']).props.onClick()
  const pending = timers.filter((entry) => entry.ms === 150 && !entry.cleared)
  assert.ok(pending.length > 0, 'a rebind is coalesced on the short timer')
  for (const entry of pending) { entry.cleared = true; entry.fn() }
  await settle()
  assert.equal(watched().length, 0, 'the extra watches are gone outside the test area')
})

test('the guided check asks for one button at a time, records the answer, and names what never arrived', async () => {
  const { elements, zh, render, listeners, requests } = mountConsole({
    storage: { 'dsh-stt-hant.tab': 'probe', 'dsh-stt-hant.global.keys': '0' },
    respond: (url) => (url.includes('/stt-hant/keys/classify')
      ? { platform: 'win32', results: [{ key: 'F9', code: 'F9', hotkey: true, vk: 0x78, poll: false }] }
      : {}),
  })
  await settle()
  render()
  const shows = (text) => elements.some((element) => element.children.includes(text))
  const button = (text) => elements.find((element) => element.type === 'button' && element.children.includes(text))
  const prompt = (id, index) => zh['probe.check.prompt']
    .replace('{button}', zh[`probe.button.${id}`])
    .replace('{index}', String(index))
    .replace('{total}', '13')

  button(zh['probe.check.start']).props.onClick()
  await settle()
  render()
  assert.ok(shows(prompt('voice', 1)), 'the check names the first button to press')

  // One press answers the button that was asked for, and moves on.
  const down = [...(listeners.get('keydown') ?? [])][0]
  down({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle()
  render()
  assert.ok(shows(zh['probe.check.found'].replace('{key}', 'F9')), 'the answer is recorded with the key it heard')
  assert.ok(shows(prompt('ok', 2)), 'the next button is asked for')

  // Skipping records a deliberate miss instead of pretending it worked.
  button(zh['probe.check.skip']).props.onClick()
  await settle()
  render()
  assert.ok(shows(zh['probe.check.skipped']), 'a skipped button is labelled as skipped')
  assert.ok(shows(prompt('up', 3)), 'the next button in the list is asked for')

  // The check can be stopped half way, and the results stay on screen.
  button(zh['probe.check.stop']).props.onClick()
  await settle()
  render()
  assert.ok(shows(zh['probe.check.hintAfter']), 'a stopped check says it can be run again')
  assert.ok(shows(zh['probe.check.found'].replace('{key}', 'F9')), 'the answers survive the stop')

  // Each answer is written to the plugin's log, so a reload keeps the record
  // and the result can be read back later.
  const logged = requests.filter((row) => row.url.includes('/stt-hant/telemetry') && row.body?.event === 'probe-check')
  assert.deepEqual(logged.map((row) => [row.body.button, row.body.found, row.body.key ?? null]), [
    ['voice', true, 'F9'],
    ['ok', false, null],
  ])
  assert.ok(logged.every((row) => row.body.client === manifest.version || typeof row.body.client === 'string'))
})

test('the guided check ends by naming the buttons that never answered', async () => {
  const { elements, zh, render } = mountConsole({
    storage: { 'dsh-stt-hant.tab': 'probe', 'dsh-stt-hant.global.keys': '0' },
  })
  await settle()
  render()
  const shows = (text) => elements.some((element) => element.children.includes(text))
  const button = (text) => elements.find((element) => element.type === 'button' && element.children.includes(text))

  button(zh['probe.check.start']).props.onClick()
  await settle()
  render()
  // Nothing is heard: every button is skipped, which is the "not tested" path.
  for (let index = 0; index < 13; index += 1) {
    button(zh['probe.check.skip']).props.onClick()
    await settle()
    render()
  }
  assert.ok(shows(zh['probe.check.all']), 'with no misses the summary says every button answered')
  assert.ok(shows(zh['probe.check.skippedCount'].replace('{skipped}', '13')), 'and still reports the skipped ones')
})

test('the guided check asks twice before calling a button missing', async () => {
  const timers = []
  const { elements, zh, render } = mountConsole({
    storage: { 'dsh-stt-hant.tab': 'probe', 'dsh-stt-hant.global.keys': '0' },
    timers,
  })
  await settle()
  render()
  const shows = (text) => elements.some((element) => element.children.includes(text))
  const button = (text) => elements.find((element) => element.type === 'button' && element.children.includes(text))
  const prompt = (key, id, index) => zh[key]
    .replace('{button}', zh[`probe.button.${id}`])
    .replace('{index}', String(index))
    .replace('{total}', '13')
  /** Fire the check's own window timer (only it uses this delay). */
  const fireWindow = () => {
    const pending = timers.filter((entry) => entry.ms === 6000 && !entry.cleared)
    assert.ok(pending.length > 0, 'the check is waiting for a button')
    for (const entry of pending) { entry.cleared = true; entry.fn() }
  }

  button(zh['probe.check.start']).props.onClick()
  await settle()
  render()
  assert.ok(shows(prompt('probe.check.prompt', 'voice', 1)))

  // First quiet window: a sleeping remote swallows the waking press, so the
  // same button is asked again instead of being written off.
  fireWindow()
  await settle()
  render()
  assert.ok(shows(prompt('probe.check.promptRetry', 'voice', 1)), 'the button is asked a second time')
  assert.ok(!shows(zh['probe.check.missed']), 'one quiet window is not a verdict')

  // Second quiet window: now it really is missing, and the check moves on.
  fireWindow()
  await settle()
  render()
  assert.ok(shows(zh['probe.check.missed']), 'the button is recorded as not detected')
  assert.ok(shows(prompt('probe.check.prompt', 'ok', 2)), 'and the next button is asked for')
})

test('the key-test area shows what the global helper sees, separately from the window', async () => {
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() {}
  }
  const { elements, zh, render } = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '1',
      'dsh-stt-hant.tab': 'probe',
    },
    EventSource: FakeEventSource,
    respond: (url) => (url.includes('/stt-hant/keys/')
      ? { platform: 'win32', running: true, mode: 'hotkeys', recent: [], seq: 0 }
      : {}),
  })
  await settle()
  render()
  const shows = (text) => elements.some((element) => element.children.includes(text))
  assert.ok(shows(zh['probe.hostOn']), 'the helper is running')

  const stream = sources.find((source) => source.url.includes('/stt-hant/keys/events'))
  assert.ok(stream, 'the console listens to the helper')
  stream.onmessage({
    data: JSON.stringify({
      platform: 'win32', running: true, mode: 'hotkeys', seq: 2,
      recent: [{
        id: 2, kind: 'key', down: true, repeat: false, key: 'F5', code: 'F5', hotkey: 'remote',
        raw: { vk: 0x74, scan: 0, e0: false, shift: false, ctrl: false, alt: false, meta: false },
      }],
    }),
  })
  await settle()
  render()
  assert.ok(shows('↓ F5 · F5'), 'the helper’s event is in the live log')
  assert.ok(shows(zh['probe.seenByHost']), 'and the key is marked as seen by the helper')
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

test('on macOS the system-wide helper waits for an explicit choice', async () => {
  // The macOS helper asks for Input Monitoring; that prompt has to follow a
  // choice the user made, not a panel that mounted while a key was bound.
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = { 'dsh-stt-hant.remote.start': JSON.stringify([key]) }
  const requests = []
  const fetchImpl = async (path, init = {}) => {
    requests.push({ url: String(path), method: init.method ?? 'GET' })
    return { ok: true, status: 200, json: async () => ({}) }
  }
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage,
    speech,
    reactEffects: true,
    fetchImpl,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  composer.component({ t: (name) => name, inputActions: { captureInsertion: () => null, insertText: () => true } })
  await settle()
  assert.ok(
    !requests.some((entry) => entry.url.includes('/stt-hant/keys/start')),
    'nothing starts the helper until “System-wide” is chosen',
  )
})

test('a host that has no key routes is named as a version skew, not “HTTP 405”', async () => {
  // A DSH whose host half predates the routes answers a bare 405 from its
  // static fallback; showing "HTTP 405" would blame the user for a stale host.
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const storage = {
    'dsh-stt-hant.remote.start': JSON.stringify([key]),
    'dsh-stt-hant.global.keys': '1',
  }
  const requested = []
  const fetchImpl = async (path) => {
    const url = String(path)
    requested.push(url)
    if (url.includes('/stt-hant/keys/')) {
      return { ok: false, status: 405, json: async () => { throw new Error('no body') } }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  class FakeEventSource {
    constructor(url) { this.url = url }
    close() {}
  }
  const { elements, render, zh } = mountConsole({ storage, fetchImpl, EventSource: FakeEventSource })
  await settle()
  render()
  assert.ok(
    requested.some((url) => url.includes('/stt-hant/keys/start')),
    'the panel really asked the host to start the helper',
  )
  const text = JSON.stringify(elements.map((element) => element.children))
  assert.ok(text.includes(zh['globalKeys.hostTooOld']), 'the panel names the stale host')
  assert.doesNotMatch(text, /HTTP 405/)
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
    (element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode',
  )
  assert.ok(outputSelect, 'the output choice is rendered')
  assert.equal(outputSelect.props.value, 'focused', 'text follows the user to the focused window')
})

test('on macOS the system-wide key also moves the text to the focused window', async () => {
  // `native/textin.swift` gives macOS the same contract as the Windows helper,
  // so the destination follows the scope there too — and the card names the one
  // extra permission macOS asks for instead of hiding the choice.
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const storage = {
    'dsh-stt-hant.remote.start': JSON.stringify([key]),
    'dsh-stt-hant.global.keys': '1',
  }
  const elements = []
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage,
    speech,
    reactRecords: elements,
    reactEffects: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, platform: 'darwin', running: true, mode: 'tap', recent: [], seq: 0 }),
    }),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  await settle()
  const panel = state.slots.find((row) => row.entry?.name === 'main')
  panel.component({ t: (name) => name })
  const zh = state.dictionaries['stt-hant'].zh
  const outputSelect = elements.find(
    (element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode',
  )
  assert.ok(outputSelect, 'the output choice is rendered')
  assert.equal(outputSelect.props.value, 'focused', 'macOS follows the user to the focused window too')
  assert.ok(hasText(elements, zh, 'output.focused'), 'the focused-window destination is offered')
  assert.ok(!hasText(elements, zh, 'output.draft'), 'the draft is not offered while the key is system-wide')
  assert.ok(hasText(elements, zh, 'output.macPermission'), 'the Accessibility grant is named where it is needed')
})

test('a stored draft follows the listening scope: system-wide moves it to the focused window', async () => {
  // The draft sits behind the window the user is dictating from, so it is not a
  // destination while the global helper owns the key. The stored pick is not
  // thrown away: the window-only scope brings it back by itself.
  const key = { key: 'F9', code: 'F9', label: 'F9 · F9' }
  const { elements, storage, render } = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '0',
      'dsh-stt-hant.output.mode': 'draft',
    },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    respond: (url) => (url.includes('/stt-hant/keys/') ? { running: true, recent: [], seq: 0 } : {}),
  })
  await settle()
  render()
  const outputSelect = () => elements.find(
    (element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode',
  )
  const scopeRadios = () => elements.filter(
    (element) => element.props?.role === 'radio' && element.props['data-group'] === 'scope',
  )
  const pickScope = async (value) => {
    scopeRadios().find((radio) => radio.props['data-value'] === value).props.onClick()
    await settle()
    render()
  }

  assert.equal(outputSelect().props.value, 'draft', 'a window-only key leaves the draft alone')

  // "System-wide" is the gesture behind the report: the key now works in any
  // window, so the text has to follow the user there.
  await pickScope('global')
  assert.equal(outputSelect().props.value, 'focused', 'the text follows the user to the focused window')
  assert.deepEqual(outputSelect().children.map((option) => option.props.value), ['focused', 'clipboard'],
    'the draft is not offered while the key is system-wide')
  assert.equal(storage['dsh-stt-hant.output.mode'], 'draft', 'the stored pick is kept, not overwritten')

  // Back to the window-only scope: the draft is a destination again and the
  // stored pick is what the console shows.
  await pickScope('page')
  assert.equal(outputSelect().props.value, 'draft', 'the stored draft comes back with the scope')
  assert.deepEqual(outputSelect().children.map((option) => option.props.value), ['draft', 'focused', 'clipboard'])
})

test('the output is one three-way choice: draft, focused window or clipboard', () => {
  const { elements, storage, zh } = mountConsole({ storage: { 'dsh-stt-hant.output.mode': 'clipboard' } })
  const output = elements.filter((element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode')
  assert.equal(output.length, 1, 'one output choice')
  const [select] = output
  assert.equal(select.props.value, 'clipboard', 'the stored choice wins')
  assert.deepEqual(select.children.map((option) => option.props.value), ['draft', 'focused', 'clipboard'])
  assert.deepEqual(select.children.map((option) => option.children[0]), [
    zh['output.draft'], zh['output.focused'], zh['output.clipboard'],
  ])
  // The row has a real label, and one short explanation that follows the choice.
  const label = elements.find((element) => element.type === 'label' && element.props.htmlFor === 'stt-hant-output-mode')
  assert.equal(label.children[0], zh['output.mode'])
  assert.ok(hasText(elements, zh, 'output.hint.clipboard'))
  assert.ok(!hasText(elements, zh, 'output.hint.draft'), 'only the chosen destination is explained')

  // The only checkbox left in the console is the Traditional switch: "copy
  // instead of inserting", "push to talk" and "global keys" are no longer
  // separate toggles.
  assert.deepEqual(
    elements.filter((element) => element.type === 'input' && element.props.type === 'checkbox')
      .map((element) => element.props['aria-labelledby']),
    ['stt-hant-convert-title'],
  )

  select.props.onChange({ target: { value: 'focused' } })
  assert.equal(storage['dsh-stt-hant.output.mode'], 'focused', 'the choice is remembered')
})

test('the old "copy instead of inserting" flag becomes the clipboard destination', () => {
  const outputOf = (mounted) => mounted.elements.find((element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode')
  // The flag the last release stored, and the one the v0.1 build stored.
  assert.equal(outputOf(mountConsole({ storage: { 'dsh-stt-hant.record.copy': '1' } })).props.value, 'clipboard')
  assert.equal(outputOf(mountConsole({ storage: { 'dsh-stt-hant.hotkey-copy': '1' } })).props.value, 'clipboard')
  // The focused window always won over the copy flag, and still does.
  const focused = mountConsole({ storage: { 'dsh-stt-hant.record.copy': '1', 'dsh-stt-hant.output.mode': 'focused' } })
  assert.equal(outputOf(focused).props.value, 'focused')
  // Copy used to beat the draft, so that pair reads as "copy" once more; the
  // moment the user picks the draft again the old flag is retired for good.
  const both = mountConsole({ storage: { 'dsh-stt-hant.record.copy': '1', 'dsh-stt-hant.output.mode': 'draft' } })
  assert.equal(outputOf(both).props.value, 'clipboard')
  outputOf(both).props.onChange({ target: { value: 'draft' } })
  assert.equal(both.storage['dsh-stt-hant.output.mode'], 'draft')
  assert.equal(both.storage['dsh-stt-hant.record.copy'], undefined, 'the legacy flag is cleared')
  // A legacy copy flag is not an output *choice*, so the global-key default
  // does not touch it.
  const copied = mountConsole({
    storage: { 'dsh-stt-hant.record.copy': '1', 'dsh-stt-hant.remote.start': JSON.stringify([{ key: 'F9', code: 'F9', label: 'F9 · F9' }]) },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    respond: (url) => (url.includes('/stt-hant/keys/') ? { running: true, recent: [], seq: 0 } : {}),
  })
  assert.equal(outputOf(copied).props.value, 'clipboard')
})

/** A speech namespace whose catalog also lists the Traditional provider. */
function createSpeechWithHant(selection = 'sensevoice-hant') {
  const speech = createSpeech()
  const catalog = speech.catalog
  speech.catalog = async () => {
    const payload = await catalog()
    payload.value.providers.push({
      id: 'sensevoice-hant', name: 'SenseVoice（繁體）', location: 'host-local',
      languages: ['auto', 'zh'], preparation: { phase: 'ready' },
    })
    payload.value.selection.providerId = selection
    return payload
  }
  return speech
}

test('one switch drives Traditional output and the built-in microphone together', async () => {
  const configureCalls = []
  // The stub remembers a configure call, like the real speech service does.
  const speech = createSpeech()
  const catalog = speech.catalog
  let selection = 'sensevoice-local'
  speech.catalog = async () => {
    const payload = await catalog()
    payload.value.selection.providerId = selection
    return payload
  }
  speech.configure = async (patch) => {
    configureCalls.push(patch)
    if (patch.providerId) selection = patch.providerId
    return { ok: true }
  }
  const { elements, requests, zh, render } = mountConsole({
    speech,
    respond: (url, body) => (url.includes('/stt-hant/convert-settings')
      ? { settings: { enabled: body?.enabled ?? false, variant: 's2hk', glossary: {} } }
      : {}),
  })
  await settle()
  render()
  const toggle = elements.find((element) => element.type === 'input' && element.props.type === 'checkbox')
  assert.equal(toggle.props['aria-labelledby'], 'stt-hant-convert-title', 'the card heading is the switch’s label')
  assert.equal(toggle.props.checked, false)
  assert.ok(
    elements.some((element) => element.children.includes(
      zhLabel(zh, 'traditional.builtin').replace('{state}', zh['traditional.builtin.local']),
    )),
    'the plain recognizer is reported next to the switch while it is off',
  )

  toggle.props.onChange({ target: { checked: true } })
  await settle()
  assert.ok(
    requests.some((row) => row.url.includes('/stt-hant/convert-settings') && row.method === 'POST' && row.body.enabled === true),
    'the switch turns the conversion on',
  )
  assert.deepEqual(plain(configureCalls), [{ providerId: 'sensevoice-hant' }],
    'and moves the built-in microphone to the Traditional recognizer')

  // Switching it on again changes nothing: both sides are already there.
  render()
  elements.find((element) => element.type === 'input' && element.props.type === 'checkbox')
    .props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(plain(configureCalls), [{ providerId: 'sensevoice-hant' }], 'a second "on" repoints nothing')
})
test('turning Traditional output off moves the built-in microphone back to the plain recognizer', async () => {
  const configureCalls = []
  const speech = createSpeechWithHant('sensevoice-hant')
  speech.configure = async (patch) => { configureCalls.push(patch); return { ok: true } }
  const { elements, requests, zh } = mountConsole({
    speech,
    respond: (url, body) => (url.includes('/stt-hant/convert-settings')
      ? { settings: { enabled: body?.enabled ?? true, variant: 's2hk', glossary: {} } }
      : {}),
  })
  await settle()
  elements.find((element) => element.type === 'input' && element.props.type === 'checkbox')
    .props.onChange({ target: { checked: false } })
  await settle()
  assert.ok(
    requests.some((row) => row.url.includes('/stt-hant/convert-settings') && row.method === 'POST' && row.body.enabled === false),
    'the switch turns the conversion off',
  )
  assert.deepEqual(plain(configureCalls), [{ providerId: 'sensevoice-local' }])
})

test('the Traditional switch leaves a deliberately chosen provider alone', async () => {
  const configureCalls = []
  const speech = createSpeechWithHant('some-cloud-provider')
  const catalog = speech.catalog
  speech.catalog = async () => {
    const payload = await catalog()
    payload.value.providers.push({
      id: 'some-cloud-provider', name: 'Cloud X', location: 'cloud', languages: ['auto', 'zh'], preparation: { phase: 'ready' },
    })
    return payload
  }
  speech.configure = async (patch) => { configureCalls.push(patch); return { ok: true } }
  const { elements, requests, zh, render } = mountConsole({
    speech,
    respond: (url, body) => (url.includes('/stt-hant/convert-settings')
      ? { settings: { enabled: body?.enabled ?? false, variant: 's2hk', glossary: {} } }
      : {}),
  })
  await settle()
  render()
  // The status line says which recognizer the built-in microphone is really on,
  // rather than claiming "plain".
  assert.ok(
    elements.some((element) => element.children.includes(zhLabel(zh, 'traditional.builtin').replace('{state}', 'Cloud X'))),
    'the chosen provider is named',
  )
  elements.find((element) => element.type === 'input' && element.props.type === 'checkbox')
    .props.onChange({ target: { checked: true } })
  await settle()
  assert.ok(
    requests.some((row) => row.url.includes('/stt-hant/convert-settings') && row.body?.enabled === true),
    'the conversion itself still turns on',
  )
  assert.deepEqual(plain(configureCalls), [], 'a provider the user picked is not replaced')
})

test('the Traditional provider is not offered as a second model', async () => {
  // The catalog has to be in before the rows exist, so let the first fetch land
  // and render again.
  const { elements, zh, render } = mountConsole({ speech: createSpeechWithHant() })
  await settle()
  render()
  const radios = elements.filter((element) => element.type === 'input' && element.props.type === 'radio')
  assert.equal(radios.length, 1, 'one model row: recognition is one local model')
  assert.ok(elements.some((element) => element.children.includes('sensevoice-local')), 'and it is the local model')
  assert.ok(
    !elements.some((element) => element.type === 'input' && String(element.props['aria-label']).includes('SenseVoice（繁體）')),
    'no second row for the same model',
  )
  assert.ok(!('hant.callout' in zh) && !('hant.switch' in zh), 'the "switch to Traditional" callout is gone; the switch replaced it')
  // Its state is still visible, once, beside the switch.
  assert.ok(
    elements.some((element) => element.children.includes(zhLabel(zh, 'traditional.builtin').replace('{state}', zh['traditional.builtin.hant']))),
    'the built-in microphone is reported as Traditional',
  )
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

/** True when `text` appears anywhere inside a rendered element tree. */
function treeHasText(node, text) {
  return treeFind(node, (element) => element.children.includes(text)) !== undefined
}

/** The first rendered element inside `node` (inclusive) that satisfies `predicate`. */
function treeFind(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children) {
    const found = treeFind(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

test('each thing has exactly one home across the three areas', async () => {
  const { elements, zh, render } = mountConsole({
    speech: createSpeechWithHant(),
    respond: (url) => (url.includes('/stt-hant/convert-settings')
      ? { settings: { enabled: true, variant: 's2hk', glossary: {} } }
      : {}),
  })
  // Let the catalog and the settings arrive, so every optional row is rendered.
  await settle()
  render()
  const count = (predicate) => elements.filter(predicate).length
  assert.equal(count((element) => element.type === 'select' && element.props.id === 'stt-hant-microphone'), 1, 'one microphone picker')
  assert.equal(count((element) => element.type === 'select' && element.props.id === 'stt-hant-output-mode'), 1, 'one output choice')
  assert.equal(count((element) => element.type === 'select' && element.props.id === 'stt-hant-language'), 1, 'one language picker')
  // The only checkbox in the console is the Traditional switch.
  assert.equal(count((element) => element.type === 'input' && element.props.type === 'checkbox'), 1, 'one Traditional switch')
  assert.equal(count((element) => element.type === 'h2' && element.children.includes(zhLabel(zh, 'device.system'))), 1, 'one system microphone card')
  assert.equal(count((element) => element.type === 'h2' && element.children.includes(zhLabel(zh, 'remoteMic.title'))), 1, 'one remote microphone card')
  assert.equal(count((element) => element.type === 'h2' && element.children.includes(zhLabel(zh, 'recognizer.title'))), 1, 'one recognizer card')
  assert.equal(count((element) => element.type === 'h2' && element.children.includes(zhLabel(zh, 'inputPriority.title'))), 1, 'one input-priority card')

  // "Push to talk" and "system-wide" are properties of the recording key: each
  // is one segmented control inside the system microphone card, never a toggle.
  const group = (id) => elements.filter((element) => element.props?.role === 'radiogroup' && element.props['aria-labelledby'] === id)
  assert.equal(group('stt-hant-mode-label').length, 1, 'one recording-mode control')
  assert.equal(group('stt-hant-scope-label').length, 1, 'one listening-scope control')
  assert.equal(group('stt-hant-region-label').length, 1, 'one region control')
  assert.equal(count((element) => element.children.includes(zhLabel(zh, 'recordingKeys.hold'))), 1, '"push to talk" appears once')
  const systemCard = elements.find((element) => element.props?.id === 'stt-hant-device-system')
  const hasId = (id) => treeFind(systemCard, (element) => element.props?.id === id) !== undefined
  assert.ok(hasId('stt-hant-mode-label'), 'the recording mode lives in the system microphone card')
  assert.ok(hasId('stt-hant-scope-label'), 'and so does the listening scope')

  // Diagnostics are folded away next to what they explain: the timing numbers
  // and the test injection under the recording result, the key log with the keys.
  const recorder = elements.find((element) => element.props?.id === 'stt-hant-recorder')
  const foldsOf = (card) => card.children.filter((child) => child?.type === 'details')
  assert.ok(foldsOf(recorder).some((fold) => treeHasText(fold, zhLabel(zh, 'use.injectTest'))), 'the test injection folds under the result')
  assert.ok(foldsOf(systemCard).some((fold) => treeHasText(fold, zhLabel(zh, 'remote.keyLogEmpty'))), 'the key log folds inside the system microphone card')
  assert.ok(!treeHasText(systemCard, zhLabel(zh, 'use.injectTest')), 'the test injection is not repeated with the keys')
  const remoteCard = elements.find((element) => element.props?.id === 'stt-hant-device-remote')
  assert.ok(treeHasText(remoteCard, zhLabel(zh, 'binding.scan')), 'remote binding is part of the remote microphone card')
  assert.equal(count((element) => element.children.includes(zhLabel(zh, 'binding.scan'))), 1, 'with no separate binding card')

  // The recognizer's readiness is reported with the recognizer, not again in the remote card.
  assert.ok(!treeHasText(remoteCard, zhLabel(zh, 'remoteMic.model').split('{phase}')[0]), 'no "model:" status in the remote card')
})

test('the dedicated stop key keeps working but no longer has a row of its own', () => {
  const toggle = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const stop = { key: 'F10', code: 'F10', ctrl: false, alt: false, shift: false, meta: false, label: 'F10 · F10' }
  // With no stop key bound, nothing about it is shown.
  const plain = mountConsole({ storage: { 'dsh-stt-hant.remote.start': JSON.stringify([toggle]) } })
  assert.ok(!hasText(plain.elements, plain.zh, 'recordingKeys.stop'))
  assert.ok(!hasText(plain.elements, plain.zh, 'recordingKeys.stopHint'))
  assert.equal(countButtons(plain.elements, plain.zh['remote.bind']), 1, 'one bind button: the stop key cannot be bound anew')

  // A stop key left by an earlier release is listed inside the folded section,
  // where it can be removed.
  const bound = mountConsole({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([toggle]), 'dsh-stt-hant.remote.stop': JSON.stringify([stop]) },
  })
  const systemCard = bound.elements.find((element) => element.props?.id === 'stt-hant-device-system')
  const about = systemCard.children.find((child) => child?.type === 'details' && treeHasText(child, bound.zh['recordingKeys.more']))
  assert.ok(about, 'the folded "about these keys" section exists')
  assert.ok(treeHasText(about, bound.zh['recordingKeys.stop']), 'the stop key is listed inside it')
  assert.ok(!systemCard.children.some((child) => child?.children.includes(bound.zh['recordingKeys.stop'])), 'and not as a row of its own')
  const remove = treeFind(about, (element) => element.type === 'button'
    && element.props['aria-label'] === bound.zh['recordingKeys.removeKey'].replace('{key}', stop.label))
  assert.ok(remove, 'the listed key can be removed')
  remove.props.onClick()
  assert.equal(bound.storage['dsh-stt-hant.remote.stop'], undefined, 'and the removal is stored')
})

/** How many rendered buttons carry exactly this text. */
function countButtons(elements, text) {
  return elements.filter((element) => element.type === 'button' && element.children.includes(text)).length
}

test('no element passes a list of children as a single child', () => {
  // React flattens a nested list silently; the shape is still wrong, and a
  // missing key inside it would only show up as a console warning.
  const { elements } = mountConsole()
  const offenders = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    for (const child of node.children) {
      if (Array.isArray(child)) offenders.push(node.type)
      else visit(child)
    }
  }
  elements.filter((element) => element.type === 'section').forEach(visit)
  assert.deepEqual(offenders, [])
})

test('a bound key delivers the transcript to the chosen output: draft, focused window or clipboard', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const press = {
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  }
  /** Press the bound key once to record and again to stop, then report where the text went. */
  const dictate = async (storage, options = {}) => {
    const delivered = { draft: [], focused: [], clipboard: [] }
    const speech = createSpeech()
    const recognised = options.text ?? '你好。'
    speech.transcribe = async () => ({ ok: true, value: { text: recognised, audioSeconds: 1, inferenceSeconds: 0 } })
    const { plugin, listeners } = loadSandbox({
      storage,
      speech,
      // The composer registers its insertion target in an effect.
      reactEffects: true,
      audio: fakeAudio(),
      userAgent: options.userAgent,
      documentStub: options.documentStub,
      clipboard: { writeText: async (text) => { delivered.clipboard.push(text) } },
      fetchImpl: async (path, init = {}) => {
        const url = String(path)
        const body = url.includes('/stt-hant/convert')
          ? { text: recognised }
          : url.includes('/stt-hant/inject')
            ? (delivered.focused.push(JSON.parse(String(init.body)).text), { ok: true })
            : {}
        return { ok: true, status: 200, json: async () => body }
      },
    })
    if (typeof options.afterLoad === 'function') options.afterLoad()
    const { ctx, state } = createContext(speech)
    ctx.inject = (deps, callback) => {
      if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
      if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
      return callback({ effect: ctx.effect })
    }
    plugin.apply(ctx)
    // The composer gives the "draft" output its place to insert into; without
    // it a DSH page has nowhere for that destination to land.
    if (options.composer !== false) {
      state.slots.find((row) => row.entry?.name === 'conversation.input.left').component({
        t: (name) => name,
        inputActions: { captureInsertion: () => 'span', insertText: (text) => { delivered.draft.push(text); return true } },
      })
    }
    const onDown = [...(listeners.get('keydown') ?? [])][0]
    onDown(press)
    await settle()
    onDown(press)
    await settle(8)
    return delivered
  }
  // The scope is pinned to the window here: these cases are about the delivery
  // itself, not about the destination following a system-wide key.
  const binding = { 'dsh-stt-hant.remote.start': JSON.stringify([key]), 'dsh-stt-hant.global.keys': '0' }

  // One three-way choice, honoured where the text leaves the plugin.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'draft' }),
    { draft: ['你好'], focused: [], clipboard: [] },
  )
  // The recogniser punctuates as it goes: a stop in the middle of one dictation
  // is the normal case, and it must not travel into the field. The space the
  // recogniser left around each stop goes with it, so clauses are joined.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'draft' }, {
      text: '要寫得複雜很多才。 好用。 不過你判斷一下。',
    }),
    { draft: ['要寫得複雜很多才好用不過你判斷一下'], focused: [], clipboard: [] },
  )
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }),
    { draft: [], focused: ['你好'], clipboard: [] },
  )
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'clipboard' }),
    { draft: [], focused: [], clipboard: ['你好'] },
  )
  // The old copy flag still means "copy", and the focused window still beats it.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.record.copy': '1' }),
    { draft: [], focused: [], clipboard: ['你好'] },
  )
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.record.copy': '1', 'dsh-stt-hant.output.mode': 'focused' }),
    { draft: [], focused: ['你好'], clipboard: [] },
  )
  // A DSH page without a conversation has no composer to insert into; the text
  // still has to arrive, so it is pasted into the focused window instead of
  // being dropped into the clipboard without a word.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'draft' }, {
      composer: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    }),
    { draft: [], focused: ['你好'], clipboard: [] },
  )
  // No composer and no paste helper (macOS): the clipboard is the only place
  // left, and the notice says so.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'draft' }, { composer: false }),
    { draft: [], focused: [], clipboard: ['你好'] },
  )
  // DSH in front with nothing editable focused means a paste would land
  // nowhere; the composer draft is the one place that can still show the text.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }, {
      documentStub: { hasFocus: () => true, activeElement: { tagName: 'BUTTON', isContentEditable: false } },
    }),
    { draft: ['你好'], focused: [], clipboard: [] },
  )
  // With a text field focused, the text goes straight into that field: no
  // clipboard, no app menu, no Accessibility grant. A plugin page brings its own
  // box (the tavern's is a controlled React textarea), and a system paste into
  // whatever the OS happens to focus is how "the key worked but nothing
  // appeared" happens.
  const field = { tagName: 'TEXTAREA', disabled: false, readOnly: false, value: '' }
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }, {
      documentStub: { hasFocus: () => true, activeElement: field },
    }),
    { draft: [], focused: [], clipboard: [] },
  )
  assert.equal(field.value, '你好', 'the transcript is written into the focused textarea')

  // A write the page does not confirm must not be retried through the native
  // paste: a controlled input that reformats the value can take the text and
  // still fail the read-back, and pasting would type the same words twice.
  let writes = 0
  let stored = ''
  const normalising = {
    tagName: 'TEXTAREA',
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    isConnected: true,
    get value() { return stored },
    // Like an editor that appends its own marker: the text is there, but the
    // value never equals what was written.
    set value(next) { writes += 1; stored = `${next}\u200b` },
    focus() {},
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange() {},
    getClientRects: () => [{}],
  }
  // The focused field is also the remembered one; a second write to the same
  // control would append the transcript a second time.
  let focusin = null
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }, {
      documentStub: {
        hasFocus: () => true,
        activeElement: normalising,
        addEventListener: (type, listener) => { if (type === 'focusin') focusin = listener },
        removeEventListener: () => {},
      },
      afterLoad: () => { focusin?.({ target: normalising }) },
    }),
    { draft: [], focused: [], clipboard: ['你好'] },
  )
  assert.equal(writes, 1, 'the same control is written once, not once per candidate')
  assert.equal(stored, '你好\u200b', 'the first write did land')

  // DSH in front with nothing editable focused and no composer: a paste would
  // land nowhere, so the text is copied instead of being typed into this page
  // a second time.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }, {
      composer: false,
      documentStub: { hasFocus: () => true, activeElement: { tagName: 'BUTTON', isContentEditable: false } },
    }),
    { draft: [], focused: [], clipboard: ['你好'] },
  )

  // A disabled box is not a destination: the text must not be dropped into it,
  // and the composer is still the place that can show it.
  assert.deepEqual(
    await dictate({ ...binding, 'dsh-stt-hant.output.mode': 'focused' }, {
      documentStub: {
        hasFocus: () => true,
        activeElement: { tagName: 'TEXTAREA', disabled: true, readOnly: false, value: '' },
      },
    }),
    { draft: ['你好'], focused: [], clipboard: [] },
  )
})

test('a remote-microphone transcript follows the same destination as the recording keys', async () => {
  // The remote's own button is held in whatever window the user is in, so its
  // finished utterance has no more claim on the DSH draft than a key press has.
  const delivered = { draft: [], focused: [] }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() {}
  }
  const speech = createSpeech()
  const { plugin } = loadSandbox({
    storage: { 'dsh-stt-hant.output.mode': 'draft', 'dsh-stt-hant.global.keys': '0' },
    speech,
    reactEffects: true,
    EventSource: FakeEventSource,
    fetchImpl: async (path) => ({
      ok: true,
      status: 200,
      json: async () => (String(path).includes('/stt-hant/remote-mic/status')
        ? { support: 'supported', enabled: true, phase: 'ready', seq: 1 }
        : {}),
    }),
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'conversation.input.left').component({
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: (text) => { delivered.draft.push(text); return true } },
  })
  await settle()
  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream, 'the composer control listens to the remote microphone stream')
  // The first frame only seeds the runtime, so the utterance below is new.
  stream.onmessage({ data: JSON.stringify({ support: 'supported', enabled: true, phase: 'ready', seq: 1 }) })
  await settle()
  stream.onmessage({
    data: JSON.stringify({
      support: 'supported', enabled: true, phase: 'ready', seq: 2,
      transcript: { id: 'utt-1', text: '你好', raw: '你好', audioSeconds: 1 },
    }),
  })
  await settle(8)
  assert.deepEqual(delivered.draft, ['你好'], 'the remote microphone uses the same destination')
})

test('the remote microphone card runs scan, bind and enable in one place', async () => {
  const remote = { name: '小米藍牙語音遙控器', serial: 'C0:5D:39:F8:3B:7E' }
  const status = { support: 'supported', enabled: false, phase: 'idle', device: 'RC003', binding: remote }
  const { elements, requests, zh, render } = mountConsole({
    storage: { 'dsh-stt-hant.remoteMic': '0' },
    respond: (url) => {
      if (url.includes('/stt-hant/remote/devices')) return { devices: [remote] }
      if (url.includes('/stt-hant/remote/bind')) return status
      return {}
    },
  })
  await settle()
  render()
  // Re-read the card after every render: the element log is rebuilt each time.
  const card = () => elements.find((element) => element.props?.id === 'stt-hant-device-remote')
  const button = (text) => treeFind(card(), (element) => element.type === 'button' && element.children.includes(text))

  // Scan, then bind the one remote the scan found.
  assert.ok(button(zhLabel(zh, 'binding.scan')), 'the card offers the scan')
  assert.ok(!button(zhLabel(zh, 'remoteMic.enable')), 'nothing can be enabled before a remote is bound')
  button(zh['binding.scan']).props.onClick()
  await settle()
  render()
  const bind = button(`${zh['binding.bind']}：${remote.name}`)
  assert.ok(bind, 'the scan lists the remote to bind')
  bind.props.onClick()
  await settle()
  render()

  // Bound: unbind, or enable — the two actions this state calls for.
  assert.ok(button(zhLabel(zh, 'binding.unbind')), 'a bound remote can be unbound')
  assert.ok(treeHasText(card(), zh['binding.bound'].replace('{name}', remote.name).replace('{serial}', remote.serial)))
  const enable = button(zhLabel(zh, 'remoteMic.enable'))
  assert.ok(enable, 'and enabled')
  enable.props.onClick()
  await settle()

  // The scan only reads; binding and enabling write.
  const at = (path, method = 'POST') => requests.findIndex((row) => row.method === method && row.url.includes(path))
  const scanned = at('/stt-hant/remote/devices', 'GET')
  const boundAt = at('/stt-hant/remote/bind')
  const enabledAt = at('/stt-hant/remote-mic/enabled')
  assert.ok(scanned >= 0 && boundAt > scanned && enabledAt > boundAt, 'scan, then bind, then enable')
  assert.deepEqual(
    plain(requests.filter((row) => row.url.includes('/stt-hant/remote-mic/enabled')).map((row) => row.body)),
    [{ enabled: true }],
  )
})

test('the microphone is open only while recording and released after the take', async () => {
  const sound = fakeAudio()
  let acquisitions = 0
  let stops = 0
  const audio = {
    ...sound,
    getUserMedia: async (...args) => {
      acquisitions += 1
      const stream = await sound.getUserMedia(...args)
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track)
        track.stop = () => { stops += 1; stop() }
      }
      return stream
    },
  }
  const speech = createSpeech()
  speech.transcribe = async () => ({ ok: true, value: { text: '你好。', audioSeconds: 1, inferenceSeconds: 0 } })
  const { elements, render, zh } = mountConsole({
    speech,
    audio,
    respond: (url) => (String(url).includes('/stt-hant/convert') ? { text: '你好。' } : {}),
  })
  await settle(8)
  render()
  assert.equal(acquisitions, 0, 'opening the console does not acquire the microphone')
  assert.equal(stops, 0, 'no microphone track is waiting to be released')

  const button = (label) => elements.find((element) => element.type === 'button' && element.children.includes(label))
  button(zh['record.start']).props.onClick()
  await settle(12)
  render()
  assert.ok(button(zh['record.stop']), 'the recorder reached recording')
  assert.equal(acquisitions, 1, 'starting a recording acquires the microphone')
  assert.equal(stops, 0, 'the stream stays open for the length of the take')

  button(zh['record.stop']).props.onClick()
  await settle(20)
  render()
  assert.ok(button(zh['record.start']), 'the result is done and the button can start again')
  assert.equal(stops, 1, 'stopping the recording releases the microphone')

  button(zh['record.start']).props.onClick()
  await settle(12)
  render()
  assert.ok(button(zh['record.stop']), 'the second recording is running')
  assert.equal(acquisitions, 2, 'the next recording acquires a fresh stream')
})

test('the console names the microphone that will capture, not the system default', async () => {
  const remote = { name: '小米藍牙語音遙控器', serial: 'C0:5D:39:F8:3B:7E' }
  const status = { support: 'supported', enabled: true, phase: 'ready', seq: 1, device: remote.name, binding: remote }
  const ui = mountConsole({ respond: (url) => (url.includes('/stt-hant/remote-mic/status') ? status : {}) })
  await settle()
  ui.render()

  // The chain line answers "what will record the next words?". While ATVV is
  // armed that is the remote; reading 「系統預設麥克風」 there made a working
  // remote look like it had fallen back to the default microphone.
  const summary = ui.elements.find((element) => element.props?.className === 'stt-summary')
  assert.ok(summary, 'the console shows the chain summary')
  assert.ok(treeHasText(summary, remote.name), 'the microphone in the chain is the remote')
  assert.ok(!treeHasText(summary, zhLabel(ui.zh, 'mic.default')), 'not the default system microphone')
  assert.ok(
    !treeHasText(summary, zhLabel(ui.zh, 'use.lastSource.system').replace('{device}', zhLabel(ui.zh, 'mic.default'))),
    'and nothing has been recorded yet, so there is no last source',
  )

  // The row says what is still missing instead of claiming a key it does not have.
  const card = ui.elements.find((element) => element.props?.id === 'stt-hant-device-remote')
  assert.ok(treeHasText(card, zhLabel(ui.zh, 'remoteMic.keyUnbound')), 'an empty row asks for the remote’s own button')
})

test('a keyboard key in the remote row is not reported as the remote microphone', async () => {
  const remote = { name: '小米藍牙語音遙控器', serial: 'C0:5D:39:F8:3B:7E' }
  const status = { support: 'supported', enabled: true, phase: 'ready', seq: 1, device: remote.name, binding: remote }
  const f5 = { key: 'F5', code: 'F5', ctrl: false, alt: false, shift: false, meta: false, label: 'F5 · F5' }
  // The remote's voice button is the bare right Ctrl; that is the one binding
  // that can make the remote start streaming.
  const ctrl = { key: 'Control', code: 'ControlRight', ctrl: true, alt: false, shift: false, meta: false, label: '⌃Control · ControlRight' }
  const mount = async (binding) => {
    const ui = mountConsole({
      storage: { 'dsh-stt-hant.remote.voice': JSON.stringify([binding]) },
      respond: (url) => (url.includes('/stt-hant/remote-mic/status') ? status : {}),
    })
    await settle()
    ui.render()
    return ui
  }
  const card = (ui) => ui.elements.find((element) => element.props?.id === 'stt-hant-device-remote')

  const keyboard = await mount(f5)
  assert.ok(
    treeHasText(card(keyboard), zhLabel(keyboard.zh, 'remoteMic.keyCannot')),
    'a keyboard key falls back to the system microphone and the row says so',
  )
  assert.ok(
    !treeHasText(card(keyboard), zhLabel(keyboard.zh, 'remoteMic.keyOwns')),
    'the row must not promise the remote microphone for a key that cannot start it',
  )

  const modifier = await mount(ctrl)
  assert.ok(
    treeHasText(card(modifier), zhLabel(modifier.zh, 'remoteMic.keyOwns')),
    'the remote’s own button does own the remote microphone',
  )
})

test('the console reports which microphone produced the last take', async () => {
  const remote = { name: '小米藍牙語音遙控器', serial: 'C0:5D:39:F8:3B:7E' }
  const status = { support: 'supported', enabled: true, phase: 'ready', seq: 1, device: remote.name, binding: remote }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() {}
  }
  const ui = mountConsole({
    EventSource: FakeEventSource,
    respond: (url) => (url.includes('/stt-hant/remote-mic/status') ? status : {}),
  })
  await settle()
  ui.render()
  // The element log is flat, so a direct children scan covers the whole panel.
  const shows = (text) => ui.elements.some((element) => element.children.includes(text))
  const lastRemote = () => zhLabel(ui.zh, 'use.lastSource.remote').replace('{device}', remote.name)
  assert.ok(!shows(lastRemote()), 'nothing has been recorded yet')

  // A finished utterance from the remote's own stream: that is the source the
  // text came from, and the console has to name it (the device the system
  // microphone points at is irrelevant to it).
  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream, 'the panel listens to the remote microphone stream')
  stream.onmessage({
    data: JSON.stringify({
      ...status, seq: 2,
      transcript: { id: 'utt-1', text: '你好', raw: '你好', audioSeconds: 1 },
    }),
  })
  await settle(8)
  ui.render()
  assert.ok(shows(lastRemote()), 'the take is attributed to the remote’s own microphone')
})

test('a take from the system microphone is attributed to it', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const ui = mountConsole({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]) },
    audio: fakeAudio(),
    // The remote microphone is not armed here: this press is the system path.
    respond: (url) => (url.includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: false, phase: 'idle', seq: 1 }
      : {}),
  })
  await settle()
  const down = [...(ui.listeners.get('keydown') ?? [])]
  down[0]({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle(10)
  ui.render()
  assert.ok(
    ui.elements.some((element) => element.children.includes(
      zhLabel(ui.zh, 'use.lastSource.system').replace('{device}', zhLabel(ui.zh, 'mic.default')),
    )),
    'the take is attributed to the system microphone that recorded it',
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
  // And the other way round: a rule whose markup is gone is dead weight.
  assert.deepEqual(
    [...defined].filter((name) => !used.has(name)).sort(),
    [],
    'every styled class still has markup',
  )
})

test('a successful remote take clears the previous empty take’s error glyph', async () => {
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.onmessage = null; sources.push(this) }
    close() {}
  }
  const elements = []
  const react = createLiveReact(elements)
  const speech = createSpeech()
  const fetchImpl = async (path) => ({
    ok: true, status: 200,
    json: async () => {
      const url = String(path)
      if (url.includes('/stt-hant/remote-mic/status')) {
        return { support: 'supported', enabled: true, phase: 'ready', seq: 1, device: 'RC003' }
      }
      if (url.includes('/stt-hant/convert')) return { text: '好的。' }
      return {}
    },
  })
  const { plugin } = loadSandbox({ storage: {}, speech, react, reactEffects: true, fetchImpl, EventSource: FakeEventSource })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  const composer = state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  let inserted = 0
  const props = {
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: () => { inserted += 1; return true } },
  }
  react.render(composer.component, props)
  await settle()
  const chip = () => elements.find((element) => element.type === 'button' && element.props.className === 'stt-voice')
  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream)
  const send = (seq, fields) => stream.onmessage({ data: JSON.stringify({
    support: 'supported', enabled: true, device: 'RC003', seq, ...fields,
  }) })

  // An empty take sets a 3.5 s error notice. Its wording must not claim a
  // measured length; "VAD found no speech" is the fact we actually checked.
  send(2, { phase: 'recording' })
  await settle()
  react.render(composer.component, props)
  send(3, { phase: 'ready', transcript: { id: 'utt-empty', text: '', raw: '', audioSeconds: 0.4 } })
  await settle(8)
  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'error')
  assert.match(chip().props.title, /VAD 未偵測到語音/)

  // The next take lands inside that 3.5 s window: its text is delivered, so
  // the composer must stop showing the previous take's error triangle.
  send(4, { phase: 'recording' })
  await settle()
  react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'recording')
  send(5, { phase: 'ready', transcript: { id: 'utt-good', text: '好的。', raw: '好的。', audioSeconds: 1 } })
  await settle(8)
  react.render(composer.component, props)
  assert.equal(inserted, 1, 'the successful take still delivers its text')
  assert.equal(chip().props['data-state'], 'idle', 'the stale error glyph is gone after the successful take')
})

test('a cancelled pending microphone start does not leave an error triangle', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; sources.push(this) }
    close() {}
  }
  let resolveMedia
  const track = { stopped: false, stop() { this.stopped = true }, addEventListener() {} }
  const audio = {
    ...fakeAudio(),
    getUserMedia: () => new Promise((resolve) => {
      resolveMedia = () => resolve({ getTracks: () => [track] })
    }),
  }
  const speech = createSpeech()
  const ui = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '0',
    },
    speech,
    audio,
    EventSource: FakeEventSource,
    respond: (url) => (url.includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: true, phase: 'idle', seq: 1, device: 'RC003' }
      : {}),
  })
  await settle()
  const composer = ui.state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  const props = {
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: () => true },
  }
  ui.react.render(composer.component, props)
  const chip = () => ui.elements.find((element) => element.type === 'button' && element.props.className === 'stt-voice')
  const down = [...(ui.listeners.get('keydown') ?? [])][0]
  const catalogCalls = speech.catalogCalls
  down({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle(8)
  assert.ok(resolveMedia, `getUserMedia is pending (catalogCalls: ${catalogCalls} -> ${speech.catalogCalls})`)
  ui.react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'working')

  // The remote starts streaming while getUserMedia is still waiting. The
  // system path is cancelled; its pending preview then rejects with 'cancelled'.
  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream)
  stream.onmessage({ data: JSON.stringify({
    support: 'supported', enabled: true, device: 'RC003', seq: 2, phase: 'recording',
  }) })
  resolveMedia()
  await settle()
  ui.react.render(composer.component, props)
  assert.equal(track.stopped, true, 'the unused microphone stream was closed')
  assert.equal(chip().props['data-state'], 'recording', 'the remote microphone is the one still recording')
  stream.onmessage({ data: JSON.stringify({
    support: 'supported', enabled: true, device: 'RC003', seq: 3, phase: 'ready',
  }) })
  await settle()
  ui.react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'idle', 'the cancelled attempt must not leave a stale error glyph')
})

test('a failed microphone start clears its error glyph instead of keeping the triangle forever', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const timers = []
  const speech = createSpeech()
  speech.catalog = async () => { throw new Error('服務暫時不可用') }
  const ui = mountConsole({
    storage: {
      'dsh-stt-hant.remote.start': JSON.stringify([key]),
      'dsh-stt-hant.global.keys': '0',
    },
    speech,
    audio: fakeAudio(),
    timers,
  })
  await settle()
  const composer = ui.state.slots.find((row) => row.entry?.name === 'conversation.input.left')
  const props = {
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: () => true },
  }
  ui.react.render(composer.component, props)
  const chip = () => ui.elements.find((element) => element.type === 'button' && element.props.className === 'stt-voice')
  const before = timers.length
  const down = [...(ui.listeners.get('keydown') ?? [])][0]
  down({
    key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    repeat: false, target: null, preventDefault() {}, stopPropagation() {},
  })
  await settle()
  ui.react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'error')
  assert.match(chip().props.title, /服務暫時不可用/)

  const errorTimer = timers.slice(before).find((entry) => entry.ms === 4_000 && !entry.cleared)
  assert.ok(errorTimer, 'a start failure schedules its own clear timer')
  errorTimer.fn()
  ui.react.render(composer.component, props)
  assert.equal(chip().props['data-state'], 'idle', 'the error glyph clears by itself after the hold time')
})


test('the global key listener runs without a conversation or the console mounted', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; sources.push(this) }
    close() { this.closed = true }
  }
  const status = {
    platform: 'win32', support: 'supported', running: true, starting: false,
    mode: 'hotkeys', recent: [], seq: 0,
  }
  const speech = createSpeech()
  const fetchImpl = async (path) => {
    const url = String(path)
    const body = url.includes('/stt-hant/keys/') ? status
      : url.includes('/stt-hant/remote-mic/status')
        ? { support: 'supported', enabled: false, phase: 'idle', seq: 1 }
        : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const { plugin } = loadSandbox({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]), 'dsh-stt-hant.global.keys': '1' },
    speech,
    EventSource: FakeEventSource,
    fetchImpl,
  })
  const { ctx } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  await settle(8)

  // Deliberately no component was rendered: neither the composer control nor
  // the console exists on this page, exactly as on a settings or plugin page.
  const stream = sources.find((source) => source.url.includes('/stt-hant/keys/events'))
  assert.ok(stream, 'the plugin owns the helper stream, not a mounted screen')
  assert.equal(stream.closed, false)
  const baseline = speech.catalogCalls
  stream.onmessage({
    data: JSON.stringify({
      ...status, seq: 1,
      recent: [{
        id: 1, kind: 'key', down: true, repeat: false, key: 'F9', code: 'F9', hotkey: 'toggle',
        raw: { vk: 0x78, scan: 0x43, e0: false, shift: false, ctrl: false, alt: false, meta: false },
      }],
    }),
  })
  await settle()
  assert.equal(speech.catalogCalls, baseline + 1, 'the global key still reaches the recording session')
})

test('a remote-microphone transcript lands in the focused field with no conversation screen', async () => {
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; sources.push(this) }
    close() { this.closed = true }
  }
  const copies = []
  const speech = createSpeech()
  const field = {
    tagName: 'TEXTAREA', disabled: false, readOnly: false, value: '', isConnected: true,
    selectionStart: 0, selectionEnd: 0, getClientRects: () => [{}],
    focus() {}, setSelectionRange() {}, dispatchEvent() {}, getAttribute() { return null },
  }
  const fetchImpl = async (path) => {
    const url = String(path)
    const body = url.includes('/stt-hant/remote-mic/status')
      ? { support: 'supported', enabled: true, phase: 'ready', seq: 1, device: 'RC003' }
      : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const { plugin } = loadSandbox({
    storage: { 'dsh-stt-hant.output.mode': 'focused', 'dsh-stt-hant.global.keys': '0' },
    speech,
    EventSource: FakeEventSource,
    fetchImpl,
    clipboard: { writeText: async (text) => { copies.push(text) } },
    documentStub: { hasFocus: () => true, activeElement: field },
  })
  const { ctx } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  await settle(8)

  // No composer control and no console panel: only the plugin-wide runtime.
  const stream = sources.find((source) => source.url.includes('/stt-hant/remote-mic/events'))
  assert.ok(stream, 'the remote microphone stream is open without any mounted screen')
  assert.equal(stream.closed, false)
  stream.onmessage({ data: JSON.stringify({ support: 'supported', enabled: true, phase: 'ready', seq: 1 }) })
  await settle()
  stream.onmessage({
    data: JSON.stringify({
      support: 'supported', enabled: true, phase: 'ready', seq: 2, device: 'RC003',
      transcript: { id: 'utt-page', text: '你好。', raw: '你好。', audioSeconds: 1 },
    }),
  })
  await settle(8)
  assert.equal(field.value, '你好', 'the transcript goes into the field the user is in')
  assert.deepEqual(copies, [], 'it did not fall back to the clipboard')
})

test('unmounting the console and composer leaves the plugin-owned runtime alive', async () => {
  const key = { key: 'F9', code: 'F9', ctrl: false, alt: false, shift: false, meta: false, label: 'F9 · F9' }
  const sources = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; sources.push(this) }
    close() { this.closed = true }
  }
  const status = {
    platform: 'win32', support: 'supported', running: true, starting: false,
    mode: 'hotkeys', recent: [], seq: 0,
  }
  const speech = createSpeech()
  const elements = []
  const react = createReact(elements, { effects: true })
  const fetchImpl = async (path) => {
    const url = String(path)
    const body = url.includes('/stt-hant/keys/') ? status
      : url.includes('/stt-hant/remote-mic/status')
        ? { support: 'supported', enabled: true, phase: 'ready', seq: 1 }
        : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const { plugin } = loadSandbox({
    storage: { 'dsh-stt-hant.remote.start': JSON.stringify([key]), 'dsh-stt-hant.global.keys': '1' },
    speech, react, reactRecords: elements, reactEffects: true, fetchImpl, EventSource: FakeEventSource,
  })
  const { ctx, state } = createContext(speech)
  ctx.inject = (deps, callback) => {
    if (deps.includes('remote.speech')) return callback({ remote: { speech }, effect: ctx.effect })
    if (deps.includes('layout')) return callback({ layout: { selectPanel() {} }, effect: ctx.effect })
    return callback({ effect: ctx.effect })
  }
  plugin.apply(ctx)
  state.slots.find((row) => row.entry?.name === 'main').component({ t: (name) => name })
  state.slots.find((row) => row.entry?.name === 'conversation.input.left').component({
    t: (name) => name,
    inputActions: { captureInsertion: () => null, insertText: () => true },
  })
  await settle(8)
  assert.equal(sources.length, 2, 'the streams are opened once, not per component')

  // React emits each effect cleanup on unmount. That must no longer release the
  // last reference to the streams: the plugin is still running.
  for (const cleanup of react.cleanups) if (typeof cleanup === 'function') cleanup()
  assert.ok(sources.every((source) => source.closed === false), 'both streams survive leaving the screens')
  const baseline = speech.catalogCalls
  sources.find((source) => source.url.includes('/stt-hant/keys/events')).onmessage({
    data: JSON.stringify({
      ...status, seq: 1,
      recent: [{
        id: 1, kind: 'key', down: true, repeat: false, key: 'F9', code: 'F9', hotkey: 'toggle',
        raw: { vk: 0x78, scan: 0x43, e0: false, shift: false, ctrl: false, alt: false, meta: false },
      }],
    }),
  })
  await settle()
  assert.equal(speech.catalogCalls, baseline + 1, 'a key still starts recording after the surfaces unmount')
})
