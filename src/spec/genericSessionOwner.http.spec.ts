import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

it('never polls or deletes a newly created session with a changed arbitrary provider identity', async () => {
  const calls: Array<{ method: string; url: string; authorization?: string }> =
    []
  let token = 'alice'
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push({
      method: req.method!,
      url,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/compute/contexts/ctx/sessions') {
      token = 'bob'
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
      return res.end('idle')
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
    const manager = new SessionManager(
      origin,
      'ctx',
      new RequestClient(origin),
      'ctx'
    )
    await expect(
      manager.getSession('alice', async () => token)
    ).rejects.toThrow()
    expect(calls.filter((c) => c.url.startsWith('/state'))).toEqual([])
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/s',
        authorization: 'Bearer alice'
      }
    ])
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
})
