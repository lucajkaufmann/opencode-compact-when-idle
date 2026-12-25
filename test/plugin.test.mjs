import assert from "node:assert/strict"
import plugin from "../dist/index.js"

const hooks = {}
const compactions = []
let compact = async () => {}
let messages = []
const reply = (id, input, read = 0) => ({ type: "assistant", id, tokens: { input, output: 10, reasoning: 0, cache: { read, write: 0 } } })
const refuse = () => assert.fail("the plugin must not send model requests of its own")

const cleanup = await plugin.setup({
  options: {},
  location: { directory: "/project" },
  session: {
    hook: async (name, callback) => {
      hooks[name] = callback
      return { dispose: async () => { delete hooks[name] } }
    },
    context: async () => messages,
    compact: (input) => { compactions.push(input); return compact() },
    generate: refuse,
  },
  experimental: { generate: { text: refuse } },
})
const idle = () => hooks["experimental.idle"]({ sessionID: "s1", background: [] })
const step = async (sessionID = "s1") => {
  const event = { sessionID, system: [{ type: "text", text: "base" }], messages: [] }
  await hooks.context(event)
  assert.equal(event.system.length, 1, "the system prompt stays unchanged, so the prompt cache stays valid")
}

// Below the threshold nothing happens. Above it, one reply triggers one compaction, whichever hook sees it first.
messages = [{ type: "user", id: "u1", text: "Hi" }, reply("a1", 50_000)]
await idle()
await step()
assert.equal(compactions.length, 0)
messages = [...messages, reply("a2", 20_000, 115_000)]
await step()
await idle()
await step()
assert.deepEqual(compactions, [{ sessionID: "s1", delivery: "steer" }])

// Replies from before a compaction do not count.
messages = [...messages, { type: "compaction", id: "c1", status: "completed" }]
await idle()
assert.equal(compactions.length, 1)

// After a failed compaction the plugin waits ten replies before it asks again.
messages = [{ type: "compaction", id: "c2", status: "failed" }]
for (let index = 1; index <= 9; index++) {
  messages = [...messages, reply(`f${index}`, 140_000)]
  await idle()
}
assert.equal(compactions.length, 1)
messages = [...messages, reply("f10", 140_000)]
await idle()
assert.equal(compactions.length, 2)

// When the context is full again right after each compaction, the plugin gives up after three attempts.
messages = []
const attempts = compactions.length
for (let index = 1; index <= 6; index++) {
  messages = [{ type: "compaction", id: `q${index}`, status: "completed" }, reply(`q${index}r`, 140_000)]
  const originalWarn = console.warn
  console.warn = () => {}
  await idle()
  console.warn = originalWarn
}
assert.equal(compactions.length - attempts, 3)
messages = Array.from({ length: 10 }, (_, index) => reply(`n${index}`, 140_000))
await idle()
assert.equal(compactions.length - attempts, 4, "normal use resets the counter")

// The context hook neither waits for the compaction nor fails with it.
compact = () => new Promise(() => {})
messages = [...messages, reply("f11", 140_000)]
const outcome = await Promise.race([step().then(() => "returned"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 500))])
assert.equal(outcome, "returned")
compact = async () => { throw new Error("refused") }
messages = [...messages, reply("f12", 140_000)]
const originalError = console.error
console.error = () => {}
await step()
await new Promise((resolve) => setImmediate(resolve))
console.error = originalError

// The compaction hook only appends rules after the conversation.
const request = { sessionID: "s1", system: [{ type: "text", text: "base" }], messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] }
await hooks.compaction(request)
assert.equal(request.system.length, 1)
assert.equal(request.messages.length, 2)
assert.match(request.messages[1].content[0].text, /Additional rules for this summary/)
assert.equal(request.result, undefined, "OpenCode writes the summary itself")

await cleanup()
assert.equal(Object.keys(hooks).length, 0)
