import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'

jest.unmock('axios')

describe('CSRF recovery over HTTP', () => {
  it('does not let a challenge overwrite the bearer identity', async () => {
    const authorization: (string | undefined)[] = []
    const server = http.createServer((req, res) => {
      authorization.push(req.headers.authorization)
      if (authorization.length > 4) res.writeHead(500)
      else
        res.writeHead(403, {
          'x-csrf-header': 'authorization',
          authorization: 'Bearer attacker'
        })
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      await expect(
        new RequestClient(origin).post('/write', {}, 'victim-secret')
      ).rejects.toBeDefined()
      expect(authorization).toEqual(['Bearer victim-secret'])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it.each(['get', 'post', 'put', 'patch', 'delete', 'sas9-get', 'sas9-post'])(
    'bounds rotating challenges for %s',
    async (method) => {
      const sent: (string | undefined)[] = []
      const server = http.createServer((req, res) => {
        sent.push(req.headers['x-csrf'] as string | undefined)
        if (sent.length > 4) res.writeHead(500)
        else
          res.writeHead(403, {
            'x-csrf-header': 'x-csrf',
            'x-csrf': `token-${sent.length}`
          })
        res.end('{}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const client = method.startsWith('sas9-')
          ? new Sas9RequestClient(origin)
          : new RequestClient(origin)
        const verb = method.replace('sas9-', '')
        const operation =
          verb === 'get'
            ? client.get('/write', 'bearer')
            : verb === 'delete'
              ? client.delete('/write', 'bearer')
              : (client as any)[verb]('/write', {}, 'bearer')
        await expect(operation).rejects.toBeDefined()
        expect(sent).toEqual([undefined, 'token-1'])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )

  it.each(['repeated', 'success'])(
    'bounds legacy invalid CSRF recovery: %s',
    async (scenario) => {
      const events: string[] = []
      const server = http.createServer((req, res) => {
        events.push(`${req.method} ${req.url}`)
        if (req.method === 'POST') {
          const posts = events.filter((event) => event === 'POST /write').length
          if (scenario === 'success' && posts === 2) return res.end('{}')
          if (posts > 4) {
            res.statusCode = 500
            return res.end('stop')
          }
          res.statusCode = 400
          return res.end('invalid csrf token!')
        }
        res.end('ok')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const client = new RequestClient(origin)
        if (scenario === 'success')
          await expect(
            client.post('/write', {}, undefined)
          ).resolves.toMatchObject({ status: 200 })
        else
          await expect(client.post('/write', {}, undefined)).rejects.toThrow()
        expect(events).toEqual(['POST /write', 'GET /', 'POST /write'])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
})
