import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createReadStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createCookieJar, createNodeFormData } from '..'
import { createHttpClient } from '../../utils/createHttpClient'

describe('Node HTTP redirect transport', () => {
  let server: Server
  let destination: Server
  let baseUrl: string
  let destinationUrl: string
  let lastRedirectBody: Buffer | undefined
  let lastRedirectType: string | undefined
  const observedSockets = new Set<import('node:net').Socket>()
  const destinationRequests: {
    method: string
    headers: Record<string, unknown>
    body: string
  }[] = []

  beforeAll(async () => {
    destination = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        destinationRequests.push({
          method: req.method!,
          headers: req.headers,
          body: Buffer.concat(chunks).toString()
        })
        res.writeHead(200).end('ok')
      })
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    destinationUrl = `http://127.0.0.1:${(destination.address() as AddressInfo).port}`
    server = createServer((req, res) => {
      if (req.url === '/binary') {
        res
          .writeHead(200, { 'content-type': 'application/octet-stream' })
          .end(Buffer.from([0, 255, 42]))
      } else if (req.url === '/start') {
        res
          .writeHead(302, {
            location: '/target/end',
            'set-cookie': 'sid=new; Path=/'
          })
          .end()
      } else if (req.url === '/early-success') {
        req.once('data', () => res.writeHead(200).end('ok'))
      } else if (req.url?.startsWith('/early/')) {
        req.once('data', () => {
          res
            .writeHead(Number(req.url!.split('/').pop()), { location: '/echo' })
            .end()
          server.emit('early-redirect')
        })
      } else if (req.url?.startsWith('/cross/')) {
        req.resume()
        req.on('end', () => {
          res
            .writeHead(Number(req.url!.split('/').pop()), {
              location: `${destinationUrl}/end`
            })
            .end()
        })
      } else if (req.url === '/chain/307') {
        req.resume()
        req.on('end', () =>
          res.writeHead(307, { location: '/redirect/308' }).end()
        )
      } else if (req.url?.startsWith('/redirect/')) {
        const received: Buffer[] = []
        req.on('data', (chunk: Buffer) => received.push(chunk))
        req.on('end', () => {
          lastRedirectBody = Buffer.concat(received)
          lastRedirectType = req.headers['content-type']
          const status = Number(req.url!.split('/').pop())
          res.writeHead(status, { location: '/echo' }).end()
        })
      } else if (req.url === '/echo') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              method: req.method,
              body: Buffer.concat(chunks).toString(),
              contentType: req.headers['content-type'] || null,
              contentLength: req.headers['content-length'] || null,
              bytes: req.headers['x-return-bytes']
                ? Buffer.concat(chunks).toString('base64')
                : undefined
            })
          )
        })
      } else {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ cookie: req.headers.cookie || '' }))
      }
    })
    server.on('connection', (socket) => {
      observedSockets.add(socket)
      socket.on('close', () => observedSockets.delete(socket))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    destination.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      destination.close((err) => (err ? reject(err) : resolve()))
    )
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('returns binary response data as a Blob with the response content type', async () => {
    const response = await createHttpClient(baseUrl).get('/binary', {
      responseType: 'blob'
    })
    expect(response.data).toBeInstanceOf(Blob)
    expect(response.data.type).toBe('application/octet-stream')
    expect(
      Array.from(new Uint8Array(await response.data.arrayBuffer()))
    ).toEqual([0, 255, 42])
  })

  it('honours a configured custom XSRF header name on cross-origin redirects', async () => {
    destinationRequests.length = 0
    await createHttpClient(baseUrl).get('/cross/302', {
      xsrfHeaderName: 'proof-value',
      headers: { 'Proof-Value': 'secret' }
    })
    expect(destinationRequests).toHaveLength(1)
    expect(destinationRequests[0].headers['proof-value']).toBeUndefined()
  })

  it('strips credentials and CSRF headers but retains ordinary headers on cross-origin GET', async () => {
    destinationRequests.length = 0
    const client = createHttpClient(baseUrl)
    const jar = createCookieJar()
    jar.setCookieSync!('session=secret; Path=/', baseUrl)
    client.defaults.cookieJar = jar
    await client.get('/cross/302', {
      headers: {
        Authorization: 'Bearer secret',
        'Proxy-Authorization': 'Basic secret',
        'X-Custom-CSRF': 'secret',
        'Csrf-Secret': 'secret',
        'X-API-Key': 'secret',
        'X-Correlation-ID': 'trace-123'
      }
    })
    expect(destinationRequests).toHaveLength(1)
    const headers = destinationRequests[0].headers
    expect(headers.authorization).toBeUndefined()
    expect(headers['proxy-authorization']).toBeUndefined()
    expect(headers['x-custom-csrf']).toBeUndefined()
    expect(headers['csrf-secret']).toBeUndefined()
    expect(headers['x-api-key']).toBeUndefined()
    expect(headers.cookie).toBeUndefined()
    expect(headers['x-correlation-id']).toBe('trace-123')
  })

  it.each([301, 302, 303, 307, 308])(
    'follows a cross-origin POST on %i with standard redirect semantics',
    async (status) => {
      destinationRequests.length = 0
      const client = createHttpClient(baseUrl)
      await client.post(`/cross/${status}`, 'ordinary-body')
      expect(destinationRequests).toHaveLength(1)
      expect(destinationRequests[0]).toMatchObject(
        status === 307 || status === 308
          ? { method: 'POST', body: 'ordinary-body' }
          : { method: 'GET', body: '' }
      )
    }
  )

  it.each([307, 308])(
    'replays a buffered multipart form with its matching boundary on %i',
    async (status) => {
      const form = createNodeFormData()
      form.append('field', 'multipart-value')
      const client = createHttpClient(baseUrl)
      const response = await client.post(`/redirect/${status}`, form, {
        timeout: 300,
        headers: { 'Content-Type': 'multipart/form-data' }
      })
      const boundary = response.data.contentType.match(/boundary=([^;]+)/)?.[1]
      expect(boundary).toBeTruthy()
      expect(response.data.body).toContain(`--${boundary}`)
      expect(response.data.body).toContain('multipart-value')
    }
  )

  it.each([307, 308])(
    'replays a streamed multipart form after a late %i',
    async (status) => {
      const form = createNodeFormData()
      form.append('file', Readable.from(['stream-content']), {
        filename: 'test.txt'
      })
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('file', Buffer.from('stream-content'), {
        filename: 'test.txt'
      })
      const response = await createHttpClient(baseUrl).post(
        `/redirect/${status}`,
        form,
        { timeout: 1000 }
      )
      expect(response.data.contentType).toBe(form.getHeaders()['content-type'])
      expect(response.data.body).toBe(expected.getBuffer().toString())
    }
  )

  it('replays a known-length multipart stream with the caller content length', async () => {
    const form = createNodeFormData()
    form.append('file', Readable.from(['stream-content']), {
      filename: 'test.txt',
      knownLength: 14
    })
    const expected = createNodeFormData()
    expected.setBoundary(form.getBoundary())
    expected.append('file', Buffer.from('stream-content'), {
      filename: 'test.txt'
    })
    const length = expected.getBuffer().length
    const response = await createHttpClient(baseUrl).post(
      '/redirect/307',
      form,
      {
        timeout: 1000,
        headers: { 'content-length': length }
      }
    )
    expect(response.data.contentLength).toBe(String(length))
    expect(response.data.contentType).toBe(form.getHeaders()['content-type'])
    expect(response.data.body).toBe(expected.getBuffer().toString())
  })

  it.each([307, 308])(
    'replays more than 11 MiB byte-for-byte on %i',
    async (status) => {
      const payload = Buffer.alloc(11 * 1024 * 1024 + 17, 0xff)
      payload[1] = 0
      const form = createNodeFormData()
      form.append('file', Readable.from([payload]), { filename: 'binary.bin' })
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('file', payload, { filename: 'binary.bin' })
      const response = await createHttpClient(baseUrl).post(
        `/redirect/${status}`,
        form,
        {
          timeout: 10000,
          headers: { 'x-return-bytes': 'yes' }
        }
      )
      expect(response.data.contentType).toBe(form.getHeaders()['content-type'])
      const destinationBytes = Buffer.from(response.data.bytes, 'base64')
      expect(destinationBytes.equals(expected.getBuffer())).toBe(true)
      expect(destinationBytes.equals(lastRedirectBody!)).toBe(true)
      expect(lastRedirectType).toBe(response.data.contentType)
    }
  )

  it.each([301, 302])(
    'stops a still-uploading multipart stream when an early %i changes POST to GET',
    async (status) => {
      const source = new Readable({ read() {} })
      source.push('unfinished')
      const form = createNodeFormData()
      form.append('file', source, { filename: 'partial.txt' })
      try {
        const response = await createHttpClient(baseUrl).post(
          `/early/${status}`,
          form,
          { timeout: 500 }
        )
        expect(response.data.method).toBe('GET')
        expect(source.isPaused()).toBe(true)
      } finally {
        source.destroy()
      }
    }
  )

  it.each([307, 308])(
    'continues collecting a multipart stream after an early %i',
    async (status) => {
      const source = new Readable({ read() {} })
      source.push('first-')
      const form = createNodeFormData()
      form.append('file', source, { filename: 'partial.txt' })
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('file', Buffer.from('first-last'), {
        filename: 'partial.txt'
      })
      server.once('early-redirect', () => {
        setTimeout(() => {
          source.push('last')
          source.push(null)
        }, 50)
      })
      try {
        const response = await createHttpClient(baseUrl).post(
          `/early/${status}`,
          form,
          { timeout: 1000 }
        )
        expect(response.data.contentType).toBe(
          form.getHeaders()['content-type']
        )
        expect(response.data.body).toBe(expected.getBuffer().toString())
      } finally {
        source.destroy()
      }
    }
  )

  it.each(['abort', 'timeout', 'source error'])(
    'cleans up an early redirect while waiting for the source: %s',
    async (mode) => {
      const source = new Readable({ read() {} })
      source.push('partial')
      const form = createNodeFormData()
      form.append('file', source, { filename: 'partial.txt' })
      const controller = new AbortController()
      server.once('early-redirect', () => {
        setTimeout(() => {
          if (mode === 'abort') controller.abort()
          if (mode === 'source error')
            source.destroy(
              Object.assign(new Error('source failed'), {
                code: 'SOURCE_FAILURE'
              })
            )
        }, 30)
      })
      try {
        await expect(
          createHttpClient(baseUrl).post('/early/307', form, {
            timeout: mode === 'timeout' ? 150 : 1000,
            signal: controller.signal
          })
        ).rejects.toMatchObject({
          code:
            mode === 'abort'
              ? 'ERR_CANCELED'
              : mode === 'timeout'
                ? 'ECONNABORTED'
                : 'SOURCE_FAILURE'
        })
        if (mode === 'source error') expect(source.destroyed).toBe(true)
        else expect(source.isPaused()).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(observedSockets.size).toBe(0)
      } finally {
        source.destroy()
      }
    }
  )

  it('removes credentials while replaying a streamed cross-origin 307', async () => {
    destinationRequests.length = 0
    const form = createNodeFormData()
    form.append('file', Readable.from(['secret-body']), {
      filename: 'test.txt'
    })
    await createHttpClient(baseUrl).post('/cross/307', form, {
      headers: {
        Authorization: 'Bearer secret',
        'X-API-Key': 'secret',
        Cookie: 'secret=1'
      },
      timeout: 1000
    })
    expect(destinationRequests).toHaveLength(1)
    expect(destinationRequests[0].method).toBe('POST')
    expect(destinationRequests[0].body).toContain('secret-body')
    expect(destinationRequests[0].headers.authorization).toBeUndefined()
    expect(destinationRequests[0].headers['x-api-key']).toBeUndefined()
    expect(destinationRequests[0].headers.cookie).toBeUndefined()
    expect(destinationRequests[0].headers['content-type']).toBe(
      form.getHeaders()['content-type']
    )
  })

  it.each([301, 302])(
    'replays streamed multipart for body-preserving PUT on %i',
    async (status) => {
      const form = createNodeFormData()
      form.append('file', Readable.from(['put-body']), { filename: 'test.txt' })
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('file', Buffer.from('put-body'), { filename: 'test.txt' })
      const response = await createHttpClient(baseUrl).put(
        `/redirect/${status}`,
        form,
        { timeout: 1000 }
      )
      expect(response.data.method).toBe('PUT')
      expect(response.data.contentType).toBe(form.getHeaders()['content-type'])
      expect(response.data.body).toBe(expected.getBuffer().toString())
    }
  )

  it('stops an unfinished multipart upload after an early final response', async () => {
    const source = new Readable({ read() {} })
    source.push('partial')
    const form = createNodeFormData()
    form.append('file', source, { filename: 'partial.txt' })
    try {
      const response = await createHttpClient(baseUrl).post(
        '/early-success',
        form,
        { timeout: 1000 }
      )
      expect(response.status).toBe(200)
      expect(source.isPaused()).toBe(true)
    } finally {
      source.destroy()
    }
  })

  it('releases an early-response socket even with an unfinished declared length', async () => {
    const source = new Readable({ read() {} })
    source.push('partial')
    const form = createNodeFormData()
    form.append('file', source, { filename: 'partial.txt' })
    let peerClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      peerClosed = resolve
    })
    const observe = (req: import('http').IncomingMessage) => {
      if (req.url === '/early-success') req.socket.once('close', peerClosed)
    }
    server.on('request', observe)
    try {
      const response = await createHttpClient(baseUrl).post(
        '/early-success',
        form,
        {
          timeout: 1000,
          headers: { 'content-length': 100000 }
        }
      )
      expect(response.status).toBe(200)
      expect((await createHttpClient(baseUrl).get('/target/end')).status).toBe(
        200
      )
      await Promise.race([
        closed,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('socket stayed open')), 500)
        )
      ])
    } finally {
      server.removeListener('request', observe)
      source.destroy()
    }
  })

  it('removes the replay data listener after completing a streamed upload', async () => {
    const form = createNodeFormData()
    form.append('file', Readable.from(['payload']), { filename: 'data.txt' })
    await createHttpClient(baseUrl).post('/redirect/307', form, {
      timeout: 1000
    })
    expect(form.listenerCount('data')).toBe(0)
  })

  it('preserves a streamed form across successive 307 and 308 redirects', async () => {
    const form = createNodeFormData()
    form.append('file', Readable.from(['binary-data']), {
      filename: 'data.txt'
    })
    const expected = createNodeFormData()
    expected.setBoundary(form.getBoundary())
    expected.append('file', Buffer.from('binary-data'), {
      filename: 'data.txt'
    })
    const response = await createHttpClient(baseUrl).post('/chain/307', form, {
      timeout: 1000
    })
    expect(response.data.contentType).toBe(form.getHeaders()['content-type'])
    expect(response.data.body).toBe(expected.getBuffer().toString())
  })

  it('does not start consuming a form when the signal is already aborted', async () => {
    const source = new Readable({ read() {} })
    const form = createNodeFormData()
    form.append('file', source, { filename: 'data.txt' })
    const controller = new AbortController()
    controller.abort()
    try {
      await expect(
        createHttpClient(baseUrl).post('/echo', form, {
          signal: controller.signal
        })
      ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
      expect(source.isPaused()).toBe(true)
    } finally {
      source.destroy()
    }
  })

  it('keeps a slow upload streaming when redirects are disabled', async () => {
    const source = new Readable({ read() {} })
    source.push('partial')
    const form = createNodeFormData()
    form.append('file', source, { filename: 'data.txt' })
    try {
      const response = await createHttpClient(baseUrl).post(
        '/early/307',
        form,
        { maxRedirects: 0, timeout: 1000, validateStatus: () => true }
      )
      expect(response.status).toBe(307)
      expect(source.isPaused()).toBe(true)
    } finally {
      source.destroy()
    }
  })

  it('replays the original bytes even when a producer reuses a buffer', async () => {
    const reused = Buffer.from('first')
    async function* chunks() {
      yield reused
      reused.write('other')
      yield reused
    }
    const form = createNodeFormData()
    form.append('file', Readable.from(chunks()), { filename: 'data.txt' })
    const expected = createNodeFormData()
    expected.setBoundary(form.getBoundary())
    expected.append('file', Buffer.from('firstother'), { filename: 'data.txt' })
    const response = await createHttpClient(baseUrl).post(
      '/redirect/307',
      form,
      { timeout: 1000, headers: { 'x-return-bytes': 'yes' } }
    )
    const replayed = Buffer.from(response.data.bytes, 'base64')
    expect(replayed.equals(lastRedirectBody!)).toBe(true)
    expect(replayed.equals(expected.getBuffer())).toBe(true)
  })

  it('reports timeout while an early final response body stalls', async () => {
    const source = new Readable({ read() {} })
    source.push('partial')
    const form = createNodeFormData()
    form.append('file', source, { filename: 'data.txt' })
    const stalled = createServer((req, res) => {
      req.once('data', () => {
        res.writeHead(200, { 'content-length': 100 })
        res.write('partial')
      })
    })
    await new Promise<void>((resolve) =>
      stalled.listen(0, '127.0.0.1', resolve)
    )
    try {
      const url = `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`
      await expect(
        createHttpClient(url).post('/', form, { timeout: 100 })
      ).rejects.toMatchObject({ code: 'ECONNABORTED' })
    } finally {
      source.destroy()
      stalled.closeAllConnections()
      await new Promise<void>((resolve) => stalled.close(() => resolve()))
    }
  })

  it('rejects a missing multipart file without an uncaught stream error', async () => {
    const form = createNodeFormData()
    form.append(
      'file',
      createReadStream(join(tmpdir(), `missing-${process.pid}-${Date.now()}`))
    )
    const client = createHttpClient(baseUrl)
    await expect(
      client.post('/echo', form, { timeout: 300 })
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([301, 302])(
    'preserves PUT, PATCH and DELETE bodies on %i',
    async (status) => {
      const client = createHttpClient(baseUrl)
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        const response = await client.request({
          url: `/redirect/${status}`,
          method,
          data: 'payload',
          timeout: 300,
          headers: { 'content-type': 'text/plain', 'content-length': 7 }
        })
        expect(response.data).toMatchObject({
          method,
          body: 'payload',
          contentType: 'text/plain',
          contentLength: '7'
        })
      }
    }
  )

  it('changes PUT to GET on 303 and drops its entity headers', async () => {
    const response = await createHttpClient(baseUrl).put(
      '/redirect/303',
      'payload',
      {
        timeout: 300,
        headers: { 'content-type': 'text/plain', 'content-length': 7 }
      }
    )
    expect(response.data).toMatchObject({
      method: 'GET',
      body: '',
      contentType: null,
      contentLength: null
    })
  })

  it.each([301, 302, 303])(
    'changes POST to GET and removes entity headers on %i',
    async (status) => {
      const client = createHttpClient(baseUrl)
      const response = await client.post(`/redirect/${status}`, 'payload', {
        timeout: 300,
        headers: { 'content-type': 'text/plain', 'content-length': 7 }
      })
      expect(response.data).toMatchObject({
        method: 'GET',
        body: '',
        contentType: null,
        contentLength: null
      })
    }
  )

  it('preserves an explicit cookie across same-origin redirects', async () => {
    const jar = createCookieJar()
    jar.setCookieSync!('jar=only; Path=/', baseUrl)
    const client = createHttpClient(baseUrl)
    client.defaults.cookieJar = jar
    const response = await client.get('/start', {
      headers: { cookie: 'explicit=kept' }
    })
    expect(response.data.cookie).toBe('explicit=kept')
  })

  it('reselects jar cookies after each redirect for the new path and updated values', async () => {
    const jar = createCookieJar()
    jar.setCookieSync!('sid=old; Path=/', baseUrl)
    jar.setCookieSync!('startonly=secret; Path=/start', baseUrl)
    jar.setCookieSync!('targetonly=yes; Path=/target', baseUrl)
    const client = createHttpClient(baseUrl)
    client.defaults.cookieJar = jar
    const response = await client.get('/start')
    expect(response.data.cookie).toBe('targetonly=yes; sid=new')
  })
})
