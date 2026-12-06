import workerCode from 'inline:translation-worker';
import { openTranslator } from './engines';
import { english, gpuTranslationModel, ort, translationModel, type Model } from './models';
import { canUseWebGpu } from './probe';
import type { Settings, TranslationWorkerInput, TranslationWorkerOutput } from './protocol';
import { hasModel } from './storage';

type Translate = (text: string) => Promise<string>;

async function openIsolatedTranslator(model: Model, device: 'webgpu' | 'wasm', prefix: string) {
  const url = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
  let worker: Worker;
  try { worker = new Worker(url, { type: 'module' }); }
  catch (error) { URL.revokeObjectURL(url); throw error; }
  const stop = () => { worker.terminate(); URL.revokeObjectURL(url); };

  async function request(message: TranslationWorkerInput, limit: number) {
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('翻译运行时响应超时。')), limit);
        const finish = (error?: Error, text = '') => {
          clearTimeout(timer);
          worker.onmessage = null;
          worker.onerror = null;
          if (error) reject(error);
          else resolve(text);
        };
        worker.onmessage = ({ data }: MessageEvent<TranslationWorkerOutput>) => {
          if ('error' in data) finish(new Error(data.error));
          else finish(undefined, data.text);
        };
        worker.onerror = event => { event.preventDefault(); finish(new Error(event.message || '翻译 Worker 无法运行。')); };
        try { worker.postMessage(message); }
        catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      });
    } catch (error) { stop(); throw error; }
  }

  await request({ type: 'load', model, device, prefix }, 60_000);
  URL.revokeObjectURL(url);
  return (text: string) => request({ type: 'translate', text }, 25_000);
}

export async function loadTranslation(settings: Settings, report: (message: string, parallel?: boolean) => void): Promise<Translate | undefined> {
  const cpu = translationModel(settings);
  if (!cpu) return;
  const gpu = gpuTranslationModel(settings);
  if (!await hasModel(ort)) throw new Error('请先安装 ' + ort.title + '。');
  const [cpuInstalled, gpuInstalled] = await Promise.all([hasModel(cpu), gpu && hasModel(gpu)]);
  const prefix = cpu.id === english.id ? '>>cmn_Hans<<' : '';

  const openCpu = async (reason: string, isolate = false) => {
    if (!cpuInstalled) throw new Error(reason + '请安装 CPU Q8 翻译模型。');
    report('正在加载 CPU WASM 翻译模型。' + reason);
    const translate = isolate
      ? await openIsolatedTranslator(cpu, 'wasm', prefix)
      : (await openTranslator(cpu, 'wasm', prefix)).translate;
    report('翻译使用 CPU WASM（Q8）。' + reason);
    return translate;
  };

  if (gpu && gpuInstalled && await canUseWebGpu()) {
    report('正在加载 WebGPU 翻译模型。');
    let translate: Translate;
    try { translate = await openIsolatedTranslator(gpu, 'webgpu', prefix); }
    catch (error) {
      if (!cpuInstalled) throw error;
      return await openCpu('WebGPU 初始化失败，已回退。');
    }
    report('翻译使用 WebGPU（Q4），语音识别使用 CPU。', true);
    let onGpu = true;
    return async text => {
      try { return await translate(text); }
      catch (error) {
        if (!onGpu) throw error;
        onGpu = false;
        if (!cpuInstalled) throw new Error('WebGPU 执行失败。可安装 CPU Q8 翻译模型。' + (error instanceof Error ? error.message : String(error)));
        translate = await openCpu('WebGPU 执行失败，已回退。', true);
        return await translate(text);
      }
    };
  }
  const reason = !gpu ? '' : gpuInstalled ? '当前浏览器无法创建 WebGPU 设备。' : '当前站点未安装 WebGPU 翻译模型。';
  if (!cpuInstalled && gpu && !gpuInstalled) throw new Error('请安装 WebGPU Q4 或 CPU Q8 翻译模型。');
  return await openCpu(reason);
}
