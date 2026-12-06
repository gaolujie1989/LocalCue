import type { Asr, Language, Settings } from './protocol';

export const senseRoot = 'https://huggingface.co/cormort/sherpa-sensevoice/resolve/3b7569e74597c49830c6d7c657d2d5d5ef035627/';
const ortVersion = '1.31.0-dev.20260914-8d85527a0';

export interface Asset {
  key: string;
  name: string;
  url: string;
  bytes?: number;
  contentPrefix?: string;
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
  title: 'SenseVoice Small INT8（CPU）',
  assets: [
    { ...asset(senseRoot, 'sherpa-onnx-wasm-main-vad-asr.wasm'), bytes: 11_722_172 },
    {
      ...asset(senseRoot, 'sherpa-onnx-wasm-main-vad-asr.data'),
      bytes: 239_549_735,
      contentPrefix: '<unk> 0\n<s> 1\n</s> 2\n',
    },
  ],
};

const gpuSenseRoot = 'https://huggingface.co/neavo/SenseVoiceSmall-ONNX-WebGPU-W8A32/resolve/1006fa8a2b61075b3797ad211783caf418554b22/';
export const gpuSense = {
  id: 'sensevoice-webgpu',
  title: 'SenseVoice Small（WebGPU）',
  assets: [
    { ...asset(gpuSenseRoot, 'model.w8a32.onnx'), bytes: 267_521_956 },
    { ...asset(gpuSenseRoot, 'am.mvn'), bytes: 11_203, contentPrefix: '<Nnet>' },
    { ...asset(gpuSenseRoot, 'tokens.txt'), bytes: 315_894, contentPrefix: '<unk> 0\n<s> 1\n</s> 2\n' },
  ],
};

export const ort = {
  id: 'ort',
  title: 'ONNX Runtime（CPU / WebGPU）',
  assets: [asset('https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ortVersion + '/dist/', 'ort-wasm-simd-threaded.asyncify.wasm')],
};

export const whisper = transformer('Whisper Base 多语种', 'whisper-base', '64da57285918e20ea79ea5c88eed7197933abaa8', [...sharedFiles, 'preprocessor_config.json']);
export const english = transformer('英语 → 简体中文', 'opus-mt-en-zh', '046f55aec303cdee3e0318604406d4df20f1e8ea');
const directModelRelease = 'https://github.com/gaolujie1989/LocalCue/releases/download/translation-models-v1/';

function directTranslation(language: 'ja' | 'ko', title: string, revision: string): Model {
  const name = 'opus-mt-' + language + '-zh';
  const id = 'shun89/' + name;
  const root = 'https://huggingface.co/' + id + '/resolve/' + revision + '/';
  return {
    id, title, revision,
    assets: sharedFiles.map(path => {
      const file = asset(root, path);
      const nameOnRelease = name + '-' + file.name;
      return { key: file.key, name: nameOnRelease, url: directModelRelease + nameOnRelease };
    }),
  };
}

const translations = {
  en: english,
  ja: directTranslation('ja', '日语 → 简体中文', '0728b51b9be02330f7bce262a4d47f611fd3a2a4'),
  ko: directTranslation('ko', '韩语 → 简体中文', '8870b77c0d82921af4dbbad4255fe3db5db93e99'),
};

const gpuModelRelease = 'https://github.com/gaolujie1989/LocalCue/releases/download/translation-gpu-v1/';

function gpuTranslation(model: Model): Model {
  const id = model.id + '-webgpu';
  return {
    id, revision: model.revision, title: model.title + '（WebGPU Q4）',
    assets: model.assets.map(file => {
      const variant = file.key.replace('/' + model.id + '/', '/' + id + '/').replace('_quantized.onnx', '_q4.onnx');
      const fileName = file.name.replace('_quantized.onnx', '_q4.onnx');
      const url = !fileName.endsWith('.onnx') ? file.url : model.id === english.id
        ? file.url.replace('_quantized.onnx', '_q4.onnx')
        : gpuModelRelease + fileName;
      return { ...file, key: variant, name: fileName, url };
    }),
  };
}

const gpuTranslations = {
  en: gpuTranslation(translations.en), ja: gpuTranslation(translations.ja), ko: gpuTranslation(translations.ko),
};

export const allModels: readonly Model[] = [
  ort, gpuSense, ...Object.values(gpuTranslations), sense, ...Object.values(translations), whisper,
];

export function modelTitle(model: Model): string {
  return Object.values(translations).includes(model) ? model.title + '（CPU Q8）' : model.title;
}

export const languages: Record<Language, string> = {
  en: '英语', ja: '日语', ko: '韩语', zh: '普通话', yue: '粤语', de: '德语',
};

export function supportsTranslation(language: Language): language is keyof typeof translations {
  return language === 'en' || language === 'ja' || language === 'ko';
}

export function translationModel({ translate, language }: Settings): Model | undefined {
  if (translate && supportsTranslation(language)) return translations[language];
}

export function gpuTranslationModel({ translate, translationDevice, language }: Settings): Model | undefined {
  if (translate && translationDevice !== 'wasm' && supportsTranslation(language)) return gpuTranslations[language];
}

export function supportsAsr(model: Asr, language: Language): boolean {
  return model === 'sensevoice' ? language !== 'de' : language !== 'yue';
}

export function recommendedAsr(language: Language): Asr {
  return supportsAsr('sensevoice', language) ? 'sensevoice' : 'whisper';
}

export const asrEvaluationUrl = 'https://transcriber.tools.ryusei.io/en/models';

// Third-party tests used 100 read-aloud utterances per language. The runtime
// and builds differ from LocalCue, so the rates are only reference values.
export const asrErrorRates: Partial<Record<Language, {
  metric: 'CER' | 'WER';
  sensevoice: number;
  whisper: number;
}>> = {
  en: { metric: 'WER', sensevoice: 9.0, whisper: 11.5 },
  ja: { metric: 'CER', sensevoice: 8.6, whisper: 26.3 },
  ko: { metric: 'CER', sensevoice: 7.9, whisper: 13.7 },
};

export function recognitionModels({ asr, asrDevice }: Settings): Model[] {
  if (asr === 'whisper') return [whisper, ort];
  return asrDevice === 'wasm' ? [sense] : [gpuSense, ort, sense];
}

export function selectedModels(settings: Settings): Model[] {
  const translation = translationModel(settings);
  const gpu = gpuTranslationModel(settings);
  const recognition = recognitionModels(settings);
  return [
    ...recognition,
    ...(translation && !recognition.includes(ort) ? [ort] : []),
    ...(gpu ? [gpu] : []),
    ...(translation ? [translation] : []),
  ];
}
