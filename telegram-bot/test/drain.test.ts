import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ApiError, type DeliveryResult, type Job } from '../src/api.js'
import { Bot } from '../src/bot.js'

const key = Buffer.alloc(32, 7)

function job(notificationId: number, event = 'seller_new_order'): Job {
  return { notification_id: notificationId, lease_id: `lease-${notificationId}`, chat_id: '10', order_id: 42, event }
}

class FakeBackend {
  reports: Array<{ id: number, result: DeliveryResult }> = []
  claims = 0
  constructor(private readonly queue: Array<Job | null>) {}

  async redeem(): Promise<{ code: string }> {
    return { code: 'abcdef123456' }
  }

  async claim(): Promise<Job | null> {
    this.claims += 1
    return this.queue.shift() ?? null
  }

  async report(claimed: Job, result: DeliveryResult): Promise<void> {
    this.reports.push({ id: claimed.notification_id, result })
  }
}

class FakeTelegram {
  sent: Array<{ chatId: string | number, text: string }> = []
  constructor(private readonly failures: unknown[] = []) {}

  async send(chatId: string | number, text: string): Promise<void> {
    const failure = this.failures.shift()
    if (failure) throw failure
    this.sent.push({ chatId, text })
  }
}

test('drain delivers every claimable job, reports each outcome and stops when the queue is empty', async () => {
  const backend = new FakeBackend([job(1), job(2, 'unknown_event'), job(3, 'paid')])
  const telegram = new FakeTelegram()
  const sent = await new Bot(backend, telegram, key).drain(Date.now() + 60_000)

  assert.equal(sent, 2)
  assert.deepEqual(telegram.sent.map((message) => message.text), [
    'Mint Market · Новый заказ №42.',
    'Mint Market · Заказ №42 оплачен.',
  ])
  assert.deepEqual(backend.reports, [
    { id: 1, result: { outcome: 'sent' } },
    { id: 2, result: { outcome: 'failed' } },
    { id: 3, result: { outcome: 'sent' } },
  ])
  assert.equal(backend.claims, 4)
})

test('drain does not claim jobs it could not finish before the deadline', async () => {
  const backend = new FakeBackend([job(1)])
  assert.equal(await new Bot(backend, new FakeTelegram(), key).drain(Date.now() + 1_000), 0)
  assert.equal(backend.claims, 0)
})

test('drain stops waiting for a retried job when the deadline is near', async () => {
  const backend = new FakeBackend([job(1)])
  const telegram = new FakeTelegram([new ApiError(502)])
  const started = Date.now()
  assert.equal(await new Bot(backend, telegram, key).drain(Date.now() + 40_000), 0)
  assert.deepEqual(backend.reports, [{ id: 1, result: { outcome: 'retry' } }])
  assert.ok(Date.now() - started < 5_000)
})

test('start commands without a link reply with instructions and ignore other chats', async () => {
  const backend = new FakeBackend([])
  const telegram = new FakeTelegram()
  const bot = new Bot(backend, telegram, key)
  await bot.processUpdate({ update_id: 1, message: { chat: { id: 5, type: 'group' }, text: '/start' } })
  await bot.processUpdate({ update_id: 2, message: { chat: { id: 5, type: 'private' }, text: 'hello' } })
  await bot.processUpdate({ update_id: 3, message: { chat: { id: 5, type: 'private' }, text: '/start' } })
  assert.deepEqual(telegram.sent, [{ chatId: 5, text: 'Откройте профиль Mint Market и нажмите «Подключить Telegram».' }])

  await bot.processUpdate({ update_id: 4, message: { chat: { id: 6, type: 'private' }, text: `/start ${'A'.repeat(59)}` } })
  assert.match(telegram.sent[1].text, /abcdef123456$/)
})
