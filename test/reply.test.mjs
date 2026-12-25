import assert from "node:assert/strict"
import { cleanCheckpointReply, isUsableCheckpoint } from "../dist/checkpoint.js"
import { isWaitingAfterFailedCompaction } from "../dist/context-usage.js"

const checkpoint = "# CHECKPOINT\nUpdated: now\n## Goal\nShip it\n## Decisions\n## Open\n## Done\n## Now\n## Next step\n1. Test\n## Files"

// Local models wrap the file in different ways; all of these must yield the plain checkpoint.
for (const reply of [
  checkpoint,
  `<think>hmm</think>\n\n${checkpoint}`,
  `hmm</think>\n${checkpoint}`,
  `\`\`\`markdown\n${checkpoint}\n\`\`\``,
]) {
  assert.equal(cleanCheckpointReply(reply), checkpoint)
}

assert.equal(isUsableCheckpoint(checkpoint), true)
assert.equal(isUsableCheckpoint(checkpoint.slice(0, 60)), false, "a cut-off reply is rejected")
assert.equal(isUsableCheckpoint(`Sure!\n${checkpoint}`), false, "text around the file is rejected")

// A failed compaction is retried after ten replies, not at every step.
const failed = { type: "compaction", id: "c1", status: "failed" }
const replies = (count) => Array.from({ length: count }, (_, index) => ({ type: "assistant", id: `a${index}` }))
assert.equal(isWaitingAfterFailedCompaction([failed, ...replies(9)]), true)
assert.equal(isWaitingAfterFailedCompaction([failed, ...replies(10)]), false)
assert.equal(isWaitingAfterFailedCompaction([{ ...failed, status: "completed" }, ...replies(1)]), false)
assert.equal(isWaitingAfterFailedCompaction(replies(3)), false)
