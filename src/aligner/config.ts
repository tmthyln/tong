/**
 * Word aligner (../cross-lingual-alignment, GLiNER2.5 boundary model) run in the browser.
 *
 * `aligner.json` in the model bundle (written by the research repo's `scripts/web/export_tong.py`).
 */
export interface AlignerConfig {
  model: string            // e.g. 'e52b'
  variant: string          // encoder quantization, e.g. 'q4e'
  encoder: string
  label_style: 'ctx' | 'word'
  chunk: number            // labels per prompt
  method: 'soft'           // two-direction decoding (only 'soft' is ported)
  tau: number
  tau_hi: number
  dedup: boolean
  threshold: number        // span probability threshold
  overlap_policy: 'nested'
  pair_temperature: number
  abstention_threshold: number
  pad_id: number
  unk_id: number
  vocab_size: number
  window_cap: number       // the other side is windowed when it has more words than this
  max_positions: number | null
}

/** Bundle served from R2 through /api/aligner/files/<MODEL_PATH>/... (versioned path: immutable). */
export const MODEL_PATH = 'e52b/q4e/v1'
/** `${model}-${variant}` of that bundle, as stored with each alignment. */
export const MODEL_ID = 'e52b-q4e'
export const ORT_PATH = 'ort/1.31.1'
