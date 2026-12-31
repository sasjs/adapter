/** @jest-environment jsdom */
import { createServer, IncomingHttpHeaders, Server } from 'http'
import { RequestClient } from '../request/RequestClient'
import { captureMockReadiness } from '../request/mockReadiness'
import * as httpFactory from '../utils/createHttpClient'

describe('mock readiness with real fetch transport', () => {
  let server: Server
  let origin: string
  let release: (value: unknown) => void
  const bodies: string[] = []
  const receivedHeaders: IncomingHttpHeaders[] = []

  beforeEach(async () => {
    bodies.length = 0
    receivedHeaders.length = 0
    server = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', '*')
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end()
        return
      }
      receivedHeaders.push(req.headers)
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString())
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as any).port}`
    // Scope detection inspects script URLs; no script needs to be loaded.
    jest
      .spyOn(document, 'scripts', 'get')
      .mockReturnValue([
        { src: `${origin}/demo/host/boot.js` }
      ] as unknown as HTMLCollectionOf<HTMLScriptElement>)
    ;(window as any).__sasjsMockReady = new Promise((resolve) => {
      release = resolve
    })
    jest
      .spyOn(httpFactory, 'createHttpClient')
      .mockImplementation((baseURL, httpsAgent, mockReadiness) => {
        const client = new httpFactory.HttpTransport(
          baseURL,
          httpsAgent,
          mockReadiness
        )
        return client
      })
  })

  afterEach(async () => {
    release({})
    delete (window as any).__sasjsMockReady
    jest.restoreAllMocks()
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('transforms JSON with nested dates once before caller mutations', async () => {
    const client = new RequestClient(`${origin}/demo`)
    const date = new Date('2020-01-01T00:00:00.000Z')
    const body = [{ date }]
    const pending = client.post('/resource', body, undefined)
    date.setUTCFullYear(2025)
    body.push({ date: new Date('2030-01-01T00:00:00.000Z') })
    release({})
    await pending
    expect(JSON.parse(bodies[0])).toEqual([
      { date: '2020-01-01T00:00:00.000Z' }
    ])
  })

  it('serializes URLSearchParams before caller mutations', async () => {
    const client = new RequestClient(`${origin}/demo`)
    const body = new URLSearchParams({ value: 'original' })
    const pending = client.post(
      '/resource',
      body,
      undefined,
      'application/x-www-form-urlencoded'
    )
    body.set('value', 'changed')
    release({})
    await pending
    expect(bodies[0]).toBe('value=original')
  })

  it('runs custom body and query serialization exactly once', async () => {
    const client = new RequestClient(`${origin}/demo`)
    const http = (client as any).httpClient
    const transform = jest.fn((body) => JSON.stringify(body))
    const serialize = jest.fn(() => 'key=value')
    const pending = http.post(
      '/resource',
      { value: 'original' },
      {
        transformRequest: [transform],
        params: { key: 'value' },
        paramsSerializer: { serialize },
        headers: { 'Content-Type': 'application/json' }
      }
    )
    expect(transform).toHaveBeenCalledTimes(1)
    expect(serialize).toHaveBeenCalledTimes(0)
    release({})
    await pending
    expect(transform).toHaveBeenCalledTimes(1)
    expect(serialize).toHaveBeenCalledTimes(1)
    expect(bodies[0]).toBe('{"value":"original"}')
  })

  it('preserves the XSRF cookie captured before waiting for fetch dispatch', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    try {
      const client = new RequestClient(`${origin}/demo`)
      const http = (client as any).httpClient
      const pending = http.post('/resource', 'body', { withXSRFToken: true })
      document.cookie = 'XSRF-TOKEN=after; path=/'
      release({})
      await pending
      expect(receivedHeaders[0]['x-xsrf-token']).toBe('before')
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('does not acquire a newly created XSRF cookie while waiting', async () => {
    document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: true
      })
      document.cookie = 'XSRF-TOKEN=late; path=/'
      release({})
      await pending
      expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('preserves an explicit XSRF header when the original cookie is absent', async () => {
    document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: true,
        headers: { 'X-XSRF-TOKEN': 'explicit' }
      })
      document.cookie = 'XSRF-TOKEN=late; path=/'
      release({})
      await pending
      expect(receivedHeaders[0]['x-xsrf-token']).toBe('explicit')
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('does not inject a default XSRF token for a cross-origin target', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body')
      release({})
      await pending
      expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('keeps explicitly disabled XSRF injection disabled', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: false
      })
      release({})
      await pending
      expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('freezes the XSRF cookie for a functional policy while calling it once at dispatch', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    const policy = jest.fn(() => true)
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: policy
      })
      expect(policy).not.toHaveBeenCalled()
      document.cookie = 'XSRF-TOKEN=after; path=/'
      release({})
      await pending
      expect(policy).toHaveBeenCalledTimes(1)
      expect(receivedHeaders[0]['x-xsrf-token']).toBe('before')
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('respects an XSRF callback that replaces headers', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    const policy = (config: any) => {
      config.headers = { 'X-Another': 'value' }
      return true
    }
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: policy
      })
      release({})
      await pending
      expect(receivedHeaders[0]['x-another']).toBe('value')
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('passes functional XSRF policies their resolved URL once and honors false', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    const policy = jest.fn((_config: any) => false)
    const serialize = jest.fn(() => 'q=original')
    try {
      const client = new RequestClient(`${origin}/demo`)
      const pending = (client as any).httpClient.post('/resource', 'body', {
        withXSRFToken: policy,
        params: { q: 'original' },
        paramsSerializer: { serialize }
      })
      expect(serialize).not.toHaveBeenCalled()
      release({})
      await pending
      expect(policy).toHaveBeenCalledTimes(1)
      expect(policy.mock.calls[0][0].url).toBe(
        `${origin}/demo/resource?q=original`
      )
      expect(serialize).toHaveBeenCalledTimes(1)
      expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
    } finally {
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it.each(['default', 'true', 'callback'])(
    'does not send the captured XSRF cookie to a new cross-origin base (%s)',
    async (policy) => {
      document.cookie = 'XSRF-TOKEN=before; path=/'
      const base = document.createElement('base')
      base.href = `${location.origin}/demo/`
      document.head.appendChild(base)
      const client = httpFactory.createHttpClient('', undefined, {
        promise: (window as any).__sasjsMockReady,
        scope: new URL(`${location.origin}/demo/`)
      })
      try {
        const pending = client.post('resource', 'body', {
          withXSRFToken:
            policy === 'default'
              ? undefined
              : policy === 'true'
                ? true
                : () => true
        })
        base.href = `${origin}/demo/`
        release({})
        await pending
        expect(bodies).toHaveLength(1)
        expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
      } finally {
        base.remove()
        document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
      }
    }
  )

  it('checks a base changed by the query serializer before injecting XSRF', async () => {
    document.cookie = 'XSRF-TOKEN=before; path=/'
    const base = document.createElement('base')
    base.href = `${location.origin}/demo/`
    document.head.appendChild(base)
    const client = httpFactory.createHttpClient('', undefined, {
      promise: (window as any).__sasjsMockReady,
      scope: new URL(`${location.origin}/demo/`)
    })
    try {
      const pending = client.post('resource', 'body', {
        withXSRFToken: true,
        params: { q: 'x' },
        paramsSerializer: {
          serialize: () => {
            base.href = `${origin}/demo/`
            return 'q=x'
          }
        }
      })
      release({})
      await pending
      expect(bodies).toHaveLength(1)
      expect(receivedHeaders[0]['x-xsrf-token']).toBeUndefined()
    } finally {
      base.remove()
      document.cookie = 'XSRF-TOKEN=; max-age=0; path=/'
    }
  })

  it('snapshots a mutable ArrayBuffer before waiting', async () => {
    const client = new RequestClient(`${origin}/demo`)
    const buffer = Uint8Array.from('original', (char) => char.charCodeAt(0))
    const pending = client.post(
      '/resource',
      buffer.buffer,
      undefined,
      'application/octet-stream'
    )
    buffer.set(Uint8Array.from('changed!', (char) => char.charCodeAt(0)))
    release({})
    await pending
    expect(bodies[0]).toBe('original')
  })

  it('sends the FormData as it was when dispatched, even if mutated during readiness', async () => {
    const client = new RequestClient(`${origin}/demo`)
    const form = new FormData()
    form.append('value', 'original')
    const pending = client.post(
      '/resource',
      form,
      undefined,
      'multipart/form-data'
    )
    form.set('value', 'changed')
    release({})
    await pending
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('original')
    expect(bodies[0]).not.toContain('changed')
  })
})
