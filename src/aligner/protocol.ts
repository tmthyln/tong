/** Messages between the page and the aligner worker, and the stored alignment format. */

export interface AlignRequest {
  type: 'align'
  id: number
  src: string
  tgt: string
  srcLang: string
  tgtLang: string
}

export type WorkerMessage = { type: 'init'; threads?: number } | AlignRequest

/**
 * Alignment of one text pair. Words are [start, end) char offsets into the texts (kept with the links, since segmentation
 * can differ between browsers' ICU versions); links are [src word, tgt word, confidence = max of both directions].
 */
export interface TextAlignment {
  model: string
  srcWords: Array<[number, number]>
  tgtWords: Array<[number, number]>
  links: Array<[number, number, number]>
  device?: 'webgpu' | 'wasm' | 'cpu'
  prompts?: number
  ms?: number
}

export type WorkerReply =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'loaded'; threads: number } // files in memory; creating the ORT sessions
  | { type: 'ready'; device: 'webgpu' | 'wasm' }
  | { type: 'result'; id: number; result: TextAlignment }
  | { type: 'error'; id?: number; message: string }
