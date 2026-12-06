import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const vendorDir = process.env.LOCALCUE_VENDOR_DIR ?? 'dist/vendor';
const source = 'https://huggingface.co/cormort/sherpa-sensevoice/resolve/3b7569e74597c49830c6d7c657d2d5d5ef035627/';
const ortLicense = 'https://cdn.jsdelivr.net/gh/microsoft/onnxruntime@v1.22.0/LICENSE';
const checksums = {
  'onnxruntime-LICENSE.txt': '2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c',
  'sherpa-onnx-asr.js': '6297ed7520e0b4569486cd89be89045146728605418254fec4172194abc36c8d',
  'sherpa-onnx-wasm-main-vad-asr.js': 'aeb06880506e89ba0a83d09585c1480f7d1dfadcbdc139a943c013fbed58c055',
  'sherpa-onnx-LICENSE.txt': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
};

async function vendor(name) {
  const file = resolve(vendorDir, name);
  let data;
  try { data = await readFile(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const result = await fetch(name === 'onnxruntime-LICENSE.txt' ? ortLicense : source + name, { signal: AbortSignal.timeout(45_000) });
    if (!result.ok) throw new Error('Failed to download ' + name + ' (' + result.status + ')');
    data = Buffer.from(await result.arrayBuffer());
  }
  if (createHash('sha256').update(data).digest('hex') !== checksums[name]) {
    throw new Error('Unexpected hash for ' + name);
  }
  await writeFile(file, data);
  return data.toString('utf8');
}

const common = { bundle: true, write: false, target: 'chrome120', platform: 'browser', minify: true, legalComments: 'eof' };

async function bundle(file, options = {}) {
  const result = await build({ ...common, entryPoints: [file], ...options });
  return result.outputFiles[0].text;
}

await mkdir(vendorDir, { recursive: true });
const [asr, glue, sherpaLicense, worklet] = await Promise.all([
  vendor('sherpa-onnx-asr.js'),
  vendor('sherpa-onnx-wasm-main-vad-asr.js'),
  vendor('sherpa-onnx-LICENSE.txt'),
  bundle('src/worklet.ts', { format: 'iife' }),
]);

// The glue is called with already-cached data and code. It never imports scripts
// or loads the Emscripten package over the network during inference.
const sherpa = `
function init(Module) {
  let module = { exports: {} };
  ${asr}
  ${glue}
  return { Module, OfflineRecognizer };
}
export async function startSherpa(wasm, data, language) {
  let module;
  await new Promise((resolve, reject) => {
    module = init({
      wasmBinary: wasm,
      getPreloadedPackage: () => data,
      onRuntimeInitialized: resolve,
      onAbort: reason => reject(new Error(String(reason))),
      locateFile: name => 'localcue-data:/' + name,
    });
  });
  return new module.OfflineRecognizer({
    modelConfig: { tokens: './tokens.txt', numThreads: 1, debug: 0,
      senseVoice: { model: './sense-voice.onnx', language, useInverseTextNormalization: 1 },
    },
  }, module.Module);
}
`;

function inline(sources) {
  return {
    name: 'localcue-inline',
    setup(api) {
      api.onResolve({ filter: /^inline:/ }, args => ({ path: args.path.slice(7), namespace: 'localcue' }));
      api.onLoad({ filter: /.*/, namespace: 'localcue' }, args => ({
        contents: sources[args.path],
        loader: args.path === 'sherpa' ? 'js' : 'text',
      }));
    },
  };
}

const transformerPath = fileURLToPath(new URL('../node_modules/@huggingface/transformers/dist/transformers.web.js', import.meta.url));
const ortUpstream = await readFile('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs', 'utf8');
const ortExport = 'export default ortWasmThreaded;';
if (!ortUpstream.includes(ortExport)) throw new Error('Unexpected ONNX Runtime glue export.');
const ortGlue = ortUpstream.replace(ortExport, `
  // WASM bytes come from IndexedDB. Emscripten still asks for a filename
  // before it checks those bytes, and relative URLs cannot resolve on Blob modules.
  export default options => ortWasmThreaded({
    ...options, locateFile: name => 'localcue-cache:/runtime/' + name,
  });
`);

const workerOptions = {
  format: 'esm',
  alias: {
    '@huggingface/transformers': transformerPath,
    'localcue-fft': fileURLToPath(new URL('../node_modules/@huggingface/transformers/src/utils/maths.js', import.meta.url)),
  },
};
const browserOnly = {
  name: 'browser-only',
  setup(api) {
    api.onResolve({ filter: /^(fs|path)$/ }, args => ({ path: args.path, namespace: 'unavailable' }));
    api.onLoad({ filter: /.*/, namespace: 'unavailable' }, () => ({ contents: 'export default {};', loader: 'js' }));
  },
};
const engineSources = { sherpa, 'ort-glue': ortGlue };
const inferenceWorker = await bundle('src/inference-worker.ts', { ...workerOptions, plugins: [inline(engineSources), browserOnly] });
const worker = await bundle('src/worker.ts', {
  ...workerOptions, plugins: [inline({ ...engineSources, 'inference-worker': inferenceWorker }), browserOnly],
});

const releaseAssets = 'https://github.com/gaolujie1989/LocalCue/releases/latest/download/';
const metadata = `// ==UserScript==
// @name         LocalCue
// @namespace    https://github.com/gaolujie1989/LocalCue
// @version      ${pkg.version}
// @updateURL    ${releaseAssets}LocalCue.meta.js
// @downloadURL  ${releaseAssets}LocalCue.user.js
// @description  在浏览器内转写与翻译视频声音，生成实时双语字幕
// @match        http://*/*
// @match        https://*/*
// @run-at       document-idle
// @noframes
// @inject-into  content
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        CAT.agent.opfs
// @connect      huggingface.co
// @connect      hf.co
// @connect      cdn.jsdelivr.net
// @connect      github.com
// @connect      release-assets.githubusercontent.com
// ==/UserScript==
`;

const main = await bundle('src/main.ts', { format: 'iife', plugins: [inline({ worker, worklet })] });
const dependencyLicenses = await Promise.all([
  'node_modules/@huggingface/transformers/LICENSE',
  'node_modules/@huggingface/jinja/LICENSE',
  'node_modules/@huggingface/tokenizers/LICENSE',
].map(file => readFile(file, 'utf8')));
const notices = [...new Set([sherpaLicense, ...dependencyLicenses, await vendor('onnxruntime-LICENSE.txt')])]
  .map(license => '/*!\n' + license.replaceAll('*/', '* /') + '\n*/\n').join('');
await mkdir('dist', { recursive: true });
await writeFile('dist/LocalCue.user.js', metadata + main + notices);
await writeFile('dist/LocalCue.meta.js', metadata);
await writeFile('dist/worker.mjs', worker);
console.log('Built dist/LocalCue.user.js');
