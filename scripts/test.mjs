// Bundles the TS tests with esbuild and runs them in Node.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'

const tests = ['parser', 'chat']

mkdirSync('.tmp', { recursive: true })

for (const name of tests) {
  await build({
    entryPoints: [`tests/${name}.test.ts`],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: `.tmp/${name}.test.mjs`,
    logLevel: 'warning'
  })
}

for (const name of tests) {
  const result = spawnSync(process.execPath, [`.tmp/${name}.test.mjs`], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
