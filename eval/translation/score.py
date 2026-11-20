"""Reference-based scoring that needs Python: COMET-22 per segment (GPU if
available) and sacrebleu corpus BLEU / chrF++ as a cross-check of the
TypeScript chrF++.

    python score.py <manifest.json>

manifest: [{"run": "<run file>", "dataset": "<dataset json>", "out": "<scores file>"}]
The COMET model is loaded once for every job in the manifest. Only the
hypothesis text is read from run files; usage/latency stay in the run file.
"""
import json
import sys

import sacrebleu

COMET_MODEL = "Unbabel/wmt22-comet-da"


def load_comet():
    from comet import download_model, load_from_checkpoint

    return load_from_checkpoint(download_model(COMET_MODEL))


def main(manifest_path):
    jobs = json.load(open(manifest_path))
    if not jobs:
        return
    comet = load_comet()
    import torch

    gpus = 1 if torch.cuda.is_available() else 0
    for job in jobs:
        run = json.load(open(job["run"]))
        ds = json.load(open(job["dataset"]))
        ex = {e["id"]: e for e in ds["examples"]}
        rows = [(r["id"], r["hyp"]["text"]) for r in run["examples"] if r["id"] in ex]
        ids = [i for i, _ in rows]
        hyps = [h for _, h in rows]
        srcs = [ex[i]["src"] for i in ids]
        refs = [ex[i]["ref"] for i in ids]
        data = [{"src": s, "mt": h, "ref": r} for s, h, r in zip(srcs, hyps, refs)]
        out = comet.predict(data, batch_size=32, gpus=gpus, progress_bar=False)
        seg = {i: float(s) for i, s in zip(ids, out.scores)}
        bleu = sacrebleu.corpus_bleu(hyps, [refs])
        chrf = sacrebleu.CHRF(word_order=2).corpus_score(hyps, [refs])
        result = {
            "comet": seg,
            "cometModel": COMET_MODEL,
            "bleu": bleu.score,
            "bleuSignature": str(bleu.format(signature=True)).split()[-1] if hasattr(bleu, "format") else "",
            "chrfpp": chrf.score,
        }
        json.dump(result, open(job["out"], "w"))
        print(f"{job['out']}: COMET {out.system_score:.4f}  BLEU {bleu.score:.2f}  chrF++ {chrf.score:.2f}  (n={len(ids)})")


if __name__ == "__main__":
    main(sys.argv[1])
