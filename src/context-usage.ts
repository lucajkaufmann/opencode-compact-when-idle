import type { Plugin } from "@opencode/plugin"

/** The stored messages of a session, as `ctx.session.context` returns them. */
export type SessionMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

export interface PromptMeasurement {
  readonly messageID: string
  readonly promptTokens: number
}

/**
 * Prompt size reported by the provider for the newest assistant reply since the last compaction.
 * Replies from before a compaction are ignored, because they describe a context that no longer exists.
 */
export function measureCurrentPrompt(messages: SessionMessages): PromptMeasurement | undefined {
  const lastCompactionIndex = messages.findLastIndex((message) => message.type === "compaction")
  const sinceCompaction = messages.slice(lastCompactionIndex + 1)

  for (let index = sinceCompaction.length - 1; index >= 0; index--) {
    const message = sinceCompaction[index]
    if (message?.type !== "assistant" || !message.tokens) continue
    const { input, cache } = message.tokens
    const promptTokens = input + cache.read + cache.write
    if (promptTokens > 0) return { messageID: message.id, promptTokens }
  }
  return undefined
}

/** Replies since the last compaction, or Infinity when the session was never compacted. */
export function repliesSinceCompaction(messages: SessionMessages): number {
  const lastCompactionIndex = messages.findLastIndex((message) => message.type === "compaction")
  if (lastCompactionIndex < 0) return Number.POSITIVE_INFINITY
  return messages.slice(lastCompactionIndex + 1).filter((message) => message.type === "assistant").length
}

/** After a failed compaction, wait for this many replies before asking again, so a failure does not repeat every step. */
const REPLIES_BEFORE_RETRY = 10

export function isWaitingAfterFailedCompaction(messages: SessionMessages): boolean {
  const lastCompaction = messages.findLast((message) => message.type === "compaction")
  if (lastCompaction?.type !== "compaction" || lastCompaction.status !== "failed") return false
  return repliesSinceCompaction(messages) < REPLIES_BEFORE_RETRY
}
