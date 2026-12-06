import type { Model } from './models';

export const rate = 16_000;

export type Language = 'en' | 'zh' | 'yue' | 'ja' | 'ko' | 'de';
export type Asr = 'sensevoice' | 'whisper';
export type Display = 'dual' | 'original' | 'translated';
export type TranslationDevice = 'auto' | 'wasm';

export interface Settings {
  language: Language;
  asr: Asr;
  translate: boolean;
  translationDevice: TranslationDevice;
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
  | { type: 'load'; settings: Settings }
  | { type: 'transcribe'; generation: number; segment: AudioChunk }
  | { type: 'translate'; generation: number; cue: Cue };

export type WorkerOutput =
  | { type: 'wasm' | 'ready' }
  | { type: 'gpu'; available: boolean }
  | { type: 'translation-backend'; message: string; parallel: boolean }
  | { type: 'error' | 'translation-error'; message: string }
  | { type: 'asr-result'; generation: number; cue?: Cue }
  | { type: 'translation-result'; generation: number; cue?: Cue; error?: string };

export type TranslationWorkerInput =
  | { type: 'load'; model: Model; prefix: string; device: 'webgpu' | 'wasm' }
  | { type: 'translate'; text: string };
export type TranslationWorkerOutput = { text: string } | { error: string };
