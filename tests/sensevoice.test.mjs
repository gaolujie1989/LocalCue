import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles: [module] } = await build({
  entryPoints: ['src/sensevoice-frontend.ts'], bundle: true, write: false, format: 'esm',
  alias: { 'localcue-fft': resolve('node_modules/@huggingface/transformers/src/utils/maths.js') },
});
const { createSenseFrontend, decodeSenseVoice, senseVocabulary } =
  await import('data:text/javascript;base64,' + Buffer.from(module.contents).toString('base64'));

test('SenseVoice features match Kaldi at the first, interior and padded final frame', () => {
  const cmvn = '<LearnRateCoef> 0 [ ' + '0 '.repeat(560) + ']\n<LearnRateCoef> 0 [ ' + '1 '.repeat(560) + ']';
  const pcm = Float32Array.from({ length: 3680 }, (_, i) => ((i * 37 % 763) - 381) / 2048);
  const encode = createSenseFrontend(cmvn);
  const features = encode(pcm);
  assert.equal(encode(pcm.subarray(0, 399)).length, 0);
  assert.equal(features.length, 2240);
  // Kaldi-native-fbank 1.23.3 using the official 80-bin Hamming frontend.
  const reference = [
    [0, 11.965996], [6, 14.343411], [79, 23.219913], [240, 11.965996], [555, 22.622566],
    [560, 11.215563], [740, 15.124125], [954, 22.171942], [1420, 22.129755], [2239, 23.219463],
  ];
  for (const [index, value] of reference) assert.ok(Math.abs(features[index] - value) < 0.0001, String(index));
});

test('SenseVoice removes control positions and collapses CTC repetitions around blanks', () => {
  const vocab = senseVocabulary('<unk> 0\n<s> 1\n</s> 2\n▁hello 3\n▁world 4\n<|Noise|> 5\n');
  const ids = [4, 4, 4, 4, 3, 3, 0, 3, 5, 4, 4, 3];
  const logits = new Float32Array(ids.length * vocab.length);
  for (const [i, id] of ids.entries()) logits[i * vocab.length + id] = 1;
  assert.equal(decodeSenseVoice(logits, ids.length - 1, vocab), 'hello hello world');
});
