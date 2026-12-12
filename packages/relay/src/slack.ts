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

/**
 * The element types of an `input` block that this relay puts in a modal. Slack
 * rejects a view carrying any other type with `invalid_arguments`, and its name
 * for the checkbox group is `checkboxes` — no underscore.
 */
export type SlackInputElementType = "radio_buttons" | "checkboxes" | "plain_text_input"

export interface SlackModalView {
  type: "modal"
  callback_id: string
  private_metadata: string
  title: { type: "plain_text"; text: string }
  submit: { type: "plain_text"; text: string }
  close: { type: "plain_text"; text: string }
  blocks: unknown[]
  /** Slack's id and hash for the opened view. Only a view Slack answered with carries them. */
  id?: string
  hash?: string
}

export interface SlackOpenModal {
  triggerId: string
  view: SlackModalView
}

/** An opened view as Slack answered with it: its id is what `views.update` names. */
export interface SlackOpenedModal {
  triggerId: string
  view: SlackModalView & { id: string; hash: string }
}

/**
 * One modal replaced in place, for a preview that follows the selected option.
 * `hash` is the value Slack put on the interaction that caused the update: an
 * out-of-date one is refused, so a slow update can never overwrite a newer one.
 */
export interface SlackUpdateModal {
  viewId: string
  hash: string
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
  /** Set when the action was a choice control inside the answer modal. */
  modal?: {
    /** The `block_id` of the control's block, which names the question. */
    blockId: string
    /** The chosen option's value, which is the option's index. */
    selectedValue: string
    viewId: string
    hash: string
    /** The modal's own `private_metadata`: the tool call id of the question. */
    toolCallId: string
    /** The view's `state.values` as Slack holds it, so every control's current value is readable. */
    state: Record<string, Record<string, SlackInputValue>>
  }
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
  /**
   * Slack's own id for the event, so the same envelope delivered twice is
   * handled once. Optional because a caller that has no envelope id (a test, or
   * a future transport) still gets the rest of the handling.
   */
  eventId?: string
}

export interface SlackSurface {
  /** The DM's channel id. A DM has no channel id in configuration: it is opened. */
  openConversation(input: { userId: string }): Promise<{ channelId: string }>
  postMessage(input: SlackPost): Promise<{ channel: string; ts: string }>
  updateMessage(input: SlackUpdate): Promise<{ channel: string; ts: string }>
  openModal(input: SlackOpenModal): Promise<void>
  /** Replace an open modal's contents, keeping what the user already entered. */
  updateModal(input: SlackUpdateModal): Promise<void>
  postEphemeral(input: SlackEphemeral): Promise<void>
}

/** Slack's own cap on a `section` block's text; longer text is cut, not rejected. */
export const SLACK_SECTION_LIMIT = 3000
/** Slack's hard limit on modal option labels and descriptions. */
export const SLACK_OPTION_TEXT_LIMIT = 75
/** Slack's hard limit on a modal option's `value`. */
export const SLACK_OPTION_VALUE_LIMIT = 150
/** Slack's documented caps on a message: blocks per message, and characters across them. */
export const SLACK_BLOCK_LIMIT = 50
export const SLACK_MESSAGE_TEXT_BUDGET = 40_000

/** Action id for the single `Answer` button on a pending question card. */
export const ANSWER_ACTION_ID = "pisig_answer"
export const ANSWER_MODAL_CALLBACK_ID = "pisig_answer_modal"
export const CHOICE_ACTION_ID = "choice"
export const TEXT_ACTION_ID = "text"

/** Marker on an option whose preview could not be joined from the tool call. */
export const PREVIEW_UNAVAILABLE = "preview available in the terminal"
/** Shown in the modal where a single-select question's preview will appear. */
export const PREVIEW_HINT = "_Select an option to see its preview._"
/** Marker on a preview the budget cut, and on a message the budget cut. */
export const PREVIEW_TRUNCATED = "_… preview truncated_"
export const MESSAGE_TRUNCATED = "_… message truncated_"

/**
 * How many characters one option's preview may occupy, measured from this
 * repository rather than guessed; `bun run scripts/measure-preview-budget.ts`
 * re-derives it. Preview-shaped content here (fences, paragraphs of 200+
 * characters and contiguous code regions across every `.md` and `.ts` file)
 * has a median of 312 characters, a 90th percentile of 768, a 99th percentile
 * of 2,256 and a maximum of 7,473. At 1,600 about 1.6% of previews are cut.
 * One preview shows at a time, under its question in the modal, so the room
 * it has is one section's: this leaves most of `SLACK_SECTION_LIMIT` for the
 * question's own label and the cut marker.
 */
export const PREVIEW_CHARS = 1600

/**
 * The 0-based option indexes a question's control came back with, in authored
 * order: one from a radio group, many from a checkbox group. Anything that is
 * not one of this question's options is dropped rather than trusted.
 */
export function chosenIndexes(state: SlackInputValue | undefined, optionCount: number): number[] {
  const raw =
    state?.type === "checkboxes"
      ? (state.selected_options ?? []).map((option) => option.value)
      : state?.selected_option?.value !== undefined
        ? [state.selected_option.value]
        : []

  const picked: number[] = []
  for (const value of raw) {
    const index = Number.parseInt(value, 10)
    if (!Number.isInteger(index) || index < 0 || index >= optionCount) continue
    if (picked.includes(index)) continue
    picked.push(index)
  }
  return picked
}

export function questionChoiceBlockId(questionIndex: number): string {
  return `q_${questionIndex}_choice`
}

/**
 * The question a choice block names, or `undefined` for any other block. Only
 * a block this module shaped is recognised, never a parsed number on its own.
 */
export function questionIndexOfChoiceBlock(blockId: string): number | undefined {
  const match = /^q_(\d+)_choice$/.exec(blockId)
  if (!match) return undefined
  const index = Number.parseInt(match[1]!, 10)
  return Number.isSafeInteger(index) ? index : undefined
}

export function questionTextBlockId(questionIndex: number): string {
  return `q_${questionIndex}_text`
}

/** One option of a question's choice control, carrying its index as its value. */
function optionOf(opt: AskQuestion["options"][number]): {
  value: string
  text: { type: "plain_text"; text: string }
  description?: { type: "plain_text"; text: string }
} {
  return {
    value: truncatePlain(String(opt.index), SLACK_OPTION_VALUE_LIMIT),
    text: { type: "plain_text", text: truncatePlain(opt.label, SLACK_OPTION_TEXT_LIMIT) },
    ...(opt.description
      ? { description: { type: "plain_text", text: truncatePlain(opt.description, SLACK_OPTION_TEXT_LIMIT) } }
      : {}),
  }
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

/** The ephemeral answer to a click or submit on a message whose session is over. */
export const SESSION_ENDED_TEXT = "This pi session has ended — this question can no longer be answered."

/** The ephemeral answer to an action on a message no longer in the store. */
export const QUESTION_GONE_TEXT = "This question is no longer available."

/** The ephemeral answer to a message that settled in an earlier state. */
export const ALREADY_SETTLED_TEXT = "This question was already answered."

/** The ephemeral answer to an action on a message whose instance is not live. */
export const INSTANCE_OFFLINE_TEXT = "This pi session is not currently connected."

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
  const body = clampBody(input.text)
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
    { type: "section", text: { type: "mrkdwn", text: truncatePlain(`> ${firstLine(input.reply)}`, SLACK_SECTION_LIMIT) } },
  ]

  const body = clampBody(input.text)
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
    clampBody(input.text),
    input.truncated ? TRUNCATED : "",
  ]
    .filter(Boolean)
    .join("\n\n")
}

/**
 * One question rendered as markdown lines: the question and every option's
 * label with its full description. Previews are deliberately not here: they
 * follow the selection inside the answer modal, the way the terminal shows
 * one beside the highlighted option, instead of stacking every one of them
 * under the question. Returned as lines rather than a block so the caller can
 * pack them into Slack's section cap without cutting a question in half.
 */
function questionLines(q: AskQuestion): string[] {
  return [
    `*${q.question}*`,
    ...q.options.map((opt) => `• *${opt.label}*${opt.description ? `: ${opt.description}` : ""}`),
  ]
}

/**
 * Pending question DM blocks: header naming the terminal, every question of the
 * one call in authored order, and one `Answer` button. A question is rendered
 * into as many contiguous sections as it needs and never shares a section with
 * another question, so a split can only ever fall inside one question.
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

  // Leave room for the header and the button; the rest is the questions' budget,
  // spent in the two currencies Slack counts: blocks and characters.
  const budget = SLACK_MESSAGE_TEXT_BUDGET - 400
  const blockBudget = SLACK_BLOCK_LIMIT - 2
  let used = 0
  let cut = false

  for (const q of input.questions) {
    for (const group of packQuestion(questionLines(q), SLACK_SECTION_LIMIT)) {
      const text = group.join("\n")
      const room = budget - used
      if (room <= 0 || blocks.length >= blockBudget) {
        cut = true
        break
      }
      if (text.length > room) {
        const marker = `\n${MESSAGE_TRUNCATED}`
        const kept = text.slice(0, Math.max(0, room - marker.length))
        blocks.push({ type: "section", text: { type: "mrkdwn", text: `${kept}${marker}` } })
        used = budget
        cut = true
        break
      }
      blocks.push({ type: "section", text: { type: "mrkdwn", text } })
      used += text.length
    }
    if (cut) break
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

/**
 * A preview as a fenced markdown block, cut at PREVIEW_CHARS with a marker. The
 * fence is closed with the language the preview opened with so Slack renders it
 * as code even after the cut.
 */
function fence(preview: string): string[] {
  const opening = preview.match(/^```([^\n]*)\n/)
  const language = opening?.[1] ?? ""
  const body = (opening ? preview.slice(opening[0].length) : preview).replace(/```\s*$/, "").replace(/\n$/, "")
  if (body.length <= PREVIEW_CHARS) return ["```" + language, body, "```"]
  return ["```" + language, body.slice(0, PREVIEW_CHARS), "```", PREVIEW_TRUNCATED]
}

/**
 * The lines grouped into the units a block split must not separate: a fenced
 * code block is one unit and stays whole, because Slack renders markdown per
 * block and a fence split across two renders as broken code in both.
 */
function unitsOf(lines: string[]): string[][] {
  const units: string[][] = []
  let fence: string[] | undefined
  for (const line of lines) {
    if (fence) {
      fence.push(line)
      if (line.trimEnd() === "```") {
        units.push(fence)
        fence = undefined
      }
      continue
    }
    if (line.startsWith("```")) {
      fence = [line]
      continue
    }
    units.push([line])
  }
  // An unclosed fence still travels whole rather than being dropped.
  if (fence) units.push(fence)
  return units
}

/** A section's worth of one question: its lines, cut at a word boundary where a single line does not fit. */
function packQuestion(lines: string[], limit: number): string[][] {
  const blocks: string[][] = []
  let current: string[] = []
  let length = 0

  const push = (): void => {
    if (current.length > 0) blocks.push(current)
    current = []
    length = 0
  }

  for (const unit of unitsOf(lines)) {
    for (const line of unit) {
      // A prose line can outgrow one section on its own: a description has no
      // schema cap, so it is cut at a word boundary rather than truncated.
      const pieces = line.length <= limit ? [line] : pieceOf(line, limit)
      for (const piece of pieces) {
        if (current.length > 0 && length + piece.length + 1 > limit) push()
        current.push(piece)
        length += piece.length + 1
      }
    }
    // A fence closes its section, so the next unit starts on a fresh block.
    if (unit.length > 1) push()
  }
  push()
  // A blank line only separates what is around it; it never opens or closes a
  // section, because Slack refuses a section whose text is empty.
  return blocks
    .map((block) => {
      while (block.length > 0 && block[0]!.trim() === "") block.shift()
      while (block.length > 0 && block[block.length - 1]!.trim() === "") block.pop()
      return block
    })
    .filter((block) => block.length > 0)
}

/** One text line as the one or more strings that each fit inside `limit`, cut at spaces where it can. */
function pieceOf(line: string, limit: number): string[] {
  const pieces: string[] = []
  let rest = line
  while (rest.length > limit) {
    const slice = rest.slice(0, limit)
    const boundary = slice.lastIndexOf(" ")
    const end = boundary > 0 ? boundary : limit
    pieces.push(rest.slice(0, end))
    rest = rest.slice(end).replace(/^ +/, "")
  }
  if (rest.length > 0) pieces.push(rest)
  return pieces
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

/** The block id of a single-select question's preview section in the answer modal. */
export function questionPreviewBlockId(questionIndex: number): string {
  return `q_${questionIndex}_preview`
}

/**
 * The preview section under a single-select question's control: the selected
 * option's preview as a fenced block, a hint while nothing is selected, or the
 * notice that this option's preview never left the terminal. `undefined` for
 * a question that shows no preview at all.
 */
function previewSection(
  q: AskQuestion,
  selected: number | undefined,
): { type: "section"; block_id: string; text: { type: "mrkdwn"; text: string } } | undefined {
  // Multi-select shows none, matching the tool: it carries no preview there.
  if (q.multiSelect) return undefined
  // A question with nothing to preview anywhere would only gain a dead hint.
  if (!q.options.some((opt) => opt.hasPreview || (opt.preview !== undefined && opt.preview.length > 0))) {
    return undefined
  }

  const opt = selected === undefined ? undefined : q.options[selected]
  const lines =
    opt === undefined
      ? [PREVIEW_HINT]
      : opt.preview !== undefined && opt.preview.length > 0
        ? [`_${opt.label}_`, ...fence(opt.preview)]
        : [`_${PREVIEW_UNAVAILABLE} · ${opt.label}_`]
  const text = packQuestion(lines, SLACK_SECTION_LIMIT)
    .map((group) => group.join("\n"))
    .join("\n")
  return { type: "section", block_id: questionPreviewBlockId(q.index), text: { type: "mrkdwn", text } }
}

/**
 * The answer modal opened by `Answer`. Every question gets a choice control, a
 * single-select question a preview section under it, and an optional free-text
 * field; there is intentionally no decline control. `previews` names, per
 * question index, the option the preview section should show; a question left
 * out shows the hint.
 */
export function questionModal(input: {
  toolCallId: string
  questions: AskQuestion[]
  previews?: Record<number, number>
}): SlackModalView {
  const blocks: unknown[] = []
  for (const q of input.questions) {
    const selected = input.previews?.[q.index]
    blocks.push({
      type: "input",
      block_id: questionChoiceBlockId(q.index),
      optional: true,
      // A control inside an `input` block reports a change only when the block
      // says so: without this the radio's value travels at submission and
      // never as a `block_actions`, so the preview could not follow it. A
      // multi-select question has no preview and so asks for no dispatch.
      ...(q.multiSelect ? {} : { dispatch_action: true }),
      label: { type: "plain_text", text: truncatePlain(q.question, 2000) },
      element: {
        // The control matches the question: one choice for single-select, many
        // for multi-select. Each option carries its own index as its value, so
        // nothing downstream has to match on a label. The cast is what makes a
        // misspelled type a compile error rather than a view Slack refuses.
        type: (q.multiSelect ? "checkboxes" : "radio_buttons") satisfies SlackInputElementType,
        action_id: CHOICE_ACTION_ID,
        // The control opens on the option the preview shows, so the two agree
        // after an update as they did on first open.
        ...(selected !== undefined ? { initial_option: optionOf(q.options[selected]!) } : {}),
        options: q.options.map(optionOf),
      },
    })
    const preview = previewSection(q, selected)
    if (preview) blocks.push(preview)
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
    const picked = chosenIndexes(choiceState, q.options.length)

    // Single-select takes text *or* a choice, never both (upstream refuses the
    // pair), so non-blank text overrides the radio. Multi-select takes both:
    // "these two, plus this nuance" is a real answer.
    if (q.multiSelect) {
      if (picked.length === 0 && rawText.length === 0) {
        errors[choiceBlock] = "Choose at least one option or write an answer."
        continue
      }
      answers.push({
        questionIndex: q.index,
        ...(picked.length > 0 ? { optionIndexes: picked } : {}),
        ...(rawText.length > 0 ? { text: rawText } : {}),
      })
      continue
    }

    if (rawText.length > 0) {
      answers.push({ questionIndex: q.index, text: rawText })
    } else if (picked.length > 0) {
      answers.push({ questionIndex: q.index, optionIndexes: [picked[0]!] })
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

/** Question DM blocks for a message whose session ended (no button). */
export function sessionEndedBlocks(input: {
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
        text: `*Session ended* · \`${input.machine}\` · \`${input.cwd}\` · \`${input.shortSessionId}\``,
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

export function sessionEndedText(input: {
  machine: string
  shortSessionId: string
  questions: AskQuestion[]
}): string {
  const summary = input.questions.map((q) => q.question).join(" / ")
  return `Session ended · ${input.machine} · ${input.shortSessionId}: ${summary}`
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
    const first = actions[0] as
      | {
          action_id?: unknown
          value?: unknown
          block_id?: unknown
          selected_option?: { value?: unknown } | null
        }
      | undefined
    if (typeof payload.trigger_id !== "string") return undefined
    if (typeof first?.action_id !== "string") return undefined
    const channel = payload.channel as { id?: unknown } | undefined
    const message = payload.message as { ts?: unknown } | undefined
    // A choice control inside the modal reports its block and the option it
    // now holds, not a `value` of its own. What says it is inside the modal is
    // the view the payload carries: a button on a message has a `block_id`
    // too and no view, so the `block_id` alone cannot be the test.
    const view = payload.view as
      | {
          id?: unknown
          hash?: unknown
          private_metadata?: unknown
          state?: { values?: unknown }
        }
      | null
      | undefined
    // A payload from a message can carry `view: null` rather than no `view`
    // at all, which is the same thing: no modal.
    if (view != null) {
      if (
        typeof first.block_id !== "string" ||
        typeof view?.id !== "string" ||
        typeof view.hash !== "string" ||
        typeof view.private_metadata !== "string" ||
        typeof first.selected_option?.value !== "string"
      ) {
        return undefined
      }
      return {
        type: "block_actions",
        userId: user.id,
        triggerId: payload.trigger_id,
        actionId: first.action_id,
        value: first.selected_option.value,
        modal: {
          blockId: first.block_id,
          selectedValue: first.selected_option.value,
          viewId: view.id,
          hash: view.hash,
          toolCallId: view.private_metadata,
          // Slack's own reading of every control in the view, keyed by block.
          // `actions[0]` says what changed; this says what the whole form holds.
          state:
            view.state?.values && typeof view.state.values === "object"
              ? (view.state.values as Record<string, Record<string, SlackInputValue>>)
              : {},
        },
      }
    }
    if (typeof first.value !== "string") return undefined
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
 * tail of one message, never the whole notice. The marker travels inside the
 * clamped text, so a cut this side made is never silent either.
 */
function clampBody(text: string): string {
  if (text.length <= SLACK_SECTION_LIMIT) return text
  const marker = `\n${MESSAGE_TRUNCATED}`
  return `${text.slice(0, Math.max(0, SLACK_SECTION_LIMIT - marker.length))}${marker}`
}

/** The same cap for a question card, where the question text is the only content cut. */
function clamp(text: string): string {
  return text.length <= SLACK_SECTION_LIMIT ? text : text.slice(0, SLACK_SECTION_LIMIT)
}
