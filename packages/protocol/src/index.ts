/**
 * The wire contract the spec's table names, append-only.
 *
 * Every frame carries `v`. The version names the frame *shape*: 2 adds an
 * optional `preview` body to an ask option, which was the whole of the change
 * ticket 04 needed and added no frame type; 3 adds the relay's `revoked` frame,
 * which is a new type and therefore a new shape. A reader accepts every version
 * from `MIN_FRAME_VERSION` up to `FRAME_VERSION`, because an older frame is a
 * valid subset of the newer shape (append-only); a peer speaking a higher
 * version than this build is refused at `hello` rather than half-understood.
 */
export const FRAME_VERSION = 3
/** The oldest frame shape this build still reads. */
export const MIN_FRAME_VERSION = 1

/** Close codes a peer uses for a frame it will refuse again if sent again. */
export const CLOSE_UNAUTHORIZED = 4401
export const CLOSE_PROTOCOL = 4406

export interface FrameBase {
  v: typeof FRAME_VERSION
}

/** The first frame on every socket: it names the instance and presents the token. */
export interface HelloFrame extends FrameBase {
  type: "hello"
  token: string
  instanceId: string
  machine: string
  sessionId: string
  cwd: string
}

export interface HelloOkFrame extends FrameBase {
  type: "hello.ok"
  instanceId: string
  /** How often the relay expects a `ping`, so the extension can match it. */
  heartbeatMs: number
  serverVersion: string
}

/** One session of one instance. Sent after `hello.ok`, and again on a reconnect. */
export interface SessionFrame extends FrameBase {
  type: "session"
  instanceId: string
  sessionId: string
  machine: string
  cwd: string
  name: string | null
}

export type SettledStatus = "completed" | "aborted"

/** A run finished and pi will not continue on its own: the one thing this ticket posts. */
export interface SettledFrame extends FrameBase {
  type: "settled"
  instanceId: string
  noticeId: string
  sessionId: string
  machine: string
  cwd: string
  status: SettledStatus
  /** The run's last assistant text, already capped at PISIG_NOTICE_CHARS by the plugin. */
  text: string
  /** Whether `text` is a prefix of the run's text, so the relay can say so. */
  truncated: boolean
  settledAt: number
}

export interface AskOption {
  /** 0-based index into the question's options, matching upstream's `optionIndexes`. */
  index: number
  label: string
  description: string
  hasPreview: boolean
  /** Optional markdown preview body, attached by later tickets without reshaping this frame. */
  preview?: string
}

export interface AskQuestion {
  /** 0-based index into the questionnaire, matching upstream's `questionIndex`. */
  index: number
  question: string
  header: string
  multiSelect: boolean
  options: AskOption[]
}

/** A questionnaire still open after the configured delay: one DM message per tool call. */
export interface AskOpenFrame extends FrameBase {
  type: "ask.open"
  instanceId: string
  sessionId: string
  machine: string
  cwd: string
  toolCallId: string
  questions: AskQuestion[]
  openedAt: number
}

/** One question's answer in upstream `rpiv:ask-user:answer` shape. */
export interface AskAnswerEntry {
  questionIndex: number
  optionIndexes?: number[]
  text?: string
  notes?: string
}

/** Relay -> plugin: forward the user's modal submission untouched to the question plugin. */
export interface AskAnswerFrame extends FrameBase {
  type: "ask.answer"
  instanceId: string
  toolCallId: string
  requestId: string
  answers: AskAnswerEntry[]
  globalNote?: string
}

/** Rejection codes emitted by `rpiv:ask-user:answer-result`. */
export type AskVerdictCode = "not_found" | "invalid_payload" | "invalid_answer" | "unsupported_host"

/** Plugin -> relay: the question plugin's authoritative verdict for one `ask.answer`. */
export interface AskVerdictFrame extends FrameBase {
  type: "ask.verdict"
  instanceId: string
  toolCallId: string
  requestId: string
  ok: boolean
  code?: AskVerdictCode
  reason?: string
}

export type AskClosedOutcome = "answered" | "cancelled" | "unknown"

/** One question's resolved answer from `tool_result`'s `QuestionnaireResult`. */
export interface AskClosedAnswer {
  questionIndex: number
  /** Chosen option labels for multi-select questions, in authored order. */
  selected?: string[]
  /** Chosen label (`option`), custom text (`custom`), or optional custom text (`multi`). */
  answer?: string | null
  notes?: string
}

/** Plugin -> relay: a posted questionnaire closed in the terminal. */
export interface AskClosedFrame extends FrameBase {
  type: "ask.closed"
  instanceId: string
  toolCallId: string
  outcome: AskClosedOutcome
  answers?: AskClosedAnswer[]
  closedAt: number
}

/**
 * Plugin -> relay: this session is over, so every pending message of the
 * instance stops being answerable. The relay expires them and drops the
 * presence record; the plugin closes its socket right after this frame.
 */
export interface SessionEndFrame extends FrameBase {
  type: "session.end"
  instanceId: string
  sessionId: string
  /** pi's own shutdown reason: `quit`, `reload`, `new`, `resume` or `fork`. */
  reason: string
  endedAt: number
}

export interface PingFrame extends FrameBase {
  type: "ping"
  at: number
}

/** Relay -> plugin: the user's one reply under a settled notice, as text. */
export interface ReplyFrame extends FrameBase {
  type: "reply"
  instanceId: string
  noticeId: string
  sessionId: string
  /** Unique per attempt, so an ack is matched to the reply that caused it. */
  replyId: string
  /** Slack's own `ts` for the reply, for logs only. */
  replyTs: string
  /** The reply, verbatim. It is a user message and never parsed as a command. */
  text: string
}

/**
 * Why a reply was refused. `expired` covers both a running instance and a
 * finished session: from the notice's point of view the one-shot chance is gone.
 */
export type ReplyAckCode = "consumed" | "expired" | "not_found"

/** Plugin -> relay: the plugin's authoritative verdict for one `reply`. */
export interface ReplyAckFrame extends FrameBase {
  type: "reply.ack"
  instanceId: string
  noticeId: string
  replyId: string
  ok: boolean
  code?: ReplyAckCode
  reason?: string
}

export interface PongFrame extends FrameBase {
  type: "pong"
  at: number
}

/**
 * Relay -> plugin: the relay will no longer accept this instance's frames, so
 * the plugin stops mirroring for the rest of the session. `reason` is the
 * operator-facing word `/signal:status` repeats.
 */
export interface RevokedFrame extends FrameBase {
  type: "revoked"
  instanceId: string
  reason: RevokedReason
}

/**
 * Why the relay revoked a token. `token_rotated` is the operator rotation of
 * `PISIG_TOKEN`; `unauthorized` is a token the relay never accepted.
 */
export type RevokedReason = "token_rotated" | "unauthorized"

/** Frames a plugin may send. */
export type PluginFrame =
  | HelloFrame
  | SessionFrame
  | AskOpenFrame
  | AskVerdictFrame
  | AskClosedFrame
  | SettledFrame
  | ReplyAckFrame
  | SessionEndFrame
  | PongFrame

/** Frames a relay may send. */
export type RelayFrame = HelloOkFrame | AskAnswerFrame | ReplyFrame | PingFrame | RevokedFrame

export type AnyFrame = PluginFrame | RelayFrame

const PLUGIN_TYPES = new Set([
  "hello",
  "session",
  "ask.open",
  "ask.verdict",
  "ask.closed",
  "settled",
  "reply.ack",
  "session.end",
  "pong",
])
const RELAY_TYPES = new Set(["hello.ok", "ask.answer", "reply", "ping", "revoked"])
const REVOKED_REASONS = new Set<RevokedReason>(["token_rotated", "unauthorized"])
const VERDICT_CODES = new Set<AskVerdictCode>(["not_found", "invalid_payload", "invalid_answer", "unsupported_host"])
const CLOSED_OUTCOMES = new Set<AskClosedOutcome>(["answered", "cancelled", "unknown"])
const REPLY_ACK_CODES = new Set<ReplyAckCode>(["consumed", "expired", "not_found"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isString(value: unknown): value is string {
  return typeof value === "string"
}

function isAskOption(value: unknown): value is AskOption {
  if (!isRecord(value)) return false
  if (typeof value.index !== "number" || !Number.isInteger(value.index) || value.index < 0) return false
  if (!isString(value.label) || !isString(value.description)) return false
  if (typeof value.hasPreview !== "boolean") return false
  if (value.preview !== undefined && !isString(value.preview)) return false
  return true
}

function isAskQuestion(value: unknown): value is AskQuestion {
  if (!isRecord(value)) return false
  if (typeof value.index !== "number" || !Number.isInteger(value.index) || value.index < 0) return false
  if (!isString(value.question) || !isString(value.header)) return false
  if (typeof value.multiSelect !== "boolean") return false
  if (!Array.isArray(value.options) || !value.options.every(isAskOption)) return false
  return true
}

function isAskAnswerEntry(value: unknown): value is AskAnswerEntry {
  if (!isRecord(value)) return false
  if (typeof value.questionIndex !== "number" || !Number.isInteger(value.questionIndex) || value.questionIndex < 0) {
    return false
  }
  if (
    value.optionIndexes !== undefined &&
    (!Array.isArray(value.optionIndexes) ||
      !value.optionIndexes.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0))
  ) {
    return false
  }
  if (value.text !== undefined && !isString(value.text)) return false
  if (value.notes !== undefined && !isString(value.notes)) return false
  return true
}

function isVerdictCode(value: unknown): value is AskVerdictCode {
  return isString(value) && VERDICT_CODES.has(value as AskVerdictCode)
}

function isClosedOutcome(value: unknown): value is AskClosedOutcome {
  return isString(value) && CLOSED_OUTCOMES.has(value as AskClosedOutcome)
}

function isAskClosedAnswer(value: unknown): value is AskClosedAnswer {
  if (!isRecord(value)) return false
  if (typeof value.questionIndex !== "number" || !Number.isInteger(value.questionIndex) || value.questionIndex < 0) {
    return false
  }
  if (value.selected !== undefined && (!Array.isArray(value.selected) || !value.selected.every(isString))) {
    return false
  }
  if (value.answer !== undefined && value.answer !== null && !isString(value.answer)) return false
  if (value.notes !== undefined && !isString(value.notes)) return false
  return true
}

/** A version this build reads: current or older, never a newer shape it cannot know. */
function isFrameVersion(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_FRAME_VERSION &&
    value <= FRAME_VERSION
  )
}

/** A frame this build understands, or `undefined` for anything else on the wire. */
export function decodePluginFrame(raw: string): PluginFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (!isFrameVersion(parsed.v)) return undefined
  if (!isString(parsed.type) || !PLUGIN_TYPES.has(parsed.type)) return undefined

  switch (parsed.type) {
    case "hello":
      if (!isString(parsed.token) || !isString(parsed.instanceId) || !isString(parsed.machine)) return undefined
      if (!isString(parsed.sessionId) || !isString(parsed.cwd)) return undefined
      return parsed as unknown as HelloFrame
    case "session":
      if (!isString(parsed.instanceId) || !isString(parsed.sessionId)) return undefined
      if (!isString(parsed.machine) || !isString(parsed.cwd)) return undefined
      if (!(parsed.name === null || isString(parsed.name))) return undefined
      return parsed as unknown as SessionFrame
    case "ask.open":
      if (!isString(parsed.instanceId) || !isString(parsed.sessionId)) return undefined
      if (!isString(parsed.machine) || !isString(parsed.cwd) || !isString(parsed.toolCallId)) return undefined
      if (!Array.isArray(parsed.questions) || parsed.questions.length === 0) return undefined
      if (!parsed.questions.every(isAskQuestion)) return undefined
      if (typeof parsed.openedAt !== "number") return undefined
      return parsed as unknown as AskOpenFrame
    case "ask.verdict":
      if (!isString(parsed.instanceId) || !isString(parsed.toolCallId) || !isString(parsed.requestId)) return undefined
      if (typeof parsed.ok !== "boolean") return undefined
      if (parsed.code !== undefined && !isVerdictCode(parsed.code)) return undefined
      if (parsed.reason !== undefined && !isString(parsed.reason)) return undefined
      return parsed as unknown as AskVerdictFrame
    case "ask.closed":
      if (!isString(parsed.instanceId) || !isString(parsed.toolCallId)) return undefined
      if (!isClosedOutcome(parsed.outcome)) return undefined
      if (
        parsed.answers !== undefined &&
        (!Array.isArray(parsed.answers) || !parsed.answers.every(isAskClosedAnswer))
      ) {
        return undefined
      }
      if (typeof parsed.closedAt !== "number") return undefined
      return parsed as unknown as AskClosedFrame
    case "settled":
      if (!isString(parsed.instanceId) || !isString(parsed.noticeId)) return undefined
      if (!isString(parsed.sessionId) || !isString(parsed.machine) || !isString(parsed.cwd)) return undefined
      if (parsed.status !== "completed" && parsed.status !== "aborted") return undefined
      if (!isString(parsed.text) || typeof parsed.truncated !== "boolean") return undefined
      if (typeof parsed.settledAt !== "number") return undefined
      return parsed as unknown as SettledFrame
    case "reply.ack":
      if (!isString(parsed.instanceId) || !isString(parsed.noticeId) || !isString(parsed.replyId)) return undefined
      if (typeof parsed.ok !== "boolean") return undefined
      if (parsed.code !== undefined && !REPLY_ACK_CODES.has(parsed.code as ReplyAckCode)) return undefined
      if (parsed.reason !== undefined && !isString(parsed.reason)) return undefined
      return parsed as unknown as ReplyAckFrame
    case "session.end":
      if (!isString(parsed.instanceId) || !isString(parsed.sessionId) || !isString(parsed.reason)) return undefined
      if (typeof parsed.endedAt !== "number") return undefined
      return parsed as unknown as SessionEndFrame
    case "pong":
      return typeof parsed.at === "number" ? (parsed as unknown as PongFrame) : undefined
    default:
      return undefined
  }
}

/** A frame this build understands, or `undefined` for anything else on the wire. */
export function decodeRelayFrame(raw: string): RelayFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (!isFrameVersion(parsed.v)) return undefined
  if (!isString(parsed.type) || !RELAY_TYPES.has(parsed.type)) return undefined

  switch (parsed.type) {
    case "hello.ok":
      if (!isString(parsed.instanceId) || typeof parsed.heartbeatMs !== "number" || !isString(parsed.serverVersion)) {
        return undefined
      }
      return parsed as unknown as HelloOkFrame
    case "ask.answer":
      if (!isString(parsed.instanceId) || !isString(parsed.toolCallId) || !isString(parsed.requestId)) return undefined
      if (!Array.isArray(parsed.answers) || !parsed.answers.every(isAskAnswerEntry)) return undefined
      if (parsed.globalNote !== undefined && !isString(parsed.globalNote)) return undefined
      return parsed as unknown as AskAnswerFrame
    case "reply":
      if (!isString(parsed.instanceId) || !isString(parsed.noticeId) || !isString(parsed.sessionId)) return undefined
      if (!isString(parsed.replyId) || !isString(parsed.replyTs) || !isString(parsed.text)) return undefined
      return parsed as unknown as ReplyFrame
    case "ping":
      return typeof parsed.at === "number" ? (parsed as unknown as PingFrame) : undefined
    case "revoked":
      if (!isString(parsed.instanceId) || !isString(parsed.reason)) return undefined
      if (!REVOKED_REASONS.has(parsed.reason as RevokedReason)) return undefined
      return parsed as unknown as RevokedFrame
    default:
      return undefined
  }
}

export const PROTOCOL_VERSION = FRAME_VERSION
