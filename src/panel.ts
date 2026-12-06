import { deleteModel, installModel, missingModelAssets } from './storage';
import type { Asset } from './models';
import {
  allModels, asrErrorRates, asrEvaluationUrl, languages, modelTitle, recommendedAsr, selectedModels,
  supportsAsr, supportsTranslation, translationModel,
} from './models';
import type { Cue, Display, Settings } from './protocol';
import { openSharedModelCache, type SharedModelCache } from './shared-storage';

export const defaults: Settings = {
  language: 'en', asr: 'sensevoice', asrDevice: 'auto', translate: true, translationDevice: 'auto', display: 'dual',
};

declare function GM_getValue(key: string, fallback: Settings): unknown;
declare function GM_setValue(key: string, value: Settings): void;

export function loadSettings(): Settings {
  try {
    const saved = (typeof GM_getValue === 'function'
      ? GM_getValue('localcue-settings', defaults)
      : JSON.parse(localStorage.getItem('localcue-settings') ?? 'null')) as Partial<Settings> | null;
    const language = saved?.language && Object.hasOwn(languages, saved.language) ? saved.language : defaults.language;
    return {
      language,
      asr: (saved?.asr === 'sensevoice' || saved?.asr === 'whisper') && supportsAsr(saved.asr, language) ? saved.asr : recommendedAsr(language),
      asrDevice: saved?.asrDevice === 'wasm' ? 'wasm' : defaults.asrDevice,
      translate: typeof saved?.translate === 'boolean' ? saved.translate : defaults.translate,
      translationDevice: saved?.translationDevice === 'wasm' ? 'wasm' : defaults.translationDevice,
      display: saved?.display === 'original' || saved?.display === 'translated' ? saved.display : defaults.display,
    };
  } catch { return { ...defaults }; }
}

function saveSettings(settings: Settings) {
  try {
    if (typeof GM_setValue === 'function') GM_setValue('localcue-settings', settings);
    else localStorage.setItem('localcue-settings', JSON.stringify(settings));
  } catch { /* Settings remain active for this page. */ }
}

type Action = 'probe' | 'start' | 'stop';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  return node;
}

function button(text: string, action: () => void) {
  const control = element('button', text);
  control.type = 'button';
  control.onclick = action;
  return control;
}

function select<T extends string>(title: string, options: [T, string][]) {
  const label = element('label', title);
  const control = element('select');
  for (const [value, text] of options) control.append(new Option(text, value));
  label.append(control);
  return { label, control };
}

const css = `
:host { all: initial; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.dock { position: fixed; z-index: 2147483646; right: max(12px, env(safe-area-inset-right)); bottom: max(12px, env(safe-area-inset-bottom)); width: max-content; max-width: min(360px, calc(100vw - 24px)); color: #e9eef5; font: 14px/1.4 system-ui, sans-serif; }
.box { padding: 12px; max-height: min(64vh, 480px); overflow: auto; border: 1px solid #3a4b61; border-radius: 12px; background: #101a28; box-shadow: 0 6px 20px #0005; margin-bottom: 6px; }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
button, select { background: #19293e; color: #edf5ff; border: 1px solid #405879; border-radius: 7px; padding: 6px 9px; font: inherit; }
button { cursor: pointer; }
button:disabled, select:disabled { opacity: .55; cursor: default; }
.primary { background: #164a68; border-color: #558baa; }
label { display: grid; grid-template-columns: 72px 1fr; align-items: center; gap: 6px; margin-bottom: 8px; }
select { min-width: 0; width: 100%; }
.status { display: block; min-height: 1.3em; overflow-wrap: anywhere; }
.route { color: #b0c7db; margin: 6px 0; }
.reference { display: block; color: #a6d1ff; font-size: 12px; margin-bottom: 7px; }
.model-tools { margin-top: 10px; }
.model-tools details { margin-top: 6px; }
.model-tools summary { cursor: pointer; }
.model-tools p, .model-tools ul { margin: 5px 0; }
.model-tools ul { padding-inline-start: 20px; }
.models { display: grid; gap: 9px; margin: 8px 0; }
.model { border-top: 1px solid #33435b; padding-top: 7px; }
.model div { margin-bottom: 5px; }
.model button { margin: 0 4px 0 0; }
.model details { margin-top: 4px; font-size: 12px; }
.model a { display: block; color: #a6d1ff; overflow-wrap: anywhere; }
.captions { position: fixed; z-index: 2147483645; pointer-events: none; display: grid; justify-items: center; transform: translateY(-100%); gap: 3px; text-align: center; font: 600 clamp(14px, 3.8vmin, 28px)/1.35 system-ui, sans-serif; color: #fff; }
.captions span { background: #000d; padding: 2px 8px; border-radius: 4px; max-width: 100%; overflow-wrap: anywhere; white-space: pre-wrap; }
.captions span + span { color: #d8edff; }
`;

export function createPanel(
  settings: Settings,
  onChange: (next: Settings) => void,
  onAction: (action: Action) => void,
  onPlayer: (video: HTMLVideoElement) => void,
) {
  const host = element('div');
  host.id = 'localcue';
  const shadow = host.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  shadow.adoptedStyleSheets = [sheet];

  const dock = element('div');
  dock.className = 'dock';
  dock.hidden = true;
  const box = element('div');
  box.className = 'box';
  box.hidden = true;
  const actions = element('div');
  actions.className = 'actions';
  const status = element('output', '请选择一个视频。');
  status.className = 'status';
  status.setAttribute('aria-live', 'polite');
  const reference = element('a', '识别错误率来自第三方朗读评测');
  reference.className = 'reference';
  reference.href = asrEvaluationUrl;
  reference.target = '_blank';
  reference.rel = 'noopener noreferrer';
  const route = element('div');
  route.className = 'route';
  const asrInfo = element('output');
  asrInfo.className = 'status';
  asrInfo.hidden = true;
  const gpuInfo = element('output');
  gpuInfo.className = 'status';
  gpuInfo.hidden = true;
  const meter = element('output');
  meter.className = 'status';
  const modelTools = element('div');
  modelTools.className = 'model-tools';
  const downloadAll = button('一键下载全部模型', () => void run(downloadAllModels));
  downloadAll.disabled = true;
  const installed = element('details');
  const installedSummary = element('summary', '已下载模型');
  const installedList = element('ul');
  const installedNote = element('p', '正在读取缓存。');
  const cacheInfo = element('p');
  installed.append(installedSummary, installedNote, installedList);
  modelTools.append(downloadAll, element('p', '包括英、日、韩翻译的 CPU 和 WebGPU 版，以及所有识别模型。'),
    installed, cacheInfo);
  const models = element('div');
  models.className = 'models';
  const player = select<string>('播放器', []);
  player.label.hidden = true;
  const source = select('源语言', Object.entries(languages) as [Settings['language'], string][]);
  const asr = select<Settings['asr']>('识别模型', [['sensevoice', 'SenseVoice Small'], ['whisper', 'Whisper Base']]);
  const asrDevice = select<Settings['asrDevice']>('识别后端', [['auto', '自动（优先 WebGPU）'], ['wasm', 'CPU WASM']]);
  const translation = select('翻译', [['on', '译为简体中文'], ['off', '关闭']]);
  const translationDevice = select<Settings['translationDevice']>('翻译后端', [['auto', '自动（优先 WebGPU）'], ['wasm', 'CPU WASM']]);
  const layout = select<Display>('显示', [['dual', '双语'], ['original', '仅原文'], ['translated', '仅译文']]);
  const toggle = button('启动字幕', () => onAction(active ? 'stop' : 'start'));
  toggle.className = 'primary';
  actions.append(toggle, button('设置', () => {
    if (box.hidden) showSettings();
    else box.hidden = true;
  }));
  const probe = button('检测采音', () => onAction('probe'));
  box.append(player.label, source.label, asr.label, asrDevice.label, reference, translation.label, translationDevice.label,
    layout.label, route, probe, modelTools, status, models, asrInfo, gpuInfo, meter);
  dock.append(box, actions);

  const captions = element('div');
  captions.className = 'captions';
  captions.hidden = true;
  const original = element('span');
  const translated = element('span');
  captions.append(original, translated);
  shadow.append(dock, captions);
  document.body.append(host);

  let active = false;
  let processing = false;
  let renderVersion = 0;
  let currentPlayers: HTMLVideoElement[] = [];
  let shownFor: HTMLVideoElement | undefined;

  function position(video: HTMLVideoElement | undefined) {
    if (!video || captions.hidden) return;
    const rect = video.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    captions.style.visibility = right - left > 30 && bottom - top > 30 ? 'visible' : 'hidden';
    captions.style.left = left + (right - left) * 0.06 + 'px';
    captions.style.width = Math.max(0, (right - left) * 0.88) + 'px';
    captions.style.top = bottom - Math.min(60, (bottom - top) * 0.12) + 'px';
  }

  function showCaption(cue: Cue | undefined, video: HTMLVideoElement | undefined, display: Display) {
    shownFor = video;
    original.textContent = display === 'translated' ? '' : cue?.text ?? '';
    translated.textContent = display === 'original' ? '' : cue?.translation ?? '';
    original.hidden = !original.textContent;
    translated.hidden = !translated.textContent;
    captions.hidden = original.hidden && translated.hidden;
    position(video);
  }

  function message(text: string) { if (status.textContent !== text) status.textContent = text; }

  async function run(operation: (shared?: SharedModelCache) => Promise<string>) {
    if (processing || active) return;
    processing = true;
    refreshControls();
    try {
      message(await operation(await openSharedModelCache()));
    } catch (error) {
      message((error as DOMException)?.name === 'QuotaExceededError' ? '模型缓存空间不足。' : String(error));
    } finally {
      processing = false;
      refreshControls();
      void renderModels();
    }
  }

  async function downloadAllModels(shared?: SharedModelCache) {
    for (const [index, model] of allModels.entries()) {
      const label = `模型 ${index + 1}/${allModels.length} · ${modelTitle(model)}`;
      await installModel(model, progress => message(label + ' · ' + progress), undefined, shared);
    }
    return shared ? '全部模型已保存到共享缓存，可跨站复用。' : '全部模型已下载并保存到当前站点。';
  }

  function showSettings() {
    box.hidden = false;
    void renderModels();
  }

  async function renderModels() {
    const version = ++renderVersion;
    const selected = selectedModels(settings);
    route.textContent = translationModel(settings)?.title ?? '当前仅生成原文字幕';
    let missing: Asset[][];
    let shared: SharedModelCache | undefined;
    try {
      shared = await openSharedModelCache();
      missing = await Promise.all(allModels.map(model => missingModelAssets(model, shared)));
    }
    catch (error) {
      if (version === renderVersion) {
        installedSummary.textContent = '已下载模型';
        installedList.replaceChildren();
        installedNote.hidden = false;
        installedNote.textContent = '无法读取模型缓存。可关闭并重开设置重试。';
        cacheInfo.textContent = '';
        downloadAll.disabled = true;
        models.replaceChildren();
        message(String(error));
      }
      return;
    }
    if (version !== renderVersion) return;
    cacheInfo.textContent = shared
      ? '共享缓存 · 同一浏览器中的网站可复用。旧模型可迁移到共享缓存。'
      : '当前站点缓存 · 脚本猫 Beta 的共享存储可跨站复用。';
    const installedCount = missing.filter(files => !files.length).length;
    const sharedModels = shared ? new Set(allModels.filter(model => model.assets.every(shared.has))) : undefined;
    installedList.replaceChildren(...allModels.flatMap((model, index) => {
      const savedFiles = model.assets.length - missing[index].length;
      if (!savedFiles) return [];
      const state = missing[index].length ? ` · 未完成（${savedFiles}/${model.assets.length}）`
        : sharedModels ? sharedModels.has(model) ? ' · 可跨站复用' : ' · 仅当前站点' : '';
      return [element('li', modelTitle(model) + state)];
    }));
    installedSummary.textContent = '已下载模型（' + installedCount + '）';
    installedNote.textContent = '还没有下载模型。';
    installedNote.hidden = installedList.childElementCount > 0;
    downloadAll.disabled = active || processing || (sharedModels?.size ?? installedCount) === allModels.length;

    const missingByModel = new Map(allModels.map((model, index) => [model, missing[index]]));
    models.replaceChildren();
    for (const model of selected) {
      const row = element('div');
      row.className = 'model';
      const remainingFiles = missingByModel.get(model)!;
      const available = remainingFiles.length === 0;
      const migrate = available && sharedModels !== undefined && !sharedModels.has(model);
      const savedFiles = model.assets.length - remainingFiles.length;
      const label = available ? '已安装' : savedFiles ? `未安装（已保存 ${savedFiles}/${model.assets.length}）` : '未安装';
      row.append(element('div', modelTitle(model) + ' · ' + label));
      const fileInput = element('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.hidden = true;
      const install = async (destination?: SharedModelCache, files?: FileList) => {
        await installModel(model, message, files, destination);
        const remaining = await missingModelAssets(model, destination);
        return remaining.length
          ? model.title + '仍缺少 ' + remaining.map(file => file.name).join('、') + '。'
          : model.title + (destination ? '已安装，可跨站复用。' : '已安装。');
      };
      const download = button(migrate ? '迁移到共享缓存' : '下载', () => void run(install));
      download.disabled = (available && !migrate) || active || processing;
      const importFiles = button('导入', () => fileInput.click());
      importFiles.disabled = active || processing;
      fileInput.onchange = () => {
        const files = fileInput.files;
        if (files?.length) void run(destination => install(destination, files));
      };
      const del = button('删除', () => void run(async destination => {
        await deleteModel(model, destination);
        return model.title + '缓存已删除。';
      }));
      del.disabled = active || processing;
      const links = element('details');
      links.append(element('summary', '模型文件'));
      for (const asset of model.assets) {
        const link = element('a', asset.name);
        link.href = asset.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        links.append(link);
      }
      row.append(download, importFiles, del, fileInput, links);
      models.append(row);
    }
  }

  function refreshControls() {
    toggle.disabled = processing;
    probe.disabled = processing;
    downloadAll.disabled = true;
    for (const control of [source.control, asr.control, layout.control]) control.disabled = processing;
    asrDevice.control.disabled = processing;
    translation.control.disabled = processing || !supportsTranslation(settings.language);
    translationDevice.control.disabled = processing || !settings.translate || !supportsTranslation(settings.language);
    for (const control of models.querySelectorAll('button')) control.disabled = true;
  }

  function commit(next: Settings) {
    const changedModels = next.asr !== settings.asr || next.asrDevice !== settings.asrDevice || next.language !== settings.language ||
      next.translate !== settings.translate || next.translationDevice !== settings.translationDevice;
    settings = next;
    saveSettings(next);
    reflectSettings();
    onChange(next);
    if (changedModels && !box.hidden) void renderModels();
  }

  function reflectSettings() {
    source.control.value = settings.language;
    asr.control.value = settings.asr;
    asrDevice.label.hidden = settings.asr !== 'sensevoice';
    asrDevice.control.value = settings.asrDevice;
    const recommendation = recommendedAsr(settings.language);
    const errorRates = asrErrorRates[settings.language];
    for (const option of asr.control.options) {
      const model = option.value as Settings['asr'];
      option.disabled = !supportsAsr(model, settings.language);
      const name = model === 'sensevoice' ? 'SenseVoice Small' : 'Whisper Base';
      const label = model === recommendation ? '（推荐）' : '';
      const error = errorRates ? ' · ' + errorRates.metric + ' ' + errorRates[model].toFixed(1) + '%' : '';
      option.textContent = name + label + error;
    }
    reference.hidden = !errorRates;
    translation.control.disabled = processing || !supportsTranslation(settings.language);
    translation.control.value = settings.translate && supportsTranslation(settings.language) ? 'on' : 'off';
    translationDevice.control.disabled = processing || !settings.translate || !supportsTranslation(settings.language);
    translationDevice.control.value = settings.translationDevice;
    layout.control.value = settings.display;
  }

  source.control.onchange = () => {
    const language = source.control.value as Settings['language'];
    commit({ ...settings, language, asr: recommendedAsr(language) });
  };
  asr.control.onchange = () => commit({ ...settings, asr: asr.control.value as Settings['asr'] });
  asrDevice.control.onchange = () => commit({ ...settings, asrDevice: asrDevice.control.value as Settings['asrDevice'] });
  translation.control.onchange = () => commit({ ...settings, translate: translation.control.value === 'on' });
  translationDevice.control.onchange = () => commit({ ...settings, translationDevice: translationDevice.control.value as Settings['translationDevice'] });
  layout.control.onchange = () => commit({ ...settings, display: layout.control.value as Display });
  player.control.onchange = () => {
    const chosen = currentPlayers[Number(player.control.value)];
    if (chosen) onPlayer(chosen);
  };
  reflectSettings();

  return {
    message, position, showCaption, showSettings,
    setMeter(text: string) { if (meter.textContent !== text) meter.textContent = text; },
    setAsrInfo(text: string) {
      asrInfo.textContent = text;
      asrInfo.hidden = !text;
    },
    setGpuInfo(text: string) {
      gpuInfo.textContent = text;
      gpuInfo.hidden = !text;
    },
    setActive(value: boolean) {
      active = value;
      toggle.textContent = active ? '停止字幕' : '启动字幕';
      refreshControls();
      if (!box.hidden) void renderModels();
    },
    setPlayers(players: HTMLVideoElement[], selected?: HTMLVideoElement) {
      dock.hidden = !players.length && !active;
      const changed = players.length !== currentPlayers.length || players.some((video, i) => video !== currentPlayers[i]);
      currentPlayers = players;
      player.label.hidden = players.length < 2;
      if (changed) {
        player.control.replaceChildren(...players.map((video, index) => {
          const rect = video.getBoundingClientRect();
          return new Option('视频 ' + (index + 1) + ' · ' + Math.round(rect.width) + ' × ' + Math.round(rect.height), String(index));
        }));
      }
      if (selected) player.control.value = String(players.indexOf(selected));
    },
    moveToFullscreen() {
      const fullscreen = document.fullscreenElement;
      (fullscreen instanceof HTMLElement && !(fullscreen instanceof HTMLVideoElement) ? fullscreen : document.body).append(host);
      position(shownFor);
    },
  };
}
