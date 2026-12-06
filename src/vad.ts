import { measurePcm } from './probe';
import { rate, type AudioChunk } from './protocol';

const maxSamples = 6 * rate;
const endSilence = 0.5 * rate;
const minVoice = 0.2 * rate;
const preRoll = 0.15 * rate;
const postRoll = 0.15 * rate;

export class VoiceSegments {
  private chunks: AudioChunk[] = [];
  private preceding: AudioChunk | undefined;
  private sampleCount = 0;
  private silence = 0;
  private voice = 0;
  private noise = 0.0015;

  reset() {
    this.chunks = [];
    this.preceding = undefined;
    this.sampleCount = 0;
    this.silence = 0;
    this.voice = 0;
  }

  push(chunk: AudioChunk, rms = measurePcm(chunk.pcm).rms): AudioChunk | undefined {
    const active = rms > Math.max(0.003, this.noise * 2.5);
    if (!active) this.noise = this.noise * 0.95 + rms * 0.05;

    if (!this.chunks.length && !active) {
      this.preceding = chunk;
      return;
    }
    if (!this.chunks.length && this.preceding) {
      const pcm = this.preceding.pcm.subarray(-preRoll);
      this.chunks.push({ ...this.preceding, pcm, start: this.preceding.end - pcm.length / rate });
      this.sampleCount += pcm.length;
      this.preceding = undefined;
    }

    this.chunks.push(chunk);
    this.sampleCount += chunk.pcm.length;
    if (active) {
      this.voice += chunk.pcm.length;
      this.silence = 0;
    } else {
      this.silence += chunk.pcm.length;
    }
    if (this.silence >= endSilence || this.sampleCount >= maxSamples) return this.flush();
  }

  flush(): AudioChunk | undefined {
    let result: AudioChunk | undefined;
    if (this.voice >= minVoice) {
      const samples = this.sampleCount - Math.max(0, this.silence - postRoll);
      const pcm = new Float32Array(samples);
      let offset = 0;
      for (const chunk of this.chunks) {
        if (offset >= samples) break;
        const kept = chunk.pcm.subarray(0, samples - offset);
        pcm.set(kept, offset);
        offset += kept.length;
      }
      result = {
        pcm,
        start: this.chunks[0].start,
        end: this.chunks.at(-1)!.end - this.silence / rate,
      };
    }
    this.reset();
    return result;
  }
}
