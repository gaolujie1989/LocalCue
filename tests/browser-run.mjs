import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const sources = await build({ entryPoints: ['src/models.ts'], bundle: true, write: false, format: 'esm' });
const modelCatalog = await import('data:text/javascript;base64,' + Buffer.from(sources.outputFiles[0].contents).toString('base64'));
const videoPath = resolve(process.env.LOCALCUE_TEST_VIDEO);
const videoSize = (await stat(videoPath)).size;
const weightsPath = process.env.LOCALCUE_TEST_WEIGHTS;
const youtube = process.argv.includes('--youtube');
const bilibili = process.argv.includes('--bilibili');
const remote = youtube || bilibili;
const language = process.env.LOCALCUE_TEST_LANGUAGE || 'en';
const webgpu = process.argv.includes('--webgpu');
const fallback = process.argv.includes('--webgpu-fallback');
const gpuAsr = process.argv.includes('--gpu-asr');
const asrFallback = process.argv.includes('--gpu-asr-fallback');
const settings = {
  language, asr: process.argv.includes('--whisper') ? 'whisper' : 'sensevoice', asrDevice: gpuAsr || asrFallback ? 'auto' : 'wasm',
  translate: !process.argv.includes('--original'),
  translationDevice: webgpu || fallback ? 'auto' : 'wasm', display: 'dual',
};
const cpu = modelCatalog.translationModel(settings);
const gpu = modelCatalog.gpuTranslationModel(settings);
const testModels = weightsPath ? modelCatalog.selectedModels(settings)
  .filter(model => (!webgpu || model !== cpu) && (!gpuAsr || model !== modelCatalog.sense)) : [];
const files = new Map();
for (const model of testModels) {
  for (const asset of model.assets) {
    const path = model === modelCatalog.ort
      ? resolve('node_modules/onnxruntime-web/dist', asset.name)
      : model === modelCatalog.gpuSense
      ? resolve(process.env.LOCALCUE_SENSE_GPU_WEIGHTS, asset.name)
      : model.id.startsWith('shun89/')
      ? model === gpu && asset.name.endsWith('_q4.onnx')
        ? resolve(process.env.LOCALCUE_GPU_WEIGHTS, 'translation-gpu-v1', asset.name)
        : resolve(weightsPath, 'translation-models-v1', asset.name)
      : model.id.startsWith('Xenova/')
      ? resolve(asset.name.endsWith('_q4.onnx') ? process.env.LOCALCUE_GPU_WEIGHTS : weightsPath,
        model.id.split('/')[1].replace(/-webgpu$/, ''), ...(asset.name.endsWith('.onnx') ? ['onnx'] : []), asset.name)
      : resolve(weightsPath, '..', ...(model.id === 'sensevoice' ? ['sense'] : []), asset.name);
    files.set(asset.key, path);
  }
}
const script = await readFile('dist/LocalCue.user.js', 'utf8');

const server = createServer(async (request, response) => {
  if (request.url === '/video.webm') {
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)?$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(videoSize - 1, Number(range[2])) : videoSize - 1;
    response.writeHead(range ? 206 : 200, {
      'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${videoSize}` } : {}),
    });
    createReadStream(videoPath, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' }).end(
    '<title>LocalCue browser test</title><video controls loop preload="auto" src="/video.webm" width="640" height="360"></video>',
  );
});
await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).on('error', reject));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  ignoreDefaultArgs: ['--mute-audio'],
  args: ['--autoplay-policy=no-user-gesture-required', ...(webgpu || fallback || gpuAsr || asrFallback
    ? ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader']
    : [])],
  proxy: remote && process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined,
});

try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: bilibili ? 'zh-CN' : undefined });
  await context.addInitScript({ content: 'localStorage.setItem("localcue-settings", ' + JSON.stringify(JSON.stringify(settings)) + ');' });
  const page = await context.newPage();
  page.on('pageerror', error => console.log('Page error', error.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && /blob:|wasm|localcue|audio/i.test(msg.text())) console.log('Browser', msg.text().slice(0, 260));
  });
  const urls = youtube
    ? ['https://www.youtube.com/watch?v=jNQXAC9IVRw', 'https://m.youtube.com/watch?v=jNQXAC9IVRw']
    : bilibili ? ['https://www.bilibili.com/zh-Hans/video/BV11dZkYmEdj/'] : [origin];
  for (const url of urls) {
    await page.goto(url, { waitUntil: bilibili ? 'commit' : 'domcontentloaded', timeout: 30000 });
    if (bilibili) {
      await page.waitForFunction(() => Array.from(document.querySelectorAll('video'))
        .some(video => video.readyState >= 1), null, { timeout: 30000 });
    }
    if (remote) {
      const session = await context.newCDPSession(page);
      const { frameTree } = await session.send('Page.getFrameTree');
      const world = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'LocalCue test' });
      const { exceptionDetails } = await session.send('Runtime.evaluate', { expression: script, contextId: world.executionContextId });
      if (exceptionDetails) console.log('Injection', exceptionDetails.text);
      const play = page.locator('.ytp-large-play-button, .ytp-play-button, button[aria-label="Play"]').first();
      if (await play.isVisible()) await play.click({ force: true }).catch(() => {});
    } else {
      await page.evaluate(script);
    }
    await page.locator('video').first().waitFor({ state: 'visible', timeout: 15000 });
    if (!remote) await page.locator('video').evaluate(video => video.play());
    const panel = page.locator('#localcue');
    await panel.getByRole('button', { name: '设置', exact: true }).click();
    await panel.getByRole('button', { name: '检测采音', exact: true }).click();
    if (remote) {
      await page.waitForTimeout(7500);
      const diagnostics = await panel.locator('output').allTextContents();
      console.log(url, page.url(), diagnostics,
        await page.locator('video').first().evaluate(video => ({ paused: video.paused, time: video.currentTime, readyState: video.readyState })));
      if (bilibili) assert.ok(diagnostics.some(line => line.includes('采音通过。')), 'Bilibili did not supply valid PCM.');
      continue;
    }
    await panel.getByText('采音通过。已收到有效 PCM，Worker 与 WASM 已启动。').waitFor({ timeout: 12000 });
    assert.match(await panel.locator('output').last().textContent(), /PCM 16 kHz/);
    assert.equal(await page.locator('video').evaluate(video => video.paused || video.muted), false);
    await panel.getByRole('button', { name: '停止字幕', exact: true }).click();
    console.log('P0 passed: nonzero 16 kHz PCM, Worker and WASM, playback continues.');
    if (!testModels.length) continue;

    for (const model of testModels) {
      const title = model === cpu ? model.title + '（CPU Q8）' : model.title;
      const row = panel.locator('.model').filter({ hasText: title });
      const input = row.locator('input[type=file]');
      let assets = model.assets;
      if (model === gpu && fallback) {
        const bad = assets.find(asset => asset.name.endsWith('encoder_model_q4.onnx'));
        await input.setInputFiles({ name: bad.name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(4096, 65) });
        await row.getByText(title + ' · 未安装（已保存 1/6）', { exact: true }).waitFor({ timeout: 15000 });
        assets = assets.filter(asset => asset !== bad);
      }
      await input.setInputFiles(assets.map(asset => files.get(asset.key)));
      await row.getByText(title + ' · 已安装', { exact: true }).waitFor({ timeout: 45000 }).catch(async error => {
        throw new Error((await panel.locator('output').allTextContents()).join(' | '), { cause: error });
      });
    }

    await page.locator('video').evaluate(async video => {
      const local = await fetch('/video.webm');
      video.src = URL.createObjectURL(await local.blob());
      await video.play();
    });
    const blocked = [];
    await context.route('**/*', route => {
      blocked.push(route.request().url());
      return route.abort();
    });
    await context.setOffline(true);
    await panel.getByRole('button', { name: '启动字幕', exact: true }).click();
    const output = () => panel.locator('output').allTextContents();
    await page.waitForFunction(() => /本地(?:双语|原文)字幕运行中|LocalCue 无法继续运行|翻译已停止|缺少/.test(document.querySelector('#localcue')?.shadowRoot?.querySelector('output').textContent), null, { timeout: 75000 }).catch(async error => {
      throw new Error((await panel.locator('output').allTextContents()).join(' | '), { cause: error });
    });
    assert.match((await output()).join(' | '), settings.translate ? /本地双语字幕运行中/ : /本地原文字幕运行中/);
    const asrStatus = gpuAsr ? 'SenseVoice 使用 WebGPU。' : asrFallback
      ? 'SenseVoice 使用 CPU WASM。WebGPU 初始化失败，已回退。' : settings.asr === 'whisper'
      ? 'Whisper 使用 CPU WASM。' : 'SenseVoice 使用 CPU WASM。';
    await panel.getByText(asrStatus, { exact: true }).waitFor();
    if (settings.translate) {
      const backend = webgpu ? /翻译使用 WebGPU（Q4）/ : /翻译使用 CPU WASM（Q8）/;
      await panel.getByText(backend).waitFor();
      if (fallback) await panel.getByText(/翻译使用 CPU WASM.*WebGPU 初始化失败，已回退/).waitFor();
    }
    if (gpuAsr || asrFallback) await page.locator('video').evaluate(video => { video.currentTime = 0; });
    const original = panel.locator('.captions span').first();
    const translation = panel.locator('.captions span').last();
    await original.waitFor({ state: 'visible', timeout: 50000 }).catch(async error => {
      throw new Error((await panel.locator('output').allTextContents()).join(' | '), { cause: error });
    });
    if (settings.translate) await translation.waitFor({ state: 'visible', timeout: 28000 });
    const en = await original.textContent();
    const zh = await translation.textContent();
    const expected = { en: /ask|country|fellow/i, ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ko: /[\p{Script=Hangul}]/u };
    assert.match(en, expected[language]);
    if (settings.translate) assert.match(zh, /[\p{Script=Han}]/u);
    console.log(asrStatus, en, '/', zh);
    await page.locator('video').evaluate(video => { video.currentTime = 0; });
    await panel.locator('.captions').waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('video').evaluate(video => video.pause());
    await panel.getByText('视频已暂停。').waitFor();
    await page.locator('video').evaluate(video => video.play());
    await (settings.translate ? translation : original).waitFor({ state: 'visible', timeout: 50000 });
    assert.deepEqual(blocked, []);
    console.log('Offline inference, cue reset on seek, and pause/resume passed with zero external requests.');
  }
} finally {
  await browser.close();
  server.close();
}
