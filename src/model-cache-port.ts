export interface ModelCacheConnection {
  keys: string[];
  port: MessagePort;
}

type ReadResult = { file: Blob | undefined } | { error: string };

export function serveModelCache(keys: string[], read: (key: string) => Promise<Blob | undefined>) {
  const channel = new MessageChannel();
  const allowed = new Set(keys);
  channel.port1.onmessage = async ({ data: key, ports }: MessageEvent<string>) => {
    const [reply] = ports;
    if (!reply) return;
    let result: ReadResult;
    try {
      result = { file: allowed.has(key) ? await read(key) : undefined };
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    reply.postMessage(result);
    reply.close();
  };
  return { connection: { keys, port: channel.port2 }, close: () => channel.port1.close() };
}

export function readModelFile(connection: ModelCacheConnection, key: string): Promise<Blob | undefined> {
  const reply = new MessageChannel();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reply.port1.close();
      reject(new Error('读取本地共享模型超时。'));
    }, 90_000);
    reply.port1.onmessage = ({ data }: MessageEvent<ReadResult>) => {
      clearTimeout(timer);
      reply.port1.close();
      if ('error' in data) reject(new Error(data.error));
      else resolve(data.file);
    };
    try { connection.port.postMessage(key, [reply.port2]); }
    catch (error) {
      clearTimeout(timer);
      reply.port1.close();
      reply.port2.close();
      reject(error);
    }
  });
}
