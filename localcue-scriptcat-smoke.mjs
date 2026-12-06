import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { build } from './node_modules/esbuild/lib/main.js';
import { chromium, expect } from './node_modules/@playwright/test/index.mjs';

const pageFixture = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { openSharedModelCache } from './src/shared-storage';
      import { installModel } from './src/storage';
      import { ort } from './src/models';
      import { serveModelCache } from './src/model-cache-port';
      const status = document.createElement('div');
      status.id = 'probe-result';
      document.body.append(status);
      void (async () => {
        const cache = await openSharedModelCache();
        if (!cache) throw Error('Cache API missing');
        const size = 7 * 1024 * 1024 + 13;
        const asset = ort.assets[0];
        if (location.pathname.endsWith('/write')) {
          const bytes = new Uint8Array(size).fill(42);
          bytes.set([0, 97, 115, 109, 1, 0, 0, 0]);
          bytes[size - 1] = 119;
          const originalFetch = fetch;
          globalThis.fetch = () => { throw Error('Model was fetched from the network'); };
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('localcue-models', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('files');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          await new Promise(resolve => {
            const tx = db.transaction('files', 'readwrite');
            tx.objectStore('files').put(new Blob([bytes]), asset.key);
            tx.oncomplete = resolve;
          });
          db.close();
          await installModel(ort, msg => { status.textContent = msg; }, undefined, cache);
          globalThis.fetch = originalFetch;
          status.textContent = cache.has(asset) ? 'WROTE' : 'MISSING AFTER WRITE';
          return;
        }
        if (!cache.has(asset)) throw Error('Missing shared model on other origin');
        const { connection, close } = serveModelCache([asset.key], cache.read);
        const reply = new MessageChannel();
        const result = new Promise(resolve => { reply.port1.onmessage = event => resolve(event.data); });
        connection.port.postMessage(asset.key, [reply.port2]);
        const { file, error } = await result;
        close();
        reply.port1.close();
        if (error) throw Error(error);
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.length !== size || bytes[8] !== 42 || bytes[size - 1] !== 119) throw Error('Shared bytes do not match');
        status.textContent = 'READ WITHOUT DOWNLOAD';
      })().catch(error => { status.textContent = 'ERROR: ' + error; });
    `,
  },
  bundle: true,
  write: false,
  format: 'iife',
});
const source = `// ==UserScript==
// @name       LocalCue cache smoke test
// @namespace  localcue-test
// @version    1.0.0
// @match      http://127.0.0.1/*
// @match      http://localhost/*
// @grant      CAT.agent.opfs
// @inject-into content
// ==/UserScript==
` + pageFixture.outputFiles[0].text;

const server = createServer((req, res) => {
  if (req.url === '/probe.user.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(source);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>LocalCue smoke test</title>');
});
await new Promise(resolve => server.listen(0, resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const profile = resolve('localcue-beta-test-profile');
const extension = resolve('localcue-scriptcat-beta');
const launch = () => chromium.launchPersistentContext(profile, {
  executablePath: resolve('localcue-full-browser/chrome-linux64/chrome'),
  args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  locale: 'en-US',
  ignoreDefaultArgs: ['--disable-extensions'],
  headless: false,
});

let context;
try {
  context = await launch();
  let extensionWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 10000 });
  const root = new URL(extensionWorker.url()).origin.replace('null', extensionWorker.url().split('/').slice(0, 3).join('/'));
  const extensionDetails = context.pages()[0];
  console.log('Extension', root, await extensionWorker.evaluate(() => { try { return typeof chrome.userScripts; } catch { return 'undefined'; } }));
  if (await extensionWorker.evaluate(() => typeof chrome.userScripts === 'undefined')) {
    await extensionDetails.goto('chrome://extensions/?id=' + new URL(extensionWorker.url()).hostname);
    const allow = extensionDetails.locator('#allow-user-scripts cr-toggle');
    await allow.waitFor({ timeout: 10000 });
    if (await allow.getAttribute('aria-pressed') !== 'true') await allow.click();
    console.log('Allowed user scripts', await extensionWorker.evaluate(() => { try { return typeof chrome.userScripts; } catch { return 'undefined'; } }));
  }
  await new Promise(resolve => setTimeout(resolve, 2000));
  const configured = context.pages().find(page => page.url().startsWith(root + '/src/options.html'));
  const opening = configured ? undefined : context.waitForEvent('page', { timeout: 12000 });
  if (!configured) await extensionWorker.evaluate(() => chrome.runtime.openOptionsPage());
  const installed = configured ?? await opening;
  await installed.waitForURL(root + '/src/options.html**', { timeout: 12000 });
  const install = await installed.evaluate(code => chrome.runtime.sendMessage({
    action: 'serviceWorker/script/installByCode',
    data: { uuid: crypto.randomUUID(), code, upsertBy: 'user' },
  }), source);
  if (install?.code || !install?.data?.uuid) throw Error('Fixture install failed: ' + JSON.stringify(install));
  console.log('Fixture registered', install.data.uuid);
  const videoPage = await context.newPage();
  context.on('page', async newPage => {
    if (!newPage.url().startsWith(root)) await newPage.waitForURL(root + '/**', { timeout: 10000 }).catch(() => {});
    if (!newPage.url().startsWith(root)) return;
    const buttons = newPage.getByRole('button');
    console.log('Permission window', newPage.url(), await newPage.locator('body').innerText().catch(() => ''), await buttons.allTextContents().catch(() => []));
    const permanent = newPage.getByTestId('confirm-duration-permanent');
    if (await permanent.waitFor({ timeout: 4000 }).then(() => true, () => false)) await permanent.click();
    const approve = newPage.getByRole('button', { name: /^(Always Allow|Allow|Permanent Allow|永久允许|允许)$/i }).first();
    if (await approve.isVisible()) await approve.click();
  });
  await videoPage.goto(base + '/write');
  await expect(videoPage.locator('#probe-result')).toHaveText('WROTE', { timeout: 25000 });
  await context.close();
  context = await launch();
  extensionWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 10000 });
  const second = await context.newPage();
  await second.goto(base.replace('127.0.0.1', 'localhost') + '/read');
  await expect(second.locator('#probe-result')).toHaveText('READ WITHOUT DOWNLOAD', { timeout: 15000 });
  console.log('ScriptCat Beta passed: migrated model from site IndexedDB, restarted browser, read identical bytes on a different origin.');
} finally {
  await context?.close();
  server.close();
}
