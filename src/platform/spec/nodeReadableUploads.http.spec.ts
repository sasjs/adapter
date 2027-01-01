import * as http from 'node:http'
import { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { nodeHttpRequest } from '..'

describe('Node HTTP readable uploads', () => {
  let server: http.Server
  let url: string
  let handler: http.RequestListener
  beforeAll(async () => {
    server = http.createServer((req, res) => handler(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it.each([301, 302, 303])(
    'stops an interrupted raw upload on %i method change',
    async (status) => {
      const source = new Readable({ read() {} })
      handler = (req, res) => {
        if (req.url === '/')
          req.once('data', () =>
            res.writeHead(status, { location: '/target' }).end()
          )
        else {
          expect(req.method).toBe('GET')
          res.end('ok')
        }
      }
      source.push('partial')
      expect(
        (
          await nodeHttpRequest(`${url}/`, {
            method: 'POST',
            data: source,
            timeout: 1000
          })
        ).status
      ).toBe(200)
      expect(source.destroyed).toBe(true)
    }
  )

  it('cancels while collecting an early redirect replay', async () => {
    const source = new Readable({ read() {} })
    const controller = new AbortController()
    handler = (req, res) =>
      req.once('data', () => {
        res.writeHead(307, { location: '/target' }).end()
        setTimeout(() => controller.abort(), 30)
      })
    source.push('partial')
    await expect(
      nodeHttpRequest(`${url}/`, {
        method: 'POST',
        data: source,
        signal: controller.signal,
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    expect(source.destroyed).toBe(true)
  })

  it('rejects invalid object-mode chunks instead of coercing them to bytes', async () => {
    handler = (req) => req.resume()
    const source = Readable.from([[1, 2, 3]])
    await expect(
      nodeHttpRequest(url, { method: 'POST', data: source, timeout: 1000 })
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' })
  })

  it('rejects non-byte raw stream chunks without an uncaught exception', async () => {
    handler = (req) => req.resume()
    await expect(
      nodeHttpRequest(url, {
        method: 'POST',
        data: Readable.from([{ invalid: true }]),
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' })
  })

  it.each([307, 308])(
    'replays a gated early raw stream on %i',
    async (status) => {
      const source = new Readable({ read() {} })
      const initial = Buffer.from([0, 255, 44])
      const last = Buffer.from([10, 11, 0])
      let started!: () => void
      const early = new Promise<void>((resolve) => {
        started = resolve
      })
      let replay = Buffer.alloc(0)
      handler = (req, res) => {
        if (req.url === '/') {
          req.once('data', () => {
            res.writeHead(status, { location: '/target' }).end()
            started()
          })
        } else {
          const chunks: Buffer[] = []
          req.on('data', (chunk: Buffer) => chunks.push(chunk))
          req.on('end', () => {
            replay = Buffer.concat(chunks)
            res.end('ok')
          })
        }
      }
      source.push(initial)
      const promise = nodeHttpRequest(`${url}/`, {
        method: 'POST',
        data: source,
        timeout: 1000
      })
      await early
      source.push(last)
      source.push(null)
      expect((await promise).status).toBe(200)
      expect(replay).toEqual(Buffer.concat([initial, last]))
    }
  )

  it('closes an open raw file after an early final response', async () => {
    const fs = await import('node:fs')
    const source = fs.createReadStream(__filename, { highWaterMark: 1 })
    await new Promise<void>((resolve, reject) => {
      source.once('open', () => resolve())
      source.once('error', reject)
    })
    handler = (req, res) => req.once('data', () => res.end('ok'))
    expect(
      (
        await nodeHttpRequest(url, {
          method: 'POST',
          data: source,
          timeout: 1000
        })
      ).status
    ).toBe(200)
    if (!source.closed)
      await new Promise<void>((resolve) => source.once('close', resolve))
    expect((source as any).fd).toBeNull()
  })

  it('retains caller-owned raw stream listeners after cancellation', async () => {
    const source = new Readable({ read() {} })
    const controller = new AbortController()
    const onError = () => {}
    source.on('error', onError)
    handler = (req) => req.once('data', () => controller.abort())
    source.push('partial')
    await expect(
      nodeHttpRequest(url, {
        method: 'POST',
        data: source,
        signal: controller.signal,
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    if (!source.closed)
      await new Promise<void>((resolve) => source.once('close', resolve))
    expect(source.listeners('error')).toEqual([onError])
    expect(source.listenerCount('data')).toBe(0)
    expect(source.listenerCount('end')).toBe(0)
  })

  it('destroys a raw source when canceled during upload', async () => {
    const source = new Readable({ read() {} })
    const controller = new AbortController()
    handler = (req) => req.once('data', () => controller.abort())
    source.push('partial')
    await expect(
      nodeHttpRequest(url, {
        method: 'POST',
        data: source,
        signal: controller.signal,
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    expect(source.destroyed).toBe(true)
  })

  it('rejects a raw source already closed before the request', async () => {
    const source = new Readable({ read() {} })
    source.destroy()
    await new Promise<void>((resolve) => source.once('close', resolve))
    handler = (req) => req.resume()
    await expect(
      nodeHttpRequest(url, { method: 'POST', data: source, timeout: 500 })
    ).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
  })

  it('rejects a raw source that closes without ending', async () => {
    const source = new Readable({ read() {} })
    handler = (req) => req.once('data', () => source.destroy())
    source.push('partial')
    await expect(
      nodeHttpRequest(url, { method: 'POST', data: source, timeout: 500 })
    ).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
    expect(source.listenerCount('error')).toBe(0)
    expect(source.listenerCount('close')).toBe(0)
  })

  it('reports raw source errors without hanging', async () => {
    const source = new Readable({ read() {} })
    handler = (req) =>
      req.once('data', () =>
        source.destroy(
          Object.assign(new Error('source failed'), { code: 'SOURCE_FAILED' })
        )
      )
    source.push('partial')
    await expect(
      nodeHttpRequest(url, { method: 'POST', data: source, timeout: 1000 })
    ).rejects.toMatchObject({ code: 'SOURCE_FAILED' })
    expect(source.destroyed).toBe(true)
  })

  it.each([0, 307, 308])(
    'sends binary readable bytes and replays on %i',
    async (status) => {
      const payload = Buffer.from([0, 255, 1, 42])
      const seen: Buffer[] = []
      handler = (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          seen.push(Buffer.concat(chunks))
          if (status && req.url === '/')
            res.writeHead(status, { location: '/target' }).end()
          else res.end('ok')
        })
      }
      expect(
        (
          await nodeHttpRequest(`${url}/`, {
            method: 'POST',
            data: Readable.from([payload]),
            timeout: 1000
          })
        ).status
      ).toBe(200)
      expect(seen).toHaveLength(status ? 2 : 1)
      for (const bytes of seen) expect(bytes).toEqual(payload)
    }
  )
})
