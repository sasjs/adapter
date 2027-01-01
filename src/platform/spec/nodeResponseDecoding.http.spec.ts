import * as http from 'node:http'
import * as zlib from 'node:zlib'
import { AddressInfo } from 'node:net'
import { nodeHttpRequest } from '..'

describe('Node HTTP response decoding', () => {
  let server: http.Server
  let url: string
  let handler: http.RequestListener
  beforeAll(async () => {
    server = http.createServer((req, res) => handler(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('decodes raw deflate while rejecting corrupt zlib-wrapped deflate', async () => {
    handler = (req, res) => {
      const bytes =
        req.url === '/raw'
          ? zlib.deflateRawSync('raw payload')
          : zlib.deflateSync('wrapped payload')
      if (req.url === '/corrupt') bytes[bytes.length - 1] ^= 0xff
      res.writeHead(200, { 'content-encoding': 'deflate' }).end(bytes)
    }
    expect((await nodeHttpRequest(`${url}/raw`, {})).data).toBe('raw payload')
    expect((await nodeHttpRequest(`${url}/wrapped`, {})).data).toBe(
      'wrapped payload'
    )
    await expect(nodeHttpRequest(`${url}/corrupt`, {})).rejects.toMatchObject({
      code: 'Z_DATA_ERROR'
    })
  })

  it('strips a UTF-8 BOM from JSON and text, but not binary', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"ok":true}')
    ])
    handler = (_req, res) => res.end(bytes)
    expect((await nodeHttpRequest(url, {})).data).toEqual({ ok: true })
    expect((await nodeHttpRequest(url, { responseType: 'text' })).data).toBe(
      '{"ok":true}'
    )
    expect(
      Buffer.from(
        (await nodeHttpRequest(url, { responseType: 'arraybuffer' })).data
      )
    ).toEqual(bytes)
  })
})
