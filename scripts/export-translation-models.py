"""Export the two direct Marian models for Transformers.js in the browser."""
import argparse
import json
import runpy
import shutil
import tempfile
from hashlib import file_digest, sha256
from pathlib import Path
from urllib.request import urlretrieve

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from optimum.exporters.onnx import main_export
from optimum.onnx.graph_transformations import merge_decoders
from transformers import MarianTokenizer

MODELS = {
    "ja": "0728b51b9be02330f7bce262a4d47f611fd3a2a4",
    "ko": "8870b77c0d82921af4dbbad4255fe3db5db93e99",
}
WEIGHTS_SHA256 = {
    "ja": "9378b7a9f8b727fb6c501a6e6772c4634d73d8b529c5d4397689a1f7a1fed9f7",
    "ko": "283b3aebc0cb5948da93a6d59bafdd222d1583a122b36dae34212b6df2938f37",
}
SOURCE_FILES = (
    "config.json", "generation_config.json", "pytorch_model.bin", "source.spm",
    "target.spm", "special_tokens_map.json", "tokenizer_config.json", "vocab.json",
)
TOKENIZER_EXPORTER = "2ec882e739e4cb461f8d440d4d7394cbf5372429"
TOKENIZER_URL = (
    "https://raw.githubusercontent.com/huggingface/transformers.js/"
    f"{TOKENIZER_EXPORTER}/scripts/extra/marian.py"
)
MODEL_CONFIGS = ("config.json", "generation_config.json", "tokenizer_config.json")


def export_model(language, revision, source, work, output, generate_tokenizer):
    name = f"opus-mt-{language}-zh"
    if source is None:
        source = work / name
        source.mkdir()
        root = f"https://huggingface.co/shun89/{name}/resolve/{revision}"
        for file in SOURCE_FILES:
            urlretrieve(f"{root}/{file}", source / file)

    with (source / "pytorch_model.bin").open("rb") as weights:
        if file_digest(weights, "sha256").hexdigest() != WEIGHTS_SHA256[language]:
            raise ValueError(f"Unexpected source weights checksum for {name}")

    export = work / "onnx"
    print(f"Exporting {name}", flush=True)
    main_export(
        model_name_or_path=str(source),
        output=export,
        task="text2text-generation-with-past",
        opset=17,
        do_validation=True,
        no_post_process=True,
        trust_remote_code=False,
        local_files_only=True,
    )
    # Quantize each decoder before merging, so the cached and uncached
    # branches both use INT8 and the merge can deduplicate their weights.
    for original in ("encoder_model", "decoder_model", "decoder_with_past_model"):
        quantize_dynamic(
            str(export / f"{original}.onnx"),
            str(export / f"{original}_quantized.onnx"),
            op_types_to_quantize=["MatMul", "Gather"],
            weight_type=QuantType.QInt8,
            per_channel=True,
        )
    shutil.move(export / "encoder_model_quantized.onnx", output / f"{name}-encoder_model_quantized.onnx")
    merge_decoders(
        export / "decoder_model_quantized.onnx",
        export / "decoder_with_past_model_quantized.onnx",
        save_path=output / f"{name}-decoder_model_merged_quantized.onnx",
        strict=False,
    )

    tokenizer = MarianTokenizer.from_pretrained(source, local_files_only=True)
    tokenizer_json = generate_tokenizer(str(source), tokenizer)
    known_ids = json.loads((source / "vocab.json").read_text(encoding="utf-8"))
    ordered = sorted(known_ids, key=known_ids.get)
    if [known_ids[token] for token in ordered] != list(range(len(ordered))):
        raise ValueError(f"{name} vocab ids are not contiguous")
    scores = dict(tokenizer_json["model"]["vocab"])
    tokenizer_json["model"]["vocab"] = [[token, scores[token]] for token in ordered]
    tokenizer_json["model"]["unk_id"] = tokenizer.unk_token_id
    (output / f"{name}-tokenizer.json").write_text(
        json.dumps(tokenizer_json, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    for config in MODEL_CONFIGS:
        shutil.copyfile(source / config, output / f"{name}-{config}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--language", choices=MODELS, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path)
    args = parser.parse_args()

    torch.set_num_threads(2)
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="localcue-model-") as directory:
        work = Path(directory)
        exporter = work / "marian.py"
        urlretrieve(TOKENIZER_URL, exporter)
        if sha256(exporter.read_bytes()).hexdigest() != "3269a9140cd96c6417e440e7a9c671cd63dd554823761c4d34339b453c2f80b5":
            raise ValueError("Unexpected tokenizer exporter checksum")
        generate_tokenizer = runpy.run_path(str(exporter))["generate_tokenizer_json"]
        export_model(args.language, MODELS[args.language], args.model_dir, work, args.output, generate_tokenizer)


if __name__ == "__main__":
    main()
