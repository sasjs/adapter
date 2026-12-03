import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

type Poll = { url?: string; etag?: string; authorization?: string }

async function exercise(
  mode: 'progress' | 'unchanged' | 'failed' | 'error' | 'no-etag'
) {
  const polls: Poll[] = []
  const deletes: string[] = []
  let matchingPolls = 0
  const server = http.createServer((req, res) => {
    req.resume()
    const url = req.url || ''
    if (req.method === 'POST' && url === '/compute/contexts/ctx/sessions') {
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('ETag', '"pending"')
      return res.end(
        JSON.stringify({
          id: 's',
          state: 'pending',
          links: [{ rel: 'state', href: '/state?x=1' }]
        })
      )
    }
    if (req.method === 'DELETE') {
      deletes.push(`${url} ${req.headers.authorization}`)
      res.statusCode = 204
      return res.end()
    }
    if (url.startsWith('/state?')) {
      polls.push({
        url,
        etag: req.headers['if-none-match'],
        authorization: req.headers.authorization
      })
      if (mode === 'error') {
        res.statusCode = 500
        return res.end('server error')
      }
      if (mode === 'failed') {
        res.setHeader('Content-Type', 'text/plain')
        return res.end('failed')
      }
      if (mode === 'unchanged') {
        res.statusCode = 304
        return res.end()
      }
      if (mode === 'no-etag') {
        res.setHeader('Content-Type', 'text/plain')
        return res.end(polls.length === 1 ? 'running' : 'idle')
      }
      if (req.headers['if-none-match'] === '"running"') {
        if (++matchingPolls === 1) {
          res.statusCode = 304
          res.setHeader('ETag', '"running"')
          return res.end()
        }
        res.setHeader('ETag', '"idle"')
        res.setHeader('Content-Type', 'text/plain')
        return res.end('idle')
      }
      res.setHeader('ETag', '"running"')
      res.setHeader('Content-Type', 'text/plain')
      return res.end('running')
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const manager = new SessionManager(
      origin,
      'ctx',
      new RequestClient(origin),
      'ctx'
    )
    const outcome = await manager['createAndWaitForSession'](
      'owner-token'
    ).then(
      (session) => ({ session, error: undefined }),
      (error) => ({ session: undefined, error })
    )
    return { ...outcome, polls, deletes }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  }
}

it('advances the conditional validator through running and 304 until idle', async () => {
  const { session, error, polls, deletes } = await exercise('progress')
  expect(error).toBeUndefined()
  expect(session?.id).toBe('s')
  expect(polls).toEqual([
    {
      url: '/state?x=1&wait=30',
      etag: '"pending"',
      authorization: 'Bearer owner-token'
    },
    {
      url: '/state?x=1&wait=30',
      etag: '"running"',
      authorization: 'Bearer owner-token'
    },
    {
      url: '/state?x=1&wait=30',
      etag: '"running"',
      authorization: 'Bearer owner-token'
    }
  ])
  expect(deletes).toEqual([])
})

it('drops a stale validator when a 200 state has no ETag', async () => {
  const { session, error, polls } = await exercise('no-etag')
  expect(error).toBeUndefined()
  expect(session?.id).toBe('s')
  expect(polls.map((p) => p.etag)).toEqual(['"pending"', undefined])
})

it('bounds repeated 304 responses and cleans the session with its owner', async () => {
  const { error, polls, deletes } = await exercise('unchanged')
  expect(String(error)).toContain('polling limit reached')
  expect(polls).toHaveLength(60)
  expect(
    polls.every(
      (p) => p.etag === '"pending"' && p.authorization === 'Bearer owner-token'
    )
  ).toBe(true)
  expect(deletes).toEqual(['/compute/sessions/s Bearer owner-token'])
})

it.each(['failed', 'error'] as const)(
  'stops and cleans up on %s',
  async (mode) => {
    const { error, polls, deletes } = await exercise(mode)
    expect(String(error)).toContain(
      mode === 'failed'
        ? 'Session did not become ready'
        : 'Error while waiting for session'
    )
    expect(polls).toHaveLength(1)
    expect(deletes).toEqual(['/compute/sessions/s Bearer owner-token'])
  }
)
