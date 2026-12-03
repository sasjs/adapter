jest.unmock('axios')
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'

test('Compute execution renews while creating a session and submitting a job', async () => {
  let clock = 100000
  let minted = 0
  let sessions = 0
  const seen: string[] = []
  const server: Server = createServer((req, res) => {
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    const url = req.url!
    if (url === '/SASLogon/oauth/token')
      return res.end(
        JSON.stringify({ access_token: `token${++minted}`, expires_in: 1 })
      )
    seen.push(req.headers.authorization || '')
    clock += 1001
    if (url.startsWith('/compute/contexts?'))
      return res.end(JSON.stringify({ items: [{ id: 'ctx', name: 'ctx' }] }))
    if (url === '/compute/contexts/ctx/sessions')
      return res.end(
        JSON.stringify({
          id: `s${++sessions}`,
          state: 'idle',
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 300 },
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    if (url.startsWith('/compute/sessions/') && url.endsWith('/jobs'))
      return res.end(JSON.stringify({ id: 'job', links: [] }))
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const now = jest.spyOn(Date, 'now').mockImplementation(() => clock)
  try {
    const api = new SASViyaApiClient(
      base,
      '/Public',
      'ctx',
      new RequestClient(base)
    )
    const session = await api.executeScript(
      'job',
      ['run;'],
      'ctx',
      { grantType: 'client_credentials', client: 'app', secret: 'secret' },
      null,
      false,
      false,
      false
    )
    expect(session.id).toMatch(/^s/)
    expect(seen.length).toBeGreaterThanOrEqual(3)
    expect(seen.every((s) => s.startsWith('Bearer token'))).toBe(true)
    expect(new Set(seen).size).toBeGreaterThan(1)
  } finally {
    now.mockRestore()
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  }
})
