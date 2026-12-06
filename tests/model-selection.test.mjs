import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const result = await build({ entryPoints: ['src/models.ts'], bundle: true, write: false, format: 'esm' });
const { asrErrorRates, recommendedAsr, selectedModels, translationModel, supportsAsr } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));

test('each of the three translation languages selects just its direct Chinese model', () => {
  const ids = {
    en: 'Xenova/opus-mt-en-zh',
    ja: 'shun89/opus-mt-ja-zh',
    ko: 'shun89/opus-mt-ko-zh',
  };
  for (const [language, id] of Object.entries(ids)) {
    const settings = { language, asr: recommendedAsr(language), translate: true, display: 'dual' };
    assert.equal(translationModel(settings).id, id);
    assert.deepEqual(selectedModels(settings).map(model => model.id), ['sensevoice', id, 'ort']);
    assert.ok(asrErrorRates[language].sensevoice < asrErrorRates[language].whisper);
  }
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
