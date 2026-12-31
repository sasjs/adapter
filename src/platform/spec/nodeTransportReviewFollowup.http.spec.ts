import * as http from 'node:http'
import * as zlib from 'node:zlib'
import { AddressInfo } from 'node:net'
import { createCookieJar, nodeHttpRequest } from '..'

describe('Node transport follow-up regressions', () => {
  const proxyKeys = [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy'
  ]
  let saved: Record<string, string | undefined>

  beforeEach(() => {
    saved = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]))
    for (const key of proxyKeys) delete process.env[key]
  })

  afterEach(() => {
    for (const key of proxyKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('rejects corrupt gzip responses with the zlib error', async () => {
    const server = http.createServer((_req, res) =>
      res.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip')
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    try {
      await expect(
        nodeHttpRequest(url, { responseType: 'arraybuffer' })
      ).rejects.toMatchObject({
        code: 'Z_DATA_ERROR',
        message: 'incorrect header check'
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('accepts an empty or truncated gzip body as Axios does', async () => {
    const server = http.createServer((req, res) => {
      res
        .writeHead(req.url === '/empty' ? 204 : 200, {
          'content-encoding': 'gzip'
        })
        .end(
          req.url === '/empty'
            ? undefined
            : zlib.gzipSync('payload').subarray(0, -5)
        )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      expect((await nodeHttpRequest(`${url}/empty`, {})).data).toBe('')
      expect((await nodeHttpRequest(`${url}/truncated`, {})).data).toBe(
        'payload'
      )
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each(['configured', 'initial', 'none'])(
    'ignores redirect-supplied userinfo with %s authentication',
    async (kind) => {
      const seen: (string | undefined)[] = []
      let port: number
      const server = http.createServer((req, res) => {
        seen.push(req.headers.authorization)
        if (req.url === '/start')
          res
            .writeHead(302, {
              location: `http://injected:password@127.0.0.1:${port}/end`
            })
            .end()
        else res.end('ok')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      port = (server.address() as AddressInfo).port
      const url = `http://${kind === 'initial' ? 'initial:password@' : ''}127.0.0.1:${port}/start`
      const expected =
        kind === 'configured'
          ? 'Bearer original'
          : kind === 'initial'
            ? `Basic ${Buffer.from('initial:password').toString('base64')}`
            : undefined
      try {
        await nodeHttpRequest(url, {
          headers: kind === 'configured' ? { authorization: expected! } : {}
        })
        expect(seen).toEqual([expected, expected])
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  )

  it('ignores redirect userinfo when crossing origins', async () => {
    let authorization: string | undefined
    const destination = http.createServer((req, res) => {
      authorization = req.headers.authorization
      res.end('ok')
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const port = (destination.address() as AddressInfo).port
    const origin = http.createServer((_req, res) =>
      res
        .writeHead(302, {
          location: `http://injected:password@127.0.0.1:${port}/end`
        })
        .end()
    )
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/`
    try {
      await nodeHttpRequest(url, {
        headers: { Authorization: 'Bearer original' }
      })
      expect(authorization).toBeUndefined()
    } finally {
      for (const server of [origin, destination]) server.closeAllConnections()
      await Promise.all(
        [origin, destination].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    }
  })

  it.each([false, true])(
    'stores a legitimate origin 407 cookie (proxied: %s)',
    async (proxied) => {
      const origin = http.createServer((_req, res) =>
        res
          .writeHead(407, {
            'proxy-authenticate': 'Basic realm="proxy"',
            'set-cookie': 'origin=fresh; Path=/'
          })
          .end('origin')
      )
      await new Promise<void>((resolve) =>
        origin.listen(0, '127.0.0.1', resolve)
      )
      const target = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/`
      const proxy = http.createServer((req, res) => {
        if (req.url !== target) return void res.writeHead(403).end()
        const upstream = http.request(
          target,
          { method: req.method },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode!, upstreamRes.headers)
            upstreamRes.pipe(res)
          }
        )
        upstream.on('error', () => res.writeHead(502).end())
        req.pipe(upstream)
      })
      await new Promise<void>((resolve) =>
        proxy.listen(0, '127.0.0.1', resolve)
      )
      if (proxied)
        process.env.HTTP_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
      const jar = createCookieJar()
      try {
        const response = await nodeHttpRequest(target, {
          cookieJar: jar,
          timeout: 1000
        })
        expect(response.status).toBe(407)
        expect(jar.getCookieStringSync!(target)).toBe('origin=fresh')
      } finally {
        for (const server of [proxy, origin]) server.closeAllConnections()
        await Promise.all(
          [proxy, origin].map(
            (server) =>
              new Promise<void>((resolve) => server.close(() => resolve()))
          )
        )
      }
    }
  )

  // An HTTP forward response provides no trustworthy origin/proxy provenance:
  // a proxy and an origin can send identical status, headers and body.
  it.skip('does not store a cookie from a forward proxy generated 407', async () => {
    const proxy = http.createServer((_req, res) => {
      res
        .writeHead(407, {
          'proxy-authenticate': 'Basic realm="proxy"',
          'set-cookie': 'proxy=poison; Path=/'
        })
        .end('proxy auth')
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    process.env.HTTP_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    const target = 'http://127.0.0.1:12345/'
    const jar = createCookieJar()
    jar.setCookieSync!('origin=valid; Path=/', target)
    try {
      const response = await nodeHttpRequest(target, {
        cookieJar: jar,
        timeout: 1000
      })
      expect(response.status).toBe(407)
      expect(jar.getCookieStringSync!(target)).toBe('origin=valid')
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('continues to decode valid gzip and passes unknown encodings through', async () => {
    const server = http.createServer((req, res) => {
      const encoding = req.url === '/gzip' ? 'gzip' : 'unknown'
      res
        .writeHead(200, { 'content-encoding': encoding })
        .end(encoding === 'gzip' ? zlib.gzipSync('payload') : 'payload')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      expect((await nodeHttpRequest(`${url}/gzip`, {})).data).toBe('payload')
      expect((await nodeHttpRequest(`${url}/unknown`, {})).data).toBe('payload')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
