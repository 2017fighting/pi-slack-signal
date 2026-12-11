import { describe, expect, test } from "bun:test"
import { join } from "node:path"

/**
 * The integration suite's own report is the deliverable here: a reader must be
 * able to tell from `bun test`'s output whether the real server tests ran or
 * were skipped, and a run without a server must show skips, not passes.
 *
 * Whether a server exists is decided once, in `beforeAll`, so both cases are
 * observed from the outside: run the suite in a child process, once with the
 * machine's PATH (a `redis-server` is found if installed) and once with a PATH
 * that has no tools at all (nothing can be found, nothing can be reached).
 */
const SUITE = "test/store-integration.test.ts"

/** The suite's store tests, by the prefix of their name in bun's report. */
const STORE_TESTS = [
  "keeps a question under the spec's key and TTL",
  "claims an event id once and answers a redelivery without the claim",
  "consumes a notice's one reply exactly once, even when two callers race",
  "lists questions and presence so an ended instance can be found and expired",
  "a key that expired yields undefined rather than an error",
]

interface Reported {
  status: "pass" | "skip" | "fail" | "todo"
  name: string
  /** Text between the name and the timing, e.g. `skipped: no server`. */
  label?: string
}

interface Verified {
  exitCode: number
  output: string
  reported: Reported[]
}

function verify(env: Record<string, string>): Verified {
  const result = Bun.spawnSync([process.execPath, "test", SUITE], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, VALKEY_URL: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const output = `${result.stdout.toString()}${result.stderr.toString()}`
  const reported: Reported[] = []
  for (const raw of output.split("\n")) {
    const match = /^\((pass|skip|fail|todo)\) (.*)$/.exec(raw.trim())
    if (!match) continue
    const rest = (match[2] ?? "").replace(/ \[\d+(?:\.\d+)?m?s\]$/, "")
    const label = /^(.*) \[([^\]]*)\]$/.exec(rest)
    reported.push({
      status: match[1] as Reported["status"],
      name: label ? (label[1] ?? rest) : rest,
      label: label?.[2],
    })
  }
  return { exitCode: result.exitCode ?? -1, output, reported }
}

function storeTests(run: Verified): Reported[] {
  return run.reported.filter((r) => STORE_TESTS.some((prefix) => r.name.includes(prefix)))
}

/** Whether this machine can give the suite a server at all: `VALKEY_URL`, or a `redis-server`. */
function serverAvailable(): boolean {
  if (process.env.VALKEY_URL?.trim()) return true
  const found = Bun.spawnSync(["/usr/bin/env", "sh", "-c", "command -v redis-server"], {
    stdout: "ignore",
    stderr: "ignore",
  })
  return found.exitCode === 0
}

describe("the real-server suite's report", () => {
  test("with no server reachable, every store test reports a skip and says why", () => {
    const run = verify({ PATH: "" })

    expect(run.exitCode).toBe(0)
    const ran = storeTests(run)
    expect(ran.map((r) => r.name)).toHaveLength(STORE_TESTS.length)
    for (const report of ran) {
      expect(report.status).toBe("skip")
      expect(report.label).toBe("skipped: no server")
    }
    expect(run.output).not.toContain("(fail)")
    expect(run.output).toContain("0 fail")
  }, 60_000)

  // The ran half can only be observed where a server exists. Without one this
  // machine proves the skipped half alone, which is the half CI can check.
  test.skipIf(!serverAvailable())("with a redis-server on PATH, every store test reports a pass and no skip label", () => {
    const run = verify({})

    expect(run.exitCode).toBe(0)
    const ran = storeTests(run)
    expect(ran.map((r) => r.name)).toHaveLength(STORE_TESTS.length)
    for (const report of ran) {
      expect(report.status).toBe("pass")
      expect(report.label).toBeUndefined()
    }
    expect(run.output).not.toContain("skipped: no server")
    expect(run.output).toContain("0 fail")
  }, 60_000)
})
