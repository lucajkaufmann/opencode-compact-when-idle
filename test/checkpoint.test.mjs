import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import {
  checkpointPath,
  sessionCheckpointPath,
  readCheckpoint,
  writeCheckpoint,
  DEFAULT_MAX_AGE_HOURS,
} from "../dist/checkpoint.js"

async function makeDirs() {
  const project = await mkdtemp(join(tmpdir(), "cpw-proj-"))
  const base = await mkdtemp(join(tmpdir(), "cpw-base-"))
  return { project, base }
}

// 1) path hashing is stable; the project-level archive path is sha256 of the project dir, the session path of the session id
{
  const { project, base } = await makeDirs()
  const archive = checkpointPath(project, { baseDir: base })
  assert.equal(archive, checkpointPath(project, { baseDir: base }), "stable for the same project dir")
  const expectedProject = createHash("sha256").update(project).digest("hex").slice(0, 16)
  assert.equal(archive, join(base, `${expectedProject}.md`), "archive name is sha256 of the project dir")

  const session = sessionCheckpointPath("ses_abc", { baseDir: base })
  assert.equal(session, sessionCheckpointPath("ses_abc", { baseDir: base }), "stable for the same session")
  const expectedSession = createHash("sha256").update("ses_abc").digest("hex").slice(0, 16)
  assert.equal(session, join(base, "sessions", `${expectedSession}.md`), "session name is sha256 of the session id")
  assert.notEqual(sessionCheckpointPath("ses_other", { baseDir: base }), session, "different session -> different path")
  assert.ok(!sessionCheckpointPath("../../etc/passwd", { baseDir: base }).includes(".."), "a hostile id cannot escape the folder")
}

// 2) a fresh checkpoint is loaded back, only for the session that wrote it
{
  const { project, base } = await makeDirs()
  await writeCheckpoint(project, "ses_a", "# CHECKPOINT\nGoal: new\n", { baseDir: base })
  assert.match(await readCheckpoint("ses_a", { baseDir: base }), /Goal: new/, "fresh checkpoint is returned")
  assert.equal(await readCheckpoint("ses_b", { baseDir: base }), "", "another session sees nothing")
  assert.match(await readFile(checkpointPath(project, { baseDir: base }), "utf8"), /Goal: new/, "project-level archive copy written")
}

// 3) a stale checkpoint is ignored and moved to archive/, not deleted
{
  const { project, base } = await makeDirs()
  await writeCheckpoint(project, "ses_a", "# CHECKPOINT\nold\n", { baseDir: base })
  const target = sessionCheckpointPath("ses_a", { baseDir: base })
  const old = new Date(Date.now() - (DEFAULT_MAX_AGE_HOURS + 28) * 3600 * 1000)
  await utimes(target, old, old)

  const content = await readCheckpoint("ses_a", { maxAgeHours: DEFAULT_MAX_AGE_HOURS, baseDir: base })
  assert.equal(content, "", "stale checkpoint is ignored on load")

  const archiveDir = join(base, "archive")
  const archived = await readdir(archiveDir)
  assert.equal(archived.length, 1, "stale checkpoint moved to archive/")
  assert.equal(archived[0], target.slice(target.lastIndexOf("/") + 1), "archived under the same file name")
  await assert.rejects(stat(target), "stale checkpoint no longer at the live path")
  assert.match(await readFile(join(archiveDir, archived[0]), "utf8"), /old/)
}

// 4) writing never touches the project dir, and a failing archive copy does not fail the session checkpoint
{
  const { project, base } = await makeDirs()
  await writeFile(join(project, "CHECKPOINT.md"), "# CHECKPOINT\nlegacy\n")
  const projectBefore = (await readdir(project)).sort()
  await writeCheckpoint(project, "ses_a", "# CHECKPOINT\nGoal: new\n", { baseDir: base })
  assert.deepEqual((await readdir(project)).sort(), projectBefore, "no files written into the project dir")
  assert.equal(await readCheckpoint("ses_b", { baseDir: base }), "", "a legacy CHECKPOINT.md in the project is never loaded")

  const archive = checkpointPath(project, { baseDir: base })
  await rm(archive)
  await mkdir(archive) // a directory at the archive path makes the archive rename fail
  await writeCheckpoint(project, "ses_a", "# CHECKPOINT\nGoal: two\n", { baseDir: base })
  assert.match(await readCheckpoint("ses_a", { baseDir: base }), /Goal: two/, "session checkpoint written despite archive failure")
}

console.log("checkpoint tests passed")
