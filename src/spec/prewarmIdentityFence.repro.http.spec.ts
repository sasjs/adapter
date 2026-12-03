import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

it('keeps overlapping prewarm cleanup on the creating bearer when the provider switches principal', async () => {
  const calls: Array<{ method: string; url: string; authorization?: string }> =
    []
  let sessionCount = 0
  let release!: () => void
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve
  })
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push({
      method: req.method!,
      url,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST' && url === '/compute/contexts/ctx/sessions') {
      const id = ++sessionCount
      const respond = () =>
        res.end(
          JSON.stringify({
            id: `s${id}`,
            state: id === 2 ? 'pending' : 'idle',
            links: [{ rel: 'state', href: '/session/state' }],
            creationTimeStamp: new Date().toISOString(),
            attributes: { sessionInactiveTimeout: 900 }
          })
        )
      if (id === 2) {
        release = respond
        notifyStarted()
        return
      }
      return respond()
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
    let current = 'alice'
    const provider = async () => current
    expect((await manager.getSession('alice', provider)).id).toBe('s1')
    await started
    current = 'bob'
    expect((await manager.getSession('bob', provider)).id).toBe('s3')
    release()
    for (let n = 0; n < 100 && !calls.some((c) => c.method === 'DELETE'); n++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/s2',
        authorization: 'Bearer alice'
      }
    ])
    expect(calls.filter((c) => c.url.startsWith('/session/state'))).toEqual([])
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
})
