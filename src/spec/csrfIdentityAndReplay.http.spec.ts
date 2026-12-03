import * as http from 'http'
import { AddressInfo } from 'net'
import { Readable } from 'stream'
import { RequestClient } from '../request/RequestClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'
import { getClientCredentialsForViya } from '../auth/getClientCredentialsForViya'
import { refreshTokensForViya } from '../auth/refreshTokensForViya'

jest.unmock('axios')

async function withServer(
  handler: http.RequestListener,
  run: (url: string) => Promise<void>
) {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function challenge(res: http.ServerResponse, value: string) {
  res.writeHead(403, { 'x-csrf-header': 'x-csrf', 'x-csrf': value })
  res.end('{}')
}

describe('CSRF replay and identity over real HTTP', () => {
  it.each(['client credentials', 'refresh'])(
    '%s replays complete OAuth body after challenge',
    async (grant) => {
      const requests: { body: string; auth?: string; csrf?: string }[] = []
      await withServer(
        (req, res) => {
          let body = ''
          req.on('data', (chunk) => {
            body += chunk
          })
          req.on('end', () => {
            requests.push({
              body,
              auth: req.headers.authorization,
              csrf: req.headers['x-csrf'] as string | undefined
            })
            if (requests.length === 1) return challenge(res, 'grant-csrf')
            res.setHeader('content-type', 'application/json')
            res.end(
              JSON.stringify({
                access_token: 'issued',
                refresh_token: 'rotated',
                expires_in: 3600
              })
            )
          })
        },
        async (url) => {
          const client = new RequestClient(url)
          const operation =
            grant === 'refresh'
              ? refreshTokensForViya(client, 'client', 'secret', 'refresh')
              : getClientCredentialsForViya(client, 'client', 'secret')
          let timer: NodeJS.Timeout | undefined
          try {
            await Promise.race([
              operation,
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('grant hung')), 1000)
              })
            ])
          } finally {
            if (timer) clearTimeout(timer)
          }
          expect(requests).toHaveLength(2)
          expect(requests[0].body).toContain('grant_type')
          expect(requests[1].body).toEqual(requests[0].body)
          expect(requests[1].auth).toEqual(requests[0].auth)
          expect(requests[1].csrf).toBe('grant-csrf')
        }
      )
    }
  )

  it('rejects a challenged non-replayable stream rather than resend it', async () => {
    let count = 0
    await withServer(
      (req, res) => {
        req.resume()
        req.on('end', () => {
          count++
          challenge(res, 'csrf')
        })
      },
      async (url) => {
        const operation = new RequestClient(url).post(
          '/write',
          Readable.from(['body']),
          'bearer',
          'text/plain'
        )
        let timer: NodeJS.Timeout | undefined
        try {
          await expect(
            Promise.race([
              operation,
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('stream hung')), 1000)
              })
            ])
          ).rejects.not.toThrow('stream hung')
        } finally {
          if (timer) clearTimeout(timer)
        }
        expect(count).toBe(1)
      }
    )
  })

  it('bounds rotating upload challenges and recovers from a legitimate one', async () => {
    for (const success of [false, true]) {
      const seen: (string | undefined)[] = []
      await withServer(
        (req, res) => {
          seen.push(req.headers['x-csrf'] as string | undefined)
          req.resume()
          req.on('end', () => {
            if (success && seen.length === 2) return res.end('{}')
            if (seen.length > 4) {
              res.writeHead(500)
              return res.end('{}')
            }
            challenge(res, `t${seen.length}`)
          })
        },
        async (url) => {
          const operation = new RequestClient(url).uploadFile(
            '/upload',
            'content',
            'bearer'
          )
          if (success) await expect(operation).resolves.toBeDefined()
          else await expect(operation).rejects.toBeDefined()
          expect(seen).toEqual([undefined, 't1'])
        }
      )
    }
  })

  it.each(['get', 'post'])(
    'SAS9 %s retains the retry budget across redirects',
    async (method) => {
      const events: string[] = []
      await withServer(
        (req, res) => {
          events.push(`${req.method} ${req.url}`)
          req.resume()
          req.on('end', () => {
            if (events.length > 6) {
              res.writeHead(500)
              return res.end('{}')
            }
            if (events.length % 2) return challenge(res, `t${events.length}`)
            res.writeHead(302, { location: '/next' })
            res.end()
          })
        },
        async (url) => {
          const client = new Sas9RequestClient(url)
          const operation =
            method === 'get'
              ? client.get('/start', 'bearer')
              : client.post('/start', 'body', 'bearer')
          await expect(operation).rejects.toBeDefined()
          expect(events).toEqual([
            `${method.toUpperCase()} /start`,
            `${method.toUpperCase()} /start`,
            'GET /next'
          ])
        }
      )
    }
  )

  it.each(['get', 'post'])(
    'SAS9 %s follows a legitimate redirect before a CSRF recovery',
    async (method) => {
      const events: string[] = []
      await withServer(
        (req, res) => {
          events.push(
            `${req.method} ${req.url} ${req.headers['x-csrf'] || '-'}`
          )
          req.resume()
          req.on('end', () => {
            if (req.url === '/start') {
              res.writeHead(302, {
                location: '/end',
                'set-cookie': 'session=cookie; Path=/'
              })
              return res.end()
            }
            expect(req.headers.cookie).toBe('session=cookie')
            if (!req.headers['x-csrf']) return challenge(res, 'valid')
            res.end('{}')
          })
        },
        async (url) => {
          const client = new Sas9RequestClient(url)
          const result =
            method === 'get'
              ? client.get('/start', undefined)
              : client.post('/start', 'body', undefined)
          await expect(result).resolves.toBeDefined()
          expect(events).toEqual([
            `${method.toUpperCase()} /start -`,
            'GET /end -',
            'GET /end valid'
          ])
        }
      )
    }
  )

  it('bounds ordinary SAS9 redirect loops independently of CSRF', async () => {
    let count = 0
    await withServer(
      (_req, res) => {
        count++
        res.writeHead(302, { location: '/loop' })
        res.end()
      },
      async (url) => {
        await expect(
          new Sas9RequestClient(url).get('/loop', undefined)
        ).rejects.toThrow('Too many SAS 9 redirects')
        expect(count).toBe(11)
      }
    )
  })

  it('redirected SAS9 requests cannot regain a retry budget from a caught 400 challenge', async () => {
    const events: string[] = []
    await withServer(
      (req, res) => {
        events.push(`${req.method} ${req.url}`)
        if (events.length > 8) {
          res.writeHead(500)
          return res.end('stop')
        }
        if (req.url === '/start') {
          res.writeHead(302, { location: '/end' })
          return res.end()
        }
        if (req.url === '/') return res.end('ok')
        res.writeHead(400)
        res.end('invalid csrf token!')
      },
      async (url) => {
        await expect(
          new Sas9RequestClient(url).get('/start', undefined)
        ).rejects.toBeDefined()
        expect(events).toEqual(['GET /start', 'GET /end', 'GET /', 'GET /end'])
      }
    )
  })

  it('does not carry a bearer CSRF token through a same-origin SAS9 redirect after an identity switch', async () => {
    const events: { url?: string; auth?: string; csrf?: string }[] = []
    await withServer(
      (req, res) => {
        events.push({
          url: req.url,
          auth: req.headers.authorization,
          csrf: req.headers['x-csrf'] as string | undefined
        })
        if (req.url === '/seed' && !req.headers['x-csrf'])
          return challenge(res, 'A-private')
        if (req.url === '/start') {
          res.writeHead(302, { location: '/end' })
          return res.end()
        }
        res.end('{}')
      },
      async (url) => {
        const client = new Sas9RequestClient(url)
        await client.get('/seed', 'A')
        await client.post('/start', 'body', 'B')
        expect(
          events
            .filter((event) => event.auth === 'Bearer B')
            .map((event) => [event.url, event.csrf])
        ).toEqual([
          ['/start', undefined],
          ['/end', undefined]
        ])
      }
    )
  })

  it('scopes cached tokens across bearer, Basic, and anonymous requests', async () => {
    const events: { path?: string; auth?: string; csrf?: string }[] = []
    await withServer(
      (req, res) => {
        events.push({
          path: req.url,
          auth: req.headers.authorization,
          csrf: req.headers['x-csrf'] as string | undefined
        })
        if (req.url === '/seed' && !req.headers['x-csrf'])
          return challenge(res, 'only-A')
        res.end('{}')
      },
      async (url) => {
        const client = new RequestClient(url)
        await client.get('/seed', 'A')
        await client.get('/same', 'A')
        await client.get('/anonymous', undefined)
        await client.post('/basic', '', undefined, 'text/plain', {
          Authorization: 'Basic other'
        })
        await client.get('/different', 'B')
        expect(events.map((x) => [x.path, x.csrf])).toEqual([
          ['/seed', undefined],
          ['/seed', 'only-A'],
          ['/same', 'only-A'],
          ['/anonymous', undefined],
          ['/basic', undefined],
          ['/different', undefined]
        ])
      }
    )
  })

  it('does not repopulate CSRF state after logout while a response is in flight', async () => {
    let release!: () => void
    let started!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = new Promise<void>((resolve) => {
      started = resolve
    })
    const events: { path?: string; csrf?: string }[] = []
    await withServer(
      async (req, res) => {
        events.push({
          path: req.url,
          csrf: req.headers['x-csrf'] as string | undefined
        })
        if (req.url === '/seed' && !req.headers['x-csrf']) {
          started()
          await wait
          return challenge(res, 'stale')
        }
        res.end('{}')
      },
      async (url) => {
        const client = new RequestClient(url)
        const request = client.get('/seed', 'A')
        await pending
        client.clearCsrfTokens()
        await client.get('/new-session', 'A')
        release()
        await request
        await client.get('/after', 'A')
        expect(
          events.find((event) => event.path === '/after')?.csrf
        ).toBeUndefined()
      }
    )
  })

  it('isolates simultaneous bearer identities, including in-flight challenges and file CSRF', async () => {
    const events: { path?: string; auth?: string; csrf?: string }[] = []
    let release!: () => void
    let started!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = new Promise<void>((resolve) => {
      started = resolve
    })
    await withServer(
      (req, res) => {
        const entry = {
          path: req.url,
          auth: req.headers.authorization,
          csrf: req.headers['x-csrf'] as string | undefined
        }
        events.push(entry)
        req.resume()
        req.on('end', async () => {
          if (req.url === '/a' && !entry.csrf)
            return challenge(res, 'A-private')
          if (req.url === '/a') {
            started()
            await wait
          }
          if (req.url === '/file-a' && !entry.csrf)
            return challenge(res, 'file-A')
          res.end('{}')
        })
      },
      async (url) => {
        const client = new RequestClient(url)
        const a = client.get('/a', 'A')
        await pending
        try {
          await client.get('/b', 'B')
        } finally {
          release()
        }
        await a
        await client.uploadFile('/file-a', 'a', 'A')
        await client.uploadFile('/file-b', 'b', 'B')
        expect(events.find((x) => x.path === '/b')).toEqual({
          path: '/b',
          auth: 'Bearer B',
          csrf: undefined
        })
        expect(events.find((x) => x.path === '/file-b')).toEqual({
          path: '/file-b',
          auth: 'Bearer B',
          csrf: undefined
        })
        expect(
          events.filter((x) => x.path === '/a').map((x) => x.csrf)
        ).toEqual([undefined, 'A-private'])
        expect(
          events.filter((x) => x.path === '/file-a').map((x) => x.csrf)
        ).toEqual([undefined, 'file-A'])
      }
    )
  })
})
