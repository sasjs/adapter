import * as http from 'http'
import { AddressInfo } from 'net'
import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

async function withServer(
  state: (attempt: number) => string,
  check: (
    run: () => Promise<any>,
    calls: string[],
    count: () => number
  ) => Promise<void>
) {
  const calls: string[] = []
  let states = 0
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push(`${req.method} ${url}`)
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/SASLogon/oauth/token')
      return res.end(JSON.stringify({ access_token: 't', expires_in: 3600 }))
    if (url === '/compute/contexts/ctx/sessions')
      return res.end(
        JSON.stringify({
          id: 's',
          state: 'pending',
          links: [{ rel: 'state', href: '/state' }]
        })
      )
    if (url.startsWith('/state')) {
      res.setHeader('content-type', 'text/plain')
      const next = state(++states)
      if (next === 'http-500') {
        res.statusCode = 500
        return res.end('state failure')
      }
      return res.end(next)
    }
    if (req.method === 'DELETE') {
      res.statusCode = 204
      return res.end()
    }
    if (url === '/compute/sessions/s/jobs')
      return res.end(JSON.stringify({ id: 'j', links: [] }))
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const client = new RequestClient(origin)
    const manager = new SessionManager(origin, 'ctx', client, 'ctx')
    const run = () =>
      executeOnComputeApi(
        client,
        manager,
        '/Public',
        'job',
        ['run;'],
        'ctx',
        { grantType: 'client_credentials', client: 'id', secret: 'secret' },
        null,
        false,
        false,
        false
      )
    await check(run, calls, () => states)
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
}

it('waits when the long poll legitimately returns pending before idle', async () => {
  await withServer(
    (n) => (n === 1 ? 'pending' : 'idle'),
    async (run, calls, count) => {
      await expect(run()).resolves.toMatchObject({ id: 's' })
      expect(count()).toBe(2)
      expect(calls).toEqual([
        'POST /SASLogon/oauth/token',
        'POST /compute/contexts/ctx/sessions',
        'GET /state?wait=30',
        'GET /state?wait=30',
        'POST /compute/sessions/s/jobs'
      ])
    }
  )
})

it.each(['pending', 'running', ''])(
  'bounds repeated %j responses and deletes the session without submitting a job',
  async (state) => {
    await withServer(
      (n) => (n > 60 ? 'idle' : state),
      async (run, calls, count) => {
        await expect(run()).rejects.toThrow('Session did not become ready')
        expect(count()).toBeGreaterThan(1)
        expect(count()).toBeLessThanOrEqual(60)
        expect(calls.filter((call) => call.startsWith('DELETE '))).toEqual([
          'DELETE /compute/sessions/s'
        ])
        expect(calls).not.toContain('POST /compute/sessions/s/jobs')
      }
    )
  }
)

it('cleans up on an HTTP error after a pending response', async () => {
  await withServer(
    (n) => (n === 1 ? 'pending' : 'http-500'),
    async (run, calls, count) => {
      await expect(run()).rejects.toContain('Error while waiting for session')
      expect(count()).toBe(2)
      expect(calls.filter((call) => call.startsWith('DELETE '))).toEqual([
        'DELETE /compute/sessions/s'
      ])
      expect(calls).not.toContain('POST /compute/sessions/s/jobs')
    }
  )
})

it('fails closed and deletes the session immediately on a terminal state', async () => {
  await withServer(
    () => 'failed',
    async (run, calls, count) => {
      await expect(run()).rejects.toThrow('Session did not become ready')
      expect(count()).toBe(1)
      expect(calls.filter((call) => call.startsWith('DELETE '))).toEqual([
        'DELETE /compute/sessions/s'
      ])
      expect(calls).not.toContain('POST /compute/sessions/s/jobs')
    }
  )
})
