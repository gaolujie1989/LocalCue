import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

const { outputFiles: [vadModule] } = await build({
  entryPoints: ['src/vad.ts'], bundle: true, write: false, format: 'esm',
});
const { VoiceSegments } = await import('data:text/javascript;base64,' + Buffer.from(vadModule.contents).toString('base64'));

function chunk(index, level) {
  return { pcm: new Float32Array(2400).fill(level), start: index * 0.15, end: (index + 1) * 0.15 };
}

test('VAD keeps a lead-in and trims silence beyond one trailing chunk', () => {
  const vad = new VoiceSegments();
  vad.push(chunk(0, 0));
  vad.push(chunk(1, 0.1));
  vad.push(chunk(2, 0.1));
  for (let i = 3; i < 6; i++) assert.equal(vad.push(chunk(i, 0)), undefined);
  const segment = vad.push(chunk(6, 0));
  assert.equal(segment.start, 0);
  assert.ok(Math.abs(segment.end - 0.45) < 0.0001);
  assert.equal(segment.pcm.length, 9600);
  assert.ok(segment.pcm.subarray(2400, 7200).every(sample => sample > 0));
  assert.ok(segment.pcm.subarray(7200).every(sample => sample === 0));
});

test('VAD limits continuous speech and reset discards the prior segment', () => {
  const vad = new VoiceSegments();
  for (let i = 0; i < 39; i++) assert.equal(vad.push(chunk(i, 0.1)), undefined);
  assert.equal(vad.push(chunk(39, 0.1)).pcm.length, 96000);
  vad.push(chunk(40, 0.1));
  vad.push(chunk(41, 0.1));
  vad.reset();
  assert.equal(vad.flush(), undefined);
});

const { outputFiles: [worklet] } = await build({
  entryPoints: ['src/worklet.ts'], bundle: true, write: false, format: 'iife',
});

for (const inputRate of [8000, 44100, 48000]) {
  test(`worklet mixes stereo and resamples ${inputRate} Hz to 16 kHz`, () => {
    let Processor;
    const messages = [];
    runInNewContext(worklet.text, {
      sampleRate: inputRate,
      AudioWorkletProcessor: class { port = { postMessage(data) { messages.push(data); } }; },
      registerProcessor(_name, constructor) { Processor = constructor; },
    });
    const capture = new Processor();
    const count = inputRate * 0.45;
    for (let offset = 0; offset < count; offset += 128) {
      const length = Math.min(128, count - offset);
      capture.process([[new Float32Array(length).fill(0.5), new Float32Array(length).fill(0.25)]]);
    }
    assert.equal(messages.length, 3);
    assert.ok(messages.every(buffer => buffer.length === 2400));
    assert.ok(messages.every(buffer => buffer.every(sample => Math.abs(sample - 0.375) < 0.0001)));
    capture.port.onmessage();
    assert.equal(messages.at(-1), 'reset');
  });
}
