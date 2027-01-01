import * as http from 'node:http'
import { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { createNodeFormData, nodeHttpRequest } from '..'

describe('Node HTTP multipart uploads', () => {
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

  it('uses chunked transfer for unknown multipart stream lengths', async () => {
    const form = createNodeFormData()
    form.append('file', Readable.from(['abc']), { filename: 'x' })
    handler = (req, res) => {
      req.resume()
      req.on('end', () => res.end(JSON.stringify(req.headers)))
    }
    const response = await nodeHttpRequest(url, {
      method: 'POST',
      data: form,
      timeout: 1000
    })
    expect(response.data['content-length']).toBeUndefined()
    expect(response.data['transfer-encoding']).toBe('chunked')
  })

  it('keeps multipart length and exact bytes across an early 307', async () => {
    const source = new Readable({ read() {} })
    const form = createNodeFormData()
    form.append('file', source, { filename: 'x', knownLength: 6 })
    const expected = createNodeFormData()
    expected.setBoundary(form.getBoundary())
    expected.append('file', Buffer.from('abcdef'), { filename: 'x' })
    let firstLength: string | undefined
    let targetLength: string | undefined
    let received = Buffer.alloc(0)
    handler = (req, res) => {
      if (req.url === '/')
        req.once('data', () => {
          firstLength = req.headers['content-length']
          res.writeHead(307, { location: '/target' }).end()
          setTimeout(() => {
            source.push('def')
            source.push(null)
          }, 20)
        })
      else {
        targetLength = req.headers['content-length']
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          received = Buffer.concat(chunks)
          res.end('ok')
        })
      }
    }
    source.push('abc')
    await nodeHttpRequest(`${url}/`, {
      method: 'POST',
      data: form,
      timeout: 1000
    })
    expect(received).toEqual(expected.getBuffer())
    expect(firstLength).toBe(String(received.length))
    expect(targetLength).toBe(firstLength)
  })

  it.each(['abort', 'timeout'])(
    'interrupts stuck multipart measurement on %s',
    async (mode) => {
      const fs = await import('node:fs')
      const source = fs.createReadStream(__filename)
      const form = createNodeFormData()
      form.append('file', source)
      form.getLength = () => {}
      const controller = new AbortController()
      const promise = nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        signal: controller.signal,
        timeout: mode === 'timeout' ? 50 : 2000
      })
      if (mode === 'abort') controller.abort()
      await expect(promise).rejects.toMatchObject({
        code: mode === 'abort' ? 'ERR_CANCELED' : 'ECONNABORTED'
      })
      expect(source.destroyed).toBe(true)
    }
  )

  it('does not hang when filesystem length measurement never returns', async () => {
    const fs = await import('node:fs')
    const source = fs.createReadStream(__filename)
    const form = createNodeFormData()
    form.append('file', source)
    form.getLength = () => {}
    handler = (req, res) => {
      req.resume()
      req.on('end', () => res.end(req.headers['transfer-encoding'] || ''))
    }
    expect(
      (await nodeHttpRequest(url, { method: 'POST', data: form })).data
    ).toBe('chunked')
  }, 3000)

  it('measures a file-backed multipart part before sending', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const file = path.join(os.tmpdir(), `adapter-length-${process.pid}`)
    fs.writeFileSync(file, 'file contents')
    const form = createNodeFormData()
    form.append('file', fs.createReadStream(file), { filename: 'x' })
    handler = (req, res) => {
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length
      })
      req.on('end', () =>
        res.end(
          JSON.stringify({ length: req.headers['content-length'], bytes })
        )
      )
    }
    try {
      const response = await nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        timeout: 1000
      })
      expect(response.data.length).toBe(String(response.data.bytes))
    } finally {
      fs.unlinkSync(file)
    }
  })

  it('sends content length for known multipart bodies', async () => {
    const form = createNodeFormData()
    form.append('field', 'hello')
    form.append('file', Readable.from([Buffer.from('bytes')]), {
      filename: 'x',
      knownLength: 5
    })
    const expected = form.getLengthSync()
    handler = (req, res) => {
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length
      })
      req.on('end', () =>
        res.end(
          JSON.stringify({ length: req.headers['content-length'], bytes })
        )
      )
    }
    expect(
      (
        await nodeHttpRequest(url, {
          method: 'POST',
          data: form,
          timeout: 1000
        })
      ).data
    ).toEqual({ length: String(expected), bytes: expected })
  })
})
