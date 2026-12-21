import { Hono } from 'hono'
import { routeAgentRequest, getAgentByName } from 'agents'
import { getServerByName, routePartykitRequest } from 'partyserver'
import lexiconRoutes from './routes/lexicon'
import libraryRoutes from './routes/library'
import libraryVisualizationRoutes from './routes/library-visualization'
import graphTypeRoutes from './routes/graph-types'
import dictionaryRoutes from './routes/dictionary'
import knowledgeRoutes from './routes/knowledge'
import knowledgeScopeRoutes from './routes/knowledge-scope'
import authRoutes from './routes/auth'
import preferencesRoutes from './routes/preferences'
import devEvalRoutes from './routes/dev-eval'
import alignerRoutes from './routes/aligner'
import wikiRoutes from './routes/wiki'
import { reembedStaleChunks } from './lib/reembed'
import { sweepAllWikis } from './lib/wiki/sweep'

export { IngestDocumentWorkflow } from './workflows/ingest-document'
export { RefreshCedictWorkflow } from './workflows/refresh-cedict'
export { RefreshCharIdsWorkflow } from './workflows/refresh-char-ids'
export { RefreshCharDataWorkflow } from './workflows/refresh-char-data'
export { RefreshDictionaryVectorsWorkflow } from './workflows/refresh-dictionary-vectors'
export { AlignDocumentWorkflow } from './workflows/align-document'
export { JudgeAlignmentWorkflow } from './workflows/judge-alignment'
export { GenerateWikiWorkflow } from './workflows/generate-wiki'
export { Lexicon } from './lexicon'
export { UmapContainer } from './containers/umap'
export { AlignerContainer } from './containers/aligner'
// Required by @cloudflare/containers outbound interception (outboundByHost).
export { ContainerProxy } from '@cloudflare/containers'
export { TranslationAgent } from './agent/translation-agent'
export { TranslationRoom } from './collab/translation-room'

const app = new Hono<{ Bindings: Env }>()

app.route('/api/auth', authRoutes)
app.route('/api/lexicon', lexiconRoutes)
app.route('/api/library', libraryRoutes)
app.route('/api/library/visualization', libraryVisualizationRoutes)
app.route('/api/graph-types', graphTypeRoutes)
app.route('/api/dictionary', dictionaryRoutes)
app.route('/api/knowledge', knowledgeRoutes)
app.route('/api/knowledge-scope', knowledgeScopeRoutes)
app.route('/api/preferences', preferencesRoutes)
app.route('/api/dev/eval', devEvalRoutes)
app.route('/api/aligner', alignerRoutes)
app.route('/api/wiki', wikiRoutes)

// Agents SDK owns `/agents/*` (WebSocket + RPC for the TranslationAgent);
// everything else falls through to the Hono app.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/agents/')) {
      // Some dev runtimes (the Cloudflare Vite plugin) don't populate
      // `ctx.id.name` for idFromName-addressed DOs, so PartyServer can't resolve
      // `this.name` and throws in onStart. Pre-bootstrap the instance via
      // getAgentByName (which calls setName → persists the name to storage, so it
      // survives hibernation) before routing. No-op in production.
      const instanceName = url.pathname.split('/')[3]
      if (instanceName) {
        try {
          await getAgentByName(env.TRANSLATION_AGENT, decodeURIComponent(instanceName))
        } catch (err) {
          console.error('[agent] name bootstrap failed', err)
        }
      }
      const agentResponse = await routeAgentRequest(request, env)
      if (agentResponse) return agentResponse
    }
    // Live translation rooms (y-partyserver): /rooms/translation-room/<doc-…-s-…>
    if (url.pathname.startsWith('/rooms/')) {
      const instanceName = url.pathname.split('/')[3]
      if (instanceName) {
        try {
          await getServerByName(env.TRANSLATION_ROOM, decodeURIComponent(instanceName)) // same dev-runtime name bootstrap as above
        } catch (err) {
          console.error('[room] name bootstrap failed', err)
        }
      }
      // a fresh connection id per socket: clients reuse theirs when they reconnect, and partyserver keys on it
      url.searchParams.set('_pk', crypto.randomUUID())
      const roomResponse = await routePartykitRequest(new Request(url, request), env, { prefix: 'rooms' })
      if (roomResponse) return roomResponse
    }
    return app.fetch(request, env, ctx)
  },

  // Cron (wrangler.toml [triggers]): catch up stale chunk embeddings after an
  // EMBEDDING_VERSION change, and sweep wikis for graph changes. Errors are
  // logged; the next tick retries.
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      const { chunksEmbedded, chunksFailed, remaining } = await reembedStaleChunks(env)
      if (chunksEmbedded > 0 || chunksFailed > 0) {
        console.log(
          `[reembed] embedded ${chunksEmbedded}, failed ${chunksFailed}, ${remaining} stale remaining`
        )
      }
    } catch (err) {
      console.error('[reembed] sweep failed', err)
    }
    // Wiki change propagation: diff each wiki's graph against its last review (spec §6.2).
    try {
      await sweepAllWikis(env)
    } catch (err) {
      console.error('[wiki] sweep failed', err)
    }
  },
}
