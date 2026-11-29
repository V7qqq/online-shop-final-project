import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { webhookSecret } from '../src/crypto.js'

const botKey = Buffer.alloc(32, 7)
process.env.TELEGRAM_BOT_KEY = botKey.toString('base64url')
process.env.TELEGRAM_BACKEND_URL = 'http://backend.test/'
process.env.TELEGRAM_SERVICE_TOKEN = 's'.repeat(43)
process.env.TELEGRAM_BOT_TOKEN = '123:test'
process.env.CRON_SECRET = 'c'.repeat(32)

const requests: string[] = []
globalThis.fetch = async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input)
  requests.push(url)
  return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
}

const { default: app } = await import('../src/server.js')

function webhook(secret: string | undefined, body: object) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (secret) headers['X-Telegram-Bot-Api-Secret-Token'] = secret
  return app.request('/bot/webhook', { method: 'POST', headers, body: JSON.stringify(body) })
}

test('the webhook accepts only requests signed with the derived Telegram secret', async () => {
  const update = { update_id: 1, message: { chat: { id: 5, type: 'private' }, text: 'hello' } }
  assert.equal((await webhook(undefined, update)).status, 401)
  assert.equal((await webhook('wrong', update)).status, 401)
  assert.equal((await webhook(webhookSecret(botKey), update)).status, 204)
  assert.deepEqual(requests, [])
})

test('dispatch requires the service token or the cron secret and drains the backend queue', async () => {
  assert.equal((await app.request('/bot/dispatch', { method: 'POST' })).status, 401)
  const wrong = await app.request('/bot/dispatch', { method: 'POST', headers: { Authorization: 'Bearer nope' } })
  assert.equal(wrong.status, 401)

  const kicked = await app.request('/bot/dispatch', {
    method: 'POST', headers: { Authorization: `Bearer ${'s'.repeat(43)}` },
  })
  assert.equal(kicked.status, 202)
  const cron = await app.request('/bot/dispatch', { headers: { Authorization: `Bearer ${'c'.repeat(32)}` } })
  assert.equal(cron.status, 202)
  await delay(50)
  assert.deepEqual(requests, [
    'http://backend.test/telegram/bot/jobs/claim',
    'http://backend.test/telegram/bot/jobs/claim',
  ])
})

test('health is public and other paths are not served', async () => {
  assert.deepEqual(await (await app.request('/bot/health')).json(), { status: 'ok' })
  assert.equal((await app.request('/bot/unknown')).status, 404)
  assert.equal((await app.request('/api/health')).status, 404)
})
