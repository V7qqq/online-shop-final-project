// Webhook runtime for Vercel Services. Docker and Compose use the long-polling runtime in index.ts.
import { getDeadline, waitUntil } from '@vercel/functions'
import { Hono, type Context } from 'hono'

import type { Update } from './api.js'
import { Bot, loadConfig } from './bot.js'
import { safeEqual, webhookSecret } from './crypto.js'

// Vercel Hobby functions run for at most 300 s, including work passed to waitUntil.
const DRAIN_MS = 240_000
const DEADLINE_MARGIN_MS = 15_000

interface Runtime {
  bot: Bot
  serviceToken: string
  webhookSecret: string
}

let runtime: Runtime | undefined

function getRuntime(): Runtime {
  if (!runtime) {
    const config = loadConfig()
    runtime = { bot: Bot.fromConfig(config), serviceToken: config.serviceToken, webhookSecret: webhookSecret(config.botKey) }
  }
  return runtime
}

function drainDeadline(): number {
  const deadline = Date.now() + DRAIN_MS
  const invocationDeadline = getDeadline()?.getTime()
  return invocationDeadline ? Math.min(deadline, invocationDeadline - DEADLINE_MARGIN_MS) : deadline
}

const app = new Hono().basePath('/bot')

app.onError((error, c) => {
  console.error(`Telegram bot request failed: ${error.message}`)
  return c.json({ detail: 'Telegram bot is unavailable.' }, 503)
})

app.get('/health', (c) => c.json({ status: 'ok' }))

// Telegram sends updates here after `npm run webhook` registers this URL.
app.post('/webhook', async (c) => {
  const { bot, webhookSecret: secret } = getRuntime()
  if (!safeEqual(c.req.header('X-Telegram-Bot-Api-Secret-Token'), secret)) {
    return c.json({ detail: 'Invalid webhook secret.' }, 401)
  }
  const update = await c.req.json<Update>().catch(() => null)
  if (update) {
    try {
      await bot.processUpdate(update)
    } catch {
      console.warn('Could not reply to a Telegram update.')
    }
  }
  // Like polling, a failed reply is not retried: any 2xx marks the update as handled.
  return c.body(null, 204)
})

// FastAPI wakes the bot after committing notification jobs; Vercel Cron also calls it as a fallback.
async function dispatch(c: Context) {
  const { bot, serviceToken } = getRuntime()
  const tokens = [serviceToken, process.env.CRON_SECRET?.trim()].filter((token): token is string => !!token)
  const authorization = c.req.header('Authorization')
  if (!tokens.some((token) => safeEqual(authorization, `Bearer ${token}`))) {
    return c.json({ detail: 'Invalid bot credentials.' }, 401, { 'WWW-Authenticate': 'Bearer' })
  }
  waitUntil(bot.drain(drainDeadline()).catch(() => {
    console.warn('Notification delivery stopped early. Queued jobs wait for the next dispatch.')
  }))
  return c.body(null, 202)
}

app.post('/dispatch', dispatch)
app.get('/dispatch', dispatch)

export default app
