/**
 * Browser half of dsh-stt-hant.
 *
 * One sidebar entry opens a test console for the speech pipeline: pick a
 * recognizer, download it, choose the language, record, then read the raw
 * (Simplified) transcript beside the Traditional one. The console also binds a
 * Bluetooth remote's buttons to start and stop recording, because a voice remote
 * only ever sends HID key presses.
 *
 * Written as a plain module factory (no build step): React comes from the
 * browser module table, everything else is local. Visible text goes through the
 * Client locale service under the `stt-hant` namespace (Traditional Chinese and
 * English); colours and surfaces use `--dsw-alias-*` theme tokens only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-stt-hant',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** Sidebar entry id; doubles as the keyed `main` panel key. */
    const PANEL_ID = 'stt-hant'
    /** Shown in the panel footer so a stale client bundle is obvious. */
    const PLUGIN_VERSION = '0.29.1'
    /** Conversion variants the panel may switch between. */
    const CONVERT_VARIANTS = ['s2hk', 's2twp', 's2tw', 's2t']
    /**
     * Where a finished transcript goes. `draft` inserts into the DSH composer,
     * `focused` asks the host to type it into whatever window has the focus,
     * `clipboard` copies it. This used to be a two-way choice plus a separate
     * "copy instead of inserting" flag, which asked one question twice.
     */
    const OUTPUT_MODES = ['draft', 'focused', 'clipboard']
    /**
     * Input types that do not take typed text: a paste into one of them lands
     * nowhere, which is how "the key worked but nothing appeared" happens when
     * the focus sits on a button.
     */
    const NON_TEXT_INPUTS = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
    /**
     * The recognizers this plugin ships. They share one local model and differ
     * only in the Traditional conversion step, so the "Traditional output"
     * switch may move DSH's built-in microphone between them — and only between
     * them. Any other provider was picked on purpose and is left alone.
     */
    const LOCAL_RECOGNIZERS = ['sensevoice-local', 'sensevoice-hant']
    /** Plain-language name of each variant: the codes are an implementation detail. */
    const REGION_LABELS = { s2hk: 'region.hk', s2twp: 'region.tw', s2tw: 'region.twGlyph', s2t: 'region.glyph' }
    const KEY_NAMES = {
      62: '語音', 40: 'OK', 82: '上', 81: '下', 80: '左', 79: '右', 74: 'Home',
      101: '選單', 53: 'TV', 102: '電源', 241: '返回', 128: '音量＋', 129: '音量－',
    }
    const KEY_ACTIONS = ['', 'panel', 'last']

    /**
     * localStorage keys. The binding keys keep their v0.1 names so an existing
     * shortcut or remote binding survives the upgrade to the unified key set.
     */
    const STORAGE = {
      microphone: 'dsh-stt-hant.microphone',
      recordToggle: 'dsh-stt-hant.remote.start',
      recordStop: 'dsh-stt-hant.remote.stop',
      recordHold: 'dsh-stt-hant.remote.hold',
      recordRemote: 'dsh-stt-hant.remote.voice',
      recordCopy: 'dsh-stt-hant.record.copy',
      recordMigrated: 'dsh-stt-hant.record.migrated',
      outputMode: 'dsh-stt-hant.output.mode',
      remoteMic: 'dsh-stt-hant.remoteMic',
      inputPriority: 'dsh-stt-hant.input.priority',
      globalKeys: 'dsh-stt-hant.global.keys',
      tab: 'dsh-stt-hant.tab',
    }

    /** The v0.1 single hold-to-talk key, migrated into the unified key set. */
    const LEGACY_HOTKEY = 'dsh-stt-hant.hotkey'
    const LEGACY_HOTKEY_COPY = 'dsh-stt-hant.hotkey-copy'
    /** Same-tab notification so the composer control follows the console's picker. */
    const MICROPHONE_EVENT = 'dsh-stt-hant:microphone'

    /** How many keys one action may listen to: the keyboard one and the remote one. */
    const MAX_BINDINGS = 2

    /**
     * The remote microphone's own trigger is the one voice button the remote has,
     * so its slot holds a single key.
     */
    const MAX_REMOTE_BINDINGS = 1

    /** Which storage key backs each binding slot. */
    const SLOT_STORAGE = {
      toggle: STORAGE.recordToggle,
      stop: STORAGE.recordStop,
      remote: STORAGE.recordRemote,
    }

    /** Cap for one slot; the remote microphone has a single button to learn. */
    function slotCap(which) {
      return which === 'remote' ? MAX_REMOTE_BINDINGS : MAX_BINDINGS
    }

    const store = {
      read(key, fallback) {
        try {
          const value = window.localStorage.getItem(key)
          return value === null ? fallback : value
        } catch { return fallback }
      },
      write(key, value) {
        try {
          if (value === undefined || value === null || value === '') window.localStorage.removeItem(key)
          else window.localStorage.setItem(key, value)
        } catch { /* private mode: keep the in-memory value only */ }
      },
    }

    // ── remote key probe: the console's 按鍵測試 area ──
    // Which of the remote's buttons the plugin can actually see is not something
    // to guess at. Three independent sources feed this probe, and a button that
    // shows up in none of them is beyond what the current capture paths reach:
    //   page   the browser's own keydown/keyup — what DSH itself receives;
    //   host    the global helper's stream — only the keys it was asked to watch;
    //   remote  the remote's HID reports over ATVV (the macOS helper today).
    // Recording keys are suspended while it runs, so pressing the voice button
    // tests the button instead of starting a recording.
    const PROBE_LIMIT = 40
    /**
     * The buttons the guided check walks through: the remote's own set, in the
     * order printed on the device. A button that never produces an event cannot
     * report itself, so the only way to record "this one is missing" is to ask
     * for it by name and wait — which is what the check does.
     */
    const REMOTE_BUTTONS = [
      'voice', 'ok', 'up', 'down', 'left', 'right',
      'home', 'menu', 'back', 'tv', 'power', 'volumeUp', 'volumeDown',
    ]
    /**
     * Keys Windows never hands to an application. The key test asks the global
     * helper to watch these while it is open: if the OS still reports their
     * state, the button can become a recording key through the watched-key path
     * even though no page ever sees a `keydown` for it.
     */
    const PROBE_WATCH_CANDIDATES = [
      'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute',
      'BrowserBack', 'BrowserForward', 'MediaPlayPause',
    ]
    /** How long one button gets before it is recorded as missing. */
    const CHECK_TIMEOUT_MS = 6_000
    const keyProbe = {
      active: false,
      entries: [], // newest first
      keys: [], // one row per distinct key, newest first
      listeners: new Set(),
      nextId: 1,
      classifying: new Set(),
      remoteSeen: 0,
      check: { running: false, index: 0, results: [], timer: 0, graceUntil: 0, strikes: 0 },
      snapshot() {
        return {
          active: this.active,
          entries: this.entries.slice(),
          keys: this.keys.map((row) => ({ ...row })),
          check: {
            running: this.check.running,
            index: this.check.index,
            total: REMOTE_BUTTONS.length,
            button: this.check.running ? REMOTE_BUTTONS[this.check.index] ?? null : null,
            retry: this.check.running && this.check.strikes > 0,
            results: this.check.results.map((row) => ({ ...row })),
          },
        }
      },
      notify() {
        for (const listener of [...this.listeners]) {
          try { listener() } catch { /* a component listener must not break the reader */ }
        }
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
      setActive(next) {
        const active = next === true
        if (active === this.active) return
        this.active = active
        // Leaving the area abandons a half-done check instead of letting it
        // time out in the background.
        if (!active) this.stopCheck()
        this.notify()
      },
      clear() {
        this.entries = []
        this.keys = []
        this.notify()
      },
      /** One event from any source, plus the per-key roll-up behind it. */
      record(source, event) {
        if (!this.active) return
        this.entries = [{
          id: this.nextId++,
          source,
          at: new Date().toLocaleTimeString(),
          down: event.down === true,
          label: event.label ?? '',
          detail: event.detail ?? '',
        }, ...this.entries].slice(0, PROBE_LIMIT)
        if (typeof event.key === 'string' && event.key !== '') this.rollUp(source, event)
        // While a check is running every event is also written to the log: if a
        // button "does not respond", the record has to show whether nothing
        // arrived at all or something arrived and was not credited.
        if (this.check.running) this.persistEvent(source, event)
        // A guided check is asking for one button right now; the first event to
        // arrive is that button's answer.
        if (this.check.running && event.down !== false) this.checkHit(source, event)
        this.notify()
      },
      rollUp(source, event) {
        const id = `${event.key}|${event.code ?? ''}`
        let row = this.keys.find((entry) => entry.id === id)
        if (row === undefined) {
          row = {
            id, key: event.key, code: event.code ?? '', page: 0, host: 0, remote: 0,
            classified: false, hotkey: false, poll: false, vk: null, unknown: false,
          }
          this.keys = [row, ...this.keys]
        }
        row[source] += 1
        if (source === 'page' && !row.classified) this.classify(row)
      },
      /**
       * Ask the host whether this key can become a system-wide trigger. The
       * host answers from the same table the real binding uses, so the page
       * never claims more than the plugin can do; nothing is registered.
       */
      classify(row) {
        if (this.classifying.has(row.id)) return
        this.classifying.add(row.id)
        void fetchJson('/stt-hant/keys/classify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keys: [{ key: row.key, code: row.code }] }),
        }).then((payload) => {
          const answer = Array.isArray(payload?.results) ? payload.results[0] : undefined
          if (answer === undefined || answer === null) {
            row.classified = true
            row.unknown = true
            this.notify()
            return
          }
          row.hotkey = answer.hotkey === true
          row.poll = answer.poll === true
          row.vk = Number.isFinite(answer.vk) ? answer.vk : null
          row.classified = true
          this.notify()
        }).catch(() => {
          // A host that predates the route answers 404/405; the page says so
          // instead of leaving the row on "checking" forever.
          row.classified = true
          row.unknown = true
          this.notify()
        }).finally(() => {
          this.classifying.delete(row.id)
        })
      },
      // ── the guided check: ask for one button at a time ──
      startCheck() {
        this.clearCheckTimer()
        this.check.running = true
        this.check.index = 0
        this.check.results = []
        this.check.strikes = 0
        this.armCheck()
        this.notify()
      },
      armCheck() {
        this.clearCheckTimer()
        if (!this.check.running) return
        if (this.check.index >= REMOTE_BUTTONS.length) {
          this.finishCheck()
          return
        }
        this.check.timer = window.setTimeout(() => { this.checkMissed() }, CHECK_TIMEOUT_MS)
        this.notify()
      },
      clearCheckTimer() {
        if (this.check.timer) window.clearTimeout(this.check.timer)
        this.check.timer = 0
      },
      checkHit(source, event) {
        if (!this.check.running) return
        // One physical press can arrive from two sources (the window sees the
        // key *and* the helper reports it). Without this window the second copy
        // would be credited to the next button in the list.
        if (Date.now() < this.check.graceUntil) return
        const button = REMOTE_BUTTONS[this.check.index]
        if (button === undefined) return
        const attempts = this.check.strikes + 1
        this.check.graceUntil = Date.now() + 500
        this.check.strikes = 0
        this.checkRecord({
          button,
          found: true,
          key: typeof event.key === 'string' ? event.key : '',
          label: event.label ?? '',
          source,
          attempts,
        })
      },
      checkMissed() {
        if (!this.check.running) return
        const button = REMOTE_BUTTONS[this.check.index]
        if (button === undefined) return
        // A sleeping remote swallows the press that wakes it (the connection has
        // to come back first), so one quiet window is not proof that a button is
        // unreachable: ask a second time before writing "not detected".
        if (this.check.strikes < 1) {
          this.check.strikes += 1
          this.check.timer = window.setTimeout(() => { this.checkMissed() }, CHECK_TIMEOUT_MS)
          this.notify()
          return
        }
        this.check.strikes = 0
        this.checkRecord({ button, found: false, attempts: 2 })
      },
      /** "Skip" is a deliberate miss: the user could not try that button. */
      skipCheck() {
        if (!this.check.running) return
        const button = REMOTE_BUTTONS[this.check.index]
        if (button === undefined) return
        this.check.strikes = 0
        this.checkRecord({ button, found: false, skipped: true })
      },
      checkRecord(entry) {
        this.check.results = [...this.check.results, entry]
        this.check.index += 1
        this.persistCheck(entry)
        this.armCheck()
        this.notify()
      },
      finishCheck() {
        this.check.running = false
        this.clearCheckTimer()
        const missing = this.check.results.filter((row) => !row.found).map((row) => row.button)
        this.persistCheck({
          event: 'probe-check-done',
          total: REMOTE_BUTTONS.length,
          found: this.check.results.filter((row) => row.found).map((row) => row.button),
          missing,
        })
        this.notify()
      },
      stopCheck() {
        if (!this.check.running) return
        this.check.running = false
        this.clearCheckTimer()
        this.persistCheck({ event: 'probe-check-stopped', done: this.check.results.length })
        this.notify()
      },
      /**
       * Keep the check on disk, so the result survives a reload and can be read
       * back from `~/.dsh/cache/dsh-stt-hant/telemetry-client.jsonl`. The
       * telemetry route already exists on older hosts, so a check works without
       * waiting for a host restart.
       */
      persistCheck(entry) {
        try {
          void fetchJson('/stt-hant/telemetry', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              event: 'probe-check',
              client: PLUGIN_VERSION,
              platform: globalKeysRuntime.status?.platform ?? null,
              ...entry,
            }),
          }).catch(() => {})
        } catch { /* diagnostics are best effort */ }
      },
      /** One raw event during a check: which path heard what, and when. */
      persistEvent(source, event) {
        try {
          void fetchJson('/stt-hant/telemetry', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              event: 'probe-event',
              client: PLUGIN_VERSION,
              source,
              down: event.down === true,
              key: typeof event.key === 'string' ? event.key : '',
              code: typeof event.code === 'string' ? event.code : '',
            }),
          }).catch(() => {})
        } catch { /* diagnostics are best effort */ }
      },
    }

    // ── recording keys: one set for the keyboard and the remote ──
    // A Bluetooth remote's buttons reach the page as ordinary keyboard events,
    // so the same bindings serve both devices. Nothing here waits for a remote
    // to be bound: with only a microphone, these keys still record and insert.

    /**
     * A binding whose key is itself a modifier, such as the remote's right Ctrl.
     * The remote sends a bare modifier, so refusing these would make the one
     * button it has impossible to bind.
     */
    function isModifierBinding(binding) {
      return binding !== null && MODIFIER_KEYS.includes(binding.key)
    }

    /** Exact match, modifiers included; a lone modifier matches by key and code. */
    function matchesBinding(binding, event) {
      if (binding === null) return false
      if (binding.key !== event.key) return false
      if (binding.code !== '' && binding.code !== event.code) return false
      // The modifier flags on a modifier's own keydown are platform-dependent
      // (Windows reports Ctrl down for the Control keydown, some platforms do
      // not), and no other key can produce the same key+code pair, so a lone
      // modifier ignores the flags instead of matching unreliably.
      if (isModifierBinding(binding)) return true
      return binding.ctrl === (event.ctrlKey === true)
        && binding.alt === (event.altKey === true)
        && binding.shift === (event.shiftKey === true)
        && binding.meta === (event.metaKey === true)
    }

    /**
     * Shared recording controls. `micSession` owns the microphone and the
     * transcript; this object owns the bindings and the keyboard/remote events.
     *
     * Each action holds a *list* of bindings: the keyboard key and the remote's
     * button are different keys, and both must be able to start a recording.
     */
    const recordingKeys = {
      toggle: normalizeBindings(store.read(STORAGE.recordToggle, '')),
      stop: normalizeBindings(store.read(STORAGE.recordStop, '')),
      // The remote's own voice button, owned by the ATVV card: it is the only
      // key that can mean "record from the remote's microphone".
      remote: normalizeBindings(store.read(STORAGE.recordRemote, '')).slice(0, MAX_REMOTE_BINDINGS),
      hold: store.read(STORAGE.recordHold, '') === '1',
      learning: null, // 'toggle' | 'stop' | 'remote' | null
      holdKey: null,
      // Set per delivered key: a watched modifier (the remote's own button) also
      // reports its release, so holding works there; a system hotkey does not.
      polled: false,
      recent: [],
      listeners: new Set(),
      snapshot() {
        return {
          toggle: this.toggle,
          stop: this.stop,
          remote: this.remote,
          hold: this.hold,
          learning: this.learning,
          recent: this.recent,
          phase: micSession.phase,
          error: micSession.error,
        }
      },
      notify() { for (const listener of [...this.listeners]) { try { listener() } catch { /* ignore */ } } },
      subscribe(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
      /** Write one slot's list to its storage key ('' when empty). */
      persist(which) {
        const list = this[which]
        store.write(SLOT_STORAGE[which], list.length === 0 ? '' : JSON.stringify(list))
      },
      save(which, list) {
        this[which] = list
        this.persist(which)
        this.notify()
        // A hotkey registration is a copy of these bindings; keep it in step.
        scheduleGlobalBindingsSync()
      },
      add(which, binding) {
        const kept = this[which].filter((existing) => !sameBinding(existing, binding))
        this.save(which, [...kept, binding].slice(-slotCap(which)))
      },
      remove(which, index) {
        this.save(which, this[which].filter((_, position) => position !== index))
      },
      clear(which) { this.save(which, []) },
      setHold(value) {
        this.hold = value === true
        store.write(STORAGE.recordHold, this.hold ? '1' : '')
        this.notify()
      },
      learn(which) { this.learning = which; this.notify() },
      cancelLearning() { this.learning = null; this.notify() },
      match(event) {
        // The remote's own button is the most specific claim: it names one
        // microphone, while the other two slots only name an action.
        if (this.remote.some((binding) => matchesBinding(binding, event))) return 'remote'
        if (this.toggle.some((binding) => matchesBinding(binding, event))) return 'toggle'
        if (this.stop.some((binding) => matchesBinding(binding, event))) return 'stop'
        return null
      },
      remember(event, matched) {
        this.recent = [{
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          at: new Date().toLocaleTimeString(),
          key: `${modifierText(event)}${event.key === ' ' ? 'Space' : event.key}`,
          code: event.code || '—',
          matched,
        }, ...this.recent].slice(0, 8)
        this.notify()
      },
      /** Log a key the global helper saw but could not name, with its raw codes. */
      rememberRaw(label) {
        this.recent = [{
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          at: new Date().toLocaleTimeString(),
          key: label,
          code: '—',
          matched: false,
        }, ...this.recent].slice(0, 8)
        this.notify()
      },
      capture(event) {
        if (event.key === 'Escape') { this.cancelLearning(); return true }
        // A lone modifier is a legitimate trigger: the Xiaomi remote's voice
        // button is a bare right Ctrl, and it is the only button it sends.
        const which = this.learning
        if (which === null) return false
        const descriptor = describeBinding(event)
        // A key can only serve one slot: drop it from every other list, so the
        // remote's own button cannot also start a recording with the system
        // microphone (and vice versa).
        for (const other of Object.keys(SLOT_STORAGE)) {
          if (other === which) continue
          const keptOther = this[other].filter((binding) => !sameBinding(binding, descriptor))
          if (keptOther.length !== this[other].length) {
            this[other] = keptOther
            this.persist(other)
          }
        }
        const kept = this[which].filter((binding) => !sameBinding(binding, descriptor))
        this[which] = [...kept, descriptor].slice(-slotCap(which))
        this.persist(which)
        this.learning = null
        this.notify()
        scheduleGlobalBindingsSync()
        return true
      },
      handleDown(event) {
        if (event.repeat) return false
        // The key-test area owns the keyboard while it is open: pressing a
        // button there has to test the button, not start a recording (and then
        // deliver text somewhere).
        if (keyProbe.active) return false
        if (this.learning !== null) return this.capture(event)
        if (event.key === 'Escape' && micSession.phase !== 'idle') {
          micSession.cancel()
          return true
        }
        // The binding is explicit, so it also fires while the composer has
        // focus: that is where the user is when starting a recording. Pick a
        // dedicated key (F-key, modified key, remote button) rather than a
        // printable character that typing needs.
        const matched = this.match(event)
        if (matched === null) return false
        this.remember(event, true)
        // The remote microphone is started by the remote's own button over
        // Bluetooth, so when the helper is connected this press already reaches
        // it: starting the system microphone as well would record the same words
        // twice. When the helper is not connected the key still has to do
        // something useful, so it falls back to the selected microphone below.
        //
        // Only a key that could *be* the remote's own button (a lone modifier —
        // the remote's voice button is a bare right Ctrl) is handed over. A
        // keyboard key bound to this row can never make the remote start
        // streaming, so handing it over would leave the press doing nothing at
        // all — the "fallback path is dead" report.
        const remoteBinding = matched === 'remote'
          ? this.remote.find((binding) => matchesBinding(binding, event)) ?? null
          : null
        if (matched === 'remote' && remoteMicOwnsKey()
          && remoteBinding !== null && isModifierBinding(remoteBinding)) {
          return true
        }
        if (matched === 'toggle' || matched === 'remote') {
          if (micSession.phase === 'recording' || micSession.phase === 'requesting') {
            void micSession.stop()
          } else if (micSession.phase === 'idle' || micSession.phase === 'feedback' || micSession.phase === 'error') {
            // Push to talk: remember the key so its release can end the take.
            // A system hotkey only reports "pressed", but Windows swallows the
            // press, not the release — the focused window still receives the
            // key-up, so the page's own listener can finish the recording for a
            // hotkey too. A watched key reports both edges through the helper.
            if (this.hold) this.holdKey = { key: event.key, code: event.code }
            void micSession.start()
          }
        } else if (micSession.phase === 'recording' || micSession.phase === 'requesting') {
          void micSession.stop()
        }
        return true
      },
      handleUp(event) {
        if (this.learning !== null) return false
        if (!this.hold || this.holdKey === null) return false
        if (event.key !== this.holdKey.key || (this.holdKey.code !== '' && event.code !== this.holdKey.code)) return false
        this.holdKey = null
        if (micSession.phase === 'recording' || micSession.phase === 'requesting') void micSession.stop()
        return true
      },
    }

    // Promote the v0.1 hold-to-talk shortcut into the first binding row once. The
    // old key is left in place so a rollback to the previous bundle keeps working,
    // and the migration flag keeps a later "clear" from resurrecting it.
    if (store.read(STORAGE.recordMigrated, '') !== '1') {
      if (recordingKeys.toggle.length > 0) {
        // An old remote binding already fills the first row; do not later
        // resurrect a cleared row from the legacy shortcut.
        store.write(STORAGE.recordMigrated, '1')
      } else {
        const legacy = normalizeBinding(store.read(LEGACY_HOTKEY, ''))
        if (legacy !== null) {
          recordingKeys.toggle = [legacy]
          store.write(STORAGE.recordToggle, JSON.stringify(recordingKeys.toggle))
          if (store.read(STORAGE.recordHold, '') === '') store.write(STORAGE.recordHold, '1')
          recordingKeys.hold = true
          store.write(STORAGE.recordMigrated, '1')
        }
      }
    }

    // A key belongs to exactly one row. The panel removes a key from every other
    // slot when it is captured, but a stale storage (an older bundle, a hand
    // edited profile) could still list one key in two rows — the console would
    // then show the same chip twice, which reads as a duplicate binding.
    // `match()` claims remote first, then the microphone keys, then the
    // dedicated stop key, so normalise to that same order once on load.
    {
      const claimed = []
      for (const which of ['remote', 'toggle', 'stop']) {
        const kept = recordingKeys[which].filter(
          (binding) => !claimed.some((owned) => sameBinding(owned, binding)),
        )
        if (kept.length !== recordingKeys[which].length) {
          recordingKeys[which] = kept
          store.write(SLOT_STORAGE[which], kept.length === 0 ? '' : JSON.stringify(kept))
        }
        for (const binding of kept) claimed.push(binding)
      }
    }

    /**
     * Which microphone actually captured the take the user is looking at.
     *
     * Both surfaces used to *guess* this from the ATVV phase and then name a
     * device — with no device picked that guess read 「系統預設麥克風」, so a
     * working remote looked like it had fallen back to the default microphone
     * even while it was the one recording. A guess is not evidence: each capture
     * path writes itself here when a take really starts (or its transcript
     * arrives), and the console and the composer report that instead.
     *
     * `label` is the name the user recognises (the remote's, or the
     * microphone's); `deviceId` lets a surface resolve the label later when the
     * take started before any enumeration knew it.
     */
    const captureSource = {
      last: null, // { kind: 'remote' | 'system', label: string, deviceId: string, at: number }
      set(kind, label, deviceId = '') {
        this.last = {
          kind,
          label: typeof label === 'string' ? label : '',
          deviceId: typeof deviceId === 'string' ? deviceId : '',
          at: Date.now(),
        }
      },
    }

    /**
     * deviceId → label, filled by every enumeration. A take records its source
     * when it starts, and the label of a device is only readable from a list
     * (and only after the microphone permission exists).
     */
    const microphoneLabels = new Map()

    /**
     * Remember the labels of one `enumerateDevices()` result.
     * @param {Array<object>} inputs - audio input devices.
     * @param {string} selected - the stored deviceId ('' means the system default).
     * @param {object|null} [chosen] - the device already resolved for display, if any.
     */
    function rememberMicrophoneLabels(inputs, selected, chosen = null) {
      for (const device of inputs) {
        if (typeof device?.deviceId === 'string' && device.deviceId !== '' && device.label) {
          microphoneLabels.set(device.deviceId, device.label)
        }
      }
      const pick = chosen ?? (selected === ''
        ? inputs.find((device) => device.deviceId === 'default') ?? inputs[0]
        : inputs.find((device) => device.deviceId === selected))
      if (pick?.label) microphoneLabels.set(selected, pick.label)
    }

    /**
     * True when the row that owns the remote's microphone holds a key that can
     * actually *be* the remote's own button.
     *
     * The remote starts streaming by itself when its own button is held; a
     * keyboard key bound in that row cannot make it do that, so the press falls
     * back to the system microphone. The row's note has to say so — promising
     * the remote's microphone for a key that can never start it is the report
     * "it does not pick the remote voice, it picks the system default one".
     */
    function remoteKeyCanStartRemote() {
      return recordingKeys.remote.some((binding) => isModifierBinding(binding))
    }

    /**
     * One microphone recording, shared by every trigger. It reads the device the
     * console shows, transcribes with the selected provider, applies the
     * Traditional conversion, then delivers it to the chosen output (draft,
     * focused window or clipboard).
     */
    const micSession = {
      phase: 'idle', // idle | requesting | recording | transcribing | feedback | error
      error: '',
      recorder: null,
      selection: null,
      maxDuration: 120,
      maxBytes: 0,
      token: 0,
      timer: 0,
      stopRequested: false,
      listeners: new Set(),
      snapshot() { return { phase: this.phase, error: this.error } },
      notify() { for (const listener of [...this.listeners]) { try { listener() } catch { /* ignore */ } } },
      subscribe(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
      setPhase(phase, error = '') { this.phase = phase; this.error = error; this.notify() },
      /** Show a transient microphone error; every error state clears on its own. */
      fail(error, token = this.token, holdMs = 4_000) {
        this.setPhase('error', error)
        window.clearTimeout(this.timer)
        this.timer = window.setTimeout(() => {
          if (token === this.token && this.phase === 'error') this.setPhase('idle')
        }, holdMs)
      },
      async start() {
        if (this.phase === 'requesting' || this.phase === 'recording' || this.phase === 'transcribing') return
        const token = ++this.token
        window.clearTimeout(this.timer)
        this.stopRequested = false
        if (speechNamespace === null) { this.fail('語音服務尚未就緒', token); return }
        // The remote's stream is already capturing this speech. Opening the
        // system microphone as well records the same words twice, so the press
        // is refused rather than queued: one microphone at a time. The refusal
        // is shown where both surfaces can see it, then clears itself.
        if (remoteMicRuntime.status?.phase === 'recording') {
          this.fail('遙控器正在收音：同一時間只會開一個麥克風。', token, 2_500)
          setRemoteMicNotice('遙控器正在收音：同一時間只會開一個麥克風。')
          return
        }
        clearRemoteMicErrorNotice()
        this.setPhase('requesting')
        try {
          const catalog = await unwrap(speechNamespace.catalog())
          if (token !== this.token) return
          const selection = catalog?.selection ?? {}
          const provider = (catalog?.providers ?? []).find((entry) => entry.id === selection.providerId)
          if (!provider) throw new Error('找不到識別服務')
          if (!['ready', 'standby', 'waking'].includes(provider.preparation?.phase ?? 'ready')) {
            throw new Error('識別模型尚未準備好')
          }
          this.maxDuration = Number.isFinite(catalog?.maxDurationSeconds) ? catalog.maxDurationSeconds : 120
          this.maxBytes = Number.isFinite(catalog?.maxAudioBytes) ? catalog.maxAudioBytes : 0
          this.selection = {
            providerId: selection.providerId ?? 'sensevoice-local',
            language: selection.language ?? 'auto',
          }
          const deviceId = store.read(STORAGE.microphone, '')
          const recorder = new Recording(() => {}, deviceId)
          this.recorder = recorder
          await recorder.start((failure) => {
            if (token !== this.token || this.phase === 'transcribing') return
            this.recorder = null
            this.fail(failureText(failure), token)
          })
          if (token !== this.token) { void recorder.dispose(); return }
          if (this.stopRequested) {
            // A push-to-talk tap can be released before getUserMedia resolves.
            this.stopRequested = false
            void recorder.dispose()
            this.setPhase('idle')
            return
          }
          this.setPhase('recording')
          // Attribute the take only now: a refused permission or a missing
          // device never recorded anything, and this path is the truth the
          // console reports instead of guessing from the ATVV phase.
          captureSource.set('system', microphoneLabels.get(deviceId) ?? '', deviceId)
          this.timer = window.setTimeout(() => { void this.stop() }, Math.max(1, this.maxDuration) * 1000)
        } catch (error) {
          // stop()/cancel() can invalidate this attempt while getUserMedia or
          // catalog() is still pending. A cancelled attempt must never come
          // back later and paint a stale error triangle.
          if (token !== this.token) return
          this.recorder = null
          this.fail(failureText(error), token)
        }
      },
      async stop() {
        if (this.phase === 'requesting') {
          // The microphone request is still pending; start() consumes the flag.
          this.stopRequested = true
          return
        }
        if (this.phase !== 'recording') return
        const token = this.token
        window.clearTimeout(this.timer)
        this.setPhase('transcribing')
        try {
          const recorder = this.recorder
          this.recorder = null
          if (recorder === null) throw new Error('錄音尚未開始')
          const bytes = await recorder.stop(this.maxDuration)
          if (token !== this.token) return
          if (bytes.byteLength === 0) throw new Error('沒有錄到聲音')
          if (this.maxBytes > 0 && bytes.byteLength > this.maxBytes) throw new Error('錄音超過服務限制')
          if (speechNamespace === null) throw new Error('語音服務尚未就緒')
          let providerId = this.selection?.providerId ?? 'sensevoice-local'
          const language = this.selection?.language ?? 'auto'
          if (providerId === 'sensevoice-hant') providerId = 'sensevoice-local'
          const transcript = await unwrap(speechNamespace.transcribe(
            { audioBase64: audioBase64(bytes), providerId, language },
            new AbortController().signal,
          ))
          if (token !== this.token) return
          const converted = cleanTranscript(await convertTranscriptText(transcript.text))
          if (converted === '') throw new Error('沒有辨識到文字')
          await deliverTranscript(converted)
          this.setPhase('feedback')
          this.timer = window.setTimeout(() => {
            if (token === this.token && this.phase === 'feedback') this.setPhase('idle')
          }, 1_800)
        } catch (error) {
          if (token !== this.token) return
          this.recorder = null
          this.fail(failureText(error), token)
        }
      },
      cancel() {
        this.token += 1
        window.clearTimeout(this.timer)
        const recorder = this.recorder
        this.recorder = null
        if (recorder !== null) void recorder.dispose()
        this.setPhase('idle')
      },
    }

    /** Readable text for one recording failure; never let a UI callback throw. */
    function failureText(failure) {
      const kind = failure?.kind
      const known = {
        permission: '麥克風權限未開啟',
        unavailable: '這個瀏覽器不支援錄音',
        empty: '沒有錄到聲音',
        cancelled: '錄音已取消',
        interrupted: '麥克風中斷',
        deviceMissing: '找不到選定的麥克風',
      }
      return known[kind] ?? errorText(failure)
    }

    function setRemoteMicNotice(text, tone = 'info') {
      remoteMicRuntime.notice = text
      remoteMicRuntime.noticeTone = tone
      notifyRemoteMicRuntime()
      window.setTimeout(() => {
        if (remoteMicRuntime.notice === text) {
          remoteMicRuntime.notice = null
          remoteMicRuntime.noticeTone = null
          notifyRemoteMicRuntime()
        }
      }, 3_500)
    }

    /**
     * Drop the previous take's error notice when a new take starts (or a
     * transcript really arrives). The 3.5 s timeout above is not a claim about
     * the current take: without this clear, a successful transcript arriving
     * inside that window still lands in the error glyph and keeps the triangle.
     */
    function clearRemoteMicErrorNotice() {
      if (remoteMicRuntime.noticeTone !== 'error') return
      remoteMicRuntime.notice = null
      remoteMicRuntime.noticeTone = null
    }

    /**
     * Insert into the DSH composer through the composer's own insertion API.
     * The composer is mounted only on a conversation page, so this can
     * legitimately have nowhere to go; the caller decides what happens then.
     * @param {string} text - finished transcript.
     * @returns {boolean} true when the text really landed in the draft.
     */
    function insertQuickText(text) {
      if (typeof text !== 'string' || text === '') return false
      const insertion = remoteMicRuntime.insertion
      if (insertion === null) return false
      try {
        const span = insertion.captureInsertion()
        return insertion.insertText(text, span) === true
      } catch {
        // The composer may have been disposed between capture and insert.
        return false
      }
    }

    /**
     * True when a paste would land in a control that accepts typing.
     *
     * With another application in front, the OS paste goes there — that is the
     * whole point of a system-wide key. With DSH in front but nothing editable
     * focused (the sidebar, a card, the console), a paste would land nowhere,
     * so the composer draft is the one place left that can show the text.
     * @returns {boolean} whether pasting is worth it.
     */
    function focusTakesTyping() {
      try {
        if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return true
        if (document.hasFocus() !== true) return true
        const active = document.activeElement
        if (active === null || active === undefined) return false
        const tag = String(active.tagName ?? '').toLowerCase()
        if (tag === 'textarea') return active.disabled !== true && active.readOnly !== true
        if (tag === 'input') {
          if (NON_TEXT_INPUTS.includes(String(active.type ?? 'text').toLowerCase())) return false
          return active.disabled !== true && active.readOnly !== true
        }
        return active.isContentEditable === true
      } catch {
        return true
      }
    }

    /** One text control the page could type into, or null for anything else. */
    function editableFrom(node) {
      if (node === null || node === undefined || typeof node !== 'object') return null
      const tag = String(node.tagName ?? '').toLowerCase()
      if (tag === 'textarea' || tag === 'input') {
        if (tag === 'input' && NON_TEXT_INPUTS.includes(String(node.type ?? 'text').toLowerCase())) return null
        return node.disabled === true || node.readOnly === true ? null : node
      }
      return node.isContentEditable === true ? node : null
    }

    /**
     * The field the page is typing into right now, seen through shadow roots.
     * `document.activeElement` stops at a shadow host, and a plugin page may
     * keep its composer inside one, so the walk continues into `shadowRoot`.
     * @returns {Element|null} the control, or null when the focus is not text.
     */
    function focusedField() {
      try {
        if (typeof document === 'undefined') return null
        let node = document.activeElement
        for (let depth = 0; node && depth < 5; depth += 1) {
          const shadow = node.shadowRoot
          if (!shadow || !shadow.activeElement) break
          node = shadow.activeElement
        }
        return editableFrom(node)
      } catch {
        return null
      }
    }

    // The last field the page focused. A plugin page (the tavern is one) replaces
    // the conversation area, and clicking its card, list, or a button takes the
    // focus off the box; without this the transcript would fall into a composer
    // that is not on screen. A field that left the document is not a target.
    let lastField = null
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('focusin', (event) => {
          const field = editableFrom(event?.target)
          if (field !== null) lastField = field
        }, true)
      }
    } catch { /* a page without focus events still has the focused-field path */ }

    /** True when DSH itself is the frontmost window. */
    function pageHasFocus() {
      try {
        return typeof document !== 'undefined' && document.hasFocus() === true
      } catch {
        return false
      }
    }

    /**
     * Write text straight into one text control, the way the browser itself would.
     *
     * A system paste needs the window, the app menu, the Accessibility grant and
     * a writable clipboard to line up. On a plugin page any of those can be off,
     * and the failure is silent — the helper reports success because it did post
     * the chord. Writing into the element the user is in has none of those
     * steps, and the value is read back so a controlled input that rejects the
     * write is detected instead of being reported as delivered.
     * @param {Element|null} field - target control from focusedField/lastField.
     * @param {string} text - the transcript.
     * @returns {boolean} whether the text is really in the control now.
     */
    function insertIntoField(field, text) {
      if (field === null || field === undefined || typeof text !== 'string') return false
      try {
        if (typeof field.focus === 'function') field.focus({ preventScroll: true })
        if (field.isContentEditable === true) {
          // Rich editors keep their own model, so the browser's own insertion
          // command is the one that lands as an edit rather than as stray DOM.
          const before = String(field.textContent ?? '')
          if (typeof document.execCommand === 'function'
            && document.execCommand('insertText', false, text) === true
            && String(field.textContent ?? '') !== before) return true
          return false
        }
        const before = String(field.value ?? '')
        const start = Number.isInteger(field.selectionStart) ? field.selectionStart : before.length
        const end = Number.isInteger(field.selectionEnd) ? field.selectionEnd : start
        const next = before.slice(0, start) + text + before.slice(end)
        if (next === before) return false
        // The prototype's setter keeps React's value tracker unaware, which is
        // exactly what makes its onChange fire for the new text.
        const proto = Object.getPrototypeOf(field)
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (typeof setter === 'function') setter.call(field, next)
        else field.value = next
        if (typeof field.setSelectionRange === 'function') {
          try { field.setSelectionRange(start + text.length, start + text.length) } catch { /* not a text control */ }
        }
        if (typeof Event === 'function' && typeof field.dispatchEvent === 'function') {
          field.dispatchEvent(new Event('input', { bubbles: true }))
        }
        return String(field.value ?? '') === next
      } catch {
        return false
      }
    }

    /**
     * True when a control is on screen. A composer left mounted behind a plugin
     * page has no boxes, and writing there is the silent loss this whole path
     * exists to avoid.
     * @param {Element|null} field - candidate control.
     * @returns {boolean} whether it can be seen.
     */
    function fieldIsVisible(field) {
      try {
        if (field === null || field === undefined) return false
        if (typeof field.getClientRects === 'function') return field.getClientRects().length > 0
        return true
      } catch {
        return true
      }
    }

    /**
     * Type into the field this page is in: the focused one, else the last one the
     * user touched.
     *
     * `failed` is not the same as `none`. A write can land and still fail the
     * read-back (a controlled input that normalises or reformats its value), and
     * the caller must not answer that with a native paste: the words are already
     * in the box, so pasting would type them a second time. Each element is also
     * written at most once — the focused field and the remembered field are
     * often the same control.
     * @param {string} text - the transcript.
     * @returns {'written'|'failed'|'none'} written and confirmed, attempted but
     *   unconfirmed, or no field in reach (DSH not in front, or nothing editable).
     */
    function insertIntoPageField(text) {
      if (!pageHasFocus()) return 'none'
      const focused = focusedField()
      let attempted = false
      if (focused !== null) {
        attempted = true
        if (insertIntoField(focused, text)) return 'written'
      }
      // Re-check the remembered field now, not when it was focused: a box that
      // went disabled while the answer streamed in would swallow the write and
      // hand the text back on the next render.
      const remembered = editableFrom(lastField)
      if (remembered !== null && remembered !== focused && remembered.isConnected !== false && fieldIsVisible(remembered)) {
        attempted = true
        if (insertIntoField(remembered, text)) return 'written'
      }
      return attempted ? 'failed' : 'none'
    }

    /**
     * Copy instead of typing again; a dropped transcript is never silent. The
     * notice differs when a write was attempted and could not be confirmed: the
     * text may already be in the box, so telling the user the page "did not take
     * it" would invite a duplicate paste.
     */
    async function copyTranscript(text, notice = '這個頁面收不到文字：已複製到剪貼簿。') {
      await navigator.clipboard.writeText(text)
      setRemoteMicNotice(notice, 'info')
      return 'clipboard'
    }

    /**
     * One line per delivery, into the same diagnostics log the phases go to.
     *
     * "The key worked but nothing appeared" has three different causes — no
     * field in reach, a field that is not on screen, or a controlled input that
     * took the write and threw it away — and they look identical from the panel.
     * The destination and the element it landed in separate them in one run.
     * @param {string} destination - where deliverTranscript decided the text went.
     * @param {object} [extra] - anything else worth pinning to the same line.
     */
    function reportDelivery(destination, extra = {}) {
      try {
        if (typeof fetch !== 'function') return
        void fetch('/stt-hant/telemetry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event: 'delivery',
            destination,
            mode: outputMode.mode,
            focusedWindow: pageHasFocus(),
            active: describeField(focusedField()),
            last: describeField(lastField),
            ...extra,
          }),
        }).catch(() => {})
      } catch { /* diagnostics must never break a delivery */ }
    }

    /**
     * The bits of a text control that tell one destination from another.
     * @param {Element|null} field - control the transcript was aimed at.
     * @returns {object|null} tag, aria-label and state, or null.
     */
    function describeField(field) {
      if (field === null || field === undefined || typeof field !== 'object') return null
      let label = ''
      try {
        label = String(field.getAttribute?.('aria-label') ?? '').slice(0, 40)
      } catch { /* not a DOM element */ }
      return {
        tag: String(field.tagName ?? '').toLowerCase() || null,
        label,
        disabled: field.disabled === true,
        visible: fieldIsVisible(field),
      }
    }

    /**
     * Put one finished transcript where the user actually is.
     *
     * `focused` writes into the field the DSH page is in — the composer, a plugin
     * page's own box — and only falls back to the host's native paste when no
     * field is in reach; `draft` inserts through the composer; `clipboard` copies.
     * Every destination can be unavailable — the helper may not exist on this
     * platform (or lack the macOS grant), and a DSH page without a conversation
     * has no composer — so the fallbacks below keep a finished transcript from
     * disappearing. The previous version copied it to the clipboard without a
     * word, which reads exactly like "the key did nothing".
     * @param {string} text - the converted transcript.
     * @returns {Promise<'field'|'draft'|'focused'|'clipboard'>} where the text really went.
     */
    async function deliverTranscript(text) {
      if (typeof text !== 'string' || text.trim() === '') throw new Error('沒有可注入的文字')
      let destination
      if (outputMode.mode === 'clipboard') {
        await navigator.clipboard.writeText(text)
        destination = 'clipboard'
      } else if (outputMode.mode === 'focused') {
        // DSH in front: the user is looking at this page, so the text belongs in
        // the field they are typing in. A plugin page (the tavern) has its own
        // box, and a system paste into whatever control the OS happens to focus
        // is how "the key worked but nothing appeared" happens.
        const page = insertIntoPageField(text)
        if (page === 'written') {
          destination = 'field'
        } else if (page === 'failed') {
          // The write may already be in the box; a paste would add it again.
          destination = await copyTranscript(text, '未能確認文字已寫入欄位：已複製到剪貼簿。')
        } else if (focusTakesTyping()) {
          // Nothing was typed and the focus is still an editable this page
          // cannot reach (another application, or a field behind an iframe).
          // An explicit destination: attempt the paste even where the helper is
          // known to be missing, so the failure names the real reason.
          await injectIntoFocusedApp(text)
          destination = 'focused'
        } else if (insertQuickText(text)) {
          destination = 'draft'
        } else {
          destination = await copyTranscript(text)
        }
      } else if (insertQuickText(text)) {
        destination = 'draft'
      } else {
        // No composer on this page: the field the user is in is the next best
        // place, and the focused control is the last way in before the clipboard.
        const page = insertIntoPageField(text)
        if (page === 'written') {
          destination = 'field'
        } else if (page === 'failed') {
          destination = await copyTranscript(text, '未能確認文字已寫入欄位：已複製到剪貼簿。')
        } else if (canInjectIntoFocusedApp() && focusTakesTyping()) {
          await injectIntoFocusedApp(text)
          destination = 'focused'
        } else {
          destination = await copyTranscript(text)
        }
      }
      reportDelivery(destination, { chars: text.length })
      return destination
    }

    /**
     * The user's own pick, see OUTPUT_MODES. `focused` was always a choice of
     * its own, so a stored `focused` still wins. Otherwise the old "copy instead
     * of inserting" flag means `clipboard`; anything else is `draft`. The
     * effective destination may still be moved by the listening scope — see
     * applyScopeToDestination, which never writes here.
     */
    function readOutputMode() {
      const saved = store.read(STORAGE.outputMode, '')
      if (saved === 'focused' || saved === 'clipboard') return saved
      const legacyCopy = store.read(STORAGE.recordCopy, store.read(LEGACY_HOTKEY_COPY, '') === '1' ? '1' : '') === '1'
      return legacyCopy ? 'clipboard' : 'draft'
    }

    const outputMode = {
      mode: readOutputMode(),
      listeners: new Set(),
      snapshot() { return { mode: this.mode } },
      notify() { for (const listener of [...this.listeners]) { try { listener() } catch { /* ignore */ } } },
      subscribe(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
      set(mode) {
        this.mode = OUTPUT_MODES.includes(mode) ? mode : 'draft'
        // Store the explicit choice and retire the old copy flag, so a later
        // "insert into the draft" is not read back as "copy".
        store.write(STORAGE.outputMode, this.mode)
        store.write(STORAGE.recordCopy, '')
        this.notify()
      },
    }

    // ───────────────────── one microphone at a time ─────────────────────
    // The system microphone and the remote's own microphone (ATVV) are two
    // capture paths, and one press must never become two recordings. That is a
    // hard rule, not a preference; what is a preference is which path gets the
    // press when both could take it:
    //   remote — the remote's microphone is armed, and when it cannot connect
    //            the remote's button falls back to the selected device;
    //   system — only the selected device, so the ATVV helper is stopped and
    //            the remote's button is just another key.
    // Choosing "system" therefore stops the remote microphone instead of
    // leaving it armed to capture the same words in the background.
    const INPUT_PRIORITIES = ['remote', 'system']
    const storedPriority = store.read(STORAGE.inputPriority, '')

    const inputPriority = {
      value: INPUT_PRIORITIES.includes(storedPriority) ? storedPriority : 'remote',
      listeners: new Set(),
      snapshot() { return { value: this.value } },
      notify() { for (const listener of [...this.listeners]) { try { listener() } catch { /* ignore */ } } },
      subscribe(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
      set(next) {
        this.value = INPUT_PRIORITIES.includes(next) ? next : 'remote'
        store.write(STORAGE.inputPriority, this.value)
        this.notify()
      },
    }

    /**
     * Type one finished transcript into the focused window through the host.
     * The host owns the native helper: this call only says what to type.
     * @param {string} text - the converted transcript.
     * @returns {Promise<object>} the host's report.
     */
    async function injectIntoFocusedApp(text) {
      if (typeof text !== 'string' || text.trim() === '') throw new Error('沒有可注入的文字')
      const response = await fetch('/stt-hant/inject', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, mode: 'auto' }),
      })
      let payload = null
      try { payload = await response.json() } catch { /* keep null */ }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(payload?.error ?? `HTTP ${response.status}`)
      }
      return payload
    }

    /** A React hook for the composer: the audio input device the keys will use. */
    function useMicrophoneLabel() {
      const [label, setLabel] = useState('')
      useEffect(() => {
        let stopped = false
        const refresh = async () => {
          try {
            const list = await navigator.mediaDevices.enumerateDevices()
            const inputs = list.filter((device) => device.kind === 'audioinput')
            const selected = store.read(STORAGE.microphone, '')
            const chosen = (selected === '' ? null : inputs.find((device) => device.deviceId === selected))
              ?? inputs.find((device) => device.deviceId === 'default')
              ?? inputs[0]
            rememberMicrophoneLabels(inputs, selected, chosen)
            if (!stopped) setLabel(chosen?.label ?? '')
          } catch {
            if (!stopped) setLabel('')
          }
        }
        void refresh()
        const media = navigator.mediaDevices
        media?.addEventListener?.('devicechange', refresh)
        window.addEventListener(MICROPHONE_EVENT, refresh)
        return () => {
          stopped = true
          media?.removeEventListener?.('devicechange', refresh)
          window.removeEventListener(MICROPHONE_EVENT, refresh)
        }
      }, [])
      return label
    }

    /**
     * Second step after recognition: ask the host to convert finished text to
     * Traditional Chinese with the current (panel-editable) settings.
     */
    /**
     * Trim dictation noise: every full stop, trailing punctuation and space,
     * repeated sentence stops, and runs of spaces.
     *
     * The recogniser punctuates as it goes, and one dictation often arrives as
     * several fragments ("…複雜很多才。 好用。"), so a stop in the middle is the
     * common case, not an edge case: those `。` travel with the text into the
     * field that receives it. Both the stop and the space the recogniser left
     * around it go, so the clauses are joined instead of double-spaced. ASCII
     * "." is only trimmed in a trailing position — decimals, domains and
     * English text would not survive removing it everywhere.
     */
    function cleanTranscript(text) {
      if (typeof text !== 'string') return ''
      return text
        .replace(/^[\s\u3000]+/u, '')
        .replace(/[\s\u3000]+$/u, '')
        .replace(/[\s\u3000]*[。．][\s\u3000]*/gu, '')
        .replace(/[\s\u3000]*[。．.！!？?；;、,，…]+[\s\u3000]*$/u, '')
        .replace(/([。！？!?])[。！？!?]+/gu, '$1')
        .replace(/[ \t]+/gu, ' ')
    }

    async function convertTranscriptText(text) {
      if (typeof text !== 'string' || text === '') return text ?? ''
      try {
        const payload = await fetchJson('/stt-hant/convert', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        })
        return typeof payload?.text === 'string' ? payload.text : text
      } catch {
        return text
      }
    }
    /** Locale namespace owned by this bundle. */
    const NS = 'stt-hant'

    // ───────────────────── sidebar entry placement ─────────────────────
    // The console is a low-frequency surface: its launcher starts inside the
    // sidebar's More menu, and the panel can move it to the main panel list.
    // DSH's own pin state is memory-only, so this preference is persisted by
    // the host and mirrored here for the panel and the slot controller.
    let sidebarPlacement = 'more'
    const sidebarPlacementWatchers = new Set()
    let sidebarPlacementController = null
    let openSpeechPanel = () => {}

    function normalizeSidebarPlacement(value) {
      return value === 'sidebar' ? 'sidebar' : 'more'
    }

    function publishSidebarPlacement(next) {
      const value = normalizeSidebarPlacement(next)
      if (sidebarPlacement === value) return
      sidebarPlacement = value
      for (const watcher of [...sidebarPlacementWatchers]) {
        try { watcher() } catch { /* a component listener must not break the publisher */ }
      }
    }

    function subscribeSidebarPlacement(watcher) {
      sidebarPlacementWatchers.add(watcher)
      return () => { sidebarPlacementWatchers.delete(watcher) }
    }

    // ───────────────────── speech Remote namespace ─────────────────────
    // `remote.speech` belongs to the voice-input bundle and is mounted in that
    // plugin's own apply, so it appears after this plugin activates: capture it
    // from a contextual `ctx.inject(['remote.speech'])` and publish it to the
    // panel through this tiny store. Reading `ctx.remote.speech` directly is not
    // allowed by Cordis without the injection.
    let speechNamespace = null
    const speechWatchers = new Set()

    function publishSpeech(next) {
      if (speechNamespace === next) return
      speechNamespace = next
      for (const watcher of [...speechWatchers]) {
        try { watcher() } catch { /* a component listener must not break the publisher */ }
      }
    }

    function subscribeSpeech(watcher) {
      speechWatchers.add(watcher)
      return () => { speechWatchers.delete(watcher) }
    }

    // ───────────────────── remote-mic runtime (plugin-wide) ─────────────────────
    // Polling, transcription and delivery live outside the panel and the
    // composer: the runtime belongs to the plugin, not to a mounted screen.
    const remoteMicRuntime = {
      status: null,
      unavailable: false,
      seen: new Set(),
      seeded: false,
      busy: false,
      insertion: null, // inputActions of the mounted composer control
      result: null, // last transcription for the panel to render
      listeners: new Set(),
      polling: false,
      timer: 0,
      refs: 0,
      seq: 0,
      notice: null,
      noticeTone: null,
      stream: null,
      transport: 'connecting',
      selection: null,
      selectionAt: 0,
    }

    function notifyRemoteMicRuntime() {
      for (const listener of [...remoteMicRuntime.listeners]) {
        try { listener() } catch { /* a component listener must not break the poller */ }
      }
    }

    function subscribeRemoteMicRuntime(listener) {
      remoteMicRuntime.listeners.add(listener)
      return () => { remoteMicRuntime.listeners.delete(listener) }
    }

    /**
     * True when the ATVV helper is connected and will receive the remote's own
     * button press over Bluetooth. Anything less (disabled, still starting, or
     * failed) leaves the remote's bound key on the keyboard path, so it keeps
     * recording with the selected microphone instead of doing nothing.
     */
    function remoteMicOwnsKey() {
      // With the system microphone chosen as the priority the remote's button is
      // an ordinary key: the helper is stopped, so waiting for it here would
      // leave the key doing nothing.
      if (inputPriority.value === 'system') return false
      if (store.read(STORAGE.remoteMic, '1') === '0') return false
      const status = remoteMicRuntime.status
      if (status === null || status === undefined) return false
      if (status.support !== 'supported') return false
      if (status.enabled === false) return false
      return status.phase === 'ready' || status.phase === 'recording'
    }

    /** Replace the cached host status (route replies also come through here). */
    /** Deliver one finished utterance to the panel/composer subscribers. */
    function publishRemoteMicResult(result) {
      remoteMicRuntime.result = result
      notifyRemoteMicRuntime()
    }

    function publishRemoteMicStatus(status) {
      if (Number.isFinite(status?.seq)) remoteMicRuntime.seq = status.seq
      // The remote's own HID reports (the macOS helper): a usage code the OS
      // never turns into a keyboard event still shows up here, which is exactly
      // the difference the key-test area is looking for. Read before the
      // "unchanged status" shortcut below, because a key report can arrive
      // without the transport's seq moving.
      if (keyProbe.active) {
        for (const key of Array.isArray(status?.keys) ? status.keys : []) {
          const usage = Number(key?.usage)
          if (!Number.isFinite(usage)) continue
          const seq = Number(key?.seq) || 0
          if (seq !== 0 && seq < keyProbe.remoteSeen) keyProbe.remoteSeen = 0
          if (seq !== 0 && seq <= keyProbe.remoteSeen) continue
          if (seq !== 0) keyProbe.remoteSeen = seq
          const name = KEY_NAMES[usage] ?? `usage 0x${usage.toString(16)}`
          keyProbe.record('remote', {
            down: key?.down === true,
            key: name,
            code: '',
            label: name,
            detail: `usage 0x${usage.toString(16)}`,
          })
        }
      }
      const previousPhase = remoteMicRuntime.status?.phase ?? null
      const previousSeq = remoteMicRuntime.status?.seq ?? null
      // A poll tick that returns the same state must not re-render the UI: at
      // 150 ms cadence that alone kept the renderer at ~20–40% CPU.
      if (remoteMicRuntime.seeded && previousSeq !== null && previousSeq === (status?.seq ?? null)
        && previousPhase === (status?.phase ?? null)) {
        return
      }
      remoteMicRuntime.status = status ?? null
      if (previousPhase !== (status?.phase ?? null) || previousSeq !== (status?.seq ?? null)) {
        void fetchJson('/stt-hant/telemetry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'phase', phase: status?.phase ?? null, previous: previousPhase, seq: status?.seq ?? null, at: Date.now() }),
        }).catch(() => {})
      }
      remoteMicRuntime.unavailable = false
      if (status?.phase === 'recording') clearRemoteMicErrorNotice()
      // One microphone at a time. The remote's own stream is already capturing
      // this speech, so a system-microphone recording of the same moment —
      // whichever key started it: the remote's button bound in a microphone
      // row, or a keyboard key — is discarded instead of transcribed twice.
      // A press that arrives later is refused by micSession.start.
      if (status?.phase === 'recording'
        && (micSession.phase === 'recording' || micSession.phase === 'requesting')) {
        micSession.cancel()
        setRemoteMicNotice('遙控器已開始收音：同時開啟的系統麥克風錄音已取消。')
      }
      if (!remoteMicRuntime.seeded && status) {
        remoteMicRuntime.seeded = true
        for (const utterance of status.utterances ?? []) remoteMicRuntime.seen.add(utterance.id)
        if (status.transcript?.id) remoteMicRuntime.seen.add(status.transcript.id)
      } else if (status?.transcript) {
        handleHostTranscript(status.transcript)
      }
      notifyRemoteMicRuntime()
    }

    /** The host already recognised + converted this utterance; deliver it now. */
    function handleHostTranscript(transcript) {
      if (!transcript || typeof transcript.id !== 'string') return
      if (remoteMicRuntime.seen.has(transcript.id)) return
      remoteMicRuntime.seen.add(transcript.id)
      clearRemoteMicErrorNotice()
      if (transcript.error) {
        setRemoteMicNotice(`辨識失敗：${transcript.error}`, 'error')
        void fetchJson('/stt-hant/telemetry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'transcript-error', message: transcript.error, at: Date.now() }),
        }).catch(() => {})
        return
      }
      if (typeof transcript.text !== 'string' || transcript.text === '') {
        setRemoteMicNotice('冇辨識到文字：VAD 未偵測到語音（可能係太短或太細聲）', 'error')
        void fetchJson('/stt-hant/telemetry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'empty-transcript', id: transcript.id, at: Date.now() }),
        }).catch(() => {})
      }
      const timings = transcript.timings ?? {}
      const cleaned = cleanTranscript(transcript.text)
      if (cleaned === '' && typeof transcript.text === 'string') {
        setRemoteMicNotice('冇辨識到文字：VAD 未偵測到語音（可能係太短或太細聲）', 'error')
      }
      const result = {
        hant: cleaned,
        raw: cleanTranscript(transcript.raw),
        audioSeconds: transcript.audioSeconds ?? 0,
        inferenceSeconds: transcript.inferenceSeconds ?? 0,
        round: (timings.totalMs ?? 0) / 1000,
        bytes: null,
        at: Date.now(),
        utteranceId: transcript.id,
        timings: {
          total: Number.isFinite(timings.totalMs) ? timings.totalMs : null,
          wait: Number.isFinite(timings.totalMs)
            ? Math.max(0, timings.totalMs - (timings.transcribeMs ?? 0) - (timings.convertMs ?? 0))
            : null,
          infer: Number.isFinite(timings.transcribeMs) ? timings.transcribeMs : null,
          convert: Number.isFinite(timings.convertMs) ? timings.convertMs : null,
        },
      }
      // The same destination rules as the recording keys: this utterance may
      // have been spoken from another window (the remote's own button is held,
      // not a DSH key), so the text follows the user instead of always landing
      // in a draft they cannot see.
      if (result.hant !== '') {
        void deliverTranscript(result.hant).catch((error) => {
          setRemoteMicNotice(`貼上文字失敗：${errorText(error)}`, 'error')
        })
      }
      // This text came out of the remote's own stream, so that is the source the
      // console and the composer must name for it — not the device the system
      // microphone happens to point at.
      captureSource.set('remote', remoteMicRuntime.status?.device
        || remoteMicRuntime.status?.binding?.name
        || '')
      publishRemoteMicResult(result)
      // Playback only: fetch the WAV after the text is already in the draft.
      void fetchBytes(`/stt-hant/remote-mic/utterances/${encodeURIComponent(transcript.id)}`)
        .then((bytes) => {
          if (remoteMicRuntime.result?.utteranceId === transcript.id) {
            publishRemoteMicResult({ ...remoteMicRuntime.result, bytes })
          }
        })
        .catch(() => {})
    }

    /** One poll tick: fallback refresh when the event stream is unavailable. */
    async function remoteMicTick() {
      if (!remoteMicRuntime.polling) return
      try {
        const next = await fetchJson('/stt-hant/remote-mic/status')
        publishRemoteMicStatus(next)
      } catch (error) {
        void fetchJson('/stt-hant/telemetry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'longpoll-error', message: errorText(error), at: Date.now() }),
        }).catch(() => {})
        remoteMicRuntime.unavailable = true
        notifyRemoteMicRuntime()
      }
      if (!remoteMicRuntime.polling) return
      // Fast while the voice key is held, calm when the helper is idle.
      const phase = remoteMicRuntime.status?.phase
      const delay = remoteMicRuntime.unavailable ? 3_000
        : phase === 'recording' ? 120
          : phase === 'ready' || phase === 'starting' || phase === 'provisioning' || phase === 'reconnecting' ? 400
            : 1_500
      remoteMicRuntime.timer = window.setTimeout(remoteMicTick, delay)
    }

    /**
     * Open the host's SSE stream. A finished utterance then reaches the panel in
     * milliseconds instead of waiting for the next poll; polling stays as a
     * slower fallback for hosts or browsers without EventSource.
     */
    function openRemoteMicStream() {
      if (typeof EventSource === 'undefined') return null
      try {
        const source = new EventSource('/stt-hant/remote-mic/events')
        source.onmessage = (event) => {
          if (remoteMicRuntime.transport !== 'sse') {
            remoteMicRuntime.transport = 'sse'
            notifyRemoteMicRuntime()
          }
          try {
            publishRemoteMicStatus(JSON.parse(event.data))
          } catch { /* ignore malformed frame */ }
        }
        return source
      } catch {
        return null
      }
    }

    /**
     * Reference-counted polling. `apply` holds the one reference for the whole
     * life of the plugin, so a screen that is closed (or never opened) cannot
     * cut the host stream.
     */
    function retainRemoteMicRuntime() {
      remoteMicRuntime.refs += 1
      if (remoteMicRuntime.refs === 1) {
        remoteMicRuntime.polling = true
        // Ask the host to wake the recognizer now, not on the first utterance.
        void fetchJson('/stt-hant/model/prepare', { method: 'POST' }).catch(() => {})
        remoteMicRuntime.stream = openRemoteMicStream()
        remoteMicRuntime.transport = remoteMicRuntime.stream !== null ? 'connecting' : 'poll'
        notifyRemoteMicRuntime()
        void remoteMicTick()
      }
      return () => {
        remoteMicRuntime.refs = Math.max(0, remoteMicRuntime.refs - 1)
        if (remoteMicRuntime.refs === 0) {
          remoteMicRuntime.polling = false
          window.clearTimeout(remoteMicRuntime.timer)
          try { remoteMicRuntime.stream?.close() } catch { /* already closed */ }
          remoteMicRuntime.stream = null
          remoteMicRuntime.transport = 'poll'
        }
      }
    }

    // ── global recording keys ──
    // The window listener only sees keys while DSH has focus. The host registers
    // the bound keys as Windows system hotkeys, so the same press reaches this
    // plugin from any app; these events feed the same matcher, and the window
    // listener steps aside while the stream is live so one press never fires
    // twice.
    /**
     * Whether global keys are on.
     *
     * '1'/'0' is the user's explicit choice. With no recorded choice, a bound
     * recording key is taken as "this key should work from anywhere" on Windows:
     * that is what the binding is for, and hotkey mode never reads the keyboard.
     * macOS stays in-window by default: its helper asks for the Input Monitoring
     * permission, and a permission prompt must follow a choice the user made,
     * not a panel that happened to mount.
     */
    function initialGlobalKeysEnabled() {
      const stored = store.read(STORAGE.globalKeys, '')
      if (stored === '1') return true
      if (stored === '0') return false
      const bound = recordingKeys.toggle.length > 0
        || recordingKeys.stop.length > 0
        || recordingKeys.remote.length > 0
      if (!bound) return false
      try {
        return /Windows/i.test(navigator.userAgent)
      } catch {
        return false
      }
    }

    const globalKeysRuntime = {
      enabled: initialGlobalKeysEnabled(),
      status: null,
      error: null,
      // The host answered 404/405 for a key route: this DSH still runs an older
      // plugin whose host half never registered them.
      hostTooOld: false,
      stream: null,
      polling: false,
      timer: 0,
      bindTimer: 0,
      refs: 0,
      seenId: 0,
      seeded: false,
      started: null, // in-flight start promise, so a remount does not re-POST
      listeners: new Set(),
      skipped: [],
      snapshot() {
        return {
          enabled: this.enabled,
          status: this.status,
          error: this.error,
          hostTooOld: this.hostTooOld,
          skipped: this.skipped,
          platform: this.status?.platform ?? null,
          support: this.status?.support ?? null,
          mode: this.status?.mode ?? null,
          bindError: this.status?.bindError ?? null,
          // A watched modifier (the remote's own button) keeps its release, so
          // "hold to talk" is possible even in hotkey mode.
          polled: (this.status?.bindings ?? []).some((entry) => entry?.poll === true),
        }
      },
    }

    /**
     * Whether text can be injected into the focused app at all. The helper is
     * compiled from `native/textin.cs` on Windows and `native/textin.swift` on
     * macOS; elsewhere the automatic destination stays on the draft, because
     * pointing it at a paste that cannot exist would promise text that never
     * arrives. macOS still needs the Accessibility grant, but that is reported
     * by the helper with the exact pane to open — not by hiding the choice.
     */
    function canInjectIntoFocusedApp() {
      try { return /Windows|Macintosh|Mac OS X/i.test(navigator.userAgent) } catch { return false }
    }

    /**
     * Make the text destination follow the listening scope.
     *
     * While the global helper owns the recording key the user may be in any
     * window, so "insert into the DSH draft" puts the text behind the window
     * they are looking at — the "I press the key outside DSH and nothing
     * appears" report. With system-wide keys, and only where the paste helper
     * exists, the effective destination is therefore the focused window. The
     * stored pick is left alone: turning the scope back to "only while DSH is
     * focused" restores a draft destination by itself, and any explicit pick in
     * the panel (focused or clipboard) always wins.
     * @returns {boolean} true when the effective destination moved.
     */
    function applyScopeToDestination() {
      const stored = readOutputMode()
      const next = globalKeysRuntime.enabled && canInjectIntoFocusedApp() && stored === 'draft'
        ? 'focused'
        : stored
      if (next === outputMode.mode) return false
      outputMode.mode = next
      outputMode.notify()
      return true
    }

    // A profile that stored "draft" and then turned on system-wide keys has been
    // dictating into an invisible draft ever since; correct the destination on
    // load instead of waiting for the user to re-pick it.
    applyScopeToDestination()

    function notifyGlobalKeys() {
      for (const listener of [...globalKeysRuntime.listeners]) {
        try { listener() } catch { /* a component listener must not break the reader */ }
      }
    }

    function subscribeGlobalKeys(listener) {
      globalKeysRuntime.listeners.add(listener)
      return () => { globalKeysRuntime.listeners.delete(listener) }
    }

    /** One synthetic event shaped like the page's own keydown/keyup. */
    function globalKeyEvent(entry) {
      const raw = entry.raw ?? {}
      return {
        key: entry.key,
        code: entry.code,
        ctrlKey: raw.ctrl === true,
        altKey: raw.alt === true,
        shiftKey: raw.shift === true,
        metaKey: raw.meta === true,
        repeat: entry.repeat === true,
        target: null,
        preventDefault() {},
        stopPropagation() {},
      }
    }

    /** Human-readable raw codes, for the diagnostics log. */
    function globalRawLabel(raw) {
      const vk = Number(raw?.vk ?? 0).toString(16)
      const scan = Number(raw?.scan ?? 0).toString(16)
      return `vk=0x${vk} scan=0x${scan}${raw?.e0 === true ? ' E0' : ''}`
    }

    /** Feed one global key event into the recording-key runtime. */
    function dispatchGlobalKey(entry) {
      if (entry === null || typeof entry !== 'object') return
      if (entry.kind !== 'key') return
      if (typeof entry.key !== 'string' || typeof entry.code !== 'string') {
        // The host could not name this key. Showing the raw numbers is how the
        // user finds out that the remote sends something unexpected.
        keyProbe.record('host', {
          down: entry.down === true,
          label: globalRawLabel(entry.raw),
          detail: 'host could not name it',
        })
        recordingKeys.rememberRaw(globalRawLabel(entry.raw))
        return
      }
      // The key-test area sees every event the helper reports, bound or not.
      keyProbe.record('host', {
        down: entry.down === true,
        key: entry.key,
        code: entry.code,
        label: `${entry.key} · ${entry.code}`,
        detail: [
          globalRawLabel(entry.raw),
          entry.poll === true ? 'watch' : 'hotkey',
          typeof entry.hotkey === 'string' ? entry.hotkey : '',
        ].filter((part) => part !== '').join(' · '),
      })
      const event = globalKeyEvent(entry)
      if (entry.down === true) {
        recordingKeys.polled = entry.poll === true
        recordingKeys.handleDown(event)
        // Only this one event came from a watched key; the page's own listener
        // must not inherit the flag.
        recordingKeys.polled = false
      } else {
        recordingKeys.handleUp(event)
      }
    }

    /**
     * Cache one host status. The status carries the last few key events with
     * increasing ids, so a reconnect (or a poll tick) delivers each event once
     * instead of replaying the buffer.
     */
    function applyGlobalKeyStatus(status) {
      const next = status ?? null
      globalKeysRuntime.status = next
      globalKeysRuntime.error = next?.error ?? globalKeysRuntime.error
      if (next !== null && next.error === null) globalKeysRuntime.error = null
      const recent = Array.isArray(next?.recent) ? next.recent : []
      const newest = recent.reduce((max, entry) => Math.max(max, Number(entry.id) || 0), 0)
      if (!globalKeysRuntime.seeded) {
        // The panel can mount long after a key was pressed, so the buffer that
        // is already there must not start a recording. It still marks the point
        // events are delivered from, even when that buffer is empty — otherwise
        // the first key after enabling would be swallowed as "history".
        globalKeysRuntime.seeded = true
        globalKeysRuntime.seenId = newest
      } else if (newest > globalKeysRuntime.seenId) {
        const fresh = recent
          .filter((entry) => (Number(entry.id) || 0) > globalKeysRuntime.seenId)
          .sort((left, right) => (Number(left.id) || 0) - (Number(right.id) || 0))
        globalKeysRuntime.seenId = newest
        for (const entry of fresh) dispatchGlobalKey(entry)
      }
      notifyGlobalKeys()
    }

    /** True while the host helper owns the keyboard, so the page must not. */
    function globalKeysOwnInput() {
      if (!globalKeysRuntime.enabled) return false
      const status = globalKeysRuntime.status
      if (status === null || status.running !== true) return false
      return globalKeysRuntime.stream !== null || globalKeysRuntime.polling
    }

    function openGlobalKeyStream() {
      if (typeof EventSource === 'undefined') return null
      try {
        const source = new EventSource('/stt-hant/keys/events')
        source.onmessage = (event) => {
          try {
            applyGlobalKeyStatus(JSON.parse(event.data))
          } catch { /* ignore malformed frame */ }
        }
        return source
      } catch {
        return null
      }
    }

    /** Poll fallback for a browser without EventSource (key events need speed). */
    async function globalKeyTick() {
      if (!globalKeysRuntime.polling) return
      try {
        applyGlobalKeyStatus(await fetchJson('/stt-hant/keys/status'))
      } catch { /* the host may still be loading; keep trying */ }
      if (!globalKeysRuntime.polling) return
      globalKeysRuntime.timer = window.setTimeout(globalKeyTick, 250)
    }

    function closeGlobalKeyStream() {
      globalKeysRuntime.polling = false
      window.clearTimeout(globalKeysRuntime.timer)
      try { globalKeysRuntime.stream?.close() } catch { /* already closed */ }
      globalKeysRuntime.stream = null
      notifyGlobalKeys()
    }

    /** POST one key route and surface the host's own error message. */
    async function postKeyRoute(path) {
      const response = await fetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
      let body = null
      try { body = await response.json() } catch { /* no body */ }
      if (!response.ok) {
        // A host that predates these routes has no handler for the path, so the
        // static fallback answers a bare 405 (POST) or 404 (GET). "HTTP 405"
        // would blame the user for a version skew; name the real cause instead.
        if (response.status === 404 || response.status === 405) {
          globalKeysRuntime.hostTooOld = true
          throw new Error('host-too-old')
        }
        throw new Error(body?.error ?? `HTTP ${response.status}`)
      }
      globalKeysRuntime.hostTooOld = false
      return body
    }

    /**
     * Tell the host which keys to register as system hotkeys. The page owns the
     * bindings, so it is the only place that knows them; in hotkey mode Windows
     * reports just these keys and nothing else.
     */
    async function syncGlobalBindings() {
      if (!globalKeysRuntime.enabled) return
      // Every recording key is offered to the host: an ordinary key becomes a
      // system hotkey, a lone modifier (the remote's own button) is watched one
      // key at a time. The host decides which, so this list stays dumb.
      const keys = []
      for (const slot of ['toggle', 'stop', 'remote']) {
        for (const binding of recordingKeys[slot] ?? []) {
          keys.push({ slot, key: binding.key, code: binding.code })
        }
      }
      // While the key test is open, also watch the keys the operating system
      // keeps to itself. They never reach the page, so watching is the only way
      // to find out whether Windows reports them at all — and the answer decides
      // whether a "missing" remote button can ever be used.
      if (keyProbe.active) {
        for (const candidate of PROBE_WATCH_CANDIDATES) {
          keys.push({ slot: `probe:${candidate}`, key: candidate, code: candidate })
        }
      }
      try {
        const status = await fetchJson('/stt-hant/keys/bind', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keys }),
        })
        applyGlobalKeyStatus(status)
        globalKeysRuntime.skipped = Array.isArray(status?.skipped) ? status.skipped : []
        notifyGlobalKeys()
      } catch (error) {
        globalKeysRuntime.error = errorText(error)
        notifyGlobalKeys()
      }
    }

    /** Coalesce the burst of writes a rebind produces into one request. */
    function scheduleGlobalBindingsSync() {
      if (!globalKeysRuntime.enabled) return
      window.clearTimeout(globalKeysRuntime.bindTimer)
      globalKeysRuntime.bindTimer = window.setTimeout(() => { void syncGlobalBindings() }, 150)
    }

    /** Start the helper (once) and subscribe to its stream. */
    function ensureGlobalKeys() {
      if (!globalKeysRuntime.enabled) return Promise.resolve()
      if (globalKeysRuntime.started !== null) return globalKeysRuntime.started
      globalKeysRuntime.started = (async () => {
        // A remount (the composer re-renders often) must not re-POST start and
        // re-send the bindings every time: that churns the helper for nothing.
        const alreadyRunning = globalKeysRuntime.status?.running === true
        try {
          if (!alreadyRunning) applyGlobalKeyStatus(await postKeyRoute('/stt-hant/keys/start'))
          globalKeysRuntime.error = null
        } catch (error) {
          globalKeysRuntime.error = errorText(error)
          notifyGlobalKeys()
          return
        }
        if (globalKeysRuntime.stream === null && !globalKeysRuntime.polling) {
          globalKeysRuntime.stream = openGlobalKeyStream()
          if (globalKeysRuntime.stream === null) {
            globalKeysRuntime.polling = true
            void globalKeyTick()
          }
          notifyGlobalKeys()
        }
        // The helper only knows which keys matter after it is up. On a remount
        // the bindings are already registered, so only sync when this call is
        // what brought the helper up.
        if (!alreadyRunning) void syncGlobalBindings()
      })().finally(() => { globalKeysRuntime.started = null })
      return globalKeysRuntime.started
    }

    /** Turn the global listener on or off, persisting the choice explicitly. */
    async function setGlobalKeysEnabled(enabled) {
      globalKeysRuntime.enabled = enabled === true
      // '0' means "the user said no", which must survive the default-on rule.
      store.write(STORAGE.globalKeys, globalKeysRuntime.enabled ? '1' : '0')
      // The destination follows the scope in both directions: turning the key
      // back into a window-only key also restores an "insert into the draft"
      // destination.
      applyScopeToDestination()
      notifyGlobalKeys()
      if (!globalKeysRuntime.enabled) {
        closeGlobalKeyStream()
        await postKeyRoute('/stt-hant/keys/stop').catch(() => {})
        return
      }
      await ensureGlobalKeys()
    }

    /** Reference-counted stream, owned for the plugin's whole lifetime by `apply`. */
    function retainGlobalKeys() {
      globalKeysRuntime.refs += 1
      if (globalKeysRuntime.refs === 1) void ensureGlobalKeys()
      return () => {
        globalKeysRuntime.refs = Math.max(0, globalKeysRuntime.refs - 1)
        if (globalKeysRuntime.refs === 0) closeGlobalKeyStream()
      }
    }

    // ───────────────────── locale dictionaries ─────────────────────
    // `zh` is Traditional Chinese: this bundle exists for Traditional Chinese
    // users, so its own console copy is Traditional even when DSH runs zh-CN.
    // The keys follow the console's areas, and every user-facing idea has
    // exactly one string here, in the area that owns it.
    const zh = {
      // The shell: title, the areas, the summary strip.
      'panel.title': '語音輸入',
      'panel.subtitle': '功能、設備、設定三個區域各管一件事；按鍵測試用來查有哪顆鍵收不到。',
      'tab.aria': '面板分頁',
      'tab.use': '功能',
      'tab.devices': '設備',
      'tab.settings': '設定',
      'tab.probe': '按鍵測試',
      'summary.title': '目前設定',
      'summary.mic': '麥克風',
      'summary.keys': '錄音鍵',
      'summary.output': '輸出',
      'summary.region': '地區',
      'summary.jump': '前往「{area}」設定',

      'panel.refresh': '重新整理',
      'panel.status.connected': '語音服務已連線',
      'panel.status.connecting': '正在連線語音服務…',
      'panel.status.missing': '找不到語音服務',
      'panel.status.error': '語音服務回應失敗',
      'panel.missingService': '語音服務未就緒：請確認內建的語音輸入 bundle 已啟用（設定 → 擴充功能），然後重新載入頁面。',
      'panel.retry': '重試',
      'panel.loadingProviders': '正在讀取辨識模型…',
      'panel.noProviders': '目前沒有可用的辨識模型。',
      'panel.crash': '語音輸入面板發生錯誤',
      'panel.crashHint': '請重新載入頁面；若持續發生，請把下面這段訊息附在回報裡。',

      // 功能: one test recording, its result, and where the text goes.
      'use.title': '測試錄音',
      'use.hint': '用目前的麥克風錄一段；結果只顯示在這裡，不會插入草稿。',
      'use.noKeyHint': '還沒有錄音鍵：到「設備」綁一顆 F 鍵（或遙控器鍵），就可以按鍵講話。',
      'use.goDevices': '去設備',
      'use.source.system': '收音：{device}（系統麥克風）',
      'use.source.remote': '收音：{device}（遙控器麥克風優先；試錄仍用系統麥克風）',
      'use.lastSource.remote': '上次收音：遙控器麥克風（{device}）',
      'use.lastSource.system': '上次收音：系統麥克風（{device}）',
      'use.changeMic': '更換',
      'record.start': '開始錄音',
      'record.stop': '停止並辨識',
      'record.requesting': '取得麥克風…',
      'record.transcribing': '辨識中…',
      'record.cancel': '取消',
      'record.recording': '錄音中',
      'record.timer': '{elapsed}s / {max}s',
      'record.play': '播放這段錄音',
      'record.noProvider': '請先在「設定」選一個辨識模型。',
      'record.notReady': '辨識模型尚未準備好：請到「設定」下載模型，或改選另一個。',
      'record.tooLarge': '錄音超過服務限制，請縮短後重試。',
      'record.limit': '最長 {max} 秒',
      'result.hant': '繁體結果',
      'result.transcript': '辨識結果',
      'result.raw': '簡體原文',
      'result.copy': '複製',
      'result.copied': '已複製',
      'result.copyFailed': '無法寫入剪貼簿。',
      'result.placeholder': '錄音後會顯示在這裡。',
      'result.timing': '音訊 {audio}s · 推論 {inference}s · 往返 {round}s',
      'result.latency': '收音→出字 {total} ms（等待 {wait} · 推論 {infer}）',
      'use.diagnostics': '診斷：時間與測試注入',
      'use.injectTest': '測試注入（3 秒倒數）',
      'use.injectCountdown': '{seconds} 秒後貼到前景視窗，現在切過去…',
      'use.injected': '已貼到前景視窗',
      'use.injectFailed': '注入失敗：',
      'use.injectEmpty': '先錄一段，才有文字可以注入。',
      'use.injectHint': '測試注入不會經過錄音鍵：它把上面的結果貼到前景視窗，用來確認原生小幫手在你的電腦上能運作。',

      'output.title': '輸出',
      'output.mode': '文字去向',
      'output.draft': '插入 DSH 草稿',
      'output.focused': '貼到前景視窗',
      'output.clipboard': '複製到剪貼簿',
      'output.hint.draft': '辨識結果插入對話框的草稿。',
      'output.hint.focused': '貼到你當時正在用的視窗（DSH 裡的任何欄位、記事本、瀏覽器都行），不用先切回 DSH；視窗要有焦點。',
      'output.hint.clipboard': '只複製，不插入也不貼上。',
      'output.scopeDraft': '「整個系統」時，文字貼到你當時正在用的視窗，所以沒有「插入 DSH 草稿」；要它回到草稿，把「監聽範圍」改回「只在 DSH 視窗」。',
      'output.macPermission': 'macOS 第一次貼到前景視窗時，要給「輔助使用」權限：系統設定 › 隱私權與安全性 › 輔助使用，勾選 DeepSeek Harness；授予後再貼一次就會成功，不必重啟。',

      // 設備: the input priority, then the system microphone with its keys and
      // the optional remote microphone.
      'device.system': '系統麥克風',
      'device.system.hint': '鍵盤錄音鍵用這支麥克風；遙控器連不上時，遙控器鍵也退回這裡。',
      'inputPriority.title': '收音優先',
      'inputPriority.hint': '兩個麥克風不會同時收音；這裡選先用哪一個。',
      'inputPriority.remote': '遙控器',
      'inputPriority.system': '系統麥克風',
      'inputPriority.note.remote': '遙控器連得上就用遙控器收音；連不上時，遙控器那顆鍵自動退回系統麥克風。',
      'inputPriority.note.system': '只用系統麥克風：遙控器麥克風會停用，避免同一顆鍵在兩邊各錄一次。在遙控器卡按「啟用」會把優先改回遙控器。',
      'inputPriority.paused': '收音優先設為系統麥克風：遙控器麥克風已停用，下面這顆鍵改用系統麥克風收音。',
      'mic.label': '麥克風',
      'mic.default': '系統預設麥克風',
      'mic.named': '麥克風 {number}',
      'mic.refresh': '重新整理',
      'mic.allow': '允許麥克風',
      'mic.permissionDenied': '麥克風權限被拒絕',
      'mic.unavailable': '這個瀏覽器不支援錄音',
      'mic.loading': '尚未取得麥克風清單',
      'mic.missingDevice': '已中斷的麥克風',
      'mic.bridge': '偵測到 BlackHole：橋接 App 會把遙控器自己的麥克風（ATVV）寫進這裡。選它就不要同時啟用遙控器麥克風——兩條路一起開會重複收音。',
      'mic.useBridge': '用 BlackHole',
      'mic.bridgeSelected': '目前用 BlackHole 當麥克風：請確認 open-voice-bridge 正在執行，並用「按住說話」的遙控器鍵觸發。',

      'keys.label': '錄音鍵',
      'keys.row.remote': '遙控器語音鍵',
      'keys.mode': '錄音方式',
      'keys.mode.toggle': '切換',
      'recordingKeys.hold': '按住說話',
      'recordingKeys.holdHint': '切換：按一下開始、再按一下停止。按住說話：按住期間錄音，放開即停止。',
      'recordingKeys.holdGlobal': '按住說話 + 整個系統：快捷鍵的「按下」由小幫手收到，但「放開」Windows 仍然會送到前景視窗——所以錄音時 DSH 要在前景。如果你按鍵時焦點在其他程式，就收不到放開，要再按一次停止；想在任何視窗都按得住，請綁單獨修飾鍵（例如右 Ctrl／遙控器語音鍵），那條路兩邊都收得到。',
      'keys.scope': '監聽範圍',
      'keys.scope.page': '只在 DSH 視窗',
      'keys.scope.global': '整個系統',
      'globalKeys.on': '全域按鍵：已啟動',
      'globalKeys.starting': '全域按鍵：啟動中…',
      'globalKeys.error': '全域按鍵：錯誤',
      'globalKeys.hint': '選「整個系統」時，錄音鍵在任何視窗都有效；插件只把你綁定的鍵送進 DSH，其他按鍵不會被記錄，打字照常。',
      'globalKeys.hint.paste': '完成的文字會貼到你當時正在用的視窗——包括 DSH 裡正在編輯的欄位；要它回 DSH 草稿，把監聽範圍改回「只在 DSH 視窗」。',
      'globalKeys.more': '全域按鍵的限制',
      'globalKeys.limit.win32': '限制：快捷鍵會吞掉你綁定的那個鍵（其他程式收不到），所以請綁 F 鍵；綁字母會令該字母在整個系統打不出來。',
      'globalKeys.limit.darwin': 'macOS：小幫手要「輸入監控」權限（系統設定 › 隱私權與安全性 › 輸入監控，勾選 DeepSeek Harness）。它不會吞掉任何按鍵，按下與放開都收得到，所以遙控器那顆右 Ctrl 可以直接按住說話；只有你綁定的鍵會送進 DSH，其他按鍵留在小幫手內、不會被記錄。',
      'globalKeys.hotkeyHold': '這個模式用 Windows 系統快捷鍵：只訂閱你綁定的鍵，其他按鍵插件完全看不到。快捷鍵只有「按下」沒有放開，所以按一下開始、再按一下結束；但若你綁的是修飾鍵（例如遙控器那顆右 Ctrl），插件只會查詢那一顆鍵的狀態，仍然支援按住說話，也不會吞掉按鍵。',
      'globalKeys.tap': 'macOS 這個模式用系統的輸入監控：按下與放開都收得到，所以按住說話可用，也不會吞掉別人的按鍵。',
      'globalKeys.skipped': '以下鍵未能全域使用，請改綁 F 鍵或其他標準鍵：{keys}',
      'globalKeys.hostTooOld': '這個 DSH 還在跑舊版插件（宿主未註冊全域按鍵路由），請重啟 DSH 後再選一次。',
      'remote.bind': '綁定',
      'remote.unbound': '未綁定',
      'remote.clear': '清除',
      'recordingKeys.addKey': '再綁一顆',
      'recordingKeys.removeKey': '移除 {key}',
      'recordingKeys.listening': '請按鍵…',
      'recordingKeys.pressNow': '正在等按鍵：請按一下鍵盤或遙控器上想用的按鍵（按 Esc 取消）。',
      'recordingKeys.conflict': '兩列綁了同一個鍵：「開始／停止」會優先。',
      'recordingKeys.more': '關於這幾顆鍵',
      'recordingKeys.oneSet': '這一列可以綁兩顆鍵：一顆鍵盤用、一顆遙控器用，兩顆都會觸發。不需要先綁定遙控器；建議用 F 鍵（鍵盤）和遙控器自己的按鍵，避免和打字衝突。想用遙控器自己的麥克風收音，請到「遙控器麥克風」卡綁遙控器自己嗰粒鍵（單獨修飾鍵，通常是右 Ctrl）：只有那種鍵可以令遙控器開始串流；在那一列綁鍵盤鍵只會改用系統麥克風錄音。',
      'recordingKeys.modifier': '單獨一顆修飾鍵也綁得到（遙控器的語音鍵通常就是右 Ctrl）；綁左邊的 Ctrl／Shift 會和系統快捷鍵撞，請綁右邊那顆。',
      'recordingKeys.remote': '遙控器只是另一把鍵盤：配對後它的按鍵會送到這個視窗。視窗要有焦點；媒體鍵可能被系統先截走。',
      'recordingKeys.stop': '停止（錄音中）',
      'recordingKeys.stopHint': '「停止（錄音中）」只會停止錄音，不會開始錄音。',
      'panel.diagnostics': '診斷：最近收到的按鍵',
      'remote.keyLogEmpty': '還沒有收到任何按鍵。先按一下遙控器上的按鈕，這裡會列出它送出的鍵；沒有出現就代表那個鍵被系統先截走了。',
      'remote.triggered': '遙控器已觸發',
      'recordingKeys.recording': '錄音中…',
      'recordingKeys.transcribing': '辨識中…',
      'recordingKeys.error': '錯誤：{message}',

      'remoteMic.title': '遙控器麥克風（ATVV）',
      'remoteMic.hint': '選配：先在系統藍牙配對遙控器，再在這裡綁定、啟用。',
      'binding.hint': '先在系統藍牙設定配對，再在這裡綁定；只有遙控器自己的麥克風需要綁定，錄音鍵不用。',
      'binding.scan': '掃描已配對的遙控器',
      'binding.scanning': '掃描中…',
      'binding.bind': '綁定',
      'binding.unbind': '解除綁定',
      'binding.bound': '已綁定：{name}（{serial}）',
      'binding.empty': '找不到遙控器：請確認系統藍牙已連上「小米藍牙語音遙控器」，再按掃描。',
      'binding.pro2Only': '暫時只支援「小米藍牙語音遙控器 2 Pro」（RC003），其他型號稍後支援。',
      'remoteMic.notBound': '遙控器麥克風需要先綁定遙控器；只用一般麥克風的話不需要理它。',
      'remoteMic.enable': '啟用',
      'remoteMic.disable': '停止',
      'remoteMic.idle': '未啟動',
      'remoteMic.provisioning': '首次使用：正在用系統內建工具鏈編譯小幫手（約 10–30 秒）…',
      'remoteMic.starting': '正在啟動…',
      'remoteMic.ready': '已連線：{device}',
      'remoteMic.recording': '正在收音…',
      'remoteMic.reconnecting': '連線中斷，正在重連…',
      'remoteMic.error': '錯誤：{message}',
      'remoteMic.unsupported': '此平台不支援遙控器麥克風；請先用系統麥克風。',
      'remoteMic.unavailable': '這個宿主沒有遙控器麥克風路由（可能未重新載入 DSH）。',
      'remoteMic.keyOwns': 'ATVV 已連線：按這顆鍵會由遙控器自己的麥克風收音，不會再開啟上面的麥克風。',
      'remoteMic.keyFallback': 'ATVV 未連線：按這顆鍵會用「系統麥克風」卡選的麥克風收音，跟鍵盤鍵一樣。',
      'remoteMic.keyCannot': 'ATVV 已連線，但這一列綁的是鍵盤鍵：它不可能令遙控器開始串流，所以按下去會用「系統麥克風」卡選的麥克風收音。要用遙控器自己嗰支咪，請改綁遙控器嗰粒語音鍵（單獨修飾鍵，通常是右 Ctrl）。',
      'remoteMic.keyUnbound': '這一列還沒綁遙控器語音鍵：綁上遙控器自己嗰粒鍵（單獨修飾鍵，通常是右 Ctrl）之後，按它就會由遙控器自己收音。',
      'remoteMic.empty': '已連線，等待你按住語音鍵…',
      'remoteMic.more': '關於遙控器麥克風',
      'remoteMic.how': '用法：系統藍牙先連好遙控器 → 啟用 → 按住遙控器語音鍵講話 → 放開。macOS 可能要求一次藍牙權限；Windows 需先在「設定 → 藍牙與裝置」配對。',
      'remoteMic.model': '模型：{phase}',
      'remoteMic.warm': '預熱模型',
      'remoteMic.transport.connecting': '事件流：連線中…',
      'remoteMic.transport.sse': '事件流：即時',
      'remoteMic.transport.poll': '事件流：輪詢備援',
      'section.keys': '遙控器按鍵接管',
      'keys.hint': '接管後，遙控器的按鍵不會再傳給 macOS；按一下按鍵即可學習，再選擇動作。需要「輸入監控」權限。',
      'keys.seized': '已接管按鍵',
      'keys.notSeized': '未接管：{error}',
      'keys.learning': '最近按鍵：{keys}',
      'keys.empty': '尚未收到按鍵；按住遙控器任何鍵試試。',
      'keys.none': '（不處理）',
      'keys.action.panel': '開啟插件面板',
      'keys.action.last': '插入上次辨識結果',

      // 設定: the recognizer, one Traditional-output switch, and the versions.
      'recognizer.title': '辨識模型',
      'recognizer.hint': '選一個作為預設；選取會寫入 DSH 的語音設定。',
      'provider.local': '本機',
      'provider.cloud': '雲端',
      'provider.languages': '{count} 種語言',
      'provider.default': '預設',
      'provider.setDefault': '設為預設',
      'provider.prepare': '下載模型',
      'provider.retryPrepare': '重試準備',
      'provider.cancelPrepare': '取消準備',
      'provider.source': '模型下載源',
      'provider.sourceAuto': '自動選擇（推薦）',
      'provider.download': '下載 {resource}：{completed} / {total} MB（{percent}%）',
      'provider.downloadUnknown': '已下載 {resource}：{completed} MB',
      'provider.failed': '準備失敗：{message}',
      'provider.retryHint': '可以重試；已下載並通過校驗的檔案會保留。',
      'language.label': '辨識語言',
      'language.auto': '自動辨識',
      'language.zh': '中文',
      'language.yue': '粵語',
      'language.en': '英語',
      'language.ja': '日語',
      'language.ko': '韓語',
      'traditional.title': '繁體輸出',
      'traditional.hint': '辨識先出簡體，再轉成繁體；改了即時生效，面板、遙控器麥克風與 DSH 內建麥克風都會跟著。',
      'traditional.builtin': 'DSH 內建麥克風：{state}',
      'traditional.builtin.hant': '繁體',
      'traditional.builtin.local': '一般',
      'region.label': '地區',
      'region.hk': '香港',
      'region.tw': '台灣',
      'region.twGlyph': '台灣字形',
      'region.glyph': '僅字形',
      'region.note.s2hk': '軟件、打印機、影片',
      'region.note.s2twp': '軟體、印表機、影片',
      'region.note.s2tw': '只轉字形，不改用語',
      'region.note.s2t': '逐字轉，不改用語',
      'convert.variant.s2hk': '香港（s2hk）',
      'convert.variant.s2twp': '台灣（s2twp）',
      'convert.variant.s2tw': '台灣字形（s2tw）',
      'convert.variant.s2t': '僅字形（s2t）',
      'convert.more': '詞表（選用）',
      'convert.glossary': '詞表（{ "簡體/繁體": "譯法" }，轉換後最長匹配）',
      'convert.save': '儲存詞表',
      'convert.saved': '已儲存',
      'convert.error': '轉換設定錯誤：',
      'placement.title': '入口位置',
      'placement.hint': '選擇「語音輸入」直接放在左側欄，或收在「更多」選單裡；改了即時生效，也會記住。',
      'placement.more': '收在「更多」',
      'placement.moreNote': '不佔用左側主面板列表。',
      'placement.sidebar': '放在側欄',
      'placement.sidebarNote': '在左側全局面板列表加一行「語音輸入」。',
      'placement.saved': '入口位置已儲存',
      'placement.error': '入口位置儲存失敗：',
      'about.title': '關於',
      'panel.footnote': '辨識由所選的辨識模型負責；簡體轉繁體是之後獨立的一步，由「繁體輸出」開關控制。',
      'panel.version.host': 'client v{client} · host v{host}',
      'panel.version.mismatch': '版本不一致：請重新載入頁面，或重新載入插件。',

      // 按鍵測試: an activity, not a setting. Three capture paths, side by side.
      'probe.title': '遙控器按鍵測試',
      'probe.hint': '逐顆按遙控器，看插件收不收得到。',
      'probe.running': '測試中',
      'probe.paused': '未開始',
      'probe.how': '開著這一頁時錄音鍵會暫停：按什麼都只會被記錄，不會開始錄音。',
      'probe.hostOn': '全域小幫手：有回應',
      'probe.hostOff': '全域小幫手：未啟動',
      'probe.hostHint': '小幫手只回報已綁定的鍵，所以未綁定的鍵不會走這條路。',
      'probe.remoteOn': '遙控器通道：有',
      'probe.remoteOff': '遙控器通道：無',
      'probe.remoteHint': '遙控器自己的 HID 報告（目前只有 macOS 小幫手提供）；有這個通道時，連作業系統沒轉成鍵盤鍵的按鈕也會出現在這裡。',
      'probe.clear': '清除',
      'probe.copy': '複製結果',
      'probe.copied': '已複製結果',
      'probe.keys': '收到過的鍵',
      'probe.events': '即時記錄',
      'probe.empty': '還沒有收到任何鍵。保持這一頁開著，逐顆按遙控器上的按鈕。',
      'probe.noEvents': '（未收到事件）',
      'probe.counts': '視窗 {page} · 全域 {host} · 遙控器 {remote}',
      'probe.source.page': '視窗',
      'probe.source.host': '全域',
      'probe.source.remote': '遙控器',
      'probe.remoteOnly': '只經遙控器通道收到',
      'probe.seenByHost': '全域小幫手收到',
      'probe.checking': '檢查中…',
      'probe.canHotkey': '可做全域快捷鍵（vk {vk}）',
      'probe.canWatch': '只可 watch（vk {vk}，單獨修飾鍵）',
      'probe.cannotGlobal': '做不到全域鍵（只在視窗收到）',
      'probe.classifyFailed': '問不到宿主（可能仍是舊版，重啟 DSH 後再試）',
      'probe.check': '逐顆檢查',
      'probe.check.hint': '逐顆按一次：由「語音」到「音量－」，收到就自動跳去下一顆。遙控器睡著時，第一下可能只會喚醒它——所以同一顆會問兩次才記為未偵測到；先隨便按一下遙控器喚醒它會更順。',
      'probe.check.hintAfter': '已經檢查過一次；要再試就按「再檢查一次」。',
      'probe.check.start': '開始逐顆檢查',
      'probe.check.again': '再檢查一次',
      'probe.check.skip': '跳過',
      'probe.check.stop': '停止',
      'probe.check.prompt': '請按遙控器上的「{button}」（{index}/{total}）…',
      'probe.check.promptRetry': '未收到「{button}」，再按一次（{index}/{total}）…',
      'probe.check.found': '✓ {key}',
      'probe.check.missed': '✗ 未偵測到',
      'probe.check.skipped': '— 已跳過',
      'probe.check.all': '全部按鈕都收到。',
      'probe.check.missing': '未偵測到：{buttons}',
      'probe.check.skippedCount': '另有 {skipped} 顆跳過（未測試）',
      'probe.check.quiet': '遙控器麥克風（ATVV）開著：測試時先在「設備 → 遙控器麥克風」按「停止」，讓 BLE 連線只剩鍵盤，按鍵會穩定些。',
      'probe.watchNote': '開著這一頁時，全域小幫手會順便監聽系統保留的鍵（音量＋／－、靜音、上一頁、下一頁、播放）：這些鍵 Windows 不會交給任何程式，這是唯一能知道系統收不收得到的方法；離開這一頁就會取消。',
      'probe.button.voice': '語音',
      'probe.button.ok': 'OK',
      'probe.button.up': '上',
      'probe.button.down': '下',
      'probe.button.left': '左',
      'probe.button.right': '右',
      'probe.button.home': 'Home',
      'probe.button.menu': '選單',
      'probe.button.back': '返回',
      'probe.button.tv': 'TV',
      'probe.button.power': '電源',
      'probe.button.volumeUp': '音量＋',
      'probe.button.volumeDown': '音量－',
      'probe.missing': '按過某一顆而這裡沒有出現，那顆就是目前路徑截不到的：可能被系統或電視先接收，或它根本不是鍵盤事件。用上面的「逐顆檢查」把每一顆試一次，結果會寫入紀錄（`telemetry-client.jsonl`），再由「複製結果」貼回來。',

      // Shared: preparation states, failures, and the composer control.
      'phase.ready': '可使用',
      'phase.standby': '待命',
      'phase.waking': '喚醒中',
      'phase.unprepared': '尚未準備',
      'phase.downloading': '下載中',
      'phase.checking': '檢查中',
      'phase.loading': '載入中',
      'phase.cancelling': '取消中',
      'phase.cancelled': '已取消',
      'phase.failed': '失敗',
      'phase.unknown': '未知',

      'step.check': '檢查本機資源',
      'step.model': '準備辨識模型',
      'step.vad': '準備語音偵測模型',
      'step.verify': '校驗模型檔案',
      'step.load': '載入模型',

      'error.permission': '麥克風權限未開啟，請在瀏覽器與系統設定中允許。',
      'error.unavailable': '這個瀏覽器不支援錄音。',
      'error.empty': '沒有錄到聲音。',
      'error.cancelled': '錄音已取消。',
      'error.interrupted': '麥克風中斷，請重試。',
      'error.deviceMissing': '找不到選定的麥克風，請改選其他裝置。',
      'error.unknown': '發生未預期的錯誤。',

      // The composer chip: one constant label, one glyph that carries activity.
      'remoteVoice.label': '語音輸入',
      'remoteVoice.inserted': '已插入草稿',
      'remoteVoice.noKey': '未設定（到面板的「設備」綁定）',
      'remoteVoice.tip': '語音輸入｜收音：{device}｜錄音鍵：{key}｜上次收音：{last}。點擊開啟面板。',
      'remoteVoice.tipRecording': '錄音中｜收音：{device}。點擊開啟面板。',
      'remoteVoice.tipWorking': '辨識中…點擊開啟面板。',
      'remoteVoice.tipDone': '完成。點擊開啟面板。',
      'remoteVoice.tipError': '出錯：{message}｜點擊開啟面板。',
    }

    /** English dictionary; mirrors the key set of `zh` exactly (a test enforces it). */
    const en = {
      // The shell: title, the areas, the summary strip.
      'panel.title': 'Traditional Chinese voice',
      'panel.subtitle': 'Features, devices and settings — one job each — plus a key test that shows which buttons never arrive.',
      'tab.aria': 'Panel areas',
      'tab.use': 'Features',
      'tab.devices': 'Devices',
      'tab.settings': 'Settings',
      'tab.probe': 'Key test',
      'summary.title': 'Current setup',
      'summary.mic': 'Microphone',
      'summary.keys': 'Recording key',
      'summary.output': 'Output',
      'summary.region': 'Region',
      'summary.jump': 'Go to {area} settings',

      'panel.refresh': 'Refresh',
      'panel.status.connected': 'Speech service connected',
      'panel.status.connecting': 'Connecting to the speech service…',
      'panel.status.missing': 'Speech service not found',
      'panel.status.error': 'The speech service rejected a call',
      'panel.missingService': 'The speech service is not ready. Enable the bundled voice-input bundle in Settings → Extensions, then reload the page.',
      'panel.retry': 'Retry',
      'panel.loadingProviders': 'Reading recognizers…',
      'panel.noProviders': 'No recognizer is available yet.',
      'panel.crash': 'The Traditional Chinese panel crashed',
      'panel.crashHint': 'Reload the page; if it keeps happening, include the message below in a report.',

      // Features: one test recording, its result, and where the text goes.
      'use.title': 'Test recording',
      'use.hint': 'Record a sample with the selected microphone; the result stays here and is not inserted into the draft.',
      'use.noKeyHint': 'No recording key yet: bind an F-key (or the remote button) under Devices and you can start talking.',
      'use.goDevices': 'Go to devices',
      'use.source.system': 'Microphone: {device} (system microphone)',
      'use.source.remote': 'Microphone: {device} (remote microphone preferred; the test recording still uses the system microphone)',
      'use.lastSource.remote': 'Last take: remote microphone ({device})',
      'use.lastSource.system': 'Last take: system microphone ({device})',
      'use.changeMic': 'Change',
      'record.start': 'Start recording',
      'record.stop': 'Stop and transcribe',
      'record.requesting': 'Requesting the microphone…',
      'record.transcribing': 'Transcribing…',
      'record.cancel': 'Cancel',
      'record.recording': 'Recording',
      'record.timer': '{elapsed}s / {max}s',
      'record.play': 'Play this recording',
      'record.noProvider': 'Choose a recognizer under Settings first.',
      'record.notReady': 'The recognizer is not ready yet: download its model under Settings, or choose another one.',
      'record.tooLarge': 'The recording exceeds the service limit; record a shorter sample.',
      'record.limit': 'Up to {max} seconds',
      'result.hant': 'Traditional text',
      'result.transcript': 'Transcript',
      'result.raw': 'Simplified source',
      'result.copy': 'Copy',
      'result.copied': 'Copied',
      'result.copyFailed': 'Could not write to the clipboard.',
      'result.placeholder': 'The result appears here after recording.',
      'result.timing': 'Audio {audio}s · Inference {inference}s · Round trip {round}s',
      'result.latency': 'Key-up to text {total} ms (wait {wait} · inference {infer})',
      'use.diagnostics': 'Diagnostics: timing and test injection',
      'use.injectTest': 'Test injection (3 s countdown)',
      'use.injectCountdown': 'Typing into the focused window in {seconds}s — switch now…',
      'use.injected': 'Typed into the focused window',
      'use.injectFailed': 'Injection failed: ',
      'use.injectEmpty': 'Record something first; there is no text to inject yet.',
      'use.injectHint': 'Test injection bypasses the recording keys: it types the result above into the focused window, which proves the native helper works on this machine.',

      'output.title': 'Output',
      'output.mode': 'Where the text goes',
      'output.draft': 'Insert into the DSH draft',
      'output.focused': 'Type into the focused window',
      'output.clipboard': 'Copy to the clipboard',
      'output.hint.draft': 'The transcript is inserted into the composer draft.',
      'output.hint.focused': 'Types into whatever you are using at that moment — any field inside DSH, an editor, a browser — so there is nothing to switch back to; that window needs the focus.',
      'output.hint.clipboard': 'Only copies; it neither inserts nor pastes.',
      'output.scopeDraft': 'With “System-wide” the text is pasted into the window you are using, so “insert into the DSH draft” is not offered; to fill the draft again, set the listening scope back to “Only while DSH is focused”.',
      'output.macPermission': 'On macOS the first paste needs the Accessibility permission: System Settings › Privacy & Security › Accessibility, tick DeepSeek Harness; the next paste works after that, with no restart.',

      // Devices: the input priority, then the system microphone with its keys
      // and the optional remote microphone.
      'device.system': 'System microphone',
      'device.system.hint': 'Keyboard recording keys use this microphone; the remote’s key falls back to it when the remote cannot connect.',
      'inputPriority.title': 'Input priority',
      'inputPriority.hint': 'The two microphones never record together; this picks which one is armed.',
      'inputPriority.remote': 'Remote',
      'inputPriority.system': 'System microphone',
      'inputPriority.note.remote': 'While the remote connects it records; when it cannot, the remote’s key falls back to the system microphone.',
      'inputPriority.note.system': 'System microphone only: the remote microphone is stopped so one key cannot record twice. “Enable” in the remote card switches the priority back.',
      'inputPriority.paused': 'Input priority is the system microphone: the remote microphone is stopped, and the key below records with the system microphone.',
      'mic.label': 'Microphone',
      'mic.default': 'System default microphone',
      'mic.named': 'Microphone {number}',
      'mic.refresh': 'Refresh',
      'mic.allow': 'Allow microphone',
      'mic.permissionDenied': 'Microphone permission was denied',
      'mic.unavailable': 'This browser cannot record audio',
      'mic.loading': 'Microphone list not available yet',
      'mic.missingDevice': 'Microphone disconnected',
      'mic.bridge': 'BlackHole detected: a bridge app writes the remote’s own microphone (ATVV) into it. Select it and leave the remote microphone off — running both captures twice.',
      'mic.useBridge': 'Use BlackHole',
      'mic.bridgeSelected': 'Using BlackHole as the microphone: keep open-voice-bridge running and trigger recording with the remote’s push-to-talk key.',

      'keys.label': 'Recording key',
      'keys.row.remote': 'Remote voice key',
      'keys.mode': 'Recording mode',
      'keys.mode.toggle': 'Toggle',
      'recordingKeys.hold': 'Push to talk',
      'recordingKeys.holdHint': 'Toggle: press once to start and again to stop. Push to talk: record while held, stop on release.',
      'recordingKeys.holdGlobal': 'Push to talk with System-wide: the helper receives the press, and Windows still delivers the release to the DSH window — so DSH has to be in front while you record. If you press the key from another program no release arrives and a second press stops it; bind a lone modifier (the remote’s right Ctrl, for example) if you want holding to work anywhere — that path reports both edges.',
      'keys.scope': 'Listening scope',
      'keys.scope.page': 'Only while DSH is focused',
      'keys.scope.global': 'System-wide',
      'globalKeys.on': 'Global keys: running',
      'globalKeys.starting': 'Global keys: starting…',
      'globalKeys.error': 'Global keys: error',
      'globalKeys.hint': 'With “System-wide” the recording keys work in any window; the plugin sends only the keys you bind into DSH, records nothing else, and typing is unaffected.',
      'globalKeys.hint.paste': 'The finished text is pasted into the window you are using — including the field you are editing inside DSH. To fill the DSH draft instead, set the scope back to “Only while DSH is focused”.',
      'globalKeys.more': 'Global-key limits',
      'globalKeys.limit.win32': 'Limits: the hotkey swallows the key it binds (other programs never see it), so bind an F-key; binding a letter makes that letter unusable system-wide.',
      'globalKeys.limit.darwin': 'macOS: the helper needs the Input Monitoring permission (System Settings › Privacy & Security › Input Monitoring, tick DeepSeek Harness). Nothing is swallowed and both press and release arrive, so the remote’s lone right Ctrl can hold to talk; only the keys you bind are sent into DSH, everything else stays inside the helper and is never recorded.',
      'globalKeys.hotkeyHold': 'This mode uses Windows system hotkeys: only the keys you bind are subscribed, and the plugin never sees any other key. A hotkey reports press only, so it is press-once to start, press-again to stop; if you bind a lone modifier (the remote’s right Ctrl, for example) the plugin instead asks Windows about that one key, so holding still works there and the key is not swallowed.',
      'globalKeys.tap': 'On macOS this mode uses the system’s Input Monitoring: press and release both arrive, so push-to-talk works and no keystroke is swallowed.',
      'globalKeys.skipped': 'These keys cannot be used globally; bind an F-key or another standard key instead: {keys}',
      'globalKeys.hostTooOld': 'This DSH is still running an older plugin (the host has no global-key routes); restart DSH and choose “System-wide” again.',
      'remote.bind': 'Bind',
      'remote.unbound': 'Not bound',
      'remote.clear': 'Clear',
      'recordingKeys.addKey': 'Bind another',
      'recordingKeys.removeKey': 'Remove {key}',
      'recordingKeys.listening': 'Press a key…',
      'recordingKeys.pressNow': 'Waiting for a key: press the key you want on the keyboard or the remote (Esc cancels).',
      'recordingKeys.conflict': 'Both rows are bound to the same key; “Start and stop” wins.',
      'recordingKeys.more': 'About these keys',
      'recordingKeys.oneSet': 'This row takes two keys: one for the keyboard and one for the remote, and either one triggers. No remote binding is required; prefer an F-key for the keyboard and the remote’s own button, so typing stays unaffected. To record with the remote’s own microphone, bind the remote’s own button (a lone modifier, usually right Ctrl) in the “Remote microphone” card: only such a key can start the remote’s stream, and a keyboard key bound there records with the system microphone instead.',
      'recordingKeys.modifier': 'A lone modifier key can be bound too (the remote’s voice button is usually right Ctrl); bind the right-hand one, since the left-hand Ctrl/Shift collides with system shortcuts.',
      'recordingKeys.remote': 'The remote is just another keyboard: once paired, its buttons reach this window. The window must be focused; media keys may be consumed by the system first.',
      'recordingKeys.stop': 'Stop while recording',
      'recordingKeys.stopHint': '“Stop while recording” only stops a recording; it never starts one.',
      'panel.diagnostics': 'Diagnostics: recent keys',
      'remote.keyLogEmpty': 'No key received yet. Press a remote button; the key it sends is listed here. If nothing appears, the system consumed that key first.',
      'remote.triggered': 'Remote triggered',
      'recordingKeys.recording': 'Recording…',
      'recordingKeys.transcribing': 'Transcribing…',
      'recordingKeys.error': 'Error: {message}',

      'remoteMic.title': 'Remote microphone (ATVV)',
      'remoteMic.hint': 'Optional: pair the remote in the system Bluetooth settings, then bind and enable it here.',
      'binding.hint': 'Pair the remote in the system Bluetooth settings, then bind it here; only the remote’s own microphone needs a binding, not the recording keys.',
      'binding.scan': 'Scan paired remotes',
      'binding.scanning': 'Scanning…',
      'binding.bind': 'Bind',
      'binding.unbind': 'Unbind',
      'binding.bound': 'Bound: {name} ({serial})',
      'binding.empty': 'No remote found: connect “Xiaomi Bluetooth Voice Remote” in the system Bluetooth settings, then scan again.',
      'binding.pro2Only': 'Only the Xiaomi Bluetooth Voice Remote 2 Pro (RC003) is supported for now; other models come later.',
      'remoteMic.notBound': 'The remote microphone needs a bound remote; if you only use a normal microphone, ignore this.',
      'remoteMic.enable': 'Enable',
      'remoteMic.disable': 'Stop',
      'remoteMic.idle': 'Not started',
      'remoteMic.provisioning': 'First use: compiling the helper with the built-in toolchain (about 10–30 s)…',
      'remoteMic.starting': 'Starting…',
      'remoteMic.ready': 'Connected: {device}',
      'remoteMic.recording': 'Recording…',
      'remoteMic.reconnecting': 'Connection lost, reconnecting…',
      'remoteMic.error': 'Error: {message}',
      'remoteMic.unsupported': 'This platform does not support the remote microphone; use the system microphone for now.',
      'remoteMic.unavailable': 'This host exposes no remote-microphone route (DSH may not have been reloaded).',
      'remoteMic.keyOwns': 'ATVV connected: this key records from the remote’s own microphone and does not start the microphone above.',
      'remoteMic.keyFallback': 'ATVV not connected: this key records with the microphone chosen in the “System microphone” card, exactly like a keyboard key.',
      'remoteMic.keyCannot': 'ATVV is connected, but this row holds a keyboard key: it cannot make the remote start streaming, so pressing it records with the microphone chosen in the “System microphone” card. To record with the remote’s own microphone, bind the remote’s voice key instead (a lone modifier, usually right Ctrl).',
      'remoteMic.keyUnbound': 'No remote voice key bound yet: bind the remote’s own button (a lone modifier, usually right Ctrl) and pressing it records with the remote’s microphone.',
      'remoteMic.empty': 'Connected; waiting for you to hold the voice key…',
      'remoteMic.more': 'About the remote microphone',
      'remoteMic.how': 'Connect the remote in the system Bluetooth settings first, then enable, then hold the remote voice key and speak. macOS may ask for Bluetooth permission once; Windows needs the device paired in Settings → Bluetooth & devices.',
      'remoteMic.model': 'Model: {phase}',
      'remoteMic.warm': 'Warm model',
      'remoteMic.transport.connecting': 'Event stream: connecting…',
      'remoteMic.transport.sse': 'Event stream: live',
      'remoteMic.transport.poll': 'Event stream: polling fallback',
      'section.keys': 'Remote key interception',
      'keys.hint': 'Once intercepted, the remote’s buttons no longer reach macOS. Press a key to learn it, then choose its action. Needs the Input Monitoring permission.',
      'keys.seized': 'Keys seized',
      'keys.notSeized': 'Not seized: {error}',
      'keys.learning': 'Recent keys: {keys}',
      'keys.empty': 'No keys captured yet; press any remote key.',
      'keys.none': '(ignored)',
      'keys.action.panel': 'Open the panel',
      'keys.action.last': 'Insert the last transcript',

      // Settings: the recognizer, one Traditional-output switch, and the versions.
      'recognizer.title': 'Recognizer',
      'recognizer.hint': 'Pick one as the default; the choice is written to the DSH speech settings.',
      'provider.local': 'On this machine',
      'provider.cloud': 'Cloud',
      'provider.languages': '{count} languages',
      'provider.default': 'Default',
      'provider.setDefault': 'Set as default',
      'provider.prepare': 'Download model',
      'provider.retryPrepare': 'Retry preparation',
      'provider.cancelPrepare': 'Cancel preparation',
      'provider.source': 'Model download source',
      'provider.sourceAuto': 'Automatic (recommended)',
      'provider.download': 'Downloading {resource}: {completed} / {total} MB ({percent}%)',
      'provider.downloadUnknown': 'Downloaded {resource}: {completed} MB',
      'provider.failed': 'Preparation failed: {message}',
      'provider.retryHint': 'Retry is safe: files already downloaded and verified are kept.',
      'language.label': 'Recognition language',
      'language.auto': 'Detect automatically',
      'language.zh': 'Chinese',
      'language.yue': 'Cantonese',
      'language.en': 'English',
      'language.ja': 'Japanese',
      'language.ko': 'Korean',
      'traditional.title': 'Traditional output',
      'traditional.hint': 'Recognition produces Simplified text first; this step turns it into Traditional. Changes apply at once to the console, the remote microphone and the DSH built-in microphone.',
      'traditional.builtin': 'DSH built-in microphone: {state}',
      'traditional.builtin.hant': 'Traditional',
      'traditional.builtin.local': 'Plain',
      'region.label': 'Region',
      'region.hk': 'Hong Kong',
      'region.tw': 'Taiwan',
      'region.twGlyph': 'Taiwan glyphs',
      'region.glyph': 'Glyphs only',
      'region.note.s2hk': 'software, printer, video',
      'region.note.s2twp': 'software, printer, video',
      'region.note.s2tw': 'characters only, wording kept',
      'region.note.s2t': 'character by character, wording kept',
      'convert.variant.s2hk': 'Hong Kong (s2hk)',
      'convert.variant.s2twp': 'Taiwan (s2twp)',
      'convert.variant.s2tw': 'Taiwan characters (s2tw)',
      'convert.variant.s2t': 'Characters only (s2t)',
      'convert.more': 'Glossary (optional)',
      'convert.glossary': 'Glossary ({ "simplified/traditional": "replacement" }, matched after conversion)',
      'convert.save': 'Save glossary',
      'convert.saved': 'Saved',
      'convert.error': 'Conversion settings error: ',
      'placement.title': 'Entry position',
      'placement.hint': 'Choose whether Voice input has its own row in the left sidebar or stays tucked inside More. The change takes effect immediately and is remembered.',
      'placement.more': 'Inside More',
      'placement.moreNote': 'Keeps the main sidebar list clear.',
      'placement.sidebar': 'In the sidebar',
      'placement.sidebarNote': 'Adds a Voice input row to the global panel list.',
      'placement.saved': 'Entry position saved',
      'placement.error': 'Could not save the entry position: ',
      'about.title': 'About',
      'panel.footnote': 'Recognition is done by the selected recognizer; Simplified → Traditional is a separate step afterwards, controlled by the “Traditional output” switch.',
      'panel.version.host': 'client v{client} · host v{host}',
      'panel.version.mismatch': 'Version mismatch: reload the page or remount the plugin.',

      // Key test: an activity, not a setting. Three capture paths, side by side.
      'probe.title': 'Remote key test',
      'probe.hint': 'Press every remote button and see what the plugin hears.',
      'probe.running': 'Testing',
      'probe.paused': 'Not running',
      'probe.how': 'While this page is open the recording keys are paused: a press is only logged and never starts a recording.',
      'probe.hostOn': 'Global helper: reporting',
      'probe.hostOff': 'Global helper: not running',
      'probe.hostHint': 'It reports only the keys that are bound, so an unbound key never arrives on this path.',
      'probe.remoteOn': 'Remote channel: present',
      'probe.remoteOff': 'Remote channel: none',
      'probe.remoteHint': 'The remote’s own HID reports (the macOS helper only for now); with this channel, buttons the OS never turns into keyboard keys still appear here.',
      'probe.clear': 'Clear',
      'probe.copy': 'Copy result',
      'probe.copied': 'Result copied',
      'probe.keys': 'Keys seen',
      'probe.events': 'Live log',
      'probe.empty': 'No key received yet. Keep this page open and press the remote’s buttons one by one.',
      'probe.noEvents': '(no events yet)',
      'probe.counts': 'window {page} · global {host} · remote {remote}',
      'probe.source.page': 'window',
      'probe.source.host': 'global',
      'probe.source.remote': 'remote',
      'probe.remoteOnly': 'only on the remote channel',
      'probe.seenByHost': 'the global helper saw it',
      'probe.checking': 'checking…',
      'probe.canHotkey': 'can be a global hotkey (vk {vk})',
      'probe.canWatch': 'watch-only (vk {vk}, a lone modifier)',
      'probe.cannotGlobal': 'no global path (window only)',
      'probe.classifyFailed': 'could not ask the host (it may still be the old build; restart DSH)',
      'probe.check': 'Guided check',
      'probe.check.hint': 'Press each button once, from “Voice” to “Volume −”: one answer moves the check on. A sleeping remote swallows the press that wakes it, so every button is asked twice before it counts as not detected — pressing any button once first makes the run smoother.',
      'probe.check.hintAfter': 'The check has run; press “Run again” to repeat it.',
      'probe.check.start': 'Start guided check',
      'probe.check.again': 'Run again',
      'probe.check.skip': 'Skip',
      'probe.check.stop': 'Stop',
      'probe.check.prompt': 'Press “{button}” on the remote ({index}/{total})…',
      'probe.check.promptRetry': 'Nothing yet for “{button}” — press it once more ({index}/{total})…',
      'probe.check.found': '✓ {key}',
      'probe.check.missed': '✗ not detected',
      'probe.check.skipped': '— skipped',
      'probe.check.all': 'Every button answered.',
      'probe.check.missing': 'Not detected: {buttons}',
      'probe.check.skippedCount': '{skipped} more skipped (not tested)',
      'probe.check.quiet': 'The remote microphone (ATVV) is on: stop it under Devices → Remote microphone while testing, so the BLE link carries only the keyboard and the buttons arrive reliably.',
      'probe.watchNote': 'While this page is open the global helper also watches the keys Windows keeps to itself (volume ±, mute, back, forward, play): no application ever receives them, so this is the only way to learn whether the OS reports them. Leaving the page drops the extra watches.',
      'probe.button.voice': 'Voice',
      'probe.button.ok': 'OK',
      'probe.button.up': 'Up',
      'probe.button.down': 'Down',
      'probe.button.left': 'Left',
      'probe.button.right': 'Right',
      'probe.button.home': 'Home',
      'probe.button.menu': 'Menu',
      'probe.button.back': 'Back',
      'probe.button.tv': 'TV',
      'probe.button.power': 'Power',
      'probe.button.volumeUp': 'Volume +',
      'probe.button.volumeDown': 'Volume −',
      'probe.missing': 'If you pressed a button and nothing appeared here, that button is beyond the current capture paths — the OS or the TV may take it first, or it never arrives as a keyboard event. Run the guided check above to try every button once; the result is written to the log (`telemetry-client.jsonl`) as well as copied by “Copy result”.',

      // Shared: preparation states, failures, and the composer control.
      'phase.ready': 'Ready',
      'phase.standby': 'Standby',
      'phase.waking': 'Waking',
      'phase.unprepared': 'Not prepared',
      'phase.downloading': 'Downloading',
      'phase.checking': 'Checking',
      'phase.loading': 'Loading',
      'phase.cancelling': 'Cancelling',
      'phase.cancelled': 'Cancelled',
      'phase.failed': 'Failed',
      'phase.unknown': 'Unknown',

      'step.check': 'Check local resources',
      'step.model': 'Prepare recognition model',
      'step.vad': 'Prepare voice detection model',
      'step.verify': 'Verify model files',
      'step.load': 'Load model',

      'error.permission': 'Microphone permission is off. Allow it in the browser and system settings.',
      'error.unavailable': 'This browser cannot record audio.',
      'error.empty': 'Nothing was recorded.',
      'error.cancelled': 'The recording was cancelled.',
      'error.interrupted': 'The microphone was interrupted; try again.',
      'error.deviceMissing': 'The selected microphone is unavailable; choose another device.',
      'error.unknown': 'An unexpected error occurred.',

      // The composer chip: one constant label, one glyph that carries activity.
      'remoteVoice.label': 'Voice input',
      'remoteVoice.inserted': 'Inserted',
      'remoteVoice.noKey': 'Not set (bind one under Devices in the console)',
      'remoteVoice.tip': 'Voice input · Input: {device} · Key: {key} · Last take: {last}. Click to open the console.',
      'remoteVoice.tipRecording': 'Recording · Input: {device}. Click to open the console.',
      'remoteVoice.tipWorking': 'Transcribing… Click to open the console.',
      'remoteVoice.tipDone': 'Done. Click to open the console.',
      'remoteVoice.tipError': 'Error: {message} · Click to open the console.',
    }

    /** Fill `{name}` placeholders the same way the Host translator does. */
    function interpolate(text, params) {
      if (!params) return text
      return String(text).replace(/\{(\w+)\}/g, (whole, name) => (params[name] === undefined ? whole : String(params[name])))
    }

    /** Translate a key through the slot's locale function, with the zh dictionary as fallback. */
    function localizedText(t, key, params) {
      let text
      try { text = t?.(key, params) } catch { text = undefined }
      if (typeof text !== 'string' || text === key) text = interpolate(zh[key] ?? key, params)
      return text
    }

    // ───────────────────── recording keys ─────────────────────
    /** Compact modifier prefix for labels (macOS symbols, the platform this console targets). */
    function modifierText(event) {
      return `${event.ctrlKey ? '⌃' : ''}${event.altKey ? '⌥' : ''}${event.shiftKey ? '⇧' : ''}${event.metaKey ? '⌘' : ''}`
    }

    /** Descriptor shape stored for one bound key, including the modifiers it requires. */
    function describeBinding(event) {
      const key = event.key === ' ' ? 'Space' : event.key
      const prefix = modifierText(event)
      return {
        key: event.key,
        code: typeof event.code === 'string' ? event.code : '',
        ctrl: event.ctrlKey === true,
        alt: event.altKey === true,
        shift: event.shiftKey === true,
        meta: event.metaKey === true,
        label: `${prefix}${key} · ${event.code || '—'}`,
      }
    }

    /** Accept both the stored JSON string and an already parsed descriptor. */
    function normalizeBinding(value) {
      if (value === undefined || value === null || value === '') return null
      let parsed = value
      if (typeof value === 'string') {
        try { parsed = JSON.parse(value) } catch { return null }
      }
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.key !== 'string' || parsed.key === '') return null
      const key = parsed.key
      const code = typeof parsed.code === 'string' ? parsed.code : ''
      const modifiers = {
        ctrl: parsed.ctrl === true,
        alt: parsed.alt === true,
        shift: parsed.shift === true,
        meta: parsed.meta === true,
      }
      const prefix = `${modifiers.ctrl ? '⌃' : ''}${modifiers.alt ? '⌥' : ''}${modifiers.shift ? '⇧' : ''}${modifiers.meta ? '⌘' : ''}`
      const label = typeof parsed.label === 'string' && parsed.label !== ''
        ? parsed.label
        : `${prefix}${key === ' ' ? 'Space' : key} · ${code || '—'}`
      return { key, code, ...modifiers, label }
    }

    /** Keys that only make sense together with another key. */
    const MODIFIER_KEYS = ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'OS', 'CapsLock']

    /** Localized label for a preparation phase. */
    function phaseLabel(say, phase) {
      const known = ['ready', 'standby', 'waking', 'unprepared', 'downloading', 'checking', 'loading', 'cancelling', 'cancelled', 'failed']
      return known.includes(phase) ? say(`phase.${phase}`) : (phase ? String(phase) : say('phase.unknown'))
    }

    /** Host monospace stack, with the plain-CSS fallback for older builds. */
    const MONO = 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)'

    function sameBinding(left, right) {
      return left !== null && right !== null
        && left.key === right.key && left.code === right.code
        && left.ctrl === right.ctrl && left.alt === right.alt
        && left.shift === right.shift && left.meta === right.meta
    }

    /**
     * Read one action's stored bindings. Older bundles stored a single object,
     * so a bare descriptor is accepted and wrapped; duplicates are dropped.
     */
    function normalizeBindings(value) {
      if (value === undefined || value === null || value === '') return []
      let parsed = value
      if (typeof value === 'string') {
        try { parsed = JSON.parse(value) } catch { return [] }
      }
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const bindings = []
      for (const item of list) {
        const binding = normalizeBinding(item)
        if (binding === null) continue
        if (bindings.some((existing) => sameBinding(existing, binding))) continue
        bindings.push(binding)
      }
      return bindings.slice(0, MAX_BINDINGS)
    }

    /** True when the same key is bound to both actions (only possible from old data). */
    function bindingsConflict(left, right) {
      return left.some((a) => right.some((b) => sameBinding(a, b)))
    }

    /** Text fields keep their keys: a bound key must never start a recording while typing. */
    function isTypingTarget(target) {
      if (!(target instanceof Element)) return false
      if (target instanceof HTMLElement && target.isContentEditable) return true
      return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
    }

    // ───────────────────── microphone capture ─────────────────────
    // Port of the shipped voice-input flow: canonical 16 kHz mono PCM16 WAV on
    // stop, so the host-side speech service accepts it without re-encoding.
    class RecordingError extends Error {
      constructor(kind) { super(kind); this.name = 'RecordingError'; this.kind = kind }
    }

    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    function audioBase64(bytes) {
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
      return btoa(text)
    }

    /**
     * One microphone acquisition with the same resampling path the host expects.
     * The stream belongs to this take only: preview() acquires it and release()
     * stops its tracks. An idle console must not hold a MediaStream — keeping
     * the model warm is the host's job (keepModelWarm + idleTimeoutMs: 0) and
     * needs no microphone at all.
     */
    class Recording {
      constructor(onDispose, deviceId = '') {
        this.onDispose = onDispose
        this.deviceId = deviceId
        this.samples = new Float32Array(256)
        this.chunks = []
        this.lifetime = new AbortController()
        this.disposal = undefined
      }

      async preview(onError) {
        const devices = navigator.mediaDevices
        if (!devices) throw new RecordingError('unavailable')
        let stream
        try {
          stream = await devices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }),
            },
            video: false,
          })
        } catch (error) {
          if (error instanceof DOMException) {
            if (error.name === 'NotAllowedError') throw new RecordingError('permission')
            if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new RecordingError('deviceMissing')
          }
          throw error
        }
        if (this.lifetime.signal.aborted) {
          stream.getTracks().forEach((track) => { track.stop() })
          throw new RecordingError('cancelled')
        }
        this.stream = stream
        try {
          this.context = new AudioContext()
          this.analyser = this.context.createAnalyser()
          this.analyser.fftSize = this.samples.length
          this.context.createMediaStreamSource(stream).connect(this.analyser)
          for (const track of stream.getTracks()) {
            track.addEventListener('ended', () => { this.interrupted(onError) }, { signal: this.lifetime.signal })
          }
        } catch (error) { await this.dispose(); throw error }
      }

      async start(onError) {
        if (typeof MediaRecorder === 'undefined') throw new RecordingError('unavailable')
        await this.preview(onError)
        if (this.lifetime.signal.aborted) throw new RecordingError('cancelled')
        try {
          this.recorder = new MediaRecorder(this.stream)
          this.recorder.ondataavailable = (event) => {
            if (!this.lifetime.signal.aborted && event.data.size > 0) this.chunks.push(event.data)
          }
          this.recorder.onerror = () => { this.interrupted(onError) }
          this.recorder.start()
        } catch (error) { await this.dispose(); throw error }
      }

      interrupted(onError) {
        if (this.lifetime.signal.aborted) return
        void this.dispose().catch(() => undefined)
        try { onError?.(new RecordingError('interrupted')) } catch { /* handler is a UI callback */ }
      }

      amplitude() {
        if (!this.analyser) return 0
        this.analyser.getFloatTimeDomainData(this.samples)
        let sum = 0
        for (const sample of this.samples) sum += sample * sample
        return Math.sqrt(sum / this.samples.length)
      }

      async stop(maxDurationSeconds) {
        const recorder = this.recorder
        const context = this.context
        if (!recorder || !context || recorder.state !== 'recording') {
          await this.dispose()
          throw new RecordingError('empty')
        }
        try {
          await new Promise((resolve, reject) => {
            recorder.onstop = () => { resolve() }
            recorder.onerror = () => { reject(new RecordingError('empty')) }
            recorder.stop()
          })
          this.lifetime.signal.throwIfAborted()
          const blob = new Blob(this.chunks, { type: recorder.mimeType })
          if (blob.size === 0) throw new RecordingError('empty')
          const decoded = await context.decodeAudioData(await blob.arrayBuffer())
          this.lifetime.signal.throwIfAborted()
          const frames = Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16000))
          const offline = new OfflineAudioContext(1, frames, 16000)
          const source = offline.createBufferSource()
          source.buffer = decoded
          source.connect(offline.destination)
          source.start()
          const resampled = await offline.startRendering()
          this.lifetime.signal.throwIfAborted()
          return encodeWave(resampled.getChannelData(0))
        } finally { await this.dispose() }
      }

      dispose() {
        if (!this.disposal) this.disposal = this.release().catch(() => undefined)
        return this.disposal
      }

      async release() {
        this.lifetime.abort(new RecordingError('cancelled'))
        if (this.recorder?.state === 'recording') this.recorder.stop()
        this.stream?.getTracks().forEach((track) => { track.stop() })
        this.stream = undefined
        const context = this.context
        this.context = undefined
        this.analyser = undefined
        this.chunks = []
        try { if (context && context.state !== 'closed') await context.close() } finally { this.onDispose() }
      }
    }

    /** Unwrap the Remote envelope the speech namespace returns. */
    async function unwrap(promise) {
      const result = await promise
      if (result && typeof result === 'object' && 'ok' in result) {
        if (!result.ok) throw result.error ?? new Error('speech remote call failed')
        return result.value
      }
      return result
    }

    /** Readable text for an unknown failure. */
    function errorText(error) {
      if (error instanceof Error) return error.message
      if (error && typeof error === 'object' && 'message' in error) return String(error.message)
      return String(error)
    }

    /** Fetch one plugin route as JSON, same-origin, never cached. */
    async function fetchJson(path, init) {
      const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await response.json()
    }

    /** Fetch one plugin route as bytes. */
    async function fetchBytes(path) {
      const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return new Uint8Array(await response.arrayBuffer())
    }

    // ───────────────────── small helpers ─────────────────────
    const TONE = {
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      accent: 'var(--dsw-alias-brand-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
    }

    const ACTIVE_PREPARATION = ['downloading', 'checking', 'loading', 'waking', 'cancelling']

    function phaseTone(phase) {
      if (phase === 'ready' || phase === 'standby') return 'success'
      if (ACTIVE_PREPARATION.includes(phase)) return 'warn'
      if (phase === 'failed') return 'error'
      return 'muted'
    }

    function megabytes(bytes) {
      return (bytes / 1024 / 1024).toFixed(1)
    }

    function formatSeconds(value) {
      return Number.isFinite(value) ? value.toFixed(2) : '0.00'
    }

    function languageLabel(say, code) {
      const known = ['auto', 'zh', 'yue', 'en', 'ja', 'ko']
      return known.includes(code) ? say(`language.${code}`) : code
    }

    /** Region name for a conversion variant, never the raw s2xx code. */
    function regionLabel(say, variant) {
      const key = REGION_LABELS[variant]
      return key ? say(key) : variant
    }

    // ───────────────────── styles (theme tokens only) ─────────────────────
    const STYLE_ID = 'dsh-stt-hant-styles'
    const CSS = `
      /* Calm developer-tool surface: hairline cards, 4/8 spacing rhythm, one
         primary action per section, host theme tokens only. */
      .stt-root { flex: 1 1 auto; height: 100%; min-height: 0; box-sizing: border-box;
        display: flex; flex-direction: column; align-items: center;
        padding: 0 clamp(20px, 3.5vw, 40px); color: var(--dsw-alias-label-primary); font: inherit; }
      .stt-scroll { flex: 1 1 auto; min-height: 0; width: 100%; overflow-x: hidden; overflow-y: auto;
        padding: calc(30px + var(--dsh-frame-top-clearance, 0px)) 0 64px; scrollbar-gutter: stable; }
      .stt-column { width: 100%; max-width: 880px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }

      .stt-head { display: flex; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
      .stt-head-text { min-width: 0; }
      .stt-head-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .stt-title { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 650; letter-spacing: -.01em; }
      .stt-sub { margin: 4px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }

      .stt-card { display: flex; flex-direction: column; gap: 16px; padding: 20px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        border-radius: var(--dsw-radius-lg, 16px); background: var(--dsw-alias-bg-layer-1);
        scroll-margin-top: 20px; }
      .stt-card-head { display: flex; flex-direction: column; gap: 4px; }
      .stt-card-title { margin: 0; font-size: 11px; line-height: 1.4; font-weight: 650;
        letter-spacing: .12em; text-transform: uppercase; color: var(--dsw-alias-label-secondary); }
      .stt-card-hint { font-size: 12px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }

      .stt-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .stt-grow { flex: 1 1 auto; min-width: 0; }

      /* Controls */
      .stt-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center;
        gap: 6px; height: 32px; padding: 0 12px; border-radius: 10px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: transparent; color: var(--dsw-alias-label-primary); font: inherit;
        font-size: 12.5px; font-weight: 550; line-height: 1; white-space: nowrap; cursor: pointer;
        transition: background .14s ease, border-color .14s ease, color .14s ease,
          opacity .14s ease, transform .06s ease; }
      .stt-btn:active:not(:disabled) { transform: translateY(.5px); }
      .stt-btn:disabled { opacity: .42; cursor: not-allowed; }
      .stt-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .stt-btn[data-primary='true'] { border-color: transparent;
        background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
        color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base)); }
      .stt-btn[data-active='true'] { border-color: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
      .stt-btn[data-big='true'] { height: 46px; padding: 0 24px; font-size: 14px;
        border-radius: var(--dsw-radius-md, 12px); }
      .stt-btn[data-small='true'] { height: 24px; padding: 0 9px; font-size: 11.5px;
        border-radius: 8px; font-weight: 500; }
      @media (hover: hover) {
        .stt-btn:hover:not(:disabled) {
          background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
        .stt-btn[data-primary='true']:hover:not(:disabled) {
          background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); }
      }
      .stt-icon { width: 15px; height: 15px; display: block; flex: 0 0 auto; }

      /* Composer chip: a constant label and one 14 px state glyph. Every state
         keeps the same label and the same glyph box, so a recording that moves
         through idle → recording → recognizing → inserted never resizes the
         composer row. Activity lives in the glyph, never in a second status
         line. */
      .stt-voice { appearance: none; display: inline-flex; align-items: center; gap: 6px;
        height: 24px; padding: 0 8px 0 6px; border: 0; border-radius: 8px;
        background: transparent; color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 11.5px; font-weight: 500; line-height: 1;
        white-space: nowrap; cursor: pointer; flex: 0 0 auto;
        transition: background .14s ease, color .14s ease; }
      .stt-voice:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      @media (hover: hover) {
        .stt-voice:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
          color: var(--dsw-alias-label-primary); }
      }
      .stt-voice[data-state='recording'] .stt-voice-glyph,
      .stt-voice[data-state='error'] .stt-voice-glyph { color: var(--dsw-alias-state-error-primary); }
      .stt-voice-glyph { width: 14px; height: 14px; display: inline-flex;
        align-items: center; justify-content: center; flex: 0 0 auto; }
      .stt-voice-glyph svg { display: block; width: 14px; height: 14px; }
      .stt-voice-label { line-height: 1; }
      .stt-voice-spinner { width: 11px; height: 11px; box-sizing: border-box;
        border-radius: 999px; border: 1.6px solid color-mix(in srgb, currentColor 28%, transparent);
        border-top-color: currentColor; animation: stt-voice-spin .9s linear infinite; }
      @keyframes stt-voice-spin { to { transform: rotate(360deg); } }
      .stt-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0;
        margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

      .stt-select { height: 32px; padding: 0 10px; border-radius: 10px; min-width: 0;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
        font: inherit; font-size: 12.5px; }
      .stt-select:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .stt-input { width: 100%; box-sizing: border-box; min-height: 84px; resize: vertical;
        padding: 10px 12px; border-radius: 10px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
        font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
        font-size: 11.5px; line-height: 1.6; }
      .stt-input:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }

      /* Status */
      .stt-pill { display: inline-flex; align-items: center; gap: 7px; height: 24px; padding: 0 10px;
        border: 0; border-radius: 999px; font-size: 11.5px; font-weight: 550; line-height: 1;
        color: var(--stt-tone, var(--dsw-alias-label-secondary));
        background: color-mix(in srgb, var(--stt-tone, var(--dsw-alias-label-secondary)) 12%, transparent); }
      .stt-glyph { width: 13px; height: 13px; display: block; flex: 0 0 auto; }

      /* Recognizers */
      .stt-provider { display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
        padding: 12px 14px; border-radius: 12px; border: .5px solid transparent;
        background: var(--dsw-alias-bg-layer-2); }
      .stt-provider[data-active='true'] {
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-2)); }
      .stt-radio { width: 15px; height: 15px; margin: 0; flex: 0 0 auto;
        accent-color: var(--dsw-alias-brand-primary); }
      .stt-radio:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .stt-provider-name { font-size: 13.5px; font-weight: 550; line-height: 1.4; }
      .stt-provider-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .stt-provider-meta { margin-top: 2px; font-size: 11.5px; line-height: 1.4;
        color: var(--dsw-alias-label-secondary); }
      .stt-provider-side { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .stt-detail { flex: 1 1 100%; display: flex; flex-direction: column; gap: 8px; }
      .stt-progress { height: 4px; border-radius: 999px; overflow: hidden;
        background: color-mix(in srgb, var(--dsw-alias-label-secondary) 16%, transparent); }
      .stt-progress > span { display: block; height: 100%; border-radius: 999px;
        background: var(--dsw-alias-brand-primary); transition: width .2s ease; }

      /* Copy */
      .stt-note { margin: 0; font-size: 12px; line-height: 1.65;
        color: var(--dsw-alias-label-secondary); }
      .stt-note[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
      .stt-note[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
      .stt-note[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
      .stt-notice { position: sticky; top: 8px; z-index: 2; margin: 0; padding: 10px 12px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        border-radius: 12px; background: var(--dsw-alias-bg-layer-1);
        font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary);
        box-shadow: 0 8px 24px color-mix(in srgb, var(--dsw-alias-bg-base) 45%, transparent); }
      .stt-notice[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
      .stt-notice[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
      .stt-notice[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
      .stt-callout { display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
        padding: 12px 14px; border-radius: 12px;
        border: .5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, transparent);
        font-size: 12.5px; line-height: 1.6; }
      .stt-code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
        font-size: 11.5px; line-height: 1.5; padding: 3px 8px; border-radius: 7px;
        background: var(--dsw-alias-bg-layer-2);
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); }

      /* Recording + results */
      .stt-wave { display: block; width: 100%; height: 44px; color: var(--dsw-alias-brand-primary); }
      .stt-audio { width: 100%; height: 34px; }
      .stt-results { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: 12px; align-items: start; }
      .stt-result { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        border-radius: 12px; background: var(--dsw-alias-bg-layer-2); }
      .stt-result[data-accent='true'] {
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, transparent); }
      .stt-result-head { display: flex; align-items: center; gap: 8px; min-height: 24px; }
      .stt-result-label { font-size: 10.5px; font-weight: 650; letter-spacing: .1em;
        text-transform: uppercase; color: var(--dsw-alias-label-secondary); }
      .stt-result-head .stt-btn { margin-left: auto; }
      .stt-result-text { font-size: 15px; line-height: 1.75; white-space: pre-wrap;
        word-break: break-word; min-height: 26px; }
      .stt-result-text[data-empty='true'] { color: var(--dsw-alias-label-secondary); }

      /* Keys: each bound key is one chip, the remove button sits inside it. */
      .stt-binding-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .stt-chip { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 2px 4px 2px 8px;
        border-radius: 8px; border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-2); }
      .stt-chip .stt-code { border: 0; background: transparent; padding: 0;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .stt-chip-x { width: 20px; height: 20px; flex: 0 0 auto; display: inline-flex; align-items: center;
        justify-content: center; padding: 0; border: 0; border-radius: 6px;
        background: transparent; color: var(--dsw-alias-text-3); font: inherit;
        font-size: 13px; line-height: 1; cursor: pointer;
        transition: color .14s ease, background .14s ease; }
      .stt-chip-x:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
      @media (hover: hover) {
        .stt-chip-x:hover { color: var(--dsw-alias-state-error-primary);
          background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); }
      }
      .stt-binding-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .stt-binding-label { min-width: 120px; font-size: 13px; font-weight: 550; }
      .stt-listening { padding: 11px 14px; border-radius: 12px; font-size: 12.5px; line-height: 1.6;
        border: .5px dashed var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }
      .stt-log { display: flex; flex-direction: column; gap: 2px; max-height: 168px; overflow: auto; }
      .stt-log-row { display: flex; align-items: center; gap: 12px; padding: 3px 0;
        font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
        font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
      .stt-log-row[data-match='true'] { color: var(--dsw-alias-state-success-primary); }
      .stt-log-row[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
      .stt-time { min-width: 82px; opacity: .75; }
      .stt-toggle { display: inline-flex; align-items: center; gap: 8px; height: 26px;
        font-size: 12.5px; cursor: pointer; user-select: none; }
      .stt-toggle input { width: 15px; height: 15px; margin: 0; accent-color: var(--dsw-alias-brand-primary); }
      .stt-toggle input:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }

      /* The Voice input row in the sidebar's More menu. */
      .stt-more-row { display: flex; align-items: center; gap: 9px; width: 100%;
        min-height: 34px; padding: 7px 10px; border: 0; border-radius: 8px;
        background: transparent; color: var(--dsw-alias-label-primary);
        font: inherit; font-size: 13px; line-height: 1.4; text-align: left; cursor: pointer; }
      .stt-more-row:hover { background: var(--dsw-alias-bg-layer-2); }
      .stt-more-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
      .stt-more-row-icon { display: inline-grid; place-items: center; flex: none; width: 16px; height: 16px;
        color: var(--dsw-alias-label-secondary); }
      .stt-more-row:hover .stt-more-row-icon { color: var(--dsw-alias-label-primary); }
      .stt-more-row-label { min-width: 0; }

      /* Areas: three tabs, one visible panel at a time. */
      .stt-tabs { display: flex; gap: 4px; padding: 4px; border-radius: 12px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-2); }
      .stt-tab { flex: 1 1 0; height: 32px; padding: 0 10px; border: 0; border-radius: 9px;
        background: transparent; color: var(--dsw-alias-label-secondary); font: inherit;
        font-size: 12.5px; font-weight: 600; line-height: 1; cursor: pointer;
        transition: background .14s ease, color .14s ease; }
      .stt-tab[aria-selected='true'] { background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-bg-base) 25%, transparent); }
      .stt-tab:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      @media (hover: hover) {
        .stt-tab:hover:not([aria-selected='true']) { color: var(--dsw-alias-label-primary); }
      }

      /* The chain at a glance; each item jumps to the area that owns it. */
      .stt-summary { display: flex; align-items: center; gap: 6px 10px; flex-wrap: wrap;
        padding: 8px 10px; border-radius: 12px;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: var(--dsw-alias-bg-layer-1); }
      .stt-summary-path { display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
        flex: 1 1 auto; min-width: 0; }
      .stt-summary-hop { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
      .stt-summary-node { display: inline-flex; align-items: center; gap: 7px;
        min-width: 0; max-width: 100%; padding: 4px 8px; border: 0; border-radius: 8px;
        background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }
      .stt-summary-node:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
      @media (hover: hover) {
        .stt-summary-node:hover { background: var(--dsw-alias-bg-layer-2); }
      }
      .stt-summary-label { font-size: 10.5px; font-weight: 650; letter-spacing: .08em;
        text-transform: uppercase; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .stt-summary-node .stt-code { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .stt-summary-value { font-size: 11.5px; color: var(--dsw-alias-label-primary); white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis; }
      .stt-summary-value[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
      .stt-summary-arrow { font-size: 12px; color: var(--dsw-alias-text-3); }

      .stt-panel { display: flex; flex-direction: column; gap: 20px; }
      .stt-panel[hidden] { display: none; }

      /* Settings rows: one label, one control, one short explanation. The first
         row after a card heading starts flush, so the heading reads as part
         of the same block. */
      .stt-setting { display: flex; align-items: flex-start; gap: 12px 20px; flex-wrap: wrap;
        padding: 14px 0; border-bottom: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); }
      .stt-setting:last-child { border-bottom: none; padding-bottom: 0; }
      .stt-card-head + .stt-setting { padding-top: 0; }
      .stt-setting-label { flex: 0 0 auto; min-width: 88px; padding-top: 9px;
        font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .stt-setting-body { flex: 1 1 260px; min-width: 0; display: flex; flex-direction: column; gap: 8px; }

      /* Region and the two key properties: plain names, one checked option. */
      .stt-segment { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
      .stt-segment-option { display: flex; flex-direction: column; gap: 3px; padding: 9px 11px;
        min-height: 36px; box-sizing: border-box; border-radius: 10px; text-align: left; font: inherit; cursor: pointer;
        border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        background: transparent; color: var(--dsw-alias-label-primary); }
      .stt-segment-option[aria-checked='true'] {
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }
      .stt-segment-option:disabled { opacity: .5; cursor: not-allowed; }
      .stt-segment-option:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      @media (hover: hover) {
        .stt-segment-option:hover:not(:disabled):not([aria-checked='true']) {
          background: var(--dsw-alias-bg-layer-2); }
      }
      .stt-segment-title { font-size: 12.5px; font-weight: 600; line-height: 1.4; }
      .stt-segment-note { font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }

      /* Folded details: long explanations stay one click away. */
      .stt-details { padding: 12px 14px;
        border: .5px dashed var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
        border-radius: 12px; background: transparent; }
      .stt-details > summary { cursor: pointer; list-style: none;
        font-size: 11px; font-weight: 650; letter-spacing: .12em; text-transform: uppercase;
        color: var(--dsw-alias-label-secondary); }
      .stt-details > summary::-webkit-details-marker { display: none; }
      .stt-details > summary::before { content: '▸ '; }
      .stt-details[open] > summary::before { content: '▾ '; }
      .stt-details > summary:focus-visible { outline: 2px solid var(--dsw-focus-ring-color,
        var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .stt-details-body { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; }

      .stt-fatal { padding: 24px; font-size: 12.5px; line-height: 1.7;
        color: var(--dsw-alias-state-error-primary); }
      .stt-fatal pre { margin: 10px 0 0; white-space: pre-wrap;
        font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
        opacity: .8; }
      @media (prefers-reduced-motion: reduce) {
        .stt-btn, .stt-voice, .stt-progress > span { transition: none; }
        .stt-voice-spinner { animation: none; }
      }
    `

    /** Mount the stylesheet once; unmounting the panel removes it. */
    function Styles() {
      return h('style', { 'data-dsh-stt-hant': STYLE_ID }, CSS)
    }

    // ───────────────────── icons ─────────────────────
    /**
     * Sidebar glyph: two strokes of the same word — the simplified 语 and the
     * traditional 語 — which is the conversion this bundle performs.
     */
    function PanelIcon({ size, active }) {
      const edge = typeof size === 'number' ? size : 20
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
        style: { display: 'block', color: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor' },
      },
        h('rect', {
          x: 9, y: 3, width: 6, height: 11, rx: 3,
          stroke: 'currentColor', strokeWidth: 1.7,
        }),
        h('path', {
          d: 'M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
        }),
      )
    }

    /**
     * The Voice input row inside the sidebar's More menu. The shell's menu only
     * walks `button[role="menuitem"]` rows, and opening the panel has to go
     * through the layout service because the panel is not in the sidebar list
     * while this placement is active.
     */
    function SidebarMoreEntry(props) {
      const open = () => {
        try { if (typeof props?.onDismiss === 'function') props.onDismiss() } catch { /* menu already closed */ }
        try { openSpeechPanel() } catch { /* layout service may be unavailable */ }
      }
      return h(React.Fragment, null,
        h(Styles),
        h('button', {
          type: 'button', role: 'menuitem', className: 'stt-more-row', onClick: open,
        },
          h('span', { className: 'stt-more-row-icon', 'aria-hidden': 'true' }, h(PanelIcon, { size: 16 })),
          h('span', { className: 'stt-more-row-label' }, localizedText(props?.t, 'panel.title')),
        ),
      )
    }

    function MicIcon({ size, filled = false }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' },
      },
        h('path', {
          d: 'M12 15.5a3.75 3.75 0 0 0 3.75-3.75V6a3.75 3.75 0 1 0-7.5 0v5.75A3.75 3.75 0 0 0 12 15.5Z',
          fill: filled ? 'currentColor' : 'none',
          stroke: filled ? 'none' : 'currentColor', strokeWidth: filled ? undefined : 1.7,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M5.75 11.75a6.25 6.25 0 0 0 12.5 0M12 18v3', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
      )
    }

    function RefreshIcon({ size = 15 }) {
      return h('svg', { className: 'stt-icon', width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v4.5h-4.5', stroke: 'currentColor',
          strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function CopyIcon({ size = 13 }) {
      return h('svg', { className: 'stt-icon', width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.7 }),
        h('path', { d: 'M5.5 15V6.5A1.5 1.5 0 0 1 7 5h8.5', stroke: 'currentColor',
          strokeWidth: 1.7, strokeLinecap: 'round' }))
    }

    function StopIcon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 8, y: 8, width: 8, height: 8, rx: 1.6, fill: 'currentColor' }))
    }

    // ───────────────────── presentation pieces ─────────────────────
    function StatusGlyph({ tone }) {
      const color = 'currentColor'
      if (tone === 'success') {
        return h('svg', { className: 'stt-glyph', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.2, fill: 'none', stroke: color, strokeWidth: 1.5 }),
          h('path', { d: 'M5.2 8.2 7.2 10l3.6-4', fill: 'none', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
      }
      if (tone === 'error') {
        return h('svg', { className: 'stt-glyph', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.2, fill: 'none', stroke: color, strokeWidth: 1.5 }),
          h('path', { d: 'M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4', fill: 'none', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round' }))
      }
      if (tone === 'warn') {
        return h('svg', { className: 'stt-glyph', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.2, fill: 'none', stroke: color, strokeWidth: 1.5 }),
          h('path', { d: 'M8 4.7v3.9M8 11.1v.2', fill: 'none', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round' }))
      }
      return h('svg', { className: 'stt-glyph', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.2, fill: 'none', stroke: color, strokeWidth: 1.5 }),
        h('circle', { cx: 8, cy: 8, r: 2, fill: color }))
    }

    function StatusPill({ tone, children, hint }) {
      return h('span', {
        className: 'stt-pill',
        style: { '--stt-tone': TONE[tone] ?? TONE.muted },
        title: hint,
        'aria-label': hint,
      }, h(StatusGlyph, { tone }), children)
    }

    function PhaseBadge({ say, phase }) {
      return h(StatusPill, { tone: phaseTone(phase) }, phaseLabel(say, phase))
    }

    function ProgressBar({ percent, label }) {
      if (percent === null || percent === undefined) return null
      return h('div', {
        className: 'stt-progress', role: 'progressbar', 'aria-label': label,
        'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(percent),
      },
        h('span', { style: { width: `${Math.max(0, Math.min(100, percent))}%` } }))
    }

    /** Live microphone bars; geometry is written directly, never through state. */
    function Waveform({ recording, label }) {
      const ref = useRef(null)
      useEffect(() => {
        const svg = ref.current
        if (!svg) return undefined
        const bars = Array.from(svg.querySelectorAll('line')).reverse().map((element) => ({ element, level: 0 }))
        let frame = 0
        let previous = -Infinity
        const draw = (now) => {
          if (now - previous >= 50) {
            previous = now
            let next = recording?.amplitude() ?? 0
            for (const bar of bars) {
              const carried = bar.level
              bar.level = next
              next = carried
              const height = 1 + Math.min(1, bar.level * 5) * 17
              bar.element.setAttribute('y1', String(20 - height))
              bar.element.setAttribute('y2', String(20 + height))
            }
          }
          frame = window.requestAnimationFrame(draw)
        }
        frame = window.requestAnimationFrame(draw)
        return () => { window.cancelAnimationFrame(frame) }
      }, [recording])
      return h('svg', {
        ref, viewBox: '0 0 640 40', preserveAspectRatio: 'none', role: 'img', 'aria-label': label, className: 'stt-wave',
      }, Array.from({ length: 80 }, (_, index) => h('line', {
        key: index, x1: index * 8 + 4, x2: index * 8 + 4, y1: 19, y2: 21,
        stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', opacity: 0.25 + index / 120,
      })))
    }

    /** One titled result pane with its own copy control. */
    function ResultPane({ say, label, text, accent, placeholder, copied, onCopy, live = false }) {
      const value = text || ''
      return h('div', { className: 'stt-result', 'data-accent': accent ? 'true' : 'false' },
        h('div', { className: 'stt-result-head' },
          h('span', { className: 'stt-result-label' }, label),
          value
            ? h('button', {
              type: 'button', className: 'stt-btn', 'data-small': 'true',
              onClick: () => { onCopy(value) },
            }, h(CopyIcon, { size: 12 }), copied ? say('result.copied') : say('result.copy'))
            : null,
        ),
        h('div', {
          className: 'stt-result-text', 'data-empty': value ? 'false' : 'true',
          role: live ? 'status' : undefined, 'aria-live': live ? 'polite' : undefined,
        }, value || placeholder),
      )
    }

    /**
     * The composer's single state channel. It is the only part of the chip that
     * changes while a recording moves through its phases: a microphone at rest,
     * a filled red microphone while recording, a spinner while recognizing, a
     * check when the text landed, and an alert on failure. Shape carries the
     * state as well as colour, so it never depends on a red/green palette.
     */
    function VoiceGlyph({ view }) {
      if (view === 'working') return h('span', { className: 'stt-voice-spinner' })
      if (view === 'done') {
        return h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('path', {
            d: 'M3 8.4 6.4 11.7 13 4.5', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          }))
      }
      if (view === 'error') {
        return h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('path', {
            d: 'M8 1.8 14.4 13H1.6L8 1.8Z', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.5, strokeLinejoin: 'round',
          }),
          h('path', {
            d: 'M8 5.8v3.4M8 11.2v.2', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.6, strokeLinecap: 'round',
          }))
      }
      return h(MicIcon, { size: 14, filled: view === 'recording' })
    }

    /**
     * Compact composer control. One fixed label — “Voice input” — and one
     * 14 px glyph: activity changes only the glyph, so the composer row never
     * changes width and the chip never shows a second, competing status. The
     * input device and the recording key live in the tooltip and in the
     * console; the remote microphone's transport state stays in the console.
     */
    function RemoteVoiceControl({ t, inputActions }) {
      const say = useCallback((key, params) => {
        let text
        try { text = t?.(key, params) } catch { text = undefined }
        if (typeof text !== 'string' || text === key) text = interpolate(zh[key] ?? key, params)
        return text
      }, [t])
      const [remote, setRemote] = useState({
        status: remoteMicRuntime.status,
        notice: remoteMicRuntime.notice,
        noticeTone: remoteMicRuntime.noticeTone,
      })
      useEffect(() => {
        const unsubscribe = subscribeRemoteMicRuntime(() => {
          setRemote({
            status: remoteMicRuntime.status,
            notice: remoteMicRuntime.notice,
            noticeTone: remoteMicRuntime.noticeTone,
          })
        })
        return unsubscribe
      }, [])
      useEffect(() => {
        remoteMicRuntime.insertion = inputActions ?? null
        return () => { if (remoteMicRuntime.insertion === inputActions) remoteMicRuntime.insertion = null }
      }, [inputActions])
      const [mic, setMic] = useState(() => micSession.snapshot())
      useEffect(() => {
        const sync = () => setMic(micSession.snapshot())
        const unsubscribe = micSession.subscribe(sync)
        sync()
        return unsubscribe
      }, [])
      const [keys, setKeys] = useState(() => recordingKeys.snapshot())
      useEffect(() => {
        const sync = () => setKeys(recordingKeys.snapshot())
        const unsubscribe = recordingKeys.subscribe(sync)
        sync()
        return unsubscribe
      }, [])
      const micPhase = mic.phase
      const remotePhase = remote.status?.phase ?? 'idle'
      // One voice, one state: whichever microphone is capturing, the composer
      // reports the same activity. A remote that is merely reconnecting never
      // turns the chip red — that is not this control's failure.
      const recording = micPhase === 'recording' || remotePhase === 'recording'
      const working = micPhase === 'requesting' || micPhase === 'transcribing'
      // The local recording wins over a remote notice that is still fading out:
      // a new, healthy take must not inherit the previous failure's alert.
      const view = recording ? 'recording'
        : micPhase === 'error' ? 'error'
          : working ? 'working'
            : micPhase === 'feedback' ? 'done'
              : remote.noticeTone === 'error' ? 'error'
                : 'idle'

      // The tooltip names the microphone the next press will actually use. While
      // the remote is armed that is the remote — naming the system device here
      // is what made a working remote look like a fallback to the default mic.
      const deviceLabel = useMicrophoneLabel() || say('mic.default')
      const remoteLabel = remote.status?.device || remote.status?.binding?.name || say('remoteMic.title')
      // Every bound trigger, so the tooltip shows both the keyboard key and the
      // remote's button when the user bound one of each.
      const keyLabels = [...(keys.toggle.length > 0 ? keys.toggle : keys.stop), ...keys.remote]
        .map((binding) => binding.label)
      const keyText = keyLabels.length > 0 ? keyLabels.join(' / ') : say('remoteVoice.noKey')
      const armed = remoteMicOwnsKey()
      const source = armed || remotePhase === 'recording' ? remoteLabel : deviceLabel
      // Evidence for the take the user just spoke, not a prediction.
      const last = captureSource.last
      const lastLabel = last === null
        ? '—'
        : last.kind === 'remote'
          ? (last.label || remoteLabel)
          : (last.label || deviceLabel)
      const failure = micPhase === 'error' ? mic.error : remote.notice
      const title = view === 'recording'
        ? say('remoteVoice.tipRecording', { device: source })
        : view === 'working'
          ? say('remoteVoice.tipWorking')
          : view === 'done'
            ? say('remoteVoice.tipDone')
            : view === 'error'
              ? say('remoteVoice.tipError', { message: failure || say('error.unknown') })
              : say('remoteVoice.tip', { device: source, key: keyText, last: lastLabel })
      // The long notices still reach assistive tech even though the visible
      // chip stays quiet; sighted users get the same text in the tooltip.
      const live = micPhase === 'error' ? mic.error : (remote.notice ?? '')
      // The composer lives outside the console panel, so it carries its own copy
      // of the stylesheet; two copies are inert and keep both surfaces styled.
      return h(React.Fragment, null,
        h(Styles),
        h('button', {
          type: 'button',
          className: 'stt-voice',
          'data-state': view,
          title,
          'aria-label': title,
          onClick: () => { openSpeechPanel() },
        },
          h('span', { className: 'stt-voice-glyph', 'aria-hidden': 'true' }, h(VoiceGlyph, { view })),
          h('span', { className: 'stt-voice-label' }, say('remoteVoice.label')),
        ),
        // Outside the button: a live region inside an interactive control is
        // flattened by the accessibility tree, so the notice would go unheard.
        live === '' ? null : h('span', {
          className: 'stt-visually-hidden', role: 'status', 'aria-live': 'polite',
        }, live),
      )
    }

    // ───────────────────── the console ─────────────────────
    function Panel({ t }) {
      const say = useCallback((key, params) => {
        let text
        try { text = t?.(key, params) } catch { text = undefined }
        if (typeof text !== 'string' || text === key) text = interpolate(zh[key] ?? key, params)
        return text
      }, [t])

      /**
       * The four areas, in tab order: features, devices, settings, and the
       * key-test probe. The first three are the setup; the probe is an activity
       * ("press every button and see which ones we hear"), so it is not a
       * setting and does not belong inside any of them.
       */
      const TAB_ORDER = ['use', 'devices', 'settings', 'probe']
      /**
       * Which area is open. The choice is remembered so reopening the console
       * lands where the user left it. The earlier drafts also had an "advanced"
       * tab; most of what it held (the remote microphone and its keys) now lives
       * under devices.
       */
      const [tab, setTab] = useState(() => {
        const saved = store.read(STORAGE.tab, '')
        const initial = TAB_ORDER.includes(saved) ? saved : saved === 'advanced' ? 'devices' : 'use'
        // The probe listens only while its own area is the open one, and the
        // remembered choice may well be it.
        keyProbe.setActive(initial === 'probe')
        return initial
      })

      // ── speech service ──
      const [speech, setSpeech] = useState(speechNamespace)
      useEffect(() => subscribeSpeech(() => { setSpeech(speechNamespace) }), [])
      const [catalog, setCatalog] = useState(null)
      const [status, setStatus] = useState(speechNamespace ? 'connecting' : 'missing')
      const [serviceError, setServiceError] = useState('')
      const catalogRef = useRef(null)

      const applyCatalog = useCallback((next) => {
        catalogRef.current = next
        setCatalog(next)
        setStatus('ready')
        setServiceError('')
      }, [])

      const refresh = useCallback(async () => {
        const namespace = speechNamespace
        if (!namespace) return undefined
        try {
          const next = await unwrap(namespace.catalog())
          applyCatalog(next)
          return next
        } catch (error) {
          setStatus((previous) => (previous === 'ready' ? 'ready' : 'error'))
          setServiceError(errorText(error))
          return undefined
        }
      }, [applyCatalog])

      // Poll the catalog: a test console does not need the streaming machinery,
      // and polling also keeps preparation progress alive while a model downloads.
      useEffect(() => {
        if (!speech) {
          setStatus('missing')
          setCatalog(null)
          catalogRef.current = null
          return undefined
        }
        setStatus((previous) => (previous === 'ready' ? 'ready' : 'connecting'))
        let stopped = false
        let timer = 0
        const tick = async () => {
          await refresh()
          if (stopped) return
          const current = catalogRef.current
          const busy = current?.providers?.some((provider) => ACTIVE_PREPARATION.includes(provider.preparation?.phase)) ?? false
          timer = window.setTimeout(tick, document.visibilityState === 'hidden' ? 8000 : busy ? 1200 : 4000)
        }
        void tick()
        return () => { stopped = true; window.clearTimeout(timer) }
      }, [refresh, speech])

      const providers = catalog?.providers ?? []
      const selectedId = catalog?.selection?.providerId ?? ''
      const selected = providers.find((provider) => provider.id === selectedId)
      const maxDuration = catalog?.maxDurationSeconds ?? 120
      const maxAudioBytes = catalog?.maxAudioBytes ?? 0
      const READY_PHASES = ['ready', 'standby', 'waking']
      const selectedReady = selected !== undefined && READY_PHASES.includes(selected.preparation?.phase ?? 'ready')

      // ── microphones ──
      const [devices, setDevices] = useState([])
      const [deviceId, setDeviceId] = useState(() => store.read(STORAGE.microphone, ''))
      const [micNote, setMicNote] = useState('')

      const refreshDevices = useCallback(async () => {
        try {
          const list = await navigator.mediaDevices.enumerateDevices()
          const inputs = list.filter((device) => device.kind === 'audioinput')
          rememberMicrophoneLabels(inputs, store.read(STORAGE.microphone, ''))
          setDevices(inputs)
          setMicNote('')
          try { window.dispatchEvent(new CustomEvent(MICROPHONE_EVENT)) } catch { /* ignore */ }
        } catch {
          setMicNote(say('mic.unavailable'))
        }
      }, [say])

      useEffect(() => { void refreshDevices() }, [refreshDevices])

      // Keep the "input device" line honest when a headset is plugged in or
      // removed while the console is open.
      useEffect(() => {
        const media = navigator.mediaDevices
        if (!media?.addEventListener) return undefined
        const refresh = () => { void refreshDevices() }
        media.addEventListener('devicechange', refresh)
        return () => media.removeEventListener('devicechange', refresh)
      }, [refreshDevices])

      const requestPermission = useCallback(async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          stream.getTracks().forEach((track) => { track.stop() })
          await refreshDevices()
          try { window.dispatchEvent(new CustomEvent(MICROPHONE_EVENT)) } catch { /* ignore */ }
        } catch (error) {
          const name = error instanceof DOMException ? error.name : ''
          setMicNote(name === 'NotAllowedError' ? say('mic.permissionDenied') : say('mic.unavailable'))
        }
      }, [refreshDevices, say])

      /** Remember the picker's choice and tell the composer control about it. */
      const selectMicrophone = useCallback((next) => {
        setDeviceId(next)
        store.write(STORAGE.microphone, next)
        try { window.dispatchEvent(new CustomEvent(MICROPHONE_EVENT)) } catch { /* ignore */ }
      }, [])

      // ── recording + transcription ──
      const [phase, setPhase] = useState('idle') // idle | requesting | recording | transcribing | done | error
      const [message, setMessage] = useState('')
      const [messageTone, setMessageTone] = useState('info')
      const [elapsed, setElapsed] = useState(0)
      const [hantText, setHantText] = useState('')
      const [rawText, setRawText] = useState('')
      const [timing, setTiming] = useState(null)
      const [copied, setCopied] = useState('')
      const [audioUrl, setAudioUrl] = useState('')
      // Test injection: a short countdown so the user can switch to the window
      // the text should land in before anything is typed.
      const [injectCountdown, setInjectCountdown] = useState(0)
      const [injectNotice, setInjectNotice] = useState('')
      const injectTimer = useRef(0)
      useEffect(() => () => { window.clearInterval(injectTimer.current) }, [])
      // Remote microphone: shared plugin-wide runtime (see the module-level
      // remoteMicRuntime above); the panel only subscribes and renders it.
      const [remoteMic, setRemoteMicState] = useState(remoteMicRuntime.status)
      const [remoteMicUnavailable, setRemoteMicUnavailableState] = useState(remoteMicRuntime.unavailable)
      const [remoteMicOn, setRemoteMicOn] = useState(() => store.read(STORAGE.remoteMic, '1') !== '0')
      const [remoteMicError, setRemoteMicError] = useState('')
      const [remoteDevices, setRemoteDevices] = useState(null)
      const [bindingBusy, setBindingBusy] = useState(false)
      const [bindingError, setBindingError] = useState('')
      const lastRemoteResult = useRef(remoteMicRuntime.result)
      useEffect(() => {
        if (remoteMic && typeof remoteMic.enabled === 'boolean' && remoteMic.enabled !== remoteMicOn) {
          setRemoteMicOn(remoteMic.enabled)
          store.write(STORAGE.remoteMic, remoteMic.enabled ? '1' : '0')
        }
      }, [remoteMic, remoteMicOn])

      // Which capture path gets a press. The two never run together — the
      // runtime above enforces that — so this is only which one stays armed.
      const [priority, setPriorityState] = useState(() => inputPriority.value)
      useEffect(() => {
        const sync = () => setPriorityState(inputPriority.value)
        const unsubscribe = inputPriority.subscribe(sync)
        sync()
        return unsubscribe
      }, [])

      useEffect(() => {
        const unsubscribe = subscribeRemoteMicRuntime(() => {
          setRemoteMicState(remoteMicRuntime.status)
          setRemoteMicUnavailableState(remoteMicRuntime.unavailable)
          const result = remoteMicRuntime.result
          if (result !== null && result !== lastRemoteResult.current) {
            lastRemoteResult.current = result
            if (audioUrlRef.current) window.URL.revokeObjectURL(audioUrlRef.current)
            const url = window.URL.createObjectURL(new Blob([result.bytes], { type: 'audio/wav' }))
            audioUrlRef.current = url
            setAudioUrl(url)
            setHantText(result.hant)
            setRawText(result.raw ?? '')
            setTiming({
              audio: result.audioSeconds,
              inference: result.inferenceSeconds,
              round: result.round,
              timings: result.timings ?? null,
            })
            setPhase('done')
            setMessage('')
          }
        })
        return unsubscribe
      }, [])

      const active = useRef(null)
      const generation = useRef(0)
      const ticker = useRef(0)
      const autoStop = useRef(0)
      const noticeTimer = useRef(0)
      const audioUrlRef = useRef('')

      const notice = useCallback((text, tone = 'info') => {
        window.clearTimeout(noticeTimer.current)
        setMessage(text)
        setMessageTone(tone)
        if (text && tone !== 'error') noticeTimer.current = window.setTimeout(() => setMessage(''), 4000)
      }, [])

      const releaseAudio = useCallback(() => {
        if (audioUrlRef.current) {
          window.URL.revokeObjectURL(audioUrlRef.current)
          audioUrlRef.current = ''
        }
        setAudioUrl('')
      }, [])

      const failText = useCallback((error) => {
        const kind = error?.kind
        return ['permission', 'unavailable', 'empty', 'cancelled', 'interrupted', 'deviceMissing'].includes(kind)
          ? say(`error.${kind}`)
          : `${say('error.unknown')} ${errorText(error)}`
      }, [say])

      const finish = useCallback(async () => {
        const run = active.current
        if (!run || run.phase !== 'recording') return
        run.phase = 'transcribing'
        const token = generation.current
        window.clearInterval(ticker.current)
        window.clearTimeout(autoStop.current)
        setPhase('transcribing')
        setMessage('')
        try {
          const bytes = await run.capture.stop(maxDuration)
          if (token !== generation.current) return
          if (maxAudioBytes > 0 && bytes.byteLength > maxAudioBytes) {
            setPhase('error')
            notice(say('record.tooLarge'), 'error')
            return
          }
          const encoded = audioBase64(bytes)
          const recognitionProviderId = run.providerId === 'sensevoice-hant' ? 'sensevoice-local' : run.providerId
          const started = performance.now()
          const transcript = await unwrap(run.speech.transcribe(
            { audioBase64: encoded, providerId: recognitionProviderId, language: run.language },
            run.abort.signal,
          ))
          // Step two: the settings-driven Simplified -> Traditional conversion.
          const converted = cleanTranscript(await convertTranscriptText(transcript.text))
          const roundSeconds = (performance.now() - started) / 1000
          if (token !== generation.current) return
          setHantText(converted)
          setRawText(cleanTranscript(transcript.text))
          setTiming({ audio: transcript.audioSeconds, inference: transcript.inferenceSeconds, round: roundSeconds })
          const url = window.URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
          if (audioUrlRef.current) window.URL.revokeObjectURL(audioUrlRef.current)
          audioUrlRef.current = url
          setAudioUrl(url)
          if (token !== generation.current) return
          setPhase('done')
          if (transcript.text === '') notice(say('error.empty'), 'warn')
        } catch (error) {
          if (token !== generation.current) return
          const message = failText(error)
          setPhase('error')
          notice(message, 'error')
          void fetchJson('/stt-hant/telemetry', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event: 'record-error', message, phase: run.phase, providerId: run.providerId, at: Date.now() }),
          }).catch(() => {})
        } finally {
          if (token === generation.current) active.current = undefined
        }
      }, [failText, maxAudioBytes, maxDuration, notice, say])

      const start = useCallback(async () => {
        if (!speech) return
        if (active.current) return
        const current = catalogRef.current
        const provider = current?.providers?.find((entry) => entry.id === current.selection?.providerId)
        if (!current || !provider) {
          notice(say('record.noProvider'), 'warn')
          return
        }
        if (!READY_PHASES.includes(provider.preparation?.phase ?? 'ready')) {
          notice(say('record.notReady'), 'warn')
          return
        }
        const token = ++generation.current
        const capture = new Recording(() => {}, deviceId)
        const run = {
          capture,
          speech,
          providerId: provider.id,
          language: current.selection?.language ?? 'auto',
          phase: 'requesting',
          abort: new AbortController(),
        }
        active.current = run
        window.clearInterval(ticker.current)
        window.clearTimeout(autoStop.current)
        releaseAudio()
        setHantText('')
        setRawText('')
        setTiming(null)
        setMessage('')
        setElapsed(0)
        setPhase('requesting')
        try {
          await capture.start((failure) => {
            if (token !== generation.current || active.current !== run) return
            active.current = undefined
            window.clearInterval(ticker.current)
            setPhase('error')
            notice(failText(failure), 'error')
          })
          if (token !== generation.current || active.current !== run) return
          run.phase = 'recording'
          setPhase('recording')
          const startedAt = performance.now()
          ticker.current = window.setInterval(() => { setElapsed((performance.now() - startedAt) / 1000) }, 250)
          autoStop.current = window.setTimeout(() => { void finish() }, Math.max(1, maxDuration) * 1000)
        } catch (error) {
          await capture.dispose()
          if (token !== generation.current) return
          active.current = undefined
          setPhase('error')
          notice(failText(error), 'error')
        }
      }, [deviceId, failText, finish, maxDuration, notice, releaseAudio, say, speech])

      const cancel = useCallback(() => {
        generation.current += 1
        window.clearInterval(ticker.current)
        window.clearTimeout(autoStop.current)
        const run = active.current
        active.current = undefined
        if (run) {
          run.abort.abort()
          void run.capture.dispose()
        }
        setPhase('idle')
        setElapsed(0)
        notice(say('error.cancelled'))
      }, [notice, say])

      useEffect(() => () => {
        generation.current += 1
        window.clearInterval(ticker.current)
        window.clearTimeout(autoStop.current)
        window.clearTimeout(noticeTimer.current)
        const run = active.current
        active.current = undefined
        if (run) {
          run.abort.abort()
          void run.capture.dispose()
        }
        if (audioUrlRef.current) window.URL.revokeObjectURL(audioUrlRef.current)
      }, [])

      // The test recorder keeps its own Escape-to-cancel; the global recording
      // key listener only owns the shared microphone session.
      useEffect(() => {
        if (phase !== 'recording' && phase !== 'requesting' && phase !== 'transcribing') return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          cancel()
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [cancel, phase])

      // ── provider + language actions ──
      const selectProvider = useCallback(async (providerId) => {
        if (!speech || providerId === selectedId) return
        try {
          await unwrap(speech.configure({ providerId }))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [notice, refresh, selectedId, speech])

      const selectLanguage = useCallback(async (language) => {
        if (!speech || language === catalog?.selection?.language) return
        try {
          await unwrap(speech.configure({ language }))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [catalog, notice, refresh, speech])

      const [sources, setSources] = useState({})

      const prepare = useCallback(async (providerId) => {
        if (!speech) return
        const source = sources[providerId] ?? ''
        try {
          await unwrap(speech.prepare(providerId, source === '' ? undefined : { downloadSource: source }))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [notice, refresh, sources, speech])

      const cancelPreparation = useCallback(async (providerId) => {
        if (!speech) return
        try {
          await unwrap(speech.cancelPreparation(providerId))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [notice, refresh, speech])

      // ── shared recording keys (keyboard or remote) ──
      const [keysState, setKeysState] = useState(() => recordingKeys.snapshot())
      useEffect(() => {
        const sync = () => setKeysState(recordingKeys.snapshot())
        const unsubscribe = recordingKeys.subscribe(sync)
        sync()
        return unsubscribe
      }, [])
      const [micState, setMicState] = useState(() => micSession.snapshot())
      useEffect(() => {
        const sync = () => setMicState(micSession.snapshot())
        const unsubscribe = micSession.subscribe(sync)
        sync()
        return unsubscribe
      }, [])
      // Global recording keys: the host helper sees the keyboard even when DSH
      // has no focus, so the console has to show and own that state too.
      const [globalState, setGlobalState] = useState(() => globalKeysRuntime.snapshot())
      useEffect(() => {
        const sync = () => setGlobalState(globalKeysRuntime.snapshot())
        const unsubscribe = subscribeGlobalKeys(sync)
        sync()
        return unsubscribe
      }, [])
      // Where finished transcripts go: the DSH draft or the focused window.
      const [outputState, setOutputState] = useState(() => outputMode.snapshot())
      useEffect(() => {
        const sync = () => setOutputState(outputMode.snapshot())
        const unsubscribe = outputMode.subscribe(sync)
        sync()
        return unsubscribe
      }, [])
      // The key-test area is a probe, not a setting: it only listens while its
      // own tab is open (see switchTab), and unmounting the console disarms it.
      const [probeState, setProbeState] = useState(() => keyProbe.snapshot())
      useEffect(() => {
        const sync = () => setProbeState(keyProbe.snapshot())
        const unsubscribe = keyProbe.subscribe(sync)
        sync()
        return () => {
          unsubscribe()
          keyProbe.setActive(false)
          // Drop the extra watched keys the probe added.
          scheduleGlobalBindingsSync()
        }
      }, [])      // Leaving the console while "press a key" is armed must not keep the next
      // keystroke captive for a card that is no longer visible.
      useEffect(() => () => {
        if (recordingKeys.learning !== null) recordingKeys.cancelLearning()
      }, [])
      // Each device card carries its own "press a key" button, so both cards
      // count as "inside" when a click elsewhere ends the learning state.
      const remoteCardRef = useRef(null)
      const systemCardRef = useRef(null)

      // The global listener owns the trigger. While the console is open this
      // only records the keys the page actually receives, which is how a media
      // key consumed by the OS shows up as "nothing arrived" instead of a guess.
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.repeat || recordingKeys.learning !== null) return
          if (isTypingTarget(event.target)) return
          // While the host helper owns the keyboard this page would only log a
          // duplicate of what the stream already reports.
          if (globalKeysOwnInput()) return
          if (recordingKeys.match(event) === null) recordingKeys.remember(event, false)
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [])

      // Binding must not latch forever: expire it, and let a click elsewhere drop it.
      useEffect(() => {
        if (keysState.learning === null) return undefined
        const timer = window.setTimeout(() => { recordingKeys.cancelLearning() }, 8000)
        const onPointerDown = (event) => {
          const inside = (ref) => {
            const card = ref.current
            return Boolean(card && event.target instanceof Node && card.contains(event.target))
          }
          if (inside(systemCardRef) || inside(remoteCardRef)) return
          recordingKeys.cancelLearning()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => {
          window.clearTimeout(timer)
          document.removeEventListener('pointerdown', onPointerDown, true)
        }
      }, [keysState.learning])

      const copy = useCallback(async (which, text) => {
        if (!text) return
        try {
          await navigator.clipboard.writeText(text)
          setCopied(which)
          window.setTimeout(() => { setCopied((current) => (current === which ? '' : current)) }, 1600)
        } catch {
          notice(say('result.copyFailed'), 'error')
        }
      }, [notice, say])

      // ── remote microphone: host routes + helper lifecycle ──
      const setRemoteMicEnabled = useCallback(async (enabled) => {
        setRemoteMicOn(enabled)
        store.write(STORAGE.remoteMic, enabled ? '1' : '0')
        try {
          const next = await fetchJson('/stt-hant/remote-mic/enabled', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled }),
          })
          publishRemoteMicStatus(next)
          setRemoteMicUnavailableState(false)
          setRemoteMicError('')
        } catch (error) {
          setRemoteMicError(errorText(error))
        }
      }, [])

      // "System microphone" is a promise that the remote will not capture: the
      // remote streams by itself the moment its button is pressed, so leaving
      // the helper armed would put the two microphones on the same words. The
      // host persists the stop, so the next boot does not arm it again.
      const pickInputPriority = useCallback((next) => {
        inputPriority.set(next)
        // Only a supported host has a helper to stop; elsewhere the status
        // route has nothing to say and the request would just surface an error.
        if (next === 'system' && remoteMic?.support === 'supported') void setRemoteMicEnabled(false)
      }, [setRemoteMicEnabled, remoteMic])

      // A helper left enabled by an earlier choice (or by another tab) is
      // stopped as soon as the panel can see it, so the stored choice is what
      // actually runs.
      useEffect(() => {
        if (priority !== 'system') return
        if (remoteMic?.enabled !== true) return
        void setRemoteMicEnabled(false)
      }, [priority, remoteMic, setRemoteMicEnabled])

      const scanDevices = useCallback(async () => {
        setBindingBusy(true)
        setBindingError('')
        try {
          const payload = await fetchJson('/stt-hant/remote/devices')
          setRemoteDevices(Array.isArray(payload?.devices) ? payload.devices : [])
        } catch (error) {
          setBindingError(errorText(error))
          setRemoteDevices([])
        } finally {
          setBindingBusy(false)
        }
      }, [])

      const bindDevice = useCallback(async (device) => {
        setBindingBusy(true)
        setBindingError('')
        try {
          const next = await fetchJson('/stt-hant/remote/bind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(device),
          })
          publishRemoteMicStatus(next)
          setRemoteDevices(null)
        } catch (error) {
          setBindingError(errorText(error))
        } finally {
          setBindingBusy(false)
        }
      }, [])

      // ── conversion settings (recognition -> text -> Traditional) ──
      const [convertSettings, setConvertSettings] = useState(null)
      const [glossaryDraft, setGlossaryDraft] = useState('{}')
      const [convertSaving, setConvertSaving] = useState(false)
      const [convertSaved, setConvertSaved] = useState(false)
      const [convertError, setConvertError] = useState('')
      useEffect(() => {
        let stopped = false
        let attempt = 0
        let timer = 0
        const load = async () => {
          try {
            const payload = await fetchJson('/stt-hant/convert-settings')
            if (stopped) return
            setConvertSettings(payload.settings ?? null)
            setGlossaryDraft(JSON.stringify(payload.settings?.glossary ?? {}, null, 2))
            setConvertError('')
          } catch (error) {
            if (stopped) return
            setConvertError(`${say('convert.error')}${errorText(error)}`)
            // The host half may still be mounting/reloading; keep trying briefly.
            attempt += 1
            if (attempt < 10) timer = window.setTimeout(load, 2_000)
          }
        }
        void load()
        return () => { stopped = true; window.clearTimeout(timer) }
      }, [say])
      const applyConvert = useCallback(async (patch) => {
        setConvertSaving(true)
        setConvertError('')
        try {
          const payload = await fetchJson('/stt-hant/convert-settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          setConvertSettings(payload.settings ?? null)
          if (patch.glossary !== undefined) setGlossaryDraft(JSON.stringify(payload.settings?.glossary ?? {}, null, 2))
          setConvertSaved(true)
          window.setTimeout(() => setConvertSaved(false), 1600)
        } catch (error) {
          setConvertError(`${say('convert.error')}${errorText(error)}`)
        } finally {
          setConvertSaving(false)
        }
      }, [say])
      const saveGlossary = useCallback(() => {
        try {
          const parsed = JSON.parse(glossaryDraft === '' ? '{}' : glossaryDraft)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('word list must be an object')
          void applyConvert({ glossary: parsed })
        } catch (error) {
          setConvertError(`${say('convert.error')}${errorText(error)}`)
        }
      }, [applyConvert, glossaryDraft, say])

      // ── sidebar entry placement ──
      const [placement, setPlacement] = useState(sidebarPlacement)
      const [placementSaving, setPlacementSaving] = useState(false)
      useEffect(() => subscribeSidebarPlacement(() => setPlacement(sidebarPlacement)), [])
      const changeSidebarPlacement = useCallback(async (next) => {
        if (next !== 'more' && next !== 'sidebar') return
        if (placementSaving || next === placement) return
        setPlacementSaving(true)
        try {
          const payload = await fetchJson('/stt-hant/ui-settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sidebarPlacement: next }),
          })
          const saved = normalizeSidebarPlacement(payload?.settings?.sidebarPlacement)
          if (sidebarPlacementController !== null && typeof sidebarPlacementController.set === 'function') {
            sidebarPlacementController.set(saved)
          } else {
            publishSidebarPlacement(saved)
          }
          notice(say('placement.saved'), 'success')
        } catch (error) {
          notice(`${say('placement.error')}${errorText(error)}`, 'error')
        } finally {
          setPlacementSaving(false)
        }
      }, [notice, placement, placementSaving, say])

      /**
       * The one switch for "I want Traditional Chinese". It turns the conversion
       * on or off and repoints DSH's built-in microphone to the matching
       * recognizer, but only while that microphone sits on one of the local
       * recognizers: a provider the user picked on purpose (a cloud one, say)
       * is left exactly as it was.
       */
      const setTraditional = useCallback(async (enabled) => {
        await applyConvert({ enabled })
        if (!speech) return
        let currentId = ''
        try {
          currentId = (await unwrap(speech.catalog()))?.selection?.providerId ?? ''
        } catch {
          return
        }
        if (!LOCAL_RECOGNIZERS.includes(currentId)) return
        const providerId = enabled ? 'sensevoice-hant' : 'sensevoice-local'
        if (providerId === currentId) return
        try {
          await unwrap(speech.configure({ providerId }))
          await refresh()
        } catch (error) {
          notice(errorText(error), 'error')
        }
      }, [applyConvert, notice, refresh, speech])

      const saveMapping = useCallback(async (usage, action) => {
        try {
          const mapping = { ...(remoteMic?.mapping ?? {}) }
          if (action === '') delete mapping[String(usage)]
          else mapping[String(usage)] = action
          const next = await fetchJson('/stt-hant/remote/mapping', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mapping }),
          })
          publishRemoteMicStatus(next)
        } catch (error) {
          setRemoteMicError(errorText(error))
        }
      }, [remoteMic?.mapping])

      const lastKeySeq = useRef(0)
      useEffect(() => {
        const keys = remoteMic?.keys ?? []
        const newest = keys.at(-1)
        if (!newest || newest.seq <= lastKeySeq.current) return
        lastKeySeq.current = newest.seq
        const action = remoteMic?.mapping?.[String(newest.usage)]
        if (!action || !newest.down) return
        if (action === 'panel') openSpeechPanel()
        if (action === 'last') {
          const text = remoteMicRuntime.result?.hant
          const insertion = remoteMicRuntime.insertion
          if (text && insertion) {
            try { insertion.insertText(text, insertion.captureInsertion()) } catch { /* draft disposed */ }
          }
        }
      }, [remoteMic])

      const warmModel = useCallback(async () => {
        try {
          const next = await fetchJson('/stt-hant/model/prepare', { method: 'POST' })
          publishRemoteMicStatus(next)
        } catch (error) {
          setRemoteMicError(errorText(error))
        }
      }, [])

      const unbindDevice = useCallback(async () => {
        setBindingBusy(true)
        setBindingError('')
        try {
          const next = await fetchJson('/stt-hant/remote/unbind', { method: 'POST' })
          publishRemoteMicStatus(next)
        } catch (error) {
          setBindingError(errorText(error))
        } finally {
          setBindingBusy(false)
        }
      }, [])

      // Auto-start once the panel sees a supported platform with a bound remote.
      useEffect(() => {
        if (remoteMicUnavailable || !remoteMicOn) return
        if (!remoteMic || remoteMic.support !== 'supported' || remoteMic.enabled === false) return
        if (!remoteMic.binding) return
        if (remoteMic.phase !== 'idle') return
        void fetchJson('/stt-hant/remote-mic/start', { method: 'POST' })
          .then((next) => publishRemoteMicStatus(next))
          .catch((error) => setRemoteMicError(errorText(error)))
      }, [remoteMic, remoteMicOn, remoteMicUnavailable])

      // ─────────────────────────── render ───────────────────────────
      // Three areas, one question each. 功能 (features): how do I record, and
      // what came out. 設備 (devices): which microphone and which key. 設定
      // (settings): which recognizer, and Traditional output or not. Every
      // user-facing idea has exactly one control, in the area that owns it.
      // The inactive panels stay mounted but `hidden`, so switching tabs keeps
      // state and costs nothing.
      const statusView = status === 'missing'
        ? { tone: 'error', label: say('panel.status.missing') }
        : status === 'error'
          ? { tone: 'error', label: say('panel.status.error') }
          : status === 'ready'
            ? { tone: 'success', label: say('panel.status.connected') }
            : { tone: 'warn', label: say('panel.status.connecting') }

      const switchTab = (next) => {
        setTab(next)
        store.write(STORAGE.tab, next)
        // A probe that stayed armed on another area would keep the recording
        // keys disabled with nothing on screen saying why.
        keyProbe.setActive(next === 'probe')
        // Entering or leaving the probe also adds/removes the extra watched
        // keys it asks the host for.
        scheduleGlobalBindingsSync()
      }

      /** Open another area and bring one of its cards into view. */
      const jumpTo = (next, anchor) => {
        switchTab(next)
        try {
          window.setTimeout(() => {
            const node = document.getElementById(anchor)
            if (node) node.scrollIntoView({ block: 'start', behavior: 'smooth' })
          }, 0)
        } catch { /* no document (tests) or no smooth scrolling */ }
      }

      const header = h('div', { className: 'stt-head' },
        h('div', { className: 'stt-head-text' },
          h('h1', { className: 'stt-title' }, say('panel.title')),
          h('p', { className: 'stt-sub' }, say('panel.subtitle')),
        ),
        h('div', { className: 'stt-head-actions' },
          h(StatusPill, { tone: statusView.tone }, statusView.label),
          h('button', {
            type: 'button', className: 'stt-btn',
            disabled: !speech,
            onClick: () => { void refresh() },
          }, h(RefreshIcon, { size: 14 }), say('panel.refresh')),
        ),
      )

      const tabBar = h('div', {
        className: 'stt-tabs', role: 'tablist', 'aria-label': say('tab.aria'),
      }, ...TAB_ORDER.map((id) => h('button', {
        key: id,
        type: 'button',
        role: 'tab',
        className: 'stt-tab',
        id: `stt-hant-tab-${id}`,
        'aria-selected': tab === id ? 'true' : 'false',
        'aria-controls': `stt-hant-panel-${id}`,
        // Roving tabindex: one tab stop, the arrow keys walk through the rest.
        tabIndex: tab === id ? 0 : -1,
        onClick: () => { switchTab(id) },
        onKeyDown: (event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const position = TAB_ORDER.indexOf(tab)
          const step = event.key === 'ArrowRight' ? 1 : TAB_ORDER.length - 1
          const next = TAB_ORDER[(position + step) % TAB_ORDER.length]
          switchTab(next)
          // Selection follows focus in a tab list, so move focus with it.
          try { document.getElementById(`stt-hant-tab-${next}`)?.focus() } catch { /* no document */ }
        },
      }, say(`tab.${id}`))))

      // Facts the three areas share, so each one reads the same values.
      const activeDevice = devices.find((device) => device.deviceId === deviceId)
        ?? devices.find((device) => device.deviceId === 'default')
        ?? devices[0]
      const activeDeviceLabel = activeDevice?.label || say('mic.default')
      // While the ATVV helper is armed the next press records from the remote
      // (its own button starts the stream on the device), so naming the system
      // device in the summary made a working remote look like a fallback.
      const armedRemote = remoteMicOwnsKey()
      const remoteDeviceLabel = remoteMic?.device || remoteMic?.binding?.name || say('remoteMic.title')
      const armedMicLabel = armedRemote ? remoteDeviceLabel : activeDeviceLabel
      // What the last finished take really recorded with — the one place both
      // paths agree, so the console can answer "which microphone was that?".
      const lastCapture = captureSource.last
      const lastCaptureLabel = lastCapture === null
        ? ''
        : lastCapture.kind === 'remote'
          ? (lastCapture.label || remoteDeviceLabel)
          : (lastCapture.label
            || devices.find((device) => device.deviceId === lastCapture.deviceId)?.label
            || say('mic.default'))
      const knownDevice = deviceId === '' || devices.some((device) => device.deviceId === deviceId)
      const bridgeDevice = devices.find((device) => /blackhole/i.test(device.label || ''))
      const hasKey = keysState.toggle.length > 0 || keysState.stop.length > 0
      const summaryKeys = [
        ...(keysState.toggle.length > 0 ? keysState.toggle : keysState.stop),
        ...keysState.remote,
      ]
      const currentVariant = convertSettings?.variant ?? 's2hk'
      const regionName = regionLabel(say, currentVariant)

      // The whole chain in one line, always visible: the microphone, the key to
      // press, where the text lands, and the region used for conversion. Each
      // item jumps to the area where that thing is changed.
      const summaryNode = (id, target, anchor, value, tone) => h('button', {
        type: 'button',
        className: 'stt-summary-node',
        title: say('summary.jump', { area: say(`summary.${id}`) }),
        onClick: () => { jumpTo(target, anchor) },
      },
        h('span', { className: 'stt-summary-label' }, say(`summary.${id}`)),
        tone
          ? h('span', { className: 'stt-summary-value', 'data-tone': tone }, value)
          : h('code', { className: 'stt-code' }, value),
      )
      const summaryHop = (node) => h('span', { className: 'stt-summary-hop' },
        h('span', { className: 'stt-summary-arrow', 'aria-hidden': 'true' }, '→'),
        node,
      )
      const summary = h('div', {
        className: 'stt-summary', role: 'group', 'aria-label': say('summary.title'),
      },
        h('div', { className: 'stt-summary-path' },
          summaryNode('mic', 'devices', armedRemote ? 'stt-hant-device-remote' : 'stt-hant-device-system', armedMicLabel),
          summaryHop(summaryNode('keys', 'devices', 'stt-hant-device-system', summaryKeys.length > 0
            ? summaryKeys.map((binding) => binding.label).join(' / ')
            : say('remote.unbound'), summaryKeys.length > 0 ? '' : 'warn')),
          summaryHop(summaryNode('output', 'use', 'stt-hant-output', say(`output.${outputState.mode}`))),
        ),
        summaryNode('region', 'settings', 'stt-hant-convert', regionName),
      )

      const missingService = status === 'missing' || (status === 'error' && catalog === null)
        ? h('section', { className: 'stt-card', 'aria-labelledby': 'stt-hant-missing' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-missing' }, say('panel.status.missing')),
          h('p', { className: 'stt-note', 'data-tone': 'error' }, say('panel.missingService')),
          speech
            ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { void refresh() } }, say('panel.retry'))
            : null,
        )
        : null

      /**
       * A segmented control: a `radiogroup` of `radio` buttons with exactly one
       * `aria-checked` option. The arrow keys move the choice and the focus,
       * as they do for a group of native radio buttons.
       */
      const segment = ({ labelledBy, group, options }) => {
        const noneChecked = !options.some((option) => option.checked)
        const onKeyDown = (event) => {
          const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown'
          const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          if (!forward && !backward) return
          event.preventDefault()
          const enabled = options.filter((option) => option.disabled !== true)
          if (enabled.length === 0) return
          // With nothing checked, "forward" starts at the first option.
          const at = Math.max(0, enabled.findIndex((option) => option.checked))
          const step = forward ? 1 : -1
          const next = enabled[(at + step + enabled.length) % enabled.length]
          if (next === undefined || next.checked) return
          next.onPick()
          try {
            event.currentTarget.querySelector(`[data-value="${next.value}"]`)?.focus()
          } catch { /* no document in the test sandbox */ }
        }
        return h('div', {
          className: 'stt-segment', role: 'radiogroup', 'aria-labelledby': labelledBy, onKeyDown,
        }, ...options.map((option) => h('button', {
          key: option.value,
          type: 'button',
          role: 'radio',
          className: 'stt-segment-option',
          'data-group': group,
          'data-value': option.value,
          'aria-checked': option.checked ? 'true' : 'false',
          tabIndex: option.checked || noneChecked ? 0 : -1,
          disabled: option.disabled === true,
          title: option.title,
          onClick: () => { if (!option.checked) option.onPick() },
        },
          h('span', { className: 'stt-segment-title' }, option.text),
          option.note ? h('span', { className: 'stt-segment-note' }, option.note) : null,
        )))
      }

      /** The bound keys of one slot as removable chips. */
      const keyChips = (which, labelledBy) => h('div', {
        className: 'stt-binding-chips', role: 'group', 'aria-labelledby': labelledBy,
      },
        ...(keysState[which].length === 0
          ? [h('code', { className: 'stt-code' }, say('remote.unbound'))]
          : keysState[which].map((binding, index) => h('span', {
              key: `${binding.code}-${index}`, className: 'stt-chip', 'data-slot': which,
            },
            h('code', { className: 'stt-code' }, binding.label),
            h('button', {
              type: 'button', className: 'stt-chip-x',
              'aria-label': say('recordingKeys.removeKey', { key: binding.label }),
              title: say('recordingKeys.removeKey', { key: binding.label }),
              onClick: () => { recordingKeys.remove(which, index) },
            }, '×'),
          ))),
      )

      /**
       * One microphone's recording key: the bound keys as chips, one button that
       * binds another (or cancels while listening), and a quiet clear. The label
       * is per row, because the system microphone's row and the remote
       * microphone's own button row are different things: two rows titled the
       * same "錄音鍵" read as duplicates.
       */
      const keyRow = ({ id, which, label = 'keys.label', disabled = false }) => {
        const bindings = keysState[which]
        const listening = keysState.learning === which
        const full = bindings.length >= slotCap(which)
        return h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label', id }, say(label)),
          h('div', { className: 'stt-setting-body' },
            h('div', { className: 'stt-row' },
              h('div', { className: 'stt-grow' }, keyChips(which, id)),
              h('div', { className: 'stt-binding-actions' },
                // No "bind another" once the row is full: a disabled button that
                // says the same thing reads as a live action, and the remote row
                // never takes a second key anyway.
                !full || listening
                  ? h('button', {
                      type: 'button',
                      className: 'stt-btn',
                      'data-active': listening ? 'true' : 'false',
                      // With no key yet, binding one is this card's primary action.
                      'data-primary': bindings.length === 0 ? 'true' : 'false',
                      disabled: disabled,
                      onClick: () => {
                        if (listening) recordingKeys.cancelLearning()
                        else recordingKeys.learn(which)
                      },
                    }, listening
                      ? say('recordingKeys.listening')
                      : bindings.length === 0 ? say('remote.bind') : say('recordingKeys.addKey'))
                  : null,
                bindings.length > 0
                  ? h('button', {
                      type: 'button', className: 'stt-btn',
                      onClick: () => { recordingKeys.clear(which) },
                    }, say('remote.clear'))
                  : null,
              ),
            ),
          ),
        )
      }

      // ── 功能: the test recorder and the output ──
      const recording = phase === 'recording' || phase === 'requesting'
      const busy = recording || phase === 'transcribing'
      const canRecord = Boolean(speech && selectedReady)
      const recordButton = h('button', {
        type: 'button',
        className: 'stt-btn',
        'data-primary': 'true',
        'data-big': 'true',
        disabled: !canRecord || phase === 'requesting' || phase === 'transcribing',
        onClick: () => {
          if (phase === 'recording') void finish()
          else if (!recording && phase !== 'transcribing') void start()
        },
      },
        phase === 'recording' ? h(StopIcon, { size: 15 }) : h(MicIcon, { size: 16 }),
        phase === 'recording'
          ? say('record.stop')
          : phase === 'requesting'
            ? say('record.requesting')
            : phase === 'transcribing'
              ? say('record.transcribing')
              : say('record.start'),
      )

      // The recording keys run their own session (micSession). While one is
      // active the recorder reports it, so pressing the key with the console
      // open is never silent. The closing message names where the text went.
      const keySession = micState.phase === 'recording'
        ? { tone: 'accent', text: say('recordingKeys.recording') }
        : micState.phase === 'transcribing'
          ? { tone: 'warn', text: say('recordingKeys.transcribing') }
          : micState.phase === 'feedback'
            ? {
              tone: 'success',
              text: say(outputState.mode === 'focused' ? 'use.injected'
                : outputState.mode === 'clipboard' ? 'result.copied' : 'remoteVoice.inserted'),
            }
            : micState.phase === 'error'
              ? { tone: 'error', text: say('recordingKeys.error', { message: micState.error }) }
              : null

      // With the conversion on, the Simplified source is shown beside the
      // Traditional result. With it off the two would be the same text.
      const converting = Boolean(convertSettings?.enabled)

      /**
       * Inject the recorder's text into the focused window after a countdown,
       * so the target window can be brought forward first. This is the safe way
       * to prove the native helper works before trusting the recording keys
       * with it: nothing is typed until the countdown reaches zero.
       */
      const startInjectTest = useCallback(() => {
        const text = (hantText || rawText || '').trim()
        if (text === '') {
          setInjectNotice(say('use.injectEmpty'))
          return
        }
        if (injectCountdown > 0) return
        setInjectNotice('')
        let remaining = 3
        setInjectCountdown(remaining)
        window.clearInterval(injectTimer.current)
        injectTimer.current = window.setInterval(() => {
          remaining -= 1
          if (remaining > 0) {
            setInjectCountdown(remaining)
            return
          }
          window.clearInterval(injectTimer.current)
          injectTimer.current = 0
          setInjectCountdown(0)
          void injectIntoFocusedApp(text)
            .then(() => { setInjectNotice(say('use.injected')) })
            .catch((error) => { setInjectNotice(`${say('use.injectFailed')}${errorText(error)}`) })
        }, 1000)
      }, [hantText, rawText, injectCountdown, say])

      // The remote takes the recording keys whenever it is armed; the test
      // recording on this card still uses the system microphone, and the line
      // says so instead of naming a device the button would not use.
      const remoteInput = armedRemote
      const recorderCard = h('section', {
        className: 'stt-card', id: 'stt-hant-recorder', 'aria-labelledby': 'stt-hant-recorder-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-recorder-title' }, say('use.title')),
          h('span', { className: 'stt-card-hint' }, say('use.hint')),
        ),
        !hasKey && summaryKeys.length === 0
          ? h('div', { className: 'stt-callout' },
            h('span', { className: 'stt-grow' }, say('use.noKeyHint')),
            h('button', {
              type: 'button', className: 'stt-btn',
              onClick: () => { jumpTo('devices', 'stt-hant-device-system') },
            }, say('use.goDevices')),
          )
          : null,
        h('div', { className: 'stt-row' },
          h('span', { className: 'stt-note stt-grow' }, say(remoteInput ? 'use.source.remote' : 'use.source.system', {
            device: remoteInput ? remoteDeviceLabel : activeDeviceLabel,
          })),
          keySession
            ? h(StatusPill, { tone: keySession.tone, hint: say('keys.label') }, keySession.text)
            : null,
          h('button', {
            type: 'button', className: 'stt-btn', 'data-small': 'true',
            onClick: () => { jumpTo('devices', 'stt-hant-device-system') },
          }, say('use.changeMic')),
        ),
        // Evidence, not a prediction: which microphone the last finished take
        // really used. The sentence above says what the next press will use.
        lastCapture === null
          ? null
          : h('p', { className: 'stt-note' },
            say(lastCapture.kind === 'remote' ? 'use.lastSource.remote' : 'use.lastSource.system', {
              device: lastCaptureLabel,
            })),
        selected && !selectedReady
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('record.notReady'))
          : null,
        h('div', { className: 'stt-row' },
          recordButton,
          busy
            ? h('button', { type: 'button', className: 'stt-btn', onClick: cancel }, say('record.cancel'))
            : null,
          h('span', { className: 'stt-note', style: { fontFamily: MONO } },
            busy
              ? say('record.timer', { elapsed: elapsed.toFixed(1), max: maxDuration })
              : say('record.limit', { max: maxDuration })),
        ),
        phase === 'recording'
          ? h(Waveform, { recording: active.current?.capture, label: say('record.recording') })
          : null,
        audioUrl
          ? h('audio', { className: 'stt-audio', controls: true, src: audioUrl, 'aria-label': say('record.play') })
          : null,
        h('div', { className: 'stt-results' },
          h(ResultPane, {
            say,
            label: say(converting ? 'result.hant' : 'result.transcript'),
            text: hantText, accent: true, live: true,
            placeholder: say('result.placeholder'), copied: copied === 'hant',
            onCopy: (value) => { void copy('hant', value) },
          }),
          converting
            ? h(ResultPane, {
              say, label: say('result.raw'), text: rawText, accent: false,
              placeholder: say('result.placeholder'), copied: copied === 'raw',
              onCopy: (value) => { void copy('raw', value) },
            })
            : null,
        ),
        // Diagnostics fold away under the result they belong to.
        h('details', { className: 'stt-details' },
          h('summary', {}, say('use.diagnostics')),
          h('div', { className: 'stt-details-body' },
            timing
              ? h('span', { className: 'stt-note', style: { fontFamily: MONO } },
                say('result.timing', {
                  audio: formatSeconds(timing.audio),
                  inference: formatSeconds(timing.inference),
                  round: formatSeconds(timing.round),
                }))
              : null,
            timing?.timings
              ? h('span', { className: 'stt-note', style: { fontFamily: MONO } },
                say('result.latency', {
                  total: Math.round(timing.timings.total
                    ?? ((timing.timings.wait ?? 0) + (timing.timings.fetch ?? 0)
                      + (timing.timings.infer ?? 0) + (timing.timings.insert ?? 0))),
                  wait: Math.round(timing.timings.wait ?? 0),
                  infer: Math.round(timing.timings.infer ?? 0),
                }))
              : null,
            h('div', { className: 'stt-row' },
              h('button', {
                type: 'button', className: 'stt-btn',
                disabled: injectCountdown > 0 || !(hantText || rawText),
                onClick: () => { startInjectTest() },
              }, say('use.injectTest')),
              injectCountdown > 0
                ? h('span', { className: 'stt-note', 'data-tone': 'warn' }, say('use.injectCountdown', { seconds: injectCountdown }))
                : null,
              injectNotice ? h('span', { className: 'stt-note' }, injectNotice) : null,
            ),
            h('p', { className: 'stt-note' }, say('use.injectHint')),
          ),
        ),
      )

      // Which platform's wording to use: the host's own report first, the user
      // agent before it has answered. The output card needs it (macOS requires
      // an Accessibility grant before the first paste) and so does the scope row.
      let globalPlatform = globalState.platform
      if (globalPlatform === null) {
        try {
          globalPlatform = /Mac/i.test(navigator.userAgent) ? 'darwin' : 'win32'
        } catch { globalPlatform = 'win32' }
      }

      // System-wide keys own the destination: the text has to follow the user to
      // the window they are working in, so "insert into the DSH draft" is not a
      // choice there (see applyScopeToDestination). Where no paste helper exists
      // for the platform the draft stays, and the note below says what that costs.
      const draftDestination = !(globalState.enabled && canInjectIntoFocusedApp())
      const outputDestinations = draftDestination
        ? OUTPUT_MODES
        : OUTPUT_MODES.filter((mode) => mode !== 'draft')
      const outputCard = h('section', {
        className: 'stt-card', id: 'stt-hant-output', 'aria-labelledby': 'stt-hant-output-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-output-title' }, say('output.title')),
        ),
        h('div', { className: 'stt-setting' },
          h('label', { className: 'stt-setting-label', htmlFor: 'stt-hant-output-mode' }, say('output.mode')),
          h('div', { className: 'stt-setting-body' },
            h('select', {
              id: 'stt-hant-output-mode',
              className: 'stt-select stt-grow',
              value: outputDestinations.includes(outputState.mode) ? outputState.mode : outputDestinations[0],
              onChange: (event) => { outputMode.set(event.target.value) },
            }, ...outputDestinations.map((mode) => h('option', { key: mode, value: mode }, say(`output.${mode}`)))),
            h('p', { className: 'stt-note' }, say(`output.hint.${outputState.mode}`)),
            // Why the draft is missing from the list, and how to get it back.
            draftDestination ? null : h('p', { className: 'stt-note' }, say('output.scopeDraft')),
            // macOS hands out synthetic key events per application, so the first
            // paste needs one grant. Say it where the destination is picked,
            // not only after a paste has already failed.
            globalPlatform === 'darwin' && outputState.mode === 'focused'
              ? h('p', { className: 'stt-note' }, say('output.macPermission'))
              : null,
          ),
        ),
      )

      // ── 設備: the system microphone (with its keys), then the remote ──
      const microphoneRow = h('div', { className: 'stt-setting' },
        h('label', { className: 'stt-setting-label', htmlFor: 'stt-hant-microphone' }, say('mic.label')),
        h('div', { className: 'stt-setting-body' },
          h('div', { className: 'stt-row' },
            h('select', {
              id: 'stt-hant-microphone',
              className: 'stt-select stt-grow',
              value: deviceId,
              disabled: recording,
              onChange: (event) => { selectMicrophone(event.target.value) },
            },
              h('option', { value: '' }, devices.length === 0 ? say('mic.loading') : say('mic.default')),
              !knownDevice ? h('option', { value: deviceId, disabled: true }, say('mic.missingDevice')) : null,
              ...devices.filter((device) => device.deviceId).map((device, index) => h('option', {
                key: device.deviceId, value: device.deviceId,
              }, device.label || say('mic.named', { number: index + 1 }))),
            ),
            h('button', { type: 'button', className: 'stt-btn', disabled: recording, onClick: () => { void refreshDevices() } }, say('mic.refresh')),
            h('button', { type: 'button', className: 'stt-btn', disabled: recording, onClick: () => { void requestPermission() } }, say('mic.allow')),
          ),
          bridgeDevice && deviceId !== bridgeDevice.deviceId
            ? h('div', { className: 'stt-callout' },
              h('span', { className: 'stt-grow' }, say('mic.bridge')),
              h('button', {
                type: 'button', className: 'stt-btn',
                onClick: () => { selectMicrophone(bridgeDevice.deviceId) },
              }, say('mic.useBridge')),
            )
            : null,
          bridgeDevice && deviceId === bridgeDevice.deviceId
            ? h('p', { className: 'stt-note' }, say('mic.bridgeSelected'))
            : null,
          micNote ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, micNote) : null,
        ),
      )

      // How the key behaves: press once to start and again to stop, or hold.
      const modeRow = h('div', { className: 'stt-setting' },
        h('span', { className: 'stt-setting-label', id: 'stt-hant-mode-label' }, say('keys.mode')),
        h('div', { className: 'stt-setting-body' },
          segment({
            labelledBy: 'stt-hant-mode-label', group: 'mode',
            options: [
              {
                value: 'toggle', text: say('keys.mode.toggle'), checked: !keysState.hold,
                onPick: () => { recordingKeys.setHold(false) },
              },
              {
                value: 'hold', text: say('recordingKeys.hold'), checked: keysState.hold,
                onPick: () => { recordingKeys.setHold(true) },
              },
            ],
          }),
          h('p', { className: 'stt-note' }, say('recordingKeys.holdHint')),
          // The trade-off that comes with push-to-talk: a Windows hotkey cannot
          // report the release, so in this mode the recording keys are watched
          // instead — both edges arrive, but the key is no longer swallowed.
          keysState.hold && globalState.enabled
            ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('recordingKeys.holdGlobal'))
            : null,
        ),
      )

      // Where the key is heard. "Only while DSH is focused" is the page's own
      // listener; "system-wide" is the host helper, so the scope shows the
      // helper's state and the reason whenever it is not running.
      //
      // The limits differ per platform (Windows swallows the bound key, macOS
      // needs Input Monitoring), so pick the wording from the host's own
      // platform once it has reported — resolved above, before the output card.
      let globalTone = 'warn'
      let globalText = say('globalKeys.starting')
      if (globalState.error) {
        globalTone = 'error'
        globalText = say('globalKeys.error')
      } else if (globalState.status?.running === true) {
        globalTone = 'success'
        globalText = say('globalKeys.on')
      }
      const scopeRow = h('div', { className: 'stt-setting' },
        h('span', { className: 'stt-setting-label', id: 'stt-hant-scope-label' }, say('keys.scope')),
        h('div', { className: 'stt-setting-body' },
          segment({
            labelledBy: 'stt-hant-scope-label', group: 'scope',
            options: [
              {
                value: 'page', text: say('keys.scope.page'), checked: !globalState.enabled,
                onPick: () => { void setGlobalKeysEnabled(false) },
              },
              {
                value: 'global', text: say('keys.scope.global'), checked: globalState.enabled,
                onPick: () => { void setGlobalKeysEnabled(true) },
              },
            ],
          }),
          globalState.enabled
            ? h('div', { className: 'stt-row' },
              h(StatusPill, { tone: globalTone }, globalText),
              globalState.error
                ? h('button', {
                    type: 'button', className: 'stt-btn', 'data-small': 'true',
                    onClick: () => { void setGlobalKeysEnabled(true) },
                  }, say('panel.retry'))
                : null,
            )
            : null,
          globalState.error
            ? h('p', { className: 'stt-note', 'data-tone': 'error' },
              globalState.hostTooOld ? say('globalKeys.hostTooOld') : globalState.error)
            : null,
          globalState.bindError
            ? h('p', { className: 'stt-note', 'data-tone': 'error' }, globalState.bindError)
            : null,
          globalState.skipped.length > 0
            ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('globalKeys.skipped', {
              keys: globalState.skipped.map((entry) => entry.key || entry.code || '?').join('、'),
            }))
            : null,
          h('p', { className: 'stt-note' }, say('globalKeys.hint')),
          // The scope does not stop at the key: what the finished text does is
          // the other half of "system-wide", and it has to be said here because
          // it is not something the user can see from another window.
          globalState.enabled && canInjectIntoFocusedApp()
            ? h('p', { className: 'stt-note' }, say('globalKeys.hint.paste'))
            : null,
          h('details', { className: 'stt-details' },
            h('summary', {}, say('globalKeys.more')),
            h('div', { className: 'stt-details-body' },
              h('p', { className: 'stt-note' }, say(globalPlatform === 'darwin'
                ? 'globalKeys.limit.darwin'
                : 'globalKeys.limit.win32')),
              globalState.mode === 'hotkeys'
                ? h('p', { className: 'stt-note' }, say('globalKeys.hotkeyHold'))
                : globalState.mode === 'tap'
                  ? h('p', { className: 'stt-note' }, say('globalKeys.tap'))
                  : null,
            ),
          ),
        ),
      )

      // The dedicated "stop while recording" key still works. It no longer has
      // a row of its own, so it is shown (and can be removed) only while bound.
      const stopKeyRow = keysState.stop.length > 0
        ? h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label', id: 'stt-hant-key-stop' }, say('recordingKeys.stop')),
          h('div', { className: 'stt-setting-body' },
            keyChips('stop', 'stt-hant-key-stop'),
            h('p', { className: 'stt-note' }, say('recordingKeys.stopHint')),
          ),
        )
        : null

      // Only the keys this window actually receives; a key the OS consumed
      // shows up as "nothing arrived" here rather than as a guess.
      const recordingKeyLog = keysState.recent.length === 0
        ? h('p', { className: 'stt-note' }, say('remote.keyLogEmpty'))
        : h('div', { className: 'stt-log' },
          ...keysState.recent.map((row) => h('div', {
            key: row.id, className: 'stt-log-row', 'data-match': row.matched ? 'true' : 'false',
          },
            h('span', { className: 'stt-time' }, row.at),
            h('code', { className: 'stt-code' }, row.key),
            h('span', {}, row.code),
            row.matched ? h('span', {}, say('remote.triggered')) : null,
          )),
        )

      // ── the input: one capture path at a time ──
      // The rule itself lives in the runtime (a press opens one microphone, and
      // the remote's stream cancels a system recording of the same moment); this
      // control only says which path stays armed.
      const priorityCard = h('section', {
        className: 'stt-card', id: 'stt-hant-input-priority',
        'aria-labelledby': 'stt-hant-input-priority-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-input-priority-title' }, say('inputPriority.title')),
          h('span', { className: 'stt-card-hint' }, say('inputPriority.hint')),
        ),
        segment({
          labelledBy: 'stt-hant-input-priority-title', group: 'input-priority',
          options: [
            {
              value: 'remote', text: say('inputPriority.remote'),
              checked: priority === 'remote',
              // A host without the BT helper cannot arm the remote at all; the
              // choice stays visible so the fallback below is not a mystery.
              disabled: remoteMic?.support === 'unsupported',
              onPick: () => { pickInputPriority('remote') },
            },
            {
              value: 'system', text: say('inputPriority.system'),
              checked: priority === 'system',
              onPick: () => { pickInputPriority('system') },
            },
          ],
        }),
        h('p', { className: 'stt-note' }, say(`inputPriority.note.${priority}`)),
      )

      const systemCard = h('section', {
        className: 'stt-card', id: 'stt-hant-device-system', ref: systemCardRef,
        'aria-labelledby': 'stt-hant-device-system-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-device-system-title' }, say('device.system')),
          h('span', { className: 'stt-card-hint' }, say('device.system.hint')),
        ),
        microphoneRow,
        modeRow,
        scopeRow,
        keyRow({ id: 'stt-hant-key-system', which: 'toggle' }),
        keysState.learning === 'toggle'
          ? h('div', { className: 'stt-listening' }, say('recordingKeys.pressNow'))
          : null,
        bindingsConflict(keysState.toggle, keysState.stop)
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('recordingKeys.conflict'))
          : null,
        h('details', { className: 'stt-details' },
          h('summary', {}, say('recordingKeys.more')),
          h('div', { className: 'stt-details-body' },
            stopKeyRow,
            h('p', { className: 'stt-note' }, say('recordingKeys.oneSet')),
            h('p', { className: 'stt-note' }, say('recordingKeys.modifier')),
            h('p', { className: 'stt-note' }, say('recordingKeys.remote')),
          ),
        ),
        h('details', { className: 'stt-details' },
          h('summary', {}, say('panel.diagnostics')),
          h('div', { className: 'stt-details-body' }, recordingKeyLog),
        ),
      )

      // ── the remote microphone: one card, one flow ──
      // Pair in the system Bluetooth settings → scan and bind here → enable.
      const bound = Boolean(remoteMic?.binding)
      const remoteMicSupported = remoteMic?.support === 'supported'
      const remoteMicPhase = remoteMic?.phase ?? 'idle'
      let remoteMicText
      let remoteMicTone = 'muted'
      if (remoteMicUnavailable) {
        remoteMicText = say('remoteMic.unavailable')
        remoteMicTone = 'error'
      } else if (!remoteMic) {
        remoteMicText = say('panel.status.connecting')
        remoteMicTone = 'warn'
      } else if (remoteMic.support === 'unsupported') {
        remoteMicText = say('remoteMic.unsupported')
      } else {
        switch (remoteMicPhase) {
          case 'provisioning': remoteMicText = say('remoteMic.provisioning'); remoteMicTone = 'warn'; break
          case 'starting': remoteMicText = say('remoteMic.starting'); remoteMicTone = 'warn'; break
          case 'ready': remoteMicText = say('remoteMic.ready', { device: remoteMic.device ?? '' }); remoteMicTone = 'success'; break
          case 'recording': remoteMicText = say('remoteMic.recording'); remoteMicTone = 'accent'; break
          case 'reconnecting': remoteMicText = say('remoteMic.reconnecting'); remoteMicTone = 'warn'; break
          case 'error': remoteMicText = say('remoteMic.error', { message: remoteMic.error ?? '' }); remoteMicTone = 'error'; break
          default: remoteMicText = say('remoteMic.idle'); break
        }
      }

      // HID key capture is implemented by the macOS helper only; the Windows
      // helper leaves the remote's keys to the OS.
      const remoteKeys = remoteMic?.platform === 'darwin'
        ? h('details', { className: 'stt-details' },
          h('summary', {}, say('section.keys')),
          h('div', { className: 'stt-details-body' },
            h('div', { className: 'stt-row' },
              StatusPill({
                tone: remoteMic?.hid?.ok ? 'success' : 'error',
                children: remoteMic?.hid?.ok ? say('keys.seized') : say('keys.notSeized', { error: remoteMic?.hid?.error ?? '—' }),
              }),
              h('span', { className: 'stt-note' }, say('keys.learning', {
                keys: (remoteMic?.keys ?? []).slice(-4).map((entry) => `${KEY_NAMES[entry.usage] ?? `0x${entry.usage.toString(16)}`}${entry.down ? '↓' : '↑'}`).join(' ') || '—',
              })),
            ),
            (remoteMic?.keys ?? []).length === 0
              ? h('p', { className: 'stt-note' }, say('keys.empty'))
              : null,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              ...Array.from(new Set((remoteMic?.keys ?? []).map((entry) => entry.usage))).map((usage) => h('div', { className: 'stt-row', key: usage },
                h('span', { className: 'stt-binding-label' }, KEY_NAMES[usage] ?? `0x${usage.toString(16)}`),
                h('select', {
                  className: 'stt-select',
                  value: remoteMic?.mapping?.[String(usage)] ?? '',
                  onChange: (event) => { void saveMapping(usage, event.target.value) },
                  'aria-label': KEY_NAMES[usage] ?? String(usage),
                }, ...KEY_ACTIONS.map((action) => h('option', { key: action || 'none', value: action },
                  action === '' ? say('keys.none') : say(`keys.action.${action}`)))),
              )),
            ),
            h('p', { className: 'stt-note' }, say('keys.hint')),
          ),
        )
        : null

      // What pressing this row's key records with, decided by the binding itself:
      // only the remote's own button (a lone modifier — its voice key is a bare
      // right Ctrl) can make the remote start streaming. A keyboard key here is
      // a fallback to the system microphone, and saying otherwise is the
      // "it picks the system default instead of the remote" report.
      const remoteRowNote = !remoteMicOwnsKey()
        ? 'remoteMic.keyFallback'
        : keysState.remote.length === 0
          ? 'remoteMic.keyUnbound'
          : remoteKeyCanStartRemote()
            ? 'remoteMic.keyOwns'
            : 'remoteMic.keyCannot'
      const remoteRowNoteTone = remoteRowNote === 'remoteMic.keyCannot' ? 'warn' : undefined

      const remoteMicCard = h('section', {
        className: 'stt-card', id: 'stt-hant-device-remote', ref: remoteCardRef,
        'aria-labelledby': 'stt-hant-device-remote-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-device-remote-title' }, say('remoteMic.title')),
          h('span', { className: 'stt-card-hint' }, say('remoteMic.hint')),
        ),
        // The status, then the one action the current state calls for.
        h('div', { className: 'stt-row' },
          h(StatusPill, { tone: remoteMicTone }, remoteMicText),
          h('div', { className: 'stt-binding-actions' },
            bound
              ? h('button', {
                  type: 'button', className: 'stt-btn', disabled: bindingBusy,
                  onClick: () => { void unbindDevice() },
                }, say('binding.unbind'))
              : h('button', {
                  // Primary until the scan offers something to bind.
                  type: 'button', className: 'stt-btn',
                  'data-primary': remoteDevices?.length > 0 ? 'false' : 'true',
                  disabled: bindingBusy,
                  onClick: () => { void scanDevices() },
                }, bindingBusy ? say('binding.scanning') : say('binding.scan')),
            remoteMicSupported && bound
              ? h('button', {
                  type: 'button', className: 'stt-btn', 'data-primary': remoteMicOn ? 'false' : 'true',
                  onClick: () => {
                    // Enabling the remote is a statement about priority too: the
                    // two capture paths never run side by side.
                    if (priority === 'system') pickInputPriority('remote')
                    void setRemoteMicEnabled(!remoteMicOn)
                  },
                }, remoteMicOn ? say('remoteMic.disable') : say('remoteMic.enable'))
              : null,
            remoteMicSupported && remoteMicPhase === 'error'
              ? h('button', {
                  type: 'button', className: 'stt-btn', onClick: () => { void setRemoteMicEnabled(true) },
                }, say('panel.retry'))
              : null,
          ),
        ),
        bound
          ? h('p', { className: 'stt-note' }, say('binding.bound', {
              name: remoteMic.binding.name ?? '', serial: remoteMic.binding.serial || '—',
            }))
          : h('p', { className: 'stt-note' }, say('binding.hint')),
        !bound
          ? h('div', { className: 'stt-row' },
            ...(remoteDevices ?? []).map((device) => h('button', {
              key: `${device.serial ?? ''}-${device.name ?? ''}`,
              type: 'button', className: 'stt-btn', 'data-primary': 'true',
              disabled: bindingBusy,
              onClick: () => { void bindDevice(device) },
            }, `${say('binding.bind')}：${device.name || device.serial || 'RC003'}`)),
          )
          : null,
        !bound && remoteDevices !== null && remoteDevices.length === 0
          ? h('p', { className: 'stt-note' }, say('binding.empty'))
          : null,
        bindingError
          ? h('p', { className: 'stt-note', 'data-tone': 'error' }, bindingError)
          : null,
        // The remote's own voice button: the note answers what *this* key will
        // record with. The helper being connected is not enough — only the
        // remote's own button can start its stream, so a keyboard key bound in
        // this row records with the system microphone and has to say so.
        keyRow({ id: 'stt-hant-key-remote', which: 'remote', label: 'keys.row.remote', disabled: !remoteMicSupported }),
        priority === 'system'
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('inputPriority.paused'))
          : h('p', {
              className: 'stt-note',
              'data-tone': remoteRowNoteTone,
            }, say(remoteRowNote)),
        keysState.learning === 'remote'
          ? h('div', { className: 'stt-listening' }, say('recordingKeys.pressNow'))
          : null,
        // The helper's own connection only. The recognizer's readiness lives
        // with the recognizer, under settings, and is not repeated here.
        h('span', { className: 'stt-note' },
          say(`remoteMic.transport.${remoteMicRuntime.transport === 'sse' ? 'sse'
            : remoteMicRuntime.transport === 'connecting' ? 'connecting' : 'poll'}`)),
        remoteMicOn && bound && remoteMicSupported && remoteMicPhase === 'ready'
          ? h('p', { className: 'stt-note' }, say('remoteMic.empty'))
          : null,
        // The helper retries by itself after a failure, so the last error would
        // otherwise flash once and vanish while the card just says "starting".
        // Keep it visible during the retry loop: on Windows it is the sentence
        // that tells the user to press a key and wake the remote.
        remoteMicError && (remoteMicPhase === 'error' || remoteMicPhase === 'starting' || remoteMicPhase === 'reconnecting')
          ? h('p', {
              className: 'stt-note', 'data-tone': remoteMicPhase === 'error' ? 'error' : 'warn',
            }, remoteMicError)
          : null,
        h('details', { className: 'stt-details' },
          h('summary', {}, say('remoteMic.more')),
          h('div', { className: 'stt-details-body' },
            h('p', { className: 'stt-note' }, say('remoteMic.how')),
            h('p', { className: 'stt-note' }, say('binding.pro2Only')),
            !bound && remoteMicSupported
              ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('remoteMic.notBound'))
              : null,
          ),
        ),
        remoteKeys,
      )

      // ── 設定: the recognizer ──
      // `sensevoice-hant` is this plugin's own provider: recognition is the same
      // local model and only the Traditional step differs, which is the
      // "Traditional output" switch's job. Listing it beside the models would
      // offer the same choice twice.
      const recognizerRows = providers
        .filter((provider) => provider.id !== 'sensevoice-hant')
        .map((provider) => {
          const active = provider.id === selectedId
          const phase = provider.preparation?.phase ?? 'ready'
          const downloading = ACTIVE_PREPARATION.includes(phase)
          const progress = phase === 'downloading' ? provider.preparation : undefined
          const failing = phase === 'failed' ? provider.preparation : undefined
          const sourceChoices = Array.isArray(provider.downloadSources) ? provider.downloadSources : []
          const percent = progress && typeof progress.totalBytes === 'number' && progress.totalBytes > 0
            ? (progress.completedBytes / progress.totalBytes) * 100
            : null
          const preparationStep = provider.preparation?.step ? say(`step.${provider.preparation.step}`) : ''
          return h('div', {
            key: provider.id,
            className: 'stt-provider',
            'data-active': active ? 'true' : 'false',
          },
            h('input', {
              type: 'radio',
              className: 'stt-radio',
              name: 'stt-hant-provider',
              checked: active,
              disabled: !speech,
              onChange: () => { void selectProvider(provider.id) },
              'aria-label': active
                ? `${provider.name} — ${say('provider.default')}`
                : `${provider.name} — ${say('provider.setDefault')} — ${phaseLabel(say, phase)}`,
            }),
            h('div', { className: 'stt-provider-text' },
              h('div', { className: 'stt-provider-name' },
                provider.name,
                active ? h('span', { className: 'stt-code', style: { marginLeft: 8 } }, say('provider.default')) : null,
              ),
              h('div', { className: 'stt-provider-meta' },
                provider.id,
                ' · ',
                provider.location === 'cloud' ? say('provider.cloud') : say('provider.local'),
                ' · ',
                say('provider.languages', { count: provider.languages?.length ?? 0 }),
              ),
            ),
            h('div', { className: 'stt-provider-side' },
              h(PhaseBadge, { say, phase }),
              sourceChoices.length > 0 && (phase === 'unprepared' || phase === 'failed' || phase === 'cancelled')
                ? h('select', {
                    className: 'stt-select',
                    value: sources[provider.id] ?? '',
                    onChange: (event) => { setSources((current) => ({ ...current, [provider.id]: event.target.value })) },
                    'aria-label': say('provider.source'),
                    title: say('provider.source'),
                  },
                  h('option', { value: '' }, say('provider.sourceAuto')),
                  ...sourceChoices.map((source) => h('option', { key: source, value: source }, source)),
                )
                : null,
              phase === 'unprepared' || phase === 'cancelled'
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { void prepare(provider.id) } }, say('provider.prepare'))
                : null,
              phase === 'failed'
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { void prepare(provider.id) } }, say('provider.retryPrepare'))
                : null,
              downloading
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { void cancelPreparation(provider.id) } }, say('provider.cancelPrepare'))
                : null,
            ),
            downloading || failing
              ? h('div', { className: 'stt-detail' },
                progress
                  ? h('span', { className: 'stt-note' }, typeof progress.totalBytes === 'number' && progress.totalBytes > 0
                    ? say('provider.download', {
                        resource: progress.resource ?? '',
                        completed: megabytes(progress.completedBytes ?? 0),
                        total: megabytes(progress.totalBytes),
                        percent: Math.round(percent ?? 0),
                      })
                    : say('provider.downloadUnknown', {
                        resource: progress.resource ?? '',
                        completed: megabytes(progress.completedBytes ?? 0),
                      }))
                  : null,
                downloading && !progress
                  ? h('span', { className: 'stt-note' }, preparationStep || say(`phase.${phase}`))
                  : null,
                progress ? h(ProgressBar, { percent, label: provider.name }) : null,
                failing
                  ? h('span', { className: 'stt-note', 'data-tone': 'error' }, say('provider.failed', { message: failing.message ?? '' }))
                  : null,
                failing
                  ? h('span', { className: 'stt-note' }, say('provider.retryHint'))
                  : null,
              )
              : null,
          )
        })

      const languageOptions = selected?.languages ?? []
      const recognizerCard = h('section', {
        className: 'stt-card', id: 'stt-hant-recognizer', 'aria-labelledby': 'stt-hant-recognizer-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-recognizer-title' }, say('recognizer.title')),
          h('span', { className: 'stt-card-hint' }, say('recognizer.hint')),
        ),
        ...(providers.length === 0
          ? [h('p', { key: 'empty', className: 'stt-note' },
              status === 'ready' ? say('panel.noProviders') : status === 'error' ? say('panel.status.error') : say('panel.loadingProviders'))]
          : recognizerRows),
        // The model's readiness is the selected row's badge. The one state that
        // badge cannot act on is "asleep": then offer to warm it here.
        remoteMic?.model?.phase === 'standby'
          ? h('div', { className: 'stt-row' },
              h(StatusPill, { tone: 'muted' }, say('remoteMic.model', { phase: phaseLabel(say, 'standby') })),
              h('button', {
                type: 'button', className: 'stt-btn', 'data-small': 'true', onClick: () => { void warmModel() },
              }, say('remoteMic.warm')),
            )
          : null,
        languageOptions.length > 0
          ? h('div', { className: 'stt-setting' },
              h('label', { className: 'stt-setting-label', htmlFor: 'stt-hant-language' }, say('language.label')),
              h('div', { className: 'stt-setting-body' },
                h('select', {
                  id: 'stt-hant-language',
                  className: 'stt-select',
                  value: catalog?.selection?.language ?? 'auto',
                  disabled: !speech || !selected,
                  onChange: (event) => { void selectLanguage(event.target.value) },
                }, ...languageOptions.map((code) => h('option', { key: code, value: code }, languageLabel(say, code)))),
              ),
            )
          : null,
        serviceError ? h('p', { className: 'stt-note', 'data-tone': 'error' }, serviceError) : null,
      )

      // ── 設定: Traditional output ──
      // Which recognizer DSH's built-in microphone is on. The Traditional
      // provider is not listed with the models, so this line is where it shows.
      let builtinState = say('traditional.builtin.local')
      if (selectedId === 'sensevoice-hant') builtinState = say('traditional.builtin.hant')
      else if (selected !== undefined && !LOCAL_RECOGNIZERS.includes(selectedId)) builtinState = selected.name

      const conversionCard = h('section', {
        className: 'stt-card', id: 'stt-hant-convert', 'aria-labelledby': 'stt-hant-convert-title',
      },
        // One switch, and the card is named after it: the heading is the
        // switch's label, so the idea is not written twice.
        h('div', { className: 'stt-card-head' },
          h('div', { className: 'stt-row' },
            h('h2', { className: 'stt-card-title', id: 'stt-hant-convert-title' }, say('traditional.title')),
            h('div', { className: 'stt-binding-actions' },
              convertSaved
                ? h('span', { className: 'stt-note', 'data-tone': 'success' }, say('convert.saved'))
                : null,
              h('label', { className: 'stt-toggle' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(convertSettings?.enabled),
                  disabled: convertSettings === null || convertSaving,
                  onChange: (event) => { void setTraditional(event.target.checked) },
                  'aria-labelledby': 'stt-hant-convert-title',
                }),
              ),
            ),
          ),
          h('span', { className: 'stt-card-hint' }, say('traditional.hint')),
        ),
        catalog
          ? h('p', { className: 'stt-note' }, say('traditional.builtin', { state: builtinState }))
          : null,
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label', id: 'stt-hant-region-label' }, say('region.label')),
          h('div', { className: 'stt-setting-body' },
            segment({
              labelledBy: 'stt-hant-region-label', group: 'region',
              options: CONVERT_VARIANTS.map((variant) => ({
                value: variant,
                text: regionLabel(say, variant),
                note: say(`region.note.${variant}`),
                // The plain name is shown; the s2xx code is kept for the tooltip.
                title: say(`convert.variant.${variant}`),
                checked: currentVariant === variant,
                disabled: convertSettings === null || convertSaving,
                onPick: () => { void applyConvert({ variant }) },
              })),
            }),
          ),
        ),
        // A failed save must stay visible, so the error sits outside the fold.
        convertError ? h('p', { className: 'stt-note', 'data-tone': 'error' }, convertError) : null,
        h('details', { className: 'stt-details' },
          h('summary', {}, say('convert.more')),
          h('div', { className: 'stt-details-body' },
            h('p', { className: 'stt-note' }, say('convert.glossary')),
            h('textarea', {
              className: 'stt-input',
              rows: 4,
              spellCheck: false,
              value: glossaryDraft,
              disabled: convertSettings === null || convertSaving,
              onChange: (event) => { setGlossaryDraft(event.target.value) },
              'aria-label': say('convert.glossary'),
            }),
            h('div', { className: 'stt-row' },
              h('button', {
                type: 'button', className: 'stt-btn',
                disabled: convertSettings === null || convertSaving,
                onClick: () => { void saveGlossary() },
              }, say('convert.save')),
            ),
          ),
        ),
      )

      const placementCard = h('section', {
        className: 'stt-card', id: 'stt-hant-placement', 'aria-labelledby': 'stt-hant-placement-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-placement-title' }, say('placement.title')),
          h('span', { className: 'stt-card-hint' }, say('placement.hint')),
        ),
        h('div', { className: 'stt-setting' },
          h('div', { className: 'stt-setting-body' },
            segment({
              labelledBy: 'stt-hant-placement-title',
              group: 'placement',
              options: [
                {
                  value: 'more', text: say('placement.more'), note: say('placement.moreNote'),
                  checked: placement === 'more', disabled: placementSaving,
                  onPick: () => { void changeSidebarPlacement('more') },
                },
                {
                  value: 'sidebar', text: say('placement.sidebar'), note: say('placement.sidebarNote'),
                  checked: placement === 'sidebar', disabled: placementSaving,
                  onPick: () => { void changeSidebarPlacement('sidebar') },
                },
              ],
            }),
          ),
        ),
      )

      const aboutCard = h('section', { className: 'stt-card', 'aria-labelledby': 'stt-hant-about-title' },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-about-title' }, say('about.title')),
        ),
        h('p', { className: 'stt-note' }, say('panel.footnote')),
        h('p', { className: 'stt-note', style: { fontFamily: MONO } },
          say('panel.version.host', {
            client: PLUGIN_VERSION,
            host: remoteMic?.hostVersion ?? '—',
          })),
        remoteMic && remoteMic.hostVersion && remoteMic.hostVersion !== PLUGIN_VERSION
          ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('panel.version.mismatch'))
          : null,
      )

      // ── 按鍵測試: what the plugin can actually see ──
      // The question this page answers is "which buttons does the remote have
      // that we never hear about?", so it shows the three capture paths side by
      // side instead of hiding them behind a binding. A key that never appears
      // in any column is the one the next capture mechanism has to reach.
      const probeGlobalLabel = (row) => {
        if (row.remote > 0 && row.page === 0 && row.host === 0) return say('probe.remoteOnly')
        if (row.host > 0) return say('probe.seenByHost')
        if (!row.classified) return say('probe.checking')
        if (row.unknown) return say('probe.classifyFailed')
        const vk = `0x${Number(row.vk ?? 0).toString(16)}`
        if (row.hotkey) return say('probe.canHotkey', { vk })
        if (row.poll) return say('probe.canWatch', { vk })
        return say('probe.cannotGlobal')
      }

      // The guided check asks for one named button at a time; a missing button
      // is the only kind the page cannot see for itself, so this is how the
      // record gets a "not detected" row in it.
      const check = probeState.check
      const checkButtonName = (id) => say(`probe.button.${id}`)
      const checkMissing = check.results.filter((row) => !row.found && row.skipped !== true)
      const checkSkipped = check.results.filter((row) => row.skipped === true)
      const checkDone = !check.running && check.total > 0 && check.results.length >= check.total

      const probeReport = () => {
        const lines = [
          `dsh-stt-hant ${PLUGIN_VERSION} · key probe`,
          `platform=${globalState.platform ?? 'unknown'} · scope=${globalState.enabled ? 'global' : 'page'}`
            + ` · helper=${globalState.status?.running === true ? `running/${globalState.status?.mode ?? '?'}` : 'stopped'}`
            + ` · remote-channel=${remoteMic?.hid ? 'hid' : 'none'} · phase=${remoteMic?.phase ?? 'unknown'}`,
          '',
          `keys (${probeState.keys.length}):`,
          ...probeState.keys.map((row) => `  ${row.key} | ${row.code || '—'} | page=${row.page} host=${row.host} remote=${row.remote} | ${probeGlobalLabel(row)}`),
          '',
          `events (${probeState.entries.length}):`,
          ...probeState.entries.map((entry) => `  ${entry.at} [${entry.source}] ${entry.down ? 'down' : 'up'} ${entry.label} · ${entry.detail}`),
        ]
        return lines.join('\n')
      }

      const probeCard = h('section', {
        className: 'stt-card', id: 'stt-hant-probe', 'aria-labelledby': 'stt-hant-probe-title',
      },
        h('div', { className: 'stt-card-head' },
          h('h2', { className: 'stt-card-title', id: 'stt-hant-probe-title' }, say('probe.title')),
          h('span', { className: 'stt-card-hint' }, say('probe.hint')),
        ),
        h('div', { className: 'stt-row' },
          StatusPill({
            tone: probeState.active ? 'accent' : 'muted',
            children: probeState.active ? say('probe.running') : say('probe.paused'),
          }),
          h('span', { className: 'stt-note stt-grow' }, say('probe.how')),
        ),
        h('div', { className: 'stt-row' },
          StatusPill({
            tone: globalState.status?.running === true ? 'success' : 'muted',
            children: globalState.status?.running === true ? say('probe.hostOn') : say('probe.hostOff'),
            hint: say('probe.hostHint'),
          }),
          StatusPill({
            tone: remoteMic?.hid ? 'success' : 'muted',
            children: remoteMic?.hid ? say('probe.remoteOn') : say('probe.remoteOff'),
            hint: say('probe.remoteHint'),
          }),
          h('span', { className: 'stt-grow' }),
          h('button', {
            type: 'button', className: 'stt-btn',
            disabled: probeState.keys.length === 0 && probeState.entries.length === 0,
            onClick: () => { keyProbe.clear() },
          }, say('probe.clear')),
          h('button', {
            type: 'button', className: 'stt-btn',
            disabled: probeState.keys.length === 0 && probeState.entries.length === 0,
            onClick: () => { void copy('probe', probeReport()) },
          }, copied === 'probe' ? say('probe.copied') : say('probe.copy')),
        ),
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('probe.check')),
          h('div', { className: 'stt-setting-body' },
            check.running
              ? h('div', { className: 'stt-listening' }, say(
                check.retry ? 'probe.check.promptRetry' : 'probe.check.prompt',
                {
                  button: checkButtonName(check.button),
                  index: check.index + 1,
                  total: check.total,
                },
              ))
              : h('p', { className: 'stt-note' }, say(check.results.length > 0 ? 'probe.check.hintAfter' : 'probe.check.hint')),
            h('div', { className: 'stt-row' },
              h('button', {
                type: 'button', className: 'stt-btn',
                'data-primary': check.results.length === 0 ? 'true' : 'false',
                disabled: check.running,
                onClick: () => { keyProbe.startCheck() },
              }, check.results.length > 0 ? say('probe.check.again') : say('probe.check.start')),
              check.running
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { keyProbe.skipCheck() } },
                  say('probe.check.skip'))
                : null,
              check.running
                ? h('button', { type: 'button', className: 'stt-btn', onClick: () => { keyProbe.stopCheck() } },
                  say('probe.check.stop'))
                : null,
            ),
            // The ATVV helper holds a second BLE connection to the same remote;
            // while it is looping on a sleeping remote the buttons are less
            // reliable, which would look like a capture bug.
            remoteMic?.enabled === true
              ? h('p', { className: 'stt-note', 'data-tone': 'warn' }, say('probe.check.quiet'))
              : null,
            // The watched candidates: keys Windows never hands to an app. The
            // page asks the helper to watch them, so a "missing" button can be
            // told apart from a button the OS keeps to itself.
            h('p', { className: 'stt-note' }, say('probe.watchNote')),
            checkDone
              ? h('p', {
                className: 'stt-note', 'data-tone': checkMissing.length > 0 ? 'warn' : 'success',
              }, checkMissing.length > 0
                ? say('probe.check.missing', {
                  buttons: checkMissing.map((row) => checkButtonName(row.button)).join(' · '),
                })
                : say('probe.check.all'))
              : null,
            checkDone && checkSkipped.length > 0
              ? h('p', { className: 'stt-note' }, say('probe.check.skippedCount', { skipped: checkSkipped.length }))
              : null,
            check.results.length === 0
              ? null
              : h('div', { className: 'stt-log' }, ...check.results.map((row) => h('div', {
                key: row.button,
                className: 'stt-log-row',
                'data-match': row.found ? 'true' : 'false',
                'data-tone': row.found || row.skipped ? undefined : 'warn',
              },
                h('code', { className: 'stt-code' }, checkButtonName(row.button)),
                row.found
                  ? h('span', {}, say('probe.check.found', { key: row.label || row.key || '—' }))
                  : h('span', {}, say(row.skipped ? 'probe.check.skipped' : 'probe.check.missed')),
                row.found && row.source ? h('span', {}, say(`probe.source.${row.source}`)) : null,
              ))),
          ),
        ),
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('probe.keys')),
          h('div', { className: 'stt-setting-body' },
            probeState.keys.length === 0
              ? h('p', { className: 'stt-note' }, say('probe.empty'))
              : h('div', { className: 'stt-log' }, ...probeState.keys.map((row) => h('div', {
                key: row.id, className: 'stt-log-row',
              },
                h('code', { className: 'stt-code' }, row.key),
                h('span', {}, row.code || '—'),
                h('span', {}, say('probe.counts', { page: row.page, host: row.host, remote: row.remote })),
                h('span', {}, probeGlobalLabel(row)),
              ))),
          ),
        ),
        h('div', { className: 'stt-setting' },
          h('span', { className: 'stt-setting-label' }, say('probe.events')),
          h('div', { className: 'stt-setting-body' },
            probeState.entries.length === 0
              ? h('p', { className: 'stt-note' }, say('probe.noEvents'))
              : h('div', { className: 'stt-log' }, ...probeState.entries.map((entry) => h('div', {
                key: entry.id, className: 'stt-log-row',
              },
                h('span', { className: 'stt-time' }, entry.at),
                h('span', {}, say(`probe.source.${entry.source}`)),
                h('code', { className: 'stt-code' }, `${entry.down ? '↓' : '↑'} ${entry.label || '—'}`),
                h('span', {}, entry.detail),
              ))),
          ),
        ),
        h('p', { className: 'stt-note' }, say('probe.missing')),
      )

      const featuresPanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-use',
        'aria-labelledby': 'stt-hant-tab-use', hidden: tab !== 'use',
      }, recorderCard, outputCard)

      const devicesPanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-devices',
        'aria-labelledby': 'stt-hant-tab-devices', hidden: tab !== 'devices',
      }, priorityCard, systemCard, remoteMicCard)

      const settingsPanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-settings',
        'aria-labelledby': 'stt-hant-tab-settings', hidden: tab !== 'settings',
      }, recognizerCard, conversionCard, placementCard, aboutCard)

      const probePanel = h('div', {
        className: 'stt-panel', role: 'tabpanel', id: 'stt-hant-panel-probe',
        'aria-labelledby': 'stt-hant-tab-probe', hidden: tab !== 'probe',
      }, probeCard)

      return h('div', { className: 'stt-root' },
        h(Styles),
        h('div', { className: 'stt-scroll' },
          h('div', { className: 'stt-column' },
            header,
            tabBar,
            summary,
            message
              ? h('div', {
                  className: 'stt-notice',
                  'data-tone': messageTone === 'info' ? undefined : messageTone,
                  role: 'status', 'aria-live': 'polite',
                }, message)
              : null,
            missingService,
            featuresPanel,
            devicesPanel,
            settingsPanel,
            probePanel,
          ),
        ),
      )
    }

    /**
     * Keep a console bug visible instead of letting it blank the whole central
     * panel: the slot boundary would only leave an empty cell behind.
     */
    class PanelBoundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error } }
      render() {
        const { error } = this.state
        if (!error) return this.props.children
        return h('div', { className: 'stt-fatal' },
          h('div', null, interpolate(zh['panel.crash'])),
          h('div', null, interpolate(zh['panel.crashHint'])),
          h('pre', null, String(error?.stack ?? error)),
        )
      }
    }

    /** Slot component: the boundary sits inside the slot so details stay on screen. */
    function PanelShell(props) {
      return h(PanelBoundary, null, h(Panel, props))
    }

    return {
      inject: ['remote', 'slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-stt-hant: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.inject(['layout'], (scope) => {
          openSpeechPanel = () => {
            try { scope.layout.selectPanel(PANEL_ID) } catch { /* layout may be unavailable */ }
          }
        })

        // The speech namespace appears only while the voice-input plugin is
        // mounted; the injected scope's effect clears it again when it goes away.
        ctx.inject(['remote.speech'], (scope) => {
          scope.effect(() => {
            publishSpeech(scope.remote?.speech ?? null)
            return () => { publishSpeech(null) }
          }, 'dsh-stt-hant: speech namespace')
        })

        ctx.effect(() => {
          const dispose = []
          // The voice runtime belongs to the plugin, not to a mounted screen.
          // The composer control only exists while a conversation is open and
          // the console only while that panel is selected. When they owned the
          // streams, leaving those screens closed the host event stream and the
          // global-key listener, so recording keys and the remote microphone
          // went dead everywhere else (another DSH panel, no session, another
          // app). Hold one reference for the whole plugin lifetime.
          dispose.push(retainRemoteMicRuntime())
          dispose.push(retainGlobalKeys())
          // The console is a low-frequency surface: its launcher starts inside
          // the sidebar's More menu. The panel-owned preference can move it to
          // the main list; DSH's own pin state is memory-only and would reset.
          let placement = null
          let placementDisposer = null
          let placementStopped = false
          const applySidebarPlacement = (next) => {
            const mode = normalizeSidebarPlacement(next)
            if (placement === mode && placementDisposer !== null) return
            if (placementDisposer !== null) {
              try { placementDisposer() } catch { /* already disposed */ }
              placementDisposer = null
            }
            placement = mode
            if (mode === 'sidebar') {
              // The id doubles as the keyed `main` panel, so selecting the row
              // renders PanelShell.
              placementDisposer = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 40,
                locale: NS,
                label: () => t('panel.title'),
              }, PanelIcon))
            } else {
              placementDisposer = ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
                name: 'sidebar.panellist.actions',
                id: 'stt-hant:entry',
                order: -10,
                locale: NS,
              }, SidebarMoreEntry))
            }
            publishSidebarPlacement(mode)
          }
          sidebarPlacementController = { set: applySidebarPlacement }
          applySidebarPlacement(sidebarPlacement)
          if (typeof fetch === 'function') {
            void (async () => {
              try {
                const payload = await fetchJson('/stt-hant/ui-settings')
                if (!placementStopped) applySidebarPlacement(payload?.settings?.sidebarPlacement)
              } catch { /* keep the safe More default while the host is unavailable */ }
            })()
          }
          dispose.push(ctx.effect(() => {
            if (typeof window.addEventListener !== 'function') return () => {}
            // One listener for every input device: a remote button arrives here
            // exactly like a keyboard key, so a remote binding is not a
            // prerequisite for recording from the microphone.
            const onDown = (event) => {
              // The key-test area logs every press the window receives, before
              // any binding looks at it: that is the whole point of the page.
              keyProbe.record('page', {
                down: true,
                key: event.key,
                code: event.code,
                label: `${modifierText(event)}${event.key === ' ' ? 'Space' : event.key}`,
                detail: `${event.code}${event.repeat ? ' · repeat' : ''}`,
              })
              // The global helper already saw this press and delivered it over
              // the event stream; handling it twice would start and stop the
              // same recording in one keystroke.
              if (globalKeysOwnInput()) return
              if (recordingKeys.handleDown(event)) {
                event.preventDefault()
                event.stopPropagation()
              }
            }
            const onUp = (event) => {
              keyProbe.record('page', {
                down: false,
                key: event.key,
                code: event.code,
                label: `${modifierText(event)}${event.key === ' ' ? 'Space' : event.key}`,
                detail: event.code,
              })
              // No early return while the helper owns the keyboard: Windows
              // swallows a hotkey's *press*, but the focused window still gets
              // the release, and that release is what ends push-to-talk. For a
              // watched key the helper reports the release as well, and the
              // second one is a no-op because the hold is already cleared.
              if (recordingKeys.handleUp(event)) {
                event.preventDefault()
                event.stopPropagation()
              }
            }
            window.addEventListener('keydown', onDown, true)
            window.addEventListener('keyup', onUp, true)
            return () => {
              window.removeEventListener('keydown', onDown, true)
              window.removeEventListener('keyup', onUp, true)
              micSession.cancel()
            }
          }, 'dsh-stt-hant: recording keys'))
          dispose.push(ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
          }, PanelShell)))
          // Composer control: shows the plugin-wide runtime's state and offers
          // this composer's insertion target for finished utterances.
          dispose.push(ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
            name: 'conversation.input.left',
            id: 'stt-hant-remote-voice',
            order: 40,
            locale: NS,
          }, RemoteVoiceControl)))
          return () => {
            placementStopped = true
            if (placementDisposer !== null) {
              try { placementDisposer() } catch { /* already disposed */ }
              placementDisposer = null
            }
            if (sidebarPlacementController?.set === applySidebarPlacement) sidebarPlacementController = null
            for (const stop of dispose.reverse()) stop()
          }
        }, 'dsh-stt-hant: sidebar console')
      },
    }
  },
})
