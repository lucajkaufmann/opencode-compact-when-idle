import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createCodingScenario } from "../bench/coding.mjs"
import { createHardScenario, createScenario, grade } from "../bench/scenario.mjs"

const scenario = createScenario(1)
const answer = (value) => scenario.facts.map((fact, index) => `${index + 1}: ${value(fact)}`).join("\n")

assert.deepEqual(createScenario(1), scenario, "the same seed gives the same session")
assert.notDeepEqual(createScenario(2).facts, scenario.facts)

// Every answer must be in the conversation, and it must not be in the questions.
const conversation = scenario.messages.join("\n")
for (const fact of scenario.facts) {
  assert.ok(conversation.includes(fact.expected), fact.question)
  assert.ok(!scenario.quiz.includes(fact.expected), `${fact.question} gives the answer away`)
}

assert.equal(grade(scenario, answer((fact) => fact.expected)).correct, 10)
assert.equal(grade(scenario, answer((fact) => `**${fact.expected}**.`)).correct, 10, "formatting does not matter")
assert.equal(grade(scenario, answer(() => "unknown")).correct, 0)
assert.equal(grade(scenario, "").correct, 0)

const outdated = grade(scenario, answer((fact) => fact.outdated ?? fact.expected))
assert.equal(outdated.correct, 8)
assert.equal(outdated.outdated, 2, "corrected values are counted separately")

const hard = createHardScenario(1)
const hardAnswer = (value) => hard.facts.map((fact, index) => `${index + 1}: ${value(fact)}`).join("\n")
assert.equal(hard.facts.length, 40)
for (const fact of hard.facts) assert.ok(hard.messages.join("\n").includes(fact.expected), fact.question)
assert.equal(grade(hard, hardAnswer((fact) => fact.expected)).correct, 40)
assert.equal(grade(hard, hardAnswer((fact) => fact.outdated ?? fact.expected)).outdated, 8)

// The coding checks run on their own, and an untouched project passes none of them.
const coding = createCodingScenario(1)
const project = await mkdtemp(join(tmpdir(), "coding-"))
for (const [name, content] of Object.entries(coding.files)) {
  await mkdir(dirname(join(project, name)), { recursive: true })
  await writeFile(join(project, name), content)
}
const untouched = await coding.check(await realpath(project))
assert.equal(untouched.total, 20)
assert.equal(untouched.correct, 0)
