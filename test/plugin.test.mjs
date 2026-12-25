import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate the real checkpoint store: os.homedir() follows $HOME, so the plugin writes into this temp home.
const homeDir = await mkdtemp(join(tmpdir(), "cpw-home-"))
process.env.HOME = homeDir

const plugin = (await import("../dist/index.js")).default
const { checkpointPath, sessionCheckpointPath, writeCheckpoint, readCheckpoint } = await import("../dist/checkpoint.js")

const projectDir = await mkdtemp(join(tmpdir(), "cpw-proj-"))
const external = checkpointPath(projectDir) // project-level archive copy, HOME-based default location
const sessionFile = sessionCheckpointPath("s1")

const hooks = {}
const calls = { compact: 0, compactInputs: [], generate: [] }
let compactBehavior = async () => {}
let nextReply = "# CHECKPOINT\nUpdated: now\n## Goal\nGoal: new\n## Decisions\n- CGEventTap, because NSEvent does not tell left from right\n## Open\n## Done\n## Now\n## Next step\n## Files"
let messages = [
  { type: "user", id: "u1" },
  { type: "assistant", id: "a1", tokens: { input: 50000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } },
]
const ctx = {
  options: { maxAgeHours: 72 },
  location: { directory: projectDir },
  session: {
    hook: async (name, cb) => { hooks[name] = cb; return { dispose: async () => { delete hooks[name] } } },
    context: async () => messages,
    compact: (input) => { calls.compact++; calls.compactInputs.push(input); return compactBehavior() },
  },
  experimental: { generate: { text: async (input) => { calls.generate.push(input); return { text: nextReply } } } },
}

const cleanup = await plugin.setup(ctx)
assert.ok(hooks["experimental.idle"] && hooks.compaction && hooks.context, "idle, compaction and context hooks registered")

// 1) below threshold: no compaction
await hooks["experimental.idle"]({ sessionID: "s1", background: [] })
assert.equal(calls.compact, 0)

// 2) above threshold (default 128000): compacts once, not twice for the same reply
messages = [...messages, { type: "assistant", id: "a2", tokens: { input: 130000, output: 10, reasoning: 0, cache: { read: 9000, write: 0 } } }]
await hooks["experimental.idle"]({ sessionID: "s1", background: [] })
await hooks["experimental.idle"]({ sessionID: "s1", background: [] })
assert.equal(calls.compact, 1)

// 3) replies from before a compaction are ignored
messages = [...messages, { type: "compaction", id: "c1" }]
await hooks["experimental.idle"]({ sessionID: "s1", background: [] })
assert.equal(calls.compact, 1)

// 4) compaction writes the EXTERNAL checkpoint, keeps .prev, adds summary rules, never touches the project dir
await writeCheckpoint(projectDir, "s1", "# CHECKPOINT\nGoal: old\n")
const request = {
  sessionID: "s1", model: { providerID: "omlx", id: "Qwen3.6-35B-A3B-oQ4e-mtp" }, system: [],
  messages: [
    { role: "user", content: [{ type: "text", text: "Build the hotkey" }] },
    { role: "assistant", content: [{ type: "tool-call", name: "read", input: { path: "a.swift" } }] },
    { role: "tool", content: [{ type: "tool-result", result: "x".repeat(10000) }] },
  ],
}
await hooks.compaction(request)
assert.match(request.messages.at(-1).content[0].text, /Additional rules for this summary/, "summary rules appended after the conversation")
assert.match(request.system[0].text, /Goal: old/, "compaction request carries the same frozen checkpoint as the primary request")
assert.match(await readCheckpoint("s1"), /CGEventTap/, "checkpoint written to the external store, keyed by session")
assert.match(await readFile(`${sessionFile}.prev`, "utf8"), /Goal: old/, "previous fresh version kept as .prev")
assert.equal(calls.generate[0].model.id, "Qwen3.6-35B-A3B-oQ4e-mtp")
assert.ok(calls.generate[0].prompt.includes("Build the hotkey") && calls.generate[0].prompt.includes("cut"), "transcript rendered and clipped")
assert.ok(calls.generate[0].prompt.length < 20000, "tool output clipped")
assert.equal((await readdir(projectDir)).includes("CHECKPOINT.md"), false, "no CHECKPOINT.md written into the project dir")

// 5) the context hook injects the checkpoint into the system prompt (reaches the model after compaction)
messages = messages.map((message) => (message.id === "c1" ? { ...message, status: "completed" } : message))
const contextEvent = {
  sessionID: "s1", model: { providerID: "omlx", id: "Qwen3.6-35B-A3B-oQ4e-mtp" },
  system: [], messages: [], options: {}, agent: "build", tools: {},
}
await hooks.context(contextEvent)
assert.equal(contextEvent.system.length, 1, "checkpoint injected once")
assert.equal(contextEvent.system[0].type, "text")
assert.match(contextEvent.system[0].text, /CGEventTap/, "injected text carries the checkpoint")
assert.match(contextEvent.system[0].text, /CHECKPOINT/i, "injection is labelled as the checkpoint")

// 5b) the checkpoint belongs to the session that wrote it: another session in the same project gets nothing,
// so a fresh run never "resumes" the task of an older session. The project-level file is only an archive copy.
const freshSessionEvent = { ...contextEvent, sessionID: "fresh", system: [] }
await hooks.context(freshSessionEvent)
assert.equal(freshSessionEvent.system.length, 0, "a session that has not compacted gets no checkpoint")
assert.match(await readFile(external, "utf8"), /CGEventTap/, "project-level archive copy is written")

// 6) the context hook does nothing when there is no checkpoint; a deleted file only takes effect at the next
// completed compaction, because the prompt of a running conversation stays frozen
await rm(sessionFile)
messages = [...messages, { type: "compaction", id: "c2", status: "completed" }]
const emptyEvent = { ...contextEvent, system: [] }
await hooks.context(emptyEvent)
assert.equal(emptyEvent.system.length, 0, "no injection without a checkpoint")

// 6b) the context hook is the mid-run trigger: it requests a compaction as soon as the last reply was over the
// threshold, with delivery "steer" so it reaches the running session at its next step instead of waiting for idle
calls.compact = 0
calls.compactInputs.length = 0
const busyEvent = () => ({ ...contextEvent, sessionID: "s2", system: [] })
messages = [
  { type: "user", id: "u1" },
  { type: "assistant", id: "b1", tokens: { input: 60000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } },
]
await hooks.context(busyEvent())
assert.equal(calls.compact, 0, "context hook: below threshold does not compact")

messages = [...messages, { type: "assistant", id: "b2", tokens: { input: 20000, output: 10, reasoning: 0, cache: { read: 115000, write: 0 } } }]
await hooks.context(busyEvent())
assert.equal(calls.compact, 1, "context hook: above threshold compacts once")
assert.deepEqual(calls.compactInputs[0], { sessionID: "s2", delivery: "steer" }, "compaction is steered into the running session")
await hooks.context(busyEvent())
await hooks["experimental.idle"]({ sessionID: "s2", background: [] })
assert.equal(calls.compact, 1, "same reply is never requested twice, neither by the context nor the idle hook")

// a new reply that is still over the threshold (compaction not applied yet) may request again
messages = [...messages, { type: "assistant", id: "b3", tokens: { input: 20000, output: 10, reasoning: 0, cache: { read: 116000, write: 0 } } }]
await hooks.context(busyEvent())
assert.equal(calls.compact, 2, "a newer over-threshold reply requests again")

// 6c) the context hook must not wait for the compaction (it would wait for the very run it is part of)
// and a failing compaction request must not break the agent loop
messages = [...messages, { type: "assistant", id: "b4", tokens: { input: 20000, output: 10, reasoning: 0, cache: { read: 117000, write: 0 } } }]
compactBehavior = () => new Promise(() => {})
const stuck = await Promise.race([hooks.context(busyEvent()).then(() => "returned"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 500))])
assert.equal(stuck, "returned", "context hook returns while the compaction request is still pending")

messages = [...messages, { type: "assistant", id: "b5", tokens: { input: 20000, output: 10, reasoning: 0, cache: { read: 118000, write: 0 } } }]
compactBehavior = async () => { throw new Error("compaction refused") }
const origError3 = console.error; console.error = () => {}
const failingEvent = busyEvent()
await hooks.context(failingEvent)
await new Promise((resolve) => setImmediate(resolve))
console.error = origError3
assert.equal(failingEvent.system.length, 0, "no checkpoint, so nothing injected, and no throw")
compactBehavior = async () => {}

// 7) generation failure never blocks compaction
ctx.experimental.generate.text = async () => { throw new Error("oMLX down") }
const origError = console.error; console.error = () => {}
const failRequest = { ...request, system: [], messages: [...request.messages] }
await hooks.compaction(failRequest)
console.error = origError
assert.match(failRequest.messages.at(-1).content[0].text, /Additional rules/, "summary rules still added despite the failure")

// 8) a write failure never blocks compaction: make the checkpoints folder a file so mkdir throws
await rm(external, { force: true })
await rm(join(homeDir, ".local", "share", "opencode", "checkpoints"), { recursive: true, force: true })
await writeFile(join(homeDir, ".local", "share", "opencode", "checkpoints"), "not a directory")
ctx.experimental.generate.text = async () => ({ text: nextReply })
const origError2 = console.error; console.error = () => {}
const writeFailRequest = { ...request, system: [], messages: [...request.messages] }
await hooks.compaction(writeFailRequest)
console.error = origError2
assert.match(writeFailRequest.messages.at(-1).content[0].text, /Additional rules/, "compaction survives a checkpoint write failure")

await cleanup()
assert.equal(Object.keys(hooks).length, 0, "all hooks disposed")
console.log("ALL TESTS PASSED")