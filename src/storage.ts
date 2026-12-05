import type { Asset, Model } from './models';

const databaseName = 'localcue-models';
const storeName = 'files';
let database: Promise<IDBDatabase> | undefined;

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
    transaction.onabort = () => reject(transaction.error);
    operation(transaction.objectStore(storeName));
  });
}

export function readAsset(key: string): Promise<Blob | undefined> {
  return read(store => store.get(key));
}

export async function requireAsset(asset: Asset): Promise<Blob> {
  const file = await readAsset(asset.key);
  if (!file) throw new Error('缺少模型文件 ' + asset.name);
  return file;
}

async function hasAsset(asset: Asset) {
  return await read(store => store.count(asset.key)) > 0;
}

export async function hasModel(model: Model): Promise<boolean> {
  return (await Promise.all(model.assets.map(hasAsset))).every(Boolean);
}

export async function deleteModel(model: Model): Promise<void> {
  await write(store => { model.assets.forEach(file => store.delete(file.key)); });
}

declare function GM_xmlhttpRequest(options: {
  method: string; url: string; responseType: 'blob'; anonymous: boolean;
  onload: (result: { status: number; response: Blob | ArrayBuffer }) => void;
  onerror: () => void; ontimeout: () => void; timeout: number;
  onprogress: (progress: { loaded: number; total: number }) => void;
}): void;

async function downloadAsset(asset: Asset, progress: (loaded: number, total: number) => void): Promise<Blob> {
  let response: Response;
  try {
    response = await fetch(asset.url, { credentials: 'omit' });
  } catch (error) {
    if (typeof GM_xmlhttpRequest !== 'function') throw error;
    return new Promise((resolve, reject) => {
      const failed = () => reject(new Error('下载失败，可以手动下载后导入 ' + asset.name));
      GM_xmlhttpRequest({
        method: 'GET', url: asset.url, responseType: 'blob', anonymous: true, timeout: 300000,
        onload: result => {
          if (result.status >= 200 && result.status < 300) {
            resolve(result.response instanceof Blob ? result.response : new Blob([result.response]));
          } else failed();
        },
        onerror: failed, ontimeout: failed, onprogress: info => progress(info.loaded, info.total),
      });
    });
  }
  if (!response.ok) throw new Error('下载失败 HTTP ' + response.status + ' ' + asset.name);
  if (!response.body) return response.blob();

  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  let lastReport = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array<ArrayBuffer>);
      loaded += value.byteLength;
      if (performance.now() - lastReport > 200) {
        progress(loaded, total);
        lastReport = performance.now();
      }
    }
  } finally {
    reader.releaseLock();
  }
  progress(loaded, total);
  return new Blob(chunks);
}

async function checkFile(asset: Asset, file: Blob) {
  if (!file.size) throw new Error('文件为空 ' + asset.name);
  if (asset.name.endsWith('.json')) {
    try { JSON.parse(await file.text()); }
    catch { throw new Error('无效的 JSON ' + asset.name); }
  } else if (asset.name.endsWith('.wasm')) {
    const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (!signature.every((value, index) => value === [0, 97, 115, 109, 1, 0, 0, 0][index]) || signature.length < 8) {
      throw new Error('无效的 WASM ' + asset.name);
    }
  } else if (file.size < 1024 || (await file.slice(0, 64).text()).trimStart().startsWith('<')) {
    throw new Error('无效的模型文件 ' + asset.name);
  }
}

export async function installModel(model: Model, report: (message: string) => void, files?: FileList): Promise<void> {
  const imports = new Map(Array.from(files ?? [], file => [file.name, file]));
  if (files && (!imports.size || Array.from(imports).some(([name]) => !model.assets.some(asset => asset.name === name)))) {
    throw new Error('请选择这个模型对应的文件。');
  }
  for (const asset of model.assets) {
    if (files && !imports.has(asset.name)) continue;
    if (!files && await hasAsset(asset)) continue;
    const file = imports.get(asset.name) ?? await downloadAsset(asset, (loaded, total) => {
      report(asset.name + ' ' + (loaded / 1_000_000).toFixed(1) + ' MB' + (total ? ' / ' + (total / 1_000_000).toFixed(1) + ' MB' : ''));
    });
    await checkFile(asset, file);
    await write(store => { store.put(file, asset.key); });
  }
}
