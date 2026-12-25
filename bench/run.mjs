// Measures how well a model continues after its context was compacted, with and without the plugin.
// Usage: OMLX_API_KEY=... node bench/run.mjs --model NAME [--level easy|hard|coding] [--runs 5] [--effort low] [--previous DIR] [--only VARIANT] [--url http://127.0.0.1:8000/v1]
import { spawn } from "node:child_process"
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { createCodingScenario } from "./coding.mjs"
import { createHardScenario, createScenario, grade } from "./scenario.mjs"

const { values: options } = parseArgs({
  options: {
    model: { type: "string" },
    level: { type: "string", default: "easy" },
    runs: { type: "string", default: "5" },
    effort: { type: "string", default: "low" },
    url: { type: "string", default: "http://127.0.0.1:8000/v1" },
    // Another checkout of the plugin, to compare two versions of it.
    previous: { type: "string" },
    // Run a single variant, for example "plugin" after a change that cannot affect the others.
    only: { type: "string" },
    out: { type: "string", default: "bench/results.json" },
  },
})
if (!options.model) throw new Error("--model is required")
const create = { easy: createScenario, hard: createHardScenario, coding: createCodingScenario }[options.level]
if (!create) throw new Error("--level must be easy, hard or coding")

const repository = dirname(dirname(fileURLToPath(import.meta.url)))
const TURN_TIMEOUT_MS = 10 * 60_000

function parseMessages(body) {
  try {
    return JSON.parse(body.toString()).messages ?? []
  } catch {
    return []
  }
}

/** Sits between OpenCode and the model server: adds the API key and counts what is sent. */
async function startProxy() {
  const stats = { requests: 0, compactions: 0, checkpoints: 0, reads: 0 }
  const seen = new Set()
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    stats.requests++
    // Only the newest message says what is asked for. Earlier summaries can be anywhere in the history.
    const messages = parseMessages(body)
    const newest = JSON.stringify(messages.at(-1)?.content ?? "")
    for (const call of messages.flatMap((message) => message.tool_calls ?? [])) {
      if (call.function.name === "read" && !seen.has(call.id)) stats.reads++
      seen.add(call.id)
    }
    if (newest.includes("CHECKPOINT.md, the short state file")) stats.checkpoints++
    else if (newest.includes("<template>") && newest.includes("## Work State")) stats.compactions++
    // OpenCode cancels requests it no longer needs. Without this, the model would keep working on them.
    const cancel = new AbortController()
    response.on("close", () => cancel.abort())
    try {
      const upstream = await fetch(options.url + request.url.replace(/^\/v1/, ""), {
        method: request.method,
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OMLX_API_KEY ?? ""}` },
        body: body.length > 0 ? body : undefined,
        signal: cancel.signal,
      })
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" })
      for await (const chunk of upstream.body ?? []) response.write(chunk)
      response.end()
    } catch (error) {
      response.destroy(error)
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { stats, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() }
}

/** Both variants use the same small context window, so every session is compacted several times. */
function createConfig(proxyURL, scenario) {
  const model = {
    modelID: options.model,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 40_000, input: 32_000, output: 8_000 },
    body: { chat_template_kwargs: { reasoning_effort: options.effort } },
  }
  return {
    model: "bench/model",
    providers: {
      bench: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: proxyURL, apiKey: "set-by-the-proxy" },
        models: { model },
      },
    },
    // Questions are answered without tools, so only from the context. For code the model may use files of the project.
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...(scenario.files ? ["read", "edit", "glob", "grep"] : []).map((action) => ({ action, resource: "*", effect: "allow" })),
    ],
    compaction: { auto: true, keep: { tokens: 2_000 }, buffer: "20%" },
  }
}

function start(home, args) {
  return spawn("opencode", args, {
    cwd: join(home, "project"),
    env: {
      ...process.env,
      OMLX_API_KEY: "",
      OPENCODE_PASSWORD: "bench",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CACHE_HOME: join(home, ".cache"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
}

/** One server for the whole session, as in normal use. OpenCode prepares summaries in the background between messages. */
async function startServer(home) {
  const child = start(home, ["serve", "--hostname", "127.0.0.1", "--port", "0"])
  const url = await new Promise((resolve, reject) => {
    let output = ""
    const read = (chunk) => {
      output += chunk
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output)
      if (match) resolve(match[0])
    }
    child.stdout.on("data", read)
    child.stderr.on("data", read)
    child.on("error", reject)
    child.on("close", (code) => reject(new Error(`opencode serve exited with ${code}: ${output.slice(-500)}`)))
  })
  const closed = new Promise((resolve) => child.on("close", resolve))
  return { url, close: () => (child.kill(), closed) }
}

function send(home, server, session, message) {
  return new Promise((resolve, reject) => {
    const child = start(home, ["run", "--server", server.url, "--session", session, message])
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (errors += chunk))
    const timer = setTimeout(() => child.kill(), TURN_TIMEOUT_MS)
    child.on("error", reject)
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(output)
      else reject(new Error(`opencode exited with ${code}: ${errors.slice(-500)}`))
    })
  })
}

async function runSession(scenario, pluginDirectory, keepDirectory) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "compaction-bench-")))
  const proxy = await startProxy()
  let server
  try {
    const configDirectory = join(home, ".config/opencode")
    await mkdir(join(home, "project"), { recursive: true })
    await mkdir(configDirectory, { recursive: true })
    await writeFile(join(configDirectory, "opencode.json"), JSON.stringify(createConfig(proxy.url, scenario), null, 2))
    for (const [name, content] of Object.entries(scenario.files ?? {})) {
      await mkdir(dirname(join(home, "project", name)), { recursive: true })
      await writeFile(join(home, "project", name), content)
    }
    if (pluginDirectory) {
      const target = join(configDirectory, "plugins/compact-when-idle")
      for (const entry of ["src", "package.json"]) await cp(join(pluginDirectory, entry), join(target, entry), { recursive: true })
      await cp(join(repository, "node_modules"), join(target, "node_modules"), { recursive: true })
    }

    const session = `ses_bench${Date.now().toString(36)}`
    server = await startServer(home)
    const started = Date.now()
    let error
    try {
      for (const message of scenario.messages) await send(home, server, session, message)
    } catch (cause) {
      // A session that breaks off counts with what it got done, instead of ending the whole benchmark.
      if (!scenario.check) throw cause
      error = cause.message
    }
    const answer = scenario.quiz ? await send(home, server, session, scenario.quiz) : ""
    const seconds = Math.round((Date.now() - started) / 1000)
    const score = scenario.check ? await scenario.check(join(home, "project")) : grade(scenario, answer)
    if (scenario.files && keepDirectory) await cp(join(home, "project/src"), keepDirectory, { recursive: true })
    return { ...score, ...proxy.stats, seconds, failed: error ? 1 : 0, error, answer }
  } finally {
    await server?.close()
    proxy.close()
    await rm(home, { recursive: true, force: true })
  }
}

const variants = [
  { name: "opencode", label: "OpenCode only" },
  { name: "plugin", label: "With plugin", directory: repository },
  ...(options.previous ? [{ name: "previous", label: "Previous version", directory: options.previous }] : []),
].filter(({ name }) => !options.only || name === options.only)

const results = []
for (let seed = 1; seed <= Number(options.runs); seed++) {
  // Changing the order keeps a warm server cache from favouring one variant.
  const first = seed % variants.length
  for (const { name, directory } of [...variants.slice(first), ...variants.slice(0, first)]) {
    const result = await runSession(create(seed), directory, `${options.out}.code/${seed}-${name}`)
    results.push({ seed, variant: name, ...result })
    const { answer, missed, error, ...shown } = results.at(-1)
    console.log(JSON.stringify(shown))
    await writeFile(options.out, JSON.stringify({ model: options.model, level: options.level, effort: options.effort, results }, null, 2))
  }
}

console.log("\n| Variant | Correct | Broken-off runs | Requests per run | File reads per run | Time per run |")
console.log("| --- | --- | --- | --- | --- | --- |")
for (const { name, label } of variants) {
  const rows = results.filter((result) => result.variant === name)
  const sum = (key) => rows.reduce((total, row) => total + row[key], 0)
  const share = Math.round((sum("correct") / sum("total")) * 100)
  const mean = (key) => (sum(key) / rows.length).toFixed(1)
  console.log(
    `| ${label} | ${sum("correct")} of ${sum("total")} (${share}%) | ${sum("failed")} | ${mean("requests")} | ${mean("reads")} | ${Math.round(sum("seconds") / rows.length)} s |`,
  )
}
