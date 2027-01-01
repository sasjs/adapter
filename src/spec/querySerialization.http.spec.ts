import * as http from 'node:http'
import { AddressInfo } from 'node:net'
import { createHttpClient } from '../utils/createHttpClient'
import { resolveRequestUrl } from '../request/mockReadiness'

// Captured from the adapter's previous axios.create() with Axios 1.23.0.
// Set AXIOS_BASELINE_MODULE to that version to additionally compare live HTTP.
describe('query serialization over HTTP', () => {
  let server: http.Server
  let origin: string
  const requests: string[] = []

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(req.url || '')
      res.end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it.each(['node', 'fetch'])(
    'matches Axios array, nested object and encoding on %s',
    async (adapter) => {
      const params = {
        arr: ['a b', 'x/y', null],
        nested: { name: 'a:b,$ +&/?=~!*()', list: [1, 2], deeper: { x: 3 } },
        date: new Date('2020-01-01T00:00:00.000Z')
      }
      const expected =
        '/resource?old=1&arr%5B%5D=a+b&arr%5B%5D=x%2Fy&nested%5Bname%5D=a:b,$+%2B%26%2F%3F%3D~!*()&nested%5Blist%5D%5B0%5D=1&nested%5Blist%5D%5B1%5D=2&nested%5Bdeeper%5D%5Bx%5D=3&date=2020-01-01T00:00:00.000Z'
      requests.length = 0
      if (process.env.AXIOS_BASELINE_MODULE) {
        const axios = require(process.env.AXIOS_BASELINE_MODULE)
        expect(axios.VERSION).toBe('1.23.0')
        await axios
          .create({ baseURL: origin })
          .get('/resource?old=1', { params, proxy: false })
        expect(requests.pop()).toBe(expected)
      }
      await createHttpClient(origin).get('/resource?old=1', {
        params,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests).toEqual([expected])
    }
  )

  it.each(['node', 'fetch'])(
    'matches Axios bracket-suffixed arrays of objects on %s',
    async (adapter) => {
      const params = { 'items[]': [{ id: 1 }, { id: 2 }, null] }
      const expected =
        '/resource?items%5B%5D=%5Bobject+Object%5D&items%5B%5D=%5Bobject+Object%5D'
      requests.length = 0
      if (process.env.AXIOS_BASELINE_MODULE) {
        const axios = require(process.env.AXIOS_BASELINE_MODULE)
        expect(axios.VERSION).toBe('1.23.0')
        await axios.get(`${origin}/resource`, { params, proxy: false })
        expect(requests.pop()).toBe(expected)
      }
      await createHttpClient(origin).get('/resource', {
        params,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests).toEqual([expected])
    }
  )

  it('matches Axios array-like bracket-suffixed values over HTTP', async () => {
    const params = { 'items[]': { 0: 'a', 1: 'b', length: 2 } }
    const expected = '/resource?items%5B%5D=a&items%5B%5D=b'
    requests.length = 0
    if (process.env.AXIOS_BASELINE_MODULE) {
      const axios = require(process.env.AXIOS_BASELINE_MODULE)
      await axios.get(`${origin}/resource`, { params, proxy: false })
      expect(requests.pop()).toBe(expected)
    }
    for (const adapter of ['node', 'fetch']) {
      await createHttpClient(origin).get('/resource', {
        params,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests.pop()).toBe(expected)
    }
  })

  it.each([
    [true, '/resource?arr%5B0%5D=a+b&arr%5B2%5D=c'],
    [false, '/resource?arr%5B%5D=a+b&arr%5B%5D=c'],
    [null, '/resource?arr=a+b&arr=c']
  ])(
    'matches Axios array indexes option %s over HTTP',
    async (indexes, expected) => {
      const params = { arr: ['a b', null, 'c'] }
      const paramsSerializer = { indexes }
      requests.length = 0
      if (process.env.AXIOS_BASELINE_MODULE) {
        const axios = require(process.env.AXIOS_BASELINE_MODULE)
        await axios.get(`${origin}/resource`, {
          params,
          paramsSerializer,
          proxy: false
        })
        expect(requests.pop()).toBe(expected)
      }
      for (const adapter of ['node', 'fetch']) {
        await createHttpClient(origin).get('/resource', {
          params,
          paramsSerializer: paramsSerializer as any,
          ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
        })
        expect(requests.pop()).toBe(expected)
      }
    }
  )

  it('matches Axios custom encoding with its supplied fallback on both transports', async () => {
    const params = { 'a b': 'x:y $' }
    const expected = '/resource?a+b=x%3Ay+%24'
    const encode = (value: any, fallback: (value: any) => string) =>
      fallback(value)
    requests.length = 0
    if (process.env.AXIOS_BASELINE_MODULE) {
      const axios = require(process.env.AXIOS_BASELINE_MODULE)
      await axios.get(`${origin}/resource`, {
        params,
        paramsSerializer: { encode },
        proxy: false
      })
      expect(requests.pop()).toBe(expected)
    }
    for (const adapter of ['node', 'fetch']) {
      await createHttpClient(origin).get('/resource', {
        params,
        paramsSerializer: { encode } as any,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests.pop()).toBe(expected)
    }
  })

  it.each(['node', 'fetch'])(
    'preserves the receiver of an own serialize method on %s',
    async (adapter) => {
      const paramsSerializer = {
        prefix: 'own',
        serialize(params: Record<string, any>) {
          return `${this.prefix}=${params.value}`
        }
      }
      requests.length = 0
      await createHttpClient(origin).get('/resource', {
        params: { value: 'hello' },
        paramsSerializer,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests).toEqual(['/resource?own=hello'])
    }
  )

  it.each(['node', 'fetch'])(
    'preserves an inherited class serialize method and receiver on %s',
    async (adapter) => {
      class BaseSerializer {
        prefix = 'class'
        serialize(params: Record<string, any>) {
          return `${this.prefix}=${params.value}`
        }
      }
      class Serializer extends BaseSerializer {}
      requests.length = 0
      await createHttpClient(origin).get('/resource', {
        params: { value: 'hello' },
        paramsSerializer: new Serializer(),
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests).toEqual(['/resource?class=hello'])
    }
  )

  it.each(['node', 'fetch'])(
    'keeps standalone serializer calls unbound on %s',
    async (adapter) => {
      let receiver: unknown = 'not called'
      const serializer = function (this: unknown, params: Record<string, any>) {
        receiver = this
        return `custom=${params.value}`
      }
      requests.length = 0
      await createHttpClient(origin).get('/resource', {
        params: { value: 'hello' },
        paramsSerializer: serializer as any,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(receiver).toBeUndefined()
      expect(requests).toEqual(['/resource?custom=hello'])
    }
  )

  it('matches Axios function serializer over HTTP', async () => {
    const params = { a: 1 }
    const serializer = jest.fn(() => 'custom=one')
    const expected = '/resource?custom=one'
    requests.length = 0
    if (process.env.AXIOS_BASELINE_MODULE) {
      const axios = require(process.env.AXIOS_BASELINE_MODULE)
      await axios.get(`${origin}/resource`, {
        params,
        paramsSerializer: serializer,
        proxy: false
      })
      expect(requests.pop()).toBe(expected)
      expect(serializer.mock.calls[0]).toEqual([
        params,
        { serialize: serializer }
      ])
      serializer.mockClear()
    }
    for (const adapter of ['node', 'fetch']) {
      await createHttpClient(origin).get('/resource', {
        params,
        paramsSerializer: serializer as any,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests.pop()).toBe(expected)
      expect(serializer).toHaveBeenCalledTimes(1)
      expect(serializer.mock.calls[0]).toEqual([
        params,
        { serialize: serializer }
      ])
      serializer.mockClear()
    }
  })

  it.each(['node', 'fetch'])(
    'preserves URLSearchParams and fragments on %s',
    async (adapter) => {
      requests.length = 0
      const params = new URLSearchParams('x=a+b&x=c%2Fd')
      await createHttpClient(origin).get('/resource?old=1#fragment', {
        params,
        ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
      })
      expect(requests).toEqual(['/resource?old=1&x=a+b&x=c%2Fd'])
    }
  )

  it('leaves empty params and existing fragments alone, and invokes custom serialization once', async () => {
    expect(resolveRequestUrl({ url: '/resource#frag', params: {} })).toBe(
      '/resource#frag'
    )
    expect(resolveRequestUrl({ url: '/resource?', params: { a: 1 } })).toBe(
      '/resource?&a=1'
    )
    const params = { x: ['a', 'b'] }
    const serialize = jest.fn(() => 'custom=x%20y')
    const paramsSerializer = { serialize }
    const expected = '/resource?old=1&custom=x%20y'
    requests.length = 0
    if (process.env.AXIOS_BASELINE_MODULE) {
      const axios = require(process.env.AXIOS_BASELINE_MODULE)
      await axios.get(`${origin}/resource?old=1#fragment`, {
        params,
        paramsSerializer,
        proxy: false
      })
      expect(requests.pop()).toBe(expected)
      expect(serialize).toHaveBeenCalledWith(params, paramsSerializer)
      serialize.mockClear()
    }
    await createHttpClient(origin).get('/resource?old=1#fragment', {
      params,
      paramsSerializer
    })
    expect(serialize).toHaveBeenCalledTimes(1)
    expect(serialize).toHaveBeenCalledWith(params, paramsSerializer)
    expect(requests).toEqual([expected])
    expect(
      resolveRequestUrl({
        url: '/resource#frag',
        params,
        paramsSerializer: { serialize: () => '' }
      })
    ).toBe('/resource#frag')
  })

  it('serializes huge sparse arrays without scanning the claimed length', () => {
    const sparse: any[] = []
    sparse.length = 0xffffffff
    sparse[0xfffffffe] = 'last'
    expect(
      resolveRequestUrl({
        url: '/resource',
        params: { sparse },
        paramsSerializer: { indexes: true } as any
      })
    ).toBe('/resource?sparse%5B4294967294%5D=last')
    expect(
      resolveRequestUrl({
        url: '/resource',
        params: { 'items[]': { length: 0xffffffff, 0: 'only' } }
      })
    ).toBe('/resource?items%5B0%5D=only&items%5Blength%5D=4294967295')
  })

  it('ignores polluted serializer properties', () => {
    const prototype = Object.prototype as any
    prototype.indexes = true
    prototype.encode = () => 'polluted'
    prototype.serialize = () => 'polluted=1'
    prototype.paramsSerializer = () => 'polluted=2'
    try {
      expect(
        resolveRequestUrl({ url: '/resource', params: { arr: ['a', 'b'] } })
      ).toBe('/resource?arr%5B%5D=a&arr%5B%5D=b')
      expect(
        resolveRequestUrl({
          url: '/resource',
          params: { arr: ['a', 'b'] },
          paramsSerializer: {}
        })
      ).toBe('/resource?arr%5B%5D=a&arr%5B%5D=b')
    } finally {
      delete prototype.indexes
      delete prototype.encode
      delete prototype.serialize
      delete prototype.paramsSerializer
    }
  })

  it.each(['node', 'fetch'])(
    'ignores Object.prototype serializer pollution over HTTP on %s',
    async (adapter) => {
      const prototype = Object.prototype as any
      const names = ['indexes', 'encode', 'serialize', 'paramsSerializer']
      const original = names.map((name) =>
        Object.getOwnPropertyDescriptor(prototype, name)
      )
      const polluted = jest.fn(() => 'polluted=1')
      prototype.indexes = true
      prototype.encode = polluted
      prototype.serialize = polluted
      prototype.paramsSerializer = polluted
      try {
        requests.length = 0
        for (const paramsSerializer of [undefined, {}]) {
          await createHttpClient(origin).get('/resource', {
            params: { arr: ['a', 'b'] },
            ...(paramsSerializer ? { paramsSerializer } : {}),
            ...(adapter === 'fetch' ? { adapter: 'fetch' } : {})
          })
        }
        expect(requests).toEqual([
          '/resource?arr%5B%5D=a&arr%5B%5D=b',
          '/resource?arr%5B%5D=a&arr%5B%5D=b'
        ])
        expect(polluted).not.toHaveBeenCalled()
      } finally {
        names.forEach((name, i) => {
          if (original[i]) Object.defineProperty(prototype, name, original[i]!)
          else delete prototype[name]
        })
      }
    }
  )

  it('ignores inherited keys, handles repeated references, and rejects cycles and excessive depth', () => {
    const nested = { x: 1 }
    const params = Object.assign(Object.create({ inherited: 'bad' }), {
      one: nested,
      two: nested
    })
    expect(resolveRequestUrl({ url: '/resource', params })).toBe(
      '/resource?one%5Bx%5D=1&two%5Bx%5D=1'
    )
    const cyclic: any = {}
    cyclic.self = cyclic
    expect(() =>
      resolveRequestUrl({ url: '/resource', params: cyclic })
    ).toThrow(/circular/i)
    const deep: any = {}
    let cursor = deep
    for (let i = 0; i < 102; i++) cursor = cursor.child = {}
    expect(() => resolveRequestUrl({ url: '/resource', params: deep })).toThrow(
      /deep/i
    )
    expect(({} as any).polluted).toBeUndefined()
  })
})
