import type { SessionMessages } from "./context-usage.js"

/** Stands for "no compaction has completed yet" in a session. */
const BEFORE_FIRST_COMPACTION = ""

/**
 * The newest compaction that has replaced the conversation. A running compaction does not count: until it completes,
 * requests still carry the old history.
 */
export function lastCompletedCompactionID(messages: SessionMessages): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type === "compaction" && message.status === "completed") return message.id
  }
  return BEFORE_FIRST_COMPACTION
}

interface Snapshot {
  readonly compactionID: string
  readonly text: string
}

/**
 * The checkpoint text each session sends to the model, frozen between compactions.
 *
 * The checkpoint sits in the system prompt, in front of the conversation. The local server reuses its KV cache only
 * for an identical prefix, so a checkpoint rewritten while the session keeps running (background compaction) would
 * force a full re-prefill of the conversation. The text is therefore reloaded only when a compaction has completed,
 * which is when the conversation behind it changes anyway.
 */
export class CheckpointSnapshots {
  private readonly bySession = new Map<string, Snapshot>()

  constructor(private readonly loadCheckpoint: (sessionID: string) => Promise<string>) {}

  async textFor(sessionID: string, compactionID: string): Promise<string> {
    const snapshot = this.bySession.get(sessionID)
    if (snapshot?.compactionID === compactionID) return snapshot.text

    const text = await this.loadCheckpoint(sessionID)
    this.bySession.set(sessionID, { compactionID, text })
    return text
  }
}
