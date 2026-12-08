import { shell } from 'electron'
import { IPC } from '../shared/ipc'
import type {
  AddSourceResult,
  AppConfig,
  AuthStatus,
  DeviceFlowStart,
  DevicePollResult,
  InteractiveState,
  ModAction,
  ModRequest,
  ModResult,
  OverlayAction,
  Platform,
  ScreenRect,
  SourceConfig,
  SourceStatus
} from '../shared/types'
import { handleIpc, onIpc } from './ipc-guard'
import { makeSource, parseSourceInput, store } from './store'
import { auth } from './twitch/auth'
import { performModeration } from './twitch/moderation'
import { clampChatRect } from './windows'

export interface IpcDeps {
  getStatuses: () => SourceStatus[]
  overlayAction: (action: OverlayAction) => void
  setInteractive: (state: InteractiveState) => void
  broadcast: (channel: string, payload?: unknown) => void
}

const MAX_SOURCES = 24

/**
 * Hosts the app actually opens externally: Twitch device verification
 * (www.twitch.tv/activate, returned by the device flow) and the app console
 * link (dev.twitch.tv/console/apps). Only https is ever handed to the OS.
 */
export function isAllowedExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return host === 'twitch.tv' || host.endsWith('.twitch.tv')
}

/* ------------------------------ moderation ------------------------------ */

const MOD_ACTIONS: ReadonlySet<string> = new Set<ModAction>(['delete', 'timeout', 'ban', 'unban'])
const MAX_ID_LENGTH = 200
const MAX_NAME_LENGTH = 100
const MAX_REASON_LENGTH = 500
/** Twitch caps timeouts at 14 days. */
const MAX_TIMEOUT_SECONDS = 1_209_600

type ModValidation = { ok: true; request: ModRequest } | { ok: false; error: string }

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > max) return null
  return text
}

/** Shape-check an untrusted renderer payload before it reaches the Twitch API. */
function validateModRequest(value: unknown): ModValidation {
  const invalid: ModValidation = { ok: false, error: 'Некорректный запрос модерации' }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid

  const raw = value as Record<string, unknown>
  const sourceId = boundedString(raw.sourceId, MAX_ID_LENGTH)
  if (!sourceId) return invalid
  if (typeof raw.action !== 'string' || !MOD_ACTIONS.has(raw.action)) return invalid

  const action = raw.action as ModAction
  const request: ModRequest = { sourceId, action }

  if (action === 'delete') {
    const messageId = boundedString(raw.messageId, MAX_ID_LENGTH)
    if (!messageId) return invalid
    request.messageId = messageId
  } else {
    const userId = boundedString(raw.userId, MAX_ID_LENGTH)
    if (!userId) return invalid
    request.userId = userId
  }

  if (raw.userName !== undefined) {
    const userName = boundedString(raw.userName, MAX_NAME_LENGTH)
    if (!userName) return invalid
    request.userName = userName
  }

  if (raw.reason !== undefined) {
    const reason = boundedString(raw.reason, MAX_REASON_LENGTH)
    if (!reason) return invalid
    request.reason = reason
  }

  if (raw.duration !== undefined) {
    if (typeof raw.duration !== 'number' || !Number.isFinite(raw.duration)) return invalid
    request.duration = Math.min(Math.max(Math.round(raw.duration), 1), MAX_TIMEOUT_SECONDS)
  }

  return { ok: true, request }
}

export function registerIpc(deps: IpcDeps): void {
  handleIpc(IPC.configGet, (): AppConfig => store.get())

  handleIpc(IPC.configPatch, (_event, patch: unknown): AppConfig => store.patch(patch))

  handleIpc(
    IPC.stateGet,
    (): { config: AppConfig; statuses: SourceStatus[]; auth: AuthStatus } => ({
      config: store.get(),
      statuses: deps.getStatuses(),
      auth: auth.status()
    })
  )

  handleIpc(
    IPC.sourcesAdd,
    (_event, payload: { input: string; platform?: Platform }): AddSourceResult => {
      const config = store.get()
      if (config.sources.length >= MAX_SOURCES) {
        return { ok: false, error: `Максимум ${MAX_SOURCES} источников` }
      }

      const parsed = parseSourceInput(payload?.input ?? '', payload?.platform)
      if (parsed.error || !parsed.channel) {
        return { ok: false, error: parsed.error ?? 'Не удалось распознать канал' }
      }
      if (config.sources.some((s) => s.platform === parsed.platform && s.channel === parsed.channel)) {
        return { ok: false, error: `Канал ${parsed.channel} уже добавлен` }
      }

      const source = makeSource(parsed.platform, parsed.channel, config.sources.length)
      const next = store.set({ ...config, sources: [...config.sources, source] })
      return { ok: true, config: next }
    }
  )

  handleIpc(
    IPC.sourcesUpdate,
    (_event, payload: { id: string; patch: Partial<SourceConfig> }): AddSourceResult => {
      const config = store.get()
      const index = config.sources.findIndex((s) => s.id === payload?.id)
      if (index === -1) return { ok: false, error: 'Источник не найден' }

      const current = config.sources[index]
      const patch = payload.patch ?? {}
      const updated: SourceConfig = { ...current }

      if (typeof patch.label === 'string') updated.label = patch.label.slice(0, 60)
      if (typeof patch.enabled === 'boolean') updated.enabled = patch.enabled
      if (typeof patch.accent === 'string' && /^#[0-9a-f]{6}$/i.test(patch.accent)) {
        updated.accent = patch.accent
      }
      if (patch.emotes) {
        updated.emotes = {
          bttv: patch.emotes.bttv !== false,
          ffz: patch.emotes.ffz !== false,
          sevenTv: patch.emotes.sevenTv !== false
        }
      }
      if (patch.filter) {
        updated.filter = {
          hideUsers: (patch.filter.hideUsers ?? current.filter.hideUsers).map(String).slice(0, 500),
          hideWords: (patch.filter.hideWords ?? current.filter.hideWords).map(String).slice(0, 500)
        }
      }
      if (typeof patch.channel === 'string' && patch.channel !== current.channel) {
        const parsed = parseSourceInput(patch.channel, current.platform)
        if (parsed.error) return { ok: false, error: parsed.error }
        updated.channel = parsed.channel
      }

      const sources = [...config.sources]
      sources[index] = updated
      return { ok: true, config: store.set({ ...config, sources }) }
    }
  )

  handleIpc(IPC.sourcesRemove, (_event, id: string): AppConfig => {
    const config = store.get()
    return store.set({ ...config, sources: config.sources.filter((s) => s.id !== id) })
  })

  handleIpc(IPC.overlayAction, (_event, action: OverlayAction): void => {
    deps.overlayAction(action)
  })

  onIpc(IPC.overlayInteractive, (_event, state: InteractiveState): void => {
    deps.setInteractive(state)
  })

  handleIpc(IPC.chatSet, (_event, rect: unknown): AppConfig => {
    // `null` resets the chat area to the whole window; anything malformed keeps the
    // current layout, and a real rect is clamped to the selected display in main.
    if (rect === null) return store.patch({ overlay: { chat: null } })
    if (!rect || typeof rect !== 'object' || Array.isArray(rect)) return store.get()
    return store.patch({ overlay: { chat: clampChatRect(rect as ScreenRect) } })
  })

  handleIpc(IPC.openExternal, (_event, url: unknown): void => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url)
  })

  handleIpc(IPC.authStatus, (): AuthStatus => auth.status())

  handleIpc(
    IPC.authDeviceStart,
    async (_event, clientId: string): Promise<{ ok: boolean; device?: DeviceFlowStart; error?: string }> => {
      try {
        const device = await auth.startDevice(clientId)
        return { ok: true, device }
      } catch (error) {
        return { ok: false, error: (error as Error).message }
      }
    }
  )

  handleIpc(IPC.authDevicePoll, async (_event, clientId: string): Promise<DevicePollResult> => {
    const result = await auth.pollDevice(clientId)
    if (result.state === 'ok' || result.state === 'error' || result.state === 'expired') {
      deps.broadcast(IPC.authChanged, result.auth)
    }
    return result
  })

  handleIpc(IPC.authLogout, (): AuthStatus => {
    auth.logout()
    const status = auth.status()
    deps.broadcast(IPC.authChanged, status)
    return status
  })

  handleIpc(IPC.modAction, (_event, request: unknown): Promise<ModResult> => {
    const parsed = validateModRequest(request)
    if (!parsed.ok) return Promise.resolve({ ok: false, error: parsed.error })
    return performModeration(parsed.request)
  })
}
