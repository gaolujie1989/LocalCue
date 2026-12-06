import { openTranslator } from './engines';
import type { InferenceWorkerInput, InferenceWorkerOutput } from './protocol';
import { openGpuSenseVoice } from './sensevoice-gpu';
import { useSharedModelCache } from './storage';

let translate: Awaited<ReturnType<typeof openTranslator>>['translate'] | undefined;
let transcribe: Awaited<ReturnType<typeof openGpuSenseVoice>> | undefined;
const send = (result: InferenceWorkerOutput) => self.postMessage(result);

self.onmessage = async ({ data }: MessageEvent<InferenceWorkerInput>) => {
  try {
    if (data.type === 'load-translation') {
      useSharedModelCache(data.cache);
      translate = (await openTranslator(data.model, data.device, data.prefix)).translate;
      send({ text: '' });
    } else if (data.type === 'load-sensevoice') {
      useSharedModelCache(data.cache);
      transcribe = await openGpuSenseVoice(data.language);
      send({ text: '' });
    } else if (data.type === 'transcribe') {
      if (!transcribe) throw new Error('识别模型尚未加载。');
      send({ text: await transcribe(data.pcm) });
    } else {
      if (!translate) throw new Error('翻译模型尚未加载。');
      send({ text: await translate(data.text) });
    }
  } catch (error) {
    send({ error: error instanceof Error ? error.message : String(error) });
  }
};
