import type { AuthStatus, ModRequest, ModResult, SourceConfig } from '../../shared/types'
import { HelixError } from './helix'

/** Minimal auth surface used by moderation. */
export interface ModerationAuth {
  status(): AuthStatus
}

/** Minimal config surface used by moderation. */
export interface ModerationStore {
  get(): { sources: SourceConfig[] }
}

/** Minimal Helix surface used by moderation. */
export interface ModerationHelix {
  getUserId(login: string): Promise<string | null>
  request<T>(
    method: string,
    path: string,
    query?: Record<string, string | number | undefined>,
    body?: unknown
  ): Promise<T>
}

export interface ModerationDeps {
  auth: ModerationAuth
  store: ModerationStore
  helix: ModerationHelix
}

/** Twitch caps ban reasons at 500 characters and timeouts at two weeks. */
export const MAX_REASON_LENGTH = 500
export const MAX_TIMEOUT_SECONDS = 1_209_600
export const DEFAULT_TIMEOUT_SECONDS = 600

export function clampTimeout(duration: number | undefined): number {
  if (!Number.isFinite(duration)) return DEFAULT_TIMEOUT_SECONDS
  return Math.min(Math.max(Math.round(duration as number), 1), MAX_TIMEOUT_SECONDS)
}

export function mapModError(error: unknown): ModResult {
  if (error instanceof HelixError) {
    if (error.status === 401) {
      return { ok: false, error: 'Сессия Twitch истекла — войдите заново' }
    }
    if (error.status === 403) {
      return { ok: false, error: 'Нет прав модератора на этом канале' }
    }
    if (error.status === 404) {
      return { ok: false, error: 'Сообщение или пользователь не найдены' }
    }
    return { ok: false, error: error.message }
  }
  return { ok: false, error: (error as Error)?.message ?? 'Неизвестная ошибка' }
}

export async function moderate(request: ModRequest, deps: ModerationDeps): Promise<ModResult> {
  const me = deps.auth.status()
  if (!me.loggedIn || !me.userId) {
    return { ok: false, error: 'Нужно войти в Twitch: Настройки → Аккаунт Twitch' }
  }

  const source = deps.store.get().sources.find((s) => s.id === request.sourceId)
  if (!source || source.platform !== 'twitch') {
    return { ok: false, error: 'Источник не найден' }
  }

  try {
    const broadcasterId = await deps.helix.getUserId(source.channel)
    if (!broadcasterId) return { ok: false, error: `Канал ${source.channel} не найден в Twitch` }

    if (request.action === 'delete') {
      if (!request.messageId) return { ok: false, error: 'Не передан id сообщения' }
      // ChatEvent.id is "sourceId:twitchMessageId"; Twitch wants only the latter.
      const twitchId = request.messageId.split(':').slice(1).join(':')
      if (!twitchId) return { ok: false, error: 'Не передан id сообщения' }
      await deps.helix.request<void>('DELETE', '/moderation/chat', {
        broadcaster_id: broadcasterId,
        moderator_id: me.userId,
        message_id: twitchId
      })
      return { ok: true }
    }

    if (!request.userId) return { ok: false, error: 'Не передан id пользователя' }

    if (request.action === 'unban') {
      // Unban takes no reason or duration.
      await deps.helix.request<void>('DELETE', '/moderation/banned', {
        broadcaster_id: broadcasterId,
        moderator_id: me.userId,
        user_id: request.userId
      })
      return { ok: true }
    }

    const data: Record<string, unknown> = { user_id: request.userId }
    const reason = request.reason?.trim()
    if (reason) data.reason = reason.slice(0, MAX_REASON_LENGTH)
    // A timeout without a duration would become a permanent ban, so always send one.
    if (request.action === 'timeout') data.duration = clampTimeout(request.duration)

    await deps.helix.request<void>(
      'POST',
      '/moderation/bans',
      { broadcaster_id: broadcasterId, moderator_id: me.userId },
      { data }
    )
    return { ok: true }
  } catch (error) {
    return mapModError(error)
  }
}
