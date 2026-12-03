import * as http from 'http'
import { AddressInfo } from 'net'
import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

it('renews the bound client owner when session startup fails after token expiry', async () => {
  const calls: Array<{ method: string; url: string; authorization?: string }> =
    []
  let now = Date.now(),
    count = 0
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now)
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push({
      method: req.method!,
      url,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/SASLogon/oauth/token')
      return res.end(
        JSON.stringify({ access_token: `t${++count}`, expires_in: 10 })
      )
    if (url === '/compute/contexts/ctx/sessions') {
      now += 11000
      return res.end(
        JSON.stringify({
          id: 's',
          state: 'pending',
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    }
    if (url.startsWith('/state')) {
      res.setHeader('content-type', 'text/plain')
      now += 11000
      return res.end('failed')
    }
    if (req.method === 'DELETE') {
      res.statusCode = 204
      return res.end()
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const client = new RequestClient(origin)
    const manager = new SessionManager(origin, 'ctx', client, 'ctx')
    await expect(
      executeOnComputeApi(client, manager, '/Public', 'job', ['run;'], 'ctx', {
        grantType: 'client_credentials',
        client: 'id',
        secret: 'secret'
      })
    ).rejects.toThrow('Session did not become ready')
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/s',
        authorization: 'Bearer t3'
      }
    ])
  } finally {
    clock.mockRestore()
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
})
