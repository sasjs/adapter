import * as http from 'http'
import { AddressInfo } from 'net'
import { AxiosHeaders } from 'axios'
import { RequestClient } from '../request/RequestClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'

jest.unmock('axios')

async function server(handler: http.RequestListener) {
  const instance = http.createServer(handler)
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(instance.address() as AddressInfo).port}`,
    close: async () => {
      instance.closeAllConnections()
      await new Promise<void>((resolve) => instance.close(() => resolve()))
    }
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('CSRF operation boundaries over real HTTP', () => {
  it.each([
    'get',
    'post',
    'put',
    'patch',
    'delete',
    'uploadFile',
    'sas9get',
    'sas9post',
    'deployment'
  ])(
    '%s cannot replay a challenged request to a reconfigured server',
    async (method) => {
      const arrived = deferred()
      const release = deferred()
      const received: string[] = []
      const original = await server((req, res) => {
        req.resume()
        req.on('end', async () => {
          arrived.resolve()
          await release.promise
          res.writeHead(403, {
            'x-csrf-header': 'x-csrf',
            'x-csrf': 'private-old'
          })
          res.end('{}')
        })
      })
      const other = await server((req, res) => {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          received.push(
            `${req.headers.authorization}|${req.headers['x-csrf']}|${body}`
          )
          res.end('{}')
        })
      })
      try {
        const client = method.startsWith('sas9')
          ? new Sas9RequestClient(original.url)
          : new RequestClient(original.url)
        if (method === 'deployment') client.restrictDeploymentTransport()
        const operation =
          method === 'get' || method === 'sas9get'
            ? client.get('/write', 'old')
            : method === 'delete'
              ? client.delete('/write', 'old')
              : method === 'put'
                ? client.put('/write', 'private-body', 'old')
                : method === 'patch'
                  ? client.patch('/write', 'private-body', 'old')
                  : method === 'uploadFile'
                    ? client.uploadFile('/write', 'private-body', 'old')
                    : client.post('/write', 'private-body', 'old', 'text/plain')
        const settled = operation.then(
          () => 'resolved',
          () => 'rejected'
        )
        await arrived.promise
        client.setConfig(other.url)
        release.resolve()
        expect(await settled).toBe('rejected')
        expect(received).toEqual([])
      } finally {
        release.resolve()
        await original.close()
        await other.close()
      }
    }
  )

  it.each(['plain', 'axiosHeaders', 'settings', 'nested'])(
    'rejects ambiguous authorization (%s) before transport',
    async (shape) => {
      const events: { path?: string; auth?: string; csrf?: string }[] = []
      const fixture = await server((req, res) => {
        events.push({
          path: req.url,
          auth: req.headers.authorization,
          csrf: req.headers['x-csrf'] as string | undefined
        })
        if (req.url === '/seed' && !req.headers['x-csrf']) {
          res.writeHead(403, {
            'x-csrf-header': 'x-csrf',
            'x-csrf': 'private-A'
          })
        }
        res.end('{}')
      })
      try {
        const client = new RequestClient(fixture.url)
        await client.get('/seed', 'A')
        const headers: any =
          shape === 'axiosHeaders'
            ? Object.assign(new AxiosHeaders(), {
                Authorization: 'Bearer A',
                authorization: 'Bearer B'
              })
            : { Authorization: 'Bearer A', authorization: 'Bearer B' }
        const operation =
          shape === 'settings'
            ? client.post('/victim', 'body', 'A', 'text/plain', {}, {
                headers: { authorization: 'Bearer B' }
              } as any)
            : shape === 'nested'
              ? client.post('/victim', 'body', undefined, 'text/plain', {}, {
                  headers: {
                    common: {
                      Authorization: 'Bearer A',
                      authorization: 'Bearer B'
                    }
                  }
                } as any)
              : client.get('/victim', undefined, 'application/json', headers)
        await expect(operation).rejects.toThrow(/authorization/i)
        expect(events.filter((event) => event.path === '/victim')).toEqual([])
      } finally {
        await fixture.close()
      }
    }
  )

  it('scopes cached CSRF after Axios request interceptors change identity', async () => {
    const events: { path?: string; auth?: string; csrf?: string }[] = []
    const fixture = await server((req, res) => {
      events.push({
        path: req.url,
        auth: req.headers.authorization,
        csrf: req.headers['x-csrf'] as string | undefined
      })
      if (req.url === '/seed' && !req.headers['x-csrf'])
        res.writeHead(403, { 'x-csrf-header': 'x-csrf', 'x-csrf': 'private-A' })
      res.end('{}')
    })
    try {
      const client = new RequestClient(fixture.url)
      await client.get('/seed', 'A')
      ;(client as any).httpClient.interceptors.request.use(
        (config: any) => {
          config.headers.set('Authorization', 'Bearer B')
          return config
        },
        undefined,
        { synchronous: true }
      )
      await client.get('/victim', 'A')
      expect(events.find((event) => event.path === '/victim')).toEqual({
        path: '/victim',
        auth: 'Bearer B',
        csrf: undefined
      })
    } finally {
      await fixture.close()
    }
  })

  it('does not retry a challenge after logout', async () => {
    const arrived = deferred()
    const release = deferred()
    let count = 0
    const fixture = await server(async (req, res) => {
      count++
      req.resume()
      arrived.resolve()
      await release.promise
      res.writeHead(403, { 'x-csrf-header': 'x-csrf', 'x-csrf': 'stale' })
      res.end('{}')
    })
    try {
      const client = new RequestClient(fixture.url)
      const operation = client.post('/write', 'body', 'old', 'text/plain')
      const settled = operation.then(
        () => 'resolved',
        () => 'rejected'
      )
      await arrived.promise
      client.resetInMemoryAuthState()
      release.resolve()
      expect(await settled).toBe('rejected')
      expect(count).toBe(1)
    } finally {
      release.resolve()
      await fixture.close()
    }
  })

  it('refuses to send an operation-local challenge under a changed dispatch identity', async () => {
    const events: { auth?: string; csrf?: string }[] = []
    const fixture = await server((req, res) => {
      events.push({
        auth: req.headers.authorization,
        csrf: req.headers['x-csrf'] as string | undefined
      })
      if (events.length === 1)
        res.writeHead(403, { 'x-csrf-header': 'x-csrf', 'x-csrf': 'private-A' })
      res.end('{}')
    })
    try {
      const client = new RequestClient(fixture.url)
      ;(client as any).httpClient.interceptors.request.use(
        (config: any) => {
          if (config.headers.has('x-csrf'))
            config.headers.set('Authorization', 'Bearer B')
          return config
        },
        undefined,
        { synchronous: true }
      )
      await expect(client.get('/write', 'A')).rejects.toBeDefined()
      expect(events).toEqual([{ auth: 'Bearer A', csrf: undefined }])
    } finally {
      await fixture.close()
    }
  })
})
