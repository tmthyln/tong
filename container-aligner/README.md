# Aligner container

The word aligner as an HTTP service, so a draft can be aligned with no page open. It runs the browser's own pipeline
(`src/aligner`) on native ONNX Runtime, with the model files the browser gets: the Worker hands them over from R2 at startup
(`MODEL_URL`, `server/containers/aligner.ts`), so both always run the same version.

Used by `AlignDocumentWorkflow` (`server/workflows/align-document.ts`, `server/lib/server-aligner.ts`) after an import and
after a background retranslation. Drafts written with the document open are aligned by the browser.

`npm run dev`, `build` and `deploy` bundle `server.ts` into `build/` first (`build:aligner-service`); the image is built from
the Dockerfile. To run it by hand:

```bash
npm run build:aligner-service && docker build -t tong-aligner:dev container-aligner
docker run --rm -p 127.0.0.1:8099:8080 --cpus=2 --memory=6g -e WORKERS=2 -e MODEL_DIR=/tmp/model \
  -e MODEL_URL=http://host.docker.internal:5173/api/aligner/files/e52b/q4e/v1 tong-aligner:dev
```

`compare.ts` sends the passages stored in the local database through it and compares the results.

## Results

**Same output as the browser.** Locally 74 of 74 stored passages: same words, all 11,335 links with the same confidences, the
same 1,080 claims for the judge. On Cloudflare 60 of 60 (20 per size).

**Speed and cost** (2026-12-20/21; passages of ~170 Chinese / ~195 English words, 10 prompts each; a chapter is 30 passages).
Cloudflare: 20 passages per size, one run. Local: i7-10700K, pinned cores.

| size | Cloudflare, per passage | CPU-seconds | local, per passage | CPU-seconds | chapter on Cloudflare | cost |
|---|---|---|---|---|---|---|
| 1 vCPU, 3 GiB | 15.1 s | 15.0 | 10.1 s | 10.1 | 7.6 min | $0.013 |
| **2 vCPU, 6 GiB** (used) | 6.3 s | 12.0 | 5.9 s | 11.4 | 3.2 min | $0.012 |
| standard-4 (4 vCPU, 12 GiB) | 4.4 s | 15.6 | 3.7 s | 13.4 | 2.2 min | $0.017 |

Costs are Cloudflare's list prices (CPU $0.00002 per vCPU-second used, memory $0.0000025 per GiB-second while awake) with the
2 idle minutes before sleep, before the monthly allowance, which covers about 45 chapters (shared with the topic-map
container). A lone passage costs ~$0.002, nearly all of it idle memory. Judging a chapter costs ~$0.07.

**Cold start on Cloudflare**: 8-9 s from request to answer, of which ~3.3 s fetching the model from R2 and ~2.8 s loading it (3
starts; the image was already near). Peak memory 1.8 GiB with 2 workers, ~0.9 GiB per worker.

**What was tried.** One session with 4 threads: 4.6 s and 18 CPU-seconds, against 3.7 s and 13.4 for 4 single-threaded workers
(local). Integer mode for the 4-bit layers (`accuracy_level` 4) and the full-precision model: same speed; full precision also
changes links (77 of ~1,500), so stored alignments would no longer match the browser's.

## Notes

- ONNX Runtime for Node reports usage to Microsoft by default; the image sets `ORT_DISABLE_TELEMETRY=1`, and the container has no
  internet access.
- The outbound handler that serves the model needs the `enable_ctx_exports` compatibility flag and `ContainerProxy` exported from
  the Worker; without them every start fails.
- `max_instances` in wrangler.toml = `ALIGNER_SLOTS`: documents are spread over that many instances.
- Custom sizes need at least 3 GiB per vCPU under the `default` scheduling policy.

## GPU hosting, looked into 2026-12-21 (from public docs, nothing tested)

- **Fastino** hosts fine-tunes made in its own system only: no route to upload weights is documented. It does fine-tune our base,
  `gliner2.5-multi-v1`, at $4.20 per GPU-hour (~$20 for our run) and serves at $0.03 per 1M input tokens (~$0.005 per chapter).
  Open: our training marks exact word positions, its dataset format documents only strings; whether nested spans can be
  returned; whether weights trained there may be shipped to browsers (its terms suggest not).
- **Runpod / Modal** could run this model unchanged on an L4-class GPU: an estimated 0.3-0.6 s per passage, $0.005-0.008 per chapter.
