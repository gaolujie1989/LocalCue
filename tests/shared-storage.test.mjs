import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { openSharedModelCache } from './src/shared-storage';
      export { ort } from './src/models';
      export { readModelFile, serveModelCache } from './src/model-cache-port';
    `,
  },
  bundle: true, write: false, format: 'esm',
});
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64');
const { openSharedModelCache, ort, readModelFile, serveModelCache } = await import(moduleUrl);

test('shared model files become available only after all chunks are saved', async () => {
  const contents = new Map();
  const directories = new Set();
  let failWrite = true;
  globalThis.CAT = { agent: { opfs: {
    async list(directory = '') {
      const prefix = directory ? directory + '/' : '';
      const children = (paths, type) => [...paths].filter(path =>
        path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
        .map(path => ({ name: path.slice(prefix.length), type }));
      return [...children(directories, 'directory'), ...children(contents.keys(), 'file')];
    },
    async read(path) {
      if (!contents.has(path)) throw new Error('Missing file');
      return { content: contents.get(path) };
    },
    async write(path, content) {
      const parts = path.split('/');
      for (let end = 1; end < parts.length; end++) directories.add(parts.slice(0, end).join('/'));
      if (failWrite && parts.length === 3 && parts.at(-1) !== '0') throw new Error('Interrupted write');
      contents.set(path, content);
      return { size: content.length };
    },
    async delete(path) {
      for (const key of contents.keys()) if (key === path || key.startsWith(path + '/')) contents.delete(key);
      directories.delete(path);
      return { success: true };
    },
  } } };
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      void blob.arrayBuffer().then(buffer => {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(buffer).toString('base64');
        this.onload();
      });
    }
  };

  try {
    const asset = ort.assets[0];
    const first = await openSharedModelCache();
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 33, 165);
    const file = new Blob([bytes]);
    await assert.rejects(first.write(asset, file), /Interrupted write/);
    assert.equal((await openSharedModelCache()).has(asset), false);
    assert.equal(contents.size, 0);

    failWrite = false;
    await first.write(asset, file);
    const { openSharedModelCache: openSecondCache } = await import(moduleUrl + '#second-page');
    const second = await openSecondCache();
    assert.equal(second.has(asset), true);
    const { connection, close } = serveModelCache([asset.key], second.read);
    try {
      const loaded = await readModelFile(connection, asset.key);
      assert.deepEqual(Buffer.from(await loaded.arrayBuffer()), bytes);
      assert.equal(await readModelFile(connection, 'unlisted'), undefined);
    } finally {
      connection.port.close();
      close();
    }

    await second.remove(asset);
    assert.equal((await openSharedModelCache()).has(asset), false);
    assert.equal(contents.size, 0);
  } finally {
    delete globalThis.CAT;
    delete globalThis.FileReader;
  }
});

test('stable ScriptCat can fall back when the Agent service is unavailable', async () => {
  globalThis.CAT = { agent: { opfs: {
    async list() { throw new Error('gm api is not found'); },
    read() {}, write() {}, delete() {},
  } } };
  try { assert.equal(await openSharedModelCache(), undefined); }
  finally { delete globalThis.CAT; }
});
