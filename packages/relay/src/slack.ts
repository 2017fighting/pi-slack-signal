import type { AskQuestion } from "@pi-slack-signal/protocol"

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

/** Action id for the single `Answer` button on a pending question card. */
export const ANSWER_ACTION_ID = "pisig_answer"

/** Where the plugin cut the assistant text, so the reader knows nothing was lost silently. */
export const TRUNCATED = "_… truncated at PISIG_NOTICE_CHARS_"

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
  truncated: boolean
}): unknown[] {
  const body = clamp(input.text)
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
  if (input.truncated) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: TRUNCATED }] })
  }
  return blocks
}

/** The message's fallback text, for a client that renders blocks poorly. */
export function noticeText(input: {
  status: "completed" | "aborted"
  machine: string
  shortSessionId: string
  text: string
  truncated: boolean
}): string {
  return [
    `pi run ${input.status} · ${input.machine} · ${input.shortSessionId}`,
    clamp(input.text),
    input.truncated ? TRUNCATED : "",
  ]
    .filter(Boolean)
    .join("\n\n")
}

/**
 * Pending question DM blocks: header naming the terminal, each question with
 * every option's label and full description, and one `Answer` button.
 */
export function questionBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  toolCallId: string
  questions: AskQuestion[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*pi needs an answer* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    const lines = [
      `*${q.question}*`,
      ...q.options.map((opt) => (opt.description ? `• *${opt.label}*: ${opt.description}` : `• *${opt.label}*`)),
    ]
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(lines.join("\n")) },
    })
  }

  blocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        action_id: ANSWER_ACTION_ID,
        text: { type: "plain_text", text: "Answer" },
        style: "primary",
        value: input.toolCallId,
      },
    ],
  })

  return blocks
}

/** Fallback text for a pending question notification. */
export function questionText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
}): string {
  const summary = input.questions.map((q) => q.question).join(" / ")
  return `pi needs an answer · ${input.machine} · ${input.shortSessionId}: ${summary}`
}

/**
 * Slack rejects a section over its own cap whatever the plugin allows, so the
 * relay clamps as a defence: a misconfigured `PISIG_NOTICE_CHARS` costs the
 * tail of one message, never the whole notice.
 */
function clamp(text: string): string {
  return text.length <= SLACK_SECTION_LIMIT ? text : text.slice(0, SLACK_SECTION_LIMIT)
}
