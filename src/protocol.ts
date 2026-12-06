import type { Model } from './models';
import type { ModelCacheConnection } from './model-cache-port';

export const rate = 16_000;

export type Language = 'en' | 'zh' | 'yue' | 'ja' | 'ko' | 'de';
export type Asr = 'sensevoice' | 'whisper';
export type Display = 'dual' | 'original' | 'translated';
export type InferenceDevice = 'auto' | 'wasm';

export interface Settings {
  language: Language;
  asr: Asr;
  asrDevice: InferenceDevice;
  translate: boolean;
  translationDevice: InferenceDevice;
  display: Display;
}

export interface AudioChunk {
  pcm: Float32Array;
  start: number;
  end: number;
}

export interface Cue {
  id: number;
  start: number;
  end: number;
  text: string;
  translation?: string;
}

export type WorkerInput =
  | { type: 'probe'; checkGpu: boolean }
  | { type: 'load'; settings: Settings; cache?: ModelCacheConnection }
  | { type: 'transcribe'; generation: number; segment: AudioChunk }
  | { type: 'translate'; generation: number; cue: Cue };

export type WorkerOutput =
  | { type: 'wasm' | 'ready' }
  | { type: 'gpu'; available: boolean }
  | { type: 'asr-backend'; message: string }
  | { type: 'translation-backend'; message: string; parallel: boolean }
  | { type: 'error' | 'translation-error'; message: string }
  | { type: 'asr-result'; generation: number; cue?: Cue }
  | { type: 'translation-result'; generation: number; cue?: Cue; error?: string };

export type InferenceWorkerInput =
  | { type: 'load-translation'; model: Model; prefix: string; device: 'webgpu' | 'wasm'; cache?: ModelCacheConnection }
  | { type: 'load-sensevoice'; language: Language; cache?: ModelCacheConnection }
  | { type: 'translate'; text: string }
  | { type: 'transcribe'; pcm: Float32Array };
export type InferenceWorkerOutput = { text: string } | { error: string };
