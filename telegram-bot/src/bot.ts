import { setTimeout as delay } from 'node:timers/promises'

import { ApiError, Backend, Telegram, type DeliveryResult, type Job, type Update } from './api.js'
import { decodeBotKey, encryptRedemption } from './crypto.js'
import { deliveryFailure, notificationText } from './notifications.js'

export interface Config {
  backendUrl: string
  serviceToken: string
  botToken: string
  botKey: Buffer
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim()
    if (!value) throw new Error(`Set ${name}.`)
    return value
  }
  return {
    botKey: decodeBotKey(required('TELEGRAM_BOT_KEY')),
    backendUrl: required('TELEGRAM_BACKEND_URL'),
    serviceToken: required('TELEGRAM_SERVICE_TOKEN'),
    botToken: required('TELEGRAM_BOT_TOKEN'),
  }
}

export async function pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return
  await delay(milliseconds, undefined, { signal }).catch(() => {})
}

type BackendClient = Pick<Backend, 'redeem' | 'claim' | 'report'>
type TelegramClient = Pick<Telegram, 'send'>

// Leave time before a deadline for one send and two result reports (10 s timeout each).
const JOB_RESERVE_MS = 35_000
// FastAPI retries a failed delivery after 10 s, then 20 s, 40 s and so on.
const RETRY_POLL_MS = 12_000

export class Bot {
  constructor(
    private readonly backend: BackendClient,
    private readonly telegram: TelegramClient,
    private readonly botKey: Buffer,
    private readonly signal?: AbortSignal,
  ) {}

  static fromConfig(config: Config, signal?: AbortSignal): Bot {
    return new Bot(
      new Backend(config.backendUrl, config.serviceToken, signal),
      new Telegram(config.botToken, signal),
      config.botKey,
      signal,
    )
  }

  async processUpdate(update: Update): Promise<void> {
    const message = update.message
    if (message?.chat.type !== 'private' || !message.text) return
    const start = /^\/start(?:@\w+)?(?: ([A-Za-z0-9_-]{59}))?$/.exec(message.text.trim())
    if (!start) return

    const chatId = message.chat.id
    let reply = 'Откройте профиль Mint Market и нажмите «Подключить Telegram».'
    if (start[1]) {
      try {
        const { code } = await this.backend.redeem(encryptRedemption(this.botKey, start[1], chatId))
        reply = `Введите код в профиле Mint Market, чтобы подтвердить подключение Telegram: ${code}`
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          reply = 'Этот чат уже подключён. Отключите его в текущем профиле Mint Market и попробуйте снова.'
        } else if (error instanceof ApiError && (error.status === 400 || error.status === 422)) {
          reply = 'Ссылка истекла или уже использована. Создайте новую ссылку в профиле Mint Market.'
        } else {
          console.warn('Telegram link redemption is temporarily unavailable.')
          reply = 'Не удалось подключить Telegram. Попробуйте создать новую ссылку в профиле Mint Market.'
        }
      }
    }
    await this.telegram.send(chatId, reply)
  }

  async claimNext(): Promise<Job | null> {
    return this.backend.claim()
  }

  /** Sends one claimed job and reports the outcome to FastAPI. */
  async deliver(job: Job): Promise<DeliveryResult> {
    let result: DeliveryResult
    try {
      await this.telegram.send(job.chat_id, notificationText(job))
      result = { outcome: 'sent' }
    } catch (error) {
      result = deliveryFailure(error)
    }
    try {
      await this.backend.report(job, result)
    } catch (error) {
      // A repeated report for the same lease is harmless if the first report reached FastAPI.
      if (error instanceof ApiError && error.status < 500) throw error
      await this.backend.report(job, result)
    }
    return result
  }

  /**
   * Delivers queued notifications until none can be claimed or the deadline approaches.
   * Webhook deployments call this after FastAPI commits new jobs. While a delivery from
   * this run is waiting for its retry backoff, it keeps polling until the deadline.
   */
  async drain(deadline: number): Promise<number> {
    const retrying = new Set<number>()
    let sent = 0
    while (!this.signal?.aborted && Date.now() + JOB_RESERVE_MS < deadline) {
      const job = await this.claimNext()
      if (!job) {
        if (retrying.size === 0 || Date.now() + RETRY_POLL_MS + JOB_RESERVE_MS >= deadline) break
        await pause(RETRY_POLL_MS, this.signal)
        continue
      }
      const result = await this.deliver(job)
      if (result.outcome === 'retry') retrying.add(job.notification_id)
      else retrying.delete(job.notification_id)
      if (result.outcome === 'sent') sent += 1
      if (result.retry_after) {
        await pause(Math.min(result.retry_after * 1000, deadline - JOB_RESERVE_MS - Date.now()), this.signal)
      }
    }
    return sent
  }
}
