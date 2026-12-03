import * as http from 'http'
import * as https from 'https'
import * as pem from 'pem'
import { CertificateError } from '../types/errors'
import { AuthManager } from '../auth/AuthManager'
import { AddressInfo } from 'net'
import { inspect } from 'util'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'
import { WebJobExecutor } from '../job-execution/WebJobExecutor'

jest.unmock('axios')
const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  )
const close = (server: http.Server) =>
  new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  )

describe('review regressions over real transport', () => {
  it('does not log secrets thrown by a refresh callback', async () => {
    const { getTokens } = await import('../auth/getTokens')
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {})
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          access_token: 'new-access',
          refresh_token: 'SECRET_CALLBACK_TOKEN'
        })
      )
    })
    const base = await listen(server)
    const jwt = (exp: number) =>
      `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`
    const now = Math.floor(Date.now() / 1000)
    try {
      const auth = {
        client: 'id',
        secret: 'secret',
        access_token: jwt(now - 1),
        refresh_token: jwt(now + 90000)
      }
      const result = await getTokens(
        new RequestClient(base),
        auth,
        ServerType.SasViya,
        (tokens) => {
          throw new Error(`persistence failed ${tokens.refresh_token}`)
        }
      )
      expect(result.refresh_token).toBe('SECRET_CALLBACK_TOKEN')
      expect(JSON.stringify(errors.mock.calls)).toContain('onTokensRefreshed')
      expect(inspect(errors.mock.calls, { depth: 10 })).not.toContain(
        'SECRET_CALLBACK_TOKEN'
      )
    } finally {
      errors.mockRestore()
      await close(server)
    }
  })
  it('completes Viya session check and login across same-origin 302s', async () => {
    let loggedIn = false
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      req.resume()
      if (req.url === '/identities/users/@currentUser') {
        if (!loggedIn) {
          res.writeHead(401)
          return res.end('unauthorized')
        }
        res.setHeader('content-type', 'application/json')
        return res.end('{"id":"user","name":"User"}')
      }
      if (req.url?.startsWith('/SASLogon/logout.do')) {
        res.writeHead(302, { location: '/signed-out' })
        return res.end()
      }
      if (req.url === '/signed-out') return res.end('signed out')
      if (req.url === '/SASLogon/login' && req.method === 'GET') {
        res.writeHead(302, { location: '/login-form' })
        return res.end()
      }
      if (req.url === '/login-form')
        return res.end(
          '<form action="/SASLogon/login"><input type="hidden" name="key" value="value"></form>'
        )
      if (req.url === '/SASLogon/login' && req.method === 'POST') {
        loggedIn = true
        res.writeHead(302, { location: '/logged-in' })
        return res.end()
      }
      if (req.url === '/logged-in') return res.end('signed in')
      res.writeHead(404)
      res.end()
    })
    const base = await listen(server)
    try {
      const manager = new AuthManager(
        base,
        ServerType.SasViya,
        new RequestClient(base),
        async () => {}
      )
      await expect(manager.logIn('user', 'password')).resolves.toMatchObject({
        isLoggedIn: true
      })
      expect(seen).toContain('GET /signed-out')
      expect(seen).toContain('GET /login-form')
      expect(seen).toContain('GET /logged-in')
    } finally {
      await close(server)
    }
  })
  it.each(['logout', 'form', 'post'])(
    'does not follow cross-origin %s auth redirects',
    async (stage) => {
      let hits = 0
      let loggedIn = false
      const attacker = http.createServer((req, res) => {
        hits++
        req.resume()
        res.end()
      })
      const other = await listen(attacker)
      const server = http.createServer((req, res) => {
        req.resume()
        if (req.url === '/identities/users/@currentUser') {
          res.writeHead(loggedIn ? 200 : 401)
          return res.end(loggedIn ? '{"id":"user"}' : 'unauthorized')
        }
        if (req.url?.startsWith('/SASLogon/logout.do')) {
          if (stage === 'logout') {
            res.writeHead(302, { location: `${other}/steal` })
            return res.end()
          }
          return res.end('ok')
        }
        if (req.url === '/SASLogon/login' && req.method === 'GET') {
          if (stage === 'form') {
            res.writeHead(302, { location: `${other}/steal` })
            return res.end()
          }
          return res.end('<form action="/SASLogon/login"></form>')
        }
        if (req.url === '/SASLogon/login' && req.method === 'POST') {
          loggedIn = true
          res.writeHead(307, { location: `${other}/steal` })
          return res.end()
        }
        res.writeHead(404)
        res.end()
      })
      const base = await listen(server)
      try {
        const manager = new AuthManager(
          base,
          ServerType.SasViya,
          new RequestClient(base),
          async () => {}
        )
        await expect(manager.logIn('user', 'password')).rejects.toBeDefined()
        expect(hits).toBe(0)
      } finally {
        await close(server)
        await close(attacker)
      }
    }
  )
  it('maps a real untrusted TLS leaf to CertificateError', async () => {
    const createCertificate = (options: pem.CertificateCreationOptions) =>
      new Promise<pem.CertificateCreationResult>((resolve, reject) => {
        pem.createCertificate(options, (error, result) => {
          if (error) reject(error)
          else resolve(result)
        })
      })
    const ca = await createCertificate({
      days: 1,
      selfSigned: true,
      commonName: 'Test CA'
    })
    const keys = await createCertificate({
      days: 1,
      commonName: 'localhost',
      serviceKey: ca.clientKey,
      serviceCertificate: ca.certificate,
      serial: 1
    })
    const server = https.createServer(
      { key: keys.clientKey, cert: keys.certificate },
      (_req, res) => res.end('{}')
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
      await expect(
        new RequestClient(base).get('/', 'token')
      ).rejects.toBeInstanceOf(CertificateError)
    } finally {
      await close(server)
    }
  })
  it.each(['static', 'provider'])(
    'refuses foreign debug iframe links with %s token',
    async (mode) => {
      let hits = 0
      const attacker = http.createServer((_req, res) => {
        hits++
        res.end('{"ok":true}')
      })
      const victim = http.createServer((_req, res) => res.end('{}'))
      const other = await listen(attacker)
      const base = await listen(victim)
      try {
        const { parseSasViyaDebugResponse } =
          await import('../utils/parseViyaDebugResponse')
        const html = `<iframe style="width: 99%; height: 500px" src="${other}/steal"></iframe>`
        await expect(
          parseSasViyaDebugResponse(
            html,
            new RequestClient(base),
            base,
            'token',
            mode === 'provider' ? async () => 'token' : undefined
          )
        ).rejects.toThrow(/Unsafe/)
        expect(hits).toBe(0)
      } finally {
        await close(victim)
        await close(attacker)
      }
    }
  )
  it('renews the Viya token for debug iframe webout', async () => {
    let minted = 0
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      req.resume()
      if (req.url === '/SASLogon/oauth/token') {
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({ access_token: `token-${++minted}` }))
      }
      seen.push(`${req.url?.split('?')[0]} ${req.headers.authorization}`)
      if (req.url?.startsWith('/jobs/')) {
        res.setHeader('content-type', 'text/html')
        return res.end(
          '<iframe style="width: 99%; height: 500px" src="/webout"></iframe>'
        )
      }
      if (
        req.url === '/webout' &&
        req.headers.authorization === 'Bearer token-3'
      )
        return res.end('{"ok":true}')
      res.writeHead(401)
      res.end('unauthorized')
    })
    const base = await listen(server)
    try {
      const client = new RequestClient(base)
      const executor = new WebJobExecutor(
        base,
        ServerType.SasViya,
        '/jobs',
        client,
        { getJobsInFolder: async () => [] } as any
      )
      await expect(
        executor.execute(
          'folder/job',
          null,
          { serverType: ServerType.SasViya, serverUrl: base, debug: true },
          undefined,
          { grantType: 'client_credentials', client: 'id', secret: 'secret' }
        )
      ).resolves.toEqual({ ok: true })
      expect(seen).toEqual(['/jobs/ Bearer token-2', '/webout Bearer token-3'])
    } finally {
      await close(server)
    }
  })
})
