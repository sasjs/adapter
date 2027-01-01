// Real Chromium regression checks against the compiled browser ESM build.
// Usage: CHROMIUM=/path/to/chrome node scripts/check-fetch-browser.cjs [cors|charset|all]
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const repo = path.resolve(__dirname, '..')
const scratch =
  require.main === module
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'check-fetch-browser-'))
    : undefined
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const mode = process.argv[2] || 'all'
let browser, ws, web, api, activeChild
let interrupted
let interrupt
const interruption = new Promise((resolve) => {
  interrupt = resolve
})
if (require.main === module) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (interrupted) return
      interrupted = signal
      interrupt()
    })
  }
}

function checkInterrupted() {
  if (interrupted) throw Error(`Interrupted by ${interrupted}`)
}

function runChild(file, args) {
  checkInterrupted()
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: repo, stdio: 'inherit' })
    activeChild = child
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (activeChild === child) activeChild = undefined
      if (code === 0) resolve()
      else reject(Error(`${file} failed (${signal || code})`))
    })
  })
}

async function stopChild(child, signal = 'SIGTERM') {
  if (
    !child ||
    !child.pid ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return
  const exited = once(child, 'exit').catch(() => {})
  child.kill(signal)
  // Escalate if a subprocess ignores termination; do not leave cleanup hanging.
  const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
  try {
    await exited
  } finally {
    clearTimeout(timer)
  }
}

async function stopBrowser(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') return stopChild(child)
  // Chromium owns this new process group. Do not stop when its leader exits:
  // renderer/zygote descendants can still be writing the profile.
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch (err) {
      if (err.code === 'ESRCH') return false
      throw err
    }
  }
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : once(child, 'exit').catch(() => {})
  signalGroup('SIGTERM')
  for (let i = 0; i < 40; i++) {
    await sleep(50)
    if (!signalGroup(0)) {
      await exited
      return
    }
  }
  signalGroup('SIGKILL')
  await exited
  // Let killed processes close file handles before removing the profile.
  for (let i = 0; i < 20; i++) {
    await sleep(50)
    if (!signalGroup(0)) break
  }
}

function createCdp(ws, { commandTimeoutMs = 15000 } = {}) {
  let id = 0
  const pending = new Map()
  let disconnectError
  const disconnect = () => {
    disconnectError ||= Error('CDP WebSocket disconnected')
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(disconnectError)
    }
    pending.clear()
  }
  ws.addEventListener('close', disconnect)
  ws.addEventListener('error', disconnect)
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (pending.has(m.id)) {
      const p = pending.get(m.id)
      pending.delete(m.id)
      clearTimeout(p.timer)
      m.error ? p.reject(m.error) : p.resolve(m.result)
    }
  }
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (disconnectError || ws.readyState !== WebSocket.OPEN) {
        return reject(disconnectError || Error('CDP WebSocket disconnected'))
      }
      const n = ++id
      const timer = setTimeout(() => {
        pending.delete(n)
        reject(Error(`CDP ${method} timed out after ${commandTimeoutMs}ms`))
      }, commandTimeoutMs)
      pending.set(n, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ id: n, method, params, sessionId }))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(n)
        reject(err)
      }
    })
}

async function main() {
  assert.ok(['cors', 'charset', 'all'].includes(mode), `Unknown mode: ${mode}`)
  const out = path.join(scratch, 'esm')
  await runChild(path.join(repo, 'node_modules/.bin/tsc'), [
    '-p',
    'tsconfig.esm-browser.json',
    '--outDir',
    out
  ])
  await runChild(process.execPath, [
    'scripts/finalize-esm.mjs',
    out,
    '--browser'
  ])
  const entry = path.join(scratch, 'entry.mjs')
  fs.writeFileSync(
    entry,
    `import SASjs from ${JSON.stringify(path.join(out, 'index.mjs'))};\nimport { createHttpClient } from ${JSON.stringify(path.join(out, 'utils/createHttpClient.mjs'))};\nwindow.testAdapter = { SASjs, createHttpClient };\n`
  )
  await runChild(process.execPath, [
    '-e',
    `
    const webpack = require('webpack')
    const path = require('node:path')
    const [entry, scratch, repo] = process.argv.slice(1)
    webpack({
      mode: 'production', target: 'web', entry,
      output: { path: scratch, filename: 'bundle.js' },
      optimization: { minimize: false },
      resolve: { modules: [path.join(repo, 'node_modules'), 'node_modules'] }
    }, (err, stats) => {
      if (err || stats.hasErrors()) {
        console.error(err || Error(stats.toString({ errors: true })))
        process.exitCode = 1
      }
    })
  `,
    entry,
    scratch,
    repo
  ])
  checkInterrupted()

  const requests = []
  api = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      path: req.url,
      contentType: req.headers['content-type'],
      requestedHeaders: req.headers['access-control-request-headers']
    })
    if (req.method === 'OPTIONS' && req.url.startsWith('/allowed')) {
      return res
        .writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST',
          'Access-Control-Allow-Headers': 'content-type, x-custom'
        })
        .end()
    }
    if (req.method === 'OPTIONS') return res.writeHead(404).end()
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.url.startsWith('/compute/contexts')) {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end('{"items":[{"id":"123","name":"test"}]}')
    } else if (req.method === 'POST') {
      req.resume()
      req.on('end', () =>
        res
          .writeHead(200, { 'Content-Type': 'text/html; charset=ISO-8859-1' })
          .end(Buffer.from('{"value":"caf\xe9"}', 'latin1'))
      )
    } else {
      res
        .writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('ok')
    }
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  checkInterrupted()
  const apiUrl = `http://127.0.0.1:${api.address().port}`
  const fixtures = {
    latin1: [
      'text/html; charset=ISO-8859-1',
      Buffer.from('{"value":"caf\xe9"}', 'latin1')
    ],
    quoted: [
      'text/plain; charset="windows-1252"',
      Buffer.from([0x80, 0x20, 0xe9])
    ],
    invalid: [
      'text/plain; charset=not-a-real-encoding',
      Buffer.from([0xc3, 0xa9])
    ],
    absent: ['text/plain', Buffer.from([0xc3, 0xa9])],
    utf8bom: [
      'text/plain; charset=windows-1252',
      Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0xa9])
    ],
    utf16le: [
      'text/plain; charset=utf-16le',
      Buffer.from([0xff, 0xfe, 0xe9, 0x00])
    ],
    utf16be: [
      'text/plain; charset=utf-16be',
      Buffer.from([0xfe, 0xff, 0x00, 0xe9])
    ],
    tricky: [
      'text/plain; note="abc;charset=windows-1252;more"',
      Buffer.from([0xc3, 0xa9])
    ],
    duplicate: [
      'text/plain; charset=windows-1252; charset=utf-8',
      Buffer.from([0xc3, 0xa9])
    ],
    xml: [
      'application/xml',
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><x>caf\xe9</x>',
        'latin1'
      )
    ],
    xmlInvalid: [
      'application/xml; charset=bad-encoding',
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><x>caf\xe9</x>',
        'latin1'
      )
    ],
    xmlUtf16NoBom: [
      'application/xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-16LE"?><x>é</x>',
        'utf16le'
      )
    ],
    xmlUpperDeclaration: [
      'application/xml',
      Buffer.from(
        '<?XML version="1.0" encoding="ISO-8859-1"?><x>caf\xe9</x>',
        'latin1'
      )
    ],
    invalidMime: ['notvalid; charset=windows-1252', Buffer.from([0xc3, 0xa9])],
    xmlQuoteSemicolon: [
      'application/xml; note="a;b"',
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><x>caf\xe9</x>',
        'latin1'
      )
    ],
    xmlWithoutHeader: [
      '',
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><x>caf\xe9</x>',
        'latin1'
      )
    ],
    xmlNoBomShort: ['application/xml', Buffer.from('<x>é</x>', 'utf16le')],
    xmlFakeEncoding: [
      'application/xml',
      Buffer.from(
        '<?xml note="encoding=\'ISO-8859-1\'"?><x>caf\xe9</x>',
        'latin1'
      )
    ]
  }
  web = http.createServer((req, res) => {
    if (req.url.startsWith('/fixture/')) {
      const fixture = fixtures[req.url.slice('/fixture/'.length)]
      if (!fixture) return res.writeHead(404).end()
      return res.writeHead(200, { 'Content-Type': fixture[0] }).end(fixture[1])
    }
    if (/^\/(?:bundle|\d+\.bundle)\.js$/.test(req.url))
      return res
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end(fs.readFileSync(path.join(scratch, req.url.slice(1))))
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><script src="/bundle.js"></script>')
  })
  web.listen(0, '127.0.0.1')
  await once(web, 'listening')
  checkInterrupted()
  // Work in the private temp directory so Chromium's separate socket directory
  // is removed with the profile. A relative TMPDIR also avoids long Unix socket
  // paths when the parent temporary directory has a long absolute path.
  const browserTemp = path.join(scratch, 'tmp')
  fs.mkdirSync(browserTemp)
  const profile = path.join(scratch, 'profile')
  browser = spawn(
    process.env.CHROMIUM || '/usr/bin/chromium',
    [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank'
    ],
    {
      stdio: 'ignore',
      cwd: browserTemp,
      detached: process.platform !== 'win32',
      env: { ...process.env, TMPDIR: '.', TMP: '.', TEMP: '.' }
    }
  )
  browser.once('error', () => {})
  try {
    await once(browser, 'spawn')
  } catch (err) {
    browser = undefined
    throw Error(`Cannot launch Chromium: ${err.message}`)
  }
  let port
  for (let i = 0; i < 200 && !port; i++) {
    checkInterrupted()
    try {
      port = Number(
        fs
          .readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8')
          .split('\n')[0]
      )
    } catch {
      // The port file may not exist yet.
    }
    if (!port) await sleep(50)
  }
  if (!port) throw Error('Chromium did not start')
  const version = await (
    await fetch(`http://127.0.0.1:${port}/json/version`)
  ).json()
  checkInterrupted()
  ws = new WebSocket(version.webSocketDebuggerUrl)
  await once(ws, 'open')
  const send = createCdp(ws)
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', {
    targetId,
    flatten: true
  })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  const ev = async (expression) => {
    const result = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    )
    if (result.exceptionDetails)
      throw Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  await send(
    'Page.navigate',
    { url: `http://127.0.0.1:${web.address().port}/` },
    sessionId
  )
  let ready = false
  for (let i = 0; i < 200 && !ready; i++) {
    ready = await ev(
      'document.readyState === "complete" && !!window.testAdapter'
    )
    if (!ready) await sleep(50)
  }
  assert.ok(ready, 'compiled browser bundle loaded')
  if (mode === 'cors' || mode === 'all') {
    requests.length = 0
    const result = await ev(`(async () => {
      localStorage.setItem('accessToken', 'test-access'); localStorage.setItem('refreshToken', 'test-refresh');
      const client = new testAdapter.SASjs({serverUrl:${JSON.stringify(apiUrl)},serverType:'SASVIYA'});
      try { return { contexts: await client.getComputeContexts(), access: localStorage.getItem('accessToken'), refresh: localStorage.getItem('refreshToken') }; }
      catch(e) { return {error: {name:e.name,message:e.message}, access: localStorage.getItem('accessToken'), refresh: localStorage.getItem('refreshToken')}; }
    })()`)
    assert.deepEqual(result, {
      contexts: [{ id: '123', name: 'test', attributes: {} }],
      access: 'test-access',
      refresh: 'test-refresh'
    })
    assert.deepEqual(
      requests.map(({ method, contentType }) => ({ method, contentType })),
      [{ method: 'GET', contentType: undefined }]
    )
    console.log('PASS CORS bodyless GET preserves auth and sends no preflight')
    requests.length = 0
    const variants = await ev(`(async () => {
      const client = testAdapter.createHttpClient(${JSON.stringify(apiUrl)});
      const head = await client.request({url:'/head', method:'HEAD', headers:{'cOnTeNt-TyPe':'application/json'}});
      const post = await client.post('/post', undefined, {headers:{'Content-Type':'application/json'}});
      const explicit = await client.post('/allowed', {x:1}, {headers:{'content-type':'application/json'}});
      const custom = await client.get('/allowed?custom', {headers:{'x-custom':'value'}});
      return [head.status,post.status,explicit.status,custom.status];
    })()`)
    assert.deepEqual(variants, [200, 200, 200, 200])
    assert.deepEqual(
      requests.map(({ method, contentType }) => ({ method, contentType })),
      [
        { method: 'HEAD', contentType: undefined },
        { method: 'POST', contentType: undefined },
        { method: 'OPTIONS', contentType: undefined },
        { method: 'POST', contentType: 'application/json' },
        { method: 'OPTIONS', contentType: undefined },
        { method: 'GET', contentType: undefined }
      ]
    )
    console.log(
      'PASS bodyless HEAD/POST omit Content-Type; real bodies and custom headers still preflight'
    )
  }
  if (mode === 'charset' || mode === 'all') {
    const results = await ev(`(async () => {
      const client = testAdapter.createHttpClient(location.origin);
      const xhr = (url, type) => new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', url); if (type) x.responseType = type; x.onload = () => resolve(x.responseText); x.onerror = reject; x.send(); });
      const out = {};
      for (const name of ${JSON.stringify(Object.keys(fixtures))}) {
        const url = '/fixture/' + name;
        out[name] = { xhr: await xhr(url), xhrText: await xhr(url, 'text'), text: (await client.get(url, {responseType:'text'})).data, parsed: (await client.get(url)).data, bytes: Array.from(new Uint8Array((await client.get(url, {responseType:'arraybuffer'})).data)), blob: Array.from(new Uint8Array(await (await client.get(url, {responseType:'blob'})).data.arrayBuffer())) };
      }
      return out;
    })()`)
    assert.equal(results.latin1.xhr, '{"value":"café"}')
    const sasJob = await ev(`(async () => {
      try { return await new testAdapter.SASjs({serverUrl:${JSON.stringify(apiUrl)},serverType:'SAS9'}).request('test',null) }
      catch (e) { return {error: {name:e.name, message:e.message}} }
    })()`)
    assert.deepEqual(
      sasJob,
      { value: 'café' },
      'SAS9 webout decodes declared charset'
    )
    for (const [name, [type, bytes]] of Object.entries(fixtures)) {
      const result = results[name]
      assert.equal(result.text, result.xhrText, `${name} text vs XHR`)
      let parsed
      try {
        parsed = JSON.parse(result.xhr)
      } catch {
        parsed = result.xhr
      }
      assert.deepEqual(result.parsed, parsed, `${name} default vs XHR`)
      assert.deepEqual(result.bytes, Array.from(bytes), `${name} arraybuffer`)
      assert.deepEqual(result.blob, Array.from(bytes), `${name} blob`)
    }
    console.log(
      'PASS declared charsets, fallbacks, BOMs and binary responses match XHR'
    )
  }
}
async function run() {
  try {
    await Promise.race([main(), interruption])
  } catch (err) {
    if (!interrupted) {
      console.error(err)
      process.exitCode = 1
    }
  } finally {
    await stopChild(activeChild, interrupted || 'SIGTERM')
    if (ws) ws.close()
    await stopBrowser(browser)
    if (web) {
      web.closeAllConnections()
      await new Promise((r) => web.close(r))
    }
    if (api) {
      api.closeAllConnections()
      await new Promise((r) => api.close(r))
    }
    fs.rmSync(scratch, { recursive: true, force: true })
    if (interrupted) {
      const signal = interrupted
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    }
  }
}
if (require.main === module) {
  run().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
} else {
  module.exports = { createCdp }
}
