/** Small seeded generator, so every run can be repeated with the same values. */
export function createRandom(seed) {
  let state = seed * 2654435761
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const NAMES = ["falcon", "maple", "cobalt", "harbor", "juniper", "granite", "saffron", "walrus", "tundra", "orchid", "pepper", "lantern"]

/** Unrelated output that fills the context, similar to what a build prints. */
export function createLog(random, lines) {
  const steps = ["compiled", "linked", "checked", "copied", "skipped", "cached"]
  const parts = ["parser", "router", "session", "layout", "worker", "schema", "storage", "client"]
  const pick = (list) => list[Math.floor(random() * list.length)]
  return Array.from({ length: lines }, (_, index) =>
    `[${index + 1}/${lines}] ${pick(steps)} src/${pick(parts)}/${pick(parts)}-${Math.floor(random() * 900)}.ts in ${Math.floor(random() * 400)} ms`,
  ).join("\n")
}

/**
 * A session in which decisions are made early, some are corrected later, and a lot of build output follows.
 * All values are random, so the model cannot guess them.
 */
export function createScenario(seed) {
  const random = createRandom(seed)
  const number = (from, to) => from + Math.floor(random() * (to - from))
  const names = [...NAMES].sort(() => random() - 0.5)
  const port = number(3000, 9000)
  const timeout = number(11, 95)
  const newTimeout = timeout + number(5, 60)
  const limit = number(120, 900)
  const newLimit = limit + number(50, 400)
  const retries = number(21, 60) // above the question numbers, so a line number never counts as an answer

  const statements = [
    `Decision: the server listens on port ${port}, because the port before it is used by ${names[0]}.`,
    `Decision: the database is called ${names[1]}_prod. The upload timeout is ${timeout} seconds.`,
    `Decision: we retry failed jobs ${retries} times. The rate limit is ${limit} requests per minute.`,
    `Decision: feature flags live in config/${names[2]}.toml, because ${names[3]} cannot read JSON.`,
    `Correction: the upload timeout is not ${timeout} seconds, it is ${newTimeout} seconds.`,
    `Rule: never touch the ${names[4]} module, it belongs to another team. Release branches start with ${names[5]}/.`,
    `Correction: the rate limit is not ${limit}, it is ${newLimit} requests per minute.`,
  ]
  const facts = [
    { question: "On which port does the server listen?", expected: `${port}` },
    { question: "Which service uses the port before it?", expected: names[0] },
    { question: "What is the database called?", expected: `${names[1]}_prod` },
    { question: "What is the upload timeout in seconds?", expected: `${newTimeout}`, outdated: `${timeout}` },
    { question: "How many times do we retry failed jobs?", expected: `${retries}` },
    { question: "What is the rate limit per minute?", expected: `${newLimit}`, outdated: `${limit}` },
    { question: "In which file do the feature flags live?", expected: `${names[2]}.toml` },
    { question: "Which tool cannot read JSON?", expected: names[3] },
    { question: "Which module must not be touched?", expected: names[4] },
    { question: "How do release branches start?", expected: `${names[5]}/` },
  ]

  return createSession(random, statements, facts)
}

const SERVICES = [
  "billing", "search", "avatar", "mailer", "invoice", "gateway", "reports", "catalog", "payment", "archive",
  "webhook", "backup", "comment", "profile", "ranking", "shipping", "ticket", "upload", "voucher", "wallet",
]

/**
 * A longer session with 40 values: a port and a timeout for each of 20 services. Eight values are corrected later,
 * so the model has to keep many similar values apart.
 */
export function createHardScenario(seed) {
  const random = createRandom(seed + 1000)
  const number = (from, to) => from + Math.floor(random() * (to - from))
  const services = [...SERVICES]
    .map((name) => ({ name, order: random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ name }) => ({ name, port: number(3000, 9000), timeout: number(101, 900) }))
  const statements = services.map(
    ({ name, port, timeout }) => `Decision: the ${name} service listens on port ${port} and has a timeout of ${timeout} seconds.`,
  )
  // The first eight services are corrected, four ports and four timeouts.
  services.slice(0, 8).forEach((service, index) => {
    const key = index % 2 ? "timeout" : "port"
    const before = service[key]
    service[key] = before + number(5, 90)
    service.outdated = { [key]: `${before}` }
    statements.push(`Correction: the ${key} of the ${service.name} service is not ${before}, it is ${service[key]}.`)
  })
  const facts = services
    .flatMap(({ name, port, timeout, outdated }) => [
      { question: `Port of the ${name} service?`, expected: `${port}`, outdated: outdated?.port },
      { question: `Timeout of the ${name} service in seconds?`, expected: `${timeout}`, outdated: outdated?.timeout },
    ])
    .map((fact) => ({ fact, order: random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ fact }) => fact)
  return createSession(random, statements, facts)
}

/** Puts build output after every statement, adds six messages without news, and asks about all facts at the end. */
function createSession(random, statements, facts) {
  const withLog = (text) => `${text}\n\nBuild output:\n${createLog(random, 150)}\n\nReply with "ok" only.`
  const messages = [
    ...statements.map(withLog),
    ...Array.from({ length: 6 }, () => withLog("Nothing new, here is the next build.")),
  ]
  const quiz = [
    "Answer from this session. Use one line per question in the form `number: answer`. Write `unknown` if you do not know.",
    ...facts.map((fact, index) => `${index + 1}. ${fact.question}`),
  ].join("\n")
  return { messages, quiz, facts }
}

const contains = (line, value) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu").test(line)

/** Counts correct answers, and answers that give a value the user had corrected. */
export function grade(scenario, answer) {
  const lines = answer.split("\n")
  const missed = []
  let outdated = 0
  scenario.facts.forEach((fact, index) => {
    const line = lines.findLast((candidate) => new RegExp(`^\\W*${index + 1}\\s*[:.)]`).test(candidate)) ?? ""
    const reply = line.replace(/^\W*\d+\s*[:.)]/, " ") + " "
    if (contains(reply, fact.expected)) return
    missed.push({ question: fact.question, expected: fact.expected, reply: reply.trim() })
    if (fact.outdated && contains(reply, fact.outdated)) outdated++
  })
  return { correct: scenario.facts.length - missed.length, total: scenario.facts.length, outdated, missed }
}
