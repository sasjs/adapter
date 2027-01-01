#!/usr/bin/env node
// Check the packed declarations and runtime exports as independent consumers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const build = path.join(root, 'build')
const manifest = path.join(build, 'package.json')
assert.ok(
  fs.existsSync(path.join(build, 'index.d.ts')),
  'run npm run build first'
)
const existed = fs.existsSync(manifest)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-facade-consumer-'))
const run = (command, args, cwd = tmp) =>
  execFileSync(command, args, { cwd, stdio: 'inherit' })
try {
  if (!existed) fs.copyFileSync(path.join(root, 'package.json'), manifest)
  run('npm', ['pack', build, '--pack-destination', tmp, '--silent'])
  const tarballs = fs.readdirSync(tmp).filter((name) => name.endsWith('.tgz'))
  assert.equal(tarballs.length, 1)
  fs.writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({ private: true })
  )
  run('npm', [
    'install',
    path.join(tmp, tarballs[0]),
    '--omit=dev',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund'
  ])

  // TypeScript and Node declarations are tooling, not adapter dependencies.
  const types = path.join(tmp, 'node_modules', '@types')
  fs.mkdirSync(types, { recursive: true })
  if (!fs.existsSync(path.join(types, 'node'))) {
    fs.symlinkSync(
      path.join(root, 'node_modules', '@types', 'node'),
      path.join(types, 'node'),
      'dir'
    )
  }
  const source = `import type SASjs from '@sasjs/adapter'
import type RootConstructor from '@sasjs/adapter'
import type { HttpTransport as RootTransport, ExecuteScriptParams as RootExecuteParams } from '@sasjs/adapter'
import SASjsSas9, { HttpTransport as Sas9Transport, ExecuteScriptParams as Sas9ExecuteParams } from '@sasjs/adapter/sas9'
import SASjsViya, { HttpTransport as ViyaTransport, ExecuteScriptParams as ViyaExecuteParams } from '@sasjs/adapter/viya'
import SASjsServer, { HttpTransport as ServerTransport, ExecuteScriptParams as ServerExecuteParams } from '@sasjs/adapter/server'
const sas9: SASjs = new SASjsSas9()
const viya: SASjs = new SASjsViya()
const server: SASjs = new SASjsServer()
const sas9Constructor: typeof RootConstructor = SASjsSas9
const viyaConstructor: typeof RootConstructor = SASjsViya
const serverConstructor: typeof RootConstructor = SASjsServer
async function preserveReturnTypes(adapter: SASjs, viyaClient: SASjsViya) {
  const contexts = await adapter.getComputeContexts('token')
  const names: string[] = contexts.map((c) => c.name)
  const viyaContexts = await viyaClient.getComputeContexts('token')
  const viyaNames: string[] = viyaContexts.map((c) => c.name)
  const executable = await adapter.getExecutableContexts({} as any)
  const execNames: any[] = executable.map((c) => c.name)
  const defaults: string[] = adapter.getDefaultComputeContexts()
  const content: string = await adapter.getFileContent('/Public', 'x')
  const authCode: string | null = await adapter.getAuthCode('client')
  return { names, viyaNames, execNames, defaults, content, authCode }
}
export type {
  RootTransport,
  Sas9Transport,
  ViyaTransport,
  ServerTransport,
  RootExecuteParams,
  Sas9ExecuteParams,
  ViyaExecuteParams,
  ServerExecuteParams
}
export { sas9, viya, server, sas9Constructor, viyaConstructor, serverConstructor, preserveReturnTypes }
`
  for (const [ext, moduleKind, resolution] of [
    ['mts', 'ESNext', 'bundler'],
    ['mts', 'NodeNext', 'NodeNext'],
    ['cts', 'NodeNext', 'NodeNext']
  ]) {
    const file = `consumer.${moduleKind.toLowerCase()}.${ext}`
    fs.writeFileSync(path.join(tmp, file), source)
    run(path.join(root, 'node_modules', '.bin', 'tsc'), [
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      moduleKind,
      '--moduleResolution',
      resolution,
      file
    ])
    console.log(`packed ${ext} (${moduleKind}/${resolution}) declaration checks passed`)
  }
  fs.writeFileSync(
    path.join(tmp, 'runtime.cjs'),
    `
const assert = require('node:assert/strict')
for (const [entry, expected] of [['', 'SASVIYA'], ['/sas9', 'SAS9'], ['/viya', 'SASVIYA'], ['/server', 'SASJS']]) {
  const Adapter = require('@sasjs/adapter' + entry).default
  assert.equal(new Adapter().getSasjsConfig().serverType, expected)
}
`
  )
  fs.writeFileSync(
    path.join(tmp, 'runtime.mjs'),
    `
import assert from 'node:assert/strict'
for (const [entry, expected] of [['', 'SASVIYA'], ['/sas9', 'SAS9'], ['/viya', 'SASVIYA'], ['/server', 'SASJS']]) {
  const { default: Adapter } = await import('@sasjs/adapter' + entry)
  assert.equal(new Adapter().getSasjsConfig().serverType, expected)
}
`
  )
  run(process.execPath, ['runtime.cjs'])
  run(process.execPath, ['runtime.mjs'])
  console.log('packed CJS and ESM runtime constructors passed')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
  if (!existed) fs.rmSync(manifest, { force: true })
}
