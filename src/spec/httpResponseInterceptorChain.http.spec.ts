import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'
import { HttpRequestConfig } from '../types'

describe('response interceptor settlement over HTTP', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    server = createServer((req, res) => {
      const status = Number(req.url?.slice(1))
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

    it('recovers a rejected 400 and runs subsequent fulfilled handlers', async () => {
      const client = createHttpClient(baseUrl)
      const events: string[] = []
      client.interceptors.response.use(
        (response) => {
          events.push('first fulfilled')
          return response
        },
        async (error) => {
          events.push(`first rejected ${error.response.status}`)
          return error.response
        }
      )
      client.interceptors.response.use(
        (response) => {
          events.push(`second fulfilled ${response.status}`)
          return response
        },
        (error) => {
          events.push('second rejected')
          throw error
        }
      )
      await expect(client.get('/400', config)).resolves.toMatchObject({
        status: 400,
        data: { status: 400 }
      })
      expect(events).toEqual(['first rejected 400', 'second fulfilled 400'])
    })

    it('passes a rejection thrown by a fulfilled callback to the next rejection handler', async () => {
      const client = createHttpClient(baseUrl)
      const events: string[] = []
      const marker = new Error('from fulfilled')
      client.interceptors.response.use(
        () => {
          events.push('first fulfilled')
          throw marker
        },
        () => events.push('first rejected')
      )
      client.interceptors.response.use(undefined, (error) => {
        events.push('second rejected')
        expect(error).toBe(marker)
        return Promise.reject(error)
      })
      await expect(client.get('/200', config)).rejects.toBe(marker)
      expect(events).toEqual(['first fulfilled', 'second rejected'])
    })

    it('passes rejected-handler throws onward and permits later recovery', async () => {
      const client = createHttpClient(baseUrl)
      const marker = new Error('from rejected')
      const events: string[] = []
      client.interceptors.response.use(undefined, () => {
        events.push('first rejected')
        throw marker
      })
      client.interceptors.response.use(undefined, (error) => {
        expect(error).toBe(marker)
        events.push('second rejected')
        return { status: 202, data: 'recovered', headers: {}, config }
      })
      client.interceptors.response.use((response) => {
        events.push('third fulfilled')
        return response
      })
      await expect(client.get('/400', config)).resolves.toMatchObject({
        status: 202,
        data: 'recovered'
      })
      expect(events).toEqual([
        'first rejected',
        'second rejected',
        'third fulfilled'
      ])
    })

    it('routes request interceptor errors through response rejection handlers', async () => {
      const client = createHttpClient(baseUrl)
      const marker = new Error('request interceptor')
      const rejected = jest.fn((error) => Promise.reject(error))
      client.interceptors.request.use(() => {
        throw marker
      })
      client.interceptors.response.use(undefined, rejected)
      await expect(client.get('/200', config)).rejects.toBe(marker)
      expect(rejected).toHaveBeenCalledWith(marker)
    })
  })
})
