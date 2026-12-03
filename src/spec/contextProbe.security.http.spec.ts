import * as http from 'http'
import { AddressInfo } from 'net'
import { inspect } from 'util'
import SASjs from '../SASjs'

jest.unmock('axios')

describe('context probe security over HTTP', () => {
  it.each([
    'duplicate',
    'empty-user',
    'unknown-state',
    'failed-log',
    'log-injection',
    'bad-session-state',
    'bad-polled-session-state',
    'query-log',
    'foreign-query-log',
    'http-error',
    'expiry',
    'malformed-session',
    'job-url',
    'poll-error',
    'listing-error',
    'verbose-failed',
    'verbose-color-failed',
    'valid-punct-id',
    'verbose-http-error',
    'dot-context',
    'dot-session',
    'dot-job'
  ])('%s', async (scenario) => {
    const requests: Array<{ method?: string; url?: string; auth?: string }> = []
    let token = 0
    let session = 0
    let polls = 0
    let clock = Date.now()
    const now = jest.spyOn(Date, 'now').mockImplementation(() => clock)
    const info = jest.spyOn(console, 'info').mockImplementation(() => {})
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    const server = http.createServer((req, res) => {
      const path = req.url || ''
      requests.push({
        method: req.method,
        url: path,
        auth: req.headers.authorization
      })
      res.setHeader('Content-Type', 'application/json')
      if (path === '/SASLogon/oauth/token')
        return res.end(
          JSON.stringify({
            access_token: `token-${++token}`,
            expires_in: 600,
            token_type: 'bearer'
          })
        )
      if (path.startsWith('/compute/contexts?')) {
        if (scenario === 'listing-error') {
          res.writeHead(500)
          return res.end(JSON.stringify({ message: 'HTTP_SECRET_MARKER' }))
        }
        return res.end(
          JSON.stringify({
            items:
              scenario === 'duplicate'
                ? [
                    { id: 'c1', name: 'same' },
                    { id: 'c2', name: 'same' }
                  ]
                : [
                    {
                      id:
                        scenario === 'dot-context'
                          ? '..'
                          : scenario === 'valid-punct-id'
                            ? 'context+@=é'
                            : 'c1',
                      name:
                        scenario === 'log-injection'
                          ? 'probe\nFORGED_LOG_MARKER'
                          : 'probe'
                    }
                  ]
          })
        )
      }
      if (
        req.method === 'POST' &&
        /^\/compute\/contexts\/[^/]+\/sessions$/.test(path)
      ) {
        const id = scenario === 'dot-session' ? '..' : `s${++session}`
        return res.end(
          JSON.stringify(
            scenario === 'malformed-session' || scenario === 'dot-session'
              ? { id, state: 'idle' }
              : {
                  id,
                  state:
                    scenario === 'bad-session-state'
                      ? 'failed'
                      : scenario === 'bad-polled-session-state'
                        ? 'pending'
                        : 'idle',
                  links: [{ rel: 'state', href: '/session-state' }],
                  creationTimeStamp: new Date().toISOString(),
                  attributes: { sessionInactiveTimeout: 900 }
                }
          )
        )
      }
      if (
        req.method === 'POST' &&
        /^\/compute\/sessions\/s\d+\/jobs$/.test(path)
      ) {
        if (scenario === 'http-error' || scenario === 'verbose-http-error') {
          res.writeHead(403)
          return res.end(JSON.stringify({ message: 'HTTP_SECRET_MARKER' }))
        }
        return res.end(
          JSON.stringify({
            id: scenario === 'dot-job' ? '..' : 'j',
            links: [
              { rel: 'self', href: '/job?secret=URL_SECRET_MARKER' },
              {
                rel: 'state',
                href:
                  scenario === 'job-url' ||
                  scenario === 'poll-error' ||
                  scenario === 'verbose-failed' ||
                  scenario === 'verbose-color-failed'
                    ? '/job-state?secret=URL_SECRET_MARKER'
                    : '/job-state'
              }
            ]
          })
        )
      }
      if (path.startsWith('/session-state')) {
        res.setHeader('Content-Type', 'text/plain')
        return res.end('failed')
      }
      if (path.startsWith('/job-state')) {
        if (scenario === 'poll-error' && polls++ === 0) {
          res.writeHead(500)
          return res.end('HTTP_SECRET_MARKER')
        }
        res.setHeader('Content-Type', 'text/plain')
        return res.end(
          scenario === 'failed-log' ||
            scenario === 'log-injection' ||
            scenario === 'verbose-failed' ||
            scenario === 'verbose-color-failed'
            ? 'failed'
            : scenario === 'unknown-state'
              ? 'bogus'
              : 'completed'
        )
      }
      if (/^\/compute\/sessions\/s\d+\/jobs\/j$/.test(path))
        return res.end(
          JSON.stringify({
            id: scenario === 'dot-job' ? '..' : 'j',
            links: [
              {
                rel: 'log',
                href:
                  scenario === 'query-log'
                    ? '/job-log/?download=1'
                    : scenario === 'foreign-query-log'
                      ? 'http://127.0.0.1:1/job-log?download=1'
                      : '/job-log'
              }
            ],
            logStatistics: { lineCount: 1 }
          })
        )
      if (path.startsWith('/job-log/content')) {
        if (scenario === 'expiry') clock += 541000
        return res.end(
          JSON.stringify({
            items: [
              {
                line:
                  scenario === 'empty-user'
                    ? 'SYSUSERID=   '
                    : scenario === 'failed-log' ||
                        scenario === 'verbose-failed' ||
                        scenario === 'verbose-color-failed'
                      ? 'LOG_SECRET_MARKER'
                      : 'SYSUSERID=service'
              }
            ]
          })
        )
      }
      if (
        scenario === 'dot-context' &&
        req.method === 'POST' &&
        path === '/compute/sessions'
      ) {
        res.writeHead(403)
        return res.end('{}')
      }
      if (req.method === 'DELETE') return res.end('{}')
      res.writeHead(404)
      return res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const sas = new SASjs({
        serverUrl: base,
        serverType: 'SASVIYA' as any,
        contextName: 'different'
      })
      if (scenario.startsWith('verbose-'))
        sas.setVerboseMode(
          scenario === 'verbose-color-failed' ? true : 'bleached'
        )
      const auth =
        scenario === 'expiry'
          ? {
              grantType: 'client_credentials' as const,
              client: 'id',
              secret: 'secret'
            }
          : { access_token: 'TOKEN_SECRET_MARKER' }
      if (scenario === 'listing-error') {
        let caught: unknown
        try {
          await sas.getContextAccessResults(auth)
        } catch (e) {
          caught = e
        }
        expect(caught).toBeDefined()
        expect(inspect(caught, { depth: 10 })).not.toMatch(
          /TOKEN_SECRET_MARKER|HTTP_SECRET_MARKER/
        )
        return
      }
      const results = await sas.getContextAccessResults(auth)
      if (scenario === 'duplicate') {
        expect(results.map((r) => [r.context.id, r.status])).toEqual([
          ['c1', 'accessible'],
          ['c2', 'accessible']
        ])
        expect(
          requests.some(
            (r) =>
              r.method === 'POST' && r.url === '/compute/contexts/c2/sessions'
          )
        ).toBe(true)
      } else if (
        scenario === 'valid-punct-id' ||
        scenario === 'query-log' ||
        scenario === 'expiry' ||
        scenario === 'job-url' ||
        scenario === 'poll-error'
      ) {
        expect(results[0].status).toBe('accessible')
      } else {
        expect(results[0].status).toBe('error')
      }
      if (scenario === 'query-log')
        expect(
          requests.some(
            (r) => r.url === '/job-log/content?download=1&start=0&limit=1'
          )
        ).toBe(true)
      if (scenario === 'query-log' || scenario === 'foreign-query-log')
        expect(requests).toContainEqual(
          expect.objectContaining({
            method: 'DELETE',
            url: '/compute/sessions/s1'
          })
        )
      if (
        scenario === 'bad-session-state' ||
        scenario === 'bad-polled-session-state'
      ) {
        expect(
          requests.some(
            (r) => r.method === 'POST' && /\/jobs$/.test(r.url || '')
          )
        ).toBe(false)
        expect(requests).toContainEqual(
          expect.objectContaining({
            method: 'DELETE',
            url: '/compute/sessions/s1'
          })
        )
      }
      if (scenario === 'log-injection') {
        expect(inspect(info.mock.calls, { depth: 10 })).not.toContain(
          'FORGED_LOG_MARKER'
        )
        expect(requests).toContainEqual(
          expect.objectContaining({
            method: 'DELETE',
            url: '/compute/sessions/s1'
          })
        )
      }
      if (scenario === 'http-error' || scenario === 'failed-log') {
        const output =
          inspect(results, { depth: 10 }) +
          inspect(info.mock.calls, { depth: 10 }) +
          inspect(error.mock.calls, { depth: 10 })
        expect(output).not.toMatch(
          /TOKEN_SECRET_MARKER|HTTP_SECRET_MARKER|LOG_SECRET_MARKER/
        )
      }
      if (
        scenario === 'job-url' ||
        scenario === 'poll-error' ||
        scenario === 'verbose-failed' ||
        scenario === 'verbose-color-failed'
      )
        expect(
          inspect(info.mock.calls, { depth: 10 }) +
            inspect(error.mock.calls, { depth: 10 })
        ).not.toMatch(
          /URL_SECRET_MARKER|HTTP_SECRET_MARKER|TOKEN_SECRET_MARKER/
        )
      if (scenario.startsWith('verbose-')) {
        const output =
          inspect(info.mock.calls, { depth: 10 }) +
          inspect(error.mock.calls, { depth: 10 })
        expect(output).not.toMatch(
          /URL_SECRET_MARKER|HTTP_SECRET_MARKER|LOG_SECRET_MARKER|TOKEN_SECRET_MARKER/
        )
        expect(output).toMatch(/HTTP/)
      }
      if (scenario === 'valid-punct-id')
        expect(
          requests.some(
            (r) => r.url === '/compute/contexts/context%2B%40%3D%C3%A9/sessions'
          )
        ).toBe(true)
      if (scenario.startsWith('dot-')) {
        expect(
          requests.some(
            (r) =>
              r.url === '/compute/sessions' ||
              r.url === '/compute/' ||
              r.url === '/compute/sessions/s1/'
          )
        ).toBe(false)
      }
      if (scenario === 'expiry')
        expect(requests.find((r) => r.method === 'DELETE')?.auth).toBe(
          // Listing and Compute execution use separate operation-bound scopes;
          // log expiry requires another token for the final DELETE.
          'Bearer token-3'
        )
      if (scenario === 'malformed-session')
        expect(requests).toContainEqual(
          expect.objectContaining({
            method: 'DELETE',
            url: '/compute/sessions/s1'
          })
        )
    } finally {
      now.mockRestore()
      info.mockRestore()
      error.mockRestore()
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
})
