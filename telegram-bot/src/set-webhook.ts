// Registers the Vercel webhook with Telegram: npm run webhook -- https://YOUR_DOMAIN/bot/webhook
import { Telegram } from './api.js'
import { decodeBotKey, webhookSecret } from './crypto.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Set ${name}.`)
  return value
}

const url = (process.argv[2] ?? process.env.TELEGRAM_WEBHOOK_URL ?? '').trim()
if (!/^https:\/\/[^/\s]+\/bot\/webhook$/.test(url)) {
  throw new Error('Pass the public webhook URL, for example https://YOUR_DOMAIN/bot/webhook.')
}

const telegram = new Telegram(required('TELEGRAM_BOT_TOKEN'))
await telegram.setWebhook(url, webhookSecret(decodeBotKey(required('TELEGRAM_BOT_KEY'))))
const info = await telegram.webhookInfo()
console.info(`Telegram webhook: ${info.url} (pending updates: ${info.pending_update_count}).`)
if (info.last_error_message) console.warn(`Last Telegram delivery error: ${info.last_error_message}`)
