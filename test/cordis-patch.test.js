import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

test('one remote-microphone button press stays one VAD segment', () => {
  // The upstream SenseVoice provider runs Silero VAD over each whole WAV. Its
  // old 0.3 s silence split cut words at the join (e.g. "同步的" vanished from
  // a 22 s recording that only had a short natural pause). A push-to-talk
  // utterance is already bounded by the button, so a split there is not useful.
  assert.match(patch, /minSilenceSeconds:\s*([0-9.]+)/)
  const seconds = Number(patch.match(/minSilenceSeconds:\s*([0-9.]+)/)[1])
  assert.ok(seconds >= 2, `minSilenceSeconds must bridge normal pauses (got ${seconds})`)
})

test('the local recogniser worker is kept resident', () => {
  assert.match(patch, /idleTimeoutMs:\s*0\b/)
})

test('the VAD accepts short push-to-talk takes', () => {
  const threshold = Number(patch.match(/vadThreshold:\s*([0-9.]+)/)[1])
  const minSpeech = Number(patch.match(/minSpeechSeconds:\s*([0-9.]+)/)[1])
  assert.ok(threshold <= 0.3, `vadThreshold should stay at or below 0.3 (got ${threshold})`)
  assert.ok(minSpeech <= 0.05, `minSpeechSeconds should stay at or below 0.05 (got ${minSpeech})`)
})
