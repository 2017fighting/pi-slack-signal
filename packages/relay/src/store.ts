import type { AskQuestion } from "@pi-slack-signal/protocol"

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
  questions: AskQuestion[]
  openedAt: number
  updatedAt: number
}

export interface Store {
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
}

export function memoryStore(): Store {
  const presence = new Map<string, Presence>()
  const dms = new Map<string, string>()
  const questions = new Map<string, QuestionRecord>()
  return {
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
    },
    async getQuestion(toolCallId) {
      const found = questions.get(toolCallId)
      return found ? structuredClone(found) : undefined
    },
  }
}
