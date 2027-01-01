import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'

describe('fetch blob responses', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"example":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('returns binary response data as a Blob', async () => {
    const result = await createHttpClient(baseUrl).get('/blob', {
      adapter: 'fetch',
      responseType: 'blob'
    })
    expect(result.data).toBeInstanceOf(Blob)
    expect(result.data.type).toBe('application/json')
    expect(await result.data.text()).toBe('{"example":true}')
  })
})
