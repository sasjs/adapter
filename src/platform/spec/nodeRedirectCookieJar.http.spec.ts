import * as http from 'node:http'
import * as https from 'node:https'
import * as pem from 'pem'
import { AddressInfo } from 'node:net'
import { CookieJar } from 'tough-cookie'
import { nodeHttpRequest } from '..'

describe('Node redirect cookie jar boundaries', () => {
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

  it('applies tough-cookie domain, path, Secure, and port rules for each destination', () => {
    const jar = new CookieJar(undefined, { allowSecureOnLocal: false })
    jar.setCookieSync(
      'domain=yes; Domain=example.test; Path=/app',
      'https://example.test:111/app/login'
    )
    jar.setCookieSync(
      'host=yes; Path=/app',
      'https://example.test:111/app/login'
    )
    jar.setCookieSync(
      'secure=yes; Secure; Path=/app',
      'https://example.test:111/app/login'
    )
    jar.setCookieSync(
      'wrongPath=no; Path=/other',
      'https://example.test:111/app/login'
    )
    expect(jar.getCookieStringSync('https://example.test:222/app/page')).toBe(
      'domain=yes; host=yes; secure=yes'
    )
    expect(jar.getCookieStringSync('http://example.test:222/app/page')).toBe(
      'domain=yes; host=yes'
    )
    expect(jar.getCookieStringSync('https://child.example.test/app/page')).toBe(
      'domain=yes'
    )
    expect(jar.getCookieStringSync('https://evil-example.test/app/page')).toBe(
      ''
    )
    expect(jar.getCookieStringSync('https://example.test/app2')).toBe('')
  })

  it('reselects jar cookies by path when following a same-origin redirect', async () => {
    const seen: (string | undefined)[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.headers.cookie)
      if (req.url === '/start')
        res
          .writeHead(302, {
            location: '/destination',
            'set-cookie': 'new=value; Path=/destination'
          })
          .end()
      else res.end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const jar = new CookieJar(undefined, { allowSecureOnLocal: false })
    jar.setCookieSync('start=only; Path=/start', origin)
    jar.setCookieSync('destination=only; Path=/destination', origin)
    jar.setCookieSync('secure=only; Secure; Path=/', origin)
    try {
      await nodeHttpRequest(`${origin}/start`, {
        cookieJar: jar,
        timeout: 1000
      })
      expect(seen).toEqual(['start=only', 'destination=only; new=value'])
      expect(seen[1]).toBe(jar.getCookieStringSync(`${origin}/destination`))
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  // Until the redirect trust policy changes, even a same-host port change is
  // cross-origin and must not expose the jar to the redirect destination.
  it('does not send jar cookies or explicit credentials to another port', async () => {
    let seen: http.IncomingHttpHeaders = {}
    const destination = http.createServer((req, res) => {
      seen = req.headers
      res.end('ok')
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const target = `http://127.0.0.1:${(destination.address() as AddressInfo).port}/target`
    const source = http.createServer((_req, res) => {
      res
        .writeHead(302, {
          location: target,
          'set-cookie': 'new=value; Path=/target'
        })
        .end()
    })
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
    const start = `http://127.0.0.1:${(source.address() as AddressInfo).port}/start`
    const jar = new CookieJar(undefined, { allowSecureOnLocal: false })
    jar.setCookieSync('matching=yes; Path=/target', start)
    jar.setCookieSync('wrongPath=no; Path=/start', start)
    jar.setCookieSync('secureOnly=no; Path=/; Secure', start)
    jar.setCookieSync('otherHost=no; Path=/', 'http://localhost/')
    try {
      await nodeHttpRequest(start, {
        cookieJar: jar,
        headers: { Cookie: 'explicit=secret', Authorization: 'Bearer secret' },
        timeout: 1000
      })
      expect(jar.getCookieStringSync(target)).toBe('matching=yes; new=value')
      expect(seen.cookie).toBeUndefined()
      expect(seen.authorization).toBeUndefined()
    } finally {
      for (const server of [source, destination]) server.closeAllConnections()
      await Promise.all(
        [source, destination].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    }
  })

  it('lets an untrusted same-host port neither receive nor poison the jar', async () => {
    let received: string | undefined
    const destination = http.createServer((req, res) => {
      received = req.headers.cookie
      res.writeHead(200, { 'set-cookie': 'victim=poison; Path=/' }).end()
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const target = `http://127.0.0.1:${(destination.address() as AddressInfo).port}/end`
    const source = http.createServer((_req, res) =>
      res.writeHead(302, { location: target }).end()
    )
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
    const start = `http://127.0.0.1:${(source.address() as AddressInfo).port}/start`
    const jar = new CookieJar()
    jar.setCookieSync('victim=original; Path=/', start)
    const getSpy = jest.spyOn(jar, 'getCookieStringSync')
    const setSpy = jest.spyOn(jar, 'setCookieSync')
    try {
      await nodeHttpRequest(start, { cookieJar: jar, timeout: 1000 })
      expect(received).toBeUndefined()
      expect(getSpy.mock.calls.map(([url]) => url)).toEqual([start])
      expect(setSpy).not.toHaveBeenCalled()
      expect(jar.getCookieStringSync(start)).toBe('victim=original')
    } finally {
      for (const server of [source, destination]) server.closeAllConnections()
      await Promise.all(
        [source, destination].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    }
  })

  it('does not query or mutate the jar on a different host, even when cookies match it', async () => {
    let seen: http.IncomingHttpHeaders = {}
    const destination = http.createServer((req, res) => {
      seen = req.headers
      res.writeHead(200, { 'set-cookie': 'victim=poison; Path=/' }).end('ok')
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.2', resolve)
    )
    const target = `http://127.0.0.2:${(destination.address() as AddressInfo).port}/end`
    const source = http.createServer((_req, res) =>
      res.writeHead(302, { location: target }).end()
    )
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
    const start = `http://127.0.0.1:${(source.address() as AddressInfo).port}/start`
    const jar = new CookieJar()
    jar.setCookieSync('victim=original; Path=/', target)
    const getSpy = jest.spyOn(jar, 'getCookieStringSync')
    const setSpy = jest.spyOn(jar, 'setCookieSync')
    try {
      await nodeHttpRequest(start, {
        cookieJar: jar,
        headers: { Cookie: 'explicit=secret', Authorization: 'Bearer secret' },
        timeout: 1000
      })
      expect(seen.cookie).toBeUndefined()
      expect(seen.authorization).toBeUndefined()
      expect(getSpy.mock.calls.map(([url]) => url)).toEqual([start])
      expect(setSpy).not.toHaveBeenCalled()
      expect(jar.getCookieStringSync(target)).toBe('victim=original')
    } finally {
      for (const server of [source, destination]) server.closeAllConnections()
      await Promise.all(
        [source, destination].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    }
  })

  it('does not query or mutate the jar after an HTTPS-to-HTTP downgrade', async () => {
    const keys = await new Promise<pem.CertificateCreationResult>(
      (resolve, reject) =>
        pem.createCertificate(
          { days: 1, selfSigned: true, commonName: 'localhost' },
          (err, result) => (err ? reject(err) : resolve(result))
        )
    )
    let seen: http.IncomingHttpHeaders = {}
    const destination = http.createServer((req, res) => {
      seen = req.headers
      res.writeHead(200, { 'set-cookie': 'victim=poison; Path=/' }).end('ok')
    })
    await new Promise<void>((resolve) =>
      destination.listen(0, '127.0.0.1', resolve)
    )
    const target = `http://127.0.0.1:${(destination.address() as AddressInfo).port}/end`
    const source = https.createServer(
      { key: keys.clientKey, cert: keys.certificate },
      (_req, res) => res.writeHead(302, { location: target }).end()
    )
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
    const start = `https://127.0.0.1:${(source.address() as AddressInfo).port}/start`
    const jar = new CookieJar()
    jar.setCookieSync('victim=original; Path=/', start)
    jar.setCookieSync('secureOnly=secret; Path=/; Secure', start)
    const getSpy = jest.spyOn(jar, 'getCookieStringSync')
    const setSpy = jest.spyOn(jar, 'setCookieSync')
    const agent = new https.Agent({
      ca: keys.certificate,
      servername: 'localhost'
    })
    try {
      await nodeHttpRequest(
        start,
        {
          cookieJar: jar,
          headers: {
            Cookie: 'explicit=secret',
            Authorization: 'Bearer secret'
          },
          timeout: 1000
        },
        agent
      )
      expect(seen.cookie).toBeUndefined()
      expect(seen.authorization).toBeUndefined()
      expect(getSpy.mock.calls.map(([url]) => url)).toEqual([start])
      expect(setSpy).not.toHaveBeenCalled()
      expect(jar.getCookieStringSync(start)).toContain('victim=original')
    } finally {
      agent.destroy()
      for (const server of [source, destination]) server.closeAllConnections()
      await Promise.all(
        [source, destination].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    }
  })
})
