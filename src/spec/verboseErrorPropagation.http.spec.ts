import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { RequestClient } from '../request/RequestClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'
import { HttpError, HttpResponse } from '../types'
import { MockReadinessError } from '../types/errors/MockReadinessError'
import { createHttpClient } from '../utils/createHttpClient'

class TestClient extends RequestClient {
  get transport() {
    return this.httpClient
  }
}

describe('RequestClient verbose error propagation', () => {
  let server: Server
  let baseUrl: string
  let requests: string[]

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests.push(req.url || '')
      const status = Number(req.url?.slice(1))
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  beforeEach(() => {
    requests = []
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  })

  describe.each(['node', 'fetch'] as const)('%s transport', (adapter) => {
    const makeClient = () => {
      const client = new TestClient(baseUrl)
      if (adapter === 'fetch') client.transport.defaults.adapter = 'fetch'
      return client
    }

    it('rejects HTTP 402 with the default verbose callback', async () => {
      const client = makeClient()
      const log = jest.spyOn(console, 'info').mockImplementation(() => {})
      client.enableVerboseMode()

      await expect(client.get('/402', undefined)).rejects.toMatchObject({
        isHttpError: true,
        response: { status: 402 }
      })
      expect(log).toHaveBeenCalled()
      expect(requests).toEqual(['/402'])
    })

    it('rejects HTTP 402 when a custom verbose error callback returns the error', async () => {
      const client = makeClient()
      const onError = jest.fn((error: HttpError) => error)
      client.enableVerboseMode((response) => response, onError)

      const failure = await client
        .get('/402', undefined)
        .catch((error) => error)
      expect(failure).toMatchObject({ response: { status: 402 } })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(failure).toBe(onError.mock.calls[0][0])
      expect(requests).toEqual(['/402'])
    })

    it('propagates a different error returned by a custom callback', async () => {
      const client = makeClient()
      const replacement = new HttpError('replacement')
      const onError = jest.fn((_error: HttpError) => replacement)
      client.enableVerboseMode((response) => response, onError)

      await expect(client.get('/402', undefined)).rejects.toBe(replacement)
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('propagates an error thrown by a custom callback', async () => {
      const client = makeClient()
      const replacement = new HttpError('thrown')
      const onError = jest.fn((_error: HttpError): HttpError => {
        throw replacement
      })
      client.enableVerboseMode((response) => response, onError)

      await expect(client.get('/402', undefined)).rejects.toBe(replacement)
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('propagates a rejected promise returned by a JavaScript callback', async () => {
      const client = makeClient()
      const replacement = new HttpError('rejected')
      const onError = jest.fn((_error: HttpError) =>
        Promise.reject(replacement)
      )
      // The public TypeScript callback remains synchronous; JS can return a promise.
      client.enableVerboseMode(
        (response) => response,
        onError as unknown as (error: HttpError) => HttpError
      )

      await expect(client.get('/402', undefined)).rejects.toBe(replacement)
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('rejects with an error asynchronously returned by a JavaScript callback', async () => {
      const client = makeClient()
      const replacement = new HttpError('async replacement')
      const onError = jest.fn(async (_error: HttpError) => replacement)
      client.enableVerboseMode(
        (response) => response,
        onError as unknown as (error: HttpError) => HttpError
      )

      await expect(client.get('/402', undefined)).rejects.toBe(replacement)
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('passes normal responses through the success callback', async () => {
      const client = makeClient()
      const onSuccess = jest.fn((response: HttpResponse) => response)
      const onError = jest.fn((error: HttpError) => error)
      client.enableVerboseMode(onSuccess, onError)

      await expect(client.get('/200', undefined)).resolves.toMatchObject({
        status: 200,
        result: { status: 200 }
      })
      expect(onSuccess).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    })

    it('still permits direct HttpTransport response-interceptor recovery', async () => {
      const transport = createHttpClient(baseUrl)
      if (adapter === 'fetch') transport.defaults.adapter = 'fetch'
      const onError = jest.fn((error: HttpError) => error.response!)
      transport.interceptors.response.use(undefined, onError)

      await expect(transport.get('/402')).resolves.toMatchObject({
        status: 402,
        data: { status: 402 }
      })
      expect(onError).toHaveBeenCalledTimes(1)
    })
  })

  it('preserves SAS9 rejection with a custom verbose callback', async () => {
    const client = new Sas9RequestClient(baseUrl)
    const onError = jest.fn((error: HttpError) => error)
    client.enableVerboseMode((response) => response, onError)
    await expect(client.get('/400', undefined)).rejects.toMatchObject({
      response: { status: 400 }
    })
    expect(onError).toHaveBeenCalledTimes(1)
  })

  describe('mock readiness failures', () => {
    afterEach(() => {
      delete (globalThis as any).window
      delete (globalThis as any).document
    })

    const makeClient = () => {
      ;(globalThis as any).window = {
        location: { href: `${baseUrl}/` },
        __sasjsMockReady: Promise.reject(new Error('boot failed'))
      }
      ;(globalThis as any).document = {
        scripts: [],
        baseURI: `${baseUrl}/`,
        cookie: ''
      }
      const client = new TestClient(baseUrl)
      const dispatch = jest.fn(async (config) => ({
        status: 200,
        data: {},
        headers: {},
        config
      }))
      client.transport.defaults.adapter = dispatch
      return { client, dispatch }
    }

    it('rejects readiness failure with the default verbose callback before dispatch', async () => {
      const { client, dispatch } = makeClient()
      client.enableVerboseMode()
      await expect(client.get('/200', undefined)).rejects.toMatchObject({
        name: 'MockReadinessError',
        message: expect.stringContaining('boot failed')
      })
      expect(dispatch).not.toHaveBeenCalled()
    })

    it('rejects readiness failure returned by a custom callback before dispatch', async () => {
      const { client, dispatch } = makeClient()
      const onError = jest.fn((error: HttpError) => error)
      client.enableVerboseMode((response) => response, onError)
      const failure = await client
        .get('/200', undefined)
        .catch((error) => error)
      expect(failure).toBeInstanceOf(MockReadinessError)
      expect(failure.message).toContain('boot failed')
      expect(onError).toHaveBeenCalledTimes(1)
      expect(failure).toBe(onError.mock.calls[0][0])
      expect(dispatch).not.toHaveBeenCalled()
    })

    it('propagates a custom callback rejection on readiness failure', async () => {
      const { client, dispatch } = makeClient()
      const replacement = new HttpError('readiness callback rejected')
      const onError = jest.fn((_error: HttpError) =>
        Promise.reject(replacement)
      )
      client.enableVerboseMode(
        (response) => response,
        onError as unknown as (error: HttpError) => HttpError
      )
      await expect(client.get('/200', undefined)).rejects.toBe(replacement)
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0]).toBeInstanceOf(MockReadinessError)
      expect(dispatch).not.toHaveBeenCalled()
    })
  })
})
