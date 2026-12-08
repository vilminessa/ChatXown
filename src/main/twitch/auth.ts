import { safeStorage } from 'electron'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import type { AuthStatus, DeviceFlowStart, DevicePollResult } from '../../shared/types'

const OAUTH = 'https://id.twitch.tv/oauth2'

/** Scopes the device flow asks for and that the account panel displays. */
export const AUTH_SCOPES = [
  'moderator:manage:banned_users',
  'moderator:manage:chat_messages'
]

export interface TwitchTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scopes: string[]
  login: string
  userId: string
  clientId: string
}

interface PendingDevice {
  deviceCode: string
  interval: number
  expiresAt: number
}

interface ValidateResponse {
  login: string
  user_id: string
  scopes: string[]
  expires_in: number
}

type ValidateResult =
  | { state: 'valid'; info: ValidateResponse }
  | { state: 'invalid' }
  | { state: 'unreachable' }

export class TwitchAuth {
  private tokens: TwitchTokens | null = null
  private pending: PendingDevice | null = null
  private file = ''
  private refreshing: Promise<void> | null = null
  /** Bumped on logout so an in-flight refresh cannot resurrect the session. */
  private generation = 0
  private warnedNoEncryption = false

  init(file: string): void {
    this.file = file
    this.load()
    if (this.tokens) void this.validateOnStartup()
  }

  /* ------------------------------- persistence ------------------------------ */

  private load(): void {
    try {
      if (!this.file || !existsSync(this.file)) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { enc?: unknown; data?: unknown }
      if (!raw || typeof raw.data !== 'string') throw new Error('unexpected token file format')
      const json =
        raw.enc === true
          ? safeStorage.decryptString(Buffer.from(raw.data, 'base64'))
          : Buffer.from(raw.data, 'base64').toString('utf8')
      if (raw.enc !== true) {
        console.warn(
          '[auth] token file is not encrypted (legacy format); it will be re-encrypted on the next save'
        )
      }
      const parsed = JSON.parse(json) as TwitchTokens
      if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
        throw new Error('unexpected token payload')
      }
      this.tokens = parsed
    } catch (error) {
      console.warn('[auth] failed to load tokens', error)
      this.tokens = null
    }
  }

  private removeFile(): void {
    try {
      if (this.file && existsSync(this.file)) unlinkSync(this.file)
    } catch (error) {
      console.warn('[auth] failed to remove tokens', error)
    }
  }

  /** True when the OS can encrypt secrets properly (not merely obfuscate them). */
  private canEncrypt(): boolean {
    if (!safeStorage.isEncryptionAvailable()) return false
    if (process.platform === 'linux') {
      try {
        // `basic_text` is plain-text obfuscation, not encryption.
        if (safeStorage.getSelectedStorageBackend() === 'basic_text') return false
      } catch {
        /* older Electron without the backend query: keep the default answer */
      }
    }
    return true
  }

  private warnNoEncryption(): void {
    if (this.warnedNoEncryption) return
    this.warnedNoEncryption = true
    console.warn(
      '[auth] secure storage is unavailable: tokens stay in memory and will not be written to disk'
    )
  }

  private persist(): void {
    if (!this.file) return
    try {
      if (!this.tokens) {
        this.removeFile()
        return
      }
      // Never fall back to base64 "encryption": without safeStorage the tokens
      // simply live in memory for this session.
      if (!this.canEncrypt()) {
        this.warnNoEncryption()
        return
      }
      const payload = JSON.stringify({
        enc: true,
        data: safeStorage.encryptString(JSON.stringify(this.tokens)).toString('base64')
      })
      const dir = dirname(this.file)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') {
        try {
          chmodSync(dir, 0o700)
        } catch {
          /* best effort: the token file itself is still 0600 */
        }
      }
      // Write to a temp file and rename so a crash never leaves a half-written
      // auth.json behind, and so the file is never readable with loose modes.
      const tmp = `${this.file}.${process.pid}.tmp`
      try {
        writeFileSync(tmp, payload, { mode: 0o600 })
        if (process.platform !== 'win32') chmodSync(tmp, 0o600)
        renameSync(tmp, this.file)
      } catch (error) {
        try {
          unlinkSync(tmp)
        } catch {
          /* the temp file may not have been created */
        }
        throw error
      }
    } catch (error) {
      console.warn('[auth] failed to persist tokens', error)
    }
  }

  /* --------------------------------- status -------------------------------- */

  status(): AuthStatus {
    return {
      loggedIn: Boolean(this.tokens?.accessToken),
      login: this.tokens?.login,
      userId: this.tokens?.userId,
      scopes: this.tokens?.scopes,
      hasClientId: Boolean(this.tokens?.clientId)
    }
  }

  /* ------------------------------ device flow ------------------------------ */

  async startDevice(clientId: string): Promise<DeviceFlowStart> {
    if (!clientId) throw new Error('Укажите Client ID приложения Twitch в настройках')
    const params = new URLSearchParams({ client_id: clientId, scopes: AUTH_SCOPES.join(' ') })
    const res = await fetch(`${OAUTH}/device?${params.toString()}`, { method: 'POST' })
    const json = (await res.json()) as Record<string, any>
    if (!res.ok) throw new Error(json?.message ?? `Twitch вернул ${res.status}`)
    this.pending = {
      deviceCode: String(json.device_code),
      interval: Number(json.interval) || 5,
      expiresAt: Date.now() + (Number(json.expires_in) || 1800) * 1000
    }
    return {
      userCode: String(json.user_code),
      verificationUri: String(json.verification_uri),
      expiresIn: Number(json.expires_in) || 1800,
      interval: Number(json.interval) || 5
    }
  }

  async pollDevice(clientId: string): Promise<DevicePollResult> {
    const pending = this.pending
    if (!pending) {
      return { state: 'error', auth: this.status(), error: 'Вход не был начат' }
    }
    if (Date.now() > pending.expiresAt) {
      this.pending = null
      return { state: 'expired', auth: this.status(), error: 'Код истёк, начните вход заново' }
    }

    const body = new URLSearchParams({
      client_id: clientId,
      scopes: AUTH_SCOPES.join(' '),
      device_code: pending.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    })
    const res = await fetch(`${OAUTH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, any>

    if (res.ok) {
      this.pending = null
      await this.acceptTokens(clientId, json)
      return { state: 'ok', auth: this.status() }
    }

    const message = String(json.message ?? '')
    if (message === 'authorization_pending') {
      return { state: 'pending', auth: this.status() }
    }
    if (message === 'slow_down') {
      pending.interval += 5
      return { state: 'pending', auth: this.status() }
    }
    this.pending = null
    if (message === 'expired_token') {
      return { state: 'expired', auth: this.status(), error: 'Код истёк, начните вход заново' }
    }
    return {
      state: 'error',
      auth: this.status(),
      error: message === 'access_denied' ? 'Доступ отклонён' : message || `Twitch вернул ${res.status}`
    }
  }

  get pendingInterval(): number {
    return this.pending?.interval ?? 5
  }

  cancelDevice(): void {
    this.pending = null
  }

  /* --------------------------------- tokens -------------------------------- */

  private async acceptTokens(clientId: string, json: Record<string, any>): Promise<void> {
    const accessToken = String(json.access_token ?? '')
    if (!accessToken) throw new Error('Twitch не вернул access_token')
    const generation = this.generation
    const info = await this.validate(accessToken)
    // The user logged out (or started another login) while we were validating.
    if (generation !== this.generation) return
    this.tokens = {
      accessToken,
      refreshToken: String(json.refresh_token ?? ''),
      expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
      scopes: info.state === 'valid' ? info.info.scopes : AUTH_SCOPES,
      login: info.state === 'valid' ? info.info.login : '',
      userId: info.state === 'valid' ? info.info.user_id : '',
      clientId
    }
    this.persist()
  }

  private async validate(accessToken: string): Promise<ValidateResult> {
    try {
      const res = await fetch(`${OAUTH}/validate`, {
        headers: { Authorization: `OAuth ${accessToken}` }
      })
      // 401 means the token is really dead; anything else (5xx, 429) is not our call to make.
      if (res.status === 401) return { state: 'invalid' }
      if (!res.ok) return { state: 'unreachable' }
      return { state: 'valid', info: (await res.json()) as ValidateResponse }
    } catch {
      return { state: 'unreachable' }
    }
  }

  /** Startup check: refresh metadata, renew an expiring token, drop a dead session. */
  private async validateOnStartup(): Promise<void> {
    const generation = this.generation
    const tokens = this.tokens
    if (!tokens) return
    const result = await this.validate(tokens.accessToken)
    if (generation !== this.generation || !this.tokens) return

    if (result.state === 'valid') {
      this.tokens = {
        ...this.tokens,
        login: result.info.login || this.tokens.login,
        userId: result.info.user_id || this.tokens.userId,
        scopes: Array.isArray(result.info.scopes) ? result.info.scopes : this.tokens.scopes,
        expiresAt: Date.now() + (Number(result.info.expires_in) || 3600) * 1000
      }
      this.persist()
      await this.refreshIfExpiring()
      return
    }

    if (result.state === 'invalid') {
      if (!this.tokens.refreshToken) {
        this.invalidate()
        return
      }
      try {
        // refresh() itself clears the session when Twitch rejects the grant.
        await this.refresh()
      } catch {
        /* network trouble: keep the saved session and retry on the next API call */
      }
      return
    }

    // Twitch unreachable at startup: keep the session, only renew if locally expired.
    await this.refreshIfExpiring()
  }

  private async refreshIfExpiring(): Promise<void> {
    if (!this.tokens) return
    if (this.tokens.expiresAt - Date.now() > 5 * 60 * 1000) return
    try {
      await this.refresh()
    } catch {
      /* keep the tokens; a hard failure will surface on the next API call */
    }
  }

  /** Renews the access token. Concurrent callers share one request. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    const promise = this.doRefresh().finally(() => {
      // A logout/new login may have replaced the shared promise in the meantime.
      if (this.refreshing === promise) this.refreshing = null
    })
    this.refreshing = promise
    return promise
  }

  private async doRefresh(): Promise<void> {
    const tokens = this.tokens
    if (!tokens?.refreshToken) throw new Error('Нет refresh token')
    const generation = this.generation
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId
    })
    const res = await fetch(`${OAUTH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
    // Logged out (or re-logged-in) while the request was in flight: drop the result.
    if (generation !== this.generation || this.tokens !== tokens) return

    if (!res.ok) {
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        this.invalidate()
        throw new Error('Сессия Twitch истекла, войдите заново')
      }
      throw new Error('Twitch временно недоступен, попробуйте позже')
    }

    const json = (await res.json()) as Record<string, any>
    if (generation !== this.generation || this.tokens !== tokens) return
    const accessToken = String(json.access_token ?? '')
    if (!accessToken) throw new Error('Twitch не вернул access_token')
    this.tokens = {
      ...tokens,
      accessToken,
      refreshToken: String(json.refresh_token ?? tokens.refreshToken),
      expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000
    }
    this.persist()
  }

  async getToken(): Promise<string | null> {
    if (!this.tokens) return null
    if (this.tokens.expiresAt - Date.now() < 60_000) {
      try {
        await this.refresh()
      } catch {
        return null
      }
    }
    return this.tokens?.accessToken ?? null
  }

  /** Drops the session (e.g. Twitch rejected the token) and removes it from disk. */
  invalidate(): void {
    this.generation += 1
    this.tokens = null
    this.persist()
  }

  /** Full logout: clears memory, the pending device flow and auth.json. */
  logout(): void {
    this.generation += 1
    this.tokens = null
    this.pending = null
    this.refreshing = null
    this.persist()
  }
}

export const auth = new TwitchAuth()
