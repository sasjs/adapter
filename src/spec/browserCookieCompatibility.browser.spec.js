const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const suite = process.env.SASJS_COOKIE_BROWSER_BUNDLE ? describe : describe.skip
suite('browser cookie compatibility against real HTTP', () => {
  let server,
    origin,
    browser,
    socket,
    sid,
    directory,
    requests,
    nextId = 0
  let holdFirstSession = false,
    firstSessionPending = false,
    overlapped = false
  let blockMembers = false,
    pendingMemberResponse
  const pending = new Map()
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, (message) =>
        message.error
          ? reject(new Error(message.error.message))
          : resolve(message.result)
      )
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const evaluate = async (expression) => {
    const r = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sid
    )
    if (r.exceptionDetails)
      throw new Error(
        r.exceptionDetails.exception?.description || r.exceptionDetails.text
      )
    return r.result.value
  }
  beforeAll(async () => {
    requests = []
    let session = 0
    server = http.createServer((req, res) => {
      if (req.url !== '/favicon.ico')
        requests.push({
          method: req.method,
          url: req.url,
          cookie: req.headers.cookie,
          authorization: req.headers.authorization
        })
      req.resume()
      if (req.url === '/') {
        res.setHeader('Set-Cookie', 'session=browser-cookie; Path=/')
        res.setHeader('Content-Type', 'text/html')
        return res.end('<script src="/bundle.js"></script>')
      }
      if (req.url === '/bundle.js') {
        res.setHeader('Content-Type', 'application/javascript')
        return res.end(fs.readFileSync(process.env.SASJS_COOKIE_BROWSER_BUNDLE))
      }
      res.setHeader('Content-Type', 'application/json')
      if (req.url.startsWith('/SASjsApi/stp/execute'))
        return res.end('{"ok":true}')
      if (req.url.startsWith('/compute/contexts?'))
        return res.end(JSON.stringify({ items: [{ id: 'c', name: 'ctx' }] }))
      if (req.method === 'POST' && req.url === '/compute/contexts/c/sessions') {
        const result = JSON.stringify({
          id: `s${++session}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        })
        if (holdFirstSession) {
          holdFirstSession = false
          firstSessionPending = true
          return setTimeout(() => {
            firstSessionPending = false
            res.end(result)
          }, 300)
        }
        if (firstSessionPending) overlapped = true
        return res.end(result)
      }
      if (req.url.startsWith('/folders/folders/@item?'))
        return res.end(JSON.stringify({ id: 'folder', memberCount: 1 }))
      if (req.url.startsWith('/folders/folders/folder/members?')) {
        if (blockMembers) {
          blockMembers = false
          pendingMemberResponse = res
          return
        }
        return res.end(JSON.stringify({ items: [{ name: 'job' }] }))
      }
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sasjs-cookie-chrome-'))
    browser = spawn(
      process.env.CHROME_PATH || '/usr/bin/chromium',
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${directory}`,
        'about:blank'
      ],
      { stdio: 'ignore' }
    )
    let info
    for (let i = 0; i < 100; i++) {
      try {
        info = fs
          .readFileSync(path.join(directory, 'DevToolsActivePort'), 'utf8')
          .trim()
          .split('\n')
        break
      } catch {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    if (!info) throw new Error('Chromium did not start')
    socket = new WebSocket(`ws://127.0.0.1:${info[0]}${info[1]}`)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    socket.onmessage = ({ data }) => {
      const msg = JSON.parse(data)
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    }
    const target = await send('Target.createTarget', { url: 'about:blank' })
    sid = (
      await send('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true
      })
    ).sessionId
    await send('Page.enable', {}, sid)
    await send('Runtime.enable', {}, sid)
    await send('Page.navigate', { url: origin }, sid)
    for (let i = 0; i < 100; i++) {
      if (await evaluate('typeof SASjs !== "undefined"')) return
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error('browser bundle did not load')
  })
  beforeEach(() => {
    requests = []
    holdFirstSession = false
    firstSessionPending = false
    overlapped = false
    blockMembers = false
    pendingMemberResponse = undefined
  })
  afterAll(async () => {
    if (socket) socket.close()
    if (browser) {
      const exited = new Promise((r) => browser.once('exit', r))
      browser.kill()
      await exited
    }
    if (server) await new Promise((r) => server.close(r))
    if (directory) fs.rmSync(directory, { recursive: true, force: true })
  })
  it('preserves SASjs Server browser bearer and cookie requests and rejects unsupported grants', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASJS'});
      localStorage.setItem('accessToken', 'browser-stored');
      try {
        const bearer = await sas.request('job', null, {}, undefined, {access_token:'browser-explicit'});
        const stored = await sas.request('job', null);
        localStorage.removeItem('accessToken');
        const cookie = await sas.request('job', null);
        const errors = [];
        for (const grantType of ['client_credentials', 'password']) {
          try { await sas.request('job', null, {}, undefined, {grantType, access_token:'must-not-send'}); errors.push('accepted') }
          catch (e) { errors.push(e.message) }
        }
        return {bearer, stored, cookie, errors};
      } finally { localStorage.removeItem('accessToken') }
    })()`)
    expect(result.bearer).toEqual({ ok: true })
    expect(result.stored).toEqual({ ok: true })
    expect(result.cookie).toEqual({ ok: true })
    expect(result.errors).toEqual([
      'client_credentials is only supported in Node',
      'Unsupported OAuth grant type'
    ])
    expect(requests).toHaveLength(3)
    expect(requests.map((r) => r.authorization)).toEqual([
      'Bearer browser-explicit',
      'Bearer browser-stored',
      undefined
    ])
    expect(requests.every((r) => r.cookie === 'session=browser-cookie')).toBe(
      true
    )
  })
  it('preserves browser executeJob bearer precedence and cookies', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASJS'});
      localStorage.setItem('accessToken', 'browser-stored');
      try {
        await sas.executeJob({_program:'job'}, '/Public', {access_token:'browser-explicit'});
        await sas.executeJob({_program:'job'}, '/Public');
        localStorage.removeItem('accessToken');
        await sas.executeJob({_program:'job'}, '/Public');
        const errors = [];
        for (const grantType of ['client_credentials','password']) {
          try { await sas.executeJob({_program:'job'}, '/Public', {grantType,access_token:'must-not-send'}); errors.push('accepted') }
          catch (e) { errors.push(e.message) }
        }
        return errors;
      } finally { localStorage.removeItem('accessToken') }
    })()`)
    expect(result).toEqual([
      'client_credentials is only supported in Node',
      'Unsupported OAuth grant type'
    ])
    expect(requests).toHaveLength(3)
    expect(requests.map((r) => r.authorization)).toEqual([
      'Bearer browser-explicit',
      'Bearer browser-stored',
      undefined
    ])
    expect(requests.every((r) => r.cookie === 'session=browser-cookie')).toBe(
      true
    )
  })
  it('prewarms concurrently with the first cookie session creation', async () => {
    holdFirstSession = true
    await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', contextName:'ctx'});
      await sas.sasViyaApiClient.sessionManager.getSession();
    })()`)
    expect(overlapped).toBe(true)
  })
  it('prewarms and reuses a cookie session', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', contextName:'ctx'});
      const manager = sas.sasViyaApiClient.sessionManager;
      const first = await manager.getSession();
      for (let i=0; i<100 && manager.sessions.length===0; i++) await new Promise(r=>setTimeout(r,10));
      const warm = manager.sessions[0]?.id;
      const second = await manager.getSession();
      return {first:first.id,warm,second:second.id};
    })()`)
    expect(result.warm).toBeDefined()
    expect(result.second).toBe(result.warm)
    expect(result.first).not.toBe(result.second)
    expect(
      requests
        .filter((r) => r.url.startsWith('/compute/'))
        .every((r) => r.cookie === 'session=browser-cookie')
    ).toBe(true)
  })
  it('caches cookie folder listings using normalized paths', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', appLoc:'/Public'});
      const client = sas.sasViyaApiClient;
      return [await client.getJobsInFolder('app'), await client.getJobsInFolder('/Public/app')];
    })()`)
    expect(result).toEqual([[{ name: 'job' }], [{ name: 'job' }]])
    expect(requests.filter((r) => r.url.startsWith('/folders/'))).toHaveLength(
      2
    )
    expect(
      requests
        .filter((r) => r.url.startsWith('/folders/'))
        .every((r) => r.cookie === 'session=browser-cookie')
    ).toBe(true)
  })
  ;(process.env.SASJS_DEEP_EXECUTOR_BUNDLE ? it : it.skip)(
    'rejects client credentials at the deep web executor before browser traffic',
    async () => {
      const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA'});
      const executor = new SASjs.WebJobExecutor(location.origin, 'SASVIYA', '/SASJobExecution', sas.requestClient, sas.sasViyaApiClient);
      try {
        await executor.execute('job', null, {serverUrl:location.origin,serverType:'SASVIYA'}, undefined, {grantType:'client_credentials',client:'id',secret:'secret',access_token:'must-not-send'});
        return 'accepted';
      } catch (e) { return e.message }
    })()`)
      expect({ result, requests }).toEqual({
        result: 'client_credentials is only supported in Node',
        requests: []
      })
    }
  )
  it('preserves legacy context listing cookie and bearer auth without inferring a grant', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin,serverType:'SASVIYA'});
      const manager = sas.sasViyaApiClient.contextManager;
      const execute = async () => ({log:'SYSUSERID=browser-user'});
      return [await manager.getExecutableContexts(execute), await manager.getExecutableContexts(execute,{access_token:'browser-explicit'}), await manager.getExecutableContexts(execute,{grantType:'authorization_code',access_token:'browser-code'})];
    })()`)
    expect(result.map((contexts) => contexts[0].attributes.sysUserId)).toEqual(
      Array(3).fill('browser-user')
    )
    expect(requests.map((r) => r.authorization)).toEqual([
      undefined,
      'Bearer browser-explicit',
      'Bearer browser-code'
    ])
    expect(requests.every((r) => r.cookie === 'session=browser-cookie')).toBe(
      true
    )
  })
  it('rejects unsupported explicit grants at all context listing entry points without requests', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA'});
      const errors = [];
      for (const action of [() => sas.getExecutableContexts({grantType:'password',access_token:'must-not-send'}), () => sas.sasViyaApiClient.getExecutableContexts({grantType:'password',access_token:'must-not-send'}), () => sas.sasViyaApiClient.contextManager.getExecutableContexts(()=>{}, {grantType:'password',access_token:'must-not-send'})]) {
        try { await action(); errors.push('accepted') } catch (e) { errors.push(e.message) }
      }
      return errors;
    })()`)
    expect({ result, requests }).toEqual({
      result: Array(3).fill('Unsupported OAuth grant type'),
      requests: []
    })
  })
  it('rejects client credentials at both context listing entry points without requests', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA'});
      const auth = {grantType:'client_credentials', client:'synthetic', secret:'synthetic'};
      const errors = [];
      for (const action of [() => sas.getExecutableContexts(auth), () => sas.sasViyaApiClient.getExecutableContexts(auth)]) {
        try { await action(); errors.push('accepted') } catch (e) { errors.push(e.message) }
      }
      return errors;
    })()`)
    expect(result).toEqual([
      'client_credentials is only supported in Node',
      'client_credentials is only supported in Node'
    ])
    expect(requests).toEqual([])
  })
  it('does not let a bearer lookup consume the cookie cache', async () => {
    const result = await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', appLoc:'/Public'});
      const client = sas.sasViyaApiClient;
      await client.getJobsInFolder('app');
      return await client.getJobsInFolder('app', 'alice');
    })()`)
    expect(result).toEqual([{ name: 'job' }])
    expect(requests.filter((r) => r.url.startsWith('/folders/'))).toHaveLength(
      4
    )
  })
  it('does not cache an in-flight listing invalidated before its response', async () => {
    blockMembers = true
    const lookup = evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', appLoc:'/Public'});
      globalThis.compatClient = sas.sasViyaApiClient;
      return await compatClient.getJobsInFolder('app');
    })()`)
    for (let i = 0; i < 100 && !pendingMemberResponse; i++)
      await new Promise((r) => setTimeout(r, 10))
    expect(pendingMemberResponse).toBeDefined()
    await evaluate('compatClient.invalidateFolderCache()')
    pendingMemberResponse.end(JSON.stringify({ items: [{ name: 'stale' }] }))
    expect(await lookup).toEqual([{ name: 'job' }])
    expect(await evaluate('compatClient.getJobsInFolder("app")')).toEqual([
      { name: 'job' }
    ])
    expect(requests.filter((r) => r.url.startsWith('/folders/'))).toHaveLength(
      4
    )
  })
  it('invalidates the browser cookie cache on demand', async () => {
    await evaluate(`(async () => {
      const sas = new SASjs.default({serverUrl:location.origin, serverType:'SASVIYA', appLoc:'/Public'});
      const client = sas.sasViyaApiClient;
      await client.getJobsInFolder('app');
      client.invalidateFolderCache();
      await client.getJobsInFolder('app');
    })()`)
    expect(requests.filter((r) => r.url.startsWith('/folders/'))).toHaveLength(
      4
    )
  })
})
