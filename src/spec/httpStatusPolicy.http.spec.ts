import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils'
import { RequestClient } from '../request/RequestClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'
import { HttpRequestConfig } from '../types'
import { LoginRequiredError } from '../types/errors'

describe('HTTP status policies over loopback', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/status/200' }).end()
        return
      }
      const status = Number(req.url?.split('/').pop())
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  describe.each(['node', 'fetch'] as const)('%s transport', (transport) => {
    const config: HttpRequestConfig =
      transport === 'fetch' ? { adapter: 'fetch' } : {}

    it.each([200, 299])('accepts HTTP %i by default', async (status) => {
      await expect(
        createHttpClient(baseUrl).get(`/status/${status}`, config)
      ).resolves.toMatchObject({ status })
    })

    it.each([300, 402])('rejects HTTP %i by default', async (status) => {
      await expect(
        createHttpClient(baseUrl).get(`/status/${status}`, config)
      ).rejects.toMatchObject({ response: { status } })
    })

    it.each([400, 401])(
      'rejects HTTP %i by default as the Axios helper did',
      async (status) => {
        const client = createHttpClient(baseUrl)
        await expect(
          client.get(`/status/${status}`, config)
        ).rejects.toMatchObject({
          isHttpError: true,
          code: 'ERR_BAD_REQUEST',
          response: { status, data: { status } }
        })
      }
    )

    it.each([
      ['null', null],
      ['undefined', undefined]
    ] as const)(
      'accepts HTTP 400 with explicit %s validateStatus',
      async (_label, validateStatus) => {
        const client = createHttpClient(baseUrl)
        await expect(
          client.get('/status/400', { ...config, validateStatus })
        ).resolves.toMatchObject({ status: 400, data: { status: 400 } })
        await expect(client.get('/status/400', config)).rejects.toMatchObject({
          response: { status: 400 }
        })
      }
    )

    it('uses Axios error codes for rejected statuses outside the 4xx range', async () => {
      const client = createHttpClient(baseUrl)
      await expect(
        client.get('/status/200', { ...config, validateStatus: () => false })
      ).rejects.toMatchObject({
        code: 'ERR_BAD_RESPONSE',
        response: { status: 200 }
      })
      await expect(client.get('/status/300', config)).rejects.toMatchObject({
        code: 'ERR_BAD_RESPONSE',
        response: { status: 300 }
      })
      await expect(client.get('/status/500', config)).rejects.toMatchObject({
        code: 'ERR_BAD_RESPONSE',
        response: { status: 500 }
      })
    })

    it('honors explicit status overrides and response interceptors', async () => {
      const client = createHttpClient(baseUrl)
      const fulfilled = jest.fn((response) => response)
      const rejected = jest.fn((error) => Promise.reject(error))
      client.interceptors.response.use(fulfilled, rejected)
      await expect(
        client.get('/status/400', { ...config, validateStatus: () => true })
      ).resolves.toMatchObject({ status: 400 })
      expect(fulfilled).toHaveBeenCalledTimes(1)
      expect(rejected).not.toHaveBeenCalled()
      await expect(
        client.get('/status/200', { ...config, validateStatus: () => false })
      ).rejects.toMatchObject({ response: { status: 200 } })
      expect(rejected).toHaveBeenCalledTimes(1)
      expect(fulfilled).toHaveBeenCalledTimes(1)
    })
  })

  it('preserves ordinary 400 response and classifies 401 as login required', async () => {
    const client = new RequestClient(baseUrl)
    await expect(client.get('/status/400', undefined)).resolves.toMatchObject({
      status: 400,
      result: { status: 400 }
    })
    await expect(client.get('/status/401', undefined)).rejects.toBeInstanceOf(
      LoginRequiredError
    )
    client.setConfig(baseUrl)
    await expect(client.get('/status/400', undefined)).resolves.toMatchObject({
      status: 400
    })
    await expect(client.get('/status/401', undefined)).rejects.toBeInstanceOf(
      LoginRequiredError
    )
    await expect(client.get('/status/402', undefined)).rejects.toMatchObject({
      response: { status: 402 }
    })
  })

  it('preserves the default error path in verbose mode', async () => {
    const client = new RequestClient(baseUrl)
    client.enableVerboseMode()
    await expect(client.get('/status/402', undefined)).rejects.toMatchObject({
      response: { status: 402 }
    })
    const sas9 = new Sas9RequestClient(baseUrl)
    sas9.enableVerboseMode()
    await expect(sas9.get('/status/400', undefined)).rejects.toMatchObject({
      response: { status: 400 }
    })
  })

  it('preserves the SAS9 redirect policy and rejects 400', async () => {
    const client = new Sas9RequestClient(baseUrl)
    await expect(client.get('/redirect', undefined)).resolves.toMatchObject({
      status: 200
    })
    await expect(client.get('/status/400', undefined)).rejects.toMatchObject({
      isHttpError: true,
      response: { status: 400 }
    })
  })

  it.each([0, 400])(
    'accepts custom adapter status %i without re-settling it',
    async (status) => {
      const client = createHttpClient(baseUrl)
      const validateStatus = jest.fn(() => false)
      const fulfilled = jest.fn((response) => response)
      client.interceptors.response.use(fulfilled)
      await expect(
        client.get('/custom', {
          adapter: async (config) => ({
            status,
            data: '',
            headers: {},
            config
          }),
          validateStatus
        })
      ).resolves.toMatchObject({ status })
      expect(validateStatus).not.toHaveBeenCalled()
      expect(fulfilled).toHaveBeenCalledTimes(1)
    }
  )

  it('propagates a custom adapter rejection unchanged', async () => {
    const client = createHttpClient(baseUrl)
    const marker = new Error('adapter rejected')
    await expect(
      client.get('/custom', {
        adapter: async () => {
          throw marker
        },
        validateStatus: () => true
      })
    ).rejects.toBe(marker)
  })
})
