import WebSocket from 'ws'
import { backoffDelay, retrySeconds } from '../backoff'
import { parseIrcLine, type IrcMessage } from './parser'

export type IrcState = 'connecting' | 'connected' | 'disconnected'

export interface TwitchIrcHandlers {
  onLine: (msg: IrcMessage, raw: string) => void
  onState: (state: IrcState, detail?: string) => void
}

const URL = 'wss://irc-ws.chat.twitch.tv:443'
const BASE_BACKOFF = 1_000
const MAX_BACKOFF = 30_000

function clip(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/**
 * Anonymous read-only Twitch IRC connection over WebSocket.
 * One connection serves every joined channel.
 */
export class TwitchIrc {
  private ws: WebSocket | null = null
  private desired = new Set<string>()
  private joined = new Set<string>()
  private nick = `justinfan${Math.floor(10_000 + Math.random() * 80_000)}`
  private reconnectTimer: NodeJS.Timeout | null = null
  private attempts = 0
  private stopped = false
  private state: IrcState = 'disconnected'
  private lastDetail: string | undefined
  private lastError: string | undefined

  constructor(private handlers: TwitchIrcHandlers) {}

  connect(): void {
    this.stopped = false
    this.attempts = 0
    this.clearReconnectTimer()
    if (!this.ws) this.open()
  }

  private open(): void {
    if (this.stopped || this.ws) return
    this.setState('connecting')
    const ws = new WebSocket(URL)
    this.ws = ws

    ws.on('open', () => {
      if (this.ws !== ws) return
      // A live connection resets the backoff ladder.
      this.attempts = 0
      this.lastError = undefined
      this.setState('connected')
      this.send('CAP REQ :twitch.tv/tags twitch.tv/commands')
      this.send('PASS SCHMOOPIIE')
      this.send(`NICK ${this.nick}`)
      this.joined.clear()
      this.flushJoins()
    })

    ws.on('message', (data) => {
      if (this.ws !== ws) return
      // Any traffic proves the socket is healthy: reset the ladder quietly.
      this.attempts = 0
      const text = data.toString()
      for (const line of text.split('\r\n')) {
        if (!line) continue
        const msg = parseIrcLine(line)
        if (!msg) continue
        this.handle(msg, line)
      }
    })

    ws.on('error', (err) => {
      if (this.ws !== ws) return
      // `close` always follows `error`; reconnect from there, keep the reason.
      this.lastError = clip(err.message)
    })

    ws.on('close', () => {
      if (this.ws !== ws) return
      this.ws = null
      this.joined.clear()
      if (this.stopped) {
        this.setState('disconnected')
        return
      }
      this.scheduleReconnect(this.lastError)
      this.lastError = undefined
    })
  }

  private handle(msg: IrcMessage, raw: string): void {
    if (msg.command === 'PING') {
      this.send('PONG :tmi.twitch.tv')
      return
    }
    if (msg.command === 'RECONNECT') {
      this.hardReconnect()
      return
    }
    if (msg.command === '001') {
      this.flushJoins()
    }
    if (msg.command === 'JOIN') {
      const channel = msg.params[0]?.replace(/^#/, '')
      if (channel) this.joined.add(channel)
    }
    this.handlers.onLine(msg, raw)
  }

  private scheduleReconnect(reason?: string): void {
    if (this.stopped || this.reconnectTimer || this.ws) return
    const delay = backoffDelay(this.attempts, { baseMs: BASE_BACKOFF, maxMs: MAX_BACKOFF })
    this.attempts += 1
    const seconds = retrySeconds(delay)
    const suffix = reason ? ` · ${reason}` : ''
    this.setState('connecting', `переподключение через ${seconds} с${suffix}`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopped) this.open()
    }, delay)
  }

  private hardReconnect(): void {
    this.joined.clear()
    this.attempts = 0
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
    this.scheduleReconnect()
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private setState(state: IrcState, detail?: string): void {
    if (this.state === state && this.lastDetail === detail) return
    this.state = state
    this.lastDetail = detail
    this.handlers.onState(state, detail)
  }

  private send(line: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(`${line}\r\n`)
  }

  private flushJoins(): void {
    const toJoin = [...this.desired].filter((c) => !this.joined.has(c))
    for (let i = 0; i < toJoin.length; i += 20) {
      const chunk = toJoin.slice(i, i + 20)
      this.send(`JOIN ${chunk.map((c) => `#${c}`).join(',')}`)
    }
  }

  setChannels(channels: string[]): void {
    const next = new Set(channels.map((c) => c.toLowerCase()))
    const toPart = [...this.desired].filter((c) => !next.has(c))
    const toJoin = [...next].filter((c) => !this.desired.has(c))
    this.desired = next

    if (toPart.length > 0) {
      this.send(`PART ${toPart.map((c) => `#${c}`).join(',')}`)
      for (const c of toPart) this.joined.delete(c)
    }
    if (toJoin.length > 0) {
      for (let i = 0; i < toJoin.length; i += 20) {
        const chunk = toJoin.slice(i, i + 20)
        this.send(`JOIN ${chunk.map((c) => `#${c}`).join(',')}`)
      }
    }
  }

  /** Stops the connection and every pending retry. */
  close(): void {
    this.stopped = true
    this.clearReconnectTimer()
    this.desired.clear()
    this.joined.clear()
    const ws = this.ws
    // Null first: the socket's `close` handler sees a stale socket and does nothing.
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
    this.setState('disconnected')
  }
}
