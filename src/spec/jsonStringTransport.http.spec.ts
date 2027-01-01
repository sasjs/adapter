import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'

describe('JSON string body transport', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ body }))
      })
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

  it.each(['node', 'fetch'])(
    'serializes non-JSON strings and preserves valid JSON for %s',
    async (adapter) => {
      const client = createHttpClient(baseUrl)
      const options = {
        adapter,
        headers: { 'Content-Type': 'application/json' }
      }
      const plain = await client.post('/data', 'hello', options)
      expect(plain.data.body).toBe('"hello"')
      const json = await client.post('/data', ' {"x": 1} ', options)
      expect(json.data.body).toBe('{"x": 1}')
    }
  )
})
