#!/usr/bin/env node
/**
 * Verify the built package's exports map the way a consumer resolves it.
 *
 * Checks every declared export target exists in the build tree, then installs
 * the build as `node_modules/@sasjs/adapter` in a temporary consumer under the
 * repository (so dependencies resolve from the repo's own node_modules) and
 * loads it through:
 *   - CommonJS `require`
 *   - native ESM `import`
 *   - `--conditions=browser` ESM `import`
 *
 * Run after `npm run build` (it is part of that script).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const buildRoot = path.join(repoRoot, 'build')
const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
)

if (!fs.existsSync(buildRoot)) {
  console.error('build directory not found - run `npm run build` first')
  process.exit(1)
}

const failures = []

const checkTarget = (condition, target) => {
  if (typeof target === 'string') {
    if (!target.startsWith('./') || target.includes('*')) return
    const file = path.join(buildRoot, target.slice(2))
    if (!fs.existsSync(file)) {
      failures.push(`missing export target ${target} (${condition || 'default'})`)
    }
    return
  }
  for (const [key, value] of Object.entries(target)) {
    checkTarget(condition ? `${condition}.${key}` : key, value)
  }
}

for (const [subpath, target] of Object.entries(pkg.exports || {})) {
  if (subpath === './package.json') continue
  checkTarget(subpath, target)
}

if (failures.length) {
  console.error('package exports target missing built files:')
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}

const tempPackageJson = path.join(buildRoot, 'package.json')
const packageJsonExisted = fs.existsSync(tempPackageJson)
if (!packageJsonExisted) {
  fs.copyFileSync(path.join(repoRoot, 'package.json'), tempPackageJson)
}

const consumer = fs.mkdtempSync(path.join(repoRoot, '.exports-check-'))
const cleanup = () => {
  fs.rmSync(consumer, { recursive: true, force: true })
  if (!packageJsonExisted) fs.rmSync(tempPackageJson, { force: true })
}

try {
  fs.writeFileSync(
    path.join(consumer, 'package.json'),
    JSON.stringify({ name: 'adapter-exports-check', private: true }, null, 2)
  )
  const scope = path.join(consumer, 'node_modules', '@sasjs')
  fs.mkdirSync(scope, { recursive: true })
  fs.cpSync(buildRoot, path.join(scope, 'adapter'), { recursive: true })

  const cjsCheck = path.join(consumer, 'cjs-check.cjs')
  fs.writeFileSync(
    cjsCheck,
    `const assert = require('node:assert/strict')
const path = require('node:path')
const resolved = require.resolve('@sasjs/adapter')
assert.equal(path.basename(resolved), 'index.js')
const pkg = require('@sasjs/adapter')
assert.equal(typeof pkg.default, 'function')
const nodeEntry = require('@sasjs/adapter/node')
assert.equal(typeof nodeEntry.default, 'function')
const sasjs = require('@sasjs/adapter/sasjs')
assert.equal(sasjs.default, pkg.default)
const viya = require('@sasjs/adapter/viya')
assert.equal(typeof viya.default, 'function')
assert.equal(typeof viya.SASViyaApiClient, 'function')
assert.equal(new viya.default().getSasjsConfig().serverType, 'SASVIYA')
const sas9 = require('@sasjs/adapter/sas9')
assert.equal(typeof sas9.default, 'function')
assert.equal(typeof sas9.SAS9ApiClient, 'function')
assert.equal(new sas9.default().getSasjsConfig().serverType, 'SAS9')
const server = require('@sasjs/adapter/server')
assert.equal(typeof server.default, 'function')
assert.equal(typeof server.SASjsApiClient, 'function')
assert.equal(typeof server.SasjsRequestClient, 'function')
assert.equal(new server.default().getSasjsConfig().serverType, 'SASJS')
assert.equal(typeof require('@sasjs/adapter/job-execution').WebJobExecutor, 'function')
assert.equal(typeof require('@sasjs/adapter/apiBasePath').apiBasePrefix, 'function')
assert.equal(typeof require('@sasjs/adapter/request/RequestClient').RequestClient, 'function')
require('@sasjs/adapter/package.json')
require.resolve('@sasjs/adapter/dist/sasjs-adapter.js')
`
  )

  const esmCheck = path.join(consumer, 'esm-check.mjs')
  fs.writeFileSync(
    esmCheck,
    `import assert from 'node:assert/strict'
import SASjs, {
  SASViyaApiClient,
  SAS9ApiClient,
  SASjsApiClient
} from '@sasjs/adapter'
import SASjsEntry from '@sasjs/adapter/sasjs'
import SASjsViya, { SASViyaApiClient as ViyaEntry } from '@sasjs/adapter/viya'
import SASjsSas9, { SAS9ApiClient as Sas9Entry } from '@sasjs/adapter/sas9'
import SASjsServer, {
  SASjsApiClient as ServerEntry,
  SasjsRequestClient as ServerRequestClient
} from '@sasjs/adapter/server'
import { WebJobExecutor as ExecutorEntry } from '@sasjs/adapter/job-execution'
import { apiBasePrefix } from '@sasjs/adapter/apiBasePath'
import { JobExecutionError } from '@sasjs/adapter/types'
import SASjsNode from '@sasjs/adapter/node'
import { RequestClient } from '@sasjs/adapter/request/RequestClient'

assert.equal(typeof SASjs, 'function')
assert.equal(SASjs, SASjsEntry)
assert.equal(SASjs, SASjsNode)
assert.equal(typeof SASjsViya, 'function')
assert.equal(typeof SASjsSas9, 'function')
assert.equal(typeof SASjsServer, 'function')
assert.equal(new SASjsViya().getSasjsConfig().serverType, 'SASVIYA')
assert.equal(new SASjsSas9().getSasjsConfig().serverType, 'SAS9')
assert.equal(new SASjsServer().getSasjsConfig().serverType, 'SASJS')
assert.equal(SASViyaApiClient, ViyaEntry)
assert.equal(SAS9ApiClient, Sas9Entry)
assert.equal(SASjsApiClient, ServerEntry)
assert.equal(typeof ServerRequestClient, 'function')
assert.equal(typeof ExecutorEntry, 'function')
assert.equal(typeof SASjsApiClient, 'function')
assert.equal(typeof RequestClient, 'function')
assert.equal(typeof apiBasePrefix, 'function')
assert.equal(typeof JobExecutionError, 'function')
const resolved = import.meta.resolve('@sasjs/adapter')
assert.ok(resolved.endsWith('/esm/index.mjs'))
`
  )

  const browserCheck = path.join(consumer, 'browser-check.mjs')
  fs.writeFileSync(
    browserCheck,
    `import assert from 'node:assert/strict'
import SASjs from '@sasjs/adapter'
import SASjsViya, { SASViyaApiClient } from '@sasjs/adapter/viya'
import SASjsSas9, { SAS9ApiClient } from '@sasjs/adapter/sas9'
import SASjsServer, { SASjsApiClient } from '@sasjs/adapter/server'
import { apiBasePrefix } from '@sasjs/adapter/apiBasePath'

assert.equal(typeof SASjs, 'function')
assert.equal(typeof SASjsViya, 'function')
assert.equal(typeof SASjsSas9, 'function')
assert.equal(typeof SASjsServer, 'function')
assert.equal(new SASjsViya().getSasjsConfig().serverType, 'SASVIYA')
assert.equal(new SASjsSas9().getSasjsConfig().serverType, 'SAS9')
assert.equal(new SASjsServer().getSasjsConfig().serverType, 'SASJS')
assert.equal(typeof SASViyaApiClient, 'function')
assert.equal(typeof SAS9ApiClient, 'function')
assert.equal(typeof SASjsApiClient, 'function')
assert.equal(apiBasePrefix('/api/'), '/api')
const resolved = import.meta.resolve('@sasjs/adapter')
assert.ok(resolved.endsWith('/esm-browser/index.mjs'))
assert.ok(import.meta.resolve('@sasjs/adapter/viya').endsWith('/esm-browser/entries/viya.mjs'))
assert.ok(import.meta.resolve('@sasjs/adapter/sas9').endsWith('/esm-browser/entries/sas9.mjs'))
assert.ok(import.meta.resolve('@sasjs/adapter/server').endsWith('/esm-browser/entries/server.mjs'))
`
  )

  const node = process.execPath
  const run = (args) => {
    try {
      execFileSync(node, args, {
        cwd: consumer,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      console.error(`\\ncheck failed: node ${args.join(' ')}`)
      console.error(String(error.stdout || '') + String(error.stderr || ''))
      process.exitCode = 1
      throw error
    }
  }

  run([cjsCheck])
  run([esmCheck])
  run(['--conditions=browser', browserCheck])
  console.log(
    'exports ok: require, import and browser-condition import resolve the built package'
  )
} finally {
  cleanup()
}
