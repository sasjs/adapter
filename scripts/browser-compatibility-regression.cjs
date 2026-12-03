const assert = require('assert')
const http = require('http'),
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { spawn } = require('child_process')
;(async () => {
  let seen = []
  const app = http.createServer((q, r) => {
    seen.push(q.method + ' ' + q.url)
    q.resume()
    r.setHeader('Content-Type', 'application/json')
    const u = q.url.replace(/^\/mount(?=\/)/, '')
    if (u === '/') {
      r.setHeader('Content-Type', 'text/html')
      return r.end('<script src="/bundle.js"></script>')
    }
    if (u === '/bundle.js') {
      r.setHeader('Content-Type', 'application/javascript')
      return r.end(fs.readFileSync(bundle))
    }
    if (u.startsWith('/compute/contexts?'))
      return r.end(
        JSON.stringify(
          scenario === 'missing-items'
            ? {}
            : scenario === 'auth-reuse'
              ? { items: [] }
              : { items: [{ id: 'ctx', name: 'ctx' }] }
        )
      )
    if (q.method === 'POST' && u === '/compute/contexts/ctx/sessions')
      return r.end(
        JSON.stringify({
          id: 'sess',
          state: 'idle',
          links: [{ rel: 'state', href: '/compute/sessions/sess/state' }],
          attributes: { sessionInactiveTimeout: 900 },
          creationTimeStamp: new Date().toISOString()
        })
      )
    if (q.method === 'POST' && u === '/compute/sessions/sess/jobs')
      return r.end(
        JSON.stringify({
          id: 'job',
          links: [
            {
              rel: 'state',
              href:
                scenario === 'foreign-link' ? foreign + '/state' : '/job/state'
            }
          ]
        })
      )
    if (u.startsWith('/job/state')) {
      r.setHeader('Content-Type', 'text/plain')
      return r.end('completed')
    }
    if (u === '/compute/sessions/sess/jobs/job')
      return r.end(
        JSON.stringify({
          id: 'job',
          links: [{ rel: 'log', href: '/log' }],
          logStatistics: { lineCount: 1 }
        })
      )
    if (u.startsWith('/log/content'))
      return r.end(JSON.stringify({ items: [{ line: 'SYSUSERID=user' }] }))
    if (
      q.method === 'DELETE' &&
      u === '/compute/sessions/sess' &&
      scenario === 'delete-403'
    ) {
      r.statusCode = 403
      return r.end('{}')
    }
    if (u === '/three-csrf' && q.method === 'POST') {
      let count = seen.filter((x) => x === 'POST /three-csrf').length
      if (count < 3) {
        r.writeHead(403, {
          'x-csrf-header': 'x-csrf',
          'x-csrf': 'csrf' + count
        })
        return r.end('{}')
      }
      return r.end('{"ok":true}')
    }
    if (u === '/oauth/clients/team/app' && q.method === 'DELETE')
      return r.end('{}')
    if (u.startsWith('/folders/folders/@item?'))
      return r.end(JSON.stringify({ id: 'fold', memberCount: 1 }))
    if (u.startsWith('/folders/folders/fold/members?'))
      return r.end(
        JSON.stringify({
          items: [
            { name: 'job', contentType: 'jobDefinition', uri: '/jobdefinition' }
          ]
        })
      )
    if (u.startsWith('/SASJobExecution/'))
      return r.end(JSON.stringify({ ok: true }))
    return r.end('{}')
  })
  const target = http.createServer((q, r) => {
    seen.push('FOREIGN ' + q.method + ' ' + q.url)
    r.setHeader('Access-Control-Allow-Origin', '*')
    r.setHeader('Content-Type', 'text/plain')
    r.end('completed')
  })
  await new Promise((r) => app.listen(0, '127.0.0.1', r))
  await new Promise((r) => target.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${app.address().port}`,
    foreign = `http://127.0.0.1:${target.address().port}`
  let bundle, scenario
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-chrome-'))
  const chrome = spawn(
    '/usr/bin/chromium',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      'about:blank'
    ],
    { stdio: 'ignore' }
  )
  let info
  for (let i = 0; i < 100; i++) {
    try {
      info = fs
        .readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8')
        .trim()
        .split('\n')
      break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  if (!info) throw Error('chromium start')
  const ws = new WebSocket(`ws://127.0.0.1:${info[0]}${info[1]}`)
  await new Promise((r, j) => {
    ws.onopen = r
    ws.onerror = j
  })
  let seq = 0,
    pending = new Map()
  ws.onmessage = ({ data }) => {
    let m = JSON.parse(data)
    if (pending.has(m.id)) {
      let [r, j] = pending.get(m.id)
      pending.delete(m.id)
      m.error ? j(Error(m.error.message)) : r(m.result)
    }
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((r, j) => {
      let id = ++seq
      pending.set(id, [r, j])
      ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  try {
    for (const version of ['test']) {
      bundle = process.env.SASJS_BROWSER_BUNDLE
      if (!bundle) throw Error('SASJS_BROWSER_BUNDLE required')
      const t = await send('Target.createTarget', { url: 'about:blank' })
      const sid = (
        await send('Target.attachToTarget', {
          targetId: t.targetId,
          flatten: true
        })
      ).sessionId
      await send('Page.enable', {}, sid)
      await send('Runtime.enable', {}, sid)
      await send('Page.navigate', { url: origin }, sid)
      async function ev(expr) {
        const x = await send(
          'Runtime.evaluate',
          { expression: expr, awaitPromise: true, returnByValue: true },
          sid
        )
        if (x.exceptionDetails)
          throw Error(
            x.exceptionDetails.exception?.description || x.exceptionDetails.text
          )
        return x.result.value
      }
      for (let i = 0; i < 100; i++) {
        if (await ev('typeof SASjs!=="undefined"')) break
        await new Promise((r) => setTimeout(r, 40))
      }
      const outcomes = []
      const tests = [
        [
          'three-csrf',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA'});try{return {ok:true,result:(await s.requestClient.post('/three-csrf',{},undefined)).result}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'web-expiring',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA',appLoc:'/Public'});let jwt=btoa(JSON.stringify({alg:'none'}))+'.'+btoa(JSON.stringify({exp:Math.floor(Date.now()/1000)+120}))+'.x';try{return {ok:true,value:await s.request('job',null,{},undefined,{access_token:jwt,refresh_token:'opaque'})}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'web-bearer-cache',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA',appLoc:'/Public'});let a={access_token:'opaque'};try{await s.request('job',null,{},undefined,a);await s.request('job',null,{},undefined,a);return {ok:true}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'missing-items',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA'});try{return {ok:true,value:await s.getExecutableContexts()}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'auth-reuse',
          `(async()=>{let a={access_token:'opaque',refresh_token:'opaque'};let x=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA'});let y=new SASjs.default({serverUrl:location.origin+'/mount',serverType:'SASVIYA'});try {await x.getExecutableContexts(a);await y.getExecutableContexts(a);return {ok:true}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'delete-403',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA',contextName:'ctx'});try{let result=await s.executeScript({fileName:'test',linesOfCode:['%put hi;'],contextName:'ctx'});return {ok:true,job:result.job?.id}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'id-slash',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA'});try{await s.sasViyaApiClient.deleteClient('team/app');return {ok:true}}catch(e){return {ok:false,error:e.message}}})()`
        ],
        [
          'foreign-link',
          `(async()=>{let s=new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA',contextName:'ctx'});try{let v=await s.executeScript({fileName:'test',linesOfCode:['%put hi;'],contextName:'ctx'});return {ok:true,job:v.job?.id}}catch(e){return {ok:false,error:e.message}}})()`
        ]
      ]
      for (let [name, expr] of tests) {
        scenario = name
        seen = []
        let result = await ev(expr)
        await new Promise((r) => setTimeout(r, 80))
        console.log(JSON.stringify({ version, name, result, requests: seen }))
        outcomes.push({ name, result, requests: [...seen] })
      }
      await send('Target.closeTarget', { targetId: t.targetId })
      let failures = []
      for (const { name, result, requests } of outcomes) {
        try {
          assert.strictEqual(result.ok, true)
          if (name === 'missing-items') assert.deepStrictEqual(result.value, [])
          if (name === 'web-bearer-cache')
            assert.strictEqual(
              requests.filter((x) => x.startsWith('GET /folders/folders/@item'))
                .length,
              1
            )
          if (name === 'delete-403')
            assert.strictEqual(
              requests.filter((x) =>
                x.startsWith('DELETE /compute/sessions/sess')
              ).length,
              0
            )
          if (name === 'three-csrf')
            assert.strictEqual(
              requests.filter((x) => x === 'POST /three-csrf').length,
              3
            )
        } catch (e) {
          failures.push(name + ': ' + e.message)
        }
      }
      if (failures.length) throw Error(failures.join('\n'))
    }
  } finally {
    ws.close()
    chrome.kill()
    await new Promise((r) => chrome.once('exit', r))
    await new Promise((r) => app.close(r))
    await new Promise((r) => target.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
