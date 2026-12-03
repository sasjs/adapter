import * as http from 'http'
import { AddressInfo } from 'net'
import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

type Call = { method: string; url: string; authorization?: string }

it('does not prewarm client-grant sessions and renews the execution owner for cleanup', async () => {
  const calls: Call[] = []
  let now = Date.now()
  let minted = 0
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
        JSON.stringify({ access_token: `t${++minted}`, expires_in: 10 })
      )
    if (url === '/compute/contexts/ctx/sessions' && req.method === 'POST')
      return res.end(
        JSON.stringify({
          id: 's',
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    if (url === '/compute/sessions/s/jobs')
      return res.end(
        JSON.stringify({
          id: 'job',
          links: [{ rel: 'state', href: '/job/state' }]
        })
      )
    if (url.startsWith('/job/state')) {
      res.setHeader('content-type', 'text/plain')
      return res.end('completed')
    }
    if (url === '/compute/sessions/s/jobs/job') {
      now += 11000
      return res.end(JSON.stringify({ id: 'job', links: [] }))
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
    await executeOnComputeApi(
      client,
      manager,
      '/Public',
      'job',
      ['run;'],
      'ctx',
      { grantType: 'client_credentials', client: 'id', secret: 'secret' }
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(
      calls.filter(
        (c) => c.method === 'POST' && c.url === '/compute/contexts/ctx/sessions'
      )
    ).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/s',
        authorization: 'Bearer t2'
      }
    ])
  } finally {
    clock.mockRestore()
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
})
