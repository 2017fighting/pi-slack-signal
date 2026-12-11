import type { Logger } from "@pi-slack-signal/core"

/**
 * Slack's two failure modes with an answer: a rate limit says how long to wait,
 * and a transient transport error just needs another go. Anything else — a
 * missing channel, a bad token — is refused and repeated only wastes time.
 */
export interface RetryPolicy {
  /** Total attempts, the first one included. */
  attempts: number
  /** The first backoff; each further wait doubles, capped at `maxBackoffMs`. */
  baseBackoffMs: number
  maxBackoffMs: number
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseBackoffMs: 250, maxBackoffMs: 4_000 }

/** The reason a retryable failure carries, or `undefined` for one to surface at once. */
export type Retryable = { reason: "rate_limited" | "transient"; retryAfterMs?: number } | undefined

/**
 * A Slack API error, read for the two things Slack actually promises: a
 * `ratelimited` code with a `retry_after` in seconds, and the documented
 * 5xx/connect families. Anything else is permanent, and retrying it only delays
 * the log line that says so.
 */
export function classifySlackError(error: unknown): Retryable {
  if (!error || typeof error !== "object") return undefined
  const record = error as Record<string, unknown>
  const code = typeof record.code === "string" ? record.code : undefined
  const status = typeof record.status === "number" ? record.status : undefined

  // Slack puts the wait either on `retryAfter` or on a plain `Retry-After` header.
  const retryAfterSeconds =
    typeof record.retryAfter === "number"
      ? record.retryAfter
      : typeof record.headers === "object" && record.headers !== null
        ? Number.parseFloat(String((record.headers as Record<string, unknown>)["retry-after"] ?? ""))
        : undefined
  if (code === "ratelimited" || code === "rate_limited" || status === 429) {
    return {
      reason: "rate_limited",
      ...(retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
        ? { retryAfterMs: Math.max(0, retryAfterSeconds * 1000) }
        : {}),
    }
  }
  if (status !== undefined && status >= 500) return { reason: "transient" }
  if (code === "ETIMEDOUT" || code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EAI_AGAIN") {
    return { reason: "transient" }
  }
  // Slack's WebClient wraps a transport failure's cause in `original`.
  const original = record.original as Record<string, unknown> | undefined
  if (original && typeof original.code === "string") {
    if (["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN"].includes(original.code)) {
      return { reason: "transient" }
    }
  }
  return undefined
}

/** How long to wait before attempt `attempt` (1-based), honouring Slack's own hint. */
export function backoffMs(policy: RetryPolicy, attempt: number, hintMs?: number): number {
  if (hintMs !== undefined) return Math.min(hintMs, policy.maxBackoffMs)
  return Math.min(policy.baseBackoffMs * 2 ** (attempt - 1), policy.maxBackoffMs)
}

export interface RetryContext {
  logger: Logger
  policy?: RetryPolicy
  sleep?: (ms: number) => Promise<void>
}

/**
 * One Slack call under the retry policy. It never throws a retryable failure at
 * the caller: after the last attempt it logs `slack.failed` and returns
 * `undefined`, so a Slack outage costs the message and never the plugin or the
 * terminal. A non-retryable failure is the caller's to handle.
 */
export async function withSlackRetry<T>(
  action: string,
  call: () => Promise<T>,
  context: RetryContext,
): Promise<T | undefined> {
  const policy = context.policy ?? DEFAULT_RETRY
  const sleep = context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
    try {
      return await call()
    } catch (error) {
      const retryable = classifySlackError(error)
      if (!retryable || attempt === policy.attempts) {
        context.logger.error("slack.failed", {
          action,
          attempt,
          ...(retryable ? { reason: retryable.reason } : { reason: "permanent" }),
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
      const wait = backoffMs(policy, attempt, retryable.retryAfterMs)
      context.logger.warn("slack.retry", {
        action,
        attempt,
        reason: retryable.reason,
        ...(retryable.retryAfterMs !== undefined ? { retryAfterMs: retryable.retryAfterMs } : {}),
        waitMs: wait,
      })
      await sleep(wait)
    }
  }
  return undefined
}
