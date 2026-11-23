"""Build-time warm-up: compile (and cache) the numba code paths the app's /reduce
actually hits, so a cold container only loads cached machine code."""
import numpy as np
import app  # noqa: F401  (applies the cache=True patch before umap is imported)
from umap import UMAP

rng = np.random.default_rng(0)
# Same shape as production: a few hundred float32 embeddings, cosine metric,
# seeded (seeding selects umap's single-threaded layout code path).
X = rng.random((300, 768)).astype(np.float32)
UMAP(n_components=2, n_neighbors=15, min_dist=0.1, random_state=42, metric="cosine").fit_transform(X)
