declare module 'inline:*' {
  const code: string;
  export default code;
}

declare module 'inline:sherpa' {
  interface Stream {
    acceptWaveform(rate: number, audio: Float32Array): void;
    free(): void;
  }
  interface Recognizer {
    createStream(): Stream;
    decode(stream: Stream): void;
    getResult(stream: Stream): { text?: string };
  }
  export function startSherpa(wasm: ArrayBuffer, data: ArrayBuffer, language: string): Promise<Recognizer>;
}
declare module 'localcue-fft' {
  export class FFT {
    constructor(size: number);
    realTransform(output: Float64Array, input: Float32Array): void;
  }
}
