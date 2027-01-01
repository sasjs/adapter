// Exercise the harness CDP client through a real loopback WebSocket connection.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createCdp } = require('./check-fetch-browser.cjs')

test(
  'an open socket cannot leave a CDP command pending indefinitely',
  { timeout: 2000 },
  async () => {
    class Socket extends EventTarget {
      readyState = WebSocket.OPEN
      messages = []
      send(data) {
        this.messages.push(JSON.parse(data))
      }
      reply(id, result) {
        this.onmessage({ data: JSON.stringify({ id, result }) })
      }
    }
    const socket = new Socket()
    const send = createCdp(socket, { commandTimeoutMs: 40 })
    const stalled = send('Runtime.evaluate')
    const fast = send('Page.enable')
    socket.reply(socket.messages[1].id, { enabled: true })
    assert.deepEqual(await fast, { enabled: true })
    let timer
    try {
      await assert.rejects(
        Promise.race([
          stalled,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error('test watchdog expired')),
              500
            )
          })
        ]),
        /Runtime\.evaluate.*timed out/i
      )
    } finally {
      clearTimeout(timer)
    }
    // A late reply to a timed-out ID must not affect later commands.
    socket.reply(socket.messages[0].id, { ignored: true })
    const later = send('Runtime.enable')
    socket.reply(socket.messages[2].id, { enabled: true })
    assert.deepEqual(await later, { enabled: true })
  }
)

test(
  'disconnect rejects every pending and subsequent CDP command',
  { timeout: 10000 },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-client-test-'))
    try {
      fs.mkdirSync(path.join(dir, 'scripts'))
      const copy = path.join(dir, 'scripts', 'check-fetch-browser.cjs')
      fs.copyFileSync(path.join(__dirname, 'check-fetch-browser.cjs'), copy)
      const script = `
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Server } = require(${JSON.stringify(require.resolve('ws'))})
const { createCdp } = require(${JSON.stringify(path.join(dir, 'scripts', 'check-fetch-browser.cjs'))})
;(async () => {
  const server = new Server({port: 0, host: '127.0.0.1'})
  await once(server, 'listening')
  server.on('connection', socket => {
    let received = 0
    socket.on('message', () => { if (++received === 2) socket.terminate() })
  })
  const ws = new WebSocket('ws://127.0.0.1:' + server.address().port)
  await once(ws, 'open')
  const send = createCdp(ws)
  const results = await Promise.allSettled([send('first'), send('second')])
  assert.equal(results.length, 2)
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.match(result.reason.message, /websocket.*disconnect/i)
  }
  await assert.rejects(send('later'), /websocket.*disconnect/i)
  await new Promise(resolve => server.close(resolve))
  console.log('PASS all pending and later CDP commands rejected')
})().catch(err => { console.error(err); process.exitCode = 1 })
`
      const result = spawnSync(process.execPath, ['-e', script], {
        env: { ...process.env, TMPDIR: dir, NODE_DISABLE_COMPILE_CACHE: '1' },
        encoding: 'utf8',
        timeout: 6000,
        killSignal: 'SIGKILL'
      })
      assert.equal(
        result.status,
        0,
        `${result.error || ''}\n${result.stdout}\n${result.stderr}`
      )
      assert.match(
        result.stdout,
        /PASS all pending and later CDP commands rejected/
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)
