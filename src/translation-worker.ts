import { openTranslator } from './engines';
import type { TranslationWorkerInput, TranslationWorkerOutput } from './protocol';

let engine: Awaited<ReturnType<typeof openTranslator>> | undefined;
const send = (result: TranslationWorkerOutput) => self.postMessage(result);

self.onmessage = async ({ data }: MessageEvent<TranslationWorkerInput>) => {
  try {
    if (data.type === 'load') {
      engine = await openTranslator(data.model, data.device, data.prefix);
      send({ text: '' });
    } else {
      if (!engine) throw new Error('翻译模型尚未加载。');
      send({ text: await engine.translate(data.text) });
    }
  } catch (error) {
    send({ error: error instanceof Error ? error.message : String(error) });
  }
};
