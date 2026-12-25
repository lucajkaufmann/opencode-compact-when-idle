import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../dist/index.js"
import { collectNotes, createNotes, findCompactInstructions, markFinished, readGitStatus, renderNotes } from "../dist/session-notes.js"

const tool = (name, input, text = "done", status = "completed") => ({
  type: "tool", name, state: { status, input, content: [{ type: "text", text }] },
})
const work = [
  { type: "assistant", id: "a1", content: [
    ...["a", "b", "c", "d", "e", "f"].map((name) => tool("edit", { path: `src/${name}.ts` })),
    tool("edit", { path: "src/b.ts" }),
    tool("read", { path: "src/only-read.ts" }),
    tool("write", { path: "src/failed.ts" }, "", "error"),
    tool("patch", { patchText: "*** Begin Patch\n*** Update File: src/g.ts\n*** Delete File: src/gone.ts\n*** End Patch" }),
    tool("skill", { name: "deploy" }, "Run the deploy script twice."),
  ] },
]

// Files come back with their current content, newest first. Failed and deleted ones do not count.
const project = await mkdtemp(join(tmpdir(), "files-"))
await mkdir(join(project, "src"))
for (const name of ["a", "b", "g", "only-read"]) await writeFile(join(project, `src/${name}.ts`), `content of ${name}`)
await writeFile(join(project, "src/c.ts"), "x".repeat(9_000))
const notes = createNotes()
collectNotes(notes, work)
const text = await renderNotes(notes, project, "")
assert.deepEqual([...text.matchAll(/<file path="(.*?)"/g)].map((match) => match[1]), ["src/g.ts", "src/only-read.ts", "src/b.ts", "src/a.ts"])
assert.match(text, /content of g/)
assert.match(text, /- src\/c\.ts \(changed in this session\)/, "a long file is only listed")
assert.doesNotMatch(text, /failed\.ts|gone\.ts/)
assert.match(text, /<skill name="deploy">\nRun the deploy script twice\./)
assert.doesNotMatch(await renderNotes(notes, project, "Run the deploy script twice."), /<skill/, "a skill the model still sees is not repeated")
assert.equal(await renderNotes(createNotes(), project, ""), "")

// Of a long file, only the lines that were read last come back.
const long = createNotes()
await writeFile(join(project, "long.txt"), Array.from({ length: 5_000 }, (_, index) => `line ${index + 1}`).join("\n"))
collectNotes(long, [{ type: "assistant", id: "a", content: [tool("read", { path: "long.txt", offset: 100, limit: 3 })] }])
assert.match(await renderNotes(long, project, ""), /<file path="long\.txt" lines="100-102">\nline 100\nline 101\nline 102\n<\/file>/)

// User messages come back word for word: always the first, then the newest that fit.
const requests = createNotes()
const say = (id, words) => ({ type: "user", id, text: words })
collectNotes(requests, [say("1", "Build a shop"), ...Array.from({ length: 9 }, (_, index) => say(`m${index}`, `${index} `.repeat(800))), say("z", "Use cents, not euros")])
markFinished(requests)
const said = await renderNotes(requests, project, "")
assert.match(said, /- Build a shop\n\[\d messages omitted\]\n/)
assert.match(said, /- Use cents, not euros\n/)
assert.doesNotMatch(await renderNotes(requests, project, "[User]: Use cents, not euros"), /- Use cents/, "a message the model still sees is not repeated")

// A request that was interrupted by the compaction is marked as the current one, even when the summary cuts it off.
collectNotes(requests, [say("now", "Create src/stock.js")])
assert.match(await renderNotes(requests, project, ""), /Continue with exactly this[^\n]*\n<request>\nCreate src\/stock\.js\n<\/request>/)
assert.doesNotMatch(await renderNotes(requests, project, "Create src/stock.js", "Create src/stock.js"), /stock\.js/, "it is not repeated when it follows the summary")
markFinished(requests)
assert.match(await renderNotes(requests, project, ""), /^- Create src\/stock\.js$/m)

// Long skills are cut, and the newest ones win when not all fit.
const many = createNotes()
for (const name of ["old", "middle", "new"]) many.skills.set(name, name.repeat(20_000))
const skills = await renderNotes(many, project, "")
assert.ok(skills.includes('name="new"') && !skills.includes('name="old"') && skills.length < 45_000)

const agents = "# Rules\nBe short.\n## Compact Instructions\nKeep the API list.\n### Also\nKeep ports.\n## Style\nTabs."
assert.equal(findCompactInstructions(agents), "Keep the API list.\n### Also\nKeep ports.")
assert.equal(findCompactInstructions("# Rules"), "")

const repository = await mkdtemp(join(tmpdir(), "notes-"))
assert.equal(await readGitStatus(repository), "", "no repository, no status")
execFileSync("git", ["init", "-q"], { cwd: repository })
await writeFile(join(repository, "new.txt"), "x")
assert.match(await readGitStatus(repository), /\?\? new\.txt/)

// In a session: nothing before the compaction, then the same text in every request until the next compaction.
const hooks = {}
let messages = work
await plugin.setup({
  options: {}, location: { directory: repository },
  session: { hook: async (name, callback) => { hooks[name] = callback; return { dispose: async () => {} } }, context: async () => messages, compact: async () => {} },
})
const summary = { role: "user", content: [{ type: "text", text: "<conversation-checkpoint>\nsummary\n</conversation-checkpoint>" }] }
const request = (list) => ({ sessionID: "s", system: [{ type: "text", text: agents }], messages: [...list] })
const before = request([{ role: "user", content: [{ type: "text", text: "Hi" }] }])
await hooks.context(before)
assert.equal(before.messages.length, 1)
const compaction = request(before.messages)
await hooks.compaction(compaction)
assert.match(compaction.messages.at(-1).content[0].text, /Keep the API list\./)

messages = [{ type: "compaction", id: "c1", status: "completed" }]
const next = { role: "user", content: [{ type: "text", text: "Go on" }] }
const first = request([summary, next])
await hooks.context(first)
assert.match(first.messages[0].content[0].text, /src\/g\.ts[\s\S]*## /)
assert.deepEqual(first.messages.slice(1), [summary, next], "the user's message stays last")
await writeFile(join(repository, "later.txt"), "x")
for (const hook of ["context", "generate", "compaction"]) {
  const later = request([summary, next])
  await hooks[hook](later)
  assert.deepEqual(later.messages.slice(0, 3), first.messages, `${hook} requests start the same, so the prompt cache stays valid`)
}

// Work done while a summary is written in the background is in no compaction request, but it still comes back.
messages = [{ type: "compaction", id: "c1", status: "completed" }, { type: "user", id: "u9", text: "Name it Falcon" }]
await hooks.context(request([summary, next]))
messages = [{ type: "compaction", id: "c2", status: "completed" }]
const after = request([summary, next])
await hooks.context(after)
assert.match(after.messages[0].content[0].text, /Name it Falcon/)
