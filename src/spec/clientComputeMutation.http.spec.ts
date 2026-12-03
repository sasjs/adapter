import * as http from 'http'
import { AddressInfo } from 'net'
import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

it.each(['client', 'secret', 'grant', 'server', 'same-server-reset'] as const)(
  'fails closed after %s changes while a session is being created',
  async (mutation) => {
    const calls: Array<{
      server: string
      method: string
      url: string
      authorization?: string
    }> = []
    const auth: any = {
      grantType: 'client_credentials',
      client: 'alice',
      secret: 'secret'
    }
    let client: RequestClient
    let otherOrigin = ''
    const other = http.createServer((req, res) => {
      calls.push({
        server: 'other',
        method: req.method!,
        url: req.url!,
        authorization: req.headers.authorization
      })
      req.resume()
      res.end('{}')
    })
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    const server = http.createServer((req, res) => {
      const url = req.url || ''
      calls.push({
        server: 'original',
        method: req.method!,
        url,
        authorization: req.headers.authorization
      })
      req.resume()
      res.setHeader('content-type', 'application/json')
      if (url === '/SASLogon/oauth/token')
        return res.end(
          JSON.stringify({ access_token: 'alice-token', expires_in: 10 })
        )
      if (url === '/compute/contexts/ctx/sessions') {
        if (mutation === 'client') auth.client = 'bob'
        if (mutation === 'secret') auth.secret = 'other'
        if (mutation === 'grant') auth.grantType = 'authorization_code'
        if (mutation === 'server') client.setConfig(otherOrigin)
        if (mutation === 'same-server-reset') client.setConfig(origin)
        return res.end(
          JSON.stringify({
            id: 's',
            state: 'idle',
            links: [{ rel: 'state', href: '/state' }]
          })
        )
      }
      if (url.endsWith('/jobs'))
        return res.end(JSON.stringify({ id: 'job', links: [] }))
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    client = new RequestClient(origin)
    const manager = new SessionManager(origin, 'ctx', client, 'ctx')
    try {
      await expect(
        executeOnComputeApi(
          client,
          manager,
          '/Public',
          'job',
          ['run;'],
          'ctx',
          auth,
          null,
          false,
          false,
          false
        )
      ).rejects.toThrow()
      expect(calls.filter((c) => c.server === 'other')).toEqual([])
      expect(
        calls.filter((c) => c.url === '/SASLogon/oauth/token')
      ).toHaveLength(1)
      expect(
        calls.filter((c) => c.url.endsWith('/jobs') || c.method === 'DELETE')
      ).toEqual([])
    } finally {
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve()))
        ),
        new Promise<void>((resolve, reject) =>
          other.close((e) => (e ? reject(e) : resolve()))
        )
      ])
    }
  }
)
