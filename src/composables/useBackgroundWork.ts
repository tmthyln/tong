/**
 * Keeps an open document in step with work done in the background: drafts written by an import or a retranslation,
 * alignments and verdicts made on the server, entities extracted. `GET /api/library/document/:id/changes` says what the
 * server has now; whatever differs from what it had last time is handed to the page to bring in.
 *
 * Asked when the page is opened and whenever it comes back into view, every few seconds while something is running, and
 * otherwise now and then. Not asked while the page is hidden.
 */
import { onUnmounted, ref, watch, type Ref } from 'vue'

const BUSY_POLL_MS = 8_000
const IDLE_POLL_MS = 60_000
/** Returning to the page asks at once, but switching back and forth does not ask every time. */
const MIN_GAP_MS = 2_000

export interface BackgroundRun {
  kind: string
  status: string
}

/** Response of the changes endpoint. */
export interface DocumentChanges {
  /** Versions, to compare only: per chunk, its current shared draft and its stored alignment. */
  drafts: Record<number, string>
  alignments: Record<number, string>
  /** Chunks, entities and relationships of the document. */
  content: string
  /** Latest run of each kind of background work. */
  runs: BackgroundRun[]
}

export interface BackgroundWorkHandlers {
  /** Versions of the drafts the page has (as `DocumentChanges.drafts`); null when it shows another stream. */
  shownDrafts(): Record<number, string> | null
  onDrafts(chunkIds: number[]): unknown
  onAlignments(chunkIds: number[]): unknown
  onContent(): unknown
  onRuns(runs: BackgroundRun[]): unknown
}

export const isRunning = (runs: readonly BackgroundRun[], kind?: string) =>
  runs.some((r) => r.status === 'in_progress' && (!kind || r.kind === kind))

const changed = (now: Record<number, string>, before: Record<number, string>) =>
  Object.keys(now).map(Number).filter((id) => now[id] !== before[id])

export function useBackgroundWork(documentId: Ref<number | null>, handlers: BackgroundWorkHandlers) {
  const runs = ref<BackgroundRun[]>([])
  let known: DocumentChanges | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let asking = false
  let lastAsked = 0
  let gen = 0

  const visible = () => window.document.visibilityState !== 'hidden'

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = documentId.value != null && visible() ? setTimeout(check, isRunning(runs.value) ? BUSY_POLL_MS : IDLE_POLL_MS) : null
  }

  async function check() {
    const id = documentId.value
    if (id == null || asking || !visible()) return
    const g = gen
    asking = true
    lastAsked = Date.now()
    try {
      const res = await fetch(`/api/library/document/${id}/changes`)
      if (!res.ok) return
      const now = (await res.json()) as DocumentChanges
      if (g !== gen) return // another document meanwhile
      const before = known
      runs.value = now.runs
      handlers.onRuns(now.runs)
      // Content first: a document opened during its import gets its passages before their drafts.
      if (before && now.content !== before.content) await handlers.onContent()
      const shown = handlers.shownDrafts()
      const drafts = shown ? changed(now.drafts, shown) : []
      if (drafts.length) await handlers.onDrafts(drafts)
      // the first answer is what the page has just loaded
      const alignments = before ? changed(now.alignments, before.alignments) : []
      if (alignments.length) await handlers.onAlignments(alignments)
      if (g === gen) known = now // only once all of it is brought in: what failed is found changed again next time
    } catch { /* offline: the next check catches up */ } finally {
      if (g === gen) { // else the page has gone, or a newer document's check is in charge
        asking = false
        schedule()
      }
    }
  }

  const onVisible = () => {
    if (!visible()) schedule() // clears the timer
    else if (Date.now() - lastAsked >= MIN_GAP_MS) void check()
    else schedule()
  }

  watch(documentId, () => {
    gen++
    known = null
    runs.value = []
    if (timer) clearTimeout(timer)
    timer = null
    asking = false
    if (documentId.value != null) void check()
  }, { immediate: true })

  window.document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onVisible)
  window.addEventListener('online', onVisible)
  onUnmounted(() => {
    gen++
    if (timer) clearTimeout(timer)
    window.document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onVisible)
    window.removeEventListener('online', onVisible)
  })

  /** Look for changes now (something was started that will finish in the background). */
  return { runs, checkNow: check }
}
