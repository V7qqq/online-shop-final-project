// Long-polling runtime for Docker and Compose. Vercel uses the webhook handler in server.ts.
import { ApiError, Telegram } from './api.js'
import { Bot, loadConfig, pause } from './bot.js'

const stop = new AbortController()
const signal = stop.signal
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())

const config = loadConfig()
const bot = Bot.fromConfig(config, signal)
const telegram = new Telegram(config.botToken, signal)

async function pollUpdates(): Promise<void> {
  let offset: number | undefined
  while (!signal.aborted) {
    try {
      for (const update of await telegram.updates(offset)) {
        try {
          await bot.processUpdate(update)
        } catch {
          if (!signal.aborted) console.warn('Could not reply to a Telegram update.')
        }
        offset = update.update_id + 1
      }
    } catch (error) {
      if (signal.aborted) break
      const wait = error instanceof ApiError ? Math.max(5, error.retryAfter) : 5
      if (error instanceof ApiError && error.status === 409) {
        console.warn('Telegram rejected polling: this bot has a webhook or another polling instance. Use a separate bot.')
      } else {
        console.warn('Telegram update polling failed. Retrying.')
      }
      await pause(wait * 1000, signal)
    }
  }
}

async function deliverNotifications(): Promise<void> {
  while (!signal.aborted) {
    try {
      const job = await bot.claimNext()
      if (!job) {
        await pause(5000, signal)
        continue
      }
      const result = await bot.deliver(job)
      if (result.retry_after) await pause(result.retry_after * 1000, signal)
    } catch {
      if (signal.aborted) break
      console.warn('Notification job processing failed. Retrying.')
      await pause(5000, signal)
    }
  }
}

console.info('Mint Market Telegram bot started.')
await Promise.all([pollUpdates(), deliverNotifications()])
