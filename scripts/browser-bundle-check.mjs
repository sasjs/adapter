#!/usr/bin/env node
/**
 * Exercise the actual script-tag artifacts in Cypress's bundled Chromium
 * (Electron). Run after npm run build and npx cypress install:
 *   node scripts/browser-bundle-check.mjs
 * No browser or Cypress binary is required by npm run build itself.
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const artifactDir = process.env.SASJS_BUNDLE_DIR || join(root, 'build', 'dist')
const artifacts = new Map(
  ['sasjs-adapter', 'minified_sas9'].map((name) => [
    `/${name}.js`,
    readFileSync(join(artifactDir, `${name}.js`))
  ])
)
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/full' || url.pathname === '/sas9') {
    const script = url.pathname === '/full' ? 'sasjs-adapter' : 'minified_sas9'
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "default-src 'self'; script-src 'self'"
    })
    res.end(`<!doctype html><script src="/${script}.js"></script>`)
  } else if (artifacts.has(url.pathname)) {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    res.end(artifacts.get(url.pathname))
  } else if (url.pathname === '/folders/folders/@item') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ id: 'fixture-folder', memberCount: 0 }))
  } else if (url.pathname === '/folders/folders/fixture-folder/members') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ items: [] }))
  } else if (
    req.method === 'POST' &&
    [
      '/SASStoredProcess/do/',
      '/SASJobExecution/',
      '/SASjsApi/stp/execute/'
    ].includes(url.pathname)
  ) {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      const expected =
        url.pathname === '/SASJobExecution/' ? 'input' : 'input.csv'
      if (!body.includes('browser-value') || !body.includes(expected)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'missing multipart input' }))
      }
      if (url.searchParams.get('_program')?.endsWith('/reject')) {
        res.writeHead(500, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'fixture refusal' }))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ example: [{ VALUE: 42 }] }))
    })
  } else {
    res.writeHead(404).end()
  }
})

await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
try {
  const origin = `http://127.0.0.1:${server.address().port}`
  const cypress = join(root, 'node_modules', 'cypress', 'bin', 'cypress')
  const child = spawn(
    process.execPath,
    [
      cypress,
      'run',
      '--browser',
      process.env.SASJS_TEST_BROWSER || 'electron',
      '--spec',
      'scripts/browser-bundles.cy.ts',
      '--config',
      'specPattern=scripts/browser-bundles.cy.ts,video=false,screenshotOnRunFailure=false,trashAssetsBeforeRuns=false',
      '--env',
      `bundleCheckUrl=${origin}`
    ],
    { cwd: root, stdio: 'inherit', env: process.env }
  )
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  if (result.code !== 0)
    throw new Error(`Cypress failed: ${JSON.stringify(result)}`)
} finally {
  await new Promise((resolve) => server.close(resolve))
}
