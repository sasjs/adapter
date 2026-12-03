import * as http from 'http'
import { AddressInfo } from 'net'
import { doPoll, JobState } from '../api/viya/pollJobState'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

it.each(['idle', 'failed'] as const)(
  'rechecks a 304 without a validator and handles the actual %s state',
  async (sessionState) => {
    const calls: Array<{
      method?: string
      url?: string
      etag?: string
      auth?: string
    }> = []
    const server = http.createServer((req, res) => {
      calls.push({
        method: req.method,
        url: req.url,
        etag: req.headers['if-none-match'],
        auth: req.headers.authorization
      })
      req.resume()
      if (
        req.url === '/session/state' &&
        req.headers['if-none-match'] === '"ready"'
      ) {
        res.statusCode = 304
        return res.end()
      }
      if (req.url === '/session/state') {
        res.setHeader('Content-Type', 'text/plain')
        return res.end(sessionState)
      }
      if (req.url?.startsWith('/job/state')) {
        res.setHeader('Content-Type', 'text/plain')
        return res.end('completed')
      }
      res.statusCode = 204
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const client = new RequestClient(origin)
      const manager = new SessionManager(origin, 'ctx', client)
      const operation = doPoll(
        client,
        {
          id: 'job',
          links: [
            { rel: 'state', href: '/job/state' },
            { rel: 'self', href: '/job' }
          ]
        } as any,
        JobState.Running,
        false,
        10,
        { maxPollCount: 10, pollInterval: 1 },
        { access_token: 'owner' },
        false,
        undefined,
        {
          session: {
            id: 's',
            stateUrl: '/session/state',
            etag: '"ready"'
          } as any,
          sessionManager: manager
        }
      )
      if (sessionState === 'idle')
        expect((await operation).state).toBe(JobState.Completed)
      else await expect(operation).rejects.toThrow("Session state is 'failed'")
      expect(calls.map((c) => [c.method, c.url, c.etag, c.auth])).toEqual([
        ['GET', '/session/state', '"ready"', 'Bearer owner'],
        ['GET', '/session/state', undefined, 'Bearer owner'],
        sessionState === 'idle'
          ? [
              'GET',
              '/job/state?_action=wait&wait=300',
              undefined,
              'Bearer owner'
            ]
          : ['DELETE', '/compute/sessions/s', undefined, 'Bearer owner']
      ])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  }
)
