import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("a run that settles", () => {
  test("posts exactly one DM naming the machine, cwd, short session id and status", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "All tests pass. The branch is clean." })
    await harness.waitForPosts(1)

    const posted = harness.postTexts()[0]!
    expect(posted).toContain("dev-box")
    expect(posted).toContain(harness.cwd)
    expect(posted).toContain(harness.shortSessionId)
    expect(posted).toContain("completed")
    expect(posted).toContain("All tests pass. The branch is clean.")

    // One post, and no second call: a settle is not a conversation.
    await Bun.sleep(80)
    expect(harness.slack.posts).toHaveLength(1)
  })

  test("reports an aborted run as aborted", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ aborted: true, text: "stopped" })
    await harness.waitForPosts(1)

    expect(harness.postTexts()[0]).toContain("aborted")
  })

  test("still posts the status when the run left no assistant text", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "" })
    await harness.waitForPosts(1)

    const post = harness.slack.posts[0]!
    expect(post.channel).toBe("D1")
    expect(harness.postTexts()[0]).toContain("completed")
  })

  test("truncates the final text at PISIG_NOTICE_CHARS with a visible marker", async () => {
    harness = await startHarness({ env: { PISIG_NOTICE_CHARS: "40" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const long = "x".repeat(200)
    await harness.settle({ text: long })
    await harness.waitForPosts(1)

    const posted = harness.postTexts()[0]!
    expect(posted).not.toContain("x".repeat(41))
    expect(posted).toContain("x".repeat(40))
    expect(posted.toLowerCase()).toContain("truncated")
  })

  test("uses a default cap when PISIG_NOTICE_CHARS is unset", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "y".repeat(3000) })
    await harness.waitForPosts(1)

    const posted = harness.slack.posts[0]!.blocks
    expect(JSON.stringify(posted)).toContain("truncated")
  })

  test("opens the DM on first post and never carries a channel id in configuration", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    expect(harness.slack.opens).toHaveLength(0)
    await harness.settle({ text: "first" })
    await harness.waitForPosts(1)
    expect(harness.slack.opens).toEqual(["U0ALLOWLIST"])

    await harness.settle({ text: "second" })
    await harness.waitForPosts(2)
    // The conversation is opened once and remembered in the store.
    expect(harness.slack.opens).toHaveLength(1)
    expect(harness.slack.posts.map((p) => p.channel)).toEqual(["D1", "D1"])
  })
})

describe("how the final text is cut", () => {
  test("stops at a word boundary rather than mid-word", async () => {
    // 23 lands inside "here", so a naive slice leaves a dangling "her".
    harness = await startHarness({ env: { PISIG_NOTICE_CHARS: "23" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "the run finished and here is a long tail that must be cut" })
    await harness.waitForPosts(1)

    // The visible body is one whole block of the message, cut at the word edge.
    const text = harness.postTexts()[0]!
    expect(text.split("\n")).toContain("the run finished and")
    expect(text).not.toContain("here")
  })

  test("keeps a single unbroken token that is longer than the cap", async () => {
    harness = await startHarness({ env: { PISIG_NOTICE_CHARS: "10" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "https://example.com/a/very/long/path" })
    await harness.waitForPosts(1)

    // Cutting at a word boundary must not throw the whole answer away.
    const posted = harness.postTexts()[0]!
    expect(posted).toContain("https://e")
    expect(posted.toLowerCase()).toContain("truncated")
  })

  test("marks the cut Slack's section limit forces, whatever PISIG_NOTICE_CHARS allows", async () => {
    // 5000 is above Slack's 3000-character section cap, so the plugin keeps the
    // whole 4000-character answer and the relay is the side that cuts it.
    harness = await startHarness({ env: { PISIG_NOTICE_CHARS: "5000" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "z".repeat(4000) })
    await harness.waitForPosts(1)

    const blocks = harness.slack.posts[0]!.blocks as Array<{ text?: { text?: string } }>
    const body = blocks[1]!.text!.text!
    // Slack never rejects the message, and the reader is told where the tail went.
    expect(body.length).toBeLessThanOrEqual(3000)
    expect(body).toContain("z".repeat(2900))
    expect(body.toLowerCase()).toContain("truncated")
    expect(harness.postTexts()[0]!.toLowerCase()).toContain("truncated")
  })
})
