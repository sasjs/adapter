import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as pem from 'pem'
import { AddressInfo } from 'node:net'
import { createCookieJar, nodeHttpRequest } from '..'

describe('Node transport review regressions', () => {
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

  it.each([200, 407])(
    'stores origin cookies and not CONNECT response cookies on a tunnel (origin %i)',
    async (originStatus) => {
      const keys = await new Promise<pem.CertificateCreationResult>(
        (resolve, reject) =>
          pem.createCertificate(
            { days: 1, selfSigned: true, commonName: 'localhost' },
            (err, result) => (err ? reject(err) : resolve(result))
          )
      )
      const origin = https.createServer(
        { key: keys.clientKey, cert: keys.certificate },
        (_req, res) => {
          res
            .writeHead(originStatus, {
              'set-cookie': 'origin=fresh; Path=/; Secure'
            })
            .end('ok')
        }
      )
      await new Promise<void>((resolve) =>
        origin.listen(0, '127.0.0.1', resolve)
      )
      const port = (origin.address() as AddressInfo).port
      const sockets = new Set<net.Socket>()
      const proxy = http.createServer()
      proxy.on('connect', (req, client, head) => {
        if (req.url !== `localhost:${port}`) return void client.destroy()
        const upstream = net.connect(port, '127.0.0.1', () => {
          client.write(
            'HTTP/1.1 200 Connection Established\r\nSet-Cookie: proxy=ignore; Path=/; Secure\r\n\r\n'
          )
          if (head.length) upstream.write(head)
          client.pipe(upstream).pipe(client)
        })
        sockets.add(client as net.Socket)
        sockets.add(upstream)
        client.on('error', () => upstream.destroy())
        upstream.on('error', () => client.destroy())
        client.on('close', () => sockets.delete(client as net.Socket))
        upstream.on('close', () => sockets.delete(upstream))
      })
      await new Promise<void>((resolve) =>
        proxy.listen(0, '127.0.0.1', resolve)
      )
      process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
      const target = `https://localhost:${port}/`
      const jar = createCookieJar()
      const agent = new https.Agent({ ca: keys.certificate })
      try {
        const response = await nodeHttpRequest(
          target,
          { cookieJar: jar, timeout: 1000 },
          agent
        )
        expect(response.status).toBe(originStatus)
        expect(jar.getCookieStringSync!(target)).toBe('origin=fresh')
      } finally {
        agent.destroy()
        for (const socket of sockets) socket.destroy()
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

  it('connects to an IPv6 literal without passing brackets to DNS', async () => {
    const server = http.createServer((_req, res) => res.end('ipv6-ok'))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '::1', resolve)
    })
    const url = `http://[::1]:${(server.address() as AddressInfo).port}/`
    try {
      const response = await nodeHttpRequest(url, { timeout: 500 })
      expect(response.data).toBe('ipv6-ok')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('formats an IPv6 destination correctly for CONNECT', async () => {
    let connectTarget: string | undefined
    const proxy = http.createServer()
    proxy.on('connect', (req, socket) => {
      connectTarget = req.url
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'
      )
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    try {
      const response = await nodeHttpRequest('https://[::1]:12345/', {
        timeout: 1000
      })
      expect(response.status).toBe(407)
      expect(connectTarget).toBe('[::1]:12345')
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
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

  it('does not store cookies from a failed HTTPS proxy CONNECT', async () => {
    const proxy = http.createServer()
    proxy.on('connect', (_req, socket) => {
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nSet-Cookie: proxy=poison; Path=/; Secure\r\nContent-Length: 0\r\n\r\n'
      )
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    const target = 'https://127.0.0.1:12345/'
    const jar = createCookieJar()
    jar.setCookieSync!('origin=valid; Path=/; Secure', target)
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
})
