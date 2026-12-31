import * as http from 'node:http'
import * as zlib from 'node:zlib'
import { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { createNodeFormData, nodeHttpRequest } from '..'

describe('Node body compatibility regressions', () => {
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

  it('uses chunked transfer for unknown multipart stream lengths', async () => {
    const form = createNodeFormData()
    form.append('file', Readable.from(['abc']), { filename: 'x' })
    handler = (req, res) => {
      req.resume()
      req.on('end', () => res.end(JSON.stringify(req.headers)))
    }
    const response = await nodeHttpRequest(url, {
      method: 'POST',
      data: form,
      timeout: 1000
    })
    expect(response.data['content-length']).toBeUndefined()
    expect(response.data['transfer-encoding']).toBe('chunked')
  })

  it('keeps multipart length and exact bytes across an early 307', async () => {
    const source = new Readable({ read() {} })
    const form = createNodeFormData()
    form.append('file', source, { filename: 'x', knownLength: 6 })
    const expected = createNodeFormData()
    expected.setBoundary(form.getBoundary())
    expected.append('file', Buffer.from('abcdef'), { filename: 'x' })
    let firstLength: string | undefined
    let targetLength: string | undefined
    let received = Buffer.alloc(0)
    handler = (req, res) => {
      if (req.url === '/')
        req.once('data', () => {
          firstLength = req.headers['content-length']
          res.writeHead(307, { location: '/target' }).end()
          setTimeout(() => {
            source.push('def')
            source.push(null)
          }, 20)
        })
      else {
        targetLength = req.headers['content-length']
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          received = Buffer.concat(chunks)
          res.end('ok')
        })
      }
    }
    source.push('abc')
    await nodeHttpRequest(`${url}/`, {
      method: 'POST',
      data: form,
      timeout: 1000
    })
    expect(received).toEqual(expected.getBuffer())
    expect(firstLength).toBe(String(received.length))
    expect(targetLength).toBe(firstLength)
  })

  it.each(['abort', 'timeout'])(
    'interrupts stuck multipart measurement on %s',
    async (mode) => {
      const fs = await import('node:fs')
      const source = fs.createReadStream(__filename)
      const form = createNodeFormData()
      form.append('file', source)
      form.getLength = () => {}
      const controller = new AbortController()
      const promise = nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        signal: controller.signal,
        timeout: mode === 'timeout' ? 50 : 2000
      })
      if (mode === 'abort') controller.abort()
      await expect(promise).rejects.toMatchObject({
        code: mode === 'abort' ? 'ERR_CANCELED' : 'ECONNABORTED'
      })
      expect(source.destroyed).toBe(true)
    }
  )

  it('does not hang when filesystem length measurement never returns', async () => {
    const fs = await import('node:fs')
    const source = fs.createReadStream(__filename)
    const form = createNodeFormData()
    form.append('file', source)
    form.getLength = () => {}
    handler = (req, res) => {
      req.resume()
      req.on('end', () => res.end(req.headers['transfer-encoding'] || ''))
    }
    expect(
      (await nodeHttpRequest(url, { method: 'POST', data: form })).data
    ).toBe('chunked')
  }, 3000)

  it('measures a file-backed multipart part before sending', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const file = path.join(os.tmpdir(), `adapter-length-${process.pid}`)
    fs.writeFileSync(file, 'file contents')
    const form = createNodeFormData()
    form.append('file', fs.createReadStream(file), { filename: 'x' })
    handler = (req, res) => {
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length
      })
      req.on('end', () =>
        res.end(
          JSON.stringify({ length: req.headers['content-length'], bytes })
        )
      )
    }
    try {
      const response = await nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        timeout: 1000
      })
      expect(response.data.length).toBe(String(response.data.bytes))
    } finally {
      fs.unlinkSync(file)
    }
  })

  it('sends content length for known multipart bodies', async () => {
    const form = createNodeFormData()
    form.append('field', 'hello')
    form.append('file', Readable.from([Buffer.from('bytes')]), {
      filename: 'x',
      knownLength: 5
    })
    const expected = form.getLengthSync()
    handler = (req, res) => {
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length
      })
      req.on('end', () =>
        res.end(
          JSON.stringify({ length: req.headers['content-length'], bytes })
        )
      )
    }
    expect(
      (
        await nodeHttpRequest(url, {
          method: 'POST',
          data: form,
          timeout: 1000
        })
      ).data
    ).toEqual({ length: String(expected), bytes: expected })
  })

  it('decodes raw deflate while rejecting corrupt zlib-wrapped deflate', async () => {
    handler = (req, res) => {
      const bytes =
        req.url === '/raw'
          ? zlib.deflateRawSync('raw payload')
          : zlib.deflateSync('wrapped payload')
      if (req.url === '/corrupt') bytes[bytes.length - 1] ^= 0xff
      res.writeHead(200, { 'content-encoding': 'deflate' }).end(bytes)
    }
    expect((await nodeHttpRequest(`${url}/raw`, {})).data).toBe('raw payload')
    expect((await nodeHttpRequest(`${url}/wrapped`, {})).data).toBe(
      'wrapped payload'
    )
    await expect(nodeHttpRequest(`${url}/corrupt`, {})).rejects.toMatchObject({
      code: 'Z_DATA_ERROR'
    })
  })

  it('strips a UTF-8 BOM from JSON and text, but not binary', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"ok":true}')
    ])
    handler = (_req, res) => res.end(bytes)
    expect((await nodeHttpRequest(url, {})).data).toEqual({ ok: true })
    expect((await nodeHttpRequest(url, { responseType: 'text' })).data).toBe(
      '{"ok":true}'
    )
    expect(
      Buffer.from(
        (await nodeHttpRequest(url, { responseType: 'arraybuffer' })).data
      )
    ).toEqual(bytes)
  })
})
