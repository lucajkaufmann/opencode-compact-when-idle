import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The local server reuses its KV cache only for an identical token prefix. Everything the plugin adds in front of the
// conversation must therefore stay byte-identical until a compaction replaces the conversation anyway.

const homeDir = await mkdtemp(join(tmpdir(), "cpw-home-"))
process.env.HOME = homeDir

const plugin = (await import("../dist/index.js")).default
const { writeCheckpoint } = await import("../dist/checkpoint.js")

const projectDir = await mkdtemp(join(tmpdir(), "cpw-proj-"))
const model = { providerID: "omlx", id: "Qwen4-35B-A3B-oQ4e-mtp" }
const hooks = {}
const calls = { sessionGenerate: [], statelessGenerate: [] }
let sessionMessages = [{ type: "user", id: "u1" }]
let sessionGenerate = async (input) => {
  calls.sessionGenerate.push(input)
  return { text: "# CHECKPOINT\nUpdated: now\n## Goal\nGoal: from the session\n## Decisions\n## Open\n## Done\n## Now\n## Next step\n## Files", tokens: { cache: { read: 120000, write: 0 } } }
}

const ctx = {
  options: {},
  location: { directory: projectDir },
  session: {
    hook: async (name, callback) => {
      hooks[name] = callback
      return { dispose: async () => { delete hooks[name] } }
    },
    context: async () => sessionMessages,
    compact: async () => {},
    generate: (input) => sessionGenerate(input),
  },
  experimental: {
    generate: {
      text: async (input) => {
        calls.statelessGenerate.push(input)
        return { text: "# CHECKPOINT\nUpdated: now\n## Goal\nGoal: from the transcript\n## Decisions\n## Open\n## Done\n## Now\n## Next step\n## Files" }
      },
    },
  },
}

const cleanup = await plugin.setup(ctx)
const request = (overrides = {}) => ({
  sessionID: "s1", model, system: [{ type: "text", text: "base system" }], options: {}, agent: "build", tools: {},
  messages: [{ role: "user", content: [{ type: "text", text: "Build the hotkey" }] }],
  ...overrides,
})
const systemText = (event) => event.system.map((part) => part.text).join("\n")

await writeCheckpoint(projectDir, "s1", "# CHECKPOINT\nGoal: first version")

// 1) the injected checkpoint is frozen while the conversation has not been compacted
const first = request()
await hooks.context(first)
assert.match(systemText(first), /first version/)

await writeCheckpoint(projectDir, "s1", "# CHECKPOINT\nGoal: second version")
const second = request()
await hooks.context(second)
assert.equal(systemText(second), systemText(first), "a rewritten file does not change the prompt of the running conversation")

// 2) a compaction that is still running does not swap the checkpoint either
sessionMessages = [...sessionMessages, { type: "compaction", id: "c1", status: "running" }]
const whileCompacting = request()
await hooks.context(whileCompacting)
assert.equal(systemText(whileCompacting), systemText(first), "no swap while the old history is still sent")

// 3) compaction and generate requests carry exactly the same system prompt as the primary request
const compaction = request()
await hooks.compaction(compaction)
assert.deepEqual(compaction.system, first.system, "compaction request shares the primary prefix")
const lastMessage = compaction.messages.at(-1)
assert.equal(lastMessage.role, "system", "summary rules follow the conversation instead of preceding it")
assert.match(lastMessage.content[0].text, /summary/i)

const generate = request()
await hooks.generate(generate)
assert.deepEqual(generate.system, first.system, "session generate requests share the primary prefix")

// 4) the checkpoint is written from inside the session, so the request reuses the cached conversation
assert.equal(calls.sessionGenerate.length, 1)
assert.equal(calls.sessionGenerate[0].sessionID, "s1")
assert.match(calls.sessionGenerate[0].prompt, /CHECKPOINT/)
assert.equal(calls.statelessGenerate.length, 0, "no separate transcript request when the session request works")

// 5) once the compaction has completed, the new checkpoint goes out together with the new history
sessionMessages = [{ type: "user", id: "u1" }, { type: "compaction", id: "c1", status: "completed" }]
const afterCompaction = request()
await hooks.context(afterCompaction)
assert.match(systemText(afterCompaction), /from the session/)
assert.equal(afterCompaction.system.length, 2, "checkpoint injected once")

// 6) when the in-session request fails, the checkpoint still gets written from a transcript
sessionGenerate = async () => { throw new Error("session busy") }
const originalError = console.error
console.error = () => {}
const fallback = request()
await hooks.compaction(fallback)
console.error = originalError
assert.equal(calls.statelessGenerate.length, 1, "falls back to the stateless request")
assert.match(calls.statelessGenerate[0].prompt, /Build the hotkey/, "fallback sees the conversation as a transcript")

await cleanup()
