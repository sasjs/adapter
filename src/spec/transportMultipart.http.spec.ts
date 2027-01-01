import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createNodeFormData } from '../platform'
import { RequestClient } from '../request/RequestClient'

describe('Node multipart transport', () => {
  let server: Server
  let baseUrl: string
  const received: { contentType: string; body: string }[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        received.push({
          contentType: String(req.headers['content-type'] || ''),
          body: Buffer.concat(chunks).toString('utf8')
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('includes the actual boundary when the caller sets multipart content type', async () => {
    const form = createNodeFormData()
    form.append('field', 'test value')
    await new RequestClient(baseUrl).post(
      '/upload',
      form,
      undefined,
      'multipart/form-data'
    )
    expect(received).toHaveLength(1)
    const boundary = received[0].contentType.match(/boundary=([^;\s]+)/)?.[1]
    expect(boundary).toBeTruthy()
    expect(received[0].body).toContain(`--${boundary}`)
    expect(received[0].body).toContain('test value')
  })
})
