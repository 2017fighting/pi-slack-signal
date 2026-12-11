import { Redis } from "ioredis"
import type { Presence, QuestionRecord, Store } from "./store.ts"

/** The spec's key prefix, in db 4: 1–3 belong to other apps in this cluster. */
export const KEY_PREFIX = "pisig:"
export const PRESENCE_TTL_SECONDS = 90
/** A DM channel is remembered for as long as the app exists; a week is plenty. */
export const DM_TTL_SECONDS = 7 * 24 * 60 * 60
/** Questions live for seven days sliding so a restart never loses an open card. */
export const QUESTION_TTL_SECONDS = 7 * 24 * 60 * 60

/**
 * The store the relay process actually uses: the shared Valkey, so a restart
 * loses no decision and posts no duplicate. Every key carries the `pisig:`
 * prefix the spec assigns, so nothing here can collide with another tenant.
 */
export function valkeyStore(options: { url: string; db?: number; keyPrefix?: string }): Store {
  const redis = new Redis(options.url, { db: options.db ?? 4, lazyConnect: false, maxRetriesPerRequest: 3 })
  const prefix = options.keyPrefix ?? KEY_PREFIX

  const presenceKey = (instanceId: string): string => `${prefix}presence:${instanceId}`
  const dmKey = (userId: string): string => `${prefix}dm:${userId}`
  const questionKey = (toolCallId: string): string => `${prefix}question:${toolCallId}`

  return {
    async putPresence(presence) {
      await redis.set(presenceKey(presence.instanceId), JSON.stringify(presence), "EX", PRESENCE_TTL_SECONDS)
    },
    async listPresence() {
      const found: Presence[] = []
      let cursor = "0"
      do {
        const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}presence:*`, "COUNT", 100)
        cursor = next
        for (const key of keys) {
          const raw = await redis.get(key)
          if (!raw) continue
          try {
            found.push(JSON.parse(raw) as Presence)
          } catch {
            // A record this build cannot read cannot keep an instance live.
          }
        }
      } while (cursor !== "0")
      return found
    },
    async getPresence(instanceId) {
      const raw = await redis.get(presenceKey(instanceId))
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as Presence
      } catch {
        return undefined
      }
    },
    async touchPresence(instanceId, at) {
      const found = await this.getPresence(instanceId)
      if (!found) return
      await redis.set(
        presenceKey(instanceId),
        JSON.stringify({ ...found, heartbeatAt: at }),
        "EX",
        PRESENCE_TTL_SECONDS,
      )
    },
    async removePresence(instanceId) {
      await redis.del(presenceKey(instanceId))
    },
    async getDmChannel(userId) {
      return (await redis.get(dmKey(userId))) ?? undefined
    },
    async putDmChannel(userId, channelId) {
      await redis.set(dmKey(userId), channelId, "EX", DM_TTL_SECONDS)
    },
    async putQuestion(question) {
      await redis.set(questionKey(question.toolCallId), JSON.stringify(question), "EX", QUESTION_TTL_SECONDS)
    },
    async getQuestion(toolCallId) {
      const raw = await redis.get(questionKey(toolCallId))
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as QuestionRecord
      } catch {
        return undefined
      }
    },
  }
}
