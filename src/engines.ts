import { AutoModelForSeq2SeqLM, AutoTokenizer, env, pipeline, Tensor } from '@huggingface/transformers';
import { startSherpa } from 'inline:sherpa';
import ortGlue from 'inline:ort-glue';
import { ort, sense, whisper, type Model } from './models';
import { rate, type Settings } from './protocol';
import { readAsset, requireAsset } from './storage';

type Transcribe = (audio: Float32Array) => string | Promise<string>;
const localModelPath = 'localcue-cache://models/';
const entries = new Map<string, string>();
let initialization: Promise<void> | undefined;

function initializeOrt(model: Model) {
  const root = 'https://huggingface.co/' + model.id + '/resolve/' + model.revision + '/';
  for (const asset of model.assets) {
    entries.set(asset.key, asset.key);
    // Transformers.js checks local tokenizer metadata before it applies the pinned revision.
    if (asset.key.startsWith(root)) entries.set(localModelPath + model.id + '/' + asset.key.slice(root.length), asset.key);
  }
  return initializeOrtRuntime();
}

export function initializeOrtRuntime() {
  return initialization ??= configureOrt();
}

async function configureOrt() {
  const file = await requireAsset(ort.assets[0]);
  const backend = env.backends.onnx.wasm!;
  backend.numThreads = 1;
  backend.proxy = false;
  // ORT cannot infer a relative module URL from a Blob worker. The script already contains the module.
  backend.wasmPaths = { mjs: URL.createObjectURL(new Blob([ortGlue], { type: 'text/javascript' })) };
  backend.wasmBinary = await file.arrayBuffer();

  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  // A cache miss must fail locally even if Transformers.js attempts its local-file path.
  env.localModelPath = localModelPath;
  env.useBrowserCache = false;
  env.useFSCache = false;
  env.useCustomCache = true;
  env.customCache = {
    async match(key: string) {
      const assetKey = entries.get(key);
      if (!assetKey) return undefined;
      const file = await readAsset(assetKey);
      return file ? new Response(file) : undefined;
    },
    async put() {},
  };
}

const options = { dtype: 'q8', device: 'wasm', local_files_only: true } as const;

export async function loadCpuAsr(settings: Settings): Promise<Transcribe> {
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

  await initializeOrt(whisper);
  const recognizer = await pipeline('automatic-speech-recognition', whisper.id, { ...options, revision: whisper.revision });
  return async audio => {
    const result = await recognizer(audio, { language: settings.language, task: 'transcribe', max_new_tokens: 96 });
    return (Array.isArray(result) ? result[0]?.text : result.text)?.trim() ?? '';
  };
}

export async function openTranslator(model: Model, device: 'webgpu' | 'wasm', prefix: string) {
  await initializeOrt(model);
  const tokenizer = await AutoTokenizer.from_pretrained(model.id, { revision: model.revision, local_files_only: true });
  const languageToken = prefix ? tokenizer.convert_tokens_to_ids(prefix) : undefined;
  if (prefix && languageToken === undefined) throw new Error('翻译模型词表缺少简体中文语言标记。');
  const translator = await AutoModelForSeq2SeqLM.from_pretrained(model.id, {
    device, dtype: device === 'webgpu' ? 'q4' : 'q8', revision: model.revision, local_files_only: true,
    session_options: { graphOptimizationLevel: 'basic' },
  });
  return {
    async translate(text: string) {
      let inputs;
      if (languageToken !== undefined) {
        // Feed the Marian language tag as one token before the SentencePiece text.
        const ids = [languageToken, ...tokenizer.encode(text)];
        const dims = [1, ids.length];
        inputs = {
          input_ids: new Tensor('int64', BigInt64Array.from(ids, BigInt), dims),
          attention_mask: new Tensor('int64', new BigInt64Array(ids.length).fill(1n), dims),
        };
      } else inputs = tokenizer(text);
      const result = await translator.generate({ ...inputs, max_new_tokens: 128, num_beams: 1 });
      if (!(result instanceof Tensor)) throw new Error('翻译模型未返回文本 token。');
      return tokenizer.batch_decode(result, { skip_special_tokens: true })[0]?.trim() ?? '';
    },
  };
}
