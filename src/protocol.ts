export const rate = 16_000;

export type Language = 'en' | 'zh' | 'yue' | 'ja' | 'ko' | 'de';
export type Asr = 'sensevoice' | 'whisper';
export type Display = 'dual' | 'original' | 'translated';

export interface Settings {
  language: Language;
  asr: Asr;
  translate: boolean;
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
  | { type: 'probe' }
  | { type: 'load'; settings: Settings; generation: number }
  | { type: 'reset'; generation: number }
  | { type: 'flush'; generation: number }
  | ({ type: 'audio'; generation: number } & AudioChunk);

export type WorkerOutput =
  | { type: 'wasm' | 'ready' | 'ack' | 'lag' }
  | { type: 'error' | 'translation-error'; message: string }
  | { type: 'cue'; generation: number; cue: Cue };
