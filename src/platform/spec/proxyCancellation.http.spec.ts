import * as http from 'node:http'
import * as https from 'node:https'
import * as pem from 'pem'
import * as net from 'node:net'
import { AddressInfo } from 'node:net'
import { getEventListeners } from 'node:events'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { createHttpClient } from '../../utils/createHttpClient'

describe('HTTPS proxy CONNECT cancellation', () => {
  let proxy: http.Server
  let proxyUrl: string
  let connected: Promise<net.Socket>
  let connections: Set<net.Socket>
  let targets: Map<string, net.Socket>
  let saved: Record<string, string | undefined>
  const keys = [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy'
  ]

  beforeEach(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    for (const key of keys) delete process.env[key]
    connections = new Set()
    targets = new Map()
    let accept!: (socket: net.Socket) => void
    connected = new Promise((resolve) => {
      accept = resolve
    })
    proxy = http.createServer()
    proxy.on('connect', (request, socket) => {
      const client = socket as net.Socket
      connections.add(client)
      targets.set(request.url!, client)
      client.on('close', () => connections.delete(client))
      // CONNECT sockets are detached from HTTP's normal close handling.
      // Read the peer EOF and complete our half-close before asserting close.
      client.on('end', () => client.end())
      setImmediate(() => client.resume())
      accept(client)
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    process.env.HTTPS_PROXY = proxyUrl
  })

  afterEach(async () => {
    for (const socket of connections) socket.destroy()
    proxy.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  const bounded = <T>(promise: Promise<T>, ms = 1000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('probe deadline exceeded')),
          ms
        )
      })
    ]).finally(() => clearTimeout(timer))
  }

  it('rejects on timeout and closes the pending CONNECT socket', async () => {
    const pending = createHttpClient('https://localhost:12345').get('/slow', {
      timeout: 80
    })
    const result = bounded(pending).then(
      () => 'resolved',
      (err) => err.code || err.message
    )
    const socket = await bounded(connected)
    const closed = socket.destroyed
      ? Promise.resolve()
      : new Promise<void>((resolve) => socket.once('close', () => resolve()))
    expect(await result).toBe('ECONNABORTED')
    await expect(bounded(closed)).resolves.toBeUndefined()
  })

  it.each(['synchronous', 'microtask'])(
    'survives abort at CONNECT handoff: %s',
    async (mode) => {
      const controller = new AbortController()
      const original = HttpsProxyAgent.prototype.connect
      const spy = jest
        .spyOn(HttpsProxyAgent.prototype, 'connect')
        .mockImplementation(function (
          this: HttpsProxyAgent<string>,
          req,
          opts
        ) {
          req.once('proxyConnect', () => {
            if (mode === 'synchronous') controller.abort()
            else queueMicrotask(() => queueMicrotask(() => controller.abort()))
          })
          return original.call(this, req, opts)
        })
      try {
        const pending = createHttpClient('https://localhost:12345').get(
          '/race',
          { signal: controller.signal }
        )
        const result = bounded(pending).then(
          () => 'resolved',
          (err) => err.code || err.message
        )
        const socket = await bounded(connected)
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        expect(await result).toBe('ERR_CANCELED')
        await bounded(new Promise<void>((resolve) => setTimeout(resolve, 40)))
      } finally {
        spy.mockRestore()
      }
    }
  )

  it('rejects a pre-aborted signal without contacting the proxy', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      createHttpClient('https://localhost:12345').get('/pre', {
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(connections.size).toBe(0)
  })

  it('isolates parallel CONNECT cancellations', async () => {
    const controllers = Array.from({ length: 3 }, () => new AbortController())
    const requests = controllers.map((controller, i) =>
      createHttpClient(`https://localhost:${12345 + i}`)
        .get('/parallel', { signal: controller.signal })
        .then(
          () => 'resolved',
          (err) => err.code
        )
    )
    await bounded(
      new Promise<void>((resolve) => {
        if (connections.size === 3) return resolve()
        const onConnect = () => {
          if (connections.size === 3) {
            proxy.removeListener('connect', onConnect)
            resolve()
          }
        }
        proxy.on('connect', onConnect)
      })
    )
    const sockets = controllers.map((_, i) =>
      targets.get(`localhost:${12345 + i}`)!
    )
    const closed = sockets.map(
      (socket) =>
        new Promise<void>((resolve) => socket.once('close', () => resolve()))
    )
    controllers[0].abort()
    expect(await bounded(requests[0])).toBe('ERR_CANCELED')
    await bounded(closed[0])
    expect(sockets[1].destroyed).toBe(false)
    expect(sockets[2].destroyed).toBe(false)
    controllers[1].abort()
    controllers[2].abort()
    expect(await bounded(Promise.all(requests))).toEqual([
      'ERR_CANCELED',
      'ERR_CANCELED',
      'ERR_CANCELED'
    ])
    await bounded(Promise.all(closed))
  })

  it.each(['timeout', 'abort'])(
    'cancels a stalled CONNECT via HTTPS proxy: %s',
    async (mode) => {
      const keys = await new Promise<pem.CertificateCreationResult>(
        (resolve, reject) =>
          pem.createCertificate(
            { days: 1, selfSigned: true, commonName: 'localhost' },
            (err, result) => (err ? reject(err) : resolve(result))
          )
      )
      const secureProxy = https.createServer({
        key: keys.clientKey,
        cert: keys.certificate
      })
      const sockets = new Set<net.Socket>()
      const gotConnect = new Promise<net.Socket>((resolve) =>
        secureProxy.on('connect', (_req, socket) => {
          const client = socket as net.Socket
          sockets.add(client)
          client.on('close', () => sockets.delete(client))
          client.on('end', () => client.end())
          setImmediate(() => client.resume())
          resolve(client)
        })
      )
      await new Promise<void>((resolve) =>
        secureProxy.listen(0, '127.0.0.1', resolve)
      )
      // The proxy agent uses the Node CA trust store for the proxy TLS connection.
      // Trust only this ephemeral loopback certificate, without changing globals.
      // Its socket options come from the agent, so inject the proxy CA at that seam.
      const originalConnect = HttpsProxyAgent.prototype.connect
      const spy = jest
        .spyOn(HttpsProxyAgent.prototype, 'connect')
        .mockImplementation(function (
          this: HttpsProxyAgent<string>,
          req,
          opts
        ) {
          this.connectOpts.ca = keys.certificate
          return originalConnect.call(this, req, opts)
        })
      const controller = new AbortController()
      try {
        process.env.HTTPS_PROXY = `https://localhost:${(secureProxy.address() as AddressInfo).port}`
        const pending = createHttpClient('https://localhost:12345').get(
          '/secure-proxy',
          { signal: controller.signal, timeout: mode === 'timeout' ? 250 : 0 }
        )
        const result = bounded(pending).then(
          () => 'resolved',
          (err) => err.code || err.message
        )
        const socket = await bounded(gotConnect)
        const closed = new Promise<void>((resolve) =>
          socket.once('close', () => resolve())
        )
        if (mode === 'abort') controller.abort()
        expect(await result).toBe(
          mode === 'abort' ? 'ERR_CANCELED' : 'ECONNABORTED'
        )
        await bounded(closed)
      } finally {
        spy.mockRestore()
        for (const socket of sockets) socket.destroy()
        secureProxy.closeAllConnections()
        await new Promise<void>((resolve) => secureProxy.close(() => resolve()))
      }
    }
  )

  it('keeps the timeout as socket-idle, not a total tunnel deadline', async () => {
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
        let sent = 0
        const timer = setInterval(() => {
          res.write('x')
          if (++sent === 8) {
            clearInterval(timer)
            res.end()
          }
        }, 50)
        res.on('close', () => clearInterval(timer))
      }
    )
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    proxy.removeAllListeners('connect')
    proxy.on('connect', (req, client, head) => {
      const expected = `localhost:${(origin.address() as AddressInfo).port}`
      if (req.url !== expected) return void client.destroy()
      const upstream = net.connect(
        (origin.address() as AddressInfo).port,
        '127.0.0.1',
        () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length) upstream.write(head)
          client.pipe(upstream).pipe(client)
        }
      )
      connections.add(client as net.Socket)
      connections.add(upstream)
      client.on('close', () => connections.delete(client as net.Socket))
      upstream.on('close', () => connections.delete(upstream))
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    })
    try {
      const url = `https://localhost:${(origin.address() as AddressInfo).port}`
      const response = await bounded(
        createHttpClient(url, new https.Agent({ ca: keys.certificate })).get(
          '/stream',
          { timeout: 220 }
        )
      )
      expect(response.data).toBe('xxxxxxxx')
    } finally {
      for (const socket of connections) socket.destroy()
      origin.closeAllConnections()
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })

  it('removes caller abort listeners after cancellation and timeout', async () => {
    const controllers = [new AbortController(), new AbortController()]
    const baseline = controllers.map(
      ({ signal }) => getEventListeners(signal, 'abort').length
    )
    const requests = controllers.map(({ signal }, i) =>
      createHttpClient(`https://localhost:${12345 + i}`)
        .get('/cleanup', { signal, timeout: i ? 120 : 0 })
        .then(
          () => 'resolved',
          (err) => err.code
        )
    )
    await bounded(
      new Promise<void>((resolve) => {
        const onConnect = () => {
          if (connections.size === 2) {
            proxy.removeListener('connect', onConnect)
            resolve()
          }
        }
        proxy.on('connect', onConnect)
      })
    )
    controllers[0].abort()
    expect(await bounded(Promise.all(requests))).toEqual([
      'ERR_CANCELED',
      'ECONNABORTED'
    ])
    expect(
      controllers.map(({ signal }) => getEventListeners(signal, 'abort').length)
    ).toEqual(baseline)
  })

  it('rejects on abort and closes the pending CONNECT socket', async () => {
    const controller = new AbortController()
    const pending = createHttpClient('https://localhost:12345').get('/slow', {
      signal: controller.signal
    })
    const result = bounded(pending).then(
      () => 'resolved',
      (err) => err.code || err.message
    )
    const socket = await bounded(connected)
    const closed = socket.destroyed
      ? Promise.resolve()
      : new Promise<void>((resolve) => socket.once('close', () => resolve()))
    controller.abort()
    expect(await result).toBe('ERR_CANCELED')
    await expect(bounded(closed)).resolves.toBeUndefined()
  })
})
