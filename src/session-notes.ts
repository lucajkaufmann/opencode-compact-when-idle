import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { SessionMessages } from "./context-usage.js"

/** Budgets in characters. The model has to read all of it again after every compaction, so they are small. */
const MAX_FILES = 12
const MAX_FILE_CHARS = 8_000
const MAX_TOTAL_FILE_CHARS = 32_000
const MAX_REQUEST_CHARS = 2_000
const MAX_TOTAL_REQUEST_CHARS = 8_000
const MAX_SKILL_CHARS = 20_000
const MAX_TOTAL_SKILL_CHARS = 40_000
const MAX_GIT_LINES = 20

interface UsedFile {
  readonly edited: boolean
  /** Lines the model read last, 1-based. Undefined for a whole file. */
  readonly range?: { readonly offset: number; readonly limit: number }
}

/** What a summary usually loses. Every map is ordered from oldest to newest. */
export interface SessionNotes {
  readonly requests: Map<string, string>
  readonly files: Map<string, UsedFile>
  readonly skills: Map<string, string>
  /** Id of the newest request the session has finished. */
  finishedRequest?: string
}

export const createNotes = (): SessionNotes => ({ requests: new Map(), files: new Map(), skills: new Map() })

function setNewest<Value>(map: Map<string, Value>, key: string, value: Value): void {
  map.delete(key)
  map.set(key, value)
}

function addFile(notes: SessionNotes, path: unknown, file: UsedFile): void {
  if (typeof path !== "string" || path.length === 0) return
  setNewest(notes.files, path, { ...file, edited: file.edited || notes.files.get(path)?.edited === true })
}

function addSkill(notes: SessionNotes, name: unknown, text: unknown): void {
  if (typeof name === "string" && typeof text === "string" && text.length > 0) setNewest(notes.skills, name, text)
}

function readRange(input: Record<string, unknown>): UsedFile["range"] {
  if (typeof input.offset !== "number" && typeof input.limit !== "number") return undefined
  return { offset: Math.max(1, Number(input.offset ?? 1)), limit: Number(input.limit ?? Number.POSITIVE_INFINITY) }
}

/** Paths of a patch that still exist after it: added files, updated files and move targets. */
function patchedPaths(input: Record<string, unknown>): string[] {
  const texts = Object.values(input).filter((value) => typeof value === "string")
  return texts.flatMap((text) => [...text.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map((match) => match[1] as string))
}

export function collectNotes(notes: SessionNotes, messages: SessionMessages): void {
  for (const message of messages) {
    if (message.type === "skill") addSkill(notes, message.name, message.text)
    if (message.type === "user") {
      if (message.text.trim()) notes.requests.set(message.id, message.text.trim())
      for (const skill of message.skills ?? []) addSkill(notes, skill.name, skill.text)
    }
    if (message.type !== "assistant") continue

    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      const input = part.state.input as Record<string, unknown>
      if (part.name === "read") addFile(notes, input.path, { edited: false, range: readRange(input) })
      if (part.name === "edit" || part.name === "write") addFile(notes, input.path, { edited: true, range: notes.files.get(String(input.path))?.range })
      if (part.name === "patch") for (const path of patchedPaths(input)) addFile(notes, path, { edited: true })
      if (part.name === "skill") {
        const text = part.state.content.map((item) => (item.type === "text" ? item.text : "")).join("\n")
        addSkill(notes, input.name ?? input.id ?? input.skill, text)
      }
    }
  }
}

/** Call this when the session waits for input. */
export function markFinished(notes: SessionNotes): void {
  notes.finishedRequest = [...notes.requests.keys()].at(-1)
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit / 2)}\n[... cut ...]\n${text.slice(-limit / 2)}`
}

/** The newest entries that fit, back in their original order. */
function takeNewest(entries: string[], limit: number): string[] {
  const taken: string[] = []
  let total = 0
  for (const entry of entries.toReversed()) {
    if (total + entry.length > limit) break
    total += entry.length
    taken.unshift(entry)
  }
  return taken
}

function requestInProgress(notes: SessionNotes): string | undefined {
  const [id, text] = [...notes.requests].at(-1) ?? []
  return id === notes.finishedRequest ? undefined : text
}

function renderRequests(notes: SessionNotes, visible: string): string {
  const inProgress = requestInProgress(notes)
  // The first request usually holds the goal, so it always stays. A message the model still sees is not repeated.
  const [first, ...later] = [...notes.requests.values()]
    .filter((text) => text !== inProgress && !visible.includes(text))
    .map((text) => `- ${clip(text, MAX_REQUEST_CHARS)}`)
  if (!first) return ""
  const newest = takeNewest(later, MAX_TOTAL_REQUEST_CHARS)
  const omitted = later.length - newest.length
  const lines = [first, ...(omitted > 0 ? [`[${omitted} messages omitted]`] : []), ...newest]
  return `Earlier messages from the user, word for word, oldest first. Newer ones win. They are finished, but rules in them still apply:\n${lines.join("\n")}`
}

/**
 * A compaction in the middle of a task can cut off the request itself. `standalone` holds the messages after the
 * summary: when the request is one of them, the model sees it anyway.
 */
function renderInProgress(notes: SessionNotes, standalone: string): string {
  const request = requestInProgress(notes)
  if (!request || standalone.includes(request)) return ""
  return `The user's request that was in progress when the context was compacted. Continue with exactly this, unless later messages show that it is done:\n<request>\n${clip(request, MAX_TOTAL_REQUEST_CHARS)}\n</request>`
}

/** A file as it is on disk now, or undefined when it is gone, binary, or too long to send along. */
async function readUsedFile(directory: string, path: string, file: UsedFile): Promise<string | undefined> {
  try {
    const content = await readFile(resolve(directory, path.replace(/^~(?=\/)/, homedir())), "utf8")
    if (content.includes("\0")) return undefined
    if (content.length <= MAX_FILE_CHARS) return `<file path="${path}">\n${content.trimEnd()}\n</file>`
    if (!file.range) return undefined
    const { offset, limit } = file.range
    const lines = content.split("\n").slice(offset - 1, offset - 1 + limit)
    const text = lines.join("\n")
    return text && text.length <= MAX_FILE_CHARS ? `<file path="${path}" lines="${offset}-${offset + lines.length - 1}">\n${text}\n</file>` : undefined
  } catch {
    return undefined
  }
}

async function renderFiles(notes: SessionNotes, directory: string): Promise<string> {
  const used = [...notes.files].slice(-MAX_FILES).reverse()
  if (used.length === 0) return ""
  const contents: string[] = []
  const listed: string[] = []
  let total = 0
  for (const [path, file] of used) {
    const content = await readUsedFile(directory, path, file)
    if (content && total + content.length <= MAX_TOTAL_FILE_CHARS) {
      total += content.length
      contents.push(content)
    } else listed.push(`- ${path}${file.edited ? " (changed in this session)" : ""}`)
  }
  return [
    contents.length > 0 && `Files used last, newest first, as they were on disk right after the compaction. Do not read them again unless they changed since:\n${contents.join("\n")}`,
    listed.length > 0 && `Also used, content not shown:\n${listed.join("\n")}`,
  ].filter(Boolean).join("\n\n")
}

function renderSkills(notes: SessionNotes, visible: string): string {
  const skills = [...notes.skills]
    .filter(([, text]) => !visible.includes(text))
    .map(([name, text]) => `<skill name="${name}">\n${text.length > MAX_SKILL_CHARS ? `${text.slice(0, MAX_SKILL_CHARS)}\n[cut]` : text}\n</skill>`)
  const newest = takeNewest(skills, MAX_TOTAL_SKILL_CHARS)
  return newest.length > 0 ? `Skills loaded earlier in this session. They still apply:\n${newest.join("\n")}` : ""
}

/** Current branch and changed files, or an empty string outside of a repository. */
export function readGitStatus(directory: string): Promise<string> {
  return new Promise((done) => {
    const args = ["--no-optional-locks", "status", "--short", "--branch"]
    execFile("git", args, { cwd: directory, timeout: 2_000 }, (error, output) => {
      if (error) return done("")
      const lines = output.trimEnd().split("\n")
      const more = lines.length - MAX_GIT_LINES
      done(more > 0 ? [...lines.slice(0, MAX_GIT_LINES), `[${more} more]`].join("\n") : lines.join("\n"))
    })
  })
}

/**
 * `visible` is all text the model still sees after the compaction, so nothing is sent twice. `standalone` is the part
 * of it that comes after the summary.
 */
export async function renderNotes(notes: SessionNotes, directory: string, visible: string, standalone = ""): Promise<string> {
  const gitStatus = await readGitStatus(directory)
  const sections = [
    renderSkills(notes, visible),
    await renderFiles(notes, directory),
    gitStatus && `Git status right after the compaction:\n${gitStatus}`,
    renderRequests(notes, visible),
    renderInProgress(notes, standalone),
  ].filter(Boolean)
  return sections.length > 0 ? `<restored-context>\nRestored automatically after a compaction. This is background, not a new message.\n\n${sections.join("\n\n")}\n</restored-context>` : ""
}

/** The "Compact Instructions" section of AGENTS.md, up to the next heading of the same or a higher level. */
export function findCompactInstructions(instructions: string): string {
  const lines = instructions.split("\n")
  const start = lines.findIndex((line) => /^#{1,6}\s+compact instructions\s*$/i.test(line))
  if (start < 0) return ""
  const level = (/^#+/.exec(lines[start] as string)?.[0] ?? "#").length
  const length = lines.slice(start + 1).findIndex((line) => {
    const heading = /^(#{1,6})\s/.exec(line)
    return heading !== null && (heading[1] as string).length <= level
  })
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join("\n").trim()
}
