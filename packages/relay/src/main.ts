import { createLogger, type Logger } from "@pi-slack-signal/core"
import { createRelay, type Relay } from "./relay.ts"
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
 */
async function startSlack(slack: ReturnType<typeof createLiveSlack>, logger: Logger): Promise<void> {
  try {
    // `slack-live` logs `slack.socket_mode` itself once Slack has acknowledged
    // the connection, so success is reported there and not twice.
    await slack.start()
  } catch (error) {
    logger.error("slack.socket_mode_failed", { reason: slackReason(error) })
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
  await startSlack(slack, logger)

  const stop = async (): Promise<void> => {
    logger.info("relay.stopping")
    await relay.close()
    await slack.close().catch(() => undefined)
    process.exit(0)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
}
