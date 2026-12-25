import { mkdir, readFile, rename, writeFile, copyFile, stat } from "node:fs/promises"
import { join, basename, dirname } from "node:path"
import { homedir } from "node:os"
import { createHash } from "node:crypto"

const MAX_LINES = 60

/** A checkpoint older than this is ignored on load and update and moved to the archive folder. */
export const DEFAULT_MAX_AGE_HOURS = 720

export interface CheckpointOptions {
  /** Folder that holds the external checkpoints. Defaults to ~/.local/share/opencode/checkpoints. */
  readonly baseDir?: string
  /** A checkpoint older than this many hours is ignored and archived instead of deleted. */
  readonly maxAgeHours?: number
}

function checkpointsDir(options: CheckpointOptions = {}): string {
  return options.baseDir ?? join(homedir(), ".local", "share", "opencode", "checkpoints")
}

function maxAgeHoursOf(options: CheckpointOptions): number {
  return options.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

/**
 * Archive copy of the newest checkpoint of a project: sha256 of the absolute project directory, first 16 hex chars.
 * The string is hashed as given (no realpath). It is only kept for a human to look at and is never loaded back,
 * because a new session in the same project must not resume the task of an older one.
 */
export function checkpointPath(projectDirectory: string, options: CheckpointOptions = {}): string {
  return join(checkpointsDir(options), `${shortHash(projectDirectory)}.md`)
}

/** The checkpoint a session wrote at its own compaction. Hashed, so a session id can never escape the folder. */
export function sessionCheckpointPath(sessionID: string, options: CheckpointOptions = {}): string {
  return join(checkpointsDir(options), "sessions", `${shortHash(sessionID)}.md`)
}

/** Age of a file in hours, or undefined when it does not exist. */
async function fileAgeHours(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path)
    return (Date.now() - info.mtimeMs) / 3_600_000
  } catch {
    return undefined
  }
}

/** Moves a stale checkpoint into the archive folder. Never deletes it. */
async function archiveCheckpoint(target: string, baseDir: string): Promise<void> {
  const archiveDir = join(baseDir, "archive")
  await mkdir(archiveDir, { recursive: true })
  const name = basename(target)
  let destination = join(archiveDir, name)
  try {
    await stat(destination)
    // Keep an earlier archived copy instead of overwriting it.
    destination = join(archiveDir, `${name}.${Date.now()}`)
  } catch {
    // No collision, keep the plain name.
  }
  await rename(target, destination)
}

const CHECKPOINT_FORMAT = `Write the updated CHECKPOINT.md. Return only the file content, starting with the line "# CHECKPOINT". No preamble, no code fence.

Structure, exactly these headings in this order:
# CHECKPOINT
Updated: <date and time if known>
## Goal
## Decisions
## Open
## Done
## Now
## Next step
## Files

Rules:
- Write in English. If the current file is in another language, translate it.
- At most 40 lines. One short line per item.
- Goal: one or two sentences about the overall goal. No decisions in it.
- Decisions: one line each, in the form "<decision>. Reason: <reason>". Write neutrally, never in first person. Keep corrections by the user here.
- Open: open questions and unverified claims. Add "(unverified)" to a technical claim that was not read from official documentation in this conversation.
- Now: exactly what is in progress, with file and function.
- Next step: numbered and concrete.
- Files: at most 8 paths, each with a few words on why it matters.
- Every fact appears in exactly one section.
- The newer conversation wins over the current file. Remove outdated items.
- Keep exact file paths, commands and error messages.
- Write only what appears in the file or the conversation. If unsure, write "(unknown)".`

function currentCheckpointBlock(previousCheckpoint: string): string {
  return `Current CHECKPOINT.md:
<checkpoint>
${previousCheckpoint || "(empty)"}
</checkpoint>`
}

/** For a stateless request that sees the conversation only as a transcript. */
export function buildCheckpointPrompt(previousCheckpoint: string, transcript: string): string {
  return `You maintain CHECKPOINT.md, the short state file of a coding session. It is reloaded after every context compaction, so it must hold everything needed to continue the work.

${currentCheckpointBlock(previousCheckpoint)}

Newest part of the conversation:
<conversation>
${transcript}
</conversation>

${CHECKPOINT_FORMAT}`
}

/** For a request inside the session, appended to the conversation the model already sees. */
export function buildInSessionCheckpointPrompt(previousCheckpoint: string): string {
  return `Pause the task. Do not call any tools and do not continue the work. The conversation is about to be compacted. Update CHECKPOINT.md, the short state file of this session. It is reloaded after every context compaction, so it must hold everything needed to continue the work. The conversation above is the source.

${currentCheckpointBlock(previousCheckpoint)}

${CHECKPOINT_FORMAT}`
}

/** Headings a complete checkpoint must have. "Files" comes last, so its absence also reveals a cut-off answer. */
const REQUIRED_HEADINGS = ["## Goal", "## Decisions", "## Now", "## Next step", "## Files"]

/** Removes what a local model may wrap around the file: a thinking block (even without its opening tag) or a code fence. */
export function cleanCheckpointReply(reply: string): string {
  const answer = reply.replace(/^[\s\S]*<\/think>/, "").trim()
  const fenced = /^```[a-z]*\n([\s\S]*?)\n```$/.exec(answer)
  return (fenced?.[1] ?? answer).trim()
}

/** The model must return a whole CHECKPOINT.md. Anything else is dropped rather than written over a good file. */
export function isUsableCheckpoint(candidate: string): boolean {
  const lines = candidate.trim().split("\n").map((line) => line.trim())
  return lines[0] === "# CHECKPOINT" && lines.length <= MAX_LINES && REQUIRED_HEADINGS.every((heading) => lines.includes(heading))
}

/**
 * Reads the checkpoint of one session. A stale one (older than maxAgeHours) is ignored and moved to the archive
 * folder, never deleted. Returns an empty string when this session has no usable checkpoint yet.
 */
export async function readCheckpoint(sessionID: string, options: CheckpointOptions = {}): Promise<string> {
  const target = sessionCheckpointPath(sessionID, options)
  const ageHours = await fileAgeHours(target)
  if (ageHours === undefined) return ""
  if (ageHours > maxAgeHoursOf(options)) {
    await archiveCheckpoint(target, checkpointsDir(options)).catch(() => undefined)
    return ""
  }
  try {
    return await readFile(target, "utf8")
  } catch {
    return ""
  }
}

/** Temporary file, then rename, so a reader never sees half a checkpoint. */
async function replaceFileAtomically(target: string, content: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  await writeFile(temporary, `${content.trim()}\n`, "utf8")
  await rename(temporary, target)
}

/**
 * Writes the checkpoint of one session, keeping the previous fresh version as .prev. A stale existing checkpoint is
 * archived instead of being carried forward. The newest checkpoint is also copied to the project-level archive file,
 * best effort. Never writes into the project directory.
 */
export async function writeCheckpoint(
  projectDirectory: string,
  sessionID: string,
  content: string,
  options: CheckpointOptions = {},
): Promise<void> {
  const target = sessionCheckpointPath(sessionID, options)
  await mkdir(dirname(target), { recursive: true })

  const ageHours = await fileAgeHours(target)
  if (ageHours !== undefined && ageHours > maxAgeHoursOf(options)) {
    await archiveCheckpoint(target, checkpointsDir(options)).catch(() => undefined)
  } else if (ageHours !== undefined) {
    await copyFile(target, `${target}.prev`).catch(() => undefined)
  }

  await replaceFileAtomically(target, content)
  await replaceFileAtomically(checkpointPath(projectDirectory, options), content).catch(() => undefined)
}
