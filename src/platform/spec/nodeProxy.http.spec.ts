import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as pem from 'pem'
import { createHttpClient } from '../../utils/createHttpClient'
import { RequestClient } from '../../request/RequestClient'
import { Sas9RequestClient } from '../../request/Sas9RequestClient'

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

describe('Node environment proxy transport', () => {
  let origin: http.Server
  let other: http.Server
  let secureOrigin: https.Server
  let proxy: http.Server
  let originUrl: string
  let otherUrl: string
  let secureUrl: string
  let proxyUrl: string
  let certificate: string
  let forwarded: { url: string; auth?: string }[]
  let tunnels: { url: string; auth?: string }[]
  let originHeaders: http.IncomingHttpHeaders[]
  const tunnelSockets = new Set<net.Socket>()
  const originalEnv: Record<string, string | undefined> = {}

  beforeAll(async () => {
    const keys = await new Promise<pem.CertificateCreationResult>(
      (resolve, reject) =>
        pem.createCertificate(
          { days: 1, selfSigned: true, commonName: 'localhost' },
          (err, result) => (err ? reject(err) : resolve(result))
        )
    )
    certificate = keys.certificate
    const handleOrigin: http.RequestListener = (req, res) => {
      originHeaders.push(req.headers)
      if (req.url === '/redirect-secure')
        res.writeHead(302, { location: `${secureUrl}/end` }).end()
      else if (req.url === '/redirect-other')
        res.writeHead(302, { location: `${otherUrl}/end` }).end()
      else if (req.url === '/redirect-origin')
        res.writeHead(302, { location: `${originUrl}/end` }).end()
      else if (req.url === '/set-cookie')
        res
          .writeHead(302, {
            location: '/check-cookie',
            'set-cookie': 'sid=from-origin; Path=/'
          })
          .end()
      else if (req.url === '/check-cookie')
        res.end(JSON.stringify({ cookie: req.headers.cookie || '' }))
      else res.end('origin')
    }
    origin = http.createServer(handleOrigin)
    other = http.createServer(handleOrigin)
    secureOrigin = https.createServer(
      { key: keys.clientKey, cert: keys.certificate },
      handleOrigin
    )
    for (const server of [origin, other, secureOrigin])
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
    originUrl = `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}`
    otherUrl = `http://127.0.0.1:${(other.address() as net.AddressInfo).port}`
    secureUrl = `https://localhost:${(secureOrigin.address() as net.AddressInfo).port}`
    proxy = http.createServer((req, res) => {
      forwarded.push({
        url: req.url!,
        auth: req.headers['proxy-authorization']
      })
      const target = new URL(req.url!)
      // Refuse any non-loopback destination; tests never touch production.
      if (target.hostname !== '127.0.0.1') return void res.writeHead(403).end()
      const headers = { ...req.headers }
      delete headers['proxy-authorization']
      delete headers['proxy-connection']
      const upstream = http.request(
        target,
        { method: req.method, headers, agent: false },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode!, upstreamRes.headers)
          upstreamRes.pipe(res)
        }
      )
      upstream.on('error', () => res.writeHead(502).end())
      req.pipe(upstream)
    })
    proxy.on('connect', (req, client, head) => {
      tunnels.push({ url: req.url!, auth: req.headers['proxy-authorization'] })
      const [host, port] = req.url!.split(':')
      if (host !== 'localhost' && host !== '127.0.0.1')
        return void client.destroy()
      const upstream = net.connect(Number(port), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        client.pipe(upstream).pipe(client)
      })
      tunnelSockets.add(client as net.Socket)
      tunnelSockets.add(upstream)
      client.on('close', () => tunnelSockets.delete(client as net.Socket))
      upstream.on('close', () => tunnelSockets.delete(upstream))
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`
  })

  beforeEach(() => {
    forwarded = []
    tunnels = []
    originHeaders = []
    for (const key of proxyKeys) {
      originalEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of proxyKeys) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
  })

  afterAll(async () => {
    for (const socket of tunnelSockets) socket.destroy()
    for (const server of [origin, other, secureOrigin, proxy])
      server.closeAllConnections()
    await Promise.all(
      [origin, other, secureOrigin, proxy].map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve()))
          )
      )
    )
  })

  it('forwards HTTP requests through HTTP_PROXY', async () => {
    process.env.HTTP_PROXY = proxyUrl
    const response = await createHttpClient(originUrl).get('/test')
    expect(response.data).toBe('origin')
    expect(forwarded).toEqual([{ url: `${originUrl}/test` }])
  })

  it('preserves origin-form paths beginning with double slashes', async () => {
    process.env.HTTP_PROXY = proxyUrl
    const response = await createHttpClient(originUrl).get(
      `${originUrl}//attacker.invalid/path`
    )
    expect(response.data).toBe('origin')
    expect(forwarded.map((entry) => entry.url)).toEqual([
      `${originUrl}//attacker.invalid/path`
    ])
  })

  it('keeps forward proxy credentials on the proxy hop only', async () => {
    process.env.HTTP_PROXY = proxyUrl.replace(
      '://',
      '://proxy-user:proxy-pass@'
    )
    await createHttpClient(originUrl).get('/test', {
      headers: { Authorization: 'Bearer origin-token' }
    })
    expect(forwarded[0].auth).toBe(
      `Basic ${Buffer.from('proxy-user:proxy-pass').toString('base64')}`
    )
    expect(originHeaders[0]['proxy-authorization']).toBeUndefined()
    expect(originHeaders[0].authorization).toBe('Bearer origin-token')
  })

  it('uses lowercase precedence and ALL_PROXY fallback', async () => {
    process.env.HTTP_PROXY = 'http://127.0.0.1:1'
    process.env.http_proxy = proxyUrl
    await createHttpClient(originUrl).get('/lower')
    delete process.env.HTTP_PROXY
    delete process.env.http_proxy
    process.env.all_proxy = proxyUrl
    await createHttpClient(originUrl).get('/fallback')
    expect(forwarded.map((entry) => entry.url)).toEqual([
      `${originUrl}/lower`,
      `${originUrl}/fallback`
    ])
  })

  it('honours NO_PROXY host and port, including lowercase precedence', async () => {
    process.env.HTTP_PROXY = proxyUrl
    process.env.NO_PROXY = '*'
    process.env.no_proxy = `127.0.0.1:${new URL(originUrl).port}`
    await createHttpClient(originUrl).get('/direct')
    await createHttpClient(otherUrl).get('/proxied')
    expect(forwarded.map((entry) => entry.url)).toEqual([`${otherUrl}/proxied`])
  })

  it('re-evaluates NO_PROXY on every redirect in both directions', async () => {
    process.env.HTTP_PROXY = proxyUrl
    process.env.NO_PROXY = `127.0.0.1:${new URL(otherUrl).port}`
    await createHttpClient(originUrl).get('/redirect-other')
    expect(forwarded.map((entry) => entry.url)).toEqual([
      `${originUrl}/redirect-other`
    ])
    forwarded = []
    await createHttpClient(otherUrl).get('/redirect-origin')
    expect(forwarded.map((entry) => entry.url)).toEqual([`${originUrl}/end`])
  })

  it('reselects protocol proxies on an HTTP to HTTPS redirect', async () => {
    process.env.HTTP_PROXY = proxyUrl.replace('://', '://http-user:http-pass@')
    process.env.HTTPS_PROXY = proxyUrl.replace('://', '://tls-user:tls-pass@')
    const client = createHttpClient(
      originUrl,
      new https.Agent({ ca: certificate })
    )
    await client.get('/redirect-secure', {
      headers: { Authorization: 'Bearer origin-token' }
    })
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0].auth).toBe(
      `Basic ${Buffer.from('http-user:http-pass').toString('base64')}`
    )
    expect(tunnels).toHaveLength(1)
    expect(tunnels[0].auth).toBe(
      `Basic ${Buffer.from('tls-user:tls-pass').toString('base64')}`
    )
    expect(originHeaders[1].authorization).toBeUndefined()
    expect(originHeaders[1]['proxy-authorization']).toBeUndefined()
  })

  it('uses CONNECT with custom CA for origin TLS and isolates proxy credentials', async () => {
    process.env.HTTPS_PROXY = proxyUrl.replace(
      '://',
      '://proxy-user:proxy-pass@'
    )
    const client = new RequestClient(secureUrl, { ca: certificate })
    await client.get('/secure', 'origin-token', 'text/plain')
    expect(tunnels).toEqual([
      {
        url: `localhost:${new URL(secureUrl).port}`,
        auth: `Basic ${Buffer.from('proxy-user:proxy-pass').toString('base64')}`
      }
    ])
    expect(originHeaders[0]['proxy-authorization']).toBeUndefined()
    expect(originHeaders[0].authorization).toBe('Bearer origin-token')
    await expect(
      createHttpClient(secureUrl).get('/untrusted')
    ).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  })

  it('uses lowercase HTTPS_PROXY and ALL_PROXY fallback for CONNECT', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
    process.env.https_proxy = proxyUrl
    const client = createHttpClient(
      secureUrl,
      new https.Agent({ ca: certificate })
    )
    await client.get('/lower')
    delete process.env.HTTPS_PROXY
    delete process.env.https_proxy
    process.env.ALL_PROXY = proxyUrl
    await client.get('/fallback')
    expect(tunnels).toHaveLength(2)
  })

  it('honours NO_PROXY on an HTTPS target without leaking proxy headers', async () => {
    process.env.HTTPS_PROXY = proxyUrl
    process.env.NO_PROXY = `localhost:${new URL(secureUrl).port}`
    const client = createHttpClient(
      secureUrl,
      new https.Agent({ ca: certificate })
    )
    await client.get('/direct', {
      headers: { 'Proxy-Authorization': 'Basic test' }
    })
    expect(tunnels).toHaveLength(0)
    expect(originHeaders[0]['proxy-authorization']).toBeUndefined()
  })

  it('does not send an explicit proxy authorization header to an HTTPS origin', async () => {
    process.env.HTTPS_PROXY = proxyUrl
    await createHttpClient(secureUrl, new https.Agent({ ca: certificate })).get(
      '/secure',
      {
        headers: { 'Proxy-Authorization': 'Basic explicitly-provided' }
      }
    )
    expect(tunnels[0].auth).toBe('Basic explicitly-provided')
    expect(originHeaders[0]['proxy-authorization']).toBeUndefined()
  })

  it('does not send origin authorization on a failed CONNECT', async () => {
    const rejectProxy = http.createServer()
    rejectProxy.on('connect', (req, socket) => {
      expect(req.headers.authorization).toBeUndefined()
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'
      )
    })
    await new Promise<void>((resolve) =>
      rejectProxy.listen(0, '127.0.0.1', resolve)
    )
    process.env.HTTPS_PROXY = `http://127.0.0.1:${(rejectProxy.address() as net.AddressInfo).port}`
    try {
      const response = await createHttpClient(secureUrl).get('/secure', {
        headers: { Authorization: 'Bearer origin-token' },
        validateStatus: () => true
      })
      expect(response.status).toBe(407)
      expect(originHeaders).toHaveLength(0)
    } finally {
      rejectProxy.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        rejectProxy.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })

  it('keeps SAS9 cookies during its manual same-origin redirect through a proxy', async () => {
    process.env.HTTPS_PROXY = proxyUrl
    const client = new Sas9RequestClient(secureUrl, { ca: certificate })
    const response = await client.get<{ cookie: string }>(
      '/set-cookie',
      undefined
    )
    expect(response.result.cookie).toBe('sid=from-origin')
    expect(tunnels).toHaveLength(2)
  })

  it('does not change Node global agents for unrelated requests', async () => {
    process.env.HTTP_PROXY = proxyUrl
    const httpAgent = http.globalAgent
    const httpsAgent = https.globalAgent
    const originalAddRequest = (httpAgent as any).addRequest
    await createHttpClient(originUrl).get('/proxied')
    const direct = await new Promise<string>((resolve, reject) => {
      http
        .get(`${originUrl}/direct`, (res) => {
          res.setEncoding('utf8')
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve(body))
        })
        .on('error', reject)
    })
    expect(direct).toBe('origin')
    expect(forwarded.map((entry) => entry.url)).toEqual([
      `${originUrl}/proxied`
    ])
    expect(http.globalAgent).toBe(httpAgent)
    expect(https.globalAgent).toBe(httpsAgent)
    expect((http.globalAgent as any).addRequest).toBe(originalAddRequest)
  })
})
