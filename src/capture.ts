import workletCode from 'inline:worklet';

type CapturableVideo = HTMLVideoElement & { captureStream?: () => MediaStream };
export type CaptureState = 'no-track' | 'muted' | 'ended' | 'connected';

type ScriptPolicy = { createScriptURL(url: string): unknown };
const scriptUrls = new Set<string>();
let scriptPolicy: ScriptPolicy | null | undefined;

export function blobScript(code: string) {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  scriptUrls.add(url);
  if (scriptPolicy === undefined) {
    const factory = (window as Window & {
      trustedTypes?: { createPolicy(name: string, rules: { createScriptURL(url: string): string }): ScriptPolicy };
    }).trustedTypes;
    scriptPolicy = null;
    try {
      scriptPolicy = factory?.createPolicy('localcue-bundled-scripts', {
        createScriptURL(candidate) {
          if (!scriptUrls.has(candidate)) throw new TypeError('Unexpected LocalCue script URL');
          return candidate;
        },
      }) ?? null;
    } catch { /* Some sites restrict which named policies can be created. */ }
  }
  return {
    reference: (scriptPolicy ? scriptPolicy.createScriptURL(url) : url) as string,
    revoke() {
      scriptUrls.delete(url);
      URL.revokeObjectURL(url);
    },
  };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function openCapture(
  video: CapturableVideo,
  onSamples: (pcm: Float32Array) => void,
  onState: (state: CaptureState) => void,
  signal: AbortSignal,
) {
  if (!window.isSecureContext) throw new Error('AudioWorklet 需要 HTTPS 或本机地址。');
  if (video.mediaKeys) throw new Error('浏览器保护了加密媒体的音轨。');
  if (!video.captureStream) throw new Error('此浏览器缺少 video.captureStream()。');
  const context = new AudioContext();
  let stream: MediaStream | undefined;
  let node: AudioWorkletNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let track: MediaStreamTrack | undefined;
  let monitor: GainNode | undefined;
  let resetting = false;
  let stopped = false;
  let contextTimeout = 0;

  const reportTrack = () => onState(!track ? 'no-track' : track.readyState === 'ended' ? 'ended' : track.muted ? 'muted' : 'connected');

  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(contextTimeout);
    signal.removeEventListener('abort', stop);
    stream?.removeEventListener('addtrack', connect);
    stream?.removeEventListener('removetrack', connect);
    source?.disconnect();
    node?.disconnect();
    node?.port.close();
    monitor?.disconnect();
    forgetTrack();
    stream?.getTracks().forEach(item => item.stop());
    void context.close().catch(() => {});
  }

  function forgetTrack() {
    track?.removeEventListener('mute', reportTrack);
    track?.removeEventListener('unmute', reportTrack);
    track?.removeEventListener('ended', reportTrack);
  }

  function connect() {
    const next = stream?.getAudioTracks().find(item => item.readyState === 'live');
    if (next !== track) {
      source?.disconnect();
      forgetTrack();
      track = next;
      if (track && node) {
        source = context.createMediaStreamSource(new MediaStream([track]));
        source.connect(node);
        track.addEventListener('mute', reportTrack);
        track.addEventListener('unmute', reportTrack);
        track.addEventListener('ended', reportTrack);
      }
    }
    reportTrack();
  }

  signal.addEventListener('abort', stop, { once: true });
  const module = blobScript(workletCode);
  try {
    signal.throwIfAborted();
    stream = video.captureStream();
    await Promise.race([
      Promise.all([context.resume(), context.audioWorklet.addModule(module.reference)]),
      new Promise<never>((_, reject) => {
        contextTimeout = window.setTimeout(() => reject(new Error('采音启动超时。请在播放视频时点击按钮。')), 6000);
      }),
    ]);
    signal.throwIfAborted();
    node = new AudioWorkletNode(context, 'localcue-capture');
    node.port.onmessage = ({ data }) => {
      if (data === 'reset') resetting = false;
      else if (!resetting && !stopped) onSamples(data);
    };
    monitor = context.createGain();
    monitor.gain.value = 0;
    node.connect(monitor).connect(context.destination);
    stream.addEventListener('addtrack', connect);
    stream.addEventListener('removetrack', connect);
    connect();
    return {
      sampleRate: context.sampleRate,
      reset() {
        resetting = true;
        node?.port.postMessage('reset');
      },
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  } finally {
    window.clearTimeout(contextTimeout);
    module.revoke();
  }
}
