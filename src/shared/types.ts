export type Platform = 'twitch' | 'youtube'

export interface EmoteProviders {
  bttv: boolean
  ffz: boolean
  sevenTv: boolean
}

export interface SourceFilter {
  hideUsers: string[]
  hideWords: string[]
}

export interface SourceConfig {
  id: string
  platform: Platform
  /** twitch login (lowercase) or youtube handle / url / video id */
  channel: string
  label: string
  enabled: boolean
  accent: string
  emotes: EmoteProviders
  filter: SourceFilter
}

export interface AppearanceConfig {
  fontSize: number
  /** background alpha of message bubbles, 0..1 */
  opacity: number
  maxMessages: number
  showBadges: boolean
  showTimestamps: boolean
  /** per-source accent stripe on the left of each message */
  showSourceColor: boolean
  /** fade out old messages (ms), 0 = never */
  hideAfterMs: number
  /** max bubble width in px */
  maxBubbleWidth: number
}

export interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

export interface OverlayConfig {
  clickThrough: boolean
  visible: boolean
  /**
   * Chat area inside the fullscreen overlay window, in window coordinates (DIP).
   * `null` means the chat fills the whole overlay window.
   */
  chat: ScreenRect | null
  /**
   * Main process polls the real cursor position and decides the capture itself, as a
   * fallback when Electron's forwarded mouse events stop reaching the renderer.
   */
  pollCursor: boolean
  /**
   * Display the overlay window covers, as Electron's `Display.id`.
   * `null`/undefined means the primary display; a selection that no longer exists
   * falls back to it as well.
   */
  displayId?: number | null
}

/** A monitor the overlay can be moved to; built by the main process from `screen`. */
export interface DisplayInfo {
  id: number
  width: number
  height: number
  primary: boolean
}

export interface AppConfig {
  version: number
  sources: SourceConfig[]
  appearance: AppearanceConfig
  overlay: OverlayConfig
  twitch: {
    clientId: string
  }
  /**
   * Runtime-only monitor list attached by the main process, never persisted:
   * `sanitizeConfig` drops it and the config file never contains it.
   */
  displays?: DisplayInfo[]
}

/** Renderer asks main to capture mouse (and optionally keyboard focus) for a UI zone. */
export interface InteractiveState {
  interactive: boolean
  focus: boolean
}

export interface SourceStatus {
  id: string
  channel: string
  state: 'idle' | 'connecting' | 'connected' | 'offline' | 'error'
  detail?: string
}

/* ---------------------------------- chat --------------------------------- */

export interface Badge {
  id: string
  /** empty for text-only badges (YouTube owner/mod/verified) */
  url: string
  title?: string
  /** short text rendered when there is no image */
  label?: string
}

export interface EmoteDef {
  name: string
  url: string
}

export type Fragment =
  | { type: 'text'; text: string }
  | { type: 'emote'; url: string; alt: string }

export type ChatEventKind =
  | 'message'
  | 'action'
  | 'sub'
  | 'resub'
  | 'gift'
  | 'raid'
  | 'cheer'
  | 'system'

export interface ChatAuthor {
  name: string
  displayName: string
  color: string
  userId?: string
  badges: Badge[]
  isMod: boolean
  isBroadcaster: boolean
}

export interface ChatEvent {
  id: string
  platform: Platform
  sourceId: string
  channel: string
  kind: ChatEventKind
  author: ChatAuthor
  fragments: Fragment[]
  ts: number
  amount?: string
  /** fallback plain text for search / notifications */
  text: string
}

export interface ClearPayload {
  sourceId: string
  /** exact message ids to drop */
  ids?: string[]
  /** drop every message of this user (source-specific user id) */
  userId?: string
  /** drop everything from this source */
  all?: boolean
}

export type OverlayAction = 'toggle-click-through' | 'hide' | 'show' | 'close'

export interface AddSourceResult {
  ok: boolean
  error?: string
  config?: AppConfig
}

/* ---------------------------------- auth --------------------------------- */

export interface AuthStatus {
  loggedIn: boolean
  login?: string
  userId?: string
  scopes?: string[]
  hasClientId: boolean
}

export interface DeviceFlowStart {
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

export type DevicePollState = 'pending' | 'ok' | 'expired' | 'error'

export interface DevicePollResult {
  state: DevicePollState
  auth: AuthStatus
  error?: string
}

/* ------------------------------- moderation ------------------------------ */

export type ModAction = 'delete' | 'timeout' | 'ban' | 'unban'

export interface ModRequest {
  sourceId: string
  action: ModAction
  /** ChatEvent.id (sourceId:twitchMessageId) */
  messageId?: string
  /** Twitch user id of the target */
  userId?: string
  userName?: string
  /** timeout duration in seconds */
  duration?: number
  reason?: string
}

export interface ModResult {
  ok: boolean
  error?: string
}
