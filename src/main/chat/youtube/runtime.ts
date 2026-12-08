import { app } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

type YouTubeModule = typeof import('youtubei.js')

const BUNDLE_NAME = 'youtube.mjs'

let libPromise: Promise<YouTubeModule> | null = null
let clientPromise: Promise<any> | null = null

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * The bundle ships in `resources/` in packaged builds. During development it
 * may be absent or live in the project's `out/` directory (written by
 * `npm run bundle:youtube`), so both locations are considered.
 */
function findBundle(): string | null {
  const candidates = [join(process.resourcesPath, BUNDLE_NAME)]
  if (!app.isPackaged) candidates.push(join(app.getAppPath(), 'out', BUNDLE_NAME))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Checks the bundle against the SHA-256 manifest written next to it by
 * `scripts/bundle-youtube.mjs`. Returns false only in dev when the manifest is
 * missing (the caller then falls back to node_modules); a mismatch always
 * throws so a tampered bundle is never imported.
 */
function verifyBundle(file: string): boolean {
  const manifest = `${file}.sha256`
  if (!existsSync(manifest)) {
    if (app.isPackaged) {
      throw new Error(`Не найден манифест целостности ${BUNDLE_NAME}.sha256`)
    }
    console.warn(
      `[youtube] ${BUNDLE_NAME}.sha256 отсутствует рядом с ${BUNDLE_NAME}, использую youtubei.js из node_modules`
    )
    return false
  }
  const expected = readFileSync(manifest, 'utf8').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const actual = sha256(file)
  if (!expected || expected !== actual) {
    throw new Error(
      `Проверка целостности ${BUNDLE_NAME} не пройдена (ожидался SHA-256 ${expected || '—'}, получен ${actual}). Пересоберите бандл: npm run bundle:youtube`
    )
  }
  return true
}

function entrySpecifier(): string {
  const bundled = findBundle()
  if (bundled) {
    if (verifyBundle(bundled)) return pathToFileURL(bundled).href
  } else if (app.isPackaged) {
    throw new Error(`Не найден ${BUNDLE_NAME} в каталоге resources`)
  }
  // Dev fallback: resolve the ESM-only library straight from node_modules.
  return 'youtubei.js'
}

export function loadYouTubeLib(): Promise<YouTubeModule> {
  if (!libPromise) {
    const nativeImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<YouTubeModule>
    libPromise = nativeImport(entrySpecifier()).catch((error) => {
      // Do not cache a failure: after rebuilding the bundle a retry can succeed.
      libPromise = null
      throw error
    })
  }
  return libPromise
}

export async function getInnertube(): Promise<any> {
  if (!clientPromise) {
    clientPromise = loadYouTubeLib()
      .then(async (lib) => {
        lib.Log.setLevel(lib.Log.Level.ERROR)
        lib.Parser.setParserErrorHandler(() => {
          /* Unknown/new YouTube node types are non-fatal; keep the chat running. */
        })
        return lib.Innertube.create({ retrieve_player: false })
      })
      .catch((error) => {
        clientPromise = null
        throw error
      })
  }
  return clientPromise
}
