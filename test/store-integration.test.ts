import { afterAll, describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEDUPE_TTL_SECONDS,
  KEY_PREFIX,
  NOTICE_TTL_SECONDS,
  PENDING_TTL_SECONDS,
  QUESTION_TTL_SECONDS,
  valkeyClient,
  valkeyStore,
} from "../packages/relay/src/store-valkey.ts"
import type { QuestionRecord, Store } from "../packages/relay/src/store.ts"

/**
 * The same store operations the harness runs against the memory store, run
 * against a server that speaks the Valkey protocol — a real Valkey when
 * `VALKEY_URL` names one, otherwise a local `redis-server` on a free port.
 * With neither reachable the whole file skips: a missing server is not a
 * failure, and the run says which of the two happened.
 *
 * The decision is made here, at load time, and not in `beforeAll`: a skip is
 * only a skip if `test.skipIf` sees it when the test is registered. A body
 * that returns early while the name says "skipped" is a test bun counts as a
 * pass, which is the one report a reader cannot trust.
 */
interface Server {
  store: Store
  redis: ReturnType<typeof valkeyClient>
  /** What the ticket's report names: valkey, redis-server or "did not run". */
  kind: "valkey" | "redis-server" | "none"
  close(): Promise<void>
}

let server: Server | undefined
let started: ChildProcess | undefined
let dir: string | undefined

/** A free port, so a running local Redis never collides with the test's. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") })
  const port = probe.port
  await probe.stop(true)
  if (port === undefined) throw new Error("no free port")
  return port
}

function commandExists(command: string): boolean {
  const found = Bun.spawnSync(["/usr/bin/env", "sh", "-c", `command -v ${command}`], {
    stdout: "pipe",
    stderr: "pipe",
  })
  return found.exitCode === 0
}

async function reachable(url: string): Promise<boolean> {
  const probe = valkeyClient({ url, db: 15, lazyConnect: true })
  // A probe that finds nothing must not report the miss as an unhandled error.
  probe.on("error", () => undefined)
  try {
    await probe.connect()
    await probe.ping()
    await probe.quit()
    return true
  } catch {
    probe.disconnect()
    return false
  }
}

async function startServer(): Promise<void> {
  const configured = process.env.VALKEY_URL?.trim()
  if (configured && (await reachable(configured))) {
    const redis = valkeyClient({ url: configured, db: 15 })
    server = { store: valkeyStore({ url: configured, db: 15 }), redis, kind: "valkey", close: async () => {
      await redis.flushdb()
      await redis.quit()
    } }
    return
  }

  if (!commandExists("redis-server")) return

  const port = await freePort()
  dir = mkdtempSync(join(tmpdir(), "pisig-redis-"))
  started = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no", "--dir", dir], {
    stdio: "ignore",
  })
  const url = `redis://127.0.0.1:${port}`
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    if (await reachable(url)) break
    await Bun.sleep(50)
  }
  if (!(await reachable(url))) {
    started.kill()
    return
  }
  const redis = valkeyClient({ url, db: 15 })
  server = {
    store: valkeyStore({ url, db: 15 }),
    redis,
    kind: "redis-server",
    close: async () => {
      await redis.flushdb()
      await redis.quit()
      started?.kill()
    },
  }
}

// Awaited at the top level, before any test is registered, so `test.skipIf`
// below knows the answer. `beforeAll` would decide too late to skip.
await startServer()

/** The reason this run has no server, when it has none. */
const noServer = server ? undefined : " [skipped: no server]"

/** A store test, or a skipped one that says why in its name. */
const serverTest = (name: string, run: () => Promise<void>): void => {
  test.skipIf(!server)(`${name}${noServer ?? ""}`, async () => {
    await run()
  })
}

describe("the store against a real server", () => {
  afterAll(async () => {
    await server?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }, 20_000)

  serverTest("reports the server this suite ran against", async () => {
    expect(["valkey", "redis-server"]).toContain(server!.kind)
    console.log(`store integration: ran against ${server!.kind}`)
  })

  serverTest("keeps a question under the spec's key and TTL, readable from a fresh client", async () => {
    const store = server!.store
    const record: QuestionRecord = {
      toolCallId: "call-integration-1",
      instanceId: "dev-box:1",
      sessionId: "s1",
      machine: "dev-box",
      cwd: "/workspace/demo",
      channel: "D1",
      ts: "1.000100",
      state: "pending",
      questions: [],
      openedAt: 1,
      updatedAt: 1,
    }
    await store.putQuestion(record)

    expect(await store.getQuestion("call-integration-1")).toEqual(record)
    expect(await server!.redis.get(`${KEY_PREFIX}question:call-integration-1`)).not.toBeNull()

    // A seven-day sliding TTL, not a permanent key: the message it points at is
    // useless a week later, and stale state must not accumulate.
    const ttl = await server!.redis.ttl(`${KEY_PREFIX}question:call-integration-1`)
    expect(ttl).toBeGreaterThan(QUESTION_TTL_SECONDS - 60)
    expect(ttl).toBeLessThanOrEqual(QUESTION_TTL_SECONDS)

    // The thread pointer is written with the question in one call.
    expect(await store.getThreadOwner("D1", "1.000100")).toEqual({ kind: "question", toolCallId: "call-integration-1" })
  })

  serverTest("claims an event id once and answers a redelivery without the claim", async () => {
    const store = server!.store
    expect(await store.claimEvent("Ev-integration", 1)).toBe(true)
    expect(await store.claimEvent("Ev-integration", 2)).toBe(false)

    const ttl = await server!.redis.ttl(`${KEY_PREFIX}dedupe:Ev-integration`)
    expect(ttl).toBeGreaterThan(DEDUPE_TTL_SECONDS - 60)
    expect(ttl).toBeLessThanOrEqual(DEDUPE_TTL_SECONDS)
  })

  serverTest("consumes a notice's one reply exactly once, even when two callers race", async () => {
    const store = server!.store
    await store.putNotice({
      noticeId: "notice-integration-1",
      instanceId: "dev-box:1",
      sessionId: "s1",
      machine: "dev-box",
      cwd: "/workspace/demo",
      channel: "D1",
      ts: "2.000100",
      status: "completed",
      text: "done",
      truncated: false,
      state: "settled",
      settledAt: 1,
      updatedAt: 1,
    })

    const results = await Promise.all([
      store.consumeNotice("notice-integration-1", "first", 2),
      store.consumeNotice("notice-integration-1", "second", 3),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await store.getNotice("notice-integration-1"))?.state).toBe("continued")

    const ttl = await server!.redis.ttl(`${KEY_PREFIX}notice:notice-integration-1`)
    expect(ttl).toBeGreaterThan(NOTICE_TTL_SECONDS - 60)
  })

  serverTest("lists questions and presence so an ended instance can be found and expired", async () => {
    const store = server!.store
    await store.putPresence({ instanceId: "dev-box:9", machine: "dev-box", sessionId: "s9", cwd: "/x", heartbeatAt: 5 })
    expect((await store.listPresence()).map((p) => p.instanceId)).toContain("dev-box:9")
    expect((await store.listQuestions()).map((q) => q.toolCallId)).toContain("call-integration-1")

    await store.removePresence("dev-box:9")
    expect(await store.getPresence("dev-box:9")).toBeUndefined()
  })

  serverTest("keeps an answer in flight under the spec's prefix and TTL, taken exactly once", async () => {
    const store = server!.store
    await store.putSubmission({
      requestId: "req-integration-1",
      toolCallId: "call-integration-1",
      instanceId: "dev-box:1",
      userId: "U0ALLOWLIST",
      answers: [{ questionIndex: 0, optionIndexes: [1] }],
      createdAt: 1,
    })
    await store.putPendingReply({
      replyId: "reply-integration-1",
      instanceId: "dev-box:1",
      noticeId: "notice-integration-1",
      replyTs: "3.000100",
      userId: "U0ALLOWLIST",
      text: "now rebase it onto main",
      createdAt: 1,
    })

    // A reply names the instance that owes the ack, so a reconnect can find it
    // without knowing its id.
    expect((await store.listPendingReplies("dev-box:1")).map((r) => r.replyId)).toEqual(["reply-integration-1"])
    expect((await store.listPendingReplies("other-box:1"))).toEqual([])

    const submissionTtl = await server!.redis.ttl(`${KEY_PREFIX}submission:req-integration-1`)
    expect(submissionTtl).toBeGreaterThan(PENDING_TTL_SECONDS - 60)
    expect(submissionTtl).toBeLessThanOrEqual(PENDING_TTL_SECONDS)
    const replyTtl = await server!.redis.ttl(`${KEY_PREFIX}reply:reply-integration-1`)
    expect(replyTtl).toBeGreaterThan(PENDING_TTL_SECONDS - 60)
    expect(replyTtl).toBeLessThanOrEqual(PENDING_TTL_SECONDS)

    // A verdict and an ack each take their record once, even when two land.
    const taken = await Promise.all([store.takeSubmission("req-integration-1"), store.takeSubmission("req-integration-1")])
    expect(taken.filter(Boolean)).toHaveLength(1)
    const replies = await Promise.all([
      store.takePendingReply("reply-integration-1"),
      store.takePendingReply("reply-integration-1"),
    ])
    expect(replies.filter(Boolean)).toHaveLength(1)
    expect(await store.getPendingReply("reply-integration-1")).toBeUndefined()
  })

  serverTest("a key that expired yields undefined rather than an error", async () => {
    const store = server!.store
    await server!.redis.set(`${KEY_PREFIX}question:gone`, "not json")
    expect(await store.getQuestion("gone")).toBeUndefined()
    expect(await store.getQuestion("never-written")).toBeUndefined()
  })
})
