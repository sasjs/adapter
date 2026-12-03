import * as http from 'http'
import { AddressInfo } from 'net'
import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'
import { doPoll, JobState } from '../api/viya/pollJobState'
import { JobStatePollError } from '../types/errors'

jest.unmock('axios')

async function exercise(
  deleteStatus: number,
  grant: 'client' | 'legacy' = 'client',
  renewAtHealth = false
) {
  const calls: Array<{ method: string; url: string; authorization?: string }> =
    []
  let sessionNumber = 0
  let tokenNumber = 0
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push({
      method: req.method!,
      url,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/SASLogon/oauth/token')
      return res.end(
        JSON.stringify({
          access_token: `app-token-${++tokenNumber}`,
          expires_in: 3600
        })
      )
    if (url.startsWith('/compute/contexts?'))
      return res.end(JSON.stringify({ items: [{ id: 'ctx', name: 'ctx' }] }))
    if (req.method === 'POST' && url === '/compute/contexts/ctx/sessions')
      return res.end(
        JSON.stringify({
          id: `s${++sessionNumber}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/session/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        })
      )
    if (req.method === 'POST' && /^\/compute\/sessions\/s\d+\/jobs$/.test(url))
      return res.end(
        JSON.stringify({
          id: 'job',
          links: [
            { rel: 'state', href: '/job/state' },
            { rel: 'self', href: '/job' }
          ]
        })
      )
    if (url.startsWith('/job/state')) {
      res.setHeader('content-type', 'text/plain')
      return res.end('running')
    }
    if (url.startsWith('/session/state')) {
      res.setHeader('content-type', 'text/plain')
      return res.end('failed')
    }
    if (req.method === 'DELETE') {
      res.statusCode = deleteStatus
      return res.end('{}')
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const client = new RequestClient(origin)
    const manager = new SessionManager(origin, 'ctx', client)
    const now = Date.now()
    let clockOffset = 0
    const clock = renewAtHealth
      ? jest.spyOn(Date, 'now').mockImplementation(() => now + clockOffset)
      : undefined
    if (renewAtHealth) {
      const getSessionState = (manager as any).getSessionState.bind(manager)
      jest
        .spyOn(manager as any, 'getSessionState')
        .mockImplementation(async (...args: any[]) => {
          const result = await getSessionState(...args)
          clockOffset = 3600000
          return result
        })
    }
    let error: any
    try {
      error = await executeOnComputeApi(
        client,
        manager,
        '/Public',
        'test',
        ['run;'],
        'ctx',
        grant === 'client'
          ? { grantType: 'client_credentials', client: 'id', secret: 'secret' }
          : { access_token: 'legacy-token' },
        null,
        false,
        false,
        true,
        { maxPollCount: 20, pollInterval: 1 }
      ).then(
        () => undefined,
        (e) => e
      )
    } finally {
      clock?.mockRestore()
    }
    // Observe any incorrectly detached DELETE before closing the server.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const post = calls.find(
      (c) => c.method === 'POST' && /\/sessions\/s\d+\/jobs$/.test(c.url)
    )!
    const sessionPath = post.url.replace(/\/jobs$/, '')
    return {
      error,
      deletes: calls.filter(
        (c) => c.method === 'DELETE' && c.url === sessionPath
      ),
      calls
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
}

it.each([
  ['client', 204],
  ['client', 403],
  ['legacy', 204],
  ['legacy', 403]
] as const)(
  'deletes an unhealthy execution session once and retains the poll error (%s DELETE %i)',
  async (grant, status) => {
    const { error, deletes } = await exercise(status, grant)
    expect(String(error)).toContain(
      "Session state of the job is not 'running' or 'idle'. Session state is 'failed'"
    )
    expect(deletes).toHaveLength(1)
    expect(deletes[0].authorization).toBe(
      grant === 'client' ? 'Bearer app-token-1' : 'Bearer legacy-token'
    )
  }
)

it('renews the client token after the health response before cleanup', async () => {
  const { error, deletes, calls } = await exercise(204, 'client', true)
  expect(String(error)).toContain("Session state is 'failed'")
  expect(
    calls.find((call) => call.url === '/session/state')?.authorization
  ).toBe('Bearer app-token-1')
  expect(deletes).toHaveLength(1)
  expect(deletes[0].authorization).toBe('Bearer app-token-2')
  expect(
    calls.filter((call) => call.url === '/SASLogon/oauth/token')
  ).toHaveLength(2)
})

it('standalone polling awaits denied cleanup and keeps its original health error', async () => {
  const calls: string[] = []
  let cleanupResponded = false
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    req.resume()
    if (req.method === 'DELETE') {
      res.statusCode = 403
      return setTimeout(() => {
        cleanupResponded = true
        res.end('{}')
      }, 25)
    }
    res.setHeader('content-type', 'text/plain')
    res.end('failed')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const client = new RequestClient(origin)
    const manager = new SessionManager(origin, 'ctx', client)
    const error = await doPoll(
      client,
      { id: 'job', links: [{ rel: 'state', href: '/job/state' }] } as any,
      JobState.Running,
      false,
      10,
      { maxPollCount: 10, pollInterval: 1 },
      { access_token: 'legacy-token' },
      false,
      undefined,
      {
        session: { id: 's', stateUrl: '/session/state', etag: 'e' } as any,
        sessionManager: manager
      }
    ).then(
      () => undefined,
      (e) => e
    )
    expect(cleanupResponded).toBe(true)
    expect(error).toBeInstanceOf(JobStatePollError)
    expect(error.originalError.message).toBe(
      "Session state of the job is not 'running' or 'idle'. Session state is 'failed'"
    )
    expect(calls).toEqual([
      'GET /session/state Bearer legacy-token',
      'DELETE /compute/sessions/s Bearer legacy-token'
    ])
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve()))
    )
  }
})
