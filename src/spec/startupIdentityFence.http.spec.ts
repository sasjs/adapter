import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'
import { AuthConfig } from '../auth/AuthConfig'

jest.unmock('axios')

it('rejects a changed provider after the last startup poll and cleans up as creator', async () => {
  let current = 'alice'
  const calls: string[] = []
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    req.resume()
    if (req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(
        JSON.stringify({
          id: 's',
          state: 'pending',
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    }
    if (req.url?.startsWith('/state')) {
      current = 'bob'
      res.setHeader('Content-Type', 'text/plain')
      return res.end('idle')
    }
    res.statusCode = 204
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const manager = new SessionManager(
      origin,
      'ctx',
      new RequestClient(origin),
      'ctx'
    )
    await expect(
      manager.getSession('alice', async () => current)
    ).rejects.toThrow('Token changed while creating session')
    expect(calls).toEqual([
      'POST /compute/contexts/ctx/sessions Bearer alice',
      'GET /state?wait=30 Bearer alice',
      'DELETE /compute/sessions/s Bearer alice'
    ])
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  }
})

it.each(['renew', 'change'] as const)(
  'checks client grant identity after the final startup response (%s)',
  async (mode) => {
    let now = Date.now()
    let tokenCount = 0
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now)
    const auth: AuthConfig = {
      grantType: 'client_credentials',
      client: 'alice',
      secret: 'secret'
    }
    const calls: string[] = []
    const server = http.createServer((req, res) => {
      calls.push(`${req.method} ${req.url} ${req.headers.authorization}`)
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/SASLogon/oauth/token')
        return res.end(
          JSON.stringify({
            access_token: `token-${++tokenCount}`,
            expires_in: 10
          })
        )
      if (req.method === 'POST')
        return res.end(
          JSON.stringify({
            id: 's',
            state: 'pending',
            links: [{ rel: 'state', href: '/state' }]
          })
        )
      if (req.url?.startsWith('/state')) {
        if (mode === 'change') auth.client = 'bob'
        else now += 11000
        res.setHeader('Content-Type', 'text/plain')
        return res.end('idle')
      }
      res.statusCode = 204
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const client = new RequestClient(origin)
      const manager = new SessionManager(origin, 'ctx', client, 'ctx')
      const operation = manager.getClientGrantSession(undefined, auth, client)
      if (mode === 'change') {
        await expect(operation).rejects.toThrow(
          'Compute operation credentials changed'
        )
        expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual([])
      } else {
        expect((await operation).id).toBe('s')
        expect(tokenCount).toBe(2)
        expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual([])
      }
    } finally {
      clock.mockRestore()
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  }
)
