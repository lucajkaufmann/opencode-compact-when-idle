import { Plugin } from "@opencode/plugin"
import { isWaitingAfterFailedCompaction, measureCurrentPrompt, repliesSinceCompaction, type SessionMessages } from "./context-usage.js"
import { collectNotes, createNotes, findCompactInstructions, markFinished, renderNotes, type SessionNotes } from "./session-notes.js"

/** About half of a 262144 token window, so everyday work stays fast. Override with the `thresholdTokens` plugin option. */
const DEFAULT_THRESHOLD_TOKENS = 128_000

/** A compaction that is needed again after this few replies did not help. */
const QUICK_REFILL_REPLIES = 3
/** After this many of them in a row the plugin stops asking. OpenCode still compacts at its own limit. */
const MAX_QUICK_REFILLS = 3

/**
 * OpenCode writes one summary per compaction and carries it forward itself. These rules make that summary hold what a
 * separate checkpoint would, without a second model request.
 */
const SUMMARY_RULES = `Additional rules for this summary:
- At most 80 lines. Write every fact once and never repeat a line. Do not copy code or logs.
- Write only what appears in the conversation. If something is unclear, write "(unknown)". Never infer.
- Keep the user's latest request word for word under Requirements.
- Decisions: one line each, with the reason. Keep every decision and rule from the user with its exact values, including old ones from an existing checkpoint, until the user changes it.
- If the user corrected something, keep only the new value and mark it "(corrected)".
- Under Important Context keep open questions, exact error messages and the last commands that were run, with their outcome.
- Mark a technical claim that was not checked in this conversation with "(unverified)".`

interface LooseMessage {
  readonly content: unknown
}

function textOf(message: LooseMessage): string {
  if (!Array.isArray(message.content)) return String(message.content ?? "")
  return message.content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("\n")
}

/** The newest compaction that has replaced the conversation. A running one does not count yet. */
function lastCompletedCompactionID(messages: SessionMessages): string | undefined {
  return messages.findLast((message) => message.type === "compaction" && message.status === "completed")?.id
}

export default Plugin.define({
  id: "compact-when-idle",
  async setup(ctx) {
    const projectDirectory = String(ctx.location.directory)
    const thresholdTokens = Number(ctx.options.thresholdTokens ?? DEFAULT_THRESHOLD_TOKENS)
    // One request per measured reply, so a slow compaction cannot be requested twice.
    const lastRequestedFor = new Map<string, string>()
    const quickRefills = new Map<string, number>()
    const notesBySession = new Map<string, SessionNotes>()
    const restoredBySession = new Map<string, { readonly compactionID: string; readonly text: string }>()

    type SessionID = Parameters<typeof ctx.session.context>[0]["sessionID"]
    // Compaction and generate requests extend the primary request, so one type covers all three.
    type ModelRequest = Parameters<Parameters<typeof ctx.session.hook<"context">>[1]>[0]

    /** Asks for a compaction when the last reply was over the threshold. */
    async function requestCompactionWhenOverThreshold(
      sessionID: SessionID,
      messages: SessionMessages,
      delivery?: "steer" | "queue",
    ): Promise<void> {
      const measurement = measureCurrentPrompt(messages)
      if (!measurement || measurement.promptTokens < thresholdTokens) return
      if (isWaitingAfterFailedCompaction(messages)) return
      if (lastRequestedFor.get(sessionID) === measurement.messageID) return

      lastRequestedFor.set(sessionID, measurement.messageID)
      const refills = repliesSinceCompaction(messages) <= QUICK_REFILL_REPLIES ? (quickRefills.get(sessionID) ?? 0) + 1 : 0
      quickRefills.set(sessionID, refills)
      if (refills > MAX_QUICK_REFILLS) {
        console.warn("compact-when-idle: the context fills up again right after each compaction, not asking again")
        return
      }
      console.info(`compact-when-idle: last prompt had ${measurement.promptTokens} tokens (threshold ${thresholdTokens}), requesting compaction`)
      await ctx.session.compact(delivery ? { sessionID, delivery } : { sessionID })
    }

    /** Runs before every request: a compaction hides messages that no later hook gets to see. */
    function remember(sessionID: string, messages: SessionMessages): SessionNotes {
      const notes = notesBySession.get(sessionID) ?? createNotes()
      collectNotes(notes, messages)
      notesBySession.set(sessionID, notes)
      return notes
    }

    /**
     * Puts the user's messages, the files used last, the Git status and loaded skills right in front of the summary. Behind it they could follow the
     * user's newest message, which can be part of the summary. The text is built once per compaction and then stays the
     * same, because a local server reuses its prompt cache only for an identical start.
     */
    async function restoreAfterCompaction(request: ModelRequest, messages: SessionMessages): Promise<void> {
      const compactionID = lastCompletedCompactionID(messages)
      const summaryIndex = request.messages.findLastIndex((message) => textOf(message).startsWith("<conversation-checkpoint>"))
      if (!compactionID || summaryIndex < 0) return

      let restored = restoredBySession.get(request.sessionID)
      if (restored?.compactionID !== compactionID) {
        const visible = request.messages.map(textOf).join("\n")
        const standalone = request.messages.slice(summaryIndex + 1).map(textOf).join("\n")
        const notes = notesBySession.get(request.sessionID) ?? createNotes()
        restored = { compactionID, text: await renderNotes(notes, projectDirectory, visible, standalone) }
        restoredBySession.set(request.sessionID, restored)
      }
      if (!restored.text) return
      // OpenCode rebuilds a request message from its plain fields only when `metadata` is set, so it must be present.
      request.messages.splice(summaryIndex, 0, { role: "user", content: [{ type: "text", text: restored.text }], metadata: {} })
    }

    // Fires only when the session finishes and waits for input. A long tool-calling run never gets there.
    const idleHook = await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      const messages = await ctx.session.context({ sessionID })
      markFinished(remember(sessionID, messages))
      await requestCompactionWhenOverThreshold(sessionID, messages)
    })

    const compactionHook = await ctx.session.hook("compaction", async (request) => {
      try {
        const messages = await ctx.session.context({ sessionID: request.sessionID })
        remember(request.sessionID, messages)
        await restoreAfterCompaction(request, messages)
      } catch (error) {
        console.error("compact-when-idle: could not collect files and skills", error)
      }

      const instructions = findCompactInstructions(request.system.map((part) => part.text).join("\n"))
      const rules = instructions ? `${SUMMARY_RULES}\n\nThe user also asks for this in every summary:\n${instructions}` : SUMMARY_RULES
      // Rules go after the conversation, so the local server can still reuse its prompt cache for everything before.
      request.messages.push({ role: "system", content: [{ type: "text", text: rules }], metadata: {} })
    })

    // Runs for requests on the side, such as /btw. They share the prompt cache of the session.
    const generateHook = await ctx.session.hook("generate", async (request) => {
      try {
        await restoreAfterCompaction(request, await ctx.session.context({ sessionID: request.sessionID }))
      } catch (error) {
        console.error("compact-when-idle: could not restore files and skills", error)
      }
    })

    // Runs before every model call of the agent loop, so it catches long tool runs that never reach the idle hook.
    const contextHook = await ctx.session.hook("context", async (request) => {
      const { sessionID } = request
      try {
        const messages = await ctx.session.context({ sessionID })
        remember(sessionID, messages)
        // Not awaited: the compaction request belongs to the run this hook is part of, so waiting could deadlock.
        // "steer" delivers it at the next step of the running session instead of after it has gone idle.
        requestCompactionWhenOverThreshold(sessionID, messages, "steer").catch((error) => {
          console.error("compact-when-idle: compaction request failed", error)
        })
        await restoreAfterCompaction(request, messages)
      } catch (error) {
        console.error("compact-when-idle: could not prepare the request", error)
      }
    })

    return async () => {
      await idleHook.dispose()
      await compactionHook.dispose()
      await generateHook.dispose()
      await contextHook.dispose()
    }
  },
})
