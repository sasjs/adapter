/**
 * Runs the browser suite in sasjs-tests against either a running Viya
 * deployment or an emulated estate served by @sasjs/server.
 *
 * No emulation:  VIYA_SERVER_URL=https://viya.example.com \
 *                VIYA_USERNAME=... VIYA_PASSWORD=... node sasjs-tests/local-viya/run.mjs
 *
 *                The credentials reach the spec through Cypress's environment
 *                and are typed into the app's login form. This runner never
 *                writes them to a file or passes them as an argument.
 *
 * Emulated:      SASJS_SERVER_BIN=<path to the sasjs-server binary> \
 *                node sasjs-tests/local-viya/run.mjs
 *
 * The suite is the same in both modes. Under emulation the Compute cards name a
 * registered JS twin in a leading comment; a real Compute server executes the
 * comment as an ordinary SAS comment and runs the rest of the program.
 *
 * The emulated estate's answers all carry `x-sasjs-emulated`, and the runner
 * asserts it, so a green result can never be mistaken for a real deployment.
 */
import { spawn } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  cpSync
} from 'node:fs'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const testsDir = resolve(here, '..')
const repoRoot = resolve(testsDir, '..')
const appLoc = '/Public/app/adapter-tests'

const log = (...args) => console.log('[local-viya]', ...args)

const freePort = () =>
  new Promise((ok) => {
    const s = createServer()
    s.listen(0, '127.0.0.1')
    s.on('listening', () => {
      const { port } = s.address()
      s.close(() => ok(port))
    })
  })

const ready = async (url, child) => {
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error('server exited during startup')
    try {
      if ((await fetch(url)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`server did not answer ${url}`)
}

// The suite is normally driven against `vite dev`; CI has no interactive
// server, so serve the built site from dist. Only files under dist are read.
// `generated` maps a path to a body answered from memory instead: the run's
// config.json is served that way, so the tracked sasjs-tests/public/config.json
// is never rewritten and no run, interrupted or not, leaves its config in a file.
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
}

const serve = (dir, port, generated = {}) =>
  new Promise((ok, fail) => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url, 'http://localhost')
      let pathname
      try {
        // A malformed escape throws; that must not end the runner.
        pathname = decodeURIComponent(url.pathname)
      } catch {
        res.writeHead(400).end()
        return
      }
      if (pathname === '' || pathname === '/') pathname = '/index.html'
      if (Object.hasOwn(generated, pathname)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(generated[pathname])
        return
      }
      // The URL parser normalises before this decode, so an encoded dot-segment
      // arrives here as `..`; containment is decided on the resolved path, not
      // on a string prefix (a sibling `dir-other` also starts with `dir`).
      const file = join(dir, pathname)
      const rel = relative(dir, file)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        res.writeHead(403).end()
        return
      }
      try {
        const body = readFileSync(file)
        res.writeHead(200, {
          'content-type':
            types[file.slice(file.lastIndexOf('.'))] ||
            'application/octet-stream'
        })
        res.end(body)
      } catch {
        res.writeHead(404).end()
      }
    })
    server.on('error', fail)
    server.listen(port, '127.0.0.1', () => ok(server))
  })

const run = (cmd, args, cwd, env) =>
  new Promise((ok, fail) => {
    const child = spawn(cmd, args, { cwd, env, stdio: 'inherit' })
    child.on('error', fail)
    child.on('exit', (code, signal) =>
      code === 0
        ? ok()
        : fail(new Error(`${cmd} exited ${code} ${signal || ''}`))
    )
  })

// The app bundles whatever sits in sasjs-tests/node_modules/@sasjs/adapter.
// Point it at this repository's build so the suite tests the tree it lives in.
const useLocalBuild = () => {
  const build = join(repoRoot, 'build')
  const target = join(testsDir, 'node_modules/@sasjs/adapter')
  if (!existsSync(join(build, 'index.js'))) {
    throw new Error(
      'build/ is missing: run `npm run build` at the repository root first'
    )
  }
  rmSync(target, { recursive: true, force: true })
  cpSync(build, target, { recursive: true })
  for (const file of ['package.json', 'README.md', 'LICENSE'])
    copyFileSync(join(repoRoot, file), join(target, file))
  log('app now bundles the adapter built from this tree')
}

// The suites the app runs against a SASVIYA server (sasjs-tests/src/main.ts).
// The card check below compares what the app declared with what it rendered,
// and both shrink together if the app stops adding a suite, so the suites are
// required by name. Cards are not listed: adding or removing one needs no edit.
const viyaSuites = [
  'sendArr',
  'sendObj',
  'Special Cases',
  'SASjs Requests',
  'File Upload Tests',
  'runAsTask behaviour',
  'Compute'
]

const inventoryOf = (file) => JSON.parse(readFileSync(file, 'utf8'))
const nameOf = ({ suite, title }) => `${suite} / ${title}`
const tally = (names) => {
  const counts = new Map()
  for (const name of names) counts.set(name, (counts.get(name) || 0) + 1)
  return counts
}

const main = async () => {
  const estate = process.env.VIYA_SERVER_URL
  const evidence = join(repoRoot, 'cypress/evidence')
  rmSync(evidence, { recursive: true, force: true })
  mkdirSync(evidence, { recursive: true })

  let server
  let base = estate
  let work
  const env = { ...process.env }

  try {
    // This runner is used by the PR browser job, which installs Cypress before
    // building. Ordinary builds and the release job need no browser binary.
    await run(
      'node',
      [join(repoRoot, 'scripts/browser-bundle-check.mjs')],
      repoRoot,
      env
    )
    if (!estate) {
      const bin = process.env.SASJS_SERVER_BIN
      if (!bin || !existsSync(bin))
        throw new Error(
          'SASJS_SERVER_BIN must name a sasjs-server binary, or VIYA_SERVER_URL must be set'
        )
      const port = await freePort()
      base = `http://127.0.0.1:${port}`
      work = mkdtempSync(join(tmpdir(), 'adapter-tests-viya-'))

      // A disposable drive holding the twins, and the registry that authorises them.
      const root = join(work, 'root')
      const drive = join(root, 'drive/files', appLoc, 'services')
      for (const dir of ['home', 'tmp', 'root/drive/files', 'root/logs'])
        mkdirSync(join(work, dir), { recursive: true })
      cpSync(join(here, 'fixtures'), join(drive, 'common'), { recursive: true })
      cpSync(join(here, 'fixtures'), join(drive, 'mock'), { recursive: true })
      const registry = {}
      for (const name of ['sendArr', 'sendObj', 'sendMacVars'])
        registry[`${appLoc}/services/common/${name}`] =
          `${appLoc}/services/common/${name}.js`
      for (const name of ['execCompleted', 'execFailed'])
        registry[`${appLoc}/services/mock/${name}`] =
          `${appLoc}/services/mock/${name}.js`

      server = spawn(bin, {
        env: {
          ...process.env,
          HOME: join(work, 'home'),
          TMPDIR: join(work, 'tmp'),
          MODE: 'desktop',
          RUN_TIMES: 'js',
          NODE_PATH: process.execPath,
          HTTP_PORT: String(port),
          HTTP_BIND_ADDRESS: '127.0.0.1',
          SASJS_ROOT: root,
          EMULATE_VIYA: 'true',
          LOCAL_VIYA_JS_JOBS: JSON.stringify(registry)
        },
        stdio: 'inherit'
      })
      await ready(`${base}/compute/contexts`, server)

      const answer = await fetch(`${base}/compute/contexts`)
      const header = answer.headers.get('x-sasjs-emulated')
      if (!header)
        throw new Error(
          'the server answered without x-sasjs-emulated: this run is not against an emulated estate'
        )
      log(`emulated estate at ${base} (${header})`)
    } else {
      log(`real estate at ${estate}`)
    }

    // The app's config for this run. It carries no credentials: nothing in
    // the app reads any, and the login form is filled by the spec. Against an
    // estate that form has to submit them, which is the Default mechanism;
    // Redirected opens a SASLogon window instead and ignores what was typed.
    const config =
      JSON.stringify(
        {
          sasJsConfig: {
            loginMechanism: estate ? 'Default' : 'Redirected',
            serverUrl: base,
            appLoc,
            serverType: 'SASVIYA',
            debug: false,
            contextName: process.env.VIYA_CONTEXT_NAME || 'SASjs Mock context',
            useComputeApi: true
          }
        },
        null,
        2
      ) + '\n'

    // The spec reads the estate's credentials from Cypress's own environment.
    // This runner hands them over in the child's environment only: it writes
    // them to no file and puts them on no command line.
    const cypressEnv = { ...env }
    if (estate) {
      if (process.env.VIYA_USERNAME)
        cypressEnv.CYPRESS_username = process.env.VIYA_USERNAME
      if (process.env.VIYA_PASSWORD)
        cypressEnv.CYPRESS_password = process.env.VIYA_PASSWORD
    }

    useLocalBuild()
    const facades = (process.env.ADAPTER_FACADES || 'root,viya')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    for (const facade of facades) {
      log(`building and running suite with adapter facade '${facade}'`)
      const buildEnv = {
        ...env,
        VITE_ADAPTER_FACADE: facade === 'root' ? '' : facade
      }
      await run('npm', ['run', 'build'], testsDir, buildEnv)

      const distJs = readdirSync(join(testsDir, 'dist')).filter((f) =>
        f.endsWith('.js')
      )
      if (facade === 'viya') {
        const forbidden = [
          'SAS9ApiClient',
          'Sas9JobExecutor',
          'SASjsApiClient',
          'SasjsJobExecutor',
          'Auth config for sas9 is not provided'
        ]
        for (const file of distJs) {
          const text = readFileSync(join(testsDir, 'dist', file), 'utf8')
          for (const marker of forbidden) {
            if (text.includes(marker)) {
              throw new Error(
                `viya facade build (${file}) unexpectedly contains ${marker}`
              )
            }
          }
        }
        log(
          `verified ${distJs.length} Vite dist bundle file(s) for '${facade}' contain no SAS 9 / SASjs Server platform code`
        )
      }

      const sitePort = await freePort()
      const site = await serve(join(testsDir, 'dist'), sitePort, {
        '/config.json': config
      })
      try {
        await run(
          'npm',
          [
            'run',
            'cy:run',
            '--',
            '--spec',
            'cypress/integration/sasjs.tests.ts',
            '--env',
            [
              `sasjsTestsUrl=http://127.0.0.1:${sitePort}`,
              'testingFinishTimeout=180000'
            ].join(','),
            '--config',
            `screenshotsFolder=${join(evidence, 'screenshots', facade)},video=false`
          ],
          repoRoot,
          cypressEnv
        )
      } finally {
        site.close()
      }

      // Cypress asserts that no card failed; this adds the inventory, so a green run
      // states which cards ran and a card that never rendered cannot read as a pass.
      // The expectation is what the app itself declared (the suites it handed its
      // runner), not a total kept here: adding a card needs no edit in this file, and
      // a card that goes missing is named.
      for (const mode of ['normal', 'debug']) {
        const file = join(evidence, `cards-${mode}.json`)
        if (!existsSync(file))
          throw new Error(`missing evidence for ${facade} ${mode} run`)
        copyFileSync(file, join(evidence, `${facade}-cards-${mode}.json`))
        const { declared, cards } = inventoryOf(file)

        const want = tally(declared.map(nameOf))
        const got = tally(cards.map(nameOf))
        const suites = tally(declared.map((card) => card.suite))
        const problems = []
        const absent = viyaSuites.filter((suite) => !suites.has(suite))
        if (absent.length)
          problems.push(
            `the app declared no cards for suite(s) a SASVIYA run carries: ${absent.join(', ')}`
          )
        const failed = cards.filter((card) => card.status !== 'passed')
        if (failed.length)
          problems.push(
            `${failed.length} card(s) did not pass: ${failed
              .map((card) => `${nameOf(card)} (${card.status})`)
              .join(', ')}`
          )
        const missing = [...want].filter(([name, n]) => (got.get(name) || 0) < n)
        if (missing.length)
          problems.push(
            `${missing.length} declared card(s) were not rendered: ${missing
              .map(([name]) => name)
              .join(', ')}`
          )
        const extra = [...got].filter(([name, n]) => n > (want.get(name) || 0))
        if (extra.length)
          problems.push(
            `${extra.length} rendered card(s) are not declared by the suite: ${extra
              .map(([name]) => name)
              .join(', ')}`
          )
        if (problems.length)
          throw new Error(`${facade} ${mode}: ${problems.join('; ')}`)

        log(
          `${facade} ${mode}: ${cards.length}/${declared.length} declared cards passed (${[
            ...suites
          ]
            .map(([suite, n]) => `${suite} ${n}`)
            .join(', ')})`
        )
      }
    }
  } finally {
    if (server) server.kill('SIGTERM')
    if (work && !process.env.KEEP_LOCAL_VIYA)
      rmSync(work, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('[local-viya]', error.message)
  process.exitCode = 1
})
