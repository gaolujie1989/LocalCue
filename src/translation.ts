import { openTranslator } from './engines';
import { openInferenceWorker } from './inference-client';
import { english, gpuTranslationModel, ort, translationModel, type Model } from './models';
import { canUseWebGpu } from './probe';
import type { Settings } from './protocol';
import { hasModel } from './storage';

type Translate = (text: string) => Promise<string>;

async function openIsolatedTranslator(model: Model, device: 'webgpu' | 'wasm', prefix: string) {
  const request = await openInferenceWorker({ type: 'load-translation', model, device, prefix }, '翻译');
  return (text: string) => request({ type: 'translate', text });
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
    report('翻译使用 WebGPU（Q4）。', true);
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
