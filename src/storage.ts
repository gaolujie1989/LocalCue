import type { Asset, Model } from './models';
import { readModelFile, serveModelCache, type ModelCacheConnection } from './model-cache-port';
import type { SharedModelCache } from './shared-storage';

const databaseName = 'localcue-models';
const storeName = 'files';
let database: Promise<IDBDatabase> | undefined;
let sharedConnection: ModelCacheConnection | undefined;

export function useSharedModelCache(connection: ModelCacheConnection | undefined) {
  sharedConnection = connection;
}

export function relaySharedModelCache() {
  const connection = sharedConnection;
  if (connection) return serveModelCache(connection.keys, key => readModelFile(connection, key));
}

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('模型缓存被另一个标签页占用。'));
  }).catch(error => { database = undefined; throw error; });
  return database;
}

async function read<T>(operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName);
    const request = operation(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function write(operation: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onerror = event => reject((event.target as IDBRequest).error ?? transaction.error);
    transaction.onabort = () => reject(transaction.error);
    operation(transaction.objectStore(storeName));
  });
}

function readSiteAsset(key: string): Promise<Blob | undefined> {
  return read(store => store.get(key));
}

export async function readAsset(key: string): Promise<Blob | undefined> {
  if (sharedConnection?.keys.includes(key)) {
    try { return await readModelFile(sharedConnection, key); }
    catch (error) {
      const local = await readSiteAsset(key);
      if (local) return local;
      throw error;
    }
  }
  return readSiteAsset(key);
}

export async function requireAsset(asset: Asset): Promise<Blob> {
  const file = await readAsset(asset.key);
  if (!file) throw new Error('缺少模型文件 ' + asset.name);
  await checkFile(asset, file);
  return file;
}

async function hasSiteAsset(asset: Asset) {
  if (asset.bytes !== undefined) {
    const file = await readSiteAsset(asset.key);
    return file?.size === asset.bytes && await matchesContentPrefix(asset, file);
  }
  return await read(store => store.count(asset.key)) > 0;
}

export async function missingModelAssets(model: Model, shared?: SharedModelCache): Promise<Asset[]> {
  const available = await Promise.all(model.assets.map(asset =>
    shared?.has(asset) || sharedConnection?.keys.includes(asset.key) || hasSiteAsset(asset)));
  return model.assets.filter((_, index) => !available[index]);
}

export async function hasModel(model: Model): Promise<boolean> {
  return (await missingModelAssets(model)).length === 0;
}

export async function deleteModel(model: Model, shared?: SharedModelCache): Promise<void> {
  for (const asset of model.assets) await shared?.remove(asset);
  await write(store => { model.assets.forEach(file => store.delete(file.key)); });
}

declare function GM_xmlhttpRequest(options: {
  method: string; url: string; responseType: 'blob'; anonymous: boolean;
  onload: (result: { status: number; response: Blob | ArrayBuffer }) => void;
  onerror: () => void; ontimeout: () => void; onabort: () => void; timeout: number;
  onprogress: (progress: { loaded: number; total: number }) => void;
}): void;

type Progress = (loaded: number, total: number) => void;

async function fetchAsset(asset: Asset, progress: Progress): Promise<Blob> {
  const response = await fetch(asset.url, { credentials: 'omit' });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const total = asset.bytes ?? (Number(response.headers.get('content-length')) || 0);
  if (!response.body) return response.blob();

  let loaded = 0;
  let lastReport = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      if (performance.now() - lastReport > 200) {
        progress(loaded, total);
        lastReport = performance.now();
      }
      controller.enqueue(chunk);
    },
  }));
  // Let the browser assemble and spill the Blob to disk without retaining
  // a second copy of every chunk in the userscript's JavaScript heap.
  return new Response(stream).blob();
}

function downloadViaScriptCat(asset: Asset, progress: Progress): Promise<Blob> {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: 'GET', url: asset.url, responseType: 'blob', anonymous: true, timeout: 300000,
      onload: ({ status, response }) => {
        if (status < 200 || status >= 300 || !response) {
          reject(new Error('脚本猫请求失败（HTTP ' + status + '）'));
          return;
        }
        resolve(response instanceof Blob ? response : new Blob([response]));
      },
      onerror: () => reject(new Error('脚本猫网络请求失败')),
      ontimeout: () => reject(new Error('脚本猫请求超时')),
      onabort: () => reject(new Error('脚本猫请求已取消')),
      onprogress: info => progress(info.loaded, asset.bytes ?? info.total),
    });
  });
}

async function downloadAsset(asset: Asset, progress: Progress): Promise<Blob> {
  try { return await fetchAsset(asset, progress); }
  catch (error) {
    if (typeof GM_xmlhttpRequest !== 'function') throw error;
    progress(0, asset.bytes ?? 0);
    return downloadViaScriptCat(asset, progress);
  }
}

function checkSize(asset: Asset, file: Blob) {
  if (!file.size) throw new Error('文件为空 ' + asset.name);
  if (asset.bytes !== undefined && file.size !== asset.bytes) {
    throw new Error('模型文件不完整。' + asset.name + ' 应为 ' + asset.bytes.toLocaleString() + ' 字节，实际为 ' + file.size.toLocaleString() + ' 字节。');
  }
}

function megabytes(bytes: number) {
  return (bytes / 1_000_000).toFixed(1) + ' MB';
}

async function matchesContentPrefix(asset: Asset, file: Blob) {
  if (asset.contentPrefix === undefined) return true;
  return await file.slice(0, asset.contentPrefix.length).text() === asset.contentPrefix;
}

async function checkFile(asset: Asset, file: Blob) {
  checkSize(asset, file);
  if (asset.name.endsWith('.json')) {
    try { JSON.parse(await file.text()); }
    catch { throw new Error('无效的 JSON ' + asset.name); }
  } else if (asset.name.endsWith('.wasm')) {
    const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (!signature.every((value, index) => value === [0, 97, 115, 109, 1, 0, 0, 0][index]) || signature.length < 8) {
      throw new Error('无效的 WASM ' + asset.name);
    }
  } else if (asset.contentPrefix !== undefined) {
    if (!await matchesContentPrefix(asset, file)) throw new Error('模型文件格式不符 ' + asset.name);
  } else if (file.size < 1024 || (await file.slice(0, 64).text()).trimStart().startsWith('<')) {
    throw new Error('无效的模型文件 ' + asset.name);
  }
}

export async function installModel(
  model: Model, report: (message: string) => void, files?: FileList, shared?: SharedModelCache,
): Promise<void> {
  const imports = new Map(Array.from(files ?? [], file => [file.name, file]));
  if (files && (!imports.size || Array.from(imports).some(([name]) => !model.assets.some(asset => asset.name === name)))) {
    throw new Error('请选择这个模型对应的文件。');
  }
  for (const [index, asset] of model.assets.entries()) {
    if (files && !imports.has(asset.name)) continue;
    const siteCached = !files && await hasSiteAsset(asset);
    if (!files && (shared?.has(asset) || (!shared && siteCached))) continue;
    const label = '文件 ' + (index + 1) + '/' + model.assets.length + ' · ' + asset.name;
    let file: Blob | undefined = imports.get(asset.name) ?? (siteCached ? await readSiteAsset(asset.key) : undefined);
    if (file && siteCached) {
      try { await checkFile(asset, file); }
      catch { file = undefined; }
    }
    if (!file) {
      report('正在下载 ' + label);
      try {
        file = await downloadAsset(asset, (loaded, total) => {
          report('正在下载 ' + label + ' · ' + megabytes(loaded) + (total ? ' / ' + megabytes(total) : ''));
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error('下载失败。' + label + ' · ' + reason);
      }
    }
    report('正在校验 ' + label);
    await checkFile(asset, file);
    report((shared ? '正在保存到共享缓存 · ' : '正在保存到当前站点 · ') + label);
    try {
      if (shared) await shared.write(asset, file);
      else await write(store => { store.put(file, asset.key); });
    }
    catch (error) {
      if ((error as DOMException)?.name === 'QuotaExceededError') throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error('写入模型缓存失败。' + label + ' · ' + reason);
    }
  }
}
