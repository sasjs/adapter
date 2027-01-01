import * as http from 'node:http'
import * as zlib from 'node:zlib'
import { AddressInfo } from 'node:net'
import { nodeHttpRequest } from '..'

describe('Node HTTP gzip decoding', () => {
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

  it('rejects corrupt gzip responses with the zlib error', async () => {
    const server = http.createServer((_req, res) =>
      res.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip')
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    try {
      await expect(
        nodeHttpRequest(url, { responseType: 'arraybuffer' })
      ).rejects.toMatchObject({
        code: 'Z_DATA_ERROR',
        message: 'incorrect header check'
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('accepts an empty or truncated gzip body as Axios does', async () => {
    const server = http.createServer((req, res) => {
      res
        .writeHead(req.url === '/empty' ? 204 : 200, {
          'content-encoding': 'gzip'
        })
        .end(
          req.url === '/empty'
            ? undefined
            : zlib.gzipSync('payload').subarray(0, -5)
        )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      expect((await nodeHttpRequest(`${url}/empty`, {})).data).toBe('')
      expect((await nodeHttpRequest(`${url}/truncated`, {})).data).toBe(
        'payload'
      )
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('continues to decode valid gzip and passes unknown encodings through', async () => {
    const server = http.createServer((req, res) => {
      const encoding = req.url === '/gzip' ? 'gzip' : 'unknown'
      res
        .writeHead(200, { 'content-encoding': encoding })
        .end(encoding === 'gzip' ? zlib.gzipSync('payload') : 'payload')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      expect((await nodeHttpRequest(`${url}/gzip`, {})).data).toBe('payload')
      expect((await nodeHttpRequest(`${url}/unknown`, {})).data).toBe('payload')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
