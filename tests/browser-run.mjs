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
const settings = { language, asr: process.argv.includes('--whisper') ? 'whisper' : 'sensevoice', translate: true, display: 'dual' };
const testModels = weightsPath ? modelCatalog.selectedModels(settings) : [];
const files = new Map();
for (const model of testModels) {
  for (const asset of model.assets) {
    const path = model.id.startsWith('shun89/')
      ? resolve(weightsPath, 'translation-models-v1', asset.name)
      : model.id.startsWith('Xenova/')
      ? resolve(weightsPath, model.id.split('/')[1], ...(asset.name.endsWith('.onnx') ? ['onnx'] : []), asset.name)
      : resolve(weightsPath, '..', ...(model.id === 'sensevoice' ? ['sense'] : []), asset.name);
    files.set(asset.key, path);
  }
}
const fileRoutes = Array.from(files.entries());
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
  if (request.url?.startsWith('/model/')) {
    const index = Number(request.url.split('/').at(-1));
    const file = fileRoutes[index]?.[1];
    try {
      const size = (await stat(file)).size;
      response.writeHead(200, { 'content-length': size, 'content-type': 'application/octet-stream' });
      createReadStream(file).pipe(response);
    } catch { response.writeHead(404).end(); }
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
  args: ['--autoplay-policy=no-user-gesture-required'],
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
    if (!fileRoutes.length) continue;

    await page.evaluate(async keys => {
      const request = indexedDB.open('localcue-models', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const [index, key] of keys.entries()) {
        const result = await fetch('/model/' + index);
        if (!result.ok) throw new Error('Test model fixture missing: ' + key);
        const data = await result.blob();
        await new Promise((resolve, reject) => {
          const tx = db.transaction('files', 'readwrite');
          tx.objectStore('files').put(data, key);
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
      }
      db.close();
    }, fileRoutes.map(([key]) => key));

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
    await page.waitForFunction(() => /本地双语字幕运行中|LocalCue 无法继续运行|翻译已停止|缺少/.test(document.querySelector('#localcue')?.shadowRoot?.querySelector('output').textContent), null, { timeout: 45000 }).catch(async error => {
      throw new Error((await panel.locator('output').allTextContents()).join(' | '), { cause: error });
    });
    assert.match((await panel.locator('output').allTextContents()).join(' | '), /本地双语字幕运行中/);
    const original = panel.locator('.captions span').first();
    const translation = panel.locator('.captions span').last();
    await original.waitFor({ state: 'visible', timeout: 50000 }).catch(async error => {
      throw new Error((await panel.locator('output').allTextContents()).join(' | '), { cause: error });
    });
    await translation.waitFor({ state: 'visible', timeout: 28000 });
    const [en, zh] = await Promise.all([original.textContent(), translation.textContent()]);
    const expected = { en: /ask|country|fellow/i, ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ko: /[\p{Script=Hangul}]/u };
    assert.match(en, expected[language]);
    assert.match(zh, /[\p{Script=Han}]/u);
    console.log(settings.asr, en, '/', zh);
    await page.locator('video').evaluate(video => { video.currentTime = 0; });
    await panel.locator('.captions').waitFor({ state: 'hidden', timeout: 2500 });
    await page.locator('video').evaluate(video => video.pause());
    await panel.getByText('视频已暂停。').waitFor();
    await page.locator('video').evaluate(video => video.play());
    await translation.waitFor({ state: 'visible', timeout: 50000 });
    assert.deepEqual(blocked, []);
    console.log('Offline inference, cue reset on seek, and pause/resume passed with zero external requests.');
  }
} finally {
  await browser.close();
  server.close();
}
