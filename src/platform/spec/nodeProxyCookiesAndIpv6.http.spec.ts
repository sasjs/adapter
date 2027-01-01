import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as pem from 'pem'
import { AddressInfo } from 'node:net'
import { createCookieJar, nodeHttpRequest } from '..'

describe('Node proxy cookies and IPv6 connections', () => {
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
})
