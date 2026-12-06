# LocalCue

LocalCue 是一个 ScriptCat 用户脚本。它从当前网页的 HTML5 播放器采音，在浏览器内生成原文和简体中文字幕。播放器继续以原路径输出声音。

## 使用

SenseVoice 支持 WebGPU 语音识别，英语、日语和韩语直译简体中文也可使用 WebGPU。

1. 从 [最新 Release 下载 LocalCue.user.js](https://github.com/gaolujie1989/LocalCue/releases/latest/download/LocalCue.user.js)，导入 ScriptCat 后刷新 Bilibili 或 YouTube 播放页。
2. 播放一段有旁白的 1× 视频，打开 **设置 → 检测采音**。同时看到有效 PCM 和 Worker、WASM 已启动时，当前页面的采音链路通过。检测结束后点 **停止字幕**。
3. 在 **设置** 下载或导入 **SenseVoice Small（WebGPU）** 和 **ONNX Runtime**。识别后端默认自动优先 WebGPU。已安装的 SenseVoice CPU 权重可用于回退，也可以把 **识别后端** 手动设为 **CPU WASM**。需要中文字幕时，再安装所选语种的翻译模型，GPU Q4 和 CPU Q8 可单独安装，已安装的 CPU Q8 权重可用于回退。
4. 等模型显示 **已安装** 后点 **启动字幕**，设置面板会分别显示实际使用的识别与翻译后端。从 v0.1.5 升级的用户可复用已安装的 ONNX Runtime。切换源语言、模型或后端会重建推理会话。只看原文时可关闭翻译以节省内存和算力。

在模型行点 **下载** 会自动保存模型，跳过已保存的文件。通过 **模型文件** 链接另行下载的文件可以手动 **导入**。

设置中的 **一键下载全部模型** 会依次下载所有识别模型、ONNX Runtime 和英、日、韩直译简体中文的 CPU 与 WebGPU 权重。下载失败后再点一次会跳过已保存的文件。展开 **已下载模型** 可以查看已安装和下载未完成的模型。

支持 `CAT.agent.opfs` 的脚本猫 Beta 会把模型存入扩展的本地文件系统。同一浏览器配置中的 Bilibili、YouTube 和其他站点可以共享这些模型。按脚本猫提示允许本地文件读写后，设置会显示 **共享缓存**。已有站点模型可以点 **迁移到共享缓存**，或用一键下载把旧文件复制到共享缓存并补齐缺少的模型。旧版或正式版脚本猫继续使用当前站点的 IndexedDB。两种缓存都能在刷新页面或重开浏览器后复用。

Bilibili 和 YouTube 优先使用主播放器。其他站点会列出可见的原生 HTML5 视频。有多个播放器时可在设置里选择。切换源语言时会自动选中推荐的识别模型，用户仍可手动换模型。下拉框中的 CER 和 WER 是 [第三方朗读评测](https://transcriber.tools.ryusei.io/en/models) 的识别错误率，评测使用的推理环境与 LocalCue 不同。ScriptCat 的语言与模型偏好可跨站点复用。

| 源语言 | 识别 | 中文翻译 |
| --- | --- | --- |
| 英语 | SenseVoice 或 Whisper Base | 英语 → 简体中文 |
| 日语、韩语 | SenseVoice 或 Whisper Base | 直接译为简体中文 |
| 德语 | Whisper Base | 显示原文 |
| 普通话 | SenseVoice 或 Whisper Base | 显示原文 |
| 粤语 | SenseVoice | 显示原文 |

SenseVoice [WebGPU 权重](https://huggingface.co/neavo/SenseVoiceSmall-ONNX-WebGPU-W8A32) 约 268 MB，由 neavo 从 FunAudioLLM 的原始 SenseVoiceSmall 权重导出。音频特征提取和 CTC 解码由 CPU 完成，神经网络推理交给 WebGPU。日语和韩语各自提供 [GPU Q4 翻译权重](https://github.com/gaolujie1989/LocalCue/releases/tag/translation-gpu-v1) 和 [CPU Q8 翻译权重](https://github.com/gaolujie1989/LocalCue/releases/tag/translation-models-v1)，每种语言的 Q4 权重约 300–320 MB。英语使用 Xenova 的直译模型。首次下载只请求本地推理所需的模型和运行时。读取缓存、捕获音频、转写和翻译均在本地完成。浏览器可能限制读取加密媒体和跨域音轨，也可能限制 Blob Worker、AudioWorklet 或 WebGPU。**检测采音** 会显示 Worker 能否创建 WebGPU 设备。识别时只将完整语段交给推理 Worker，积压时优先识别新语段。原生全屏用播放器字幕轨显示，页面全屏用叠层显示。

## 构建与验证

需要 Node.js 22 或更新版本。构建会从固定版本取得 sherpa-onnx 浏览器胶水代码并校验完整性。模型权重由用户按需安装。

```bash
npm ci
npm run check
npm test
npm run build
```

脚本位于 `dist/LocalCue.user.js`。主脚本、Worker、AudioWorklet 和两套推理的 JavaScript 胶水都在该文件内。`dist/LocalCue.meta.js` 提供 ScriptCat 检查更新所需的元数据。

GitHub Actions 会在 PR 和 `main` 更新时执行类型检查、测试、构建并上传产物。发布时先更新 `package.json` 和 `package-lock.json` 的版本并合入 `main`，再推送对应的 `vX.Y.Z` 标签，或从该提交创建 `release/vX.Y.Z` 分支。发布工作流通过检查后，将同一份构建产物上传到 GitHub Releases。

浏览器验证入口为 `tests/browser-run.mjs`。传入 `LOCALCUE_TEST_VIDEO` 指向含英语旁白的本地 WebM，使用 `CHROMIUM` 指定浏览器。通过 `LOCALCUE_TEST_WEIGHTS` 可提供权重，并用 `--whisper` 切换识别引擎。脚本在缓存权重后阻止外部请求并检查输出、拖动、暂停与恢复。使用 `--bilibili` 或 `--youtube` 可记录桌面 Chromium 隔离环境下的页面行为。日语、韩语测试权重放在 `LOCALCUE_TEST_WEIGHTS/translation-models-v1/`。

桌面 Chromium 已验证同源 HTML5 视频的非静音 PCM、SenseVoice 与 Whisper 的英中字幕，以及日语、韩语直接译中。缓存权重后测试了无外部请求的推理，以及拖动进度、暂停和恢复。

在桌面 Chromium 的隔离执行环境中，YouTube 播放页的 CSP 拦截了 Blob Worker，AudioWorklet 也未能加载。桌面 Chromium 已在 [Bilibili 公开播放页](https://www.bilibili.com/zh-Hans/video/BV11dZkYmEdj/) 捕获非静音的 16 kHz PCM。安卓 Edge 上的 ScriptCat 和连续 10 分钟的表现仍需真机验收。

模型与运行时许可参见 [SenseVoice 浏览器资源](https://huggingface.co/cormort/sherpa-sensevoice)、[Transformers.js](https://github.com/huggingface/transformers.js) 和 [ONNX Runtime](https://onnxruntime.ai/)。
