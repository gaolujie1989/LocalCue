import { FFT } from 'localcue-fft';
import { rate } from './protocol';

const frameSize = 400;
const hop = 160;
const fftSize = 512;
const melBins = 80;
const stackSize = 7;
const stride = 6;
export const senseFeatureSize = melBins * stackSize;

const window = Float32Array.from({ length: frameSize }, (_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (frameSize - 1)));
const toMel = (hz: number) => 1127 * Math.log1p(hz / 700);
const melLow = toMel(20);
const melStep = (toMel(rate / 2) - melLow) / (melBins + 1);
const binMels = Float32Array.from({ length: fftSize / 2 }, (_, i) => toMel(i * rate / fftSize));
const melFilters = Array.from({ length: melBins }, (_, band) => {
  const left = melLow + band * melStep;
  const right = left + 2 * melStep;
  const start = binMels.findIndex(mel => mel > left);
  let end = start;
  while (end < binMels.length && binMels[end] < right) end++;
  return {
    start,
    weights: Float32Array.from(binMels.subarray(start, end), mel => Math.min(mel - left, right - mel) / melStep),
  };
});

export function createSenseFrontend(cmvn: string) {
  const vectors = [...cmvn.matchAll(/<LearnRateCoef>\s+\S+\s*\[([^\]]+)\]/g)]
    .map(match => Float32Array.from(match[1].trim().split(/\s+/), Number));
  const [shift, scale] = vectors;
  if (vectors.length !== 2 || vectors.some(vector => vector.length !== senseFeatureSize || !vector.every(Number.isFinite))) {
    throw new Error('SenseVoice 的 CMVN 参数无效。');
  }
  const fft = new FFT(fftSize);
  const frame = new Float32Array(fftSize);
  const spectrum = new Float64Array(fftSize * 2);
  const power = new Float32Array(fftSize / 2);

  return (pcm: Float32Array) => {
    const frames = 1 + Math.floor((pcm.length - frameSize) / hop);
    if (frames <= 0) return new Float32Array();
    const bank = new Float32Array(frames * melBins);
    for (let i = 0; i < frames; i++) {
      const start = i * hop;
      let mean = 0;
      for (let j = 0; j < frameSize; j++) mean += pcm[start + j];
      mean /= frameSize;
      let previous = pcm[start] - mean;
      for (let j = 0; j < frameSize; j++) {
        const sample = pcm[start + j] - mean;
        frame[j] = 32768 * (sample - 0.97 * previous) * window[j];
        previous = sample;
      }
      fft.realTransform(spectrum, frame);
      for (let j = 0; j < power.length; j++) {
        const real = spectrum[2 * j];
        const imag = spectrum[2 * j + 1];
        power[j] = real * real + imag * imag;
      }
      for (const [band, filter] of melFilters.entries()) {
        let energy = 0;
        for (let j = 0; j < filter.weights.length; j++) energy += filter.weights[j] * power[filter.start + j];
        bank[i * melBins + band] = Math.log(Math.max(energy, 2 ** -23));
      }
    }

    const packedFrames = Math.ceil(frames / stride);
    const output = new Float32Array(packedFrames * senseFeatureSize);
    for (let i = 0; i < packedFrames; i++) {
      for (let j = 0; j < stackSize; j++) {
        const index = Math.max(0, Math.min(frames - 1, i * stride + j - 3));
        for (let band = 0; band < melBins; band++) {
          const column = j * melBins + band;
          output[i * senseFeatureSize + column] = (bank[index * melBins + band] + shift[column]) * scale[column];
        }
      }
    }
    return output;
  };
}

export function senseVocabulary(data: string): string[] {
  return data.trimEnd().split(/\r?\n/).map((line, id) => {
    const delimiter = line.lastIndexOf(' ');
    if (delimiter < 1 || line.slice(delimiter + 1) !== String(id)) throw new Error('SenseVoice 的词表格式无效。');
    return line.slice(0, delimiter);
  });
}

export function decodeSenseVoice(logits: Float32Array, frames: number, vocabulary: string[]): string {
  const size = vocabulary.length;
  let previous = 0;
  const text: string[] = [];
  // The first four positions encode language, emotion, event and text normalization.
  for (let row = 4; row < frames; row++) {
    const start = row * size;
    let best = 0;
    for (let id = 1; id < size; id++) if (logits[start + id] > logits[start + best]) best = id;
    if (best && best !== previous && best > 2 && !vocabulary[best].startsWith('<|')) text.push(vocabulary[best]);
    previous = best;
  }
  return text.join('').replaceAll('▁', ' ').trim();
}
