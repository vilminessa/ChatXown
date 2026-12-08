import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backoffDelay, retrySeconds } from '../src/main/chat/backoff'
import {
  EmoteCache,
  parse7tvEmotes,
  parse7tvGlobal,
  parseBttvEmotes,
  parseBttvGlobal,
  parseFfzSets
} from '../src/main/chat/emotes'
import type { EmoteProviders } from '../src/shared/types'

/* -------------------------------- backoff -------------------------------- */

// exponent doubles per attempt, capped
assert.equal(backoffDelay(0, { baseMs: 1000, maxMs: 30_000, jitter: 0 }), 1000)
assert.equal(backoffDelay(1, { baseMs: 1000, maxMs: 30_000, jitter: 0 }), 2000)
assert.equal(backoffDelay(4, { baseMs: 1000, maxMs: 30_000, jitter: 0 }), 16_000)
assert.equal(backoffDelay(5, { baseMs: 1000, maxMs: 30_000, jitter: 0 }), 30_000)
assert.equal(backoffDelay(50, { baseMs: 1000, maxMs: 30_000, jitter: 0 }), 30_000)

// nonsense attempts behave like the first one
assert.equal(backoffDelay(-3, { baseMs: 500, maxMs: 10_000, jitter: 0 }), 500)
assert.equal(backoffDelay(Number.NaN, { baseMs: 500, maxMs: 10_000, jitter: 0 }), 500)

// jitter stays inside [raw * (1 - jitter), raw] and never exceeds the cap
for (let attempt = 0; attempt < 12; attempt += 1) {
  const raw = Math.min(30_000, 1000 * 2 ** attempt)
  const low = backoffDelay(attempt, {
    baseMs: 1000,
    maxMs: 30_000,
    jitter: 0.5,
    random: () => 0
  })
  const high = backoffDelay(attempt, {
    baseMs: 1000,
    maxMs: 30_000,
    jitter: 0.5,
    random: () => 1
  })
  assert.equal(low, Math.round(raw * 0.5))
  assert.equal(high, raw)
  assert.ok(low <= high)
  assert.ok(high <= 30_000)
}

// out-of-range RNG values are clamped instead of producing a negative delay
assert.ok(backoffDelay(2, { baseMs: 1000, maxMs: 30_000, jitter: 1, random: () => -5 }) >= 0)

assert.equal(retrySeconds(400), 1)
assert.equal(retrySeconds(1000), 1)
assert.equal(retrySeconds(1001), 2)

/* --------------------------- provider parsing ---------------------------- */

const sevenChannel = parse7tvEmotes({
  emote_set: {
    emotes: [
      { name: 'pepeD', data: { host: { url: '//cdn.7tv.app/emote/01/2x.webp' } } },
      { name: 'broken' },
      { data: { host: { url: '//cdn.7tv.app/emote/02/2x.webp' } } }
    ]
  }
})
assert.deepEqual(sevenChannel, [['pepeD', 'https://cdn.7tv.app/emote/01/2x.webp/2x.webp']])

const sevenGlobal = parse7tvGlobal({
  emotes: [{ name: 'GigaChad', data: { host: { url: 'https://cdn.7tv.app/emote/03/' } } }]
})
assert.deepEqual(sevenGlobal, [['GigaChad', 'https://cdn.7tv.app/emote/03/2x.webp']])

const bttvChannel = parseBttvEmotes({
  channelEmotes: [{ code: 'catJAM', id: 'cat1' }],
  sharedEmotes: [{ code: 'pepeLaugh', id: 'shared1' }, { code: 'noId' }]
})
assert.deepEqual(bttvChannel, [
  ['catJAM', 'https://cdn.betterttv.net/emote/cat1/2x'],
  ['pepeLaugh', 'https://cdn.betterttv.net/emote/shared1/2x']
])

const bttvGlobal = parseBttvGlobal([{ code: 'Sadge', id: 'g1' }, { code: 'nope' }])
assert.deepEqual(bttvGlobal, [['Sadge', 'https://cdn.betterttv.net/emote/g1/2x']])

const ffz = parseFfzSets({
  '123': {
    emoticons: [
      { name: 'Hmm', urls: { 1: '//cdn.frankerfacez.com/emote/1/1' } },
      { name: 'Wide', urls: { 2: '//cdn.frankerfacez.com/emote/2/2' } },
      { name: 'noUrl' }
    ]
  }
})
assert.deepEqual(ffz, [
  ['Hmm', 'https://cdn.frankerfacez.com/emote/1/1'],
  ['Wide', 'https://cdn.frankerfacez.com/emote/2/2']
])

// malformed payloads degrade to an empty list instead of throwing
assert.deepEqual(parse7tvEmotes(null), [])
assert.deepEqual(parse7tvGlobal({ emotes: 'nope' }), [])
assert.deepEqual(parseBttvEmotes({}), [])
assert.deepEqual(parseBttvGlobal({}), [])
assert.deepEqual(parseFfzSets(undefined), [])

/* ------------------------------ emote cache ------------------------------ */

const ALL_PROVIDERS: EmoteProviders = { bttv: true, ffz: true, sevenTv: true }

function fixtureFetch(calls: string[]) {
  return async (url: string): Promise<unknown> => {
    calls.push(url)
    if (url.includes('7tv.io/v3/users/twitch/')) {
      return { emote_set: { emotes: [{ name: 'Seven', data: { host: { url: '//cdn.7tv.app/emote/1' } } }] } }
    }
    if (url.includes('7tv.io/v3/emote-sets/global')) {
      return { emotes: [{ name: 'SevenGlobal', data: { host: { url: '//cdn.7tv.app/emote/2' } } }] }
    }
    if (url.includes('betterttv.net/3/cached/users/twitch/')) {
      return { channelEmotes: [{ code: 'Bttv', id: 'b1' }], sharedEmotes: [{ code: 'BttvShared', id: 'b2' }] }
    }
    if (url.includes('betterttv.net/3/cached/emotes/global')) {
      return [{ code: 'BttvGlobal', id: 'b3' }]
    }
    if (url.includes('frankerfacez.com/v1/room/id/')) {
      return { sets: { 1: { emoticons: [{ name: 'Ffz', urls: { 2: '//cdn.ffz.com/1' } }] } } }
    }
    if (url.includes('frankerfacez.com/v1/set/global')) {
      return { sets: { 2: { emoticons: [{ name: 'FfzGlobal', urls: { 1: '//cdn.ffz.com/2' } }] } } }
    }
    throw new Error(`unexpected url: ${url}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'chatxown-emotes-'))
let now = 1_000_000
try {
  // first load fetches every enabled provider
  const calls: string[] = []
  let cache = new EmoteCache({ location: dir, fetchJson: fixtureFetch(calls), now: () => now })
  const first = await cache.load('42', ALL_PROVIDERS)
  assert.equal(calls.length, 6)
  assert.equal(first.get('Seven')?.url, 'https://cdn.7tv.app/emote/1/2x.webp')
  assert.equal(first.get('SevenGlobal')?.url, 'https://cdn.7tv.app/emote/2/2x.webp')
  assert.equal(first.get('Bttv')?.url, 'https://cdn.betterttv.net/emote/b1/2x')
  assert.equal(first.get('BttvShared')?.url, 'https://cdn.betterttv.net/emote/b2/2x')
  assert.equal(first.get('BttvGlobal')?.url, 'https://cdn.betterttv.net/emote/b3/2x')
  assert.equal(first.get('Ffz')?.url, 'https://cdn.ffz.com/1')
  assert.equal(first.get('FfzGlobal')?.url, 'https://cdn.ffz.com/2')

  // second load is served from memory, no new requests
  await cache.load('42', ALL_PROVIDERS)
  assert.equal(calls.length, 6)

  // a fresh instance reads the persisted JSON from disk
  cache = new EmoteCache({ location: dir, fetchJson: fixtureFetch(calls), now: () => now })
  const fromDisk = await cache.load('42', ALL_PROVIDERS)
  assert.equal(calls.length, 6)
  assert.equal(fromDisk.get('Seven')?.url, 'https://cdn.7tv.app/emote/1/2x.webp')

  // provider set is part of the key: enabling only BTTV misses the cached entry
  const bttvOnly = await cache.load('42', { bttv: true, ffz: false, sevenTv: false })
  assert.ok(bttvOnly.has('Bttv'))
  assert.ok(!bttvOnly.has('Seven'))
  assert.equal(calls.length, 8)

  // ... and switching to 7TV only fetches 7TV again
  const sevenOnly = await cache.load('42', { bttv: false, ffz: false, sevenTv: true })
  assert.ok(sevenOnly.has('Seven'))
  assert.ok(!sevenOnly.has('Bttv'))
  assert.equal(calls.length, 10)

  // TTL: after 6 h the entry expires and is fetched again
  now += 6 * 60 * 60 * 1000 + 1
  await cache.load('42', ALL_PROVIDERS)
  assert.equal(calls.length, 16)

  // concurrent loads for the same key share one in-flight round
  const calls2: string[] = []
  const cache2 = new EmoteCache({ location: dir, fetchJson: fixtureFetch(calls2), now: () => now })
  const [a, b] = await Promise.all([cache2.load('77', ALL_PROVIDERS), cache2.load('77', ALL_PROVIDERS)])
  assert.equal(calls2.length, 6)
  assert.equal(a.get('Seven')?.url, b.get('Seven')?.url)

  // a corrupt cache file is ignored, not fatal, and gets rewritten
  const file = join(dir, 'emotes-cache.json')
  writeFileSync(file, '{"broken": [}')
  const calls3: string[] = []
  const cache3 = new EmoteCache({ location: dir, fetchJson: fixtureFetch(calls3), now: () => now })
  const recovered = await cache3.load('42', ALL_PROVIDERS)
  assert.equal(calls3.length, 6)
  assert.ok(recovered.has('Seven'))
  assert.doesNotThrow(() => JSON.parse(readFileSync(file, 'utf8')))

  // structurally invalid entries are dropped individually
  writeFileSync(
    file,
    JSON.stringify({
      '42:7bf': { ts: now, emotes: [['ok', 'https://x'], ['bad'], ['also-bad', 5]] },
      '42:bad': { ts: 'yesterday', emotes: [] },
      '42:list': []
    })
  )
  const cache4 = new EmoteCache({ location: dir, fetchJson: fixtureFetch([]), now: () => now })
  const salvaged = await cache4.load('42', ALL_PROVIDERS)
  assert.equal(salvaged.get('ok')?.url, 'https://x')
  assert.equal(salvaged.size, 1)

  // one failing provider does not break the others
  const failingFetch = async (url: string): Promise<unknown> => {
    if (url.includes('7tv.io')) throw new Error('7tv down')
    return fixtureFetch([])(url)
  }
  const cache5 = new EmoteCache({ location: dir, fetchJson: failingFetch, now: () => now })
  const partial = await cache5.load('99', ALL_PROVIDERS)
  assert.ok(partial.has('Bttv'))
  assert.ok(partial.has('Ffz'))
  assert.ok(!partial.has('Seven'))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('✓ chat tests passed')
