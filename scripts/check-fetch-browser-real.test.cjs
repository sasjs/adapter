// Real Chromium process/CDP regression. Run after resolving CHROMIUM in CI.
// Linux /proc lets us check the actual process group without touching other browsers.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const chromium = process.env.CHROMIUM
assert.ok(
  chromium && path.isAbsolute(chromium),
  'set CHROMIUM to an absolute browser path'
)
assert.equal(
  process.platform,
  'linux',
  'this process-group regression requires Linux'
)
const repo = path.resolve(__dirname, '..')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function stat(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return {
      state: fields[0],
      ppid: Number(fields[1]),
      group: Number(fields[2]),
      start: fields[19]
    }
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return null
    throw err
  }
}
function groupMembers(group) {
  return fs
    .readdirSync('/proc')
    .filter((x) => /^\d+$/.test(x))
    .map((x) => [Number(x), stat(x)])
    .filter(([, s]) => s && s.group === group && s.state !== 'Z')
}
async function waitFor(condition, child, message, timeout = 30000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const value = condition()
    if (value) return value
    if (child.exitCode !== null || child.signalCode !== null)
      throw Error(`harness exited before ${message}`)
    await delay(10)
  }
  throw Error(`timed out waiting for ${message}`)
}

for (const scenario of [
  'startup-SIGINT',
  'startup-SIGTERM',
  'cdp-SIGINT',
  'cdp-SIGTERM',
  'disconnect'
]) {
  test(
    `real Chromium ${scenario} cleans every live group member and scratch`,
    { timeout: 60000 },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-browser-real-'))
      const temp = path.join(dir, 'tmp')
      const marker = path.join(dir, 'browser-pid')
      const cdpMarker = path.join(dir, 'cdp-pending')
      const wrapper = path.join(dir, 'chromium')
      const preload = path.join(dir, 'preload.cjs')
      fs.mkdirSync(temp)
      fs.writeFileSync(
        wrapper,
        '#!/bin/sh\nprintf "%s" "$$" > "$BROWSER_PID_FILE"\nexec "$REAL_CHROMIUM" "$@"\n',
        { mode: 0o755 }
      )
      // A real Chromium WebSocket remains open, but its first CDP command is held
      // pending so the parent can disconnect it or signal at the exact stage.
      fs.writeFileSync(
        preload,
        `if (process.env.CDP_PENDING_FILE && globalThis.WebSocket) {
  const Original = globalThis.WebSocket
  globalThis.WebSocket = class extends Original {
    send(data) { require('node:fs').writeFileSync(process.env.CDP_PENDING_FILE, data) }
  }
}\n`
      )
      const env = {
        ...process.env,
        TMPDIR: temp,
        NODE_DISABLE_COMPILE_CACHE: '1',
        CHROMIUM: wrapper,
        REAL_CHROMIUM: chromium,
        BROWSER_PID_FILE: marker
      }
      if (scenario !== 'startup-SIGINT' && scenario !== 'startup-SIGTERM') {
        env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --require=${preload}`
        env.CDP_PENDING_FILE = cdpMarker
      }
      const child = spawn(
        process.execPath,
        [path.join(repo, 'scripts/check-fetch-browser.cjs')],
        {
          cwd: repo,
          env,
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )
      let output = ''
      child.stdout.on('data', (data) => (output += data))
      child.stderr.on('data', (data) => (output += data))
      const exited = once(child, 'exit')
      let browserPid,
        browserStart,
        seen = new Map()
      try {
        browserPid = await waitFor(
          () =>
            fs.existsSync(marker) && Number(fs.readFileSync(marker, 'utf8')),
          child,
          'browser launch'
        )
        browserStart = stat(browserPid)?.start
        assert.ok(browserStart, 'browser PID exists')
        if (scenario.startsWith('startup')) {
          await waitFor(
            () => {
              try {
                return fs
                  .readFileSync(`/proc/${browserPid}/cmdline`)
                  .includes(Buffer.from('--user-data-dir='))
              } catch {
                return false
              }
            },
            child,
            'Chromium startup'
          )
        } else {
          await waitFor(
            () => fs.existsSync(cdpMarker),
            child,
            'pending CDP command'
          )
        }
        for (const [pid, s] of groupMembers(browserPid)) seen.set(pid, s.start)
        if (!scenario.startsWith('startup'))
          assert.ok(
            seen.size >= 3,
            `expected real Chromium descendants, got ${seen.size}`
          )
        if (scenario === 'disconnect') process.kill(browserPid, 'SIGTERM')
        else child.kill(scenario.endsWith('SIGINT') ? 'SIGINT' : 'SIGTERM')
        let timer
        const result = await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error('harness did not exit promptly')),
              10000
            )
          })
        ]).finally(() => clearTimeout(timer))
        if (scenario === 'disconnect') {
          assert.equal(result[0], 1, output)
          assert.match(output, /websocket.*disconnect/i)
        } else
          assert.equal(
            result[1],
            scenario.endsWith('SIGINT') ? 'SIGINT' : 'SIGTERM',
            output
          )
        const survivors = groupMembers(browserPid)
        assert.deepEqual(
          survivors,
          [],
          `live Chromium processes survived: ${JSON.stringify(survivors)}`
        )
        assert.deepEqual(
          fs.readdirSync(temp),
          [],
          'scratch or Chromium socket directory survived'
        )
        console.log(
          `${scenario}: observed ${seen.size} live Chromium group members; none survived`
        )
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
        // Only signal PIDs observed in this unique child group, with matching
        // Linux process start times, never a system-wide browser process name.
        for (const [pid, start] of seen) {
          const s = stat(pid)
          if (s && s.start === start && s.state !== 'Z') {
            try {
              process.kill(pid, 'SIGKILL')
            } catch (err) {
              if (err.code !== 'ESRCH') throw err
            }
          }
        }
        const s = browserPid && stat(browserPid)
        if (s && s.start === browserStart && s.state !== 'Z') {
          try {
            process.kill(browserPid, 'SIGKILL')
          } catch (err) {
            if (err.code !== 'ESRCH') throw err
          }
        }
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )
}
