import { AIChatAgent } from '@cloudflare/ai-chat'
import { ALIGNMENT_FIX_MAX_TOKENS, alignmentFixPrompt, issuesToFix, parseAlignmentFix, type FollowUpInput, type FollowUpResult } from '../lib/agent/alignment-followup'
import { convertToModelMessages, streamText, generateText, stepCountIs } from 'ai'
import { createWorkersAI } from 'workers-ai-provider'
import { callable } from 'agents'
import { createSelfTools, createUserFacingTools, createInvestigateTool } from '../lib/agent/tools'
import {
  explainTermInContext,
  disambiguateTerm,
  type ExplainParams,
  type DisambiguateParams,
  type ExplainResult,
  type DisambiguateResult,
} from '../lib/agent/explain'
import { INITIAL_FOCUS, reduceFocusBatch, type ActionEvent } from '../lib/agent/actions'
import type { TranslationAgentState, BranchSummary } from '../lib/agent/state'
import {
  makeSuggestion,
  addSuggestion,
  setSuggestionStatus,
  findSuggestion,
  findPendingDuplicate,
  pruneResolved,
  supersedeTranslations,
  translationSuggestionProblem,
  type Suggestion,
  type SuggestionPayload,
  type SuggestionStatus,
} from '../lib/agent/suggestions'
import { createEntityFromText, deleteEntityCascade, enrichAfterEntityChange } from '../lib/agent/entities'
import { writeAgentTranslationDraft } from '../lib/translation'
import {
  appendMessage, commentDiscussionPrompt, DISCUSSION_MAX_TOKENS, parseDiscussionReply, suggestionDiscussionPrompt, type ThreadMessage,
} from '../lib/agent/discussion'
import {
  ROOT_NODE_ID,
  assembleBranchView,
  synthesizeSuggestions,
  type ContextNode,
  type Finding,
  type FindingPayload,
  type NodeStatus,
} from '../lib/agent/context-tree'
import { createBranchTools, buildBranchSystemPrompt } from '../lib/agent/branch'
import {
  PROACTIVE_DEBOUNCE_SECONDS,
  PROACTIVE_MAX_STEPS,
  PROACTIVE_USER_PROMPT,
  shouldConsider,
  summarizeRecentActions,
  buildProactivePrompt,
  describePending,
  loadPassage,
  passagesFor,
  MAX_PENDING_FOR_PROACTIVE,
  type PassageContext,
} from '../lib/agent/proactivity'

/**
 * Model that drives the agent's chat and branches (function-calling on Workers AI). Not yet
 * benchmarked for those: on the proactive eval it often writes tool calls as text instead of calling them.
 */
const AGENT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

/**
 * Model for proactive turns, chosen by eval/agent-proactive (2026-12-20): with the passages in the prompt it fixed
 * every planted draft error and left correct drafts alone; llama-3.3-70b asked "Do you need help?" and quizzed the
 * user about invented terms.
 */
const PROACTIVE_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214'

/** Model that fixes the errors the alignment judge confirmed (eval/alignment-gate). */
const ALIGNMENT_FIX_MODEL = PROACTIVE_MODEL

const SYSTEM_PROMPT = `You are a collaborative translation assistant for a single user reading Chinese (Mandarin) documents in a web app.

You help with translation and knowledge-management tasks. You have tools to look things up:
- dictionarySearch: CEDICT dictionary (characters, pinyin, or English)
- semanticChunkSearch: find related passages
- entitySearch: find named entities already extracted for a document
- userKnowsTerms: check whether the user already knows specific characters/terms

Use tools before answering when a lookup would make your answer more accurate. Keep replies concise and direct; never use filler phrases. Prefer the user's own context (the document they are reading) over general knowledge.`

const MAX_TOOL_STEPS = 6
const BRANCH_MAX_STEPS = 8

type OnFinish = Parameters<AIChatAgent<Env>['onChatMessage']>[0]
type OnChatOptions = Parameters<AIChatAgent<Env>['onChatMessage']>[1]

/**
 * Per-user collaborative translation agent (issue #12).
 *
 * Phases 0–2: `AIChatAgent` with a tool-using loop over the agent's self-tools,
 * plus `@callable` entry points for the Explain/Disambiguate actions (which the
 * standalone routes still expose independently). The action stream, suggestion
 * model, and context-tree branch engine arrive in later phases.
 *
 * Instance name = userId (see `server/index.ts` routing). The class is a thin
 * orchestration shell; logic lives in testable functions under `server/lib/agent/`.
 */
export class TranslationAgent extends AIChatAgent<Env, TranslationAgentState> {
  initialState: TranslationAgentState = { focus: INITIAL_FOCUS, status: 'idle', suggestions: [], branches: [] }

  async onChatMessage(onFinish: OnFinish, options?: OnChatOptions): Promise<Response | undefined> {
    const workersai = createWorkersAI({ binding: this.env.AI })
    // `this.name` is the instance name, which we key by userId.
    const tools = {
      ...createSelfTools({
        env: this.env,
        userId: this.name,
        documentId: this.state.focus.documentId ?? undefined,
      }),
      ...this.userFacingTools(),
    }

    const result = streamText({
      model: workersai(AGENT_MODEL),
      system: SYSTEM_PROMPT,
      messages: await convertToModelMessages(this.messages),
      tools,
      stopWhen: stepCountIs(MAX_TOOL_STEPS),
      abortSignal: options?.abortSignal,
      onFinish,
    })

    return result.toUIMessageStreamResponse()
  }

  /** The user-facing tools, with suggestions queued in synced state and chunk translations checked against the chunk. */
  private userFacingTools() {
    return createUserFacingTools({
      addSuggestion: (payload) => this.queueSuggestion(payload),
      checkTranslation: async (documentId, chunkId, translation) =>
        translationSuggestionProblem(translation, await loadPassage(this.env.DB, documentId, chunkId)),
    })
  }

  /** Append a suggestion to synced state (used by user-facing tools). Returns its id (an identical pending one's, if any). */
  private queueSuggestion(payload: SuggestionPayload, originBranchId: string | null = null): string {
    const duplicate = findPendingDuplicate(this.state.suggestions, payload)
    if (duplicate) return duplicate.id
    const suggestion = makeSuggestion({
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      payload,
      originBranchId,
    })
    // A newer translation for a chunk supersedes a pending one (they would compete for the same draft).
    const kept = payload.kind === 'translation'
      ? supersedeTranslations(this.state.suggestions, payload.chunkId)
      : this.state.suggestions
    this.setState({ ...this.state, suggestions: addSuggestion(kept, suggestion) })
    return suggestion.id
  }

  /**
   * Explain how a term is used in context. Same logic as POST
   * /api/dictionary/explain; exposed here so the toolbar can route through the
   * agent (and the agent gains the context of what the user looked up).
   */
  @callable()
  async explain(params: ExplainParams): Promise<ExplainResult> {
    return explainTermInContext(this.env, params)
  }

  /** Disambiguate which dictionary entry best fits the usage (see /disambiguate). */
  @callable()
  async disambiguate(params: DisambiguateParams): Promise<DisambiguateResult> {
    return disambiguateTerm(this.env, params)
  }

  /**
   * Direct chat turn (the panel's text box). Runs one tool-using turn that can
   * answer, surface suggestions, or spin off an investigation. Stateless across
   * calls for now — the document/toolbar/suggestion UI is the primary channel,
   * with chat as a secondary, "thoughtfully hidden" input.
   */
  @callable()
  async chat(message: string): Promise<{ reply: string }> {
    const workersai = createWorkersAI({ binding: this.env.AI })
    const result = await generateText({
      model: workersai(AGENT_MODEL),
      system: SYSTEM_PROMPT,
      prompt: message,
      tools: this.buildRootTools(),
      stopWhen: stepCountIs(MAX_TOOL_STEPS),
    })
    return { reply: result.text }
  }

  /** Self-tools + user-facing tools + investigate — the toolset for root-level turns. */
  private buildRootTools() {
    return {
      ...createSelfTools({
        env: this.env,
        userId: this.name,
        documentId: this.state.focus.documentId ?? undefined,
      }),
      ...this.userFacingTools(),
      ...createInvestigateTool(async (goal) => (await this.investigate(goal)).branchId),
    }
  }

  /**
   * Ingest a batch of user actions (the action stream). Appends them to the
   * action_log and updates the focus. The client batches these (mirroring the
   * existing /api/library/chunks/seen batching). Proactive turns off this log
   * arrive in Phase 6.
   */
  @callable()
  async recordActions(events: ActionEvent[]): Promise<void> {
    this.appendActions(events)
    await this.scheduleConsider()
  }

  /** Persist actions to the action_log and fold focus into state. */
  private appendActions(events: ActionEvent[]): void {
    if (events.length === 0) return

    this.sql`CREATE TABLE IF NOT EXISTS action_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      at TEXT NOT NULL
    )`

    for (const event of events) {
      this.sql`INSERT INTO action_log (type, payload, at)
               VALUES (${event.type}, ${JSON.stringify(event)}, ${event.at})`
    }

    const focus = reduceFocusBatch(this.state.focus, events)
    this.setState({ ...this.state, focus })
  }

  /**
   * Resolve a suggestion: accept (perform the real mutation), dismiss, or answer
   * a question. On accept the corresponding ActionEvent is logged so the
   * proactive engine (Phase 6) sees the outcome.
   */
  @callable()
  async resolveSuggestion(
    id: string,
    action: 'accept' | 'dismiss' | 'answer',
    payload?: { translation?: string; answer?: string; applied?: { accepted: number; rejected: number } },
  ): Promise<ResolveSuggestionResult> {
    const suggestion = findSuggestion(this.state.suggestions, id)
    if (!suggestion) return { ok: false, error: 'Suggestion not found' }

    // Reviewed in the editor, hunk by hunk: the accepted text is already in the passage (the live room saved it as an
    // ai:agent draft), so nothing is written here; the outcome is logged for later turns.
    const sp = suggestion.payload
    if (payload?.applied && sp.kind === 'translation') {
      // another tab resolved it already: its counts are the ones that hold
      if (suggestion.status !== 'pending') return { ok: true, status: suggestion.status }
      const { accepted, rejected } = payload.applied
      this.markSuggestion(id, accepted > 0 ? 'accepted' : 'dismissed')
      this.appendActions([{ type: 'suggestion_reviewed', documentId: sp.documentId, chunkId: sp.chunkId, accepted, rejected, at: new Date().toISOString() }])
      return { ok: true, status: accepted > 0 ? 'accepted' : 'dismissed' }
    }

    const question = suggestion.payload.kind === 'question' ? suggestion.payload.question : null
    if (action === 'dismiss') {
      this.markSuggestion(id, 'dismissed')
      if (question != null) this.appendActions([{ type: 'question_answered', question, answer: null, at: new Date().toISOString() }])
      return { ok: true, status: 'dismissed' }
    }

    if (action === 'answer') {
      // Logged, so later turns (proactive ones read the action log) see the answer.
      this.markSuggestion(id, 'accepted')
      if (question != null) {
        this.appendActions([{ type: 'question_answered', question, answer: payload?.answer ?? '', at: new Date().toISOString() }])
        await this.scheduleConsider()
      }
      return { ok: true, status: 'accepted' }
    }

    const outcome = await this.applySuggestion(suggestion, payload)
    if (!outcome.ok) return { ok: false, error: outcome.error }
    this.markSuggestion(id, 'accepted')
    return { ok: true, status: 'accepted', outcome: outcome.message, ...(outcome.draft ? { draft: outcome.draft } : {}) }
  }

  private markSuggestion(id: string, status: SuggestionStatus): void {
    this.setState({ ...this.state, suggestions: pruneResolved(setSuggestionStatus(this.state.suggestions, id, status)) })
  }

  /** Perform the real mutation behind an accepted suggestion via the shared libs. */
  private async applySuggestion(
    s: Suggestion,
    payload?: { translation?: string },
  ): Promise<{ ok: true; message: string; draft?: AppliedDraft } | { ok: false; error: string }> {
    const p = s.payload
    const at = new Date().toISOString()

    switch (p.kind) {
      case 'translation': {
        const content = payload?.translation ?? p.translation
        const { draftNumber } = await writeAgentTranslationDraft(this.env, p.chunkId, content)
        this.appendActions([
          { type: 'translation_saved', documentId: p.documentId, chunkId: p.chunkId, draftNumber, at },
        ])
        return {
          ok: true, message: `Wrote draft ${draftNumber} for chunk ${p.chunkId}.`,
          draft: { documentId: p.documentId, chunkId: p.chunkId, draftNumber, content, translator: 'ai:agent', dateLastModified: at },
        }
      }
      case 'entity-create': {
        const r = await createEntityFromText(this.env, {
          text: p.text,
          entityType: p.entityType,
          chunkId: p.chunkId,
          documentId: p.documentId,
        })
        if (!r.ok) return { ok: false, error: r.error }
        this.ctx.waitUntil(enrichAfterEntityChange(this.env, p.chunkId, p.documentId))
        this.appendActions([
          { type: 'entity_created', documentId: p.documentId, chunkId: p.chunkId, text: p.text, entityType: p.entityType, at },
        ])
        return { ok: true, message: `Created ${r.ids.length} entity occurrence(s).` }
      }
      case 'entity-delete': {
        const r = await deleteEntityCascade(this.env, p.entityId)
        if (!r.ok) return { ok: false, error: r.error }
        this.appendActions([{ type: 'entity_deleted', documentId: p.documentId, entityId: p.entityId, at }])
        return { ok: true, message: `Deleted entity ${p.entityId}.` }
      }
      case 'question':
        return { ok: false, error: 'Questions are resolved with action "answer", not "accept".' }
    }
  }

  // ── Margin conversations (editor threads) ──────────────────────────────────

  /**
   * The user replied on one of the agent's translation suggestions (the card beside the passage). The agent answers on
   * the suggestion's thread and, when the reply calls for it, revises the proposal in place.
   */
  @callable()
  async discussSuggestion(id: string, message: string): Promise<{ ok: boolean; reply?: string; revised?: boolean; error?: string }> {
    const s = findSuggestion(this.state.suggestions, id)
    if (!s || s.status !== 'pending' || s.payload.kind !== 'translation') return { ok: false, error: 'Suggestion not found' }
    const text = message.trim()
    if (!text) return { ok: false, error: 'Empty message' }
    const p = s.payload
    const userMsg: ThreadMessage = { author: this.name, text, at: new Date().toISOString() }
    const messages = appendMessage(s.messages, userMsg)
    this.updateSuggestion(id, (x) => ({ ...x, messages }))
    const passage = await loadPassage(this.env.DB, p.documentId, p.chunkId)
    const { system, prompt } = suggestionDiscussionPrompt({
      source: passage?.source ?? '', draft: passage?.draft ?? null, proposal: p.translation, rationale: p.rationale, messages,
    })
    let parsed
    try {
      const workersai = createWorkersAI({ binding: this.env.AI })
      parsed = parseDiscussionReply((await generateText({ model: workersai(AGENT_MODEL), system, prompt, maxOutputTokens: DISCUSSION_MAX_TOKENS })).text)
    } catch (err) {
      console.error('[agent] discussSuggestion', err)
      return { ok: false, error: 'The agent could not answer just now.' }
    }
    // a revision that would cut the passage down is refused, as for any proposal
    const revision = parsed.translation && !translationSuggestionProblem(parsed.translation, passage) ? parsed.translation : null
    const agentMsg: ThreadMessage = { author: 'ai:agent', text: parsed.reply, at: new Date().toISOString() }
    this.updateSuggestion(id, (x) => ({
      ...x,
      messages: appendMessage(x.messages ?? messages, agentMsg),
      payload: revision && x.payload.kind === 'translation' ? { ...x.payload, translation: revision } : x.payload,
    }))
    return { ok: true, reply: parsed.reply, revised: !!revision }
  }

  /**
   * "Ask the agent" on a comment the user left on part of a draft. Returns the agent's answer (the client posts it on
   * the comment thread) and, when it proposes a revised passage, queues it as a translation suggestion.
   */
  @callable()
  async discussComment(args: { documentId: number; chunkId: number; quote: string; messages: ThreadMessage[] }):
    Promise<{ ok: boolean; reply?: string; suggestionId?: string | null; error?: string }> {
    const passage = await loadPassage(this.env.DB, args.documentId, args.chunkId)
    if (!passage) return { ok: false, error: 'Passage not found' }
    const { system, prompt } = commentDiscussionPrompt({
      source: passage.source, draft: passage.draft, quote: args.quote, messages: args.messages ?? [],
    })
    let parsed
    try {
      const workersai = createWorkersAI({ binding: this.env.AI })
      parsed = parseDiscussionReply((await generateText({ model: workersai(AGENT_MODEL), system, prompt, maxOutputTokens: DISCUSSION_MAX_TOKENS })).text)
    } catch (err) {
      console.error('[agent] discussComment', err)
      return { ok: false, error: 'The agent could not answer just now.' }
    }
    let suggestionId: string | null = null
    if (parsed.translation && !translationSuggestionProblem(parsed.translation, passage) && parsed.translation !== passage.draft) {
      suggestionId = this.queueSuggestion({
        kind: 'translation', documentId: args.documentId, chunkId: args.chunkId, translation: parsed.translation,
        rationale: `From your comment on “${args.quote.slice(0, 60)}”: ${parsed.reply}`,
      })
    }
    return { ok: true, reply: parsed.reply, suggestionId }
  }

  private updateSuggestion(id: string, fn: (s: Suggestion) => Suggestion): void {
    this.setState({ ...this.state, suggestions: this.state.suggestions.map((s) => (s.id === id ? fn(s) : s)) })
  }

  // ── Context tree + durable-fiber branches (investigative non-linearity) ──────

  /**
   * Server-side entry point (Worker -> DO RPC, not exposed to the client): the judge confirmed issues in a chunk's draft.
   * Has the model retranslate what is wrong and queues the corrected draft as a suggestion
   * (server/lib/agent/alignment-followup.ts). `failed` means no usable answer: the caller tries again.
   */
  async followUpAlignmentIssues(input: FollowUpInput): Promise<FollowUpResult> {
    const pending = this.state.suggestions.some((s) => s.status === 'pending' && s.payload.kind === 'translation' && s.payload.chunkId === input.chunkId)
    const { system, prompt } = alignmentFixPrompt({ ...input, issues: issuesToFix(input, pending) })
    const workersai = createWorkersAI({ binding: this.env.AI })
    const { text, finishReason } = await generateText({
      model: workersai(ALIGNMENT_FIX_MODEL), system, prompt, maxOutputTokens: ALIGNMENT_FIX_MAX_TOKENS,
    })
    const fix = parseAlignmentFix(text, input.draft)
    if (!fix) return { outcome: 'failed', reason: `unparseable reply (${finishReason}, ${text.length} characters)` }
    const problem = fix.translation && translationSuggestionProblem(fix.translation, { source: input.sourceText, draft: input.draft })
    if (problem) return { outcome: 'failed', reason: 'the corrected draft is far shorter than the passage' }
    // logged once there is an answer: a retried call must not log the same issues again
    this.appendActions([{
      type: 'alignment_issues_found', documentId: input.documentId, chunkId: input.chunkId,
      issues: input.issues.map((i) => i.message), source: 'judge', at: new Date().toISOString(),
    }])
    if (!fix.translation) return { outcome: 'declined', reason: fix.rationale }
    const suggestionId = this.queueSuggestion({
      kind: 'translation', documentId: input.documentId, chunkId: input.chunkId, translation: fix.translation,
      rationale: `Alignment judge: ${fix.rationale}`.trim(),
    })
    return { outcome: 'suggested', suggestionId }
  }

  /**
   * Launch an investigation branch toward `goal`, as a child of `parentId`
   * (root by default). The branch runs as a durable fiber: it assembles a view
   * of shared + ancestor findings, investigates with the branch tools, and
   * records findings. On completion, shared candidate suggestions are promoted.
   */
  @callable()
  async investigate(goal: string, parentId: string = ROOT_NODE_ID): Promise<{ branchId: string }> {
    this.ensureTreeSchema()
    this.ensureRootNode()
    const branchId = crypto.randomUUID()
    const now = new Date().toISOString()
    this.sql`INSERT INTO context_node (id, parent_id, kind, goal, status, created_at, updated_at)
             VALUES (${branchId}, ${parentId}, 'branch', ${goal}, 'open', ${now}, ${now})`
    this.refreshBranchesState()
    this.ctx.waitUntil(this.runBranch(branchId))
    return { branchId }
  }

  private async runBranch(branchId: string): Promise<void> {
    this.setBranchStatus(branchId, 'investigating')
    const { nodes, findings } = this.loadTree()
    const view = assembleBranchView(nodes, findings, branchId)
    const tools = createBranchTools({
      env: this.env,
      userId: this.name,
      documentId: this.state.focus.documentId ?? undefined,
      recordFinding: (payload, shared) => this.insertFinding(branchId, payload, shared),
    })
    const workersai = createWorkersAI({ binding: this.env.AI })

    try {
      // Durable fiber: the LLM investigation is checkpointed against eviction.
      await this.runFiber(branchId, async () => {
        await generateText({
          model: workersai(AGENT_MODEL),
          system: buildBranchSystemPrompt(view),
          prompt: 'Begin your investigation now.',
          tools,
          stopWhen: stepCountIs(BRANCH_MAX_STEPS),
        })
      })
      this.setBranchStatus(branchId, 'done')
    } catch (err) {
      console.error('[agent] branch failed', branchId, err)
      this.setBranchStatus(branchId, 'failed')
    }

    this.promoteFindings()
  }

  /** On DO restart, fail any branch that was mid-investigation (no auto-resume). */
  async onFiberRecovered(ctx: { name: string }): Promise<void> {
    this.setBranchStatus(ctx.name, 'failed')
  }

  private ensureTreeSchema(): void {
    this.sql`CREATE TABLE IF NOT EXISTS context_node (
      id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT NOT NULL, goal TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`
    this.sql`CREATE TABLE IF NOT EXISTS finding (
      id TEXT PRIMARY KEY, node_id TEXT NOT NULL, payload TEXT NOT NULL,
      shared INTEGER NOT NULL, created_at TEXT NOT NULL
    )`
  }

  private ensureRootNode(): void {
    const existing = this.sql<{ id: string }>`SELECT id FROM context_node WHERE id = ${ROOT_NODE_ID}`
    if (existing.length > 0) return
    const now = new Date().toISOString()
    this.sql`INSERT INTO context_node (id, parent_id, kind, goal, status, created_at, updated_at)
             VALUES (${ROOT_NODE_ID}, NULL, 'root', 'shared context', 'open', ${now}, ${now})`
  }

  private loadTree(): { nodes: ContextNode[]; findings: Finding[] } {
    const nodeRows = this.sql<{
      id: string; parent_id: string | null; kind: string; goal: string; status: string; created_at: string; updated_at: string
    }>`SELECT id, parent_id, kind, goal, status, created_at, updated_at FROM context_node`
    const findingRows = this.sql<{
      id: string; node_id: string; payload: string; shared: number; created_at: string
    }>`SELECT id, node_id, payload, shared, created_at FROM finding`

    const nodes: ContextNode[] = nodeRows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      kind: r.kind as ContextNode['kind'],
      goal: r.goal,
      status: r.status as NodeStatus,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
    const findings: Finding[] = findingRows.map((r) => ({
      id: r.id,
      nodeId: r.node_id,
      payload: JSON.parse(r.payload) as FindingPayload,
      shared: Number(r.shared) === 1,
      createdAt: r.created_at,
    }))
    return { nodes, findings }
  }

  private insertFinding(nodeId: string, payload: FindingPayload, shared: boolean): void {
    const now = new Date().toISOString()
    this.sql`INSERT INTO finding (id, node_id, payload, shared, created_at)
             VALUES (${crypto.randomUUID()}, ${nodeId}, ${JSON.stringify(payload)}, ${shared ? 1 : 0}, ${now})`
  }

  private setBranchStatus(branchId: string, status: NodeStatus): void {
    const now = new Date().toISOString()
    this.sql`UPDATE context_node SET status = ${status}, updated_at = ${now} WHERE id = ${branchId}`
    this.refreshBranchesState()
  }

  private refreshBranchesState(): void {
    const rows = this.sql<{ id: string; goal: string; status: string }>`
      SELECT id, goal, status FROM context_node WHERE kind = 'branch' ORDER BY created_at`
    const branches: BranchSummary[] = rows.map((r) => ({ id: r.id, goal: r.goal, status: r.status as NodeStatus }))
    this.setState({ ...this.state, branches })
  }

  /** Promote shared candidate-suggestions from the blackboard into state.suggestions. */
  private promoteFindings(): void {
    const { findings } = this.loadTree()
    const existing = new Set(this.state.suggestions.map((s) => JSON.stringify(s.payload)))
    for (const { suggestion } of synthesizeSuggestions(findings)) {
      const key = JSON.stringify(suggestion)
      if (existing.has(key)) continue
      this.queueSuggestion(suggestion)
      existing.add(key)
    }
  }

  // ── Proactive engine (temporal non-linearity) ───────────────────────────────

  /** Debounce: (re)schedule a single proactive consideration once activity settles. */
  private async scheduleConsider(): Promise<void> {
    for (const s of this.getSchedules()) {
      if (s.callback === 'considerProactively') await this.cancelSchedule(s.id)
    }
    await this.schedule(PROACTIVE_DEBOUNCE_SECONDS, 'considerProactively', {})
  }

  /**
   * Scheduled handler: review actions since the last consideration and maybe
   * help — surface suggestions and/or spawn investigation branches. The model is
   * free to do nothing.
   */
  async considerProactively(): Promise<void> {
    const cursor = Number(this.getMeta('lastConsideredActionId') ?? '0')
    const rows = this.sql<{ id: number; payload: string }>`
      SELECT id, payload FROM action_log WHERE id > ${cursor} ORDER BY id LIMIT 50`
    if (rows.length === 0) return

    const actions = rows.map((r) => JSON.parse(r.payload) as ActionEvent)
    // The user has not caught up with what is waiting here (the focused document, plus questions): adding more only
    // buries it. Checked before the cursor moves, so these actions are considered once the user has caught up.
    const focusDoc = this.state.focus.documentId
    const pending = this.state.suggestions.filter((s) => s.status === 'pending' && (s.documentId == null || s.documentId === focusDoc))
    if (pending.length >= MAX_PENDING_FOR_PROACTIVE) return
    this.setMeta('lastConsideredActionId', String(rows[rows.length - 1].id))

    if (!shouldConsider(actions)) return

    this.setState({ ...this.state, status: 'thinking' })
    try {
      // The passages the actions are about (source + current draft): without them the model can only guess.
      const passages = (await Promise.all(
        passagesFor(actions, this.state.focus).map((p) => loadPassage(this.env.DB, p.documentId, p.chunkId)),
      )).filter((p): p is PassageContext => p != null)
      const workersai = createWorkersAI({ binding: this.env.AI })
      await generateText({
        model: workersai(PROACTIVE_MODEL),
        system: buildProactivePrompt(this.state.focus, summarizeRecentActions(actions), pending.map(describePending), passages),
        prompt: PROACTIVE_USER_PROMPT,
        tools: this.buildRootTools(),
        stopWhen: stepCountIs(PROACTIVE_MAX_STEPS),
      })
    } catch (err) {
      console.error('[agent] proactive turn failed', err)
    } finally {
      this.setState({ ...this.state, status: 'idle' })
    }
  }

  private ensureMetaSchema(): void {
    this.sql`CREATE TABLE IF NOT EXISTS agent_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
  }

  private getMeta(key: string): string | null {
    this.ensureMetaSchema()
    const rows = this.sql<{ value: string }>`SELECT value FROM agent_meta WHERE key = ${key}`
    return rows.length > 0 ? rows[0].value : null
  }

  private setMeta(key: string, value: string): void {
    this.ensureMetaSchema()
    this.sql`INSERT INTO agent_meta (key, value) VALUES (${key}, ${value})
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  }
}

/** A translation draft written by accepting a suggestion (so an open document can show and align it). */
export interface AppliedDraft {
  documentId: number; chunkId: number; draftNumber: number; content: string; translator: string; dateLastModified: string
}

export type ResolveSuggestionResult =
  | { ok: true; status: SuggestionStatus; outcome?: string; draft?: AppliedDraft }
  | { ok: false; error: string }
