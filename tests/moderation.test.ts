import assert from 'node:assert/strict'
import {
  Helix,
  HelixError,
  describeTwitchError,
  parseRetryAfter
} from '../src/main/twitch/helix'
import {
  clampTimeout,
  mapModError,
  moderate,
  type ModerationDeps,
  type ModerationHelix
} from '../src/main/twitch/moderation-core'
import type { AuthStatus, SourceConfig } from '../src/shared/types'

/* --------------------------------- helpers -------------------------------- */

interface FetchCall {
  url: string
  init: RequestInit
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })
}

function mockFetch(queue: Array<() => Response>): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} })
    const next = queue.shift()
    if (!next) throw new Error('Неожиданный fetch-запрос')
    return next()
  }) as unknown as typeof fetch
  return { impl, calls }
}

interface FakeAuth {
  token: string
  refreshes: number
  getToken(): Promise<string>
  refresh(): Promise<void>
}

function fakeAuth(token = 'old-token'): FakeAuth {
  const state: FakeAuth = {
    token,
    refreshes: 0,
    async getToken(): Promise<string> {
      return state.token
    },
    async refresh(): Promise<void> {
      state.refreshes += 1
      state.token = 'new-token'
    }
  }
  return state
}

function twitchSource(overrides: Partial<SourceConfig> = {}): SourceConfig {
  return {
    id: 'src-1',
    platform: 'twitch',
    channel: 'chan',
    label: 'chan',
    enabled: true,
    accent: '#9146ff',
    emotes: { bttv: true, ffz: true, sevenTv: true },
    filter: { hideUsers: [], hideWords: [] },
    ...overrides
  }
}

function deps(
  helix: ModerationHelix,
  authStatus: Partial<AuthStatus> = {},
  sources: SourceConfig[] = [twitchSource()]
): ModerationDeps {
  return {
    auth: {
      status: (): AuthStatus => ({
        loggedIn: true,
        userId: 'mod-1',
        login: 'mod',
        hasClientId: true,
        ...authStatus
      })
    },
    store: { get: () => ({ sources }) },
    helix
  }
}

interface RecordedRequest {
  method: string
  path: string
  query?: Record<string, string | number | undefined>
  body?: unknown
}

function fakeHelix(
  options: { broadcasterId?: string | null; fail?: Error } = {}
): ModerationHelix & { calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = []
  return {
    calls,
    async getUserId(): Promise<string | null> {
      return options.broadcasterId === undefined ? 'broadcaster-1' : options.broadcasterId
    },
    async request<T>(
      method: string,
      path: string,
      query?: Record<string, string | number | undefined>,
      body?: unknown
    ): Promise<T> {
      calls.push({ method, path, query, body })
      if (options.fail) throw options.fail
      return undefined as T
    }
  }
}

/* ------------------------------ helix: 401 retry --------------------------- */

{
  const auth = fakeAuth()
  const { impl, calls } = mockFetch([
    () => jsonResponse({ error: 'Unauthorized', status: 401, message: 'Invalid OAuth token' }, 401),
    () => jsonResponse({ data: [{ id: '1', login: 'chan' }] })
  ])
  const helix = new Helix(auth, () => 'client-id', { fetchImpl: impl, sleep: async () => {} })
  const result = await helix.request<{ data: Array<{ id: string }> }>('GET', '/users', {
    login: 'chan'
  })
  assert.equal(result.data[0].id, '1')
  assert.equal(auth.refreshes, 1, 'ровно один refresh на 401')
  assert.equal(calls.length, 2, '401 → refresh → повтор')
  const retryHeaders = calls[1].init.headers as Record<string, string>
  assert.equal(retryHeaders.Authorization, 'Bearer new-token')
}

// The retry is exactly one: a second 401 is reported, never retried forever.
{
  const auth = fakeAuth()
  const { impl, calls } = mockFetch([
    () => jsonResponse({ message: 'Invalid OAuth token' }, 401),
    () => jsonResponse({ message: 'Invalid OAuth token' }, 401)
  ])
  const helix = new Helix(auth, () => 'c', { fetchImpl: impl, sleep: async () => {} })
  await assert.rejects(
    () => helix.request('GET', '/users'),
    (error: unknown) => error instanceof HelixError && error.status === 401
  )
  assert.equal(auth.refreshes, 1)
  assert.equal(calls.length, 2)
}

// A failed refresh ends the request with a readable 401.
{
  const auth = {
    async getToken(): Promise<string> {
      return 't'
    },
    async refresh(): Promise<void> {
      throw new Error('offline')
    }
  }
  const { impl, calls } = mockFetch([
    () => jsonResponse({ message: 'Invalid OAuth token' }, 401)
  ])
  const helix = new Helix(auth, () => 'c', { fetchImpl: impl })
  await assert.rejects(
    () => helix.request('GET', '/users'),
    (error: unknown) => error instanceof HelixError && error.status === 401
  )
  assert.equal(calls.length, 1)
}

/* ------------------------------ helix: 429 -------------------------------- */

{
  const waits: number[] = []
  const { impl, calls } = mockFetch([
    () => jsonResponse({ message: 'rate limited' }, 429, { 'Retry-After': '1' }),
    () => jsonResponse({ data: [] })
  ])
  const helix = new Helix(fakeAuth(), () => 'c', {
    fetchImpl: impl,
    sleep: async (ms) => {
      waits.push(ms)
    }
  })
  await helix.request('GET', '/users')
  assert.deepEqual(waits, [1000], 'короткий Retry-After пережидается')
  assert.equal(calls.length, 2)
}

{
  const waits: number[] = []
  const { impl, calls } = mockFetch([
    () => jsonResponse({ message: 'rate limited' }, 429, { 'Retry-After': '60' })
  ])
  const helix = new Helix(fakeAuth(), () => 'c', {
    fetchImpl: impl,
    sleep: async (ms) => {
      waits.push(ms)
    }
  })
  await assert.rejects(
    () => helix.request('GET', '/users'),
    (error: unknown) =>
      error instanceof HelixError && error.status === 429 && /60 с/.test(error.message)
  )
  assert.deepEqual(waits, [], 'долгое ожидание не блокирует приложение')
  assert.equal(calls.length, 1)
}

/* --------------------------- helix: error bodies --------------------------- */

{
  const { impl } = mockFetch([
    () =>
      jsonResponse(
        { error: 'Forbidden', status: 403, message: 'Missing scope: moderator:manage:banned_users' },
        403
      )
  ])
  const helix = new Helix(fakeAuth(), () => 'c', { fetchImpl: impl })
  await assert.rejects(
    () => helix.request('POST', '/moderation/bans'),
    (error: unknown) =>
      error instanceof HelixError &&
      error.status === 403 &&
      error.message === 'У токена Twitch не хватает прав' &&
      error.twitchMessage === 'Missing scope: moderator:manage:banned_users'
  )
}

assert.equal(describeTwitchError(401, null), 'Сессия Twitch истекла — войдите заново')
assert.equal(describeTwitchError(403, { message: 'Missing scope' }), 'У токена Twitch не хватает прав')
assert.equal(describeTwitchError(400, { message: 'user is already banned' }), 'Пользователь уже забанен')
assert.equal(parseRetryAfter('2'), 2)
assert.equal(parseRetryAfter(null), null)
assert.equal(clampTimeout(undefined), 600)
assert.equal(clampTimeout(0), 1)
assert.equal(clampTimeout(99_999_999), 1_209_600)

/* ---------------------------- moderation: unban ---------------------------- */

{
  const helix = fakeHelix()
  const result = await moderate(
    { sourceId: 'src-1', action: 'unban', userId: 'user-1', reason: 'игнор', duration: 60 },
    deps(helix)
  )
  assert.deepEqual(result, { ok: true })
  assert.equal(helix.calls.length, 1)
  assert.equal(helix.calls[0].method, 'DELETE')
  assert.equal(helix.calls[0].path, '/moderation/banned')
  assert.deepEqual(helix.calls[0].query, {
    broadcaster_id: 'broadcaster-1',
    moderator_id: 'mod-1',
    user_id: 'user-1'
  })
  assert.equal(helix.calls[0].body, undefined, 'unban не принимает reason/duration')
}

/* ---------------------- moderation: reason and duration -------------------- */

{
  const helix = fakeHelix()

  await moderate({ sourceId: 'src-1', action: 'timeout', userId: 'u' }, deps(helix))
  assert.deepEqual((helix.calls[0].body as { data: unknown }).data, {
    user_id: 'u',
    duration: 600
  })

  await moderate({ sourceId: 'src-1', action: 'timeout', userId: 'u', duration: 0 }, deps(helix))
  assert.equal((helix.calls[1].body as { data: { duration: number } }).data.duration, 1)

  await moderate(
    { sourceId: 'src-1', action: 'timeout', userId: 'u', duration: 99_999_999 },
    deps(helix)
  )
  assert.equal((helix.calls[2].body as { data: { duration: number } }).data.duration, 1_209_600)

  await moderate(
    { sourceId: 'src-1', action: 'ban', userId: 'u', duration: 60, reason: '  ' + 'я'.repeat(600) },
    deps(helix)
  )
  const banData = (helix.calls[3].body as { data: { reason: string; duration?: number } }).data
  assert.equal(banData.reason.length, 500, 'причина обрезается до лимита Twitch')
  assert.equal('duration' in banData, false, 'бан не получает duration')
}

/* --------------------------- moderation: delete --------------------------- */

{
  const helix = fakeHelix()
  await moderate(
    { sourceId: 'src-1', action: 'delete', messageId: 'src-1:abc:def' },
    deps(helix)
  )
  assert.equal(helix.calls[0].method, 'DELETE')
  assert.equal(helix.calls[0].path, '/moderation/chat')
  assert.equal(helix.calls[0].query?.message_id, 'abc:def')
}

/* --------------------------- moderation: errors --------------------------- */

{
  const helix = fakeHelix({
    fail: new HelixError(403, 'Нет прав модератора на этом канале')
  })
  const result = await moderate({ sourceId: 'src-1', action: 'ban', userId: 'u' }, deps(helix))
  assert.deepEqual(result, { ok: false, error: 'Нет прав модератора на этом канале' })
}

assert.deepEqual(mapModError(new HelixError(401, 'x')), {
  ok: false,
  error: 'Сессия Twitch истекла — войдите заново'
})
assert.deepEqual(mapModError(new HelixError(429, 'Слишком много запросов к Twitch. Повторите через 30 с')), {
  ok: false,
  error: 'Слишком много запросов к Twitch. Повторите через 30 с'
})
assert.deepEqual(mapModError(new Error('boom')), { ok: false, error: 'boom' })

/* ------------------------- moderation: preconditions ---------------------- */

{
  const helix = fakeHelix()
  const result = await moderate(
    { sourceId: 'src-1', action: 'ban', userId: 'u' },
    deps(helix, { loggedIn: false })
  )
  assert.match(result.error ?? '', /войти/)
  assert.equal(helix.calls.length, 0)
}

{
  const helix = fakeHelix()
  const result = await moderate({ sourceId: 'nope', action: 'ban', userId: 'u' }, deps(helix))
  assert.deepEqual(result, { ok: false, error: 'Источник не найден' })
}

{
  const helix = fakeHelix({ broadcasterId: null })
  const result = await moderate({ sourceId: 'src-1', action: 'ban', userId: 'u' }, deps(helix))
  assert.match(result.error ?? '', /не найден/)
}

console.log('✓ moderation tests passed')
