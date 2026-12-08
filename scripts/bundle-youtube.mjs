// Bundles the ESM-only youtubei.js (and its dependencies) into a single ESM file
// that can be shipped as an extraResource and imported outside app.asar.
// A SHA-256 manifest is written next to the bundle so runtime.ts can verify it
// before importing.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

mkdirSync('out', { recursive: true })

await build({
  stdin: {
    contents: "export * from 'youtubei.js'",
    resolveDir: process.cwd(),
    sourcefile: 'youtube-entry.mjs',
    loader: 'js'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'out/youtube.mjs',
  logLevel: 'warning'
})

const digest = createHash('sha256').update(readFileSync('out/youtube.mjs')).digest('hex')
writeFileSync('out/youtube.mjs.sha256', `${digest}\n`)

console.log(`✓ bundled out/youtube.mjs (sha256 ${digest})`)
