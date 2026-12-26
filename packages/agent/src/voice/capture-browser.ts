// spec/agent/voice/clientAudio.md, "The capture keeps a bounded prefix in arrival order while the meter keeps counting"; spec/agent/voice/clientAudio.md, "A WAV holds every sample in order as mono PCM16 behind a 44-byte header"
import type { CaptureAudioPort } from "./capture.vibe"

const captureProcessorName = "eliza-capture-samples"

export const browserCaptureAudio: CaptureAudioPort<MediaStream, AudioContext> = {
  open: (sampleRate) => new AudioContext({ sampleRate }),
  samples: (context, receive) => {
    const node = new AudioWorkletNode(context, captureProcessorName, { channelCount: 1, channelCountMode: "explicit" })
    let flushWaiters: Array<() => void> = []
    node.port.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data === "flushed") {
        const waiters = flushWaiters
        flushWaiters = []
        for (const resolve of waiters) resolve()
        return
      }
      receive(event.data)
    }
    return {
      node,
      flush: () => new Promise<void>((resolve) => {
        flushWaiters.push(resolve)
        node.port.postMessage("flush")
      }),
      stop: () => {
        node.port.onmessage = null
        const waiters = flushWaiters
        flushWaiters = []
        for (const resolve of waiters) resolve()
        node.port.postMessage("stop")
        node.port.close()
      },
    }
  },
}
