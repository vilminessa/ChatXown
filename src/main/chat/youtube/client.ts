import type { ChatEvent, ClearPayload, SourceConfig } from '../../../shared/types'
import { backoffDelay, retrySeconds, type BackoffOptions } from '../backoff'
import { mapYouTubeAction, mapYouTubeClear } from './map'
import { resolveYouTubeTarget, type LiveTarget } from './resolve'
import { getInnertube } from './runtime'

type RetryKind = 'offline' | 'error' | 'restart'

const RETRY: Record<RetryKind, BackoffOptions> = {
  // Waiting for the next live is normal: poll slowly, but keep backing off.
  offline: { baseMs: 30_000, maxMs: 120_000 },
  // Real failures recover sooner, capped so we do not hammer YouTube.
  error: { baseMs: 5_000, maxMs: 60_000 },
  // The stream just ended: look for the next one quickly.
  restart: { baseMs: 5_000, maxMs: 30_000 }
}

export type YouTubeChatState = 'connecting' | 'connected' | 'offline' | 'error'

export interface YouTubeChatHandlers {
  onEvent: (event: ChatEvent) => void
  onClear: (payload: ClearPayload) => void
  onStatus: (state: YouTubeChatState, detail?: string) => void
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'неизвестная ошибка'
}

function clip(text: string | undefined, max = 90): string | undefined {
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Keeps a YouTube live chat attached to a source. When the stream ends or the
 * channel goes offline it re-resolves the channel and waits for the next live.
 */
export class YouTubeChat {
  private stopped = false
  private loopPromise: Promise<void> | null = null
  private chat: any = null
  private wake: (() => void) | null = null
  private finishCurrent: (() => void) | null = null
  private retries: Record<RetryKind, number> = { offline: 0, error: 0, restart: 0 }

  constructor(
    private source: SourceConfig,
    private handlers: YouTubeChatHandlers
  ) {}

  start(): void {
    if (this.loopPromise) return
    this.stopped = false
    this.loopPromise = this.loop().finally(() => {
      this.loopPromise = null
    })
  }

  stop(): void {
    this.stopped = true
    this.finishCurrent?.()
    this.stopChat()
    this.wake?.()
  }

  private stopChat(): void {
    const chat = this.chat
    this.chat = null
    if (!chat) return
    try {
      chat.removeAllListeners?.()
    } catch {
      /* ignore */
    }
    try {
      chat.stop()
    } catch {
      /* ignore */
    }
  }

  /** Cancellable sleep: `stop()` clears the timer through `wake`. */
  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null
        resolve()
      }, ms)
      this.wake = () => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
    })
  }

  /**
   * Computes the next delay for `kind`, advances that ladder and returns a
   * short label. Callers show it in the status before sleeping.
   */
  private retry(kind: RetryKind): { delay: number; label: string } {
    const delay = backoffDelay(this.retries[kind], RETRY[kind])
    this.retries[kind] += 1
    return { delay, label: `${retrySeconds(delay)} с` }
  }

  private resetRetries(): void {
    this.retries = { offline: 0, error: 0, restart: 0 }
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      this.handlers.onStatus('connecting', 'ищем эфир…')

      let target: Awaited<ReturnType<typeof resolveYouTubeTarget>>
      try {
        target = await resolveYouTubeTarget(this.source.channel)
      } catch (error) {
        if (this.stopped) return
        const { delay, label } = this.retry('error')
        this.handlers.onStatus('error', `${errorText(error)} · повтор через ${label}`)
        await this.sleep(delay)
        continue
      }
      if (this.stopped) return

      if (target.kind === 'offline') {
        const { delay, label } = this.retry('offline')
        this.handlers.onStatus(
          'offline',
          `${
            target.channelTitle ? `${target.channelTitle}: не в эфире` : 'канал не в эфире'
          } · проверка через ${label}`
        )
        await this.sleep(delay)
        continue
      }

      // We found a live stream: the offline ladder has done its job.
      this.retries.offline = 0

      this.handlers.onStatus(
        'connecting',
        target.title ? `подключаемся: ${clip(target.title)}` : 'подключаемся к эфиру…'
      )

      try {
        await this.runChat(target)
      } catch (error) {
        if (this.stopped) return
        const { delay, label } = this.retry('error')
        this.handlers.onStatus('error', `${errorText(error)} · повтор через ${label}`)
        await this.sleep(delay)
        continue
      }

      if (!this.stopped) {
        const { delay, label } = this.retry('restart')
        this.handlers.onStatus('connecting', `эфир завершился, ищем следующий… (${label})`)
        await this.sleep(delay)
      }
    }
  }

  private async runChat(target: LiveTarget): Promise<void> {
    const yt = await getInnertube()
    if (this.stopped) return

    const info = await yt.getInfo(target.videoId)
    if (this.stopped) return

    if (!info?.basic_info?.is_live) {
      const { delay, label } = this.retry('offline')
      this.handlers.onStatus('offline', `эфир уже закончился · проверка через ${label}`)
      await this.sleep(delay)
      return
    }
    if (!info.livechat) {
      const { delay, label } = this.retry('error')
      this.handlers.onStatus('error', `у эфира отключён чат · повтор через ${label}`)
      await this.sleep(delay)
      return
    }

    const channelId = info.basic_info.channel_id ?? target.channelId
    const title = info.basic_info.title ?? target.title
    const context = { sourceId: this.source.id, channel: this.source.channel, channelId }

    const chat = info.getLiveChat()
    this.chat = chat

    let ended: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      ended = resolve
    })
    this.finishCurrent = ended
    let chatError: string | null = null

    chat.on('start', () => {
      if (this.stopped) return
      this.resetRetries()
      this.handlers.onStatus('connected', clip(title))
    })

    chat.on('chat-update', (action: any) => {
      if (this.stopped) return
      try {
        const clear = mapYouTubeClear(action, this.source.id)
        if (clear) {
          this.handlers.onClear(clear)
          return
        }
        for (const event of mapYouTubeAction(action, context)) {
          this.handlers.onEvent(event)
        }
      } catch (error) {
        console.error(
          '[youtube] failed to map action',
          action?.type ?? action?.constructor?.name,
          error
        )
      }
    })

    chat.on('error', (error: unknown) => {
      if (this.stopped) return
      chatError = errorText(error)
      ended()
    })

    chat.on('end', () => {
      if (this.stopped) return
      ended()
    })

    try {
      chat.start()
    } catch (error) {
      this.stopChat()
      throw error
    }

    await done
    this.finishCurrent = null
    this.stopChat()
    if (chatError) throw new Error(chatError)
  }
}
