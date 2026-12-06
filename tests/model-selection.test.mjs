import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const result = await build({ entryPoints: ['src/models.ts'], bundle: true, write: false, format: 'esm' });
const { allModels, asrErrorRates, gpuTranslationModel, languages, recommendedAsr, selectedModels, translationModel, supportsAsr } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));

test('each of the three translation languages selects just its direct Chinese model', () => {
  const ids = {
    en: 'Xenova/opus-mt-en-zh',
    ja: 'shun89/opus-mt-ja-zh',
    ko: 'shun89/opus-mt-ko-zh',
  };
  for (const [language, id] of Object.entries(ids)) {
    const settings = { language, asr: recommendedAsr(language), asrDevice: 'wasm', translate: true, translationDevice: 'auto', display: 'dual' };
    assert.equal(translationModel(settings).id, id);
    const gpu = gpuTranslationModel(settings);
    assert.deepEqual(selectedModels(settings).map(model => model.id), ['sensevoice', 'ort', id + '-webgpu', id]);
    assert.equal(gpu.assets.filter(asset => asset.name.endsWith('_q4.onnx')).length, 2);
    assert.ok(gpu.assets.every(asset => !translationModel(settings).assets.some(cpu => cpu.key === asset.key)));
    assert.deepEqual(selectedModels({ ...settings, translationDevice: 'wasm' }).map(model => model.id), ['sensevoice', 'ort', id]);
    assert.ok(asrErrorRates[language].sensevoice < asrErrorRates[language].whisper);
  }
});

test('automatic SenseVoice offers GPU weights and a separately installed CPU fallback', () => {
  const settings = { language: 'ja', asr: 'sensevoice', asrDevice: 'auto', translate: false, display: 'original' };
  assert.deepEqual(selectedModels(settings).map(model => model.id), ['sensevoice-webgpu', 'ort', 'sensevoice']);
  assert.deepEqual(selectedModels({ ...settings, asrDevice: 'wasm' }).map(model => model.id), ['sensevoice']);
});

test('original-only settings do not install any translation model', () => {
  for (const language of ['zh', 'yue', 'de']) {
    const asr = recommendedAsr(language);
    assert.equal(supportsAsr(asr, language), true);
    assert.equal(translationModel({ language, asr, translate: true, display: 'dual' }), undefined);
  }
  assert.equal(recommendedAsr('de'), 'whisper');
  assert.equal(supportsAsr('whisper', 'yue'), false);
  assert.equal(translationModel({ language: 'ja', asr: 'sensevoice', translate: false, display: 'dual' }), undefined);
});

test('the bulk download includes each supported model and runtime once', () => {
  const models = Object.keys(languages).flatMap(language => selectedModels({
    language, asr: recommendedAsr(language), asrDevice: 'auto', translate: true,
    translationDevice: 'auto', display: 'dual',
  }));
  assert.deepEqual(new Set(allModels), new Set(models));
  assert.equal(new Set(allModels.map(model => model.id)).size, allModels.length);
});
