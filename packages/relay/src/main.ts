import { createLogger, type Logger } from "@pi-slack-signal/core"
import { createRelay, type Relay } from "./relay.ts"
import type { SlackSurface } from "./slack.ts"
import { createLiveSlack } from "./slack-live.ts"
import { valkeyStore } from "./store-valkey.ts"

/** Everything the relay needs comes from the environment: one image, many hosts. */
export function relayEnv(env: Record<string, string | undefined> = process.env): {
  port: number
  token: string
  allowedUserId: string
  botToken: string
  appToken: string
  valkeyUrl: string
  valkeyDb: number
  /** Tokens an operator rotated away; a plugin presenting one is told `revoked`. */
  revokedTokens: string[]
} {
  const required = (key: string): string => {
    const value = env[key]?.trim()
    if (!value) throw new Error(`${key} is required`)
    return value
  }
  return {
    port: Number.parseInt(env.PORT?.trim() || "7777", 10),
    token: required("PISIG_TOKEN"),
    allowedUserId: required("SLACK_USER_ID"),
    botToken: required("SLACK_BOT_TOKEN"),
    appToken: required("SLACK_APP_TOKEN"),
    valkeyUrl: required("VALKEY_URL"),
    valkeyDb: Number.parseInt(env.VALKEY_DB?.trim() || "4", 10),
    revokedTokens: (env.PISIG_REVOKED_TOKENS ?? "")
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0),
  }
}

/** Slack's own code for the failure, when it gave one: `invalid_auth`, `ratelimited`, … */
function slackReason(error: unknown): string {
  if (error && typeof error === "object") {
    const data = (error as { data?: { error?: unknown } }).data
    if (data && typeof data.error === "string") return data.error
    const code = (error as { code?: unknown }).code
    if (typeof code === "string") return code
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * Start the Slack side and report the outcome, without letting it stop the
 * relay. The two credentials are the two variables an operator is most likely
 * to have wrong, and a wrong one must be distinguishable from a wrong
 * `VALKEY_URL`: `/healthz` keeps answering, the log says `slack.*`, and the
 * process stays up because the probe below is what a platform watches.
 *
 * @returns whether Socket Mode is up. The DM check below only runs when it is.
 */
async function startSlack(slack: ReturnType<typeof createLiveSlack>, logger: Logger): Promise<boolean> {
  try {
    // `slack-live` logs `slack.socket_mode` itself once Slack has acknowledged
    // the connection, so success is reported there and not twice.
    await slack.start()
    return true
  } catch (error) {
    logger.error("slack.socket_mode_failed", { reason: slackReason(error) })
    return false
  }
}

/**
 * Slack's own codes for "this `SLACK_USER_ID` can never receive a DM":
 * `cannot_dm_bot` — the id is the app's own bot user, which is what an operator
 * gets by copying `auth.test`'s `user_id`; `user_not_found` — no such member in
 * this workspace. Nothing retrying fixes either, and nothing else in the relay
 * would say so: the DM is opened lazily, on the first message, and until then
 * `/healthz` is 200 and every notice is `post.skipped`.
 */
export const DM_RECIPIENT_ERRORS: ReadonlySet<string> = new Set(["cannot_dm_bot", "user_not_found"])

/** What a refused `conversations.open` at startup means for the process. */
export type DmRefusal =
  /** The configured recipient can never be messaged: a configuration error, fatal. */
  | { fatal: true; reason: string }
  /** Slack was unreachable or throttled: not the operator's doing, the relay stays up. */
  | { fatal: false; reason: string }

/**
 * Classify one refused DM open. The split is Slack's own: its two codes for a
 * recipient that is not a human member of this workspace are permanent, and
 * every other failure is `retry.ts`'s business (rate limit, transport).
 */
export function classifyDmRefusal(reason: string): DmRefusal {
  return { fatal: DM_RECIPIENT_ERRORS.has(reason), reason }
}

/**
 * Open the DM once at startup, so a wrong `SLACK_USER_ID` is a process that
 * exits with Slack's own sentence on its last line — a platform's startup probe
 * reads that — rather than a relay that looks healthy and delivers nothing.
 *
 * Only the two configuration errors above are fatal. A Slack outage here is
 * `startSlack`'s business and keeps the same answer it has always had: the
 * process stays up, the log says why, and the first message retries the open.
 */
export async function verifyDmRecipient(
  slack: Pick<SlackSurface, "openConversation">,
  allowedUserId: string,
  logger: Logger,
  exit: (code: number) => never = (code) => process.exit(code),
): Promise<"ready" | "refused" | "unavailable"> {
  try {
    const opened = await slack.openConversation({ userId: allowedUserId })
    logger.info("slack.dm.ready", { channel: opened.channelId })
    return "ready"
  } catch (error) {
    const refusal = classifyDmRefusal(slackReason(error))
    if (refusal.fatal) {
      logger.error("slack.dm.refused", { reason: refusal.reason })
      // A configuration error is not a relay state: exit, the same way a
      // missing variable exits — before anything is waited for.
      exit(1)
    }
    logger.error("slack.dm_unavailable", { reason: refusal.reason })
    return "unavailable"
  }
}

if (import.meta.main) {
  let env: ReturnType<typeof relayEnv>
  try {
    env = relayEnv()
  } catch (error) {
    // Before there is a logger: the variable's name on stderr is the whole
    // message, and a deployment that sees it knows which secret to add.
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }

  const logger = createLogger({
    source: "relay",
    // A rotated token may still be presented by an old plugin, and it must not
    // reach a line either.
    secrets: [env.token, ...env.revokedTokens, env.botToken, env.appToken],
  })
  const store = valkeyStore({ url: env.valkeyUrl, db: env.valkeyDb })
  let relay: Relay | undefined
  const slack = createLiveSlack({
    botToken: env.botToken,
    appToken: env.appToken,
    allowedUserId: env.allowedUserId,
    logger,
    onInteraction: (interaction, ack) => relay?.handleInteraction(interaction, ack),
    onMessage: async (event) => {
      await relay?.handleMessageEvent(event)
    },
  })

  relay = createRelay({
    port: env.port,
    hostname: "0.0.0.0",
    token: env.token,
    revokedTokens: env.revokedTokens,
    allowedUserId: env.allowedUserId,
    store,
    slack,
    logger,
  })
  // Listen first: `/healthz` must answer whether or not Slack is reachable, so
  // the probe is never waiting on a Slack call that will not complete.
  await relay.ready()
  logger.info("relay.ready", { url: relay.url })
  if (await startSlack(slack, logger)) {
    await verifyDmRecipient(slack, env.allowedUserId, logger)
  }

  const stop = async (): Promise<void> => {
    logger.info("relay.stopping")
    await relay.close()
    await slack.close().catch(() => undefined)
    process.exit(0)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
}
