import { loadAsr } from './asr';
import { loadTranslation } from './translation';
import { canUseWebGpu, testWasm } from './probe';
import type { WorkerInput, WorkerOutput } from './protocol';
import { useSharedModelCache } from './storage';

const post = (message: WorkerOutput) => self.postMessage(message);
const description = (error: unknown) => error instanceof Error ? error.message : String(error);
let nextCue = 0;
let transcribe: Awaited<ReturnType<typeof loadAsr>> | undefined;
let translate: Awaited<ReturnType<typeof loadTranslation>>;

self.addEventListener('unhandledrejection', event => {
  const rejection = event as PromiseRejectionEvent;
  post({ type: 'error', message: description(rejection.reason) });
  rejection.preventDefault();
});

self.onmessage = async ({ data }: MessageEvent<WorkerInput>) => {
  if (data.type === 'probe') {
    try { await testWasm(); post({ type: 'wasm' }); }
    catch (error) { post({ type: 'error', message: 'WASM 无法启动。' + description(error) }); }
    if (data.checkGpu) post({ type: 'gpu', available: await canUseWebGpu() });
  } else if (data.type === 'load') {
    try {
      useSharedModelCache(data.cache);
      transcribe = await loadAsr(data.settings, message => post({ type: 'asr-backend', message }));
      try {
        translate = await loadTranslation(data.settings, (message, parallel = false) => post({ type: 'translation-backend', message, parallel }));
      }
      catch (error) { post({ type: 'translation-error', message: description(error) }); }
      post({ type: 'ready' });
    } catch (error) {
      post({ type: 'error', message: description(error) });
    }
  } else if (data.type === 'transcribe') {
    if (!transcribe) {
      post({ type: 'error', message: '识别模型尚未加载。' });
      return;
    }
    try {
      const { pcm, start, end } = data.segment;
      const text = await transcribe(pcm);
      const cue = text ? { id: ++nextCue, start, end, text } : undefined;
      post({ type: 'asr-result', generation: data.generation, cue });
    } catch (error) {
      post({ type: 'error', message: description(error) });
    }
  } else if (data.type === 'translate') {
    try {
      const translation = await translate?.(data.cue.text);
      const cue = translation ? { ...data.cue, translation } : undefined;
      post({ type: 'translation-result', generation: data.generation, cue });
    } catch (error) {
      translate = undefined;
      post({ type: 'translation-result', generation: data.generation, error: description(error) });
    }
  }
};
