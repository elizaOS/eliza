// spec/agent/voice/clientAudio.md, "The capture keeps a bounded prefix in arrival order while the meter keeps counting"
const { AudioWorkletProcessor, registerProcessor } = globalThis
const blockSamples = 2048
const emptyInputs = [[new Float32Array(0)]]

class CaptureSamples extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Float32Array(blockSamples)
    this.filled = 0
    this.stopped = false
    this.port.onmessage = (event) => {
      if (event.data === "flush") {
        if (!this.stopped && this.filled > 0) {
          const partial = this.block.slice(0, this.filled)
          this.port.postMessage(partial, [partial.buffer])
          this.block = new Float32Array(blockSamples)
          this.filled = 0
        }
        this.port.postMessage("flushed")
        return
      }
      this.stopped = true
    }
  }

  process(inputs = emptyInputs) {
    const channel = inputs[0]?.[0]
    if (this.stopped) return false
    if (channel === undefined) return true
    for (const sample of channel) {
      this.block[this.filled++] = sample
      if (this.filled === blockSamples) {
        this.port.postMessage(this.block, [this.block.buffer])
        this.block = new Float32Array(blockSamples)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor("eliza-capture-samples", CaptureSamples)
