import { env, pipeline } from '@huggingface/transformers';
import { startSherpa } from 'inline:sherpa';
import ortGlue from 'inline:ort-glue';
import { english, ort, sense, translationModels, whisper, type Model } from './models';
import { rate, type Settings } from './protocol';
import { readAsset, requireAsset } from './storage';

type Transcribe = (audio: Float32Array) => string | Promise<string>;
type Translate = (text: string) => Promise<string>;
type TranslationPipeline = (text: string, options: { max_new_tokens: number }) => Promise<{ translation_text: string }[]>;

async function initializeOrt(models: Model[]) {
  const file = await requireAsset(ort.assets[0]);
  const backend = env.backends.onnx.wasm!;
  backend.numThreads = 1;
  backend.proxy = false;
  // ORT cannot infer a relative module URL from a Blob worker. The script already contains the module.
  backend.wasmPaths = { mjs: URL.createObjectURL(new Blob([ortGlue], { type: 'text/javascript' })) };
  backend.wasmBinary = await file.arrayBuffer();

  const entries = new Set(models.flatMap(model => model.assets.map(asset => asset.key)));
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  // A cache miss must fail locally even if Transformers.js attempts its local-file path.
  env.localModelPath = 'localcue-cache://models/';
  env.useBrowserCache = false;
  env.useFSCache = false;
  env.useCustomCache = true;
  env.customCache = {
    async match(key: string) {
      if (!entries.has(key)) return undefined;
      const file = await readAsset(key);
      return file ? new Response(file) : undefined;
    },
    async put() {},
  };
}

const options = { dtype: 'q8', device: 'wasm', local_files_only: true } as const;

export async function loadAsr(settings: Settings): Promise<Transcribe> {
  if (settings.asr === 'sensevoice') {
    const [wasm, data] = await Promise.all(sense.assets.map(async asset => (await requireAsset(asset)).arrayBuffer()));
    const recognizer = await startSherpa(wasm, data, settings.language);
    return audio => {
      const stream = recognizer.createStream();
      try {
        stream.acceptWaveform(rate, audio);
        recognizer.decode(stream);
        return (recognizer.getResult(stream).text ?? '').trim();
      } finally {
        stream.free();
      }
    };
  }

  await initializeOrt([whisper, ...translationModels(settings)]);
  const recognizer = await pipeline('automatic-speech-recognition', whisper.id, { ...options, revision: whisper.revision });
  return async audio => {
    const result = await recognizer(audio, { language: settings.language, task: 'transcribe', max_new_tokens: 96 });
    return (Array.isArray(result) ? result[0]?.text : result.text)?.trim() ?? '';
  };
}

export async function loadTranslation(settings: Settings): Promise<Translate | undefined> {
  const models = translationModels(settings);
  if (!models.length) return;
  if (settings.asr === 'sensevoice') await initializeOrt(models);
  const translators: Array<{ run: TranslationPipeline; prefix: string }> = [];
  for (const model of models) {
    const translator = await pipeline('translation', model.id, { ...options, revision: model.revision });
    translators.push({
      run: translator as unknown as TranslationPipeline,
      prefix: model.id === english.id ? '>>cmn_Hans<< ' : '',
    });
  }
  return async text => {
    for (const { run, prefix } of translators) {
      const result = await run(prefix + text, { max_new_tokens: 128 });
      text = result[0]?.translation_text.trim() ?? '';
      if (!text) break;
    }
    return text;
  };
}
