import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startHarness, type Harness } from "./harness.ts"
import { readConfig, socketUrl } from "../packages/extension/src/config.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("an unconfigured extension", () => {
  test("does nothing observable and records why", async () => {
    harness = await startHarness({ env: { PISIG_URL: undefined, PISIG_TOKEN: undefined } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.opens).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
    expect(harness.store.getPresence("anything")).resolves.toBeUndefined()

    const reason = harness
      .extensionLog()
      .find((line) => line.event === "signal.disabled")
    expect(reason?.reason).toContain("PISIG_URL")
    expect(reason?.reason).toContain("PISIG_TOKEN")
  })

  test("names the one variable that is missing", () => {
    expect(readConfig({ PISIG_URL: "ws://relay.example/ext" })).toEqual({
      kind: "unconfigured",
      reason: expect.stringContaining("PISIG_TOKEN"),
    })
    expect(readConfig({ PISIG_TOKEN: "t" })).toEqual({
      kind: "unconfigured",
      reason: expect.stringContaining("PISIG_URL"),
    })
  })

  test("refuses a URL it cannot dial rather than half-connecting", () => {
    expect(readConfig({ PISIG_URL: "http://relay.example", PISIG_TOKEN: "t" }).kind).toBe("unconfigured")
    expect(readConfig({ PISIG_URL: "nonsense", PISIG_TOKEN: "t" }).kind).toBe("unconfigured")
  })

  test("resolves the relay's socket path without touching a configured path", () => {
    expect(socketUrl("ws://relay.example")).toBe("ws://relay.example/ext")
    expect(socketUrl("wss://relay.example/signal")).toBe("wss://relay.example/signal")
  })

  test("PISIG_ENABLED=false silences a configured extension", async () => {
    harness = await startHarness({ env: { PISIG_ENABLED: "false" } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
  })
})

describe("a session that is not a tui", () => {
  for (const mode of ["print", "json", "rpc"]) {
    test(`a ${mode} session connects nothing and posts nothing`, async () => {
      harness = await startHarness()
      harness.startSession(mode)
      await harness.settle({ text: "done" })
      await Bun.sleep(150)

      // No session of this kind can accept an external answer, so there is no
      // instance to mirror and no notice to send.
      expect(harness.frames.filter((f) => f.frame.type !== "relay.listening")).toHaveLength(0)
      expect(harness.slack.posts).toHaveLength(0)
      expect(harness.store.getPresence("anything")).resolves.toBeUndefined()
    })
  }
})
