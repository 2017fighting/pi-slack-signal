/**
 * The Slack surface the relay owns. This interface is the seam tests swap a
 * fake into, and it is deliberately the only Slack-shaped thing in the process:
 * Slack credentials reach the relay and never leave it.
 */
export interface SlackPost {
  channel: string
  text: string
  blocks: unknown[]
}

export interface SlackSurface {
  /** The DM's channel id. A DM has no channel id in configuration: it is opened. */
  openConversation(input: { userId: string }): Promise<{ channelId: string }>
  postMessage(input: SlackPost): Promise<{ channel: string; ts: string }>
}

/** Slack's own cap on a `section` block's text; longer text is cut, not rejected. */
export const SLACK_SECTION_LIMIT = 3000

/** Where the relay cut the assistant text, so the reader knows nothing was lost silently. */
export function truncationMarker(limit: number): string {
  return `_… truncated at ${limit} characters_`
}

/**
 * The notice's blocks. The status, the machine, the cwd and the short session
 * id are always present; the final text follows, cut at `noticeChars`.
 */
export function noticeBlocks(input: {
  status: "completed" | "aborted"
  machine: string
  cwd: string
  shortSessionId: string
  text: string
  noticeChars: number
}): unknown[] {
  const { body, truncated } = truncate(input.text, input.noticeChars)
  const status = input.status === "completed" ? "completed" : "aborted"
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*pi run ${status}* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  if (body.length > 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: body } })
  }
  if (truncated) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: truncationMarker(input.noticeChars) }] })
  }
  return blocks
}

/** The message's fallback text, for a client that renders blocks poorly. */
export function noticeText(input: {
  status: "completed" | "aborted"
  machine: string
  shortSessionId: string
  text: string
  noticeChars: number
}): string {
  const { body } = truncate(input.text, input.noticeChars)
  return [`pi run ${input.status} · ${input.machine} · ${input.shortSessionId}`, body].filter(Boolean).join("\n\n")
}

function truncate(text: string, limit: number): { body: string; truncated: boolean } {
  const cap = Math.max(0, Math.min(limit, SLACK_SECTION_LIMIT))
  if (text.length <= cap) return { body: text, truncated: false }
  return { body: text.slice(0, cap), truncated: true }
}
