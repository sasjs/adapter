import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'

describe('fetch response timeout', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('first')
      setTimeout(() => res.end('second'), 300)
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

  it('enforces the timeout while consuming the response body', async () => {
    const client = createHttpClient(baseUrl)
    await expect(
      client.get('/slow', { adapter: 'fetch', timeout: 60 })
    ).rejects.toMatchObject({
      code: 'ECONNABORTED'
    })
  })
})
