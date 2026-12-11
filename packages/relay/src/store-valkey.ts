import { Redis } from "ioredis"
import type {
  NoticeRecord,
  PendingReplyRecord,
  Presence,
  QuestionRecord,
  Store,
  SubmissionRecord,
  ThreadOwner,
} from "./store.ts"

/** The spec's key prefix, in db 4: 1–3 belong to other apps in this cluster. */
export const KEY_PREFIX = "pisig:"
export const PRESENCE_TTL_SECONDS = 90
/** A DM channel is remembered for as long as the app exists; a week is plenty. */
export const DM_TTL_SECONDS = 7 * 24 * 60 * 60
/** Questions live for seven days sliding so a restart never loses an open card. */
export const QUESTION_TTL_SECONDS = 7 * 24 * 60 * 60
/** A notice outlives its run by a week, so a reply the next day still finds its thread. */
export const NOTICE_TTL_SECONDS = 7 * 24 * 60 * 60
/**
 * How long a Slack event id is remembered. Slack retries within minutes, so an
 * hour is ample and keeps the key space small.
 */
export const DEDUPE_TTL_SECONDS = 60 * 60

/**
 * How long an answer in flight is remembered. A submission or a reply is owed
 * an answer within the seconds the plugin takes to decide, so a quarter of an
 * hour covers a restart and leaves nothing behind for a reply nobody sent.
 */
export const PENDING_TTL_SECONDS = 15 * 60

/**
 * A client on the same server as the store, for the one test that reads keys
 * back. Nothing in the relay itself uses it: the store is the only door.
 */
export function valkeyClient(options: { url: string; db?: number; lazyConnect?: boolean }): Redis {
  return new Redis(options.url, {
    db: options.db ?? 4,
    lazyConnect: options.lazyConnect ?? false,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
  })
}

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
  const noticeKey = (noticeId: string): string => `${prefix}notice:${noticeId}`
  const threadKey = (channel: string, ts: string): string => `${prefix}thread:${channel}:${ts}`
  const eventKey = (eventId: string): string => `${prefix}dedupe:${eventId}`
  const submissionKey = (requestId: string): string => `${prefix}submission:${requestId}`
  const pendingReplyKey = (replyId: string): string => `${prefix}reply:${replyId}`

  /** Take-and-delete in one round trip, so two readers cannot both win a record. */
  const takeJson = async <T>(key: string): Promise<T | undefined> => {
    const raw = await redis.eval(
      "local value = redis.call('GET', KEYS[1]) redis.call('DEL', KEYS[1]) return value",
      1,
      key,
    )
    if (typeof raw !== "string") return undefined
    try {
      return JSON.parse(raw) as T
    } catch {
      return undefined
    }
  }

  /** Every readable record under one prefix, so a reconnect can find what it owes. */
  const listJson = async <T>(pattern: string, belongs: (record: T) => boolean): Promise<T[]> => {
    const found: T[] = []
    let cursor = "0"
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100)
      cursor = next
      for (const key of keys) {
        const raw = await redis.get(key)
        if (!raw) continue
        try {
          const record = JSON.parse(raw) as T
          if (belongs(record)) found.push(record)
        } catch {
          // A record this build cannot read is not one it can answer either.
        }
      }
    } while (cursor !== "0")
    return found
  }

  return {
    async ping() {
      await redis.ping()
    },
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
      await redis.set(
        threadKey(question.channel, question.ts),
        JSON.stringify({ kind: "question", toolCallId: question.toolCallId }),
        "EX",
        QUESTION_TTL_SECONDS,
      )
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
    async listQuestions() {
      const found: QuestionRecord[] = []
      let cursor = "0"
      do {
        const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}question:*`, "COUNT", 100)
        cursor = next
        for (const key of keys) {
          const raw = await redis.get(key)
          if (!raw) continue
          try {
            found.push(JSON.parse(raw) as QuestionRecord)
          } catch {
            // A record this build cannot read cannot be answered either.
          }
        }
      } while (cursor !== "0")
      return found
    },
    async putSubmission(submission) {
      await redis.set(submissionKey(submission.requestId), JSON.stringify(submission), "EX", PENDING_TTL_SECONDS)
    },
    async takeSubmission(requestId) {
      return takeJson<SubmissionRecord>(submissionKey(requestId))
    },
    async putPendingReply(reply) {
      await redis.set(pendingReplyKey(reply.replyId), JSON.stringify(reply), "EX", PENDING_TTL_SECONDS)
    },
    async getPendingReply(replyId) {
      const raw = await redis.get(pendingReplyKey(replyId))
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as PendingReplyRecord
      } catch {
        return undefined
      }
    },
    async takePendingReply(replyId) {
      return takeJson<PendingReplyRecord>(pendingReplyKey(replyId))
    },
    async listPendingReplies(instanceId) {
      return listJson<PendingReplyRecord>(`${prefix}reply:*`, (record) => record.instanceId === instanceId)
    },
    async putNotice(notice) {
      await redis.set(noticeKey(notice.noticeId), JSON.stringify(notice), "EX", NOTICE_TTL_SECONDS)
      await redis.set(
        threadKey(notice.channel, notice.ts),
        JSON.stringify({ kind: "notice", noticeId: notice.noticeId }),
        "EX",
        NOTICE_TTL_SECONDS,
      )
    },
    async getNotice(noticeId) {
      const raw = await redis.get(noticeKey(noticeId))
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as NoticeRecord
      } catch {
        return undefined
      }
    },
    async consumeNotice(noticeId, reply, at) {
      // Two Slack deliveries can race; the compare-and-swap is what makes
      // "exactly once" true even when the relay runs more than one copy.
      const key = noticeKey(noticeId)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const raw = await redis.get(key)
        if (!raw) return false
        const found = JSON.parse(raw) as NoticeRecord
        if (found.state !== "settled") return false
        const next: NoticeRecord = { ...found, state: "continued", reply, updatedAt: at }
        const swapped = await redis.eval(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then " +
            "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) return 1 else return 0 end",
          1,
          key,
          raw,
          JSON.stringify(next),
          String(NOTICE_TTL_SECONDS),
        )
        if (swapped === 1) return true
      }
      return false
    },
    async getThreadOwner(channel, ts) {
      const raw = await redis.get(threadKey(channel, ts))
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as ThreadOwner
      } catch {
        return undefined
      }
    },
    async claimEvent(eventId) {
      // SET NX is the claim: the first delivery wins it, every redelivery loses.
      const claimed = await redis.set(eventKey(eventId), "1", "EX", DEDUPE_TTL_SECONDS, "NX")
      return claimed === "OK"
    },
  }
}
