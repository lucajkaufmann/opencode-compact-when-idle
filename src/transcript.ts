/** Characters kept, from the start and end, of one tool input or output. */
const CLIP_CHARS = 1_500

interface LoosePart {
  readonly type?: string
  readonly text?: string
  readonly name?: string
  readonly input?: unknown
  readonly result?: unknown
}

interface LooseMessage {
  readonly role: string
  readonly content: unknown
}

function clip(text: string): string {
  if (text.length <= CLIP_CHARS * 2) return text
  return `${text.slice(0, CLIP_CHARS)}\n[... cut ...]\n${text.slice(-CLIP_CHARS)}`
}

function asText(value: unknown): string {
  return clip(typeof value === "string" ? value : JSON.stringify(value) ?? "")
}

function renderPart(part: LoosePart): string {
  switch (part.type) {
    case "text":
      return part.text ?? ""
    case "reasoning":
      return ""
    case "tool-call":
      return `[tool call] ${part.name ?? "tool"}(${asText(part.input)})`
    case "tool-result":
      return `[tool result] ${asText(part.result)}`
    default:
      return `[${part.type ?? "attachment"}]`
  }
}

function renderMessage(message: LooseMessage): string {
  const parts = Array.isArray(message.content)
    ? (message.content as LoosePart[]).map(renderPart)
    : [String(message.content ?? "")]
  const body = parts.filter((part) => part.length > 0).join("\n")
  return body ? `[${message.role}]\n${body}` : ""
}

/**
 * Plain-text transcript of the newest messages, at most `maxChars` long. Older text is dropped first, because the
 * previous CHECKPOINT.md already carries what happened before it.
 */
export function renderTranscript(messages: ReadonlyArray<unknown>, maxChars: number): string {
  const rendered = (messages as LooseMessage[]).map(renderMessage).filter((entry) => entry.length > 0)
  const kept: string[] = []
  let total = 0
  for (let index = rendered.length - 1; index >= 0; index--) {
    const entry = rendered[index] as string
    if (total + entry.length > maxChars && kept.length > 0) break
    kept.unshift(entry)
    total += entry.length
  }
  return kept.join("\n\n")
}
