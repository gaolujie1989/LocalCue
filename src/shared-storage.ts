import { allModels, type Asset } from './models';

interface OpfsEntry {
  name: string;
  type: 'file' | 'directory';
}

interface ScriptCatOpfs {
  list(path?: string): Promise<OpfsEntry[]>;
  read(path: string, format: 'text'): Promise<{ content: string }>;
  write(path: string, content: string): Promise<{ size: number }>;
  delete(path: string): Promise<{ success: true }>;
}

declare const CAT: { agent?: { opfs?: ScriptCatOpfs } } | undefined;

const directory = 'LocalCue-models-v1';
const chunkBytes = 3 * 1024 * 1024;
const fileName = (key: string) => encodeURIComponent(key);
const path = (key: string) => directory + '/' + fileName(key);
const chunksPath = (id: string) => directory + '/' + id;

interface ModelRecord {
  id: string;
  size: number;
}

async function readRecord(opfs: ScriptCatOpfs, key: string): Promise<ModelRecord> {
  const { content } = await opfs.read(path(key), 'text');
  const record = JSON.parse(content) as ModelRecord;
  if (!/^[a-f0-9]{32}$/.test(record.id) || !Number.isSafeInteger(record.size) || record.size <= 0) {
    throw new Error('共享模型记录无效。');
  }
  return record;
}

async function encodeChunk(chunk: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',', 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(chunk);
  });
}

function decodeChunk(content: string): Uint8Array<ArrayBuffer> {
  const fromBase64 = (Uint8Array as typeof Uint8Array & {
    fromBase64?: (value: string) => Uint8Array<ArrayBuffer>;
  }).fromBase64;
  if (fromBase64) return fromBase64(content);
  const bytes = atob(content);
  const result = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index++) result[index] = bytes.charCodeAt(index);
  return result;
}

async function readChunks(opfs: ScriptCatOpfs, record: ModelRecord) {
  const parts: Blob[] = [];
  for (let offset = 0; offset < record.size; offset += chunkBytes) {
    const { content } = await opfs.read(chunksPath(record.id) + '/' + offset, 'text');
    const bytes = decodeChunk(content);
    if (bytes.length !== Math.min(chunkBytes, record.size - offset)) throw new Error('共享模型文件不完整。');
    parts.push(new Blob([bytes]));
  }
  return new Blob(parts);
}

export async function openSharedModelCache() {
  const opfs = typeof CAT === 'undefined' ? undefined : CAT?.agent?.opfs;
  if (!opfs?.list || !opfs.read || !opfs.write || !opfs.delete) return;

  let entries: OpfsEntry[];
  try {
    const root = await opfs.list();
    entries = root.some(entry => entry.type === 'directory' && entry.name === directory) ? await opfs.list(directory) : [];
  } catch (error) {
    const description = String(error);
    if (/AgentService is not available|(?:api|method) (?:is )?not found|unknown api/i.test(description)) return;
    throw new Error('无法读取脚本猫共享缓存。' + description);
  }
  const names = new Set(entries.filter(entry => entry.type === 'file').map(entry => entry.name));
  const keys = new Set(allModels.flatMap(model => model.assets.map(asset => asset.key)));
  const records = new Map<string, ModelRecord>();
  await Promise.all([...keys].filter(key => names.has(fileName(key))).map(async key => {
    // A record may have been deleted since list() completed.
    const record = await readRecord(opfs, key).catch(() => undefined);
    if (record) records.set(key, record);
  }));
  return {
    has(asset: Asset) {
      const record = records.get(asset.key);
      return record !== undefined && (asset.bytes === undefined || record.size === asset.bytes);
    },
    async read(key: string) {
      const record = records.get(key);
      if (!record) return;
      try { return await readChunks(opfs, record); }
      catch (error) {
        // A replacement in another tab can retire the chunk directory during a read.
        const current = await readRecord(opfs, key).catch(() => undefined);
        if (!current || current.id === record.id) throw error;
        records.set(key, current);
        return readChunks(opfs, current);
      }
    },
    async write(asset: Asset, file: Blob) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const record = { id, size: file.size };
      const previous = records.get(asset.key);
      try {
        // ScriptCat's blob transport retains extension blob URLs. Bounded text chunks
        // avoid pinning a full copy of every weight file in the offscreen document.
        for (let offset = 0; offset < file.size; offset += chunkBytes) {
          const data = await encodeChunk(file.slice(offset, offset + chunkBytes));
          const { size } = await opfs.write(chunksPath(id) + '/' + offset, data);
          if (size !== data.length) throw new Error('脚本猫保存的模型文件大小不符。' + asset.name);
        }
      } catch (error) {
        await opfs.delete(chunksPath(id)).catch(() => {});
        throw error;
      }
      // Publish only after every chunk has been committed to the extension's storage.
      await opfs.write(path(asset.key), JSON.stringify(record));
      records.set(asset.key, record);
      if (previous) await opfs.delete(chunksPath(previous.id)).catch(() => {});
    },
    async remove(asset: Asset) {
      const record = records.get(asset.key);
      if (!record) return;
      try { await opfs.delete(path(asset.key)); }
      catch (error) {
        // A different tab can delete the same model while this panel is open.
        if ((await opfs.list(directory)).some(entry => entry.name === fileName(asset.key))) throw error;
      }
      records.delete(asset.key);
      await opfs.delete(chunksPath(record.id)).catch(() => {});
    },
  };
}

export type SharedModelCache = NonNullable<Awaited<ReturnType<typeof openSharedModelCache>>>;
