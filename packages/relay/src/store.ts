import type { AskAnswerEntry, AskQuestion } from "@pi-slack-signal/protocol"

/**
 * Relay state, behind an injected interface: the tests put a memory store here,
 * the process puts the shared Valkey. Nothing else in the relay keeps state, so
 * a restart loses nothing (the spec's one contract with the operator).
 */
export interface Presence {
  instanceId: string
  machine: string
  sessionId: string
  cwd: string
  /** Unix ms of the last frame the instance sent. Liveness is this key existing. */
  heartbeatAt: number
}

export type QuestionState =
  | "pending"
  | "answered-slack"
  | "answered-terminal"
  | "cancelled-terminal"
  | "expired"

export interface QuestionRecord {
  toolCallId: string
  instanceId: string
  sessionId: string
  machine: string
  cwd: string
  channel: string
  ts: string
  state: QuestionState
  /**
   * True when a `not_found` verdict provisionally closed the card before
   * `ask.closed` arrived, so the following `ask.closed` still edits the DM
   * with the terminal's answers or cancellation.
   */
  awaitingClosed?: boolean
  questions: AskQuestion[]
  openedAt: number
  updatedAt: number
}

export interface Store {
  /** A round trip to the store: what `/healthz` reports as the Valkey ping. */
  ping(): Promise<void>
  putPresence(presence: Presence): Promise<void>
  /** Every presence record the store holds, so a silent one can be found. */
  listPresence(): Promise<Presence[]>
  getPresence(instanceId: string): Promise<Presence | undefined>
  touchPresence(instanceId: string, at: number): Promise<void>
  removePresence(instanceId: string): Promise<void>
  /** The DM the relay opened with the allowlisted user, once it has opened one. */
  getDmChannel(userId: string): Promise<string | undefined>
  putDmChannel(userId: string, channelId: string): Promise<void>
  /** Question-to-message mapping, keyed by `toolCallId`, surviving relay restarts. */
  putQuestion(question: QuestionRecord): Promise<void>
  getQuestion(toolCallId: string): Promise<QuestionRecord | undefined>
  /**
   * Every question record the store holds, so an ended instance's pending
   * messages can be found without knowing their tool call ids.
   */
  listQuestions(): Promise<QuestionRecord[]>
  /**
   * The answers a modal submission carries, from the moment Slack accepts them
   * until the plugin's verdict says which ones won. A restart in that window is
   * what makes this a stored record rather than a field on the relay.
   */
  putSubmission(submission: SubmissionRecord): Promise<void>
  /**
   * Take a submission's answers, so exactly one verdict acts on them: a verdict
   * redelivered after a restart edits the DM once and never answers twice.
   */
  takeSubmission(requestId: string): Promise<SubmissionRecord | undefined>
  /**
   * A thread reply, from the moment the relay forwards it until the plugin's ack
   * settles it. Without this record a restart loses both the reply and the
   * context the DM edit needs.
   */
  putPendingReply(reply: PendingReplyRecord): Promise<void>
  getPendingReply(replyId: string): Promise<PendingReplyRecord | undefined>
  /** Take a pending reply, so one ack consumes it and a replay finds it gone. */
  takePendingReply(replyId: string): Promise<PendingReplyRecord | undefined>
  /** The replies an instance is still owed an ack for, by its id. */
  listPendingReplies(instanceId: string): Promise<PendingReplyRecord[]>
  /** Notice-to-message mapping, keyed by `noticeId`, so a reply can find its thread. */
  putNotice(notice: NoticeRecord): Promise<void>
  getNotice(noticeId: string): Promise<NoticeRecord | undefined>
  /**
   * Consume a notice's one reply: `settled` -> `continued`, and only that move.
   * Returns true for the caller that won, so two replies cannot both be accepted.
   */
  consumeNotice(noticeId: string, reply: string, at: number): Promise<boolean>
  /** What a DM thread belongs to, so a thread reply knows what it replied to. */
  getThreadOwner(channel: string, ts: string): Promise<ThreadOwner | undefined>
  /**
   * Claim one Slack event id. True for the delivery that wins, false for a
   * redelivery of the same event, so a socket-level retry cannot be handled
   * twice. The claim expires after `DEDUPE_TTL_SECONDS`.
   */
  claimEvent(eventId: string, at: number): Promise<boolean>
}

/**
 * A posted settled notice. `settled` is the only state a reply is accepted in:
 * the one-shot chance is spent by whoever consumes it first.
 */
export interface NoticeRecord {
  noticeId: string
  instanceId: string
  sessionId: string
  machine: string
  cwd: string
  channel: string
  ts: string
  status: "completed" | "aborted"
  /** The run's final text as posted, so an edit can keep the body it replaced. */
  text: string
  truncated: boolean
  state: "settled" | "continued"
  /** The accepted reply's first line, kept so the DM edit can show it. */
  reply?: string
  settledAt: number
  updatedAt: number
}

/** What a DM thread belongs to, so a thread reply knows what it replied to. */
export type ThreadOwner = { kind: "question"; toolCallId: string } | { kind: "notice"; noticeId: string }

/** The answers Slack submitted for one question, waiting for the plugin's verdict. */
export interface SubmissionRecord {
  requestId: string
  toolCallId: string
  instanceId: string
  /** Who submitted, so a refusal is told to the person who clicked. */
  userId: string
  answers: AskAnswerEntry[]
  createdAt: number
}

/** One thread reply, waiting for the plugin's ack. */
export interface PendingReplyRecord {
  replyId: string
  instanceId: string
  noticeId: string
  /** The reply's own Slack `ts` in the notice's thread. */
  replyTs: string
  userId: string
  text: string
  createdAt: number
}

export function memoryStore(): Store {
  const presence = new Map<string, Presence>()
  const dms = new Map<string, string>()
  const questions = new Map<string, QuestionRecord>()
  const notices = new Map<string, NoticeRecord>()
  const threads = new Map<string, ThreadOwner>()
  const events = new Map<string, number>()
  const submissions = new Map<string, SubmissionRecord>()
  const pendingReplies = new Map<string, PendingReplyRecord>()
  return {
    async ping() {
      // The memory store is in-process: reaching it is the whole check.
    },
    async putPresence(next) {
      presence.set(next.instanceId, { ...next })
    },
    async listPresence() {
      return [...presence.values()].map((found) => ({ ...found }))
    },
    async getPresence(instanceId) {
      const found = presence.get(instanceId)
      return found ? { ...found } : undefined
    },
    async touchPresence(instanceId, at) {
      const found = presence.get(instanceId)
      if (found) found.heartbeatAt = at
    },
    async removePresence(instanceId) {
      presence.delete(instanceId)
    },
    async getDmChannel(userId) {
      return dms.get(userId)
    },
    async putDmChannel(userId, channelId) {
      dms.set(userId, channelId)
    },
    async putQuestion(next) {
      questions.set(next.toolCallId, structuredClone(next))
      threads.set(`${next.channel}:${next.ts}`, { kind: "question", toolCallId: next.toolCallId })
    },
    async getQuestion(toolCallId) {
      const found = questions.get(toolCallId)
      return found ? structuredClone(found) : undefined
    },
    async listQuestions() {
      return [...questions.values()].map((found) => structuredClone(found))
    },
    async putSubmission(next) {
      submissions.set(next.requestId, structuredClone(next))
    },
    async takeSubmission(requestId) {
      const found = submissions.get(requestId)
      submissions.delete(requestId)
      return found ? structuredClone(found) : undefined
    },
    async putPendingReply(next) {
      pendingReplies.set(next.replyId, structuredClone(next))
    },
    async getPendingReply(replyId) {
      const found = pendingReplies.get(replyId)
      return found ? structuredClone(found) : undefined
    },
    async takePendingReply(replyId) {
      const found = pendingReplies.get(replyId)
      pendingReplies.delete(replyId)
      return found ? structuredClone(found) : undefined
    },
    async listPendingReplies(instanceId) {
      return [...pendingReplies.values()]
        .filter((found) => found.instanceId === instanceId)
        .map((found) => structuredClone(found))
    },
    async putNotice(next) {
      notices.set(next.noticeId, structuredClone(next))
      threads.set(`${next.channel}:${next.ts}`, { kind: "notice", noticeId: next.noticeId })
    },
    async getNotice(noticeId) {
      const found = notices.get(noticeId)
      return found ? structuredClone(found) : undefined
    },
    async consumeNotice(noticeId, reply, at) {
      const found = notices.get(noticeId)
      if (!found || found.state !== "settled") return false
      notices.set(noticeId, { ...found, state: "continued", reply, updatedAt: at })
      return true
    },
    async getThreadOwner(channel, ts) {
      const found = threads.get(`${channel}:${ts}`)
      return found ? { ...found } : undefined
    },
    async claimEvent(eventId, at) {
      if (events.has(eventId)) return false
      events.set(eventId, at)
      return true
    },
  }
}
