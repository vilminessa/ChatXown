// Bundles the TS tests with esbuild and runs them in Node.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

// `store` imports electron for app paths only; that test swaps it for a stub.
const tests = [
  { name: 'parser' },
  { name: 'chat' },
  { name: 'moderation' },
  { name: 'store', alias: { electron: resolve('tests/stubs/electron.ts') } }
]

mkdirSync('.tmp', { recursive: true })

for (const { name, alias } of tests) {
  await build({
    entryPoints: [`tests/${name}.test.ts`],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: `.tmp/${name}.test.mjs`,
    logLevel: 'warning',
    ...(alias ? { alias } : {})
  })
}

for (const { name } of tests) {
  const result = spawnSync(process.execPath, [`.tmp/${name}.test.mjs`], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
