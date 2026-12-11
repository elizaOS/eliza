// spec/agent/voice/clientAudio.md, "Story: Record and play speech in the screen without losing a segment"; spec/agent/voice/clientAudio.md, "The capture keeps a bounded prefix in arrival order while the meter keeps counting"; spec/agent/voice/clientAudio.md, "A WAV holds every sample in order as mono PCM16 behind a 44-byte header"
import { Effect } from "effect"
import { assert, describe, it } from "vitest"
import { browserCaptureAudio, encodeMonoPcm16WavChunks, startCumulativeMicrophoneCapture } from "../src/index.vibe"

const blockSamples = 2048
const toneRms = Math.SQRT1_2
const toneRmsTolerance = 0.05

async function runToneCapture(sharedContext: AudioContext | undefined) {
  const sourceContext = new AudioContext()
  const destination = sourceContext.createMediaStreamDestination()
  const oscillator = sourceContext.createOscillator()
  oscillator.frequency.value = 440
  oscillator.connect(destination)
  oscillator.start()

  const sampleRate = sharedContext?.sampleRate ?? sourceContext.sampleRate
  const metered: Array<{ readonly level: number; readonly endSample: number; readonly sampleRate: number }> = []
  const previews: Array<{ readonly samples: number; readonly sampleRate: number; readonly wavBytes: number }> = []
  const toneMetered = Promise.withResolvers<void>()
  const firstPreview = Promise.withResolvers<void>()

  const capture = await Effect.runPromise(startCumulativeMicrophoneCapture({
    audio: browserCaptureAudio,
    stream: destination.stream,
    sampleRate,
    maxSeconds: 2,
    minimumNewSamples: blockSamples,
    previewIntervalMs: 50,
    speechThreshold: 0.001,
    ...(sharedContext === undefined ? {} : { sharedContext }),
    meter: (level, endSample, rate) => {
      metered.push({ level, endSample, sampleRate: rate })
      if (Math.abs(level - toneRms) < toneRmsTolerance) toneMetered.resolve()
    },
    onPreview: async (chunks, rate) => {
      const wav = await Effect.runPromise(encodeMonoPcm16WavChunks(chunks, rate))
      const samples = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
      previews.push({ samples, sampleRate: rate, wavBytes: wav.byteLength })
      firstPreview.resolve()
    },
  }))

  try {
    await Effect.runPromise(Effect.raceFirst(
      Effect.promise(() => Promise.all([toneMetered.promise, firstPreview.promise])),
      Effect.andThen(Effect.sleep("5 seconds"), Effect.fail(new Error("AudioWorklet capture did not meter the tone and offer a preview in Chromium"))),
    ))
    const snap = await capture.snapshot()
    return { capture, metered, previews, snap, sampleRate }
  } finally {
    capture.close()
    oscillator.stop()
    oscillator.disconnect()
    for (const track of destination.stream.getTracks()) track.stop()
    await sourceContext.close()
  }
}

describe("Browser voice capture in Chromium", () => {
  it("Captures live PCM blocks through AudioWorkletNode and encodes a WAV preview", async () => {
    const owned = browserCaptureAudio.open(16_000)
    assert.instanceOf(owned, AudioContext)
    const openedRate = owned.sampleRate
    await owned.close()
    assert.isAbove(openedRate, 0)

    const ownedRun = await runToneCapture(undefined)
    assert.isTrue(ownedRun.metered.some(({ level }) => Math.abs(level - toneRms) < toneRmsTolerance))
    assert.deepStrictEqual(
      ownedRun.metered.map(({ endSample, sampleRate }) => ({ endSample, sampleRate })),
      ownedRun.metered.map((_, index) => ({ endSample: (index + 1) * blockSamples, sampleRate: ownedRun.sampleRate })),
    )
    assert.isTrue(ownedRun.metered.every(({ level }) => level >= 0 && level <= 1))
    assert.isAbove(ownedRun.previews.length, 0)
    assert.strictEqual(ownedRun.previews[0].wavBytes, 44 + ownedRun.previews[0].samples * 2)

    const shared = browserCaptureAudio.open(16_000)
    try {
      const sharedRun = await runToneCapture(shared)
      assert.isAbove(sharedRun.previews.length, 0)
      assert.notStrictEqual(shared.state, "closed")
    } finally {
      await shared.close()
    }
  })
})
