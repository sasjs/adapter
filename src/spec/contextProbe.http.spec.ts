import * as http from 'http'
import { AddressInfo } from 'net'
import SASjs from '../SASjs'

jest.unmock('axios')

describe('public compute context probes over HTTP', () => {
  it('rejects a malformed context listing instead of reporting an empty list', async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const sas = new SASjs({ serverUrl: base, serverType: 'SASVIYA' as any })
      await expect(
        sas.getContextAccessResults({ access_token: 'opaque' })
      ).rejects.toThrow()
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it.each([
    'denied',
    'challenge-then-unauthorized',
    'challenge-then-denied',
    'rotating-challenge',
    'invalid-csrf-then-denied',
    'server-error',
    'challenge-then-success',
    'job-denied',
    'no-userid',
    'log-only'
  ])('classifies %s without parsing error messages', async (scenario) => {
    const requests: string[] = []
    let attempts = 0
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.startsWith('/compute/contexts?')) {
        res.end(
          JSON.stringify({
            items: [{ id: 'c', name: 'probe', createdBy: 'user', version: 1 }]
          })
        )
      } else if (
        req.method === 'POST' &&
        req.url === '/compute/contexts/c/sessions'
      ) {
        attempts++
        if (scenario === 'denied') {
          res.writeHead(403)
          res.end(JSON.stringify({ message: 'denied' }))
        } else if (scenario === 'server-error') {
          res.writeHead(500)
          res.end(JSON.stringify({ message: 'secret-response' }))
        } else if (scenario === 'invalid-csrf-then-denied') {
          if (attempts === 1) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('invalid csrf token!')
          } else {
            res.writeHead(403)
            res.end('{}')
          }
        } else if (scenario === 'rotating-challenge') {
          if (attempts > 4) res.writeHead(500)
          else
            res.writeHead(403, {
              'x-csrf-header': 'x-csrf',
              'x-csrf': `challenge-${attempts}`
            })
          res.end(JSON.stringify({ message: 'secret-response' }))
        } else if (
          scenario.startsWith('challenge-then-') &&
          (scenario !== 'challenge-then-success' || attempts === 1)
        ) {
          if (attempts === 1)
            res.writeHead(403, {
              'x-csrf-header': 'x-csrf',
              'x-csrf': 'challenge'
            })
          else res.writeHead(scenario === 'challenge-then-denied' ? 403 : 401)
          res.end(JSON.stringify({ message: 'auth failure' }))
        } else {
          res.end(
            JSON.stringify({
              id: 's',
              state: 'idle',
              links: [{ rel: 'state', href: '/session-state' }],
              creationTimeStamp: new Date().toISOString(),
              attributes: { sessionInactiveTimeout: 900 }
            })
          )
        }
      } else if (
        req.method === 'POST' &&
        req.url === '/compute/sessions/s/jobs'
      ) {
        if (scenario === 'job-denied') {
          res.writeHead(403)
          return res.end('{}')
        }
        res.end(
          JSON.stringify({
            id: 'j',
            links: [{ rel: 'state', href: '/job-state' }]
          })
        )
      } else if (req.url?.startsWith('/job-state')) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('completed')
      } else if (req.url === '/compute/sessions/s/jobs/j') {
        res.end(
          JSON.stringify({
            id: 'j',
            links: [{ rel: 'log', href: '/job-log' }],
            logStatistics: { lineCount: 1 }
          })
        )
      } else if (req.url?.startsWith('/job-log/content')) {
        res.end(
          JSON.stringify({
            items: [
              {
                line:
                  scenario === 'no-userid'
                    ? 'ordinary log'
                    : 'SYSUSERID=service'
              }
            ]
          })
        )
      } else if (req.url === '/' && scenario === 'invalid-csrf-then-denied') {
        res.end('{}')
      } else if (req.method === 'DELETE') {
        res.end('{}')
      } else {
        res.writeHead(404)
        res.end('{}')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const sas = new SASjs({
        serverUrl: base,
        serverType: 'SASVIYA' as any,
        contextName: 'different'
      })
      const results = await (sas as any).getContextAccessResults({
        access_token: 'opaque'
      })
      expect(results).toHaveLength(1)
      if (scenario === 'log-only' && results[0].status === 'error')
        throw results[0].error
      expect(results[0]).toMatchObject({
        context: { id: 'c', name: 'probe' },
        status:
          scenario === 'denied'
            ? 'inaccessible'
            : scenario === 'log-only' || scenario === 'challenge-then-success'
              ? 'accessible'
              : 'error'
      })
      if (scenario === 'log-only' || scenario === 'challenge-then-success') {
        expect(results[0].context.attributes.sysUserId).toBe('service')
        expect(requests.some((r) => r.includes('_webout'))).toBe(false)
        expect(requests).toContain('DELETE /compute/sessions/s')
      }
      if (
        scenario.startsWith('challenge-then-') ||
        scenario === 'rotating-challenge' ||
        scenario === 'invalid-csrf-then-denied'
      )
        expect(attempts).toBe(2)
      if (scenario === 'denied' || scenario === 'server-error')
        expect(attempts).toBe(1)
      if (scenario === 'rotating-challenge' || scenario === 'server-error') {
        const serialized = JSON.stringify(results)
        expect(serialized).not.toContain('opaque')
        expect(serialized).not.toContain('secret-response')
        expect(serialized).not.toContain('challenge-')
        expect(results[0].error.message).toBe('Context probe failed.')
        expect(requests.some((request) => request.startsWith('DELETE '))).toBe(
          false
        )
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
})
