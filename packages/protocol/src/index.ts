/**
 * The wire contract the spec's table names, append-only.
 *
 * Every frame carries `v`, and a reader accepts exactly this major version:
 * a peer that cannot speak it is refused at `hello` rather than half-understood.
 */
export const FRAME_VERSION = 1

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

export interface PingFrame extends FrameBase {
  type: "ping"
  at: number
}

export interface PongFrame extends FrameBase {
  type: "pong"
  at: number
}

/** Frames a plugin may send. */
export type PluginFrame = HelloFrame | SessionFrame | AskOpenFrame | SettledFrame | PongFrame

/** Frames a relay may send. */
export type RelayFrame = HelloOkFrame | PingFrame

export type AnyFrame = PluginFrame | RelayFrame

const PLUGIN_TYPES = new Set(["hello", "session", "ask.open", "settled", "pong"])
const RELAY_TYPES = new Set(["hello.ok", "ping"])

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

/** A frame this build understands, or `undefined` for anything else on the wire. */
export function decodePluginFrame(raw: string): PluginFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (parsed.v !== FRAME_VERSION) return undefined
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
    case "settled":
      if (!isString(parsed.instanceId) || !isString(parsed.noticeId)) return undefined
      if (!isString(parsed.sessionId) || !isString(parsed.machine) || !isString(parsed.cwd)) return undefined
      if (parsed.status !== "completed" && parsed.status !== "aborted") return undefined
      if (!isString(parsed.text) || typeof parsed.truncated !== "boolean") return undefined
      if (typeof parsed.settledAt !== "number") return undefined
      return parsed as unknown as SettledFrame
    case "pong":
      return parsed as unknown as PongFrame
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
  if (parsed.v !== FRAME_VERSION) return undefined
  if (!isString(parsed.type) || !RELAY_TYPES.has(parsed.type)) return undefined

  switch (parsed.type) {
    case "hello.ok":
      if (!isString(parsed.instanceId) || typeof parsed.heartbeatMs !== "number") return undefined
      return parsed as unknown as HelloOkFrame
    case "ping":
      return typeof parsed.at === "number" ? (parsed as unknown as PingFrame) : undefined
    default:
      return undefined
  }
}

export const PROTOCOL_VERSION = FRAME_VERSION
