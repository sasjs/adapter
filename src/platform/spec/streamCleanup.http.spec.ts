import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { AddressInfo } from 'node:net'
import { createNodeFormData, nodeHttpRequest } from '..'

const waitForClose = (stream: fs.ReadStream) =>
  new Promise<boolean>((resolve) => {
    if (stream.closed) return resolve(true)
    const timer = setTimeout(() => {
      stream.removeListener('close', onClose)
      resolve(false)
    }, 400)
    const onClose = () => {
      clearTimeout(timer)
      resolve(true)
    }
    stream.once('close', onClose)
  })

const openFile = async (file: string) => {
  const stream = fs.createReadStream(file)
  const fd = await new Promise<number>((resolve, reject) => {
    stream.once('open', resolve)
    stream.once('error', reject)
  })
  return { stream, fd }
}

const assertClosed = async ({
  stream,
  fd
}: Awaited<ReturnType<typeof openFile>>) => {
  expect(await waitForClose(stream)).toBe(true)
  // Redirects can reuse the numeric descriptor for the next socket.
  let current: fs.Stats | undefined
  try {
    current = fs.fstatSync(fd)
  } catch (err: any) {
    expect(err.code).toBe('EBADF')
  }
  if (current) {
    const original = fs.statSync(stream.path)
    expect(current.ino === original.ino && current.dev === original.dev).toBe(
      false
    )
  }
}

describe('interrupted multipart file streams', () => {
  let dir: string
  let file: string
  let server: http.Server
  let url: string
  const sources: fs.ReadStream[] = []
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

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-upload-'))
    file = path.join(dir, 'finite.bin')
    fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 42))
  })

  beforeEach(() => {
    saved = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]))
    for (const key of proxyKeys) delete process.env[key]
  })

  afterEach(async () => {
    for (const source of sources.splice(0)) source.destroy()
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    server = undefined as unknown as http.Server
    for (const key of proxyKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  const start = async (handler: http.RequestListener) => {
    server = http.createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  const makeForm = async () => {
    const first = await openFile(file)
    const queued = await openFile(file)
    sources.push(first.stream, queued.stream)
    const form = createNodeFormData()
    form.append('file', first.stream)
    form.append('queued', queued.stream)
    return { first, queued, form }
  }

  it.each([200, 301, 302, 303, 307])(
    'closes active and queued file descriptors after an early %i response',
    async (status) => {
      let destinationMethod = ''
      await start((req, res) => {
        if (req.url === '/target') {
          destinationMethod = req.method || ''
          return void res.end('ok')
        }
        req.once('data', () =>
          res
            .writeHead(status, status === 200 ? {} : { location: '/target' })
            .end('early')
        )
      })
      const { first, queued, form } = await makeForm()
      const response = await nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        timeout: 1000,
        maxRedirects: status === 307 ? 0 : undefined
      })
      expect(response.status).toBe(status === 307 ? 307 : 200)
      if ([301, 302, 303].includes(status))
        expect(destinationMethod).toBe('GET')
      await assertClosed(first)
      await assertClosed(queued)
      expect(form.listenerCount('data')).toBe(0)
      expect(form.listenerCount('error')).toBe(0)
    }
  )

  it.each(['limit', 'invalid location'])(
    'closes files on early redirect failure: %s',
    async (mode) => {
      await start((req, res) =>
        req.once('data', () => {
          res
            .writeHead(302, {
              location: mode === 'limit' ? '/target' : 'http://[invalid'
            })
            .end()
        })
      )
      const { first, queued, form } = await makeForm()
      await expect(
        nodeHttpRequest(
          url,
          {
            method: 'POST',
            data: form,
            timeout: 1000
          },
          undefined,
          mode === 'limit' ? 0 : 1
        )
      ).rejects.toMatchObject({
        code: mode === 'limit' ? 'ERR_FR_TOO_MANY_REDIRECTS' : 'ERR_INVALID_URL'
      })
      await assertClosed(first)
      await assertClosed(queued)
    }
  )

  it.each(['abort', 'timeout', 'network error', 'source error'])(
    'closes active and queued file descriptors on %s',
    async (mode) => {
      const controller = new AbortController()
      let trigger!: () => void
      await start((req) => {
        req.once('data', () => {
          if (mode === 'network error') req.socket.destroy()
          else if (mode !== 'timeout') trigger()
          req.pause()
        })
      })
      const { first, queued, form } = await makeForm()
      trigger = () => {
        if (mode === 'abort') controller.abort()
        if (mode === 'source error')
          first.stream.destroy(
            Object.assign(new Error('file failed'), { code: 'FILE_FAILURE' })
          )
      }
      await expect(
        nodeHttpRequest(url, {
          method: 'POST',
          data: form,
          signal: controller.signal,
          timeout: mode === 'timeout' ? 120 : 1000
        })
      ).rejects.toMatchObject({
        code:
          mode === 'abort'
            ? 'ERR_CANCELED'
            : mode === 'timeout'
              ? 'ECONNABORTED'
              : mode === 'source error'
                ? 'FILE_FAILURE'
                : 'ECONNRESET'
      })
      await assertClosed(first)
      await assertClosed(queued)
      expect(form.listenerCount('data')).toBe(0)
      expect(form.listenerCount('error')).toBe(0)
    }
  )

  it('does not retain a form error listener when a destroyed source suppresses close events', async () => {
    await start((req, res) => req.once('data', () => res.end('early')))
    const source = fs.createReadStream(file, { emitClose: false })
    sources.push(source)
    const fd = await new Promise<number>((resolve, reject) => {
      source.once('open', resolve)
      source.once('error', reject)
    })
    const form = createNodeFormData()
    form.append('file', source)
    await nodeHttpRequest(url, { method: 'POST', data: form, timeout: 1000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(source.destroyed).toBe(true)
    expect(() => fs.fstatSync(fd)).toThrow(
      expect.objectContaining({ code: 'EBADF' })
    )
    expect(form.listenerCount('error')).toBe(0)
  })

  it('frees completed early parts and queued file streams on interruption', async () => {
    const first = fs.createReadStream(file, { end: 0 })
    const second = fs.createReadStream(file)
    sources.push(first, second)
    const fd = await new Promise<number>((resolve, reject) => {
      second.once('open', resolve)
      second.once('error', reject)
    })
    const form = createNodeFormData()
    form.append('first', first)
    form.append('second', second)
    const parts = (form as any)._streams.filter((part: any) => part?.source)
    await start((req, res) => req.once('data', () => res.end('early')))
    await nodeHttpRequest(url, { method: 'POST', data: form, timeout: 1000 })
    await assertClosed({ stream: second, fd })
    for (const part of parts) expect(part.listenerCount('end')).toBe(0)
  })

  it('closes owned file descriptors repeatedly without accumulation', async () => {
    const fds: number[] = []
    await start((req, res) => req.once('data', () => res.end('early')))
    for (let i = 0; i < 12; i++) {
      const { first, queued, form } = await makeForm()
      fds.push(first.fd, queued.fd)
      await nodeHttpRequest(url, { method: 'POST', data: form, timeout: 1000 })
      await assertClosed(first)
      await assertClosed(queued)
    }
    for (const source of sources) expect(source.closed).toBe(true)
    expect(fds).toHaveLength(24)
  })

  it.each(['target', 'http proxy', 'https proxy'])(
    'closes open file descriptors on malformed %s before dispatch',
    async (mode) => {
      const { first, queued, form } = await makeForm()
      if (mode === 'http proxy') process.env.HTTP_PROXY = 'http://[invalid'
      if (mode === 'https proxy') process.env.HTTPS_PROXY = 'http://[invalid'
      const target =
        mode === 'target'
          ? 'http://[invalid'
          : mode === 'http proxy'
            ? 'http://127.0.0.1:1'
            : 'https://127.0.0.1:1'
      await expect(
        nodeHttpRequest(target, { method: 'POST', data: form })
      ).rejects.toMatchObject({ code: 'ERR_INVALID_URL' })
      await assertClosed(first)
      await assertClosed(queued)
    }
  )

  it.each(['response', 'abort', 'timeout'])(
    'destroys a deferred lazy file after an early %s without reading',
    async (mode) => {
      const controller = new AbortController()
      let provide!: (stream: fs.ReadStream) => void
      let requested!: () => void
      const lazyRequested = new Promise<void>(
        (resolve) => (requested = resolve)
      )
      await start((req, res) => {
        req.once('data', () => {
          if (mode === 'response') res.end('early')
          if (mode === 'abort') controller.abort()
        })
      })
      const form = createNodeFormData()
      form.append(
        'lazy',
        ((callback: (stream: fs.ReadStream) => void) => {
          provide = callback
          requested()
        }) as any,
        { filename: 'finite.bin' }
      )
      const request = nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        signal: controller.signal,
        timeout: mode === 'timeout' ? 120 : 1000
      })
      await lazyRequested
      if (mode === 'response') expect((await request).status).toBe(200)
      else
        await expect(request).rejects.toMatchObject({
          code: mode === 'abort' ? 'ERR_CANCELED' : 'ECONNABORTED'
        })
      const late = await openFile(file)
      sources.push(late.stream)
      let reads = 0
      late.stream._read = () => {
        reads++
      }
      provide(late.stream)
      await assertClosed(late)
      expect(reads).toBe(0)
      expect(form.listenerCount('error')).toBe(0)
    }
  )

  it('ignores a pending failed open from a lazy callback after abort', async () => {
    const controller = new AbortController()
    let provide!: (stream: fs.ReadStream) => void
    let requested!: () => void
    const lazyRequested = new Promise<void>((resolve) => (requested = resolve))
    await start((req) => req.once('data', () => controller.abort()))
    const form = createNodeFormData()
    form.append(
      'lazy',
      ((callback: (stream: fs.ReadStream) => void) => {
        provide = callback
        requested()
      }) as any,
      { filename: 'missing.bin' }
    )
    const request = nodeHttpRequest(url, {
      method: 'POST',
      data: form,
      signal: controller.signal,
      timeout: 1000
    })
    await lazyRequested
    await expect(request).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    const source = fs.createReadStream(path.join(dir, 'missing.bin'))
    sources.push(source)
    provide(source)
    expect(await waitForClose(source)).toBe(true)
    expect(form.listenerCount('error')).toBe(0)
  })

  it('preserves caller listeners added to an active lazy file before abort', async () => {
    const controller = new AbortController()
    const part = await openFile(file)
    sources.push(part.stream)
    part.stream._read = () => {}
    let requested!: () => void
    const started = new Promise<void>((resolve) => (requested = resolve))
    let trigger!: () => void
    await start((req) => req.once('data', () => trigger()))
    const form = createNodeFormData()
    form.append(
      'lazy',
      ((callback: (stream: fs.ReadStream) => void) => {
        callback(part.stream)
        requested()
      }) as any,
      { filename: 'finite.bin' }
    )
    const request = nodeHttpRequest(url, {
      method: 'POST',
      data: form,
      signal: controller.signal,
      timeout: 1000
    })
    await started
    const callerError = () => {}
    const callerEnd = () => {}
    part.stream.on('error', callerError)
    part.stream.on('end', callerEnd)
    trigger = () => controller.abort()
    await expect(request).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    await assertClosed(part)
    expect(part.stream.listeners('error')).toContain(callerError)
    expect(part.stream.listeners('end')).toContain(callerEnd)
  })

  it('closes a lazy file on a synchronous abort during callback delivery', async () => {
    const controller = new AbortController()
    const part = await openFile(file)
    sources.push(part.stream)
    const form = createNodeFormData()
    form.append(
      'lazy',
      ((callback: (stream: fs.ReadStream) => void) => {
        part.stream.on('newListener', (event) => {
          if (event === 'data') controller.abort()
        })
        callback(part.stream)
      }) as any,
      { filename: 'finite.bin' }
    )
    await expect(
      nodeHttpRequest('http://127.0.0.1:1', {
        method: 'POST',
        data: form,
        signal: controller.signal,
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    await assertClosed(part)
    expect(form.listenerCount('error')).toBe(0)
    expect(part.stream.listenerCount('data')).toBe(0)
  })

  it('closes an active lazy file when an upload is aborted', async () => {
    const controller = new AbortController()
    const late = await openFile(file)
    sources.push(late.stream)
    let reads = 0
    late.stream._read = () => {
      reads++
    }
    await start((req) => req.once('data', () => controller.abort()))
    const form = createNodeFormData()
    form.append(
      'lazy',
      ((callback: (stream: fs.ReadStream) => void) => {
        callback(late.stream)
      }) as any,
      { filename: 'finite.bin' }
    )
    await expect(
      nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        signal: controller.signal,
        timeout: 1000
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    await assertClosed(late)
    expect(reads).toBeGreaterThan(0)
    expect(form.listenerCount('error')).toBe(0)
  })

  it.each([0, 307, 308])(
    'uploads a delayed lazy file successfully with redirect %i',
    async (status) => {
      let provide!: (stream: fs.ReadStream) => void
      let requested!: () => void
      const lazyRequested = new Promise<void>(
        (resolve) => (requested = resolve)
      )
      let payload = Buffer.alloc(0)
      let contentType = ''
      let redirected!: () => void
      const earlyRedirect = new Promise<void>(
        (resolve) => (redirected = resolve)
      )
      await start((req, res) => {
        if (status && req.url !== '/target') {
          req.once('data', () => {
            res.writeHead(status, { location: '/target' }).end()
            redirected()
          })
          return
        }
        const chunks: Buffer[] = []
        contentType = req.headers['content-type'] || ''
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          payload = Buffer.concat(chunks)
          res.end('ok')
        })
      })
      const part = await openFile(file)
      sources.push(part.stream)
      const form = createNodeFormData()
      form.append(
        'lazy',
        ((callback: (stream: fs.ReadStream) => void) => {
          provide = callback
          requested()
        }) as any,
        { filename: 'finite.bin' }
      )
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('lazy', fs.readFileSync(file), { filename: 'finite.bin' })
      const request = nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        timeout: 5000
      })
      await lazyRequested
      if (status) await earlyRedirect
      // Let the transport receive the response while the lazy value is held.
      await new Promise((resolve) => setTimeout(resolve, 30))
      provide(part.stream)
      expect((await request).status).toBe(200)
      expect(contentType).toBe(form.getHeaders()['content-type'])
      expect(payload.equals(expected.getBuffer())).toBe(true)
      await assertClosed(part)
    }
  )

  it('closes file streams when request creation throws synchronously', async () => {
    const { first, queued, form } = await makeForm()
    await expect(
      nodeHttpRequest('http://127.0.0.1:1', {
        method: 'POST',
        data: form,
        headers: { 'bad header': 'x' }
      })
    ).rejects.toMatchObject({ code: 'ERR_INVALID_HTTP_TOKEN' })
    await assertClosed(first)
    await assertClosed(queued)
  })

  it('destroys a file before a pending failed open without an uncaught error', async () => {
    const source = fs.createReadStream(path.join(dir, 'missing.bin'))
    sources.push(source)
    const form = createNodeFormData()
    form.append('file', source)
    const controller = new AbortController()
    controller.abort()
    await expect(
      nodeHttpRequest('http://127.0.0.1:1', {
        method: 'POST',
        data: form,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    expect(await waitForClose(source)).toBe(true)
    expect(form.listenerCount('error')).toBe(0)
  })

  it('closes already-open file sources for an already-aborted signal', async () => {
    const { first, queued, form } = await makeForm()
    const controller = new AbortController()
    controller.abort()
    await expect(
      nodeHttpRequest('http://127.0.0.1:1', {
        method: 'POST',
        data: form,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
    await assertClosed(first)
    await assertClosed(queued)
    expect(form.listenerCount('error')).toBe(0)
  })

  it('closes file sources even when the request is GET or HEAD', async () => {
    await start((_req, res) => res.end('ok'))
    for (const method of ['GET', 'HEAD']) {
      const { first, queued, form } = await makeForm()
      await nodeHttpRequest(url, { method, data: form, timeout: 1000 })
      await assertClosed(first)
      await assertClosed(queued)
    }
  })

  it.each([307, 308])(
    'replays an early %i using real file bytes and boundary',
    async (status) => {
      let firstBytes = 0
      let replay = Buffer.alloc(0)
      let replayType = ''
      await start((req, res) => {
        if (req.url === '/target') {
          const chunks: Buffer[] = []
          replayType = req.headers['content-type'] || ''
          req.on('data', (chunk: Buffer) => chunks.push(chunk))
          req.on('end', () => {
            replay = Buffer.concat(chunks)
            res.end('ok')
          })
        } else {
          req.once('data', (chunk: Buffer) => {
            firstBytes = chunk.length
            res.writeHead(status, { location: '/target' }).end()
          })
        }
      })
      const { first, queued, form } = await makeForm()
      const expected = createNodeFormData()
      expected.setBoundary(form.getBoundary())
      expected.append('file', fs.readFileSync(file), { filename: 'finite.bin' })
      expected.append('queued', fs.readFileSync(file), {
        filename: 'finite.bin'
      })
      const result = await nodeHttpRequest(url, {
        method: 'POST',
        data: form,
        timeout: 5000
      })
      expect(result.status).toBe(200)
      expect(firstBytes).toBeLessThan(replay.length)
      expect(replayType).toBe(form.getHeaders()['content-type'])
      expect(replay.equals(expected.getBuffer())).toBe(true)
      await assertClosed(first)
      await assertClosed(queued)
      expect(form.listenerCount('data')).toBe(0)
      expect(form.listenerCount('error')).toBe(0)
    }
  )

  it.each(['abort', 'timeout', 'source error'])(
    'closes real files during replay capture after an early 307: %s',
    async (mode) => {
      const controller = new AbortController()
      let trigger!: () => void
      await start((req, res) => {
        req.once('data', () => {
          res.writeHead(307, { location: '/target' }).end()
          setTimeout(trigger, 50)
        })
      })
      const { first, queued, form } = await makeForm()
      const realRead = first.stream._read.bind(first.stream)
      let reads = 0
      first.stream._read = (size) => {
        if (reads++ === 0) realRead(size)
      }
      trigger = () => {
        if (mode === 'abort') controller.abort()
        if (mode === 'source error')
          first.stream.destroy(
            Object.assign(new Error('file failed'), { code: 'FILE_FAILURE' })
          )
      }
      await expect(
        nodeHttpRequest(url, {
          method: 'POST',
          data: form,
          signal: controller.signal,
          timeout: mode === 'timeout' ? 180 : 1000
        })
      ).rejects.toMatchObject({
        code:
          mode === 'abort'
            ? 'ERR_CANCELED'
            : mode === 'timeout'
              ? 'ECONNABORTED'
              : 'FILE_FAILURE'
      })
      await assertClosed(first)
      await assertClosed(queued)
      expect(form.listenerCount('data')).toBe(0)
      expect(form.listenerCount('error')).toBe(0)
    }
  )
})
