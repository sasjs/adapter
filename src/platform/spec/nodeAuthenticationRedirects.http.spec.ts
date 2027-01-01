import * as http from 'node:http'
import { AddressInfo } from 'node:net'
import { nodeHttpRequest } from '..'

describe('Node HTTP authentication and redirects', () => {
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

  it('sends decoded URL credentials as Basic authorization', async () => {
    const seen: (string | undefined)[] = []
    let absoluteTarget = ''
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization)
      if (req.url === '/start')
        res.writeHead(302, { location: absoluteTarget }).end()
      else res.end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    absoluteTarget = `http://127.0.0.1:${(server.address() as AddressInfo).port}/end`
    const url = `http://user%40test:p%40ss%3Aword@127.0.0.1:${(server.address() as AddressInfo).port}/start`
    try {
      expect((await nodeHttpRequest(url, { timeout: 500 })).status).toBe(200)
      expect(seen).toEqual(
        Array(2).fill(
          `Basic ${Buffer.from('user@test:p@ss:word').toString('base64')}`
        )
      )
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('does not send URL credentials across an origin change', async () => {
    const seen: (string | undefined)[] = []
    const destination = http.createServer((req, res) => {
      seen.push(req.headers.authorization)
      res.end('ok')
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const destinationUrl = `http://127.0.0.1:${(destination.address() as AddressInfo).port}/end`
    const origin = http.createServer((_req, res) =>
      res.writeHead(302, { location: destinationUrl }).end()
    )
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const url = `http://user:pass@127.0.0.1:${(origin.address() as AddressInfo).port}/`
    try {
      expect((await nodeHttpRequest(url, { timeout: 500 })).status).toBe(200)
      expect(seen).toEqual([undefined])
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

  it('uses URL credentials over a caller Authorization header and handles malformed escapes', async () => {
    const seen: (string | undefined)[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization)
      res.end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      await nodeHttpRequest(`http://user:pass@127.0.0.1:${port}/`, {
        headers: { authorization: 'Bearer old' }
      })
      await nodeHttpRequest(`http://user%xx:p%xx@127.0.0.1:${port}/`, {})
      expect(seen).toEqual([
        `Basic ${Buffer.from('user:pass').toString('base64')}`,
        `Basic ${Buffer.from('user%xx:p%xx').toString('base64')}`
      ])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects exhausted redirects but returns a manual redirect at maxRedirects 0', async () => {
    let requests = 0
    const server = http.createServer((_req, res) => {
      requests++
      res.writeHead(302, { location: '/loop' }).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/loop`
    try {
      await expect(
        nodeHttpRequest(url, { maxRedirects: 1, timeout: 500 })
      ).rejects.toMatchObject({ code: 'ERR_FR_TOO_MANY_REDIRECTS' })
      expect(requests).toBe(2)
      requests = 0
      await expect(
        nodeHttpRequest(url, { timeout: 500 })
      ).rejects.toMatchObject({ code: 'ERR_FR_TOO_MANY_REDIRECTS' })
      expect(requests).toBe(22)
      requests = 0
      expect(
        (await nodeHttpRequest(url, { maxRedirects: 0, timeout: 500 })).status
      ).toBe(302)
      expect(requests).toBe(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects malformed redirect locations without an uncaught exception', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { location: 'http://[invalid' }).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    try {
      await expect(
        nodeHttpRequest(url, { timeout: 200 })
      ).rejects.toMatchObject({
        code: 'ERR_INVALID_URL'
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('keeps URL credentials out of CONNECT requests', async () => {
    let connectAuthorization: string | undefined
    const proxy = http.createServer()
    proxy.on('connect', (req, socket) => {
      connectAuthorization = req.headers.authorization
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'
      )
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    try {
      const response = await nodeHttpRequest(
        'https://origin:secret@127.0.0.1:12345/',
        { timeout: 1000 }
      )
      expect(response.status).toBe(407)
      expect(connectAuthorization).toBeUndefined()
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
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
})
