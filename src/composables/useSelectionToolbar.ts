import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import type { Ref, ComputedRef } from 'vue'
import type { Document, Entity } from '../types/document'
import { useTranslationAgent } from './useTranslationAgent'

const POPUP_W = 320
/** Characters of surrounding text sent with a Define (server/lib/dictionary/define.ts CONTEXT_CHARS). */
const CONTEXT_CHARS = 80

/** The chunk text just before and after a range (the selection's context for Define and Explain). */
function rangeContext(container: Element | null, range: Range): { before: string; after: string } {
  if (!container) return { before: '', after: '' }
  try {
    const pre = window.document.createRange()
    pre.selectNodeContents(container)
    pre.setEnd(range.startContainer, range.startOffset)
    const post = window.document.createRange()
    post.selectNodeContents(container)
    post.setStart(range.endContainer, range.endOffset)
    return { before: pre.toString().slice(-CONTEXT_CHARS), after: post.toString().slice(0, CONTEXT_CHARS) }
  } catch {
    return { before: '', after: '' }
  }
}

export function useSelectionToolbar(
  document: Ref<Document | null>,
  entityById: ComputedRef<Map<number, Entity>>,
  onEntityCreated: () => Promise<void>,
  /** A preferred translation was saved and these chunks are being retranslated in the background. */
  onRetranslationQueued: (chunkIds: number[]) => void = () => {},
) {
  const toolbarRef = ref<HTMLElement | null>(null)
  const toolbar = ref({
    show:                 false,
    x:                    0,
    y:                    0,
    text:                 '',
    mode:                 'actions' as 'actions' | 'dictionary' | 'entity' | 'entity-pref' | 'entity-create',
    /** Chunk text around the selection (Define reads the word in its sentence). */
    before:               '',
    after:                '',
    loading:              false,
    error:                null as string | null,
    chunkId:              null as number | null,
    entitySummaryLoading: false as boolean,
    entitySummary:        null as string | null,
    prefTransInput:       '',
    prefTransLoading:     false,
    prefTransQueued:      null as number | null,
    createEntityTypes:        [] as string[],
    createEntityType:         '',
    createEntityLoading:      false,
    selectionOverlapsEntity:  false,
    /** Delete entity asked for confirmation (it removes every mention in the document). */
    confirmDelete:            false,
    /** "Don't know" in progress (separate from `loading`, which is the delete's). */
    failLoading:              false,
    /** A short confirmation shown in the toolbar before it closes. */
    notice:                   null as string | null,
  })

  const toolbarDragged = ref(false)
  /** The user moved the popup by its header: keep it where they put it. */
  let userMoved = false

  const activeEntityId   = ref<number | null>(null)
  const activeEntityText = ref<string | null>(null)
  const activeParentId   = ref<number | null>(null)

  const agent = useTranslationAgent()

  /** The clicked entity as the toolbar describes it: type, name, preferred translation, mentions in the document. */
  const activeEntityInfo = computed(() => {
    if (activeEntityId.value == null) return null
    const entity = entityById.value.get(activeEntityId.value)
    if (!entity) return null
    const parent = entity.parentId != null ? entityById.value.get(entity.parentId) : undefined
    const chunks = document.value?.chunks ?? []
    const mentions = chunks.reduce((n, c) => n + c.entities.filter((e) =>
      entity.parentId != null ? e.parentId === entity.parentId : e.parentId == null && e.extractedText === entity.extractedText).length, 0)
    return {
      type: parent?.entityType ?? entity.entityType,
      label: parent?.label ?? entity.label ?? null,
      preferredTranslation: parent?.preferredTranslation ?? entity.preferredTranslation ?? null,
      mentions,
      /** Deleting removes every mention (a document entity); else only this mention. */
      cascades: entity.parentId != null,
    }
  })

  const toolbarStyle = computed(() => {
    if (toolbarDragged.value) {
      return { left: `${toolbar.value.x}px`, top: `${toolbar.value.y}px` }
    }
    const halfW = POPUP_W / 2
    const leftMin = navDrawerRight() + halfW + 4
    const cx = Math.max(leftMin, Math.min(toolbar.value.x, window.innerWidth - halfW - 4))
    return {
      left:      `${cx}px`,
      top:       `${toolbar.value.y}px`,
      transform: 'translate(-50%, calc(-100% - 6px))',
    }
  })

  function appBarHeight(): number {
    const bar = window.document.querySelector('.v-app-bar')
    return bar ? bar.getBoundingClientRect().height : 64
  }

  function navDrawerRight(): number {
    const drawer = window.document.querySelector('.v-navigation-drawer--left')
    return drawer ? drawer.getBoundingClientRect().right : 0
  }

  /**
   * Place the popup next to what it is about: centred above the selection (or entity), below it when there is no room
   * above, inside the viewport. Re-run whenever the popup changes size or mode; the anchor is a live range, so this
   * also follows scrolling. A popup the user dragged only gets kept on screen.
   */
  function clampToViewport() {
    const el = toolbarRef.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 8
    const topMin = appBarHeight() + margin
    const leftMin = navDrawerRight() + margin
    const maxX = Math.max(leftMin, window.innerWidth - margin - rect.width)
    const maxY = Math.max(topMin, window.innerHeight - margin - rect.height)
    toolbarDragged.value = true // from here on x / y are the popup's top-left corner
    const a = userMoved ? null : anchorRect()
    if (a) {
      const above = a.top - 6 - rect.height
      const below = a.bottom + 6
      toolbar.value.x = Math.max(leftMin, Math.min(a.left + a.width / 2 - rect.width / 2, maxX))
      toolbar.value.y = above >= topMin ? above : below <= maxY ? below : Math.max(topMin, Math.min(above, maxY))
      return
    }
    toolbar.value.x = Math.max(leftMin, Math.min(rect.left, maxX))
    toolbar.value.y = Math.max(topMin, Math.min(rect.top, maxY))
  }

  /** The selection / clicked entity the popup belongs to (null once it has left the page). */
  let anchorRange: Range | null = null
  function anchorRect(): DOMRect | null {
    const r = anchorRange?.getBoundingClientRect()
    return r && (r.width || r.height) ? r : null
  }

  function applyEntityHighlights() {
    window.document.querySelectorAll<HTMLElement>('.entity-underline').forEach((el) => {
      const id = Number(el.dataset.entityId)
      let primary = false
      let solo = false

      if (activeParentId.value != null) {
        const entity = entityById.value.get(id)
        primary = entity?.parentId === activeParentId.value
      } else if (activeEntityText.value != null) {
        solo = el.textContent?.trim() === activeEntityText.value
      }

      el.classList.toggle('entity-underline--highlighted', primary)
      el.classList.toggle('entity-underline--highlighted-solo', solo)
    })
  }

  /** A new mode (Define, summary, …) changes the popup's size: point it at the selection again, unless the user moved it. */
  function reanchor() {
    void reclamp()
  }

  // ── Drag ───────────────────────────────────────────────────────────────────

  const drag = { active: false, startMouseX: 0, startMouseY: 0, startLeft: 0, startTop: 0 }

  function onHeaderPointerDown(e: PointerEvent) {
    if (e.button !== 0) return
    e.preventDefault()
    const el = toolbarRef.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    toolbarDragged.value = true
    userMoved = true
    toolbar.value.x = rect.left
    toolbar.value.y = rect.top
    drag.active      = true
    drag.startMouseX = e.clientX
    drag.startMouseY = e.clientY
    drag.startLeft   = rect.left
    drag.startTop    = rect.top
    window.addEventListener('pointermove', onDragMove)
    window.addEventListener('pointerup',   onDragEnd, { once: true })
  }

  function onDragMove(e: PointerEvent) {
    if (!drag.active) return
    toolbar.value.x = Math.max(8, Math.min(
      drag.startLeft + e.clientX - drag.startMouseX,
      window.innerWidth - POPUP_W - 8,
    ))
    toolbar.value.y = Math.max(8, drag.startTop + e.clientY - drag.startMouseY)
  }

  function onDragEnd() {
    drag.active = false
    window.removeEventListener('pointermove', onDragMove)
  }

  // ── Mouse event handlers ──────────────────────────────────────────────────

  function closeToolbar() {
    toolbar.value.show = false
    activeEntityId.value   = null
    activeEntityText.value = null
    activeParentId.value   = null
    applyEntityHighlights()
  }

  function onDocumentMouseDown(e: MouseEvent) {
    if (toolbarRef.value?.contains(e.target as Node)) return
    if ((e.target as Element).closest?.('.entity-underline')) return
    if ((e.target as Element).closest?.('.v-overlay')) return
    closeToolbar()
  }

  /** Escape closes the toolbar or popup (unless a menu inside it handles the key first). */
  function onDocumentKeyDown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !toolbar.value.show) return
    if ((e.target as Element | null)?.closest?.('.v-overlay')) return
    closeToolbar()
  }

  function onContentDblClick(e: MouseEvent) {
    const target = (e.target as Element).closest('.entity-underline')
    if (!target) return
    const sel = window.getSelection()
    if (!sel) return
    const range = window.document.createRange()
    range.selectNodeContents(target)
    sel.removeAllRanges()
    sel.addRange(range)
    const clickedId        = Number((target as HTMLElement).dataset.entityId) || null
    activeEntityId.value   = clickedId
    activeEntityText.value = target.textContent?.trim() ?? null
    activeParentId.value   = clickedId != null ? (entityById.value.get(clickedId)?.parentId ?? null) : null
    applyEntityHighlights()
  }

  function onContentMouseUp() {
    // Defer until after dblclick fires. On a double-click the event order is
    // mouseup → dblclick, so a setTimeout(0) lets onContentDblClick correct the
    // selection to the full entity span before we read it here.
    setTimeout(() => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return

      const node = sel.getRangeAt(0).startContainer
      const anchorEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node as Element
      if (anchorEl?.closest('.translation-chunk-input')) return

      const raw = sel.toString()
      const text = raw.trim()
      const selRect = sel.getRangeAt(0).getBoundingClientRect()

      const el = anchorEl?.closest('[data-chunk-id]')
      const chunkId = el ? Number(el.getAttribute('data-chunk-id')) : null

      const range = sel.getRangeAt(0)
      anchorRange = range.cloneRange()
      const context = rangeContext(el ?? null, range)
      // trim() moved the selection's edges: keep the context next to the text itself.
      const lead = raw.length - raw.trimStart().length
      const trail = raw.length - raw.trimEnd().length
      const before = context.before + raw.slice(0, lead)
      const after = raw.slice(raw.length - trail) + context.after
      const entitySpans = el?.querySelectorAll<HTMLElement>('.entity-underline') ?? []
      const selectionOverlapsEntity = [...entitySpans].some(span => range.intersectsNode(span))

      const x = selRect.left + selRect.width / 2
      const y = selRect.top

      toolbarDragged.value = false
      userMoved = false
      toolbar.value = {
        show: true, x, y, text,
        mode: 'actions', before, after, loading: false, error: null,
        chunkId,
        entitySummaryLoading: false, entitySummary: null,
        prefTransInput: '', prefTransLoading: false, prefTransQueued: null,
        createEntityTypes: [], createEntityType: '', createEntityLoading: false,
        confirmDelete: false, failLoading: false, notice: null,
        selectionOverlapsEntity,
      }
      void reclamp() // the actions row is wider than POPUP_W (up to five buttons)
    }, 0)
  }

  function onContentClick(e: MouseEvent) {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    const target = (e.target as Element).closest('.entity-underline')
    if (!target) return
    const entityId = Number((target as HTMLElement).dataset.entityId) || null
    activeEntityId.value   = entityId
    activeEntityText.value = target.textContent?.trim() ?? null
    activeParentId.value   = entityId != null ? (entityById.value.get(entityId)?.parentId ?? null) : null
    applyEntityHighlights()
    const chunkEl = target.closest('[data-chunk-id]')
    const chunkId = chunkEl ? Number(chunkEl.getAttribute('data-chunk-id')) : null
    const rect = target.getBoundingClientRect()
    const span = window.document.createRange()
    span.selectNodeContents(target)
    anchorRange = span
    const { before, after } = rangeContext(chunkEl, span)
    toolbarDragged.value = false
    userMoved = false
    toolbar.value = {
      show: true,
      x: rect.left + rect.width / 2,
      y: rect.top,
      text: activeEntityText.value ?? '',
      mode: 'actions', before, after, loading: false, error: null,
      chunkId,
      entitySummaryLoading: false, entitySummary: null,
      prefTransInput: '', prefTransLoading: false, prefTransQueued: null,
      createEntityTypes: [], createEntityType: '', createEntityLoading: false,
      confirmDelete: false, failLoading: false, notice: null,
        selectionOverlapsEntity: false,
    }
    void reclamp()
  }

  // ── API actions ───────────────────────────────────────────────────────────

  /** Open the Define popup (DefinePopup.vue runs the lookup and Explain). */
  function lookupInDictionary() {
    reanchor()
    toolbar.value.mode = 'dictionary'
    toolbar.value.error = null
    agent.recordAction({
      type: 'lookup',
      term: toolbar.value.text,
      documentId: document.value?.id ?? null,
      chunkId: toolbar.value.chunkId,
      at: new Date().toISOString(),
    })
  }

  /** Keep the popup on screen after its content changed size. */
  async function reclamp() {
    await nextTick()
    clampToViewport()
  }

  async function summarizeEntity() {
    if (!document.value || activeEntityId.value == null) return
    reanchor()
    toolbar.value.mode = 'entity'
    toolbar.value.entitySummaryLoading = true
    toolbar.value.entitySummary = null
    toolbar.value.error = null
    try {
      const res = await fetch('/api/knowledge/document-entity-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId: document.value.id, entityId: activeEntityId.value }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { summary: string }
      toolbar.value.entitySummary = data.summary
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Summary failed'
    } finally {
      toolbar.value.entitySummaryLoading = false
    }
  }

  function openPrefTranslation() {
    if (activeEntityId.value == null) return
    const entity = entityById.value.get(activeEntityId.value)
    const prefEntity = entity?.parentId != null ? entityById.value.get(entity.parentId) : entity
    reanchor()
    toolbar.value = {
      ...toolbar.value,
      mode: 'entity-pref',
      prefTransInput: prefEntity?.preferredTranslation ?? '',
      prefTransLoading: false,
      prefTransQueued: null,
      error: null,
    }
  }

  async function setPreferredTranslation() {
    if (activeEntityId.value == null || !toolbar.value.prefTransInput.trim()) return
    toolbar.value.prefTransLoading = true
    toolbar.value.error = null
    toolbar.value.prefTransQueued = null
    try {
      const res = await fetch(`/api/knowledge/entity/${activeEntityId.value}/preferred-translation`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredTranslation: toolbar.value.prefTransInput.trim() }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { queued: number; chunkIds?: number[] }
      toolbar.value.prefTransQueued = data.queued
      if (data.chunkIds?.length) onRetranslationQueued(data.chunkIds)
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Save failed'
    } finally {
      toolbar.value.prefTransLoading = false
    }
  }

  async function openEntityCreate() {
    if (!toolbar.value.chunkId || !document.value) return
    reanchor()
    toolbar.value = {
      ...toolbar.value,
      mode: 'entity-create',
      createEntityTypes: [],
      createEntityType: '',
      createEntityLoading: true,
      error: null,
    }
    try {
      const res = await fetch('/api/graph-types/node-type')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as Array<{ name: string }>
      toolbar.value.createEntityTypes = data.map((t) => t.name)
      toolbar.value.createEntityType = data[0]?.name ?? ''
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Failed to load types'
    } finally {
      toolbar.value.createEntityLoading = false
      await nextTick()
      clampToViewport()
    }
  }

  async function markFailed() {
    if (!toolbar.value.text) return
    toolbar.value.failLoading = true
    toolbar.value.error = null
    try {
      const failedTerm = toolbar.value.text
      const res = await fetch(`/api/lexicon/${encodeURIComponent(failedTerm)}/fail`, { method: 'POST' })
      if (res.status === 401) throw new Error('Sign in to keep a lexicon')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      agent.recordAction({ type: 'term_failed', term: failedTerm, at: new Date().toISOString() })
      toolbar.value.notice = `“${failedTerm}” marked as not known in your lexicon`
      const shown = toolbar.value
      setTimeout(() => { if (toolbar.value === shown && shown.notice && shown.mode === 'actions') toolbar.value.show = false }, 1600)
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Mark failed'
    } finally {
      toolbar.value.failLoading = false
    }
  }

  async function deleteEntity() {
    if (activeEntityId.value == null) return
    // It removes the entity and every mention of it in the document: ask first.
    if (!toolbar.value.confirmDelete) {
      toolbar.value.confirmDelete = true
      toolbar.value.error = null
      void reclamp()
      return
    }
    const deletedEntityId = activeEntityId.value
    toolbar.value.loading = true
    toolbar.value.error = null
    try {
      const res = await fetch(`/api/knowledge/entity/${deletedEntityId}`, {
        method: 'DELETE',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (document.value) {
        agent.recordAction({ type: 'entity_deleted', documentId: document.value.id, entityId: deletedEntityId, at: new Date().toISOString() })
      }
      toolbar.value.show = false
      await onEntityCreated()
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Delete failed'
    } finally {
      toolbar.value.loading = false
    }
  }

  async function createEntity() {
    if (!toolbar.value.chunkId || !document.value || !toolbar.value.createEntityType || !toolbar.value.text) return
    const created = {
      text: toolbar.value.text,
      entityType: toolbar.value.createEntityType,
      chunkId: toolbar.value.chunkId,
      documentId: document.value.id,
    }
    toolbar.value.createEntityLoading = true
    toolbar.value.error = null
    try {
      const res = await fetch('/api/knowledge/entity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(created),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      agent.recordAction({ type: 'entity_created', ...created, at: new Date().toISOString() })
      toolbar.value.show = false
      await onEntityCreated()
    } catch (e) {
      toolbar.value.error = e instanceof Error ? e.message : 'Create failed'
    } finally {
      toolbar.value.createEntityLoading = false
    }
  }

  // Re-clamp whenever the entity summary loads (popup height grows).
  watch(() => toolbar.value.entitySummary, async (val) => {
    if (!val) return
    await nextTick()
    clampToViewport()
  })

  onMounted(() => {
    window.document.addEventListener('mousedown', onDocumentMouseDown)
    window.document.addEventListener('keydown', onDocumentKeyDown)
  })

  onUnmounted(() => {
    window.document.removeEventListener('mousedown', onDocumentMouseDown)
    window.document.removeEventListener('keydown', onDocumentKeyDown)
    window.removeEventListener('pointermove', onDragMove)
    window.removeEventListener('pointerup', onDragEnd)
  })

  return {
    toolbar,
    toolbarRef,
    toolbarStyle,
    activeEntityId,
    activeEntityText,
    activeParentId,
    activeEntityInfo,
    onHeaderPointerDown,
    onContentMouseUp,
    onContentClick,
    onContentDblClick,
    lookupInDictionary,
    reclamp,
    summarizeEntity,
    openPrefTranslation,
    setPreferredTranslation,
    openEntityCreate,
    createEntity,
    deleteEntity,
    markFailed,
  }
}
