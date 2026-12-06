import workerCode from 'inline:worker';
import { blobScript, errorText, openCapture, type CaptureState } from './capture';
import { serveModelCache } from './model-cache-port';
import { allModels, translationModel } from './models';
import { createPanel, loadSettings } from './panel';
import { findPlayers, isAd, playerIdentity } from './players';
import { measurePcm } from './probe';
import { rate, type AudioChunk, type Cue, type Settings, type WorkerInput, type WorkerOutput } from './protocol';
import { openSharedModelCache } from './shared-storage';
import { VoiceSegments } from './vad';

const maxSegmentLag = 5;
const maxTranslationDelay = 12_000;
const segmentLimit = 4;
const vad = new VoiceSegments();
let settings = loadSettings();
let mode: 'off' | 'probe' | 'subtitles' = 'off';
let selected: HTMLVideoElement | undefined;
let attached: HTMLVideoElement | undefined;
let identity = '';
let ad = false;
let generation = 0;
let capture: Awaited<ReturnType<typeof openCapture>> | undefined;
let captureAbort: AbortController | undefined;
let worker: Worker | undefined;
let closeModelCache: (() => void) | undefined;
let wasmOK = false;
let translationError = '';
let modelState: 'idle' | 'loading' | 'ready' = 'idle';
let workerTimer = 0;
let workerProblem = '';
let captureProblem = '';
let captureState: CaptureState = 'no-track';
let captureStart = 0;
let lastSound = 0;
let nextMeter = 0;
let lagUntil = 0;
let mediaEnd: number | undefined;
let pending: AudioChunk[] = [];
let pendingTranslation: Cue | undefined;
let recognizing = false;
let translating = false;
let parallelTranslation = false;
let cue: Cue | undefined;
let lastOriginal: { id: number; shownAt: number } | undefined;
let cueTimeout = 0;
let activeTrack: TextTrack | undefined;
const nativeTracks = new WeakMap<HTMLVideoElement, TextTrack>();

const panel = createPanel(settings, onSettings, action => {
  if (action === 'stop') stop('字幕已停止。');
  else start(action === 'probe' ? 'probe' : 'subtitles');
}, video => { selected = video; reconcile(); });

function tell(message: WorkerInput, transfer?: Transferable[]) {
  worker?.postMessage(message, transfer ?? []);
}

function renderCue() {
  const display = translationError || !translationModel(settings) ? 'original' : settings.display;
  const native = attached && (document.fullscreenElement === attached ||
    (attached as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen);
  if (activeTrack) {
    while (activeTrack.cues?.length) activeTrack.removeCue(activeTrack.cues[0]);
    activeTrack.mode = 'disabled';
    activeTrack = undefined;
  }
  if (native && attached && cue && typeof VTTCue !== 'undefined') {
    try {
      let track = nativeTracks.get(attached);
      if (!track) {
        track = attached.addTextTrack('captions', 'LocalCue', 'zh');
        nativeTracks.set(attached, track);
      }
      const lines = [
        display === 'translated' ? '' : cue.text,
        display === 'original' ? '' : cue.translation,
      ].filter(Boolean);
      if (lines.length) {
        track.mode = 'showing';
        activeTrack = track;
        const time = attached.currentTime;
        const text = lines.join('\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        track.addCue(new VTTCue(Math.max(0, time - 0.01), time + 4.5, text));
      }
      panel.showCaption(undefined, attached, display);
      return;
    } catch { /* Keep the page overlay available when native cues are unsupported. */ }
  }
  panel.showCaption(cue, attached, display);
}

function clearCue() {
  window.clearTimeout(cueTimeout);
  cue = undefined;
  renderCue();
}

function showCue(next: Cue) {
  const now = performance.now();
  if (next.translation) {
    if (lastOriginal?.id !== next.id || now - lastOriginal.shownAt > maxTranslationDelay) return;
  } else {
    lastOriginal = { id: next.id, shownAt: now };
  }
  cue = next;
  renderCue();
  window.clearTimeout(cueTimeout);
  cueTimeout = window.setTimeout(clearCue, next.translation ? 3800 : 4500);
}

function resetTimeline() {
  generation++;
  mediaEnd = undefined;
  pending = [];
  pendingTranslation = undefined;
  lastOriginal = undefined;
  lagUntil = 0;
  vad.reset();
  clearCue();
  capture?.reset();
}

function releaseCapture() {
  captureAbort?.abort();
  captureAbort = undefined;
  capture?.stop();
  capture = undefined;
  resetTimeline();
  attached = undefined;
}

function releaseWorker() {
  window.clearTimeout(workerTimer);
  closeModelCache?.();
  closeModelCache = undefined;
  worker?.terminate();
  worker = undefined;
  wasmOK = false;
  workerProblem = '';
  translationError = '';
  modelState = 'idle';
  recognizing = false;
  translating = false;
  parallelTranslation = false;
  pending = [];
  pendingTranslation = undefined;
}

function stop(message: string) {
  mode = 'off';
  releaseCapture();
  releaseWorker();
  panel.setActive(false);
  panel.setAsrInfo('');
  panel.setGpuInfo('');
  panel.message(message);
}

function fail(message: string) {
  stop(message);
  panel.showSettings();
}

function handleWorkerError(message: string) {
  if (mode !== 'probe') {
    fail(message);
    return;
  }
  releaseWorker();
  workerProblem = message;
  reportProbe();
}

function reportProbe() {
  if (wasmOK && lastSound) {
    panel.message('采音通过。已收到有效 PCM，Worker 与 WASM 已启动。');
    return;
  }
  const audio = captureProblem || (lastSound ? '已收到有效 PCM。' : '等待有效 PCM。');
  const platform = workerProblem || (wasmOK ? 'Worker 和 WASM 已启动。' : '正在检测 Worker 和 WASM。');
  panel.message(audio + ' ' + platform);
}

function failTranslation(reason: string) {
  translationError = '翻译已停止。原文字幕继续运行。' + reason;
  pendingTranslation = undefined;
  panel.setGpuInfo('');
  panel.showSettings();
  panel.message(translationError);
  renderCue();
}

function ensureWorker() {
  if (worker) return;
  const module = blobScript(workerCode);
  let current: Worker;
  try { current = new Worker(module.reference, { type: 'module', name: 'LocalCue' }); }
  finally { module.revoke(); }
  worker = current;
  workerTimer = window.setTimeout(() => handleWorkerError('Worker 或 WASM 启动超时。'), 7000);
  current.onerror = ({ message }) => {
    if (worker === current) handleWorkerError('Worker 启动或运行失败。' + (message || '请查看浏览器控制台。'));
  };
  current.onmessage = ({ data }: MessageEvent<WorkerOutput>) => {
    if (worker !== current) return;
    if (data.type === 'wasm') {
      wasmOK = true;
      window.clearTimeout(workerTimer);
      if (mode === 'probe') reportProbe();
      maybeLoad();
    } else if (data.type === 'gpu') {
      panel.setGpuInfo(data.available ? 'WebGPU 可创建 GPU 设备。' : 'WebGPU 无法创建 GPU 设备。');
    } else if (data.type === 'asr-backend') {
      panel.setAsrInfo(data.message);
    } else if (data.type === 'translation-backend') {
      parallelTranslation = data.parallel;
      panel.setGpuInfo(data.message);
    } else if (data.type === 'ready') {
      modelState = 'ready';
      panel.message(translationError || '本地字幕运行中。');
    } else if (data.type === 'error') {
      handleWorkerError('LocalCue 无法继续运行。' + data.message);
    } else if (data.type === 'translation-error') {
      failTranslation(data.message);
    } else if (data.type === 'asr-result' || data.type === 'translation-result') {
      if (data.type === 'asr-result') recognizing = false;
      else translating = false;
      if (data.type === 'translation-result' && data.error !== undefined) failTranslation(data.error);
      if (data.generation === generation && data.cue) {
        showCue(data.cue);
        if (data.type === 'asr-result' && translationModel(settings) && !translationError) {
          pendingTranslation = data.cue;
        }
      }
      sendNext();
    }
  };
  tell({ type: 'probe', checkGpu: mode === 'probe' });
}

function enqueue(segment?: AudioChunk) {
  if (!segment || modelState !== 'ready') return;
  pending.push(segment);
  if (pending.length > segmentLimit) {
    pending.shift();
    lagUntil = performance.now() + 3500;
  }
  sendNext();
}

function sendNext() {
  if (recognizing || !worker || modelState !== 'ready') return;
  if (translating && !parallelTranslation) return;
  // Only complete speech segments queue while the worker is running inference.
  // A slow translation gives way to any newer audio waiting for recognition.
  const position = attached?.currentTime ?? 0;
  while (pending.length && position - pending[0].end > maxSegmentLag) {
    pending.shift();
    lagUntil = performance.now() + 3500;
  }
  const segment = pending.shift();
  if (segment) {
    recognizing = true;
    tell({ type: 'transcribe', generation, segment }, [segment.pcm.buffer as ArrayBuffer]);
    return;
  }
  if (translating) return;
  const original = pendingTranslation;
  pendingTranslation = undefined;
  if (original && cue?.id === original.id) {
    translating = true;
    tell({ type: 'translate', generation, cue: original });
  }
}

function maybeLoad() {
  if (mode !== 'subtitles' || !wasmOK || !lastSound || modelState !== 'idle') return;
  modelState = 'loading';
  panel.message('正在从本机缓存加载模型。');
  const currentWorker = worker;
  void openSharedModelCache().then(shared => {
    if (currentWorker !== worker) return;
    const keys = shared && allModels.flatMap(model => model.assets.filter(shared.has).map(asset => asset.key));
    if (shared && keys?.length) {
      const { connection, close } = serveModelCache(keys, shared.read);
      closeModelCache = close;
      tell({ type: 'load', settings, cache: connection }, [connection.port]);
    } else {
      tell({ type: 'load', settings });
    }
  }).catch(error => {
    if (currentWorker === worker) fail(errorText(error));
  });
}

function samples(video: HTMLVideoElement, pcm: Float32Array) {
  if (video.paused || video.seeking || video.ended || isAd(video)) return;
  const now = performance.now();
  const { rms, peak } = measurePcm(pcm);
  if (rms > 0.0003) {
    lastSound = now;
    captureProblem = '';
  }
  if (mode === 'probe' && now >= nextMeter) {
    const db = rms > 0 ? Math.round(20 * Math.log10(rms)) + ' dBFS' : '静音';
    panel.setMeter('PCM 16 kHz · ' + db + ' · 峰值 ' + Math.round(peak * 100) + '%');
    nextMeter = now + 300;
  }
  if (mode === 'probe' && lastSound) reportProbe();
  maybeLoad();
  if (modelState !== 'ready' || video.playbackRate !== 1) return;
  const duration = pcm.length / rate;
  const anchor = video.currentTime;
  if (mediaEnd === undefined || Math.abs(mediaEnd + duration - anchor) > 0.45) {
    vad.reset();
    mediaEnd = anchor - duration;
  }
  const start = Math.max(0, mediaEnd);
  mediaEnd += duration;
  enqueue(vad.push({ pcm, start, end: Math.max(start, mediaEnd) }, rms));
  panel.setMeter(now < lagUntil ? '字幕积压，已跳过较旧的语音段。' : '');
}

function beginCapture(video: HTMLVideoElement, key: string) {
  releaseCapture();
  attached = video;
  identity = key;
  ad = isAd(video);
  lastSound = 0;
  captureStart = performance.now();
  captureState = 'no-track';
  captureProblem = '';
  const controller = new AbortController();
  captureAbort = controller;
  const { signal } = controller;
  const restartTime = () => {
    captureStart = performance.now();
    lastSound = 0;
    resetTimeline();
  };
  const listen = (event: string, handler: () => void) => video.addEventListener(event, handler, { signal });
  listen('seeking', restartTime);
  listen('ratechange', restartTime);
  listen('play', restartTime);
  listen('pause', () => {
    enqueue(vad.flush());
    capture?.reset();
    mediaEnd = undefined;
  });
  listen('ended', () => enqueue(vad.flush()));
  listen('encrypted', () => fail('浏览器保护了加密媒体的音轨。'));
  listen('webkitbeginfullscreen', renderCue);
  listen('webkitendfullscreen', renderCue);

  panel.message('正在连接播放器音轨。');
  void openCapture(video, pcm => { if (!signal.aborted) samples(video, pcm); }, state => {
    if (!signal.aborted) captureState = state;
  }, signal).then(open => {
    if (signal.aborted) { open.stop(); return; }
    capture = open;
    if (mode === 'probe') reportProbe();
    else panel.message('AudioWorklet 已启动，正在等待有效 PCM。');
  }).catch(error => {
    if (signal.aborted) return;
    const message = '采音失败。' + errorText(error);
    if (mode !== 'probe') fail(message);
    else {
      captureProblem = message;
      reportProbe();
    }
  });
}

function start(action: 'probe' | 'subtitles') {
  releaseCapture();
  releaseWorker();
  mode = action;
  if (action === 'probe') panel.showSettings();
  panel.setActive(true);
  panel.setMeter('');
  panel.setAsrInfo('');
  panel.setGpuInfo(action === 'probe' ? '正在检测 WebGPU' : '');
  try {
    ensureWorker();
  } catch (error) {
    handleWorkerError('Worker 无法启动。' + errorText(error));
  }
  reconcile();
}

function onSettings(next: Settings) {
  const modelsChanged = next.asr !== settings.asr || next.asrDevice !== settings.asrDevice || next.language !== settings.language ||
    next.translate !== settings.translate || next.translationDevice !== settings.translationDevice;
  settings = next;
  if (modelsChanged && mode === 'subtitles') start('subtitles');
  else renderCue();
}

function reconcile() {
  const players = findPlayers();
  if (selected && !selected.isConnected) selected = undefined;
  if (!selected || (players.length && !players.includes(selected) && !document.fullscreenElement)) selected = players[0];
  panel.setPlayers(players, selected);
  if (mode === 'off') return;
  if (!selected) {
    if (attached) releaseCapture();
    panel.message('等待可见的播放器。');
    return;
  }
  const key = playerIdentity(selected);
  if (selected !== attached || key !== identity) beginCapture(selected, key);
  if (ad !== isAd(selected)) {
    ad = !ad;
    lastSound = 0;
    captureStart = performance.now();
    resetTimeline();
  }
  if (ad) {
    panel.message('广告播放中，等待正片。');
  } else if (selected.paused && !selected.ended) {
    panel.message('视频已暂停。');
  } else if (mode === 'subtitles' && selected.playbackRate !== 1) {
    panel.message('请切回 1× 播放以生成字幕。');
  } else if ((!lastSound || captureState !== 'connected') && performance.now() - captureStart > 5500) {
    const reason = captureState === 'no-track' ? '没有读到音轨' :
      captureState === 'muted' ? '捕获到的音轨被浏览器静音' :
      captureState === 'ended' ? '捕获音轨已结束' : '音轨只有静音或电平太低';
    if (mode === 'probe') {
      captureProblem ||= reason + '。';
      reportProbe();
    } else {
      panel.message(reason + '。' + (wasmOK ? 'Worker 和 WASM 已启动。' : ''));
    }
  } else if (modelState === 'ready' && lastSound) {
    panel.message(translationError || (translationModel(settings) ? '本地双语字幕运行中。' : '本地原文字幕运行中。'));
  }
  panel.position(attached);
}

document.addEventListener('fullscreenchange', () => {
  panel.moveToFullscreen();
  renderCue();
});
document.addEventListener('yt-navigate-finish', reconcile);
window.addEventListener('resize', reconcile);
window.addEventListener('pagehide', event => {
  if (!event.persisted) { releaseCapture(); releaseWorker(); }
});
window.setInterval(reconcile, 350);
reconcile();
