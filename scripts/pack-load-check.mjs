#!/usr/bin/env node
/**
 * Fail if the tarball this release would publish cannot be loaded.
 *
 * `pack-check.mjs` proves the `files` allowlist is not too BROAD. This proves it
 * is not too NARROW in the one way a consumer feels immediately: the package's
 * own entry point. The allowlist enumerates the root modules by name, so a module
 * added to `src/` and required by another is silently left out of the tarball -
 * and nothing in CI loaded the packed package, so nothing noticed.
 *
 * The shape that shipped, in 6.0.0: `auth/refreshTokensForSasjs.js` requires
 * `../apiBasePath`, which the allowlist did not name, so
 * `require('@sasjs/adapter/node')` threw `Cannot find module '../apiBasePath'`
 * for every Node consumer - the CLI, sasjs/server, and any project importing the
 * adapter in node - while the package's own suite (which loads `src/`) was green.
 *
 * Run from a tree where `npm run publishInit` has been run, which is the tree
 * the release job packs: `node scripts/pack-load-check.mjs`.
 */
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'adapter-pack-load-'))

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  })

let tarball
try {
  const packed = run('npm', [
    'pack',
    '--quiet',
    '--ignore-scripts',
    '--pack-destination',
    work
  ]).trim()
  tarball = packed.split('\n').pop().trim()
} catch (error) {
  console.error('could not pack the package')
  console.error(String(error.stdout || '') + String(error.stderr || ''))
  process.exit(1)
}

try {
  run('tar', ['-xzf', join(work, tarball), '-C', work])
} catch (error) {
  console.error(`could not unpack ${tarball}`)
  process.exit(1)
}

const packageRoot = join(work, 'package')

/**
 * Dependency resolution comes from this repo's own install, which is what a
 * consumer has after `npm i` - the check is about the package's OWN modules, not
 * about its dependency tree.
 */
const resolveFrom = process.env.NODE_PATH
  ? `${process.env.NODE_PATH}:${join(repoRoot, 'node_modules')}`
  : join(repoRoot, 'node_modules')

const failures = []
for (const entry of [join(packageRoot, 'node'), packageRoot]) {
  try {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(entry)})`], {
      cwd: packageRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_PATH: resolveFrom }
    })
  } catch (error) {
    failures.push({
      entry,
      output: String(error.stderr || error.message)
        .trim()
        .split('\n')
        .slice(0, 6)
        .join('\n')
    })
  }
}

/**
 * The package entry is only half the contract: the exports map names ESM and
 * browser files that the CJS entry never requires, so an allowlist missing
 * those directories would pass the check above and break `import` consumers.
 * Resolve the packed package by name through its exports map the way a
 * consumer does, with node_modules linked from this repo (ESM ignores
 * NODE_PATH).
 */
try {
  symlinkSync(join(repoRoot, 'node_modules'), join(work, 'node_modules'), 'dir')
  const consumer = join(work, 'consumer')
  const adapter = join(consumer, 'node_modules', '@sasjs', 'adapter')
  mkdirSync(join(consumer, 'node_modules', '@sasjs'), { recursive: true })
  cpSync(packageRoot, adapter, { recursive: true })
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'adapter-pack-load-consumer', private: true })
  )

  const checks = [
    {
      label: 'require',
      file: 'check.cjs',
      args: [],
      source: `const assert = require('node:assert/strict')
const path = require('node:path')
assert.equal(path.basename(require.resolve('@sasjs/adapter')), 'index.js')
const root = require('@sasjs/adapter')
assert.equal(typeof root.default, 'function')
assert.equal(require('@sasjs/adapter/node').default, root.default)
assert.equal(require('@sasjs/adapter/sasjs').default, root.default)
assert.equal(typeof require('@sasjs/adapter/viya').default, 'function')
assert.equal(typeof require('@sasjs/adapter/viya').SASViyaApiClient, 'function')
assert.equal(typeof require('@sasjs/adapter/sas9').default, 'function')
assert.equal(typeof require('@sasjs/adapter/sas9').SAS9ApiClient, 'function')
assert.equal(typeof require('@sasjs/adapter/server').default, 'function')
assert.equal(typeof require('@sasjs/adapter/server').SASjsApiClient, 'function')
assert.equal(typeof require('@sasjs/adapter/job-execution').WebJobExecutor, 'function')
assert.equal(typeof require('@sasjs/adapter/apiBasePath').apiBasePrefix, 'function')
assert.equal(typeof require('@sasjs/adapter/request/RequestClient').RequestClient, 'function')
const viyaPlatform = require('@sasjs/adapter/entries/viyaPlatform')
assert.equal(typeof viyaPlatform.deployViyaServicePack, 'function')
assert.equal(typeof viyaPlatform.createViyaFoldersAndServices, 'function')
require('@sasjs/adapter/package.json')
`
    },
    {
      label: 'import',
      file: 'check.mjs',
      args: [],
      source: `import assert from 'node:assert/strict'
import SASjs, { SASViyaApiClient, SAS9ApiClient } from '@sasjs/adapter'
import SASjsEntry from '@sasjs/adapter/sasjs'
import SASjsViya, { SASViyaApiClient as ViyaEntry } from '@sasjs/adapter/viya'
import SASjsSas9, { SAS9ApiClient as Sas9Entry } from '@sasjs/adapter/sas9'
import SASjsServer, { SASjsApiClient as ServerEntry } from '@sasjs/adapter/server'
import { apiBasePrefix } from '@sasjs/adapter/apiBasePath'
import { RequestClient } from '@sasjs/adapter/request/RequestClient'
import { deployViyaServicePack, createViyaFoldersAndServices } from '@sasjs/adapter/entries/viyaPlatform'
assert.equal(typeof deployViyaServicePack, 'function')
assert.equal(typeof createViyaFoldersAndServices, 'function')
assert.equal(typeof SASjs, 'function')
assert.equal(typeof SASjsViya, 'function')
assert.equal(typeof SASjsSas9, 'function')
assert.equal(typeof SASjsServer, 'function')
assert.equal(SASjs, SASjsEntry)
assert.equal(SASViyaApiClient, ViyaEntry)
assert.equal(SAS9ApiClient, Sas9Entry)
assert.equal(typeof ServerEntry, 'function')
assert.equal(typeof RequestClient, 'function')
assert.equal(apiBasePrefix('/api/'), '/api')
assert.ok(import.meta.resolve('@sasjs/adapter').endsWith('/esm/index.mjs'))
`
    },
    {
      label: 'browser import',
      file: 'browser-check.mjs',
      args: ['--conditions=browser'],
      source: `import assert from 'node:assert/strict'
import SASjs from '@sasjs/adapter'
import SASjsViya from '@sasjs/adapter/viya'
import SASjsSas9, { SAS9ApiClient } from '@sasjs/adapter/sas9'
import SASjsServer from '@sasjs/adapter/server'
import { apiBasePrefix } from '@sasjs/adapter/apiBasePath'
assert.equal(typeof SASjs, 'function')
assert.equal(typeof SASjsViya, 'function')
assert.equal(typeof SASjsSas9, 'function')
assert.equal(typeof SASjsServer, 'function')
assert.equal(typeof SAS9ApiClient, 'function')
assert.equal(apiBasePrefix('/api/'), '/api')
assert.ok(import.meta.resolve('@sasjs/adapter').endsWith('/esm-browser/index.mjs'))
`
    }
  ]

  for (const check of checks) {
    const file = join(consumer, check.file)
    writeFileSync(file, check.source)
    try {
      execFileSync(process.execPath, [...check.args, file], {
        cwd: consumer,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      failures.push({
        entry: `packed ${check.label} entry`,
        output: String(error.stderr || error.message)
          .trim()
          .split('\n')
          .slice(0, 6)
          .join('\n')
      })
    }
  }
} catch (error) {
  failures.push({
    entry: 'packed exports check setup',
    output: String(error.stderr || error.message)
      .trim()
      .split('\n')
      .slice(0, 6)
      .join('\n')
  })
}

rmSync(work, { recursive: true, force: true })

if (failures.length) {
  console.error(`\n${tarball} cannot be loaded by a consumer:`)
  for (const { entry, output } of failures) {
    console.error(`\n  entry: ${entry.replace(work, '<packed>')}`)
    console.error(`  ${output.replace(/\n/g, '\n  ')}`)
  }
  console.error(
    '\nThe `files` allowlist decides what ships, and it names the root modules one' +
      ' by one: a module the package requires has to be named there too.'
  )
  process.exit(1)
}

console.log(`${tarball} loads from its own entry point`)
