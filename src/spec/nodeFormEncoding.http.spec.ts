import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { RequestClient } from '../request/RequestClient'
import { createHttpClient } from '../utils/createHttpClient'

describe('object request encoding over HTTP', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            contentType: req.headers['content-type'],
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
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

  // Captured from Axios 1.23.0's Node HTTP adapter, not the new serializer.
  it.each(['node', 'fetch'])(
    'matches Axios form serialization via %s',
    async (transport) => {
      const body = {
        name: 'A + / ~!',
        count: 2,
        flags: [true, false, null],
        nested: { tags: ['x', 'y'], rows: [{ x: 1 }, { x: 2 }] },
        'details{}': { a: 1 },
        skip: null
      }
      const contentType = 'application/x-www-form-urlencoded; charset=UTF-8'
      const response = await createHttpClient(baseUrl).post('/echo', body, {
        adapter: transport === 'fetch' ? 'fetch' : undefined,
        headers: { 'content-type': contentType }
      })
      expect(response.data).toEqual({
        contentType,
        body:
          'name=A+%2B+%2F+%7E%21&count=2&flags%5B%5D=true&flags%5B%5D=false' +
          '&nested%5Btags%5D%5B0%5D=x&nested%5Btags%5D%5B1%5D=y' +
          '&nested%5Brows%5D%5B0%5D%5Bx%5D=1&nested%5Brows%5D%5B1%5D%5Bx%5D=2' +
          '&details%7B%7D=%7B%22a%22%3A1%7D'
      })
    }
  )

  it.each(['node', 'fetch'])(
    'matches Axios vendor JSON serialization via %s',
    async (transport) => {
      const body = { name: 'hello', nested: { values: [1, null, { x: true }] } }
      const contentType = 'application/vnd.example+json; charset=utf-8'
      const response = await createHttpClient(baseUrl).post('/echo', body, {
        adapter: transport === 'fetch' ? 'fetch' : undefined,
        headers: { 'Content-Type': contentType }
      })
      expect(response.data).toEqual({
        contentType,
        body: '{"name":"hello","nested":{"values":[1,null,{"x":true}]}}'
      })
    }
  )

  it.each(['node', 'fetch'])(
    'matches Axios form serialization for dates and buffers via %s',
    async (transport) => {
      const body = {
        date: new Date('2020-01-02T00:00:00.000Z'),
        bytes: Buffer.from('hi'),
        nested: { bytes: Buffer.from('hi') },
        array: [Buffer.from('ok')],
        missing: undefined
      }
      const response = await createHttpClient(baseUrl).post('/echo', body, {
        adapter: transport === 'fetch' ? 'fetch' : undefined,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      })
      expect(response.data.body).toBe(
        'date=2020-01-02T00%3A00%3A00.000Z&bytes=aGk%3D&bytes=aGk%3D&array%5B%5D=ok'
      )
    }
  )

  it('encodes through the public RequestClient post and header override', async () => {
    const client = new RequestClient(baseUrl)
    const payload = { tags: ['one', 'two'], nested: { value: 3 } }
    const form = await client.post<{ body: string; contentType: string }>(
      '/echo',
      payload,
      undefined,
      'application/x-www-form-urlencoded',
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    )
    expect(form.result).toEqual({
      contentType: 'application/x-www-form-urlencoded',
      body: 'tags%5B%5D=one&tags%5B%5D=two&nested%5Bvalue%5D=3'
    })
    const json = await client.put<{ body: string; contentType: string }>(
      '/echo',
      payload,
      undefined,
      { 'content-type': 'application/vnd.example+json' }
    )
    expect(json.result).toEqual({
      contentType: 'application/vnd.example+json',
      body: '{"tags":["one","two"],"nested":{"value":3}}'
    })
  })

  it.each([
    'application/x-www-form-urlencoded',
    'application/vnd.example+json'
  ])(
    'snapshots an object with %s before mock readiness',
    async (contentType) => {
      const previousWindow = (globalThis as any).window
      const previousDocument = (globalThis as any).document
      let release!: () => void
      const promise = new Promise<void>((resolve) => (release = resolve))
      ;(globalThis as any).window = {}
      ;(globalThis as any).document = { baseURI: `${baseUrl}/`, cookie: '' }
      try {
        const client = createHttpClient(baseUrl, undefined, {
          promise,
          scope: new URL(`${baseUrl}/`)
        })
        const payload = { nested: { value: 'before' }, tags: ['a', 'b'] }
        const pending = client.post('/echo', payload, {
          adapter: 'fetch',
          headers: { 'Content-Type': contentType }
        })
        payload.nested.value = 'after'
        payload.tags.push('c')
        release()
        const response = await pending
        expect(response.data.body).toBe(
          contentType === 'application/x-www-form-urlencoded'
            ? 'nested%5Bvalue%5D=before&tags%5B%5D=a&tags%5B%5D=b'
            : '{"nested":{"value":"before"},"tags":["a","b"]}'
        )
      } finally {
        ;(globalThis as any).window = previousWindow
        ;(globalThis as any).document = previousDocument
      }
    }
  )
})
