import { loadAsr, loadTranslation } from './engines';
import { testWasm } from './probe';
import { type AudioChunk, type Cue, type WorkerInput, type WorkerOutput } from './protocol';
import { VoiceSegments } from './vad';

const post = (message: WorkerOutput) => self.postMessage(message);
const description = (error: unknown) => error instanceof Error ? error.message : String(error);
const vad = new VoiceSegments();
let generation = 0;
let nextCue = 0;
let busy = false;
let transcribe: Awaited<ReturnType<typeof loadAsr>> | undefined;
let translate: Awaited<ReturnType<typeof loadTranslation>>;
let queuedAudio: AudioChunk | undefined;
let queuedTranslation: { cue: Cue; expires: number } | undefined;
let latestAudio = 0;

function reset(nextGeneration: number) {
  generation = nextGeneration;
  vad.reset();
  queuedAudio = undefined;
  queuedTranslation = undefined;
  latestAudio = 0;
}

function enqueue(segment?: AudioChunk) {
  if (!segment || !transcribe) return;
  if (queuedAudio) post({ type: 'lag' });
  queuedAudio = segment;
  void drain();
}

async function drain() {
  if (busy || !transcribe) return;
  busy = true;
  try {
    while (queuedAudio || queuedTranslation) {
      const active = generation;
      const audio = queuedAudio;
      if (audio) {
        queuedAudio = undefined;
        if (latestAudio - audio.end > 5) {
          post({ type: 'lag' });
          continue;
        }
        const text = await transcribe(audio.pcm);
        if (active !== generation || !text) continue;
        const cue = { id: ++nextCue, start: audio.start, end: audio.end, text };
        post({ type: 'cue', generation: active, cue });
        if (translate) queuedTranslation = { cue, expires: performance.now() + 4500 };
      } else if (queuedTranslation && translate) {
        const { cue, expires } = queuedTranslation;
        queuedTranslation = undefined;
        if (performance.now() > expires) continue;
        try {
          const translation = await translate(cue.text);
          if (active === generation && translation) {
            post({ type: 'cue', generation: active, cue: { ...cue, translation } });
          }
        } catch (error) {
          translate = undefined;
          queuedTranslation = undefined;
          post({ type: 'translation-error', message: description(error) });
        }
      }
      // Give pending PCM and reset messages a chance to run between inferences.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } catch (error) {
    queuedAudio = undefined;
    queuedTranslation = undefined;
    post({ type: 'error', message: description(error) });
  } finally {
    busy = false;
  }
}

self.addEventListener('unhandledrejection', event => {
  const rejection = event as PromiseRejectionEvent;
  post({ type: 'error', message: description(rejection.reason) });
  rejection.preventDefault();
});

self.onmessage = async ({ data }: MessageEvent<WorkerInput>) => {
  if (data.type === 'probe') {
    try { await testWasm(); post({ type: 'wasm' }); }
    catch (error) { post({ type: 'error', message: 'WASM 无法启动。' + description(error) }); }
  } else if (data.type === 'load') {
    reset(data.generation);
    try {
      transcribe = await loadAsr(data.settings);
      try { translate = await loadTranslation(data.settings); }
      catch (error) { post({ type: 'translation-error', message: description(error) }); }
      post({ type: 'ready' });
    } catch (error) {
      post({ type: 'error', message: description(error) });
    }
  } else if (data.type === 'reset') {
    reset(data.generation);
  } else if (data.type === 'flush') {
    if (data.generation === generation) enqueue(vad.flush());
  } else if (data.type === 'audio') {
    post({ type: 'ack' });
    if (data.generation !== generation || !transcribe) return;
    if (latestAudio && Math.abs(data.start - latestAudio) > 0.4) vad.reset();
    latestAudio = data.end;
    const segment = vad.push(data);
    // Let the ACK leave the worker before synchronous WASM decoding starts.
    if (segment) setTimeout(() => { if (data.generation === generation) enqueue(segment); }, 0);
  }
};
