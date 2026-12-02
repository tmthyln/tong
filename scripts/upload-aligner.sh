#!/usr/bin/env bash
# Upload the word-aligner model bundle and onnxruntime-web's WASM binaries to R2 (served by /api/aligner/files/*).
#
#   scripts/upload-aligner.sh --local  [BUNDLE_DIR]   # the dev server's local R2 (.wrangler/state)
#   scripts/upload-aligner.sh --remote [BUNDLE_DIR]   # production bucket
#
# BUNDLE_DIR defaults to the research repo's export (scripts/web/export_tong.py in ../cross-lingual-alignment).
# Keys must match src/aligner/config.ts (MODEL_PATH, ORT_PATH); bump the version there when the files change.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE=${1:?usage: $0 --local|--remote [BUNDLE_DIR]}
BUNDLE=${2:-/argon/cross-lingual-alignment/web/e52b/tong/q4e}
BUCKET=tong-documents
MODEL_PATH=$(sed -n "s/^export const MODEL_PATH = '\(.*\)'/\1/p" src/aligner/config.ts)
ORT_PATH=$(sed -n "s/^export const ORT_PATH = '\(.*\)'/\1/p" src/aligner/config.ts)
ORT_VERSION=$(node -p "JSON.parse(require('fs').readFileSync('node_modules/onnxruntime-web/package.json','utf8')).version")
[[ "$ORT_PATH" == "ort/$ORT_VERSION" ]] || { echo "ORT_PATH ($ORT_PATH) does not match the installed onnxruntime-web $ORT_VERSION" >&2; exit 1; }

put() { # key file
  echo "  $1 ($(du -h "$2" | cut -f1))"
  npx wrangler r2 object put "$BUCKET/aligner/$1" --file "$2" "$MODE" >/dev/null
}

echo "model bundle $BUNDLE -> aligner/$MODEL_PATH"
for f in aligner.json tokenizer.json tokenizer_config.json vocab_map.bin head.onnx encoder.onnx; do
  put "$MODEL_PATH/$f" "$BUNDLE/$f"
done
echo "onnxruntime-web $ORT_VERSION -> aligner/$ORT_PATH"
# .wasm binaries plus their .mjs glue (the bundled ORT build inlines the glue, the dev server's pre-bundle imports it)
for f in ort-wasm-simd-threaded{,.asyncify,.jspi}.{wasm,mjs}; do
  put "$ORT_PATH/$f" "node_modules/onnxruntime-web/dist/$f"
done
