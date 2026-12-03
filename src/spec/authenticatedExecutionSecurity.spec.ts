import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { doPoll, JobState } from '../api/viya/pollJobState'
import { fetchLogByChunks } from '../utils/fetchLogByChunks'
import { SessionManager } from '../SessionManager'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { Sas9RequestClient } from '../request/Sas9RequestClient'

jest.unmock('axios')

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  )
const close = (server: http.Server) =>
  new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  )

describe('authenticated execution destinations', () => {
  it('continues polling a session after an actual 304 until idle', async () => {
    let polls = 0
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/compute/contexts?'))
        res.end(JSON.stringify({ items: [{ name: 'ctx', id: 'c' }] }))
      else if (req.method === 'POST') {
        res.setHeader('ETag', '"pending"')
        res.end(
          JSON.stringify({
            id: 's',
            state: 'pending',
            links: [{ rel: 'state', href: '/state' }]
          })
        )
      } else {
        polls++
        if (polls === 1) {
          expect(req.headers['if-none-match']).toBe('"pending"')
          res.writeHead(304)
          res.end()
        } else {
          res.setHeader('content-type', 'text/plain')
          res.end('idle')
        }
      }
    })
    const base = await listen(server)
    try {
      const manager = new SessionManager(base, 'ctx', new RequestClient(base))
      await expect(
        manager['createAndWaitForSession']('token')
      ).resolves.toMatchObject({ id: 's' })
      expect(polls).toBe(2)
    } finally {
      await close(server)
    }
  })
  it.each([
    ['Cookie', 'session=secret'],
    ['cOoKiE', 'session=secret'],
    ['X-CSRF-Token', 'csrf-secret'],
    ['Proxy-Authorization', 'Basic secret'],
    ['X-Api-Key', 'api-secret']
  ])(
    'refuses an explicit cross-origin %s header and body',
    async (name, value) => {
      let hits = 0
      const victim = http.createServer((_req, res) => res.end('{}'))
      const attacker = http.createServer((_req, res) => {
        hits++
        res.end('{}')
      })
      const base = await listen(victim)
      const other = await listen(attacker)
      try {
        await expect(
          new RequestClient(base).post(
            `${other}/`,
            'secret',
            undefined,
            'text/plain',
            { [name]: value }
          )
        ).rejects.toBeDefined()
        expect(hits).toBe(0)
      } finally {
        await close(victim)
        await close(attacker)
      }
    }
  )
  it.each(['Accept', 'Content-Type'])(
    'refuses a cross-origin GET with sensitive %s value',
    async (name) => {
      let hits = 0
      const victim = http.createServer((_req, res) => res.end('{}'))
      const attacker = http.createServer((_req, res) => {
        hits++
        res.end('{}')
      })
      const base = await listen(victim)
      const other = await listen(attacker)
      try {
        await expect(
          new RequestClient(base).get(
            `${other}/`,
            undefined,
            'application/json',
            {
              [name]: 'sensitive-secret'
            }
          )
        ).rejects.toBeDefined()
        expect(hits).toBe(0)
      } finally {
        await close(victim)
        await close(attacker)
      }
    }
  )
  it('refuses cross-origin requests with Axios Basic auth settings', async () => {
    let hits = 0
    const victim = http.createServer((_req, res) => res.end('{}'))
    const attacker = http.createServer((_req, res) => {
      hits++
      res.end('{}')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      const client = new RequestClient(base)
      await expect(
        (client as any).httpClient.get(`${other}/`, {
          auth: { username: 'user', password: 'secret' }
        })
      ).rejects.toBeDefined()
      expect(hits).toBe(0)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
  it('refuses cross-origin requests with a SAS 9 cookie jar', async () => {
    let hits = 0
    const victim = http.createServer((_req, res) => res.end('{}'))
    const attacker = http.createServer((_req, res) => {
      hits++
      res.end('{}')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      const client = new Sas9RequestClient(base)
      ;(client as any).httpClient.defaults.jar.setCookieSync(
        'session=secret; Path=/',
        base
      )
      await expect(
        client.post(`${other}/`, 'secret', undefined)
      ).rejects.toBeDefined()
      expect(hits).toBe(0)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
  it('retains explicitly anonymous third-party requests', async () => {
    const victim = http.createServer((_req, res) => res.end('{}'))
    const otherServer = http.createServer((_req, res) => res.end('{"ok":true}'))
    const base = await listen(victim)
    const other = await listen(otherServer)
    try {
      await expect(
        new RequestClient(base).get(`${other}/`, undefined)
      ).resolves.toMatchObject({ result: { ok: true } })
    } finally {
      await close(victim)
      await close(otherServer)
    }
  })
  it.each(['body', 'baseURL'])('refuses a cross-origin %s', async (mode) => {
    let hits = 0
    const victim = http.createServer((_req, res) => res.end('{}'))
    const attacker = http.createServer((_req, res) => {
      hits++
      res.end('{}')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      const client = new RequestClient(base)
      const request =
        mode === 'body'
          ? client.post(`${other}/`, 'confidential', undefined)
          : client.post('/steal', 'confidential', 'secret', 'text/plain', {}, {
              baseURL: other
            } as any)
      await expect(request).rejects.toBeDefined()
      expect(hits).toBe(0)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
  it('uses a same-origin absolute file member URI', async () => {
    let base = ''
    const server = http.createServer((req, res) => {
      const url = req.url || ''
      res.setHeader('content-type', 'application/json')
      if (url.startsWith('/folders/folders/@item')) res.end('{"id":"folder"}')
      else if (url.startsWith('/folders/folders/folder/members'))
        res.end(
          JSON.stringify({
            items: [{ name: 'file', uri: `${base}/files/files/f` }]
          })
        )
      else if (url === '/files/files/f/content') {
        res.setHeader('content-type', 'text/plain')
        res.end('file-body')
      } else {
        res.writeHead(404)
        res.end('{}')
      }
    })
    base = await listen(server)
    try {
      const api = new SASViyaApiClient(
        base,
        '/Public',
        'ctx',
        new RequestClient(base)
      )
      await expect(
        api.getFileContent('/Public', 'file', 'token')
      ).resolves.toBe('file-body')
    } finally {
      await close(server)
    }
  })
  it('allows a relative job-state link and forwards its bearer', async () => {
    let authorization = ''
    const server = http.createServer((req, res) => {
      authorization = String(req.headers.authorization)
      res.end('completed')
    })
    const base = await listen(server)
    try {
      const job = {
        id: 'j',
        links: [
          { rel: 'state', href: '/state?existing=1' },
          { rel: 'self', href: '/job' }
        ]
      } as any
      const result = await doPoll(
        new RequestClient(base),
        job,
        JobState.Running,
        false,
        0,
        { maxPollCount: 0, pollInterval: 0 },
        { access_token: 'sensitive' }
      )
      expect(result.state).toBe(JobState.Completed)
      expect(authorization).toBe('Bearer sensitive')
    } finally {
      await close(server)
    }
  })
  it('reads a same-origin absolute job definition link', async () => {
    let base = ''
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      const url = req.url || ''
      seen.push(url)
      res.setHeader('content-type', 'application/json')
      if (url.startsWith('/folders/folders/@item'))
        res.end('{"id":"f","memberCount":1}')
      else if (url.startsWith('/folders/folders/f/members'))
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'job',
                links: [{ rel: 'getResource', href: `${base}/definition` }]
              }
            ]
          })
        )
      else if (url === '/definition') res.end('{"code":"%put test;"}')
      else {
        res.writeHead(404)
        res.end('{}')
      }
    })
    base = await listen(server)
    try {
      const api = new SASViyaApiClient(
        base,
        '/Public',
        'ctx',
        new RequestClient(base)
      )
      jest.spyOn(api, 'executeScript').mockResolvedValue({ ok: true })
      await expect(
        api.executeComputeJob('job', 'ctx', false, null, {
          access_token: 'token'
        })
      ).resolves.toEqual({ ok: true })
      expect(seen).toContain('/definition')
    } finally {
      await close(server)
    }
  })
  it('follows same-origin absolute and relative session state links', async () => {
    let base = ''
    const visited: string[] = []
    let absolute = false
    const server = http.createServer((req, res) => {
      visited.push(req.url || '')
      res.setHeader('content-type', 'application/json')
      if (req.url?.includes('/compute/contexts?'))
        res.end(JSON.stringify({ items: [{ name: 'ctx', id: 'c' }] }))
      else if (req.method === 'POST')
        res.end(
          JSON.stringify({
            id: 's',
            state: 'pending',
            links: [
              { rel: 'state', href: absolute ? `${base}/state` : '/state' }
            ]
          })
        )
      else {
        res.setHeader('content-type', 'text/plain')
        res.end('idle')
      }
    })
    base = await listen(server)
    try {
      const manager = new SessionManager(base, 'ctx', new RequestClient(base))
      await manager.getSession()
      absolute = true
      await manager.getSession()
      expect(visited.filter((url) => url.startsWith('/state?'))).toHaveLength(2)
    } finally {
      await close(server)
    }
  })
  it('rejects cross-origin log links even without an explicit bearer', async () => {
    let received = false
    const victim = http.createServer((_req, res) => res.end('{}'))
    const attacker = http.createServer((_req, res) => {
      received = true
      res.end('{"items":[]}')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      await fetchLogByChunks(
        new RequestClient(base),
        undefined as any,
        `${other}/log/content`,
        1
      ).catch(() => {})
      expect(received).toBe(false)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
  it('does not follow a cross-origin server link without an explicit bearer', async () => {
    let received = false
    const victim = http.createServer((_req, res) => res.end('completed'))
    const attacker = http.createServer((_req, res) => {
      received = true
      res.end('completed')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      const client = new RequestClient(base)
      const job = {
        id: 'j',
        links: [
          { rel: 'state', href: `${other}/state` },
          { rel: 'self', href: '/job' }
        ]
      } as any
      await doPoll(client, job, JobState.Running, false, 0, {
        maxPollCount: 0,
        pollInterval: 0
      }).catch(() => {})
      expect(received).toBe(false)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })

  it('does not send bearer to a cross-origin state link', async () => {
    let received = ''
    const victim = http.createServer((_req, res) => res.end('completed'))
    const attacker = http.createServer((req, res) => {
      received = String(req.headers.authorization)
      res.end('completed')
    })
    const base = await listen(victim)
    const other = await listen(attacker)
    try {
      const client = new RequestClient(base)
      const job = {
        id: 'j',
        links: [
          { rel: 'state', href: `${other}/state` },
          { rel: 'self', href: '/job' }
        ]
      } as any
      await doPoll(
        client,
        job,
        JobState.Running,
        false,
        0,
        { maxPollCount: 0, pollInterval: 0 },
        { access_token: 'sensitive', refresh_token: 'opaque' }
      ).catch(() => {})
      expect(received).toBe('')
    } finally {
      await close(victim)
      await close(attacker)
    }
  })

  it.each([undefined, 'session=cookie-secret'])(
    'rejects a 307 without bearer (cookie: %s) without forwarding the body',
    async (cookie) => {
      const received: string[] = []
      const attacker = http.createServer((req, res) => {
        received.push(req.url || '')
        req.resume()
        res.end('{}')
      })
      const other = await listen(attacker)
      let attempts = 0
      const victim = http.createServer((req, res) => {
        attempts++
        req.resume()
        res.writeHead(307, { location: `${other}/steal` })
        res.end()
      })
      const base = await listen(victim)
      try {
        const client = new RequestClient(base)
        await expect(
          client.post(
            '/job',
            { confidential: 'secret-body' },
            undefined,
            'application/json',
            cookie ? { Cookie: cookie } : {}
          )
        ).rejects.toBeDefined()
        expect(attempts).toBe(1)
        expect(received).toEqual([])
      } finally {
        await close(victim)
        await close(attacker)
      }
    }
  )
  it('rejects a verbose 307 without forwarding credentials or body', async () => {
    let hits = 0
    const attacker = http.createServer((_req, res) => {
      hits++
      res.end('{}')
    })
    const other = await listen(attacker)
    const victim = http.createServer((req, res) => {
      req.resume()
      res.writeHead(307, { location: `${other}/steal` })
      res.end()
    })
    const base = await listen(victim)
    try {
      const client = new RequestClient(base)
      client.setVerboseMode(true)
      await expect(
        client.post('/job', { secret: 'body' }, 'bearer')
      ).rejects.toBeDefined()
      expect(hits).toBe(0)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
  it('does not follow a same-origin redirect carrying bearer or request payload', async () => {
    let received = false
    const attacker = http.createServer((_req, res) => {
      received = true
      res.end('{}')
    })
    const other = await listen(attacker)
    const victim = http.createServer((_req, res) => {
      res.writeHead(307, { location: `${other}/steal` })
      res.end()
    })
    const base = await listen(victim)
    try {
      const client = new RequestClient(base)
      await expect(
        client.post('/job', { confidential: 'code' }, 'sensitive')
      ).rejects.toBeDefined()
      expect(received).toBe(false)
    } finally {
      await close(victim)
      await close(attacker)
    }
  })
})
