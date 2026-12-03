import * as http from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import { getTokens } from '../auth/getTokens'
import { doPoll, JobState } from '../api/viya/pollJobState'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'
import { JobStatePollError } from '../types/errors'

jest.unmock('axios')

type Call = {
  method: string
  url: string
  authorization?: string
  status?: number
}

async function fixture() {
  const calls: Call[] = []
  let nowOffset = 0
  let minted = 0
  let sessions = 0
  let warmStarted!: () => void
  const started = new Promise<void>((resolve) => {
    warmStarted = resolve
  })
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    const call: Call = {
      method: req.method!,
      url,
      authorization: req.headers.authorization
    }
    calls.push(call)
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/SASLogon/oauth/token')
      return res.end(
        JSON.stringify({ access_token: `token-${++minted}`, expires_in: 10 })
      )
    if (url.startsWith('/compute/contexts?'))
      return res.end(JSON.stringify({ items: [{ id: 'ctx', name: 'ctx' }] }))
    if (req.method === 'POST' && url === '/compute/contexts/ctx/sessions') {
      const n = ++sessions
      if (n === 2) {
        nowOffset = 11000
        warmStarted()
      }
      return res.end(
        JSON.stringify({
          id: `s${n}`,
          state: n === 2 ? 'pending' : 'idle',
          links: [{ rel: 'state', href: '/session/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        })
      )
    }
    if (url.startsWith('/session/state')) {
      res.setHeader('content-type', 'text/plain')
      if (url.includes('wait=30')) return res.end('failed')
      nowOffset = 11000
      return res.end('failed')
    }
    if (req.method === 'DELETE') {
      call.status =
        req.headers.authorization === 'Bearer token-1' && nowOffset ? 401 : 204
      res.statusCode = call.status
      return res.end()
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const client = new RequestClient(origin)
  const manager = new SessionManager(origin, 'ctx', client)
  const base = Date.now()
  const clock = jest
    .spyOn(Date, 'now')
    .mockImplementation(() => base + nowOffset)
  return {
    calls,
    client,
    manager,
    started,
    close: async () => {
      clock.mockRestore()
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      )
    }
  }
}

it('reproduces an expired DELETE during prewarm after creation', async () => {
  const f = await fixture()
  try {
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const provider = async () =>
      (await getTokens(f.client, auth, ServerType.SasViya)).access_token
    const token = await provider()
    expect((await f.manager.getSession(token, provider)).id).toBe('s1')
    await f.started
    for (let n = 0; n < 100 && !f.calls.some((c) => c.method === 'DELETE'); n++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    const deletes = f.calls.filter((c) => c.method === 'DELETE')
    expect(deletes).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/s2',
        authorization: 'Bearer token-1',
        status: 401
      }
    ])
  } finally {
    await f.close()
  }
})

it('reproduces an expired DELETE after an unhealthy standalone health response', async () => {
  const f = await fixture()
  try {
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const error = await doPoll(
      f.client,
      { id: 'job', links: [{ rel: 'state', href: '/job/state' }] } as any,
      JobState.Running,
      false,
      10,
      { maxPollCount: 10, pollInterval: 1 },
      auth,
      false,
      undefined,
      {
        session: {
          id: 'standalone',
          stateUrl: '/session/state',
          etag: 'e'
        } as any,
        sessionManager: f.manager
      }
    ).then(
      () => undefined,
      (e) => e
    )
    expect(error).toBeInstanceOf(JobStatePollError)
    expect(error.originalError.message).toContain("Session state is 'failed'")
    expect(f.calls.filter((c) => c.method === 'DELETE')).toEqual([
      {
        method: 'DELETE',
        url: '/compute/sessions/standalone',
        authorization: 'Bearer token-1',
        status: 401
      }
    ])
  } finally {
    await f.close()
  }
})
