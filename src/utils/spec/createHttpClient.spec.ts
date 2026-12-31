import { createServer, Server } from 'http'
import * as zlib from 'zlib'
import {
  createHttpClient,
  deleteHeaderCI,
  getHeaderCI,
  mergeHeadersCI
} from '../createHttpClient'
import { createCookieJar, createNodeFormData } from '../../platform'
import { HttpError } from '../../types'

describe('createHttpClient', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('provides case-insensitive header helpers', () => {
    const headers: Record<string, string | number> = {
      Authorization: 'Bearer a',
      'X-Empty': '1'
    }
    expect(getHeaderCI(headers, 'authorization')).toBe('Bearer a')
    expect(getHeaderCI(headers, 'missing')).toBeUndefined()
    deleteHeaderCI(headers, 'x-empty')
    expect(headers['X-Empty']).toBeUndefined()
    expect(
      mergeHeadersCI(
        { Authorization: 'Bearer old', 'X-Keep': '1' },
        { authorization: 'Bearer new', 'X-Add': 2 }
      )
    ).toEqual({
      'X-Keep': '1',
      authorization: 'Bearer new',
      'X-Add': 2
    })
  })

  it('dispatches via fetch adapter with JSON, text, empty, arraybuffer, Blob, FormData, put/patch/delete', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    globalThis.fetch = jest.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init })
      const u = String(url)
      if (u.includes('arr')) {
        return {
          status: 200,
          statusText: 'OK',
          url: u,
          headers: new Headers(),
          arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
        } as unknown as Response
      }
      const textBody = u.includes('txt')
        ? 'plain text'
        : u.includes('empty')
          ? ''
          : u.includes('raw')
            ? 'not-json{'
            : JSON.stringify({ ok: true })
      return {
        status: 200,
        statusText: 'OK',
        url: u,
        headers: new Headers({ 'X-Custom': 'yes', ETag: 'v1' }),
        text: async () => textBody
      } as unknown as Response
    })

    const client = createHttpClient('https://example.test/api')

    const jsonRes = await client.post(
      '/items',
      { a: 1 },
      {
        adapter: 'fetch',
        withCredentials: true,
        params: { page: 2, empty: undefined }
      }
    )
    expect(jsonRes.data).toEqual({ ok: true })
    expect(jsonRes.headers['x-custom']).toBe('yes')
    expect(calls[0].url).toBe('https://example.test/api/items?page=2')
    expect(calls[0].init.credentials).toBe('include')

    const txtRes = await client.get('/txt', {
      adapter: 'fetch',
      responseType: 'text'
    })
    expect(txtRes.data).toBe('plain text')

    const emptyRes = await client.get('/empty', { adapter: 'fetch' })
    expect(emptyRes.data).toBe('')

    const rawRes = await client.get('/raw', { adapter: 'fetch' })
    expect(rawRes.data).toBe('not-json{')

    const arrRes = await client.get('/arr', {
      adapter: 'fetch',
      responseType: 'arraybuffer'
    })
    expect(new Uint8Array(arrRes.data)).toEqual(new Uint8Array([1, 2, 3]))

    await client.put('/put', new Blob(['hi']), { adapter: 'fetch' })
    await client.patch('/patch', 'str-body', { adapter: 'fetch' })
    await client.delete('/del', { adapter: 'fetch', maxRedirects: 0 })

    const form = new FormData()
    form.append('name', 'alice')
    await client.post('/upload', form, {
      adapter: 'fetch',
      headers: { 'Content-Type': 'multipart/form-data' }
    })
    expect(calls[8].init.body).toBe(form)
    expect(
      (calls[8].init.headers as Record<string, string>)['Content-Type']
    ).toBeUndefined()
  })

  it('maps fetch errors, timeouts, abort signals, and non-2xx validateStatus to HttpError', async () => {
    const client = createHttpClient('https://example.test')

    globalThis.fetch = jest.fn(async () => {
      throw new TypeError('network down')
    })
    await expect(
      client.get('/fail', { adapter: 'fetch' })
    ).rejects.toMatchObject({
      isHttpError: true,
      code: 'ERR_NETWORK'
    })

    const controller = new AbortController()
    controller.abort()
    await expect(
      client.get('/abort', { adapter: 'fetch', signal: controller.signal })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })

    const midController = new AbortController()
    globalThis.fetch = jest.fn(
      async (_url: any, init: any) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          )
        })
    )
    const midPending = client.get('/mid-abort', {
      adapter: 'fetch',
      signal: midController.signal
    })
    midController.abort()
    await expect(midPending).rejects.toMatchObject({ code: 'ERR_CANCELED' })

    await expect(
      client.get('/slow', { adapter: 'fetch', timeout: 15 })
    ).rejects.toMatchObject({ code: 'ECONNABORTED' })

    globalThis.fetch = jest.fn(async () => ({
      status: 500,
      statusText: 'Server Error',
      url: 'https://example.test/err',
      headers: new Headers(),
      text: async () => '{"message":"boom"}'
    })) as any
    await expect(
      client.get('/err', { adapter: 'fetch' })
    ).rejects.toBeInstanceOf(HttpError)
  })

  it('supports Node redirects, gzip/deflate/br decompression, cookie jars, binary/form bodies, timeouts and aborts', async () => {
    let secondServer: Server
    let secondPort = 0
    secondServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          crossAuth: req.headers.authorization || null,
          crossCookie: req.headers.cookie || null
        })
      )
    })
    await new Promise<void>((resolve) =>
      secondServer.listen(0, '127.0.0.1', () => {
        secondPort = (secondServer.address() as any).port
        resolve()
      })
    )

    let server: Server
    let port = 0
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        if (req.url === '/redirect') {
          res.writeHead(302, {
            Location: '/final',
            'Set-Cookie': ['sid=abc; Path=/', '']
          })
          res.end()
          return
        }
        if (req.url === '/redirect-307') {
          res.writeHead(307, { Location: '/echo' })
          res.end()
          return
        }
        if (req.url === '/redirect-cross') {
          res.writeHead(302, {
            Location: `http://localhost:${secondPort}/landed`
          })
          res.end()
          return
        }
        if (req.url === '/echo') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              method: req.method,
              body: bodyStr,
              ct: req.headers['content-type'] || ''
            })
          )
          return
        }
        if (req.url === '/final') {
          const gz = zlib.gzipSync(
            Buffer.from(JSON.stringify({ cookie: req.headers.cookie || '' }))
          )
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip'
          })
          res.end(gz)
          return
        }
        if (req.url === '/deflate') {
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Content-Encoding': 'deflate'
          })
          res.end(zlib.deflateSync(Buffer.from('deflated-text')))
          return
        }
        if (req.url === '/br') {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'br'
          })
          res.end(zlib.brotliCompressSync(Buffer.from([9, 8, 7])))
          return
        }
        if (req.url === '/slow') {
          setTimeout(() => {
            if (!res.writableEnded) res.writeHead(200).end('late')
          }, 200)
          return
        }
        res.writeHead(204).end()
      })
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as any).port
        resolve()
      })
    )

    try {
      const client = createHttpClient(`http://127.0.0.1:${port}`)
      client.defaults.cookieJar = createCookieJar()

      const res = await client.get('/redirect')
      expect(res.data).toEqual({ cookie: 'sid=abc' })
      expect(res.request?.responseURL).toBe(`http://127.0.0.1:${port}/final`)

      const res307 = await client.post('/redirect-307', 'kept-body')
      expect(res307.data.method).toBe('POST')
      expect(res307.data.body).toBe('kept-body')

      const crossRes = await client.get('/redirect-cross', {
        headers: { Authorization: 'Bearer secret' }
      })
      expect(crossRes.data).toEqual({ crossAuth: null, crossCookie: null })

      const deflateRes = await client.get('/deflate', { responseType: 'text' })
      expect(deflateRes.data).toBe('deflated-text')

      const brRes = await client.get('/br', { responseType: 'arraybuffer' })
      expect(new Uint8Array(brRes.data)).toEqual(new Uint8Array([9, 8, 7]))

      const blobRes = await client.post('/echo', new Blob(['blob-data']))
      expect(blobRes.data.body).toBe('blob-data')

      const abRes = await client.post(
        '/echo',
        Uint8Array.from([65, 66, 67]).buffer
      )
      expect(abRes.data.body).toBe('ABC')

      const viewRes = await client.post('/echo', new Uint8Array([88, 89]))
      expect(viewRes.data.body).toBe('XY')

      const nodeForm = createNodeFormData()
      nodeForm.append('field', 'val')
      const nfRes = await client.post('/echo', nodeForm)
      expect(nfRes.data.body).toContain('val')
      expect(nfRes.data.ct).toContain('multipart/form-data')

      await expect(client.get('/slow', { timeout: 20 })).rejects.toMatchObject({
        code: 'ECONNABORTED'
      })

      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        client.get('/echo', { signal: preAborted.signal })
      ).rejects.toMatchObject({ code: 'ERR_CANCELED' })

      const midAborted = new AbortController()
      const slowReq = client.get('/slow', { signal: midAborted.signal })
      midAborted.abort()
      await expect(slowReq).rejects.toMatchObject({ code: 'ERR_CANCELED' })

      const reqId = client.interceptors.request.use((cfg) => cfg)
      const resId = client.interceptors.response.use((r) => r)
      client.interceptors.request.eject(reqId)
      client.interceptors.response.eject(resId)

      // Connection refused maps to HttpError with network code
      const closedClient = createHttpClient('http://127.0.0.1:1')
      await expect(closedClient.get('/unreachable')).rejects.toBeInstanceOf(
        HttpError
      )

      // ArrayBuffer / Uint8Array / URLSearchParams / non-JSON fetch
      await expect(
        client.post('/echo', new URLSearchParams({ k: 'v' }), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        })
      ).resolves.toMatchObject({ status: 200 })

      // Request / response interceptor transformations
      client.interceptors.request.use((cfg) => ({
        ...cfg,
        headers: { ...(cfg.headers || {}), 'X-Added': '1' }
      }))
      client.interceptors.response.use(
        (r) => ({ ...r, headers: { ...r.headers, 'x-res': '2' } }),
        (err) => Promise.reject(err)
      )
      const intercepted = await client.get('/echo')
      expect(intercepted.headers['x-res']).toBe('2')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await new Promise<void>((resolve) => secondServer.close(() => resolve()))
    }
  })
})
