import { Plugin } from "@opencode/plugin"
import {
  buildCheckpointPrompt,
  buildInSessionCheckpointPrompt,
  cleanCheckpointReply,
  DEFAULT_MAX_AGE_HOURS,
  isUsableCheckpoint,
  readCheckpoint,
  writeCheckpoint,
} from "./checkpoint.js"
import { CheckpointSnapshots, lastCompletedCompactionID } from "./checkpoint-snapshots.js"
import { isWaitingAfterFailedCompaction, measureCurrentPrompt, type SessionMessages } from "./context-usage.js"
import { renderTranscript } from "./transcript.js"

/** About half of a 262144 token window, so everyday work stays fast. Override with the `thresholdTokens` plugin option. */
const DEFAULT_THRESHOLD_TOKENS = 128_000
/** Roughly 70k tokens of newest conversation; the local model must also hold the prompt and the answer. */
const MAX_TRANSCRIPT_CHARS = 240_000

const SUMMARY_RULES = `Additional rules for this summary:
- Write only what appears in the conversation. If something is unclear, write "(unknown)". Never infer.
- Keep the user's latest request word for word under Requirements.
- Keep user corrections word for word, for example "not X, but Y".
- Under Important Context keep exact error messages and the last commands that were run, with their outcome.
- The session checkpoint in the system prompt is from the previous compaction. Where the conversation is newer, the conversation wins.`

/** The checkpoint lives outside the project, so it is injected into the system prompt instead of being read by path. */
function checkpointInjection(checkpoint: string): string {
  return `Session checkpoint (CHECKPOINT), the source of truth for the current state. It is reloaded after every compaction:\n\n${checkpoint}`
}

export default Plugin.define({
  id: "compact-when-idle",
  async setup(ctx) {
    const thresholdTokens = Number(ctx.options.thresholdTokens ?? DEFAULT_THRESHOLD_TOKENS)
    const maxAgeHours = Number(ctx.options.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS)
    const projectDirectory = String(ctx.location.directory)
    const checkpointOptions = { maxAgeHours }
    const snapshots = new CheckpointSnapshots((sessionID) => readCheckpoint(sessionID, checkpointOptions))
    // One request per measured reply, so a slow compaction cannot be requested twice.
    const lastRequestedFor = new Map<string, string>()

    type SessionID = Parameters<typeof ctx.session.context>[0]["sessionID"]
    // Compaction and generate requests extend the primary request, so one type covers all three for the injection.
    type ModelRequest = Parameters<Parameters<typeof ctx.session.hook<"context">>[1]>[0]
    type CompactionRequest = Parameters<Parameters<typeof ctx.session.hook<"compaction">>[1]>[0]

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
      console.info(`compact-when-idle: last prompt had ${measurement.promptTokens} tokens (threshold ${thresholdTokens}), requesting compaction`)
      await ctx.session.compact(delivery ? { sessionID, delivery } : { sessionID })
    }

    /**
     * Adds the session's checkpoint to the system prompt. Primary, compaction and generate requests get the same text at
     * the same place, so all of them share one cached prefix on the local server.
     */
    async function injectCheckpoint(request: ModelRequest, messages: SessionMessages): Promise<void> {
      const checkpoint = await snapshots.textFor(request.sessionID, lastCompletedCompactionID(messages))
      if (checkpoint.trim().length === 0) return
      request.system.push({ type: "text", text: checkpointInjection(checkpoint) })
    }

    /** Asks the session itself, so the request continues the cached conversation instead of prefilling a transcript. */
    async function generateCheckpointInSession(sessionID: SessionID, previousCheckpoint: string): Promise<string> {
      const reply = await ctx.session.generate({ sessionID, prompt: buildInSessionCheckpointPrompt(previousCheckpoint) })
      console.info(`compact-when-idle: checkpoint request reused ${reply.tokens.cache.read} cached prompt tokens`)
      return cleanCheckpointReply(reply.text)
    }

    async function generateCheckpointFromTranscript(request: CompactionRequest, previousCheckpoint: string): Promise<string> {
      const transcript = renderTranscript(request.messages, MAX_TRANSCRIPT_CHARS)
      const { text } = await ctx.experimental.generate.text({
        prompt: buildCheckpointPrompt(previousCheckpoint, transcript),
        model: { providerID: request.model.providerID, id: request.model.id },
      })
      return cleanCheckpointReply(text)
    }

    // Fires only when the session finishes and waits for input. A long tool-calling run never gets there.
    const idleHook = await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      await requestCompactionWhenOverThreshold(sessionID, await ctx.session.context({ sessionID }))
    })

    const compactionHook = await ctx.session.hook("compaction", async (request) => {
      // Rules go after the conversation: in the system prompt they would end the shared prefix right before it.
      // OpenCode rebuilds a request message from its plain fields only when `metadata` is set, so it must be present.
      request.messages.push({ role: "system", content: [{ type: "text", text: SUMMARY_RULES }], metadata: {} })

      // A failed checkpoint must never block the compaction itself.
      try {
        await injectCheckpoint(request, await ctx.session.context({ sessionID: request.sessionID }))

        const previousCheckpoint = await readCheckpoint(request.sessionID, checkpointOptions)
        let checkpoint = await generateCheckpointInSession(request.sessionID, previousCheckpoint).catch((error) => {
          console.error("compact-when-idle: in-session checkpoint request failed, using a transcript", error)
          return ""
        })
        if (!isUsableCheckpoint(checkpoint)) checkpoint = await generateCheckpointFromTranscript(request, previousCheckpoint)
        if (isUsableCheckpoint(checkpoint)) await writeCheckpoint(projectDirectory, request.sessionID, checkpoint, checkpointOptions)
      } catch (error) {
        console.error("compact-when-idle: checkpoint update failed", error)
      }
    })

    // Runs for requests the session makes on the side (OpenCode's /btw, keep-alive, this plugin's checkpoint request).
    const generateHook = await ctx.session.hook("generate", async (request) => {
      try {
        await injectCheckpoint(request, await ctx.session.context({ sessionID: request.sessionID }))
      } catch (error) {
        console.error("compact-when-idle: checkpoint injection failed", error)
      }
    })

    // The `context` hook runs before every model call of the agent loop, including after a compaction. It adds the
    // checkpoint to the system prompt and checks the size of the previous reply, which catches long tool runs that
    // never reach the idle hook.
    const contextHook = await ctx.session.hook("context", async (event) => {
      try {
        const messages = await ctx.session.context({ sessionID: event.sessionID })
        // Not awaited: the compaction request belongs to the run this hook is part of, so waiting could deadlock.
        // "steer" delivers it at the next step of the running session instead of after it has gone idle.
        requestCompactionWhenOverThreshold(event.sessionID, messages, "steer").catch((error) => {
          console.error("compact-when-idle: compaction request failed", error)
        })
        await injectCheckpoint(event, messages)
      } catch (error) {
        console.error("compact-when-idle: checkpoint injection failed", error)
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
