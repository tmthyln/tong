/**
 * The word aligner on the server (container-aligner/): the browser's pipeline on native ONNX Runtime, for drafts that
 * land with no page open. Output is identical to the browser's (container-aligner/README.md).
 */
import { Container } from '@cloudflare/containers'
import { MODEL_PATH } from '../../src/aligner/config'
import { serveAlignerFile } from '../lib/aligner-files'

/** Virtual hostname the container loads its model files from, answered here from R2: the files the browser is served. */
const FILES_VIRTUAL_HOST = 'aligner-files.tong'
/** The model (195 MB) is fetched before the port opens. */
const PORT_READY_TIMEOUT_MS = 180_000

export class AlignerContainer extends Container {
  defaultPort = 8080
  // Idle memory is most of what a short run costs; the next one starts in seconds.
  sleepAfter = '2m'
  enableInternet = false
  envVars = { MODEL_URL: `http://${FILES_VIRTUAL_HOST}/${MODEL_PATH}`, WORKERS: '2' } // WORKERS = vCPUs (wrangler.toml)

  override async fetch(request: Request): Promise<Response> {
    await this.startAndWaitForPorts(this.defaultPort, { abort: request.signal, portReadyTimeoutMS: PORT_READY_TIMEOUT_MS })
    return super.fetch(request)
  }
}

// Assigned after the class body on purpose (see containers/umap.ts).
AlignerContainer.outboundByHost = {
  [FILES_VIRTUAL_HOST]: (request: Request, env: Env) => serveAlignerFile(env.DOCUMENTS, new URL(request.url).pathname.slice(1)),
}
