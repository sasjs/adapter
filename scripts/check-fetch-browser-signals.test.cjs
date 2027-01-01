// Process-level regression: no real credentials, external traffic or shared build output.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const harness = path.join(__dirname, 'check-fetch-browser.cjs')
const stub = `#!/usr/bin/env node
const fs = require('node:fs')
const publish = (file, value) => { fs.writeFileSync(file + '.pending', value); fs.renameSync(file + '.pending', file) }
const own = () => {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8')
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  publish(process.env.TEST_MARKER + '.owner-' + process.pid, process.pid + ':' + start + '\\n')
}
own()
const stage = process.argv[1].endsWith('tsc') ? 'tsc' : process.argv[1].endsWith('finalize-esm.mjs') ? 'finalizer' : 'browser'
if (process.env.TEST_STAGE === 'browser-descendant' && stage === 'browser') {
  publish(process.env.TEST_MARKER + '.leader', process.pid + '\\n')
  fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'chromium-temp-'))
  const { spawn } = require('node:child_process')
  const descendant = spawn(process.execPath, ['-e', \`
    const fs = require('node:fs')
    process.on('SIGTERM', () => {})
    const stat = fs.readFileSync('/proc/self/stat', 'utf8')
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    fs.writeFileSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.pid + ':' + start + '\\\\n')
    fs.renameSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.env.TEST_MARKER + '.owner-' + process.pid)
    fs.writeFileSync(process.env.TEST_MARKER + '.descendant.pending', process.pid + '\\\\n')
    fs.renameSync(process.env.TEST_MARKER + '.descendant.pending', process.env.TEST_MARKER + '.descendant')
    setInterval(() => {}, 1000)
  \`], { stdio: 'ignore' })
  process.on('SIGTERM', () => process.exit(0))
  const timer = setInterval(() => {
    if (!fs.existsSync(process.env.TEST_MARKER + '.descendant')) return
    clearInterval(timer)
    publish(process.env.TEST_MARKER, process.pid + '\\n')
  }, 10)
} else if (process.env.TEST_STAGE === stage) {
  publish(process.env.TEST_MARKER, process.pid + '\\n')
  setInterval(() => {}, 1000)
}
`
const finalizer = `import fs from 'node:fs'
if (process.env.TEST_STAGE === 'finalizer') {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8')
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  fs.writeFileSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.pid + ':' + start + '\\n')
  fs.renameSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.env.TEST_MARKER + '.owner-' + process.pid)
  fs.writeFileSync(process.env.TEST_MARKER + '.pending', process.pid + '\\n')
  fs.renameSync(process.env.TEST_MARKER + '.pending', process.env.TEST_MARKER)
  setInterval(() => {}, 1000)
}
`
const webpack = `module.exports = (_config, callback) => {
  if (process.env.TEST_STAGE === 'webpack') {
    const fs = require('node:fs')
    const stat = fs.readFileSync('/proc/self/stat', 'utf8')
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    fs.writeFileSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.pid + ':' + start + '\\n')
    fs.renameSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.env.TEST_MARKER + '.owner-' + process.pid)
    fs.writeFileSync(process.env.TEST_MARKER + '.pending', process.pid + '\\n')
    fs.renameSync(process.env.TEST_MARKER + '.pending', process.env.TEST_MARKER)
    setInterval(() => {}, 1000)
  } else callback(null, { hasErrors: () => false })
}
`

// Only a newline-terminated PID is complete. Producers also publish by rename,
// so readers never see a truncated decimal PID as a different valid process.
function waitForMarker(dir, marker, child, timeoutMs = 20000) {
  return waitForFile(
    dir,
    marker,
    child,
    (text) => {
      if (/^\d*$/.test(text)) return undefined // absent terminator: still writing
      if (!/^[1-9]\d*\n$/.test(text))
        throw Error(`invalid PID marker: ${JSON.stringify(text)}`)
      const pid = Number(text.slice(0, -1))
      if (!Number.isSafeInteger(pid) || pid > 2147483647)
        throw Error(`invalid PID marker: ${JSON.stringify(text)}`)
      return pid
    },
    timeoutMs
  )
}

function waitForFile(dir, marker, child, parse, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let done = false
    const watcher = fs.watch(dir, check)
    const timer = setTimeout(
      () => finish(Error(`timed out waiting for marker: ${marker}`)),
      timeoutMs
    )
    const onExit = (code, signal) => {
      check()
      if (!done) finish(Error(`harness exited before stage: ${code}/${signal}`))
    }
    child.once('exit', onExit)
    function finish(error, value) {
      if (done) return
      done = true
      clearTimeout(timer)
      watcher.close()
      child.removeListener('exit', onExit)
      error ? reject(error) : resolve(value)
    }
    function check() {
      try {
        const value = parse(fs.readFileSync(marker, 'utf8'))
        if (value !== undefined) finish(null, value)
      } catch (err) {
        if (err.code !== 'ENOENT') finish(err)
      }
    }
    watcher.on('error', (err) => finish(err))
    if (child.exitCode != null || child.signalCode != null)
      onExit(child.exitCode, child.signalCode)
    else check()
  })
}

test(
  'PID marker waits for a complete delayed write',
  { timeout: 3000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-test-'))
    const marker = path.join(dir, 'pid')
    const child = new (require('node:events').EventEmitter)()
    let settled = false
    try {
      fs.writeFileSync(marker, '')
      const result = waitForMarker(dir, marker, child).then((pid) => {
        settled = true
        return pid
      })
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(settled, false, 'empty marker must not be accepted')
      const openPid = fs.openSync(marker, 'w')
      try {
        fs.writeSync(openPid, '12')
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(settled, false, 'partial PID must not be accepted')
        fs.writeSync(openPid, '345\n')
      } finally {
        fs.closeSync(openPid)
      }
      assert.equal(await result, 12345)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)

test(
  'PID markers reject malformed completed values and time out on incomplete values',
  { timeout: 3000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-invalid-test-'))
    const marker = path.join(dir, 'pid')
    const child = new (require('node:events').EventEmitter)()
    try {
      for (const text of [
        '0\n',
        '-1\n',
        ' 123\n',
        '1e3\n',
        '12x',
        '01\n',
        '2147483648\n',
        '9007199254740992\n'
      ]) {
        fs.writeFileSync(marker, text)
        await assert.rejects(
          waitForMarker(dir, marker, child, 200),
          /invalid PID marker/
        )
      }
      for (const text of ['', '0', '12']) {
        fs.writeFileSync(marker, text)
        await assert.rejects(waitForMarker(dir, marker, child, 30), /timed out/)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)

async function cleanupOwned(child, exited, marker) {
  const owned = new Map()
  const remember = (pid) => {
    const current = identity(pid)
    if (current && current.state !== 'Z' && !owned.has(pid))
      owned.set(pid, current.start)
  }
  if (child.pid && child.exitCode === null && child.signalCode === null)
    remember(child.pid)
  // Freeze the tree before killing the harness, including detached browsers.
  // Otherwise a parent can fork or orphan a child while teardown walks it.
  let previousSize = -1
  while (previousSize !== owned.size) {
    previousSize = owned.size
    for (const [pid, start] of owned) {
      const current = identity(pid)
      if (current && current.start === start && current.state !== 'Z') {
        try {
          process.kill(pid, 'SIGSTOP')
          // Wait until the kernel has stopped the parent before enumerating its
          // children; otherwise it could fork after the final scan.
          for (let i = 0; i < 200; i++) {
            const stopped = identity(pid)
            if (
              !stopped ||
              stopped.start !== start ||
              ['T', 't', 'Z'].includes(stopped.state)
            )
              break
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
        } catch (err) {
          if (err.code !== 'ESRCH') throw err
        }
      }
    }
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      const pid = Number(entry)
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        const parent = Number(fields[1])
        if (owned.has(parent) && identity(parent)?.start === owned.get(parent))
          remember(pid)
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err
      }
    }
  }
  let ownerError
  for (const name of fs.readdirSync(path.dirname(marker))) {
    if (
      !name.startsWith(path.basename(marker) + '.owner-') ||
      name.endsWith('.pending')
    )
      continue
    const match = /^(\d+):(\d+)\n$/.exec(
      fs.readFileSync(path.join(path.dirname(marker), name), 'utf8')
    )
    if (!match || name !== path.basename(marker) + '.owner-' + match[1]) {
      ownerError ||= Error(`invalid owner marker: ${name}`)
      continue
    }
    owned.set(Number(match[1]), match[2])
  }
  for (const [pid, start] of owned) if (pid !== child.pid) killOwned(pid, start)
  if (child.pid) killOwned(child.pid, owned.get(child.pid))
  await exited.catch(() => {})
  for (let i = 0; i < 100; i++) {
    const live = [...owned].filter(([pid, start]) => {
      const current = identity(pid)
      return current && current.start === start && current.state !== 'Z'
    })
    if (!live.length) {
      if (ownerError) throw ownerError
      return
    }
    for (const [pid, start] of live) killOwned(pid, start)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw Error('owned processes survived cleanup')
}

test(
  'marker timeout cleans an unreported detached child',
  { timeout: 5000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-cleanup-test-'))
    const marker = path.join(dir, 'ready')
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', \`
      const fs = require('node:fs')
      const stat = fs.readFileSync('/proc/self/stat', 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      fs.writeFileSync(process.env.MARKER + '.owner-' + process.pid + '.pending', process.pid + ':' + start + '\\\\n')
      fs.renameSync(process.env.MARKER + '.owner-' + process.pid + '.pending', process.env.MARKER + '.owner-' + process.pid)
      fs.writeFileSync(process.env.MARKER + '.fixture.pending', process.pid + '\\\\n')
      fs.renameSync(process.env.MARKER + '.fixture.pending', process.env.MARKER + '.fixture')
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 1000)
    \`], { detached: true, stdio: 'ignore' })
    process.on('SIGTERM', () => process.exit(0))
    setInterval(() => {}, 1000)
  `
      ],
      { env: { ...process.env, MARKER: marker }, stdio: 'ignore' }
    )
    const exited = once(child, 'exit')
    let pid, start
    try {
      pid = await waitForMarker(dir, marker + '.fixture', child, 2000)
      start = identity(pid)?.start
      assert.ok(start)
      child.kill('SIGTERM')
      await exited
      try {
        await assert.rejects(
          waitForMarker(
            dir,
            marker,
            new (require('node:events').EventEmitter)(),
            100
          ),
          /timed out/
        )
      } finally {
        await cleanupOwned(child, exited, marker)
      }
      const current = identity(pid)
      assert.ok(
        !current || current.start !== start || current.state === 'Z',
        'detached child survived timeout'
      )
    } finally {
      if (pid && start) killOwned(pid, start)
      await cleanupOwned(child, exited, marker)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err.code === 'ESRCH') return false
    throw err
  }
}

function identity(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return { state: fields[0], start: fields[19] }
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return null
    throw err
  }
}

function killOwned(pid, start) {
  const current = identity(pid)
  if (!current || current.state === 'Z' || current.start !== start) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
}

for (const stage of [
  'tsc',
  'finalizer',
  'webpack',
  'browser',
  'browser-descendant'
]) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    test(
      `${signal} during ${stage} reaps child and removes scratch`,
      { timeout: 30000 },
      async () => {
        const dir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'browser-signal-test-')
        )
        const repo = path.join(dir, 'repo')
        const temp = path.join(dir, 'temp')
        const marker = path.join(dir, 'ready')
        fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
        fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), {
          recursive: true
        })
        fs.mkdirSync(path.join(repo, 'node_modules', 'webpack'), {
          recursive: true
        })
        fs.mkdirSync(temp)
        fs.copyFileSync(
          harness,
          path.join(repo, 'scripts', 'check-fetch-browser.cjs')
        )
        fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tsc'), stub, {
          mode: 0o755
        })
        fs.writeFileSync(
          path.join(repo, 'scripts', 'finalize-esm.mjs'),
          finalizer
        )
        fs.writeFileSync(
          path.join(repo, 'node_modules', 'webpack', 'index.js'),
          webpack
        )
        const chromium = path.join(dir, 'chromium')
        fs.writeFileSync(chromium, stub, { mode: 0o755 })
        const child = spawn(
          process.execPath,
          [path.join(repo, 'scripts', 'check-fetch-browser.cjs')],
          {
            cwd: repo,
            stdio: 'ignore',
            env: {
              ...process.env,
              TMPDIR: temp,
              TEST_MARKER: marker,
              TEST_STAGE: stage,
              CHROMIUM: chromium
            }
          }
        )
        let stagePid, descendantPid, stageStart, descendantStart
        const exited = once(child, 'exit')
        try {
          stagePid = await waitForMarker(dir, marker, child)
          if (stage === 'browser-descendant')
            descendantPid = await waitForMarker(
              dir,
              marker + '.descendant',
              child
            )
          assert.ok(stagePid > 0, 'stage reported its PID')
          stageStart = identity(stagePid)?.start
          descendantStart = descendantPid && identity(descendantPid)?.start
          assert.ok(stageStart, 'stage process identity captured')
          if (descendantPid)
            assert.ok(descendantStart, 'descendant identity captured')
          child.kill(signal)
          const [code, exitSignal] = await exited
          const leftovers = fs.readdirSync(temp)
          const childStillAlive = stagePid !== child.pid && alive(stagePid)
          assert.equal(
            exitSignal,
            signal,
            `expected Unix ${signal} termination, got code ${code}`
          )
          assert.equal(
            childStillAlive,
            false,
            `${stage} child ${stagePid} survived`
          )
          if (descendantPid) {
            // A zombie is already dead; PID 1 in containers may not reap it.
            const stat = fs.existsSync(`/proc/${descendantPid}/stat`)
              ? fs
                  .readFileSync(`/proc/${descendantPid}/stat`, 'utf8')
                  .split(' ')[2]
              : null
            assert.ok(
              !alive(descendantPid) || stat === 'Z',
              `descendant ${descendantPid} survived`
            )
          }
          assert.deepEqual(leftovers, [], 'scratch directory survived')
        } finally {
          try {
            await cleanupOwned(child, exited, marker)
          } finally {
            fs.rmSync(dir, { recursive: true, force: true })
          }
        }
      }
    )
  }
}

test(
  'empty DevToolsActivePort is retried with a wait before becoming ready',
  { timeout: 10000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-port-test-'))
    const repo = path.join(dir, 'repo')
    const temp = path.join(dir, 'temp')
    const marker = path.join(dir, 'ready')
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'node_modules', 'webpack'), {
      recursive: true
    })
    fs.mkdirSync(temp)
    fs.copyFileSync(
      harness,
      path.join(repo, 'scripts', 'check-fetch-browser.cjs')
    )
    fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tsc'), stub, {
      mode: 0o755
    })
    fs.writeFileSync(path.join(repo, 'scripts', 'finalize-esm.mjs'), finalizer)
    fs.writeFileSync(
      path.join(repo, 'node_modules', 'webpack', 'index.js'),
      webpack
    )
    const browser = path.join(dir, 'chromium')
    fs.writeFileSync(browser, stub, { mode: 0o755 })
    const preload = path.join(dir, 'preload.cjs')
    fs.writeFileSync(
      preload,
      `
if (process.argv[1] && process.argv[1].endsWith('check-fetch-browser.cjs')) {
  const fs = require('node:fs')
  const originalRead = fs.readFileSync
  const originalTimeout = global.setTimeout
  let reads = 0, waits = 0
  fs.readFileSync = function(file, ...args) {
    if (String(file).endsWith('DevToolsActivePort')) {
      reads++
      if (reads === 1) {
        const until = Date.now() + 2000
        while (!fs.existsSync(process.env.TEST_MARKER) && Date.now() < until)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        if (!fs.existsSync(process.env.TEST_MARKER)) throw Error('browser marker missing')
      }
      if (reads <= 2) return ''
      return '12345\\n'
    }
    return originalRead.call(this, file, ...args)
  }
  global.setTimeout = function(callback, ms, ...args) {
    if (ms === 50) waits++
    return originalTimeout(callback, ms, ...args)
  }
  global.fetch = async () => { throw Error(waits >= 2 ? 'PORT_RETRY_WAITED' : 'PORT_RETRY_NO_WAIT') }
}
`
    )
    const child = spawn(
      process.execPath,
      [path.join(repo, 'scripts', 'check-fetch-browser.cjs')],
      {
        cwd: repo,
        env: {
          ...process.env,
          TMPDIR: temp,
          TEST_MARKER: marker,
          TEST_STAGE: 'browser',
          CHROMIUM: browser,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${preload}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    let output = ''
    child.stdout.on('data', (data) => {
      output += data
    })
    child.stderr.on('data', (data) => {
      output += data
    })
    let browserPid, browserStart
    const exited = once(child, 'exit')
    try {
      browserPid = await waitForMarker(dir, marker, child)
      browserStart = identity(browserPid)?.start
      assert.ok(browserStart, 'browser process identity captured')
      let timer
      const [code] = await Promise.race([
        exited,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error('port test watchdog expired')),
            5000
          )
        })
      ]).finally(() => clearTimeout(timer))
      assert.equal(code, 1, output)
      assert.match(output, /PORT_RETRY_WAITED/, output)
      assert.equal(alive(browserPid), false, 'browser survived')
      assert.deepEqual(fs.readdirSync(temp), [], 'scratch directory survived')
    } finally {
      try {
        await cleanupOwned(child, exited, marker)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }
)

test(
  'stalled CDP command times out and cleans the browser process group',
  { timeout: 10000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-timeout-test-'))
    const repo = path.join(dir, 'repo')
    const temp = path.join(dir, 'temp')
    const marker = path.join(dir, 'ready')
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'node_modules', 'webpack'), {
      recursive: true
    })
    fs.mkdirSync(temp)
    fs.copyFileSync(
      harness,
      path.join(repo, 'scripts', 'check-fetch-browser.cjs')
    )
    fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tsc'), stub, {
      mode: 0o755
    })
    fs.writeFileSync(path.join(repo, 'scripts', 'finalize-esm.mjs'), finalizer)
    fs.writeFileSync(
      path.join(repo, 'node_modules', 'webpack', 'index.js'),
      webpack
    )
    const browser = path.join(dir, 'chromium')
    fs.writeFileSync(browser, stub, { mode: 0o755 })
    const preload = path.join(dir, 'preload.cjs')
    fs.writeFileSync(
      preload,
      `
if (process.argv[1] && process.argv[1].endsWith('check-fetch-browser.cjs')) {
  const fs = require('node:fs')
  const read = fs.readFileSync
  fs.readFileSync = function(file, ...args) {
    if (String(file).endsWith('DevToolsActivePort')) {
      if (!fs.existsSync(process.env.TEST_MARKER)) throw Error('not ready')
      return '12345\\n'
    }
    return read.call(this, file, ...args)
  }
  global.fetch = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'stub' }) })
  global.WebSocket = class extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() { super(); setImmediate(() => this.dispatchEvent(new Event('open'))) }
    send(data) { fs.writeFileSync(process.env.TEST_MARKER + '.cdp.pending', data); fs.renameSync(process.env.TEST_MARKER + '.cdp.pending', process.env.TEST_MARKER + '.cdp') }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  }
  const timeout = global.setTimeout
  global.setTimeout = function(callback, ms, ...args) {
    if (ms === 15000) {
      fs.writeFileSync(process.env.TEST_MARKER + '.deadline.pending', String(ms)); fs.renameSync(process.env.TEST_MARKER + '.deadline.pending', process.env.TEST_MARKER + '.deadline')
      return timeout(callback, 800, ...args)
    }
    return timeout(callback, ms, ...args)
  }
}
`
    )
    const child = spawn(
      process.execPath,
      [path.join(repo, 'scripts', 'check-fetch-browser.cjs')],
      {
        cwd: repo,
        env: {
          ...process.env,
          TMPDIR: temp,
          TEST_MARKER: marker,
          TEST_STAGE: 'browser-descendant',
          CHROMIUM: browser,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${preload}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    let output = ''
    child.stdout.on('data', (data) => {
      output += data
    })
    child.stderr.on('data', (data) => {
      output += data
    })
    let browserPid, browserStart, descendantPid, descendantStart
    const exited = once(child, 'exit')
    try {
      browserPid = await waitForMarker(dir, marker + '.leader', child)
      browserStart = identity(browserPid)?.start
      assert.ok(browserStart, 'browser process identity captured')
      descendantPid = await waitForMarker(dir, marker + '.descendant', child)
      descendantStart = identity(descendantPid)?.start
      assert.ok(descendantStart, 'browser descendant identity captured')
      await waitForMarker(dir, marker, child)
      const cdpMarker = marker + '.cdp'
      const cdpCommand = await waitForFile(dir, cdpMarker, child, JSON.parse)
      assert.equal(cdpCommand.method, 'Target.createTarget')
      let timer
      const [code] = await Promise.race([
        exited,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error('CDP timeout test watchdog expired')),
            5000
          )
        })
      ]).finally(() => clearTimeout(timer))
      assert.equal(fs.readFileSync(marker + '.deadline', 'utf8'), '15000')
      assert.equal(code, 1, output)
      assert.match(
        output,
        /CDP Target\.createTarget timed out after 15000ms/,
        output
      )
      assert.equal(alive(browserPid), false, 'browser survived')
      const descendant = identity(descendantPid)
      assert.ok(
        !descendant ||
          descendant.start !== descendantStart ||
          descendant.state === 'Z',
        'descendant survived'
      )
      assert.deepEqual(fs.readdirSync(temp), [], 'scratch directory survived')
    } finally {
      try {
        await cleanupOwned(child, exited, marker)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }
)

for (const scenario of ['disconnect', 'SIGINT', 'SIGTERM']) {
  test(
    `active CDP ${scenario} terminates promptly and removes scratch`,
    { timeout: 30000 },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cdp-test-'))
      const repo = path.join(dir, 'repo')
      const temp = path.join(dir, 'temp')
      const marker = path.join(dir, 'ready')
      fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
      fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true })
      fs.mkdirSync(path.join(repo, 'node_modules', 'webpack'), {
        recursive: true
      })
      fs.mkdirSync(temp)
      fs.copyFileSync(
        harness,
        path.join(repo, 'scripts', 'check-fetch-browser.cjs')
      )
      fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tsc'), stub, {
        mode: 0o755
      })
      fs.writeFileSync(
        path.join(repo, 'scripts', 'finalize-esm.mjs'),
        finalizer
      )
      fs.writeFileSync(
        path.join(repo, 'node_modules', 'webpack', 'index.js'),
        webpack
      )
      const browser = path.join(dir, 'chromium')
      fs.writeFileSync(
        browser,
        `#!/usr/bin/env node
process.on('uncaughtException', err => { require('node:fs').writeFileSync(process.env.TEST_MARKER+'.error', err.stack); process.exit(1) })
const fs = require('node:fs')
const http = require('node:http')
const stat = fs.readFileSync('/proc/self/stat', 'utf8')
const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
fs.writeFileSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.pid + ':' + start + '\\n')
fs.renameSync(process.env.TEST_MARKER + '.owner-' + process.pid + '.pending', process.env.TEST_MARKER + '.owner-' + process.pid)
const WebSocketServer = require(${JSON.stringify(require.resolve('ws'))}).Server
const profile = process.argv.find(x => x.startsWith('--user-data-dir=')).split('=')[1]
fs.mkdirSync(profile, {recursive:true})
const server = http.createServer((req, res) => res.end(JSON.stringify({webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port})))
const wss = new WebSocketServer({server})
wss.on('connection', ws => ws.on('message', () => {
  fs.writeFileSync(process.env.TEST_MARKER + '.pending', process.pid + '\\n')
  fs.renameSync(process.env.TEST_MARKER + '.pending', process.env.TEST_MARKER)
  if (process.env.SCENARIO === 'disconnect') ws.terminate()
}))
server.listen(0, '127.0.0.1', () => { fs.writeFileSync(profile+'/DevToolsActivePort.pending', String(server.address().port)); fs.renameSync(profile+'/DevToolsActivePort.pending', profile+'/DevToolsActivePort') })
`,
        { mode: 0o755 }
      )
      const child = spawn(
        process.execPath,
        [path.join(repo, 'scripts', 'check-fetch-browser.cjs')],
        {
          cwd: repo,
          env: {
            ...process.env,
            TMPDIR: temp,
            TEST_MARKER: marker,
            TEST_STAGE: '',
            SCENARIO: scenario,
            CHROMIUM: browser
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )
      let output = ''
      child.stdout.on('data', (data) => (output += data))
      child.stderr.on('data', (data) => (output += data))
      let browserPid, browserStart
      const exited = once(child, 'exit')
      try {
        try {
          browserPid = await waitForMarker(dir, marker, child)
        } catch (err) {
          throw Error(
            `${err.message}\n${output}\n${fs.existsSync(marker + '.error') ? fs.readFileSync(marker + '.error', 'utf8') : ''}`
          )
        }
        browserStart = identity(browserPid)?.start
        if (scenario !== 'disconnect') {
          assert.ok(browserStart, 'browser process identity captured')
          child.kill(scenario)
        }
        let timer
        const result = await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error('CDP disconnect did not terminate promptly')),
              5000
            )
          })
        ]).finally(() => clearTimeout(timer))
        if (scenario === 'disconnect') {
          assert.equal(result[0], 1, output)
          assert.match(output, /websocket.*(closed|disconnect)/i)
        } else assert.equal(result[1], scenario, output)
        assert.deepEqual(fs.readdirSync(temp), [], 'scratch directory survived')
        assert.equal(alive(browserPid), false, 'browser survived')
      } finally {
        try {
          await cleanupOwned(child, exited, marker)
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
    }
  )
}
