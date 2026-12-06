import { InferenceSession, Tensor } from 'onnxruntime-web/webgpu';
import { initializeOrtRuntime } from './engines';
import { gpuSense } from './models';
import type { Language } from './protocol';
import { createSenseFrontend, decodeSenseVoice, senseFeatureSize, senseVocabulary } from './sensevoice-frontend';
import { requireAsset } from './storage';

const languageIds: Partial<Record<Language, number>> = { zh: 3, en: 4, yue: 7, ja: 11, ko: 12 };
const control = (value: number) => new Tensor('int32', Int32Array.of(value), [1]);

export async function openGpuSenseVoice(language: Language) {
  const [weights, cmvn, tokens] = await Promise.all(gpuSense.assets.map(requireAsset));
  const features = createSenseFrontend(await cmvn.text());
  const vocabulary = senseVocabulary(await tokens.text());
  await initializeOrtRuntime();
  const session = await InferenceSession.create(await weights.arrayBuffer(), {
    executionProviders: ['webgpu'],
    graphOptimizationLevel: 'basic',
  });
  const languageControl = control(languageIds[language] ?? 0);
  const normalization = control(14);
  return async (pcm: Float32Array) => {
    const values = features(pcm);
    if (!values.length) return '';
    const frames = values.length / senseFeatureSize;
    const { ctc_logits: logits, encoder_out_lens: length } = await session.run({
      speech: new Tensor('float32', values, [1, frames, senseFeatureSize]),
      speech_lengths: control(frames),
      language: languageControl,
      textnorm: normalization,
    });
    const rows = Number(length.data[0]);
    if (!(logits.data instanceof Float32Array) || logits.dims.at(-1) !== vocabulary.length ||
      !Number.isInteger(rows) || rows < 4 || rows > logits.dims[1]) {
      throw new Error('SenseVoice 返回的识别结果格式无效。');
    }
    return decodeSenseVoice(logits.data, rows, vocabulary);
  };
}
