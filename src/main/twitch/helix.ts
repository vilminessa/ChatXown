export class HelixError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Raw English message from Twitch, when it sent one. */
    public twitchMessage?: string
  ) {
    super(message)
    this.name = 'HelixError'
  }
}

/** What Helix needs from auth; keeps the transport testable without Electron. */
export interface TokenProvider {
  getToken(): Promise<string | null>
  refresh(): Promise<void>
}

type Query = Record<string, string | number | undefined>

interface TwitchErrorBody {
  error?: string
  status?: number
  message?: string
}

export interface HelixOptions {
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch
  /** Injectable delay for tests. */
  sleep?: (ms: number) => Promise<void>
  /** Rate-limit waits longer than this are reported instead of silently blocking. */
  maxRetryWaitMs?: number
}

const DEFAULT_MAX_RETRY_WAIT_MS = 5_000

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Known English Twitch messages, translated once and reused everywhere. */
const KNOWN_MESSAGES: Array<[RegExp, string]> = [
  [/invalid oauth token/i, 'Токен Twitch недействителен'],
  [/missing scope/i, 'У токена Twitch не хватает прав'],
  [/must match the user id/i, 'Модератор и канал не совпадают'],
  [/already banned/i, 'Пользователь уже забанен'],
  [/cannot ban a moderator/i, 'Нельзя забанить модератора канала'],
  [/reason is too long/i, 'Причина бана слишком длинная'],
  [/user.*not found/i, 'Пользователь не найден']
]

export function describeTwitchError(status: number, body: TwitchErrorBody | null): string {
  const raw = (body?.message ?? body?.error ?? '').trim()
  const known = KNOWN_MESSAGES.find(([pattern]) => pattern.test(raw))
  if (known) return known[1]
  if (status === 401) return 'Сессия Twitch истекла — войдите заново'
  if (status === 403) return 'Нет прав модератора на этом канале'
  if (status === 404) return 'Сообщение или пользователь не найдены'
  if (status === 429) return 'Слишком много запросов к Twitch'
  if (status === 400) return raw ? `Twitch отклонил запрос: ${raw}` : 'Twitch отклонил запрос'
  if (status >= 500) return 'Twitch временно недоступен, попробуйте позже'
  return raw ? `Twitch вернул ошибку: ${raw}` : `Twitch вернул ${status}`
}

/** Retry-After is either a number of seconds or an HTTP date. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, (date - now) / 1000)
  return null
}

async function readErrorBody(res: Response): Promise<TwitchErrorBody | null> {
  try {
    const json = (await res.json()) as TwitchErrorBody
    return json && typeof json === 'object' ? json : null
  } catch {
    return null
  }
}

export class Helix {
  private userCache = new Map<string, { id: string; at: number }>()
  private fetchImpl: typeof fetch
  private sleep: (ms: number) => Promise<void>
  private readonly maxRetryWaitMs: number

  constructor(
    private auth: TokenProvider,
    private clientId: () => string,
    options: HelixOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? wait
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? DEFAULT_MAX_RETRY_WAIT_MS
  }

  async request<T>(method: string, path: string, query?: Query, body?: unknown): Promise<T> {
    return this.execute<T>(method, path, query, body, { auth: false, rate: false })
  }

  private async execute<T>(
    method: string,
    path: string,
    query: Query | undefined,
    body: unknown,
    retried: { auth: boolean; rate: boolean }
  ): Promise<T> {
    const token = await this.auth.getToken()
    if (!token) throw new HelixError(401, 'Нужно войти в Twitch')

    const url = new URL(`https://api.twitch.tv/helix${path}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
    }

    let res: Response
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers: {
          'Client-Id': this.clientId(),
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      })
    } catch {
      throw new HelixError(0, 'Не удалось связаться с Twitch. Проверьте интернет')
    }

    if (res.status === 401 && !retried.auth) {
      try {
        await this.auth.refresh()
      } catch {
        throw new HelixError(401, 'Сессия Twitch истекла — войдите заново')
      }
      const fresh = await this.auth.getToken()
      if (!fresh) throw new HelixError(401, 'Сессия Twitch истекла — войдите заново')
      // Exactly one retry: the second 401 is reported to the caller.
      return this.execute<T>(method, path, query, body, { ...retried, auth: true })
    }

    if (res.status === 429) {
      const retryAfter = parseRetryAfter(res.headers.get('Retry-After'))
      if (!retried.rate && retryAfter !== null && retryAfter * 1000 <= this.maxRetryWaitMs) {
        await this.sleep(retryAfter * 1000)
        return this.execute<T>(method, path, query, body, { ...retried, rate: true })
      }
      const suffix = retryAfter ? `. Повторите через ${Math.ceil(retryAfter)} с` : ''
      throw new HelixError(429, `Слишком много запросов к Twitch${suffix}`)
    }

    if (!res.ok) {
      const errorBody = await readErrorBody(res)
      throw new HelixError(
        res.status,
        describeTwitchError(res.status, errorBody),
        errorBody?.message
      )
    }
    if (res.status === 204) return undefined as T
    return (await res.json()) as T
  }

  async getUserId(login: string): Promise<string | null> {
    const key = login.toLowerCase()
    const cached = this.userCache.get(key)
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.id

    const json = await this.request<{ data: Array<{ id: string; login: string }> }>('GET', '/users', {
      login: key
    })
    const user = json.data?.[0]
    if (!user) return null
    this.userCache.set(key, { id: user.id, at: Date.now() })
    return user.id
  }
}
