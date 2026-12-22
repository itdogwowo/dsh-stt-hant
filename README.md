# dsh-stt-hant

Traditional Chinese for DSH voice input, plus a sidebar console to test it and bind a Bluetooth remote.

`SenseVoice（繁體）` is one more speech provider beside the built-in local
SenseVoice: recognition is unchanged, only the finished transcript is converted
from Simplified to Traditional. It is not listed in the console — one
**Traditional output** switch turns the conversion on and points DSH's built-in
microphone at it. The sidebar entry opens a console that records a
sample, shows the raw and converted text side by side, plays the recording back,
and binds one set of recording keys that works from the keyboard or from a
Bluetooth remote. By default its launcher sits inside the sidebar's **More**
menu (so it does not take a full-time panel row); a switch in the console's
**Settings** tab moves it back to the main sidebar list and remembers the choice.

- Host: recognition always runs on the shipped `sensevoice-local` model first;
  `sensevoice-hant` is a thin provider that applies the (panel-editable)
  Simplified → Traditional step, and the console applies that same step after
  every recognition instead of choosing a different recognizer.
- Conversion is its own setting: on/off, `s2hk`/`s2twp`/`s2tw`/`s2t`,
  and a glossary, editable live in the console's “Traditional output” card
  (persisted in `~/.dsh/cache/dsh-stt-hant/convert.json`).
- Punctuation: the recognizer punctuates as it speaks, so one dictation often
  arrives as several fragments (“…才。 好用。”). Before the text is inserted or
  pasted, **every** `。` (and `．`) is removed together with the space around
  it, so the fragments join into one run; other marks are only trimmed at the
  end and de-duplicated. ASCII `.` is trimmed only in a trailing position —
  decimals, domains and English keep theirs.
- Recording keys work in two modes: in-window (the page listens to `keydown`, so
  DSH must have focus) and **global**: the panel hands its bindings to the host,
  which asks a small native helper to watch exactly those keys.
  - **Windows** (`native/global-key.cs`) registers them with `RegisterHotKey`.
    The helper never sees any other key — that is the point: reading the whole
    keyboard is the shape of a keylogger and managed machines quarantine it,
    while subscribing to one shortcut is an ordinary thing every launcher does.
    A hotkey reports press only, so an ordinary key is press-once/again; a lone
    modifier (the remote's right Ctrl) cannot be a hotkey at all, so the helper
    instead asks Windows about that one key every 30 ms, which reports press
    *and* release (holding works) and never swallows it. If the compiled helper
    is quarantined anyway, the host falls back to the same protocol implemented
    in Python (`native/global-key.py`), which needs no executable.
  - **macOS** (`native/global-key.swift`) installs a listen-only `CGEventTap`,
    which is the only way the OS exposes key presses from other apps. A tap sees
    the whole keyboard, so the helper filters *inside itself* and writes only
    the bound keys to its stdout: the DSH process never receives the rest, and
    `listenOnly` means nothing is swallowed or rewritten. Press and release both
    arrive, so push-to-talk works for any key, including the remote's lone right
    Ctrl. The tap needs the one-time **Input Monitoring** permission (System
    Settings › Privacy & Security › Input Monitoring); the helper asks for it,
    says exactly what is missing, and starts watching as soon as it is granted.
    The Swift helper is compiled on first use with the system `swiftc`
    (Command Line Tools), into the same content-addressed cache as the other
    helpers.
  The page listener steps aside while the stream is live, so one press never
  records twice.
- Client: `main` panel plus a launcher that is either a `sidebar.panellist`
  row or, by default, a `sidebar.panellist.actions` row in the sidebar's
  **More** menu; using the existing `ctx.remote.speech` calls. Plain-JS module
  factory, no build step. The console
  has three setting areas — **Features** (a test recording: which microphone it
  records from, the record button, the transcript, and one “where the text goes”
  choice — the draft, the focused window or the clipboard), **Devices** (one
  input-priority choice — the remote or the system microphone — then the system
  microphone and the optional remote microphone, each with its own recording
  key; the system card also holds that key's mode — toggle or push-to-talk — and
  its listening scope) and **Settings** (the recognizer and its language, one
  Traditional-output switch with the region picker and the glossary, the
  entry-position switch, and the versions) — plus one diagnostic area, **Key test**, which logs every capture
  path for the remote's buttons. The two microphones never record together: a
  press opens exactly one of them, and a remote stream cancels a system
  recording of the same moment.
  A summary strip above the tabs jumps to wherever the microphone, the key, the
  output or the region is changed. Text goes through the Client locale service
  (`stt-hant`, Traditional Chinese + English); colours use `--dsw-alias-*`
  tokens only.

See [docs/DETAIL.md](docs/DETAIL.md) for usage, the variant table, the remote
control's limits, and the known boundaries (it is a lexical conversion, not a
translation). Past incidents and the rules they produced live in
[docs/PITFALLS.md](docs/PITFALLS.md).

## Without a remote

The remote is optional. The plugin's core is the Traditional Chinese recognizer,
and it works in three situations without any remote at all:

1. **One recording key per microphone.** The **Devices** tab's “System
   microphone” card binds the key that starts and stops a recording. The row
   takes **two keys** — one for the keyboard (an F-key) and one for the remote
   (its voice button is a bare right Ctrl) — and either one triggers.
   A Bluetooth remote is just another keyboard to the OS, so **no remote binding
   is required**. The same card holds the two properties of that key: its
   *recording mode* (toggle, or push to talk) and its *listening scope* (only
   while DSH is focused, or system-wide). **Push-to-talk on Windows:** a system
   hotkey never reports the release, but Windows swallows only the *press* — the
   focused window still receives the key-up. So holding a hotkey-recorded key
   works while DSH is in front (the helper starts the take, the window's key-up
   ends it); from another program no release arrives, so a second press stops it.
   Bind a lone modifier such as the remote's right Ctrl if you want holding to
   work everywhere — that watched path reports both edges itself. The keys record
   with the selected microphone, transcribe, convert to Traditional Chinese and
   deliver the text to the chosen output — the DSH draft, the focused window, or
   the clipboard.
   **System-wide owns the destination:** a draft sits behind the window you are
   dictating from, so while the key is system-wide the text is pasted into
   whatever you are using (any field inside DSH included) and the draft is not
   offered; set the scope back to “Only while DSH is focused” and the stored
   draft returns. macOS pastes through `native/textin.swift` and needs the
   one-time **Accessibility** grant (System Settings › Privacy & Security ›
   Accessibility, tick DeepSeek Harness) before its first paste; the card says
   so where the destination is chosen. A “stop while recording” key bound by an earlier release
   keeps working and is listed, folded, under *About these keys*.
   **Each microphone keeps its own recording key**: the “Remote microphone
   (ATVV)” card in the same tab has its own row for the remote's microphone. A
   key belongs to exactly one of them. That row's note answers one question —
   what *this key* does: only the remote's own button (a lone modifier, usually
   right Ctrl) can make the remote start streaming, so a keyboard key bound there
   records with the system microphone and the row says so instead of claiming the
   remote.
   **Only one microphone records at a time.** The **Devices** tab's “Input
   priority” card picks which path stays armed — the remote by default, falling
   back to the system microphone when it cannot connect (use whatever is
   available); choosing the system microphone stops the remote microphone
   instead of leaving it to capture the same words in the background.
   **Which microphone?** The summary strip names the one that will record the
   next words (the remote while it is armed), and the Features tab adds a *last
   take* line naming the one that actually recorded the previous take — recorded
   by the capture path itself, not inferred from the remote's connection state.
2. **Built-in voice input.** Turn on **Traditional output** in the console's
   **Settings** tab, or pick `SenseVoice（繁體）` in DSH's voice input
   settings (設定 → 語音輸入 → 識別服務): both write the same DSH setting, and
   the composer's own microphone button then returns Traditional Chinese.
   Recognition is still the shipped local SenseVoice; the plugin only adds the
   conversion step. The switch moves the built-in microphone only while it sits
   on a local recognizer — a provider you picked on purpose (a cloud one, say)
   is left as it is — and the line “DSH built-in microphone: …” under the
   switch says which one is in use.
3. **The test recorder.** The **Features** tab records with the system
   microphone and shows the transcript (with the conversion on: the Traditional
   result beside the Simplified source), so the whole chain can be tried without
   touching a remote. The card names the microphone it records from and has a
   **Change** button that opens the picker under **Devices**. Test injection and
   the timing numbers are folded away under the result.

The console is three setting areas plus a diagnostic one, instead of one long
column: **Features** (record a sample, read the result, choose where the text
goes), **Devices** (the input priority, then the system microphone with its key
and the optional remote microphone), **Settings** (the recognizer, Traditional
output with a plain-language region picker and a glossary, the entry-position
switch, and the versions) and
**Key test** (press every remote button and see which ones the plugin hears).
Every idea has exactly one control, in the one area that owns it. A summary
strip stays above the tabs — microphone → recording key → output, plus the
region — and each item jumps to the area where that thing is *changed*. Folded
details keep the long explanations out of the way, and the tab choice is
remembered (a remembered “advanced” tab from an earlier build opens
**Devices**).

The **Key test** area is an activity, not a setting: while it is open the
recording keys are paused (a press is logged, never recorded), and it shows the
three capture paths side by side — what the DSH window receives, what the
global-key helper reports (only the keys that are bound), and the remote's own
HID reports where that channel exists (macOS today). For every key it also asks
the host whether that key could be a system-wide trigger
(`POST /stt-hant/keys/classify` — it answers, it never registers anything, so
testing a key cannot swallow it), and **Copy result** puts the whole log on the
clipboard. A button you pressed that never appears there is exactly the one the
current capture paths miss.

Because a missing button cannot report itself, the same area runs a **guided
check**: it asks for one button at a time (Voice → Volume −), moves on as soon
as any path hears something, and only after a second quiet window records the
button as *not detected* (a sleeping remote swallows the press that wakes it, so
one silent window proves nothing). Each answer is appended to
`~/.dsh/cache/dsh-stt-hant/telemetry-client.jsonl` (`event: "probe-check"`), so
the record survives a reload and can be read back without trusting the screen.
While the page is open the helper also watches the keys Windows keeps for itself
(volume ±, mute, back/forward, play), which is the only way to find out whether
the OS reports them at all.

That check on an RC003 found the remote's TV button is `Backquote` and its menu
button is `ContextMenu`; both are now in the key map, so they work as
system-wide recording keys. The *back* and *volume ±* buttons arrive nowhere —
Windows keeps the volume keys and nothing reaches an application for them — so
they are the ones that would need the HID-reading path (the macOS helper already
reads the remote's own HID reports).

The composer's small control is one fixed chip — a microphone glyph and the
words “Voice input”. Activity changes only the glyph (a filled red microphone
while recording, a spinner while recognizing, a check when the text landed, an
alert on failure), so the composer row never changes width and the chip never
shows two competing statuses. The input device, the recording key and the source
of the last take are in its tooltip and in the console; the remote microphone's
transport state stays in the console card. The remote microphone (ATVV), binding
included, is an optional extra on top of this.

## Remote microphone

The remote's own microphone is not an OS audio endpoint (it streams over ATVV,
a private BLE GATT service), so it never shows up in the console's microphone
list. The plugin therefore ships a small native helper per platform:

- macOS: `native/atvv-capture.swift` (CoreBluetooth), compiled with the system
  Swift toolchain.
- Windows: `native/atvv-capture.cs` (WinRT GATT), compiled with the in-box C#
  compiler (`csc.exe`) against the Windows SDK's merged WinRT metadata.

- On first use the host compiles the helper into a plugin-owned cache directory —
  **no application is installed**, no BlackHole, no login item, no daemon.
- The helper connects to the remote, speaks ATVV, decodes the 16 kHz IMA/DVI
  ADPCM stream, and writes one WAV per hold-to-talk utterance.
- **It never outlives the host.** "Stop" in the card closes the helper's stdin
  (its normal shutdown path), then sends SIGTERM and SIGKILL three seconds later
  if it is still running; the host's exit hook does the same on a clean
  shutdown. The helper's pid is written to `<cache>/helper.pid`, so if the host
  is killed outright the next launch finds the leftover, confirms its owner is
  gone, and takes it down before spawning a new one. A helper owned by a still
  running host is left alone, so two DSH instances never fight over the remote.
- The remote is bound **manually** for its own microphone: pair it in the OS
  Bluetooth settings first, then scan and bind it in the console's “Remote
  microphone (ATVV)” card under **Devices** (only the RC003 identity is listed;
  other models come later). Scanning, binding, enabling and the remote's own
  voice key all live in that one card. This binding is not needed for the
  system-microphone recording keys.
- The sidebar console gets a "Remote microphone (ATVV)" card: enable once, hold
  the remote voice key, speak, release — the new utterance is transcribed
  automatically with the selected recognizer. That card carries the remote
  microphone's **own recording key**: while ATVV is connected the plugin treats
  the bound key as the remote's voice button and does not also start the system
  microphone, so one press never records (and inserts) the same words twice. With
  ATVV off or unavailable the key falls back to the microphone chosen in the
  console, so it keeps working.
- A compact control in the composer is one fixed “Voice input” chip whose glyph
  alone reports activity — recording, recognizing, inserted, failed — while the
  device and key live in its tooltip and the console. The plugin itself keeps
  the microphone and global-key event streams alive for its whole lifetime, so
  neither this chip nor the console has to be mounted: a recording key, the
  remote microphone and a focused text field on another DSH page all keep
  working. The chip is only a view of that runtime, and a finished transcript
  goes to the same destination as the recording keys (the draft, the focused
  window, or the clipboard, with the same fallbacks).
- The recording keys do not care where the key event came from: a paired
  remote's buttons reach the page as ordinary keyboard events, so the same
  binding records from the keyboard or the remote, with the microphone selected
  in the console.
- The console is also a first-class, calm developer-tool page: hairline cards,
  a 4/8 spacing rhythm, one primary CTA per section, theme-token states and
  keyboard-visible focus. Its three areas (Features / Devices / Settings) keep
  the everyday path in front and the long explanations folded away.
- The remote microphone follows the same shape as the built-in voice input, but
  the host does the work: the helper's release event starts recognition on the
  host (read the WAV, transcribe once with the selected DSH provider, apply the
  conversion), and the finished transcript reaches the composer over the plugin's
  server-sent event stream, so the client inserts it without a round trip. The
  stream stays open for the life of the page — a GET request's own `close` event
  fires immediately, so only the response's close ends the stream. On this
  machine the local SenseVoice inference measures ~40–60 ms for 1–2 s of audio
  once the worker is loaded.
- The **button owns the utterance**: one press is one WAV, and that whole
  recording goes to the recogniser. The bundle's VAD setting waits for five
  seconds of silence before splitting, because the upstream 0.3 s split was
  cutting words at the join mid-sentence (the recogniser lost 「同步的」 and
  「誤會」 in two recorded samples, while a whole-audio pass had them). VAD is
  still used to trim leading/trailing silence and its 30 s bound still applies.
- **The microphone is held only while recording**: each take acquires the
  stream with `getUserMedia` at start and stops its tracks as soon as the take
  stops, is cancelled, or fails. An idle console holds no `MediaStream`, so the
  macOS microphone indicator is off between recordings. Keeping the recognizer
  warm is separate from the microphone: the host's `keepModelWarm` and
  `idleTimeoutMs: 0` keep the model worker loaded without an open stream. The
  remote ATVV helper is a separate long-running process: it auto-connects at
  host boot and reconnects after a disconnect.
- The bundle patch pins the recognizer to `idleTimeoutMs: 0` (worker never
  unloads while idle) with `threads: 6`, and `keepModelWarm` still re-warms any
  `standby` fallback.
- The **About** card at the bottom of the **Settings** tab shows the client and
  host bundle versions; the recognizer card shows the model's phase, and the
  per-utterance latency breakdown is folded under the recording result, so a
  stale bundle or a cold model is visible instead of guessed.
- Key interception and remapping are the next step: capturing the remote's HID
  device so its keys stop acting like a normal keyboard needs the macOS Input
  Monitoring permission. On Windows this card is hidden for now; the remote's
  keys still reach the OS as ordinary keyboard input.
- Both backends are verified against a real RC003. The Windows port keeps the
  same protocol and JSON contract and completed a full run on Windows: pair →
  ATVV handshake → hold-to-talk → WAV → Traditional Chinese transcript.
- The remote only answers while it is awake. Windows reports `Unreachable` for a
  sleeping remote instead of waking it, so after a failed attempt the helper
  watches BLE advertisements and reconnects within about a second of the next
  key press; the panel shows "等待遙控器" while it waits. Press any key on the
  remote once to wake it.
- Windows specifics: the C# helper needs the Windows SDK's merged WinRT metadata
  (`Windows.winmd`); the plugin reports a clear error when it is missing. An
  endpoint-protection product that blocks "compile and run" (for example Cortex
  XDR's behavioral rule) may quarantine the helper on first use — whitelist the
  plugin cache directory, or prebuild `native/atvv-capture.exe` with
  `native/build.ps1` (or point `DSH_STT_HANT_HELPER` at a built binary) and the
  host spawns it without compiling. See [docs/PITFALLS.md](docs/PITFALLS.md).

Details, permissions, route paths, and the optional ESP32 hardware alternative:
[docs/DETAIL.md](docs/DETAIL.md#遙控器自己的麥克風atvv).

## Install

```sh
# macOS / Linux
dsh plugin --profile desktop add link:~/Documents/Git/Sourcetree/dsh-stt-hant

# Windows (PowerShell)
dsh plugin --profile desktop add link:C:\Users\<you>\Documents\code\git\dsh-stt-hant
```

Then restart DSH (the host module is cached at boot) and turn on **Traditional
output** in the console's **Settings** tab, or pick `SenseVoice（繁體）` under
設定 → 語音輸入 → 識別服務.

## Test

```sh
node --test        # host conversion/provider suites + client smoke suite
node --check client.js
```

## After a change

- `client.js` only: reload the DSH window (client HMR usually swaps the plugin
  in place, a reload always works). React state in the panel is discarded.
- `index.js` / `lib/*`: restart DSH; the host module is ESM-cached.

## Layout

| Path | Purpose |
|---|---|
| `index.js` | Host plugin: config normalization, provider registration |
| `lib/hant.js` | Simplified → Traditional, code/URL/path protection, glossary |
| `lib/provider.js` | The `sensevoice-hant` provider |
| `client.js` | Sidebar console (Features / Devices / Settings / Key test areas: test recording, output, microphones and their keys, recognizer, Traditional output, capture probe) and the composer control |
| `native/global-key.swift` | macOS global recording-key helper (listen-only event tap) |
| `native/global-key.cs` | Windows global recording-key helper (RegisterHotKey + modifier polling) |
| `native/atvv-capture.swift` | macOS ATVV capture helper (CoreBluetooth) |
| `native/atvv-capture.cs` | Windows ATVV capture helper (WinRT GATT) |
| `native/textin.swift` | macOS text injection helper (CGEventPost Cmd+V, pasteboard snapshot/restore) |
| `native/textin.cs` | Windows text injection helper (SendInput Ctrl+V, clipboard backup/restore) |
| `lib/native-bridge.js` | Host-side helper lifecycle: compile per platform, spawn, JSON lines, WAV spool |
| `test/` | `node --test` suites (host conversion/provider + client smoke) |
| `docs/DETAIL.md` | Usage, variant table, remote limits, boundaries |
| `docs/PITFALLS.md` | Incidents and the rules they produced |
