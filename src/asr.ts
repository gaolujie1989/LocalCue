import { loadCpuAsr } from './engines';
import { openInferenceWorker } from './inference-client';
import { gpuSense, ort, sense, whisper } from './models';
import { canUseWebGpu } from './probe';
import type { Settings } from './protocol';
import { hasModel } from './storage';

export async function loadAsr(settings: Settings, report: (message: string) => void) {
  if (settings.asr === 'whisper') {
    if (!await hasModel(whisper) || !await hasModel(ort)) throw new Error('请先安装 Whisper Base 和 ONNX Runtime。');
    const transcribe = await loadCpuAsr(settings);
    report('Whisper 使用 CPU WASM。');
    return transcribe;
  }

  const cpuInstalled = await hasModel(sense);
  const openCpu = async (reason = '') => {
    if (!cpuInstalled) throw new Error(reason + '请安装 ' + sense.title + '。');
    report('正在加载 SenseVoice CPU 模型。' + reason);
    const transcribe = await loadCpuAsr(settings);
    report('SenseVoice 使用 CPU WASM。' + reason);
    return transcribe;
  };

  if (settings.asrDevice === 'wasm') return await openCpu();
  if (!await hasModel(gpuSense) || !await hasModel(ort)) {
    if (!cpuInstalled) throw new Error('请安装 SenseVoice Small（WebGPU）和 ONNX Runtime，或安装 CPU 版。');
    return await openCpu('尚未安装 WebGPU 识别模型或运行时。');
  }
  if (!await canUseWebGpu()) return await openCpu('当前浏览器无法创建 WebGPU 设备。');

  report('正在加载 SenseVoice WebGPU 模型。');
  let request: Awaited<ReturnType<typeof openInferenceWorker>>;
  try { request = await openInferenceWorker({ type: 'load-sensevoice', language: settings.language }, 'SenseVoice'); }
  catch (error) {
    if (!cpuInstalled) throw error;
    return await openCpu('WebGPU 初始化失败，已回退。');
  }
  report('SenseVoice 使用 WebGPU。');
  let cpu: Awaited<ReturnType<typeof openCpu>> | undefined;
  return async (pcm: Float32Array) => {
    if (cpu) return await cpu(pcm);
    try { return await request({ type: 'transcribe', pcm }); }
    catch (error) {
      if (!cpuInstalled) throw error;
      cpu = await openCpu('WebGPU 执行失败，已回退。');
      return await cpu(pcm);
    }
  };
}
