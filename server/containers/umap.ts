import { Container } from '@cloudflare/containers'
import { handleWorkersAiRequest, WORKERS_AI_VIRTUAL_HOST } from '../lib/workers-ai-bridge'

/**
 * How long a request may wait for the container to open its port after a cold
 * start. The library default (20 s) is shorter than the image needs on a
 * `lite` instance (1/16 vCPU): importing umap + numba + scikit-learn takes
 * ~45 s there, so the first document-map request after idle failed with
 * "the container is not listening" before uvicorn was up.
 */
const PORT_READY_TIMEOUT_MS = 120_000

export class UmapContainer extends Container {
  defaultPort = 8080
  sleepAfter = '5m'
  // Tell the Python client where the bridge lives, from the same constant used
  // as the interception key below — one owner for the virtual hostname.
  envVars = { WORKERS_AI_BASE_URL: `http://${WORKERS_AI_VIRTUAL_HOST}` }

  override async fetch(request: Request): Promise<Response> {
    // Start (or confirm) the container with our longer port-ready window; the
    // base class's own start-and-wait inside containerFetch then returns at once.
    await this.startAndWaitForPorts(this.defaultPort, {
      abort: request.signal,
      portReadyTimeoutMS: PORT_READY_TIMEOUT_MS,
    })
    return super.fetch(request)
  }
}

// Python in the container reaches Workers AI by requesting this virtual
// hostname; the handler runs in the Workers runtime with env.AI access.
// NOTE: assigned after the class body on purpose — a `static outboundByHost =`
// class field would shadow the base class's static setter (define semantics)
// and the handler registry would never be populated.
UmapContainer.outboundByHost = {
  [WORKERS_AI_VIRTUAL_HOST]: (request: Request, env: Env) => handleWorkersAiRequest(request, env),
}
