import { Readable } from 'node:stream'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'

describe('raw Node Readable request payloads', () => {
  it('passes the original stream unchanged to the node transport before dispatch', async () => {
    const stream = Readable.from([
      Buffer.from([0, 1, 255]),
      Buffer.from('hello')
    ])
    const client = createHttpClient('http://127.0.0.1')
    const response = await client.post('/upload', stream, {
      adapter: async (config) => ({
        status: 200,
        headers: {},
        config,
        data: config.data
      })
    })
    expect(response.data).toBe(stream)
    expect(response.config.headers?.['Content-Type']).toBeUndefined()
  })

  it('preserves the readable through mock readiness', async () => {
    const stream = Readable.from(['input'])
    const previousWindow = (globalThis as any).window
    const previousDocument = (globalThis as any).document
    let release!: () => void
    const promise = new Promise<void>((resolve) => (release = resolve))
    ;(globalThis as any).window = {}
    ;(globalThis as any).document = { baseURI: 'http://127.0.0.1/', cookie: '' }
    try {
      const client = createHttpClient('http://127.0.0.1', undefined, {
        promise,
        scope: new URL('http://127.0.0.1/')
      })
      const pending = client.post('/upload', stream, {
        adapter: async (config) => ({
          status: 200,
          headers: {},
          config,
          data: config.data
        })
      })
      release()
      expect((await pending).data).toBe(stream)
    } finally {
      ;(globalThis as any).window = previousWindow
      ;(globalThis as any).document = previousDocument
    }
  })

  it('honors explicit request transforms for a stream', async () => {
    const stream = Readable.from(['input'])
    const response = await createHttpClient('http://127.0.0.1').post(
      '/upload',
      stream,
      {
        transformRequest: [
          (data) => (data === stream ? 'transformed' : 'incorrect')
        ],
        adapter: async (config) => ({
          status: 200,
          headers: {},
          config,
          data: config.data
        })
      }
    )
    expect(response.data).toBe('transformed')
  })

  it('does not mistake an ordinary object with stream-like fields for a Node Readable', async () => {
    const fake = {
      _readableState: {},
      pipe() {},
      read() {},
      on() {},
      destroy() {}
    }
    const response = await createHttpClient('http://127.0.0.1').post(
      '/fake',
      fake,
      {
        adapter: async (config) => ({
          status: 200,
          headers: {},
          config,
          data: config.data
        })
      }
    )
    expect(response.data).toBe('{"_readableState":{}}')
  })

  it('uploads binary stream bytes unchanged over loopback HTTP', async () => {
    const expected = Buffer.from([0, 1, 2, 255, 128, 13, 10])
    let server: Server | undefined
    try {
      server = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => res.end(Buffer.concat(chunks)))
      })
      await new Promise<void>((resolve) =>
        server!.listen(0, '127.0.0.1', resolve)
      )
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const source = Readable.from([
        expected.subarray(0, 3),
        expected.subarray(3)
      ])
      const response = await createHttpClient(base).post('/upload', source, {
        responseType: 'arraybuffer'
      })
      expect(Buffer.from(response.data)).toEqual(expected)
    } finally {
      if (server)
        await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
  })
})
