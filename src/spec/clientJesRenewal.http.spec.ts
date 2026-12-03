jest.unmock('axios')
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'

test('JES renews before each request as tokens expire', async () => {
  let clock = 100000
  let minted = 0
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
    if (url.startsWith('/folders/folders/@item'))
      return res.end(JSON.stringify({ id: 'f', memberCount: 1 }))
    if (url.startsWith('/folders/folders/f/members'))
      return res.end(
        JSON.stringify({
          items: [
            {
              name: 'job',
              links: [{ rel: 'getResource', href: '/definition' }]
            }
          ]
        })
      )
    if (url === '/definition') return res.end('{}')
    if (url.startsWith('/jobExecution/jobs?_action'))
      return res.end(
        JSON.stringify({
          id: 'j',
          state: 'completed',
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    if (url.startsWith('/state?')) {
      res.setHeader('Content-Type', 'text/plain')
      return res.end('completed')
    }
    if (url === '/jobExecution/jobs/j')
      return res.end(JSON.stringify({ results: {}, links: [] }))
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
    await api.executeJob('job', 'ctx', false, null, {
      grantType: 'client_credentials',
      client: 'app',
      secret: 'secret'
    })
    expect(seen.length).toBeGreaterThanOrEqual(5)
    expect(seen).toEqual(seen.map((_, i) => `Bearer token${i + 1}`))
  } finally {
    now.mockRestore()
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  }
})
