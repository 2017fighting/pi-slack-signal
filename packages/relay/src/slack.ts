import type { AskAnswerEntry, AskClosedAnswer, AskQuestion } from "@pi-slack-signal/protocol"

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

export interface SlackUpdate {
  channel: string
  ts: string
  text: string
  blocks: unknown[]
}

export interface SlackModalView {
  type: "modal"
  callback_id: string
  private_metadata: string
  title: { type: "plain_text"; text: string }
  submit: { type: "plain_text"; text: string }
  close: { type: "plain_text"; text: string }
  blocks: unknown[]
}

export interface SlackOpenModal {
  triggerId: string
  view: SlackModalView
}

export interface SlackEphemeral {
  channel: string
  user: string
  text: string
}

export type SlackAckResponse =
  | undefined
  | Record<string, never>
  | { response_action: "errors"; errors: Record<string, string> }

export type SlackAck = (response?: SlackAckResponse) => Promise<void> | void

export interface SlackInputValue {
  type?: string
  selected_option?: { value: string } | null
  selected_options?: Array<{ value: string }>
  value?: string | null
}

export interface SlackBlockActionEvent {
  type: "block_actions"
  userId: string
  triggerId: string
  actionId: string
  value: string
  channelId?: string
  messageTs?: string
}

export interface SlackViewSubmissionEvent {
  type: "view_submission"
  userId: string
  callbackId: string
  privateMetadata: string
  values: Record<string, Record<string, SlackInputValue>>
}

export interface SlackViewClosedEvent {
  type: "view_closed"
  userId: string
  callbackId: string
  privateMetadata: string
}

export type SlackInteraction = SlackBlockActionEvent | SlackViewSubmissionEvent | SlackViewClosedEvent

/**
 * A DM message the allowlisted user sent. `threadTs` is set only when the
 * message is a thread reply, and the relay treats a loose DM as nothing at all.
 */
export interface SlackMessageEvent {
  channel: string
  ts: string
  threadTs?: string
  userId: string
  text: string
}

export interface SlackSurface {
  /** The DM's channel id. A DM has no channel id in configuration: it is opened. */
  openConversation(input: { userId: string }): Promise<{ channelId: string }>
  postMessage(input: SlackPost): Promise<{ channel: string; ts: string }>
  updateMessage(input: SlackUpdate): Promise<{ channel: string; ts: string }>
  openModal(input: SlackOpenModal): Promise<void>
  postEphemeral(input: SlackEphemeral): Promise<void>
}

/** Slack's own cap on a `section` block's text; longer text is cut, not rejected. */
export const SLACK_SECTION_LIMIT = 3000
/** Slack's hard limit on modal option labels and descriptions. */
export const SLACK_OPTION_TEXT_LIMIT = 75

/** Action id for the single `Answer` button on a pending question card. */
export const ANSWER_ACTION_ID = "pisig_answer"
export const ANSWER_MODAL_CALLBACK_ID = "pisig_answer_modal"
export const CHOICE_ACTION_ID = "choice"
export const TEXT_ACTION_ID = "text"

export function questionChoiceBlockId(questionIndex: number): string {
  return `q_${questionIndex}_choice`
}

export function questionTextBlockId(questionIndex: number): string {
  return `q_${questionIndex}_text`
}

/** Where the plugin cut the assistant text, so the reader knows nothing was lost silently. */
export const TRUNCATED = "_… truncated at PISIG_NOTICE_CHARS_"

/** The ephemeral answer to a reply the one-shot notice will not accept. */
export const REPLY_EXPIRED_TEXT = "pi is running — this notice has expired"
/** The same refusal for a notice whose session is over, which reads differently. */
export const REPLY_GONE_TEXT = "this pi session has ended — this notice has expired"

/** The ephemeral answer to a reply under a question message. */
export const REPLY_UNDER_QUESTION_TEXT =
  "This is a question, not a notice. Use the Answer button — answers only travel through the modal."

/** The ephemeral answer to a reply to a notice that already took one. */
export const REPLY_ALREADY_CONTINUED_TEXT =
  "This notice was already continued. Each notice accepts exactly one reply."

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

/** The first line of a reply, where the DM edit and the log both take their summary. */
export function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0) ?? ""
  return truncatePlain(line.trim(), SLACK_SECTION_LIMIT)
}

/**
 * The notice after its one reply was accepted: `Continued`, the reply's first
 * line, and the run's own text kept below so the thread still reads as history.
 */
export function continuedNoticeBlocks(input: {
  status: "completed" | "aborted"
  machine: string
  cwd: string
  shortSessionId: string
  reply: string
  text: string
  truncated: boolean
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*Continued* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\`` +
          ` — replied to a *pi run ${input.status}*`,
      },
    },
    { type: "section", text: { type: "mrkdwn", text: clamp(`> ${firstLine(input.reply)}`) } },
  ]

  const body = clamp(input.text)
  if (body.length > 0) blocks.push({ type: "section", text: { type: "mrkdwn", text: body } })
  if (input.truncated) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: TRUNCATED }] })
  return blocks
}

export function continuedNoticeText(input: {
  status: "completed" | "aborted"
  machine: string
  shortSessionId: string
  reply: string
}): string {
  return `Continued · ${input.machine} · ${input.shortSessionId} (pi run ${input.status})\n> ${firstLine(input.reply)}`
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
 * The answer modal opened by `Answer`. Every question gets a choice control and
 * an optional free-text field; there is intentionally no decline control.
 */
export function questionModal(input: { toolCallId: string; questions: AskQuestion[] }): SlackModalView {
  const blocks: unknown[] = []
  for (const q of input.questions) {
    blocks.push({
      type: "input",
      block_id: questionChoiceBlockId(q.index),
      optional: true,
      label: { type: "plain_text", text: truncatePlain(q.question, 2000) },
      element: {
        type: "radio_buttons",
        action_id: CHOICE_ACTION_ID,
        options: q.options.map((opt) => ({
          value: String(opt.index),
          text: { type: "plain_text", text: truncatePlain(opt.label, SLACK_OPTION_TEXT_LIMIT) },
          ...(opt.description
            ? { description: { type: "plain_text", text: truncatePlain(opt.description, SLACK_OPTION_TEXT_LIMIT) } }
            : {}),
        })),
      },
    })
    blocks.push({
      type: "input",
      block_id: questionTextBlockId(q.index),
      optional: true,
      label: { type: "plain_text", text: "Or answer in your own words" },
      element: {
        type: "plain_text_input",
        action_id: TEXT_ACTION_ID,
        placeholder: { type: "plain_text", text: "Leave blank to use your choice above" },
      },
    })
  }

  return {
    type: "modal",
    callback_id: ANSWER_MODAL_CALLBACK_ID,
    private_metadata: input.toolCallId,
    title: { type: "plain_text", text: "Answer pi" },
    submit: { type: "plain_text", text: "Submit" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  }
}

/**
 * Extract upstream `rpiv:ask-user:answer` entries from Slack modal `state.values`.
 * For single-select, non-blank custom text takes precedence over a radio choice
 * and omits `optionIndexes`; a radio choice with blank text omits `text`.
 */
export function extractModalAnswers(
  questions: AskQuestion[],
  values: Record<string, Record<string, SlackInputValue>>,
): { ok: true; answers: AskAnswerEntry[] } | { ok: false; errors: Record<string, string> } {
  const answers: AskAnswerEntry[] = []
  const errors: Record<string, string> = {}

  for (const q of questions) {
    const choiceBlock = questionChoiceBlockId(q.index)
    const textBlock = questionTextBlockId(q.index)
    const choiceState = values[choiceBlock]?.[CHOICE_ACTION_ID]
    const textState = values[textBlock]?.[TEXT_ACTION_ID]

    const rawText = typeof textState?.value === "string" ? textState.value.trim() : ""
    const rawChoice = choiceState?.selected_option?.value
    const parsedChoice = rawChoice !== undefined ? Number.parseInt(rawChoice, 10) : Number.NaN
    const validChoice = Number.isInteger(parsedChoice) && parsedChoice >= 0 && parsedChoice < q.options.length

    if (rawText.length > 0) {
      answers.push({ questionIndex: q.index, text: rawText })
    } else if (validChoice) {
      answers.push({ questionIndex: q.index, optionIndexes: [parsedChoice] })
    } else {
      errors[choiceBlock] = "Choose an option or write an answer."
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, answers }
}

/** Settled question DM blocks after an accepted Slack submission (no button). */
export function answeredQuestionBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  questions: AskQuestion[]
  answers: AskAnswerEntry[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Answered in Slack* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    const entry = input.answers.find((a) => a.questionIndex === q.index)
    const rendered = formatChosenAnswer(q, entry)
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(`*${q.question}*\n${rendered}`) },
    })
  }

  return blocks
}

export function answeredQuestionText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
  answers: AskAnswerEntry[]
}): string {
  const lines = input.questions.map((q) => {
    const entry = input.answers.find((a) => a.questionIndex === q.index)
    return `${q.question}: ${formatChosenAnswer(q, entry)}`
  })
  return `Answered in Slack · ${input.machine} · ${input.shortSessionId}\n${lines.join("\n")}`
}

/** Settled question DM blocks after an answer in the terminal (no button). */
export function terminalAnsweredBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  questions: AskQuestion[]
  answers?: AskClosedAnswer[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Answered in the terminal* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    const entry = input.answers?.find((a) => a.questionIndex === q.index)
    const rendered = entry ? formatTerminalAnswer(entry) : undefined
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(rendered ? `*${q.question}*\n${rendered}` : `*${q.question}*`) },
    })
  }

  return blocks
}

export function terminalAnsweredText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
  answers?: AskClosedAnswer[]
}): string {
  const lines = input.questions.map((q) => {
    const entry = input.answers?.find((a) => a.questionIndex === q.index)
    const rendered = entry ? formatTerminalAnswer(entry) : undefined
    return rendered ? `${q.question}: ${rendered}` : q.question
  })
  return `Answered in the terminal · ${input.machine} · ${input.shortSessionId}\n${lines.join("\n")}`
}

function formatTerminalAnswer(entry: AskClosedAnswer): string {
  const parts: string[] = []
  if (entry.selected && entry.selected.length > 0) parts.push(entry.selected.join(", "))
  if (typeof entry.answer === "string" && entry.answer.trim().length > 0) parts.push(entry.answer.trim())
  const base = parts.join(" / ") || "(unanswered)"
  const notes = entry.notes?.trim()
  return notes ? `${base} (${notes})` : base
}

/** Settled question DM blocks after pressing Esc in the terminal (no button). */
export function terminalCancelledBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  questions: AskQuestion[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Cancelled in the terminal* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(`*${q.question}*`) },
    })
  }

  return blocks
}

export function terminalCancelledText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
}): string {
  const summary = input.questions.map((q) => q.question).join(" / ")
  return `Cancelled in the terminal · ${input.machine} · ${input.shortSessionId}: ${summary}`
}

/** Status-only DM blocks when a question closed in the terminal without a tool result (no button). */
export function terminalClosedBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  questions: AskQuestion[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Closed in the terminal* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(`*${q.question}*`) },
    })
  }

  return blocks
}

export function terminalClosedText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
}): string {
  const summary = input.questions.map((q) => q.question).join(" / ")
  return `Closed in the terminal · ${input.machine} · ${input.shortSessionId}: ${summary}`
}

/** Settled question DM blocks after a `not_found` refusal (no button). */
export function alreadyAnsweredBlocks(input: {
  machine: string
  cwd: string
  shortSessionId: string
  questions: AskQuestion[]
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Already answered* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
      },
    },
  ]

  for (const q of input.questions) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clamp(`*${q.question}*`) },
    })
  }

  return blocks
}

export function alreadyAnsweredText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
}): string {
  const summary = input.questions.map((q) => q.question).join(" / ")
  return `Already answered · ${input.machine} · ${input.shortSessionId}: ${summary}`
}

function formatChosenAnswer(q: AskQuestion, entry: AskAnswerEntry | undefined): string {
  if (!entry) return "(unanswered)"
  const parts: string[] = []
  if (entry.optionIndexes && entry.optionIndexes.length > 0) {
    const labels = entry.optionIndexes
      .map((idx) => q.options.find((opt) => opt.index === idx)?.label ?? `Option ${idx + 1}`)
      .join(", ")
    parts.push(labels)
  }
  if (entry.text) parts.push(entry.text)
  return parts.join(" / ") || "(unanswered)"
}

/** Parse a raw Slack Socket Mode `interactive` payload into a typed interaction. */
export function parseSlackInteraction(body: unknown): SlackInteraction | undefined {
  if (!body || typeof body !== "object") return undefined
  const payload = body as Record<string, unknown>
  const user = payload.user as { id?: unknown } | undefined
  if (typeof user?.id !== "string") return undefined

  if (payload.type === "block_actions") {
    const actions = Array.isArray(payload.actions) ? payload.actions : []
    const first = actions[0] as { action_id?: unknown; value?: unknown } | undefined
    if (typeof payload.trigger_id !== "string") return undefined
    if (typeof first?.action_id !== "string" || typeof first?.value !== "string") return undefined
    const channel = payload.channel as { id?: unknown } | undefined
    const message = payload.message as { ts?: unknown } | undefined
    return {
      type: "block_actions",
      userId: user.id,
      triggerId: payload.trigger_id,
      actionId: first.action_id,
      value: first.value,
      ...(typeof channel?.id === "string" ? { channelId: channel.id } : {}),
      ...(typeof message?.ts === "string" ? { messageTs: message.ts } : {}),
    }
  }

  if (payload.type === "view_submission") {
    const view = payload.view as {
      callback_id?: unknown
      private_metadata?: unknown
      state?: { values?: unknown }
    } | undefined
    if (typeof view?.callback_id !== "string" || typeof view?.private_metadata !== "string") return undefined
    const values =
      view.state?.values && typeof view.state.values === "object"
        ? (view.state.values as Record<string, Record<string, SlackInputValue>>)
        : {}
    return {
      type: "view_submission",
      userId: user.id,
      callbackId: view.callback_id,
      privateMetadata: view.private_metadata,
      values,
    }
  }

  if (payload.type === "view_closed") {
    const view = payload.view as { callback_id?: unknown; private_metadata?: unknown } | undefined
    if (typeof view?.callback_id !== "string" || typeof view?.private_metadata !== "string") return undefined
    return {
      type: "view_closed",
      userId: user.id,
      callbackId: view.callback_id,
      privateMetadata: view.private_metadata,
    }
  }

  return undefined
}

function truncatePlain(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(1, limit - 1))}…`
}

/**
 * Slack rejects a section over its own cap whatever the plugin allows, so the
 * relay clamps as a defence: a misconfigured `PISIG_NOTICE_CHARS` costs the
 * tail of one message, never the whole notice.
 */
function clamp(text: string): string {
  return text.length <= SLACK_SECTION_LIMIT ? text : text.slice(0, SLACK_SECTION_LIMIT)
}
