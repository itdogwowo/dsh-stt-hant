# dsh-stt-hant

Traditional Chinese for DSH voice input, plus a sidebar console to test it and bind a Bluetooth remote.

`SenseVoice（繁體）` is one more speech provider beside the built-in local
SenseVoice: recognition is unchanged, only the finished transcript is converted
from Simplified to Traditional. The sidebar entry opens a console that records a
sample, shows the raw and converted text side by side, plays the recording back,
and binds one set of recording keys that works from the keyboard or from a
Bluetooth remote.

- Host: recognition always runs on the shipped `sensevoice-local` model first;
  `sensevoice-hant` is a thin provider that applies the (panel-editable)
  Simplified → Traditional step, and the console applies that same step after
  every recognition instead of choosing a different recognizer.
- Conversion is its own setting: enable/disable, `s2hk`/`s2twp`/`s2tw`/`s2t`,
  and a glossary, editable live in the console's “Traditional conversion” card
  (persisted in `~/.dsh/cache/dsh-stt-hant/convert.json`).
- Recording keys work in two modes: in-window (the page listens to `keydown`, so
  DSH must have focus) and **global** (Windows only): the panel hands its
  bindings to the host, which registers just those keys with Windows
  (`RegisterHotKey` through `native/global-key.cs`). The helper never sees any
  other key — that is the point: reading the whole keyboard is the shape of a
  keylogger and managed machines quarantine it, while subscribing to one
  shortcut is an ordinary thing every launcher does. A hotkey reports press
  only, so an ordinary key is press-once/again; a lone modifier (the remote's
  right Ctrl) cannot be a hotkey at all, so the helper instead asks Windows
  about that one key every 30 ms, which reports press *and* release (holding
  works) and never swallows it.
  If the compiled helper is quarantined anyway, the host falls back to the same
  protocol implemented in Python (`native/global-key.py`), which needs no
  executable. The page listener steps aside while the stream is live, so one
  press never records twice.
- Client: `sidebar.panellist` entry + `main` panel, using the existing
  `ctx.remote.speech` calls. Plain-JS module factory, no build step. The console
  is split into three areas — **Use** (microphone + test recording + results),
  **Settings** (recording keys, output, recognizers, Traditional conversion) and
  **Advanced** (remote binding, remote microphone, diagnostics) — with a summary
  strip that jumps to whichever area owns microphone, key, output or region.
  Text goes through the Client locale service (`stt-hant`, Traditional Chinese +
  English); colours use `--dsw-alias-*` tokens only.

See [docs/DETAIL.md](docs/DETAIL.md) for usage, the variant table, the remote
control's limits, and the known boundaries (it is a lexical conversion, not a
translation). Past incidents and the rules they produced live in
[docs/PITFALLS.md](docs/PITFALLS.md).

## Without a remote

The remote is optional. The plugin's core is the Traditional Chinese recognizer,
and it works in three situations without any remote at all:

1. **Recording keys: one row per action, two keys per row.** The **Settings** tab's
   "Recording keys" card binds the "Start and stop" action (and an optional stop
   key). A row takes **two keys** — one for the keyboard (an F-key) and one for
   the remote (its voice button is a bare right Ctrl) — and either one triggers.
   A Bluetooth remote is just another keyboard to the OS, so **no remote binding
   is required**. The card shows the current input device; the keys record with
   that microphone, transcribe, convert to Traditional Chinese and insert the
   result into the draft (or type it into the focused window, or copy it). Push
   to talk is available, and the bindings live in the page's localStorage.
   **Each microphone keeps its own recording key**: the keys in this card belong
   to the system microphone, and the "Remote microphone (ATVV)" card in the
   **Advanced** tab has its own row for the remote's microphone. A key belongs to
   exactly one of them.
2. **Built-in voice input.** Pick `SenseVoice（繁體）` in DSH's voice input
   settings (設定 → 語音輸入 → 識別服務), or use the console's "Recognizers"
   card, which writes the same DSH setting. The composer's own microphone button
   then returns Traditional Chinese. Recognition is still the shipped local
   SenseVoice; the plugin only adds the conversion step.
3. **The test recorder.** The **Use** tab records with the system microphone and
   shows the raw and converted text side by side, so the whole chain can be tried
   without touching a remote. It uses the same microphone picker as the recording
   keys.

The console is split into three tabs instead of one long column: **Use** (pick a
microphone, record a sample, read the result), **Settings** (recording keys,
output, recognizers, Traditional conversion with a plain-language region picker)
and **Advanced** (remote binding, remote microphone, diagnostics). A summary strip
stays visible across tabs — microphone → recording key → output, plus the region —
and each item jumps to the area that owns it. Folded details keep the long
explanations out of the way, and the tab choice is remembered.

The composer's small control reports the current input device and the recording
key instead of a remote status: with only a microphone it is a complete setup.
The remote microphone (ATVV) and the remote-binding card are optional extras on
top of this.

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
  Bluetooth settings first, then scan and bind it under "Remote binding" in the
  console (only the RC003 identity is listed; other models come later). This
  binding is not needed for the system-microphone recording keys.
- The sidebar console gets a "Remote microphone (ATVV)" card: enable once, hold
  the remote voice key, speak, release — the new utterance is transcribed
  automatically with the selected recognizer. That card carries the remote
  microphone's **own recording key**: while ATVV is connected the plugin treats
  the bound key as the remote's voice button and does not also start the system
  microphone, so one press never records (and inserts) the same words twice. With
  ATVV off or unavailable the key falls back to the microphone chosen in the
  console, so it keeps working.
- A compact control in the composer shows the current input device and recording
  key, keeps the remote-mic pipeline alive while you are in a conversation, and
  inserts the finished transcript into the draft (falling back to the clipboard
  if the draft changed), so the remote works without opening the console.
- The recording keys do not care where the key event came from: a paired
  remote's buttons reach the page as ordinary keyboard events, so the same
  binding records from the keyboard or the remote, with the microphone selected
  in the console.
- The console is also a first-class, calm developer-tool page: hairline cards,
  a 4/8 spacing rhythm, one primary CTA per section, theme-token states and
  keyboard-visible focus. Its three areas (Use / Settings / Advanced) keep the
  everyday path in front and the long explanations folded away.
- The remote microphone follows the same shape as the built-in voice input, but
  the host does the work: the helper's release event starts recognition on the
  host (read the WAV, transcribe once with the selected DSH provider, apply the
  conversion), and the finished transcript reaches the composer over the plugin's
  server-sent event stream, so the client inserts it without a round trip. The
  stream stays open for the life of the page — a GET request's own `close` event
  fires immediately, so only the response's close ends the stream. On this
  machine the local SenseVoice inference measures ~40–60 ms for 1–2 s of audio
  once the worker is loaded.
- The bundle patch pins the recognizer to `idleTimeoutMs: 0` (worker never
  unloads while idle) with `threads: 6`, and `keepModelWarm` still re-warms any
  `standby` fallback.
- The **About** card in the Advanced tab shows the client and host bundle
  versions, and the panel shows the recognizer phase plus a per-utterance latency
  breakdown, so a stale bundle or a cold model is visible instead of guessed.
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

Then restart DSH (the host module is cached at boot) and pick
`SenseVoice（繁體）` under 設定 → 語音輸入 → 識別服務.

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
| `client.js` | Sidebar console (Use / Settings / Advanced areas: recording, keys, output, recognizers, conversion, remote) and the composer control |
| `native/atvv-capture.swift` | macOS ATVV capture helper (CoreBluetooth) |
| `native/atvv-capture.cs` | Windows ATVV capture helper (WinRT GATT) |
| `lib/native-bridge.js` | Host-side helper lifecycle: compile per platform, spawn, JSON lines, WAV spool |
| `test/` | `node --test` suites (host conversion/provider + client smoke) |
| `docs/DETAIL.md` | Usage, variant table, remote limits, boundaries |
| `docs/PITFALLS.md` | Incidents and the rules they produced |
