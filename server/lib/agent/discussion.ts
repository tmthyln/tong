/**
 * Conversations about the translation in the editor's margin: replying on a suggestion the agent made (it answers and,
 * when the user's point calls for it, revises the proposal in place), and "Ask the agent" on a comment the user left
 * on a stretch of the draft (it answers and may propose a revised passage). Pure prompts + reply parsing; the
 * TranslationAgent makes the model call.
 */
import { extractJsonObject, stripJsonFences } from '../llm-utils'

export interface ThreadMessage { author: string; text: string; at: string }

/** Messages kept on a suggestion's thread (oldest dropped first). */
export const MAX_THREAD_MESSAGES = 30

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

function transcript(messages: readonly ThreadMessage[]): string {
  return messages.slice(-12).map((m) => `${m.author.startsWith('ai:') ? 'You (agent)' : 'User'}: ${clip(m.text, 1200)}`).join('\n')
}

const REPLY_FORMAT = `Reply with JSON only: {"reply": "your answer to the user, one to four sentences, plain text", "translation": "a revised translation of the WHOLE passage, keeping its wording everywhere you are not changing, or null"}
Give a translation only when the conversation calls for a change; never shorten the passage to the part under discussion, and keep its line and paragraph breaks exactly (write them as \\n in the JSON string).`

/** Room for a whole revised passage in the reply (Workers AI's default output limit is 256 tokens). */
export const DISCUSSION_MAX_TOKENS = 3000

export interface SuggestionDiscussion {
  source: string
  /** The passage's current draft (null when it has none). */
  draft: string | null
  /** What the agent proposed (the whole passage). */
  proposal: string
  rationale?: string
  messages: readonly ThreadMessage[]
}

export function suggestionDiscussionPrompt(d: SuggestionDiscussion): { system: string; prompt: string } {
  return {
    system: `You are a translation assistant working with a learner on a Chinese-to-English translation. You proposed a revision of one passage; the user is discussing it with you in the margin. Answer their latest message directly and honestly: defend your proposal where it is right, concede where it is not, and explain Chinese usage when that is the question. ${REPLY_FORMAT}`,
    prompt: `Source passage (Chinese):
${clip(d.source, 4000)}

Current English draft:
${clip(d.draft ?? '(none)', 4000)}

Your proposal:
${clip(d.proposal, 4000)}${d.rationale ? `\n\nWhy you proposed it: ${clip(d.rationale, 600)}` : ''}

Conversation so far:
${transcript(d.messages)}`,
  }
}

export interface CommentDiscussion {
  source: string
  draft: string | null
  /** The stretch of the draft the comment is anchored to. */
  quote: string
  messages: readonly ThreadMessage[]
}

export function commentDiscussionPrompt(d: CommentDiscussion): { system: string; prompt: string } {
  return {
    system: `You are a translation assistant working with a learner on a Chinese-to-English translation. The user left a comment on part of their English draft and asked for your view. Answer their latest message about that part (meaning, word choice, grammar, what the Chinese says). ${REPLY_FORMAT}`,
    prompt: `Source passage (Chinese):
${clip(d.source, 4000)}

Current English draft of the passage:
${clip(d.draft ?? '(none)', 4000)}

The comment is on: "${clip(d.quote, 400)}"

Conversation so far:
${transcript(d.messages)}`,
  }
}

export interface DiscussionReply { reply: string; translation: string | null }

/** A JSON string field read from malformed JSON (raw newlines inside it, or the reply cut off); null if absent or unclosed. */
function looseField(text: string, name: string): string | null {
  const m = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 's').exec(text)
  if (!m) return null
  try {
    return JSON.parse(`"${m[1]!.replace(/\n/g, '\\n').replace(/\r/g, '')}"`) as string
  } catch {
    return m[1]!
  }
}

/**
 * The model's JSON reply. Models often break the JSON (raw newlines in a multi-paragraph translation, a reply cut off at
 * the output limit): the fields are then read loosely, and a translation that never closed is dropped, never applied.
 * A reply with no JSON at all is taken as plain text with no revision.
 */
export function parseDiscussionReply(text: string): DiscussionReply {
  const body = stripJsonFences(text)
  try {
    const o = JSON.parse(extractJsonObject(body)) as Record<string, unknown>
    const reply = typeof o.reply === 'string' ? o.reply.trim() : ''
    const translation = typeof o.translation === 'string' && o.translation.trim() ? o.translation.trim() : null
    if (reply || translation) return { reply: reply || 'I revised the proposal.', translation }
  } catch { /* malformed: read the fields loosely */ }
  if (/"reply"\s*:/.test(body)) {
    const reply = looseField(body, 'reply')?.trim() ?? ''
    const translation = looseField(body, 'translation')?.trim() || null
    return { reply: reply || (translation ? 'I revised the proposal.' : 'Sorry, my answer was cut off.'), translation }
  }
  return { reply: text.trim() || 'Sorry, I could not answer that.', translation: null }
}

/** `messages` plus `m`, oldest dropped beyond the cap. */
export function appendMessage(messages: readonly ThreadMessage[] | undefined, m: ThreadMessage): ThreadMessage[] {
  return [...(messages ?? []), m].slice(-MAX_THREAD_MESSAGES)
}
