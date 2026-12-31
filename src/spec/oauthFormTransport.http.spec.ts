import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

describe('Viya authorization code transport', () => {
  let server: Server
  let client: SASViyaApiClient
  const seen: { contentType: string; body: string }[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const contentType = String(req.headers['content-type'] || '')
        seen.push({ contentType, body })
        if (!contentType.startsWith('application/x-www-form-urlencoded')) {
          res.writeHead(415).end('unsupported type')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'fixture-token' }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    client = new SASViyaApiClient(
      base,
      '/Public',
      'context',
      new RequestClient(base)
    )
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('sends a form-encoded authorization-code exchange', async () => {
    const result = await client.getAccessToken('client', 'secret', 'code + 1')
    expect(result.access_token).toBe('fixture-token')
    expect(seen).toHaveLength(1)
    expect(seen[0].contentType).toMatch(/^application\/x-www-form-urlencoded/)
    expect(new URLSearchParams(seen[0].body).get('code')).toBe('code + 1')
  })
})
