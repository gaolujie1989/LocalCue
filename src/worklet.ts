declare const sampleRate: number;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

import { rate } from './protocol';

// A windowed integrator averages the input samples that overlap each output sample.
// It preserves phase between render blocks and never assumes a 48 kHz input.
class CaptureProcessor extends AudioWorkletProcessor {
  private readonly ratio = sampleRate / rate;
  private remaining = this.ratio;
  private sum = 0;
  private buffer = new Float32Array(rate * 0.15);
  private offset = 0;

  constructor() {
    super();
    this.port.onmessage = () => {
      this.remaining = this.ratio;
      this.sum = 0;
      this.offset = 0;
      this.port.postMessage('reset');
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0];
    if (!channels?.length) return true;

    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      sample /= channels.length;

      let available = 1;
      while (available > 1e-8) {
        const used = Math.min(available, this.remaining);
        this.sum += used * sample;
        this.remaining -= used;
        available -= used;
        if (this.remaining > 1e-8) continue;
        this.buffer[this.offset++] = this.sum / this.ratio;
        this.sum = 0;
        this.remaining = this.ratio;
        if (this.offset === this.buffer.length) {
          this.port.postMessage(this.buffer, [this.buffer.buffer]);
          this.buffer = new Float32Array(rate * 0.15);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('localcue-capture', CaptureProcessor);
