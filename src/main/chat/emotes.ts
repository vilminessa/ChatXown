import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EmoteDef, EmoteProviders } from '../../shared/types'

/** `[name, url]` pairs; later pairs override earlier ones with the same name. */
export type EmotePairs = Array<[string, string]>

interface CacheEntry {
  ts: number
  emotes: EmotePairs
}

type DiskCache = Record<string, CacheEntry>

export interface EmoteCacheOptions {
  /**
   * Cache directory (in the app: `app.getPath('userData')`) or an explicit
   * `.json` file path (the existing call in index.ts passes a file).
   * Omit for an in-memory-only cache.
   */
  location?: string
  /** HTTP JSON loader; injectable so tests never touch the network. */
  fetchJson?: (url: string) => Promise<unknown>
  /** Clock, injectable for TTL tests. */
  now?: () => number
  ttlMs?: number
}

const CACHE_FILE = 'emotes-cache.json'
const DEFAULT_TTL = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT = 8_000

async function defaultFetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) })
  if (!res.ok) throw new Error(`${url} -> ${res.status}`)
  return res.json()
}

function withHttps(url: string): string {
  return url.startsWith('//') ? `https:${url}` : url
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/* ----------------------------- provider parsing ---------------------------- */

function sevenTvPairs(list: unknown): EmotePairs {
  if (!Array.isArray(list)) return []
  return list
    .filter((e) => e?.name && e?.data?.host?.url)
    .map((e) => [String(e.name), `${trimSlash(withHttps(String(e.data.host.url)))}/2x.webp`])
}

export function parse7tvEmotes(json: any): EmotePairs {
  return sevenTvPairs(json?.emote_set?.emotes)
}

export function parse7tvGlobal(json: any): EmotePairs {
  return sevenTvPairs(json?.emotes)
}

function bttvPairs(list: unknown): EmotePairs {
  if (!Array.isArray(list)) return []
  return list
    .filter((e) => e?.code && e?.id)
    .map((e) => [String(e.code), `https://cdn.betterttv.net/emote/${e.id}/2x`])
}

export function parseBttvEmotes(json: any): EmotePairs {
  const list = [...(json?.channelEmotes ?? []), ...(json?.sharedEmotes ?? [])]
  return bttvPairs(list)
}

export function parseBttvGlobal(json: any): EmotePairs {
  return bttvPairs(json)
}

export function parseFfzSets(sets: any): EmotePairs {
  const out: EmotePairs = []
  for (const set of Object.values(sets ?? {}) as any[]) {
    for (const emote of set?.emoticons ?? []) {
      const url = emote?.urls?.['2'] ?? emote?.urls?.['1']
      if (emote?.name && url) out.push([String(emote.name), withHttps(String(url))])
    }
  }
  return out
}

/* --------------------------------- fetching -------------------------------- */

type FetchJson = (url: string) => Promise<unknown>

async function fetch7tv(fetchJson: FetchJson, roomId: string): Promise<EmotePairs> {
  return parse7tvEmotes(await fetchJson(`https://7tv.io/v3/users/twitch/${roomId}`))
}

async function fetch7tvGlobal(fetchJson: FetchJson): Promise<EmotePairs> {
  return parse7tvGlobal(await fetchJson('https://7tv.io/v3/emote-sets/global'))
}

async function fetchBttv(fetchJson: FetchJson, roomId: string): Promise<EmotePairs> {
  return parseBttvEmotes(
    await fetchJson(`https://api.betterttv.net/3/cached/users/twitch/${roomId}`)
  )
}

async function fetchBttvGlobal(fetchJson: FetchJson): Promise<EmotePairs> {
  return parseBttvGlobal(await fetchJson('https://api.betterttv.net/3/cached/emotes/global'))
}

async function fetchFfz(fetchJson: FetchJson, roomId: string): Promise<EmotePairs> {
  try {
    const json: any = await fetchJson(`https://api.frankerfacez.com/v1/room/id/${roomId}`)
    return parseFfzSets(json?.sets)
  } catch {
    return []
  }
}

async function fetchFfzGlobal(fetchJson: FetchJson): Promise<EmotePairs> {
  const json: any = await fetchJson('https://api.frankerfacez.com/v1/set/global')
  return parseFfzSets(json?.sets)
}

/* ------------------------------- disk cache -------------------------------- */

function resolveCacheFile(location: string): string {
  return /\.json$/i.test(location) ? location : join(location, CACHE_FILE)
}

function isPair(value: unknown): value is [string, string] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  )
}

/** Reads the cache file, silently dropping entries that do not have the expected shape. */
function readCacheFile(file: string): DiskCache {
  try {
    if (!existsSync(file)) return {}
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: DiskCache = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = value as Partial<CacheEntry> | null
      if (!entry || typeof entry.ts !== 'number' || !Number.isFinite(entry.ts)) continue
      if (!Array.isArray(entry.emotes)) continue
      const emotes = entry.emotes.filter(isPair)
      if (emotes.length === 0) continue
      out[key] = { ts: entry.ts, emotes }
    }
    return out
  } catch {
    return {}
  }
}

function cacheKey(roomId: string, providers: EmoteProviders): string {
  const set = `${providers.sevenTv ? '7' : ''}${providers.bttv ? 'b' : ''}${providers.ffz ? 'f' : ''}`
  return `${roomId}:${set || 'none'}`
}

function toMap(pairs: EmotePairs): Map<string, EmoteDef> {
  const map = new Map<string, EmoteDef>()
  for (const [name, url] of pairs) map.set(name, { name, url })
  return map
}

export class EmoteCache {
  private file: string | null
  private entries: DiskCache
  private inflight = new Map<string, Promise<EmotePairs>>()
  private fetchJson: FetchJson
  private now: () => number
  private ttlMs: number

  constructor(options: EmoteCacheOptions = {}) {
    this.file = options.location ? resolveCacheFile(options.location) : null
    this.entries = this.file ? readCacheFile(this.file) : {}
    this.fetchJson = options.fetchJson ?? defaultFetchJson
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL
  }

  /**
   * Loads channel + global emotes for the enabled providers.
   * Results are cached on disk for `ttlMs` under `roomId + provider set`;
   * concurrent requests for the same key share one network round.
   */
  load(roomId: string, providers: EmoteProviders): Promise<Map<string, EmoteDef>> {
    if (!providers.bttv && !providers.ffz && !providers.sevenTv) {
      return Promise.resolve(new Map())
    }

    const key = cacheKey(roomId, providers)
    const entry = this.entries[key]
    if (entry && this.now() - entry.ts < this.ttlMs) {
      return Promise.resolve(toMap(entry.emotes))
    }

    let pending = this.inflight.get(key)
    if (!pending) {
      pending = this.fetchAll(roomId, providers)
        .then((pairs) => {
          if (pairs.length > 0) {
            this.entries[key] = { ts: this.now(), emotes: pairs }
            this.persist()
          }
          return pairs
        })
        .finally(() => this.inflight.delete(key))
      this.inflight.set(key, pending)
    }
    return pending.then(toMap)
  }

  private async fetchAll(roomId: string, providers: EmoteProviders): Promise<EmotePairs> {
    const none: EmotePairs = []
    const safe = async (promise: Promise<EmotePairs>): Promise<EmotePairs> => {
      try {
        return await promise
      } catch {
        return []
      }
    }

    const [ffzGlobal, ffzRoom, bttvGlobal, bttvRoom, tvGlobal, tvRoom] = await Promise.all([
      providers.ffz ? safe(fetchFfzGlobal(this.fetchJson)) : none,
      providers.ffz ? safe(fetchFfz(this.fetchJson, roomId)) : none,
      providers.bttv ? safe(fetchBttvGlobal(this.fetchJson)) : none,
      providers.bttv ? safe(fetchBttv(this.fetchJson, roomId)) : none,
      providers.sevenTv ? safe(fetch7tvGlobal(this.fetchJson)) : none,
      providers.sevenTv ? safe(fetch7tv(this.fetchJson, roomId)) : none
    ])

    // Ascending priority: FFZ < BTTV < 7TV, channel set overrides global.
    return [
      ...ffzGlobal,
      ...ffzRoom,
      ...bttvGlobal,
      ...bttvRoom,
      ...tvGlobal,
      ...tvRoom
    ]
  }

  private persist(): void {
    if (!this.file) return
    const now = this.now()
    for (const [key, entry] of Object.entries(this.entries)) {
      if (now - entry.ts >= this.ttlMs) delete this.entries[key]
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.entries))
    } catch {
      /* ignore */
    }
  }
}

/* --------------------------- module-level facade --------------------------- */

let shared: EmoteCache | null = null

/**
 * Configures the process-wide emote cache.
 * Accepts a cache directory (`app.getPath('userData')`) or a full file path.
 */
export function initEmoteCache(location: string): void {
  shared = new EmoteCache({ location })
}

export function loadEmotes(
  roomId: string,
  providers: EmoteProviders
): Promise<Map<string, EmoteDef>> {
  shared ??= new EmoteCache()
  return shared.load(roomId, providers)
}
