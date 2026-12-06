import workerCode from 'inline:inference-worker';
import type { InferenceWorkerInput, InferenceWorkerOutput } from './protocol';
import { relaySharedModelCache } from './storage';

type LoadRequest = Extract<InferenceWorkerInput, { type: 'load-translation' | 'load-sensevoice' }>;
type RunRequest = Exclude<InferenceWorkerInput, LoadRequest>;

// Each client has one request in flight. An isolated worker can be reclaimed
// after an accelerator error without touching the CPU fallback runtime.
export async function openInferenceWorker(load: LoadRequest, label: string) {
  const url = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
  let worker: Worker;
  try { worker = new Worker(url, { type: 'module' }); }
  catch (error) { URL.revokeObjectURL(url); throw error; }

  async function request(message: InferenceWorkerInput, limit: number, transfer: Transferable[] = []) {
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(label + '响应超时。')), limit);
        const finish = (error?: Error, text = '') => {
          clearTimeout(timer);
          worker.onmessage = null;
          worker.onerror = null;
          if (error) reject(error);
          else resolve(text);
        };
        worker.onmessage = ({ data }: MessageEvent<InferenceWorkerOutput>) => {
          if ('error' in data) finish(new Error(data.error));
          else finish(undefined, data.text);
        };
        worker.onerror = event => {
          event.preventDefault();
          finish(new Error(event.message || label + ' Worker 无法运行。'));
        };
        try { worker.postMessage(message, transfer); }
        catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      });
    } catch (error) { worker.terminate(); throw error; }
  }

  const cache = relaySharedModelCache();
  try {
    if (cache) await request({ ...load, cache: cache.connection }, 120_000, [cache.connection.port]);
    else await request(load, 60_000);
  } finally {
    cache?.close();
    URL.revokeObjectURL(url);
  }
  return (message: RunRequest) => request(message, 25_000);
}
