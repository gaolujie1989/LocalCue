import type { Language, Settings } from './protocol';

export const senseRoot = 'https://huggingface.co/cormort/sherpa-sensevoice/resolve/3b7569e74597c49830c6d7c657d2d5d5ef035627/';
const ortVersion = '1.22.0-dev.20250409-89f8206ba4';

export interface Asset {
  key: string;
  name: string;
  url: string;
}

export interface Model {
  id: string;
  title: string;
  revision?: string;
  assets: Asset[];
}

function asset(root: string, path: string): Asset {
  const url = root + path;
  return { key: url, url, name: path.split('/').at(-1)! };
}

const sharedFiles = [
  'config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
];

function transformer(title: string, name: string, revision: string, files = sharedFiles): Model {
  const id = 'Xenova/' + name;
  const root = 'https://huggingface.co/' + id + '/resolve/' + revision + '/';
  return { id, title, revision, assets: files.map(path => asset(root, path)) };
}

export const sense = {
  id: 'sensevoice',
  title: 'SenseVoice Small INT8',
  assets: [
    asset(senseRoot, 'sherpa-onnx-wasm-main-vad-asr.wasm'),
    asset(senseRoot, 'sherpa-onnx-wasm-main-vad-asr.data'),
  ],
};

export const ort = {
  id: 'ort',
  title: 'ONNX Runtime WASM',
  assets: [asset('https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ortVersion + '/dist/', 'ort-wasm-simd-threaded.wasm')],
};

export const whisper = transformer('Whisper Base 多语种', 'whisper-base', '64da57285918e20ea79ea5c88eed7197933abaa8', [...sharedFiles, 'preprocessor_config.json']);
export const english = transformer('英语 → 简体中文', 'opus-mt-en-zh', '046f55aec303cdee3e0318604406d4df20f1e8ea');
const pivots = {
  ja: transformer('日语 → 英语', 'opus-mt-ja-en', '1a906cfaaf7c8f4193f67f5885c082aa6dbd9d16'),
  ko: transformer('韩语 → 英语', 'opus-mt-ko-en', 'd9fa1ac6008242100fecb4fff9b0a5917a1be81f'),
  de: transformer('德语 → 英语', 'opus-mt-de-en', '399dfd68706739fffd503f876093e455ae268a06'),
};

export const languages: Record<Language, string> = {
  en: '英语', zh: '普通话', yue: '粤语', ja: '日语', ko: '韩语', de: '德语',
};

export function translationModels({ translate, language }: Settings): Model[] {
  if (!translate || language === 'zh' || language === 'yue') return [];
  return language === 'en' ? [english] : [pivots[language], english];
}

export function selectedModels(settings: Settings): Model[] {
  const translations = translationModels(settings);
  return [
    settings.asr === 'sensevoice' ? sense : whisper,
    ...translations,
    ...(settings.asr === 'whisper' || translations.length ? [ort] : []),
  ];
}
